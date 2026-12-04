/**
 * The answering agent (the paying side).
 * It finds publishers on the ledger, asks them for passages, writes an answer with
 * citations, checks every citation, records the proven ones on-chain, and settles what
 * it owes each publisher through HSP within a spending policy.
 */
import type { Hex } from "viem";
import { accountFromEnv } from "../chain/client.ts";
import { withLedgerLock } from "../chain/lock.ts";
import { getSource, recordCitations, tabOf, type SourceOnChain, type Tab } from "../chain/ledger.ts";
import { HspClient } from "../hsp/client.ts";
import { envInt, envOpt, settings } from "../shared/config.ts";
import { answerIdOf, signAnswerId } from "../shared/answer-id.ts";
import { passageHash } from "../shared/content.ts";
import { ownerMatches, trustList } from "../shared/trust.ts";
import { queueCitations, queueRead, recordMode } from "./batch.ts";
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
  reachable: boolean; // its agent answered with the registered source id (an unreachable one can still be paid what it is owed)
  kinds: string[]; // kinds of content it serves, as its terms state them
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
  let path = uri.replace(/^https?:\/\/[^/]+/, "");
  // a deployment under a path prefix (v2 runs at /v2/) registers public URLs with the prefix; the local service has none
  const prefix = envOpt("PUBLIC_PATH_PREFIX");
  if (prefix && path.startsWith(`${prefix}/`)) path = path.slice(prefix.length);
  return `${override.replace(/\/$/, "")}${path}`;
}

const publisherCache = new Map<string, { at: number; list: PublisherRef[] }>();

/**
 * Publishers come from the ledger, but only the sources the operator trusts, each with the owner the
 * trust list pins: registration is open to anyone, so an unknown source (or a trusted id registered
 * by someone else) is never fetched from, cited or paid.
 *
 * For reading, a source must be active and its agent must answer. For settling (`forSettling`), a
 * trusted source that was paused or retired, or whose agent is down, is still listed: what it is
 * owed stays payable (design 004, review change 14).
 */
