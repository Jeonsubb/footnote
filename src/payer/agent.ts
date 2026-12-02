/**
 * The answering agent (the paying side).
 * It finds publishers on the ledger, asks them for passages, writes an answer with
 * citations, checks every citation, records the proven ones on-chain, and settles what
 * it owes each publisher through HSP within a spending policy.
 */
import { keccak256, stringToBytes, type Hex } from "viem";
import { accountFromEnv } from "../chain/client.ts";
import { withLedgerLock } from "../chain/lock.ts";
import { answerPayerOf, getSource, recordCitations, tabOf, type SourceOnChain, type Tab } from "../chain/ledger.ts";
import { HspClient } from "../hsp/client.ts";
import { envOpt, settings } from "../shared/config.ts";
import { answerIdOf } from "../shared/answer-id.ts";
import { JsonStore } from "../shared/store.ts";
import { keepVerified, newReceiptNonce, normalizeIndexes, receiptDigest, signReceipt, type ReceiptFields, type ServedPassage } from "../shared/receipt.ts";
import { canonical, relevance } from "../shared/text.ts";
import { draftAnswer } from "./generate.ts";
import type { AccessEntry, AnswerRecord, Candidate, Draft, SourceCharge } from "./types.ts";
import { billableBySource, checkCitations, publishable, type ServedText } from "./verify.ts";

export interface PublisherRef {
  sourceId: Hex;
  slug: string;
  name: string;
  note?: string;
  base: string; // URL of the publisher agent
  onChain: SourceOnChain;
}

export const payerAccount = () => accountFromEnv("PAYER_KEY");
const account = payerAccount;
export const payerAddress = (): Hex => account().address;

const answers = new JsonStore<{ list: AnswerRecord[] }>("answers.json", { list: [] });

export const listAnswers = () => answers.get().list;
export const getAnswer = (id: string) => answers.get().list.find((a) => a.id === id);

export async function fetchJson<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, { ...init, headers: { "content-type": "application/json", ...(init?.headers ?? {}) }, signal: AbortSignal.timeout(120_000) });
  const body = (await res.json().catch(() => ({}))) as T & { error?: string };
  if (!res.ok && res.status !== 202) throw new Error(`${url} -> ${res.status} ${body.error ?? ""}`.trim());
  return body;
}

/** In development the on-chain URL can be redirected to a local publisher service. */
function resolveBase(uri: string): string {
  const override = envOpt("PUBLISHER_URL_OVERRIDE");
  if (!override) return uri;
  const path = uri.replace(/^https?:\/\/[^/]+/, "");
  return `${override.replace(/\/$/, "")}${path}`;
}

let publisherCache: { at: number; list: PublisherRef[] } | undefined;

/**
 * Publishers come from the ledger, but only the sources the operator trusts: registration is
 * open to anyone, so an unknown source is never fetched from, cited or paid.
 */
export async function discoverPublishers(force = false): Promise<PublisherRef[]> {
  if (!force && publisherCache && Date.now() - publisherCache.at < 60_000) return publisherCache.list;
  const list: PublisherRef[] = [];
  for (const sourceId of settings.trustedSources()) {
    const onChain = await getSource(sourceId);
    if (!onChain?.active) continue;
    const base = resolveBase(onChain.uri);
    const terms = await fetchJson<{ slug?: string; name?: string; note?: string; sourceId?: Hex }>(`${base}/terms`).catch(() => null);
    if (!terms || terms.sourceId !== sourceId) continue; // agent unreachable or not the one registered
    list.push({ sourceId, slug: terms.slug ?? sourceId.slice(0, 10), name: terms.name ?? sourceId.slice(0, 10), note: terms.note, base, onChain });
  }
  publisherCache = { at: Date.now(), list };
  return list;
}

interface SearchReply {
  sourceId: Hex;
  contentRoot: Hex;
  serverTime?: number;
  hits: { index: number; neighbors: number[] }[];
}

type Served = ServedPassage;

const MAX_INDEXES_PER_PUBLISHER = 12;
const MAX_CANDIDATES = 14;

/**
 * Verified passages this process has already signed for, by source, content version and index.
 * A passage is signed for once and then reused, so repeated questions do not spend the
 * publisher's daily allowance; the answer still names the receipt that covered it.
 */