export async function discoverPublishers(force = false, opts: { forSettling?: boolean } = {}): Promise<PublisherRef[]> {
  const key = opts.forSettling ? "settle" : "read";
  const cached = publisherCache.get(key);
  if (!force && cached && Date.now() - cached.at < 60_000) return cached.list;
  const list: PublisherRef[] = [];
  for (const t of trustList()) {
    const onChain = await getSource(t.sourceId);
    if (!onChain || !ownerMatches(t, onChain.owner)) continue;
    if (!opts.forSettling && !onChain.active) continue;
    const base = resolveBase(onChain.uri);
    const terms = await fetchJson<{ slug?: string; name?: string; note?: string; sourceId?: Hex; kinds?: unknown }>(`${base}/terms`).catch(() => null);
    const reachable = Boolean(terms && terms.sourceId?.toLowerCase() === t.sourceId.toLowerCase());
    if (!reachable && !opts.forSettling) continue; // agent unreachable or not the one registered
    const slug = String((reachable && terms!.slug) || t.slug || t.sourceId.slice(0, 10)).slice(0, 60);
    const name = String((reachable && terms!.name) || slug).replace(/[\u0000-\u001f\u007f]/g, " ").slice(0, 80);
    list.push({ sourceId: t.sourceId.toLowerCase() as Hex, slug, name, note: reachable ? terms!.note?.slice(0, 200) : undefined, base, onChain, reachable, kinds: reachable && Array.isArray(terms!.kinds) ? terms!.kinds.filter((k): k is string => ["text", "code", "transcript", "data"].includes(k as string)) : [] });
  }
  publisherCache.set(key, { at: Date.now(), list });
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
/** Highest price per passage read the agent accepts, and the most it spends on reading for one question (design 004, review change 5). */
const maxReadPrice = () => BigInt(envInt("PAYER_MAX_READ_PRICE", 10_000, 0));
const maxReadSpend = () => BigInt(envInt("PAYER_MAX_READ_SPEND", 50_000, 0));

async function fetchPassages(question: string, p: PublisherRef, budget: { left: bigint }): Promise<{ served: Served[]; access: AccessEntry[] }> {
  const readPrice = p.onChain.pricePerRead;
  if (readPrice > maxReadPrice()) return { served: [], access: [] }; // reading this source costs more than the agent accepts
  const found = await fetchJson<SearchReply>(`${p.base}/search?k=6&q=${encodeURIComponent(question)}`);
  const root = p.onChain.contentRoot;
  if (found.sourceId?.toLowerCase() !== p.sourceId || found.contentRoot !== root || !Array.isArray(found.hits)) return { served: [], access: [] }; // not the registered content
  const inRange = (i: number) => Number.isInteger(i) && i >= 0 && i < p.onChain.passageCount;
  // a source that charges for reading is asked only for its search hits, not for the neighbours it suggests
  const suggested = readPrice > 0n ? [] : found.hits.flatMap((h) => (Array.isArray(h?.neighbors) ? h.neighbors : []));
  let wanted = [...new Set([...found.hits.map((h) => h?.index), ...suggested].filter(inRange))].slice(0, MAX_INDEXES_PER_PUBLISHER);
  const have = wanted.filter((i) => held.has(heldKey(p.sourceId, root, i))).map((i) => held.get(heldKey(p.sourceId, root, i))!);
  let need = wanted.filter((i) => !held.has(heldKey(p.sourceId, root, i)));
  if (readPrice > 0n) {
    // what is left of this question's reading budget decides how many new passages may be signed for
    const affordable = Number(budget.left / readPrice);
    need = need.slice(0, Math.max(0, affordable));
    budget.left -= BigInt(need.length) * readPrice;
    wanted = wanted.filter((i) => held.has(heldKey(p.sourceId, root, i)) || need.includes(i));
  }
  const served = have.map((h) => h.served);
  const access: AccessEntry[] = [...new Map(have.map((h) => [h.entry.digest, { ...h.entry, reused: true }])).values()];
  if (need.length === 0) return { served, access };

  const now = Math.floor(Date.now() / 1000);
  const fields: ReceiptFields = { chainId: settings.chainId(), ledger: settings.ledger(), sourceId: p.sourceId, contentRoot: root, payer: payerAddress(), indexes: normalizeIndexes(need), issuedAt: now, nonce: newReceiptNonce(), readPrice };
  const entry: AccessEntry = { slug: p.slug, publisher: p.name, sourceId: p.sourceId, contentRoot: root, chainId: fields.chainId, ledger: fields.ledger, indexes: fields.indexes, issuedAt: fields.issuedAt, digest: receiptDigest(fields), nonce: fields.nonce, status: "requested", verified: [] };
  access.push(entry);
  const signature = await signReceipt(account(), fields);
  try {
    const reply = await fetchJson<{ passages: unknown }>(`${p.base}/passages`, { method: "POST", body: JSON.stringify({ payer: fields.payer, indexes: fields.indexes, issuedAt: fields.issuedAt, nonce: fields.nonce, signature }) });
    const fresh = keepVerified(reply.passages, fields.indexes, p.sourceId, root);
    entry.status = "served";
    entry.verified = fresh.map((x) => x.index);
    // served means the publisher answered the receipt with its passages; a read fee is owed for what was signed for
    // only what arrived intact is paid for; the publisher's check shows when that is less than it served (code review M3)
    if (readPrice > 0n && fresh.length) queueRead({ sourceId: p.sourceId, receiptDigest: entry.digest, passages: fresh.length, readPrice, version: p.onChain.version, at: new Date().toISOString() });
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
  const budget = { left: maxReadSpend() };
  const results = await Promise.all(publishers.map(async (p) => ({ p, ...(await fetchPassages(question, p, budget).catch(() => ({ served: [] as Served[], access: [] as AccessEntry[] }))) })));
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
    kind: x.kind,
    ...(x.loc ? { loc: x.loc } : {}),
  }));
  // everything that was received, not only what the model is shown: nothing of it may be published unpaid
  const served = pool.map(({ p, x }) => ({ sourceId: p.sourceId, index: x.index, publisher: p.name, text: canonical(x.text), kind: x.kind }));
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
  const kept = publishable(draft, checked, served, q);
  const citations = kept.citations;
  const leftOut = kept.leftOut;
  const sentences = kept.sentences.length ? kept.sentences : [{ text: "등록된 출처로 근거를 확인할 수 있는 답을 쓰지 못했습니다.", cites: [] }];
  // the payer is part of the id and signs it, so the answer cannot be pinned on anyone else (design 004, review change 1)
  const payer = payerAddress();
  const createdAt = new Date().toISOString();
  const id = answerIdOf(q, sentences, createdAt, payer);
  const signature = await signAnswerId(account(), id);

  const charges: SourceCharge[] = [];
  const mode = recordMode();
  for (const [sourceId, cites] of billableBySource(citations)) {
    const pub = publishers.find((p) => p.sourceId === sourceId)!;
    const charge: SourceCharge = { slug: pub.slug, publisher: pub.name, sourceId, indexes: cites.map((c) => c.index), count: cites.length, pricePerCitation: pub.onChain.pricePerCitation, amount: BigInt(cites.length) * pub.onChain.pricePerCitation, mode };
    const byIndex = new Map(candidates.filter((c) => c.sourceId === sourceId).map((c) => [c.index, c]));
    const args = cites.map((c) => ({ index: c.index, textHash: passageHash(c.kind ?? "text", c.passage), proof: byIndex.get(c.index)!.proof }));
    if (mode === "batch") {
      // queued; written with the next batch for this source, always before a payment to it is prepared
      queueCitations(args.map((a) => ({ answerId: id, sourceId, index: a.index, textHash: a.textHash, contentRoot: pub.onChain.contentRoot, proof: a.proof, price: pub.onChain.pricePerCitation, version: pub.onChain.version, at: createdAt })));
      charge.queued = true;
      charges.push(charge);
      continue;
    }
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

  // read fees owed for this question, from the receipts that were served for it (queued for the reads record)
  const reads = access
    .filter((e) => e.status === "served" && !e.reused)
    .flatMap((e) => {
      const pub = publishers.find((p) => p.sourceId === e.sourceId);
      const price = pub?.onChain.pricePerRead ?? 0n;
      const n = e.verified?.length ?? 0;
      return pub && price > 0n && n > 0 ? [{ slug: pub.slug, publisher: pub.name, sourceId: pub.sourceId, passages: n, readPrice: price, amount: BigInt(n) * price, receipt: e.digest }] : [];
    });

  const counted = (c: SourceCharge) => Boolean(c.recordTx || c.queued);
  const record: AnswerRecord = { id, question: q, createdAt, mode: draft.mode, model: draft.model, note: draft.note, sentences, citations, leftOut: leftOut.length ? leftOut : undefined, charges, access, total: charges.filter(counted).reduce((s, c) => s + c.amount, 0n) + reads.reduce((s, r) => s + r.amount, 0n), payer, signature, ...(reads.length ? { reads } : {}) };
  answers.update((s) => void s.list.unshift(record));
  return record;
}