const held = new Map<string, { served: Served; entry: AccessEntry }>();
const heldKey = (sourceId: Hex, root: Hex, index: number) => `${sourceId}:${root}:${index}`.toLowerCase();

/**
 * Asks one publisher where its relevant passages are, signs a receipt for exactly the passages it
 * wants and does not hold yet (hits first, then their neighbours), and keeps only what was signed
 * for and proves against the root on the ledger. The receipt is recorded whether or not the
 * publisher then delivers, because the signature has left this machine either way.
 */
async function fetchPassages(question: string, p: PublisherRef): Promise<{ served: Served[]; access: AccessEntry[] }> {
  const found = await fetchJson<SearchReply>(`${p.base}/search?k=6&q=${encodeURIComponent(question)}`);
  const root = p.onChain.contentRoot;
  if (found.sourceId !== p.sourceId || found.contentRoot !== root || !Array.isArray(found.hits)) return { served: [], access: [] }; // not the registered content
  const inRange = (i: number) => Number.isInteger(i) && i >= 0 && i < p.onChain.passageCount;
  const wanted = [...new Set([...found.hits.map((h) => h?.index), ...found.hits.flatMap((h) => (Array.isArray(h?.neighbors) ? h.neighbors : []))].filter(inRange))].slice(0, MAX_INDEXES_PER_PUBLISHER);
  const have = wanted.filter((i) => held.has(heldKey(p.sourceId, root, i))).map((i) => held.get(heldKey(p.sourceId, root, i))!);
  const need = wanted.filter((i) => !held.has(heldKey(p.sourceId, root, i)));
  const served = have.map((h) => h.served);
  const access: AccessEntry[] = [...new Map(have.map((h) => [h.entry.digest, { ...h.entry, reused: true }])).values()];
  if (need.length === 0) return { served, access };

  const now = Math.floor(Date.now() / 1000);
  const fields: ReceiptFields = { chainId: settings.chainId(), ledger: settings.ledger(), sourceId: p.sourceId, contentRoot: root, payer: payerAddress(), indexes: normalizeIndexes(need), issuedAt: now, nonce: newReceiptNonce() };
  const entry: AccessEntry = { slug: p.slug, publisher: p.name, sourceId: p.sourceId, contentRoot: root, chainId: fields.chainId, ledger: fields.ledger, indexes: fields.indexes, issuedAt: fields.issuedAt, digest: receiptDigest(fields), nonce: fields.nonce, status: "requested", verified: [] };
  access.push(entry);
  const signature = await signReceipt(account(), fields);
  try {
    const reply = await fetchJson<{ passages: unknown }>(`${p.base}/passages`, { method: "POST", body: JSON.stringify({ payer: fields.payer, indexes: fields.indexes, issuedAt: fields.issuedAt, nonce: fields.nonce, signature }) });
    const fresh = keepVerified(reply.passages, fields.indexes, p.sourceId, root);
    entry.status = "served";
    entry.verified = fresh.map((x) => x.index);
    if (held.size > 5000) held.clear();
    for (const x of fresh) held.set(heldKey(p.sourceId, root, x.index), { served: x, entry });
    served.push(...fresh);
  } catch (e) {
    const skew = Number.isInteger(found.serverTime) ? found.serverTime! - now : 0;
    entry.status = "failed";
    entry.error = `${(e as Error).message.split("\n")[0]!.replace(/^https?:\/\/\S+ -> /, "").slice(0, 160)}${Math.abs(skew) > 60 ? ` (the publisher's clock differs from ours by ${skew} s)` : ""}`;
  }
  return { served, access };
}

async function gather(question: string, publishers: PublisherRef[]): Promise<{ candidates: Candidate[]; served: ServedText[]; access: AccessEntry[] }> {
  const results = await Promise.all(publishers.map(async (p) => ({ p, ...(await fetchPassages(question, p).catch(() => ({ served: [] as Served[], access: [] as AccessEntry[] }))) })));
  // rank with the payer's own scorer so publishers cannot inflate their relevance
  const pool = results.flatMap(({ p, served }) => served.map((x) => ({ p, x })));
  const { scores } = relevance(question, pool.map((r) => r.x.text));
  const ranked = pool
    .map((r, i) => ({ ...r, score: scores[i]! }))
    .sort((a, b) => b.score - a.score)
    .slice(0, MAX_CANDIDATES);
  const candidates = ranked.map(({ p, x, score }, i) => ({
    pid: `P${i + 1}`,
    slug: p.slug,
    publisher: p.name,
    sourceId: p.sourceId,
    index: x.index,
    doc: x.doc,
    url: x.url,
    text: canonical(x.text),
    proof: x.proof,
    score,
    pricePerCitation: p.onChain.pricePerCitation,
  }));
  // everything that was received, not only what the model is shown: nothing of it may be published unpaid
  const served = pool.map(({ p, x }) => ({ sourceId: p.sourceId, index: x.index, publisher: p.name, text: canonical(x.text) }));
  return { candidates, served, access: results.flatMap((r) => r.access) };
}

/** Answers a question and records the proven citations on-chain. */
/** `opts.draft` replaces the model's draft (used by tests to exercise what happens to a draft that should not be published as it is). */
export async function ask(question: string, opts: { draft?: (candidates: Candidate[]) => Draft } = {}): Promise<AnswerRecord> {
  const q = canonical(question);
  if (q.length < 2) throw new Error("question is empty");
  const publishers = await discoverPublishers();
  const { candidates, served, access } = await gather(q, publishers);
  const draft = opts.draft ? opts.draft(candidates) : await draftAnswer(q, candidates);
  const roots = new Map(publishers.map((p) => [p.sourceId, p.onChain.contentRoot] as const));
  const checked = await checkCitations(draft, candidates, roots);
  // nothing is published that uses a publisher's text without paying for it
  const kept = publishable(draft, checked, served);
  const citations = kept.citations;
  const leftOut = kept.leftOut;
  const sentences = kept.sentences.length ? kept.sentences : [{ text: "등록된 출처로 근거를 확인할 수 있는 답을 쓰지 못했습니다.", cites: [] }];
  // The ledger gives an answer id to whoever records under it first. If someone else already holds this id
  // (it can be computed by anyone who sees the answer), the time is advanced until the id is free or ours.
  let createdAt = new Date().toISOString();
  let id = answerIdOf(q, sentences, createdAt);
  for (let k = 0; k < 3; k++) {
    const holder = await answerPayerOf(id).catch(() => undefined);
    if (!holder || holder.toLowerCase() === payerAddress().toLowerCase()) break;
    createdAt = new Date(Date.parse(createdAt) + 1).toISOString();
    id = answerIdOf(q, sentences, createdAt);
  }

  const charges: SourceCharge[] = [];
  for (const [sourceId, cites] of billableBySource(citations)) {
    const pub = publishers.find((p) => p.sourceId === sourceId)!;
    const charge: SourceCharge = { slug: pub.slug, publisher: pub.name, sourceId, indexes: cites.map((c) => c.index), count: cites.length, pricePerCitation: pub.onChain.pricePerCitation, amount: BigInt(cites.length) * pub.onChain.pricePerCitation };
    const byIndex = new Map(candidates.filter((c) => c.sourceId === sourceId).map((c) => [c.index, c]));
    const args = cites.map((c) => ({ index: c.index, textHash: keccak256(stringToBytes(c.passage)), proof: byIndex.get(c.index)!.proof }));
    try {
      charge.recordTx = await withLedgerLock(() => recordCitations(account(), id, sourceId, args, pub.onChain.pricePerCitation, pub.onChain.version));
    } catch (first) {
      // the usual cause is terms that changed since they were read: read them again and try once more at the new terms
      try {
        const now = await getSource(sourceId);
        if (!now?.active || now.contentRoot !== pub.onChain.contentRoot) throw first; // other content: these proofs are not for it
        // a price that went up is accepted only within the agent's own ceiling; the expected-price check exists so that it is never accepted blindly
        if (now.pricePerCitation > pub.onChain.pricePerCitation && now.pricePerCitation > settings.maxPricePerCitation()) throw new Error(`the publisher raised its price to ${now.pricePerCitation} units per citation, above this agent's ceiling`);
        charge.pricePerCitation = now.pricePerCitation;
        charge.amount = BigInt(cites.length) * now.pricePerCitation;
        charge.recordTx = await withLedgerLock(() => recordCitations(account(), id, sourceId, args, now.pricePerCitation, now.version));
      } catch (e) {
        charge.error = (e as Error).message.split("\n")[0];
      }
    }
    charges.push(charge);
  }

  const record: AnswerRecord = { id, question: q, createdAt, mode: draft.mode, model: draft.model, note: draft.note, sentences, citations, leftOut: leftOut.length ? leftOut : undefined, charges, access, total: charges.filter((c) => c.recordTx).reduce((s, c) => s + c.amount, 0n), payer: payerAddress() };
  answers.update((s) => void s.list.unshift(record));
  return record;
}

export interface LedgerRow {
  publisher: PublisherRef;
  tab: Tab;
  outstanding: bigint;
}

export async function ledgerRows(): Promise<LedgerRow[]> {
  const rows: LedgerRow[] = [];
  for (const publisher of await discoverPublishers()) {
    const tab = await tabOf(payerAddress(), publisher.sourceId);
    rows.push({ publisher, tab, outstanding: tab.due - tab.reported });
  }
  return rows;
}

/** Asks each cited publisher to audit a published answer against its own content. */
export async function auditAnswer(id: string) {
  const a = getAnswer(id);
  if (!a) throw new Error("no such answer");
  const out = [];
  for (const p of await discoverPublishers()) {
    const recorded = a.charges.filter((c) => c.sourceId === p.sourceId && c.recordTx).flatMap((c) => c.indexes);
    // the publisher gets the answer as published; it recomputes the answer id and reads what was recorded from the ledger
    // (answers recorded before the id had one written form are audited the old way, with the list this agent kept)
    const sentences = a.sentences.map((s) => ({ text: s.text, cites: s.cites }));
    const hashOf = new Map(a.citations.filter((c) => c.sourceId === p.sourceId).map((c) => [c.index, keccak256(stringToBytes(c.passage))] as const));
    const body = answerIdOf(a.question, sentences, a.createdAt) === a.id ? { answer: { question: a.question, sentences, createdAt: a.createdAt } } : { answerText: sentences.map((x) => x.text).join(" "), recorded: recorded.map((index) => ({ index, textHash: hashOf.get(index) })), payer: a.payer };
    const r = await fetchJson<{ ok: boolean; basis?: string; answerId?: Hex; payer?: Hex | null; reproduced: number[]; unrecorded: { index: number; preview: string }[]; passages: { index: number; recorded: boolean; issuedAt: number | null; receiptDigest: string | null }[]; signedFor?: number }>(`${p.base}/audit`, { method: "POST", body: JSON.stringify(body) }).catch((e) => ({ ok: false, reproduced: [], unrecorded: [], passages: [], error: (e as Error).message }));
    const onLedger = (r as { basis?: string }).basis === "ledger";
    const rr = r as { recorded?: number; answerId?: Hex; payer?: Hex | null };
    out.push({
      ...r,
      publisher: p.name,
      slug: p.slug,
      recorded, // what this agent believes it recorded for this publisher
      recordedByPublisher: typeof rr.recorded === "number" ? rr.recorded : undefined, // how many reproduced passages the publisher found recorded
      // the publisher must have arrived at this answer and, if anything was recorded, at this agent as the one who recorded it
      answerIdMatches: onLedger ? rr.answerId === a.id : undefined,
      payerMatches: onLedger ? (rr.payer ? rr.payer.toLowerCase() === a.payer.toLowerCase() : !a.charges.some((c) => c.recordTx)) : undefined,
    });
  }
  return out;
}

export async function hspStatus(): Promise<{ mode: string; url: string; reachable: boolean; tools?: string[]; error?: string }> {
  try {
    const fresh = new HspClient(settings.hspUrl(), "footnote-status");
    return { mode: settings.hspMode(), url: settings.hspUrl(), reachable: true, tools: await fresh.toolNames() };
  } catch (e) {
    return { mode: settings.hspMode(), url: settings.hspUrl(), reachable: false, error: (e as Error).message };
  }
}