/** Marks the charges a recorded batch covered (called when a batch is written). */
export function markBatched(file: { sourceId: Hex; batchId?: number; tx?: Hex; root: Hex; entries: { answerId: Hex; index: number }[] }): void {
  const ids = new Set(file.entries.map((e) => e.answerId.toLowerCase()));
  answers.update((s) => {
    for (const a of s.list) {
      if (!ids.has(a.id.toLowerCase())) continue;
      for (const c of a.charges) if (c.queued && c.sourceId.toLowerCase() === file.sourceId.toLowerCase()) Object.assign(c, { queued: false, batch: { id: file.batchId ?? -1, tx: file.tx!, root: file.root }, recordTx: file.tx });
    }
  });
}

/** Marks the read fees a reads record paid for. */
export function markReads(receipts: Hex[], tx: Hex): void {
  const set = new Set(receipts.map((r) => r.toLowerCase()));
  answers.update((s) => {
    for (const a of s.list) for (const r of a.reads ?? []) if (set.has(r.receipt.toLowerCase())) r.tx = tx;
  });
}

/** Marks queued charges whose content was replaced before the batch was written (code review M5). */
export function markStale(entries: { answerId: Hex; sourceId: Hex; index: number }[]): void {
  if (!entries.length) return;
  answers.update((s) => {
    for (const a of s.list)
      for (const c of a.charges)
        if (c.queued && entries.some((e) => e.answerId.toLowerCase() === a.id.toLowerCase() && e.sourceId.toLowerCase() === c.sourceId.toLowerCase() && c.indexes.includes(e.index))) Object.assign(c, { queued: false, error: "the publisher replaced its content before the batch was written; these citations were not recorded" });
  });
}

/** Adds a charge recorded by accepting a publisher's claim to the answer it is about. */
export function markClaimed(answerId: Hex, charge: SourceCharge): void {
  answers.update((s) => {
    const a = s.list.find((x) => x.id.toLowerCase() === answerId.toLowerCase());
    if (!a) return;
    a.charges.push(charge);
    a.total += charge.amount;
  });
}

/** Whether this agent already recorded (or queued) a passage of a source for an answer, by any path. */
export function recordedFor(answerId: Hex, sourceId: Hex, index: number): "each" | "batch" | "queued" | "claim" | undefined {
  const a = getAnswer(answerId);
  const c = a?.charges.find((x) => x.sourceId.toLowerCase() === sourceId.toLowerCase() && x.indexes.includes(index) && (x.recordTx || x.queued));
  if (!c) return undefined;
  return c.queued ? "queued" : c.claimId !== undefined ? "claim" : c.batch ? "batch" : "each";
}

export interface LedgerRow {
  publisher: PublisherRef;
  tab: Tab;
  outstanding: bigint;
}

export async function ledgerRows(): Promise<LedgerRow[]> {
  const rows: LedgerRow[] = [];
  for (const publisher of await discoverPublishers(false, { forSettling: true })) {
    const tab = await tabOf(payerAddress(), publisher.sourceId);
    rows.push({ publisher, tab, outstanding: tab.due - tab.reported });
  }
  return rows;
}

/** Asks each cited publisher to audit a published answer against its own content. */
export async function auditAnswer(id: string, opts: { claim?: boolean } = {}) {
  const a = getAnswer(id);
  if (!a) throw new Error("no such answer");
  const out = [];
  for (const p of await discoverPublishers()) {
    const recorded = a.charges.filter((c) => c.sourceId === p.sourceId && c.recordTx).flatMap((c) => c.indexes);
    // the publisher gets the answer as published, with the payer's signature over its id, and the batches that recorded it;
    // it recomputes the id, checks the signature and reads what was recorded from the ledger
    const sentences = a.sentences.map((s) => ({ text: s.text, cites: s.cites }));
    const batches = [...new Set(a.charges.filter((c) => c.sourceId === p.sourceId && c.batch && c.batch.id >= 0).map((c) => c.batch!.id))];
    const body = { answer: { question: a.question, sentences, createdAt: a.createdAt, payer: a.payer, signature: a.signature }, batches, ...(opts.claim ? { claim: true } : {}) };
    const r = await fetchJson<{ ok: boolean; basis?: string; answerId?: Hex; payer?: Hex | null; reproduced: number[]; unrecorded: { index: number; preview: string }[]; passages: { index: number; recorded: boolean; issuedAt: number | null; receiptDigest: string | null }[]; signedFor?: number; paraphrased?: unknown; claim?: unknown }>(`${p.base}/audit`, { method: "POST", body: JSON.stringify(body), ...(opts.claim && settings.operatorToken() ? { headers: { "x-operator-token": settings.operatorToken()! } } : {}) }).catch((e) => ({ ok: false, reproduced: [], unrecorded: [], passages: [], error: (e as Error).message }));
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
