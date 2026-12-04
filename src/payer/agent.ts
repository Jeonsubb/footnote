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
import { httpUrlOrUndefined, safeFetchJson } from "../shared/safefetch.ts";
import { reproduces } from "../shared/text.ts";
import { batchHoldingFor, queueCitations, queueRead, queueTraining, recordMode } from "./batch.ts";
import { onOrigin, openFetchOptions, openForQuestion } from "./discovery.ts";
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
  /** An open source found by discovery and not admitted: read and owed, never paid until admitted; every request goes through the safe fetcher. */
  open?: { origin: string };
  /** An open source the operator admitted: trusted, but still reached only through the safe fetcher, and named by its proven origin. */
  admitted?: { origin: string };
}

/** GET or POST to a publisher's agent: trusted agents with the plain client, open ones only through the safe fetcher (design 005, decision 7). */
export async function pubGet<T>(p: PublisherRef, path: string): Promise<T> {
  if (p.open || p.admitted) return (await safeFetchJson(`${p.base}${path}`, openFetchOptions())) as T;
  return fetchJson<T>(`${p.base}${path}`);
}
export async function pubPost<T>(p: PublisherRef, path: string, body: unknown): Promise<T> {
  if (p.open || p.admitted) return (await safeFetchJson(`${p.base}${path}`, openFetchOptions({ method: "POST", body }))) as T;
  return fetchJson<T>(`${p.base}${path}`, { method: "POST", body: JSON.stringify(body) });
}

/** Longest passage accepted from an open source; a longer one is dropped (truncating it would break its proof). */
const MAX_OPEN_PASSAGE = 600;

/** The open sources this question reaches, as publisher references (at most three, see discovery.ts). */
async function openRefs(): Promise<PublisherRef[]> {
  const out: PublisherRef[] = [];
  for (const o of openForQuestion()) {
    if (!o.origin) continue;
    const onChain = await getSource(o.sourceId).catch(() => null);
    // what was checked must still hold: same owner, active, free to read
    // and its price must still be within the agent's ceiling: it is read at the current price (code review M7)
    if (!onChain || !onChain.active || onChain.owner.toLowerCase() !== o.owner.toLowerCase() || onChain.pricePerRead !== 0n || onChain.pricePerCitation > settings.maxPricePerCitation()) continue;
    const host = new URL(o.origin).host;
    out.push({ sourceId: o.sourceId.toLowerCase() as Hex, slug: `open-${o.sourceId.slice(2, 10)}`, name: `${host} (unvetted)`, base: onChain.uri.replace(/\/$/, ""), onChain, reachable: true, kinds: [], open: { origin: o.origin } });
  }
  return out;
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
    // an admitted source that raised its price above the agent's ceiling is not read any more (code review M7); what it is owed stays payable
    if (!opts.forSettling && t.admitted && (onChain.pricePerCitation > settings.maxPricePerCitation() || onChain.pricePerRead > 0n)) continue;
    // an admitted open source is reached at the URL on the ledger, through the safe fetcher; a configured one may be redirected in development
    const base = t.admitted ? onChain.uri.replace(/\/$/, "") : resolveBase(onChain.uri);
    type Terms = { slug?: string; name?: string; note?: string; sourceId?: Hex; kinds?: unknown };
    const terms = await (t.admitted ? (safeFetchJson(`${base}/terms`, openFetchOptions({ maxBytes: 64 * 1024 })) as Promise<Terms>) : fetchJson<Terms>(`${base}/terms`)).catch(() => null);
    const reachable = Boolean(terms && terms.sourceId?.toLowerCase() === t.sourceId.toLowerCase());
    if (!reachable && !opts.forSettling) continue; // agent unreachable or not the one registered
    const slug = String((reachable && terms!.slug) || t.slug || t.sourceId.slice(0, 10)).slice(0, 60);
    // an admitted source is named by its proven origin, never by the name it gives itself (design 005, decision 9)
    const name = t.admitted ? new URL(t.admitted.origin).host : String((reachable && terms!.name) || slug).replace(/[\u0000-\u001f\u007f]/g, " ").slice(0, 80);
    list.push({ sourceId: t.sourceId.toLowerCase() as Hex, slug, name, note: reachable ? terms!.note?.slice(0, 200) : undefined, base, onChain, reachable, kinds: reachable && Array.isArray(terms!.kinds) ? terms!.kinds.filter((k): k is string => ["text", "code", "transcript", "data"].includes(k as string)) : [], ...(t.admitted ? { admitted: { origin: t.admitted.origin } } : {}) });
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

/** Drops the passages kept for a source (when the operator blocks it, nothing of it is reused). */
export function forgetHeld(sourceId: Hex): void {
  const prefix = `${sourceId}:`.toLowerCase();
  for (const k of [...held.keys()]) if (k.startsWith(prefix)) held.delete(k);
}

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
  const found = await pubGet<SearchReply>(p, `/search?k=6&q=${encodeURIComponent(question)}`);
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
  const fields: ReceiptFields = { chainId: settings.chainId(), ledger: settings.ledger(), sourceId: p.sourceId, contentRoot: root, payer: payerAddress(), indexes: normalizeIndexes(need), issuedAt: now, nonce: newReceiptNonce(), usage: 0, price: readPrice };
  const entry: AccessEntry = { slug: p.slug, publisher: p.name, sourceId: p.sourceId, contentRoot: root, chainId: fields.chainId, ledger: fields.ledger, indexes: fields.indexes, issuedAt: fields.issuedAt, digest: receiptDigest(fields), nonce: fields.nonce, status: "requested", verified: [] };
  access.push(entry);
  const signature = await signReceipt(account(), fields);
  try {
    const reply = await pubPost<{ passages: unknown }>(p, "/passages", { payer: fields.payer, indexes: fields.indexes, issuedAt: fields.issuedAt, nonce: fields.nonce, signature, usage: fields.usage, price: fields.price.toString() });
    let fresh = keepVerified(reply.passages, fields.indexes, p.sourceId, root);
    // an open source: passages are short, and every document URL is on its proven origin
    const origin = p.open?.origin ?? p.admitted?.origin;
    if (origin) fresh = fresh.filter((x) => (!p.open || canonical(x.text).length <= MAX_OPEN_PASSAGE) && (!x.url || onOrigin(x.url, origin)));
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
  const all = results.flatMap(({ p, served }) => served.map((x) => ({ p, x: { ...x, url: httpUrlOrUndefined(x.url) ?? "" } }))); // only http(s) links are kept (design 005, decision 8)
  // an open source's passage that duplicates or repeats a trusted passage served for this question is dropped (decision 10)
  const trustedTexts = all.filter((r) => !r.p.open).map((r) => canonical(r.x.text));
  const trustedSet = new Set(trustedTexts);
  const pool = all.filter((r) => !r.p.open || (!trustedSet.has(canonical(r.x.text)) && !trustedTexts.some((t) => reproduces(t, [r.x.text]) || reproduces(r.x.text, [t]))));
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
    ...(p.open ? { open: true, origin: p.open.origin } : {}),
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
  const trusted = await discoverPublishers();
  const open = await openRefs().catch(() => [] as PublisherRef[]);
  const publishers = [...trusted, ...open.filter((o) => !trusted.some((t) => t.sourceId === o.sourceId))];
  const { candidates, served, access } = await gather(q, publishers);
  const draft = opts.draft ? opts.draft(candidates) : await draftAnswer(q, candidates);
  const roots = new Map(publishers.map((p) => [p.sourceId, p.onChain.contentRoot] as const));
  const checked = await checkCitations(draft, candidates, roots);
  for (const c of checked) {
    const cand = candidates.find((x) => x.sourceId === c.sourceId && x.index === c.index);
    if (cand?.open) Object.assign(c, { open: true, origin: cand.origin });
  }
  // nothing is published that uses a publisher's text without paying for it
  const kept = publishable(draft, checked, served, q);
  const citations = kept.citations;
  const leftOut = kept.leftOut;
  // each published citation names its passage, so the signed answer itself says which passages pay for which sentence (code review H1)
  const byPid = new Map(candidates.map((c) => [c.pid, c] as const));
  const named = kept.sentences.map((s) => ({ text: s.text, cites: s.cites.map((c) => (byPid.get(c.pid) ? { ...c, sourceId: byPid.get(c.pid)!.sourceId.toLowerCase() as Hex, index: byPid.get(c.pid)!.index } : c)) }));
  const sentences = named.length ? named : [{ text: "등록된 출처로 근거를 확인할 수 있는 답을 쓰지 못했습니다.", cites: [] }];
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
  const record: AnswerRecord = { id, question: q, createdAt, mode: draft.mode, model: draft.model, note: draft.note, sentences, citations, leftOut: leftOut.length ? leftOut : undefined, charges, access, total: charges.filter(counted).reduce((s, c) => s + c.amount, 0n) + reads.reduce((s, r) => s + r.amount, 0n), payer, signature, ...(reads.length ? { reads } : {}), ...(open.length ? { openSources: open.map((o) => ({ sourceId: o.sourceId, origin: o.open!.origin, name: new URL(o.open!.origin).host })) } : {}) };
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
export function recordedFor(answerId: Hex, sourceId: Hex, index: number): "each" | "batch" | "queued" | "claim" | "ruling" | undefined {
  const a = getAnswer(answerId);
  const c = a?.charges.find((x) => x.sourceId.toLowerCase() === sourceId.toLowerCase() && x.indexes.includes(index) && (x.recordTx || x.queued));
  if (!c) return undefined;
  if (c.mode === "ruling") return "ruling";
  return c.queued ? "queued" : c.claimId !== undefined ? "claim" : c.batch ? "batch" : "each";
}

/** The batch that recorded a passage of a source for an answer, if one did (named in a refutation as `batch:<id>`). */
export function batchFor(answerId: Hex, sourceId: Hex, index: number): number | undefined {
  const a = getAnswer(answerId);
  const c = a?.charges.find((x) => x.sourceId.toLowerCase() === sourceId.toLowerCase() && x.indexes.includes(index) && x.batch && x.batch.id >= 0);
  return c?.batch?.id ?? batchHoldingFor(answerId, sourceId, index);
}

/** Whether a ruling's charge was already added to the answer it is about. */
export function hasRulingCharge(answerId: Hex, claimId: number): boolean {
  return Boolean(getAnswer(answerId)?.charges.some((c) => c.mode === "ruling" && c.claimId === claimId));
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
    // the citations the answer carries, so the publisher can tell a sentence that is already paid for through any source
    const citations = a.citations.filter((c) => c.billable).map((c) => ({ sentence: c.sentence, sourceId: c.sourceId, index: c.index }));
    const body = { answer: { question: a.question, sentences, createdAt: a.createdAt, payer: a.payer, signature: a.signature }, batches, citations, ...(opts.claim ? { claim: true } : {}) };
    type AuditReply = { ok: boolean; basis?: string; answerId?: Hex; payer?: Hex | null; reproduced: number[]; unrecorded: { index: number; preview: string }[]; passages: { index: number; recorded: boolean; issuedAt: number | null; receiptDigest: string | null }[]; signedFor?: number; paraphrased?: unknown; claim?: unknown };
    // an open or admitted source is asked only through the safe fetcher, and never with the operator's token (code review H4);
    // asking a configured publisher to file claims carries the token only when it runs on this machine's settings
    const r = await (p.open || p.admitted
      ? pubPost<AuditReply>(p, "/audit", { ...body, claim: undefined })
      : fetchJson<AuditReply>(`${p.base}/audit`, { method: "POST", body: JSON.stringify(body), ...(opts.claim && settings.operatorToken() ? { headers: { "x-operator-token": settings.operatorToken()! } } : {}) })
    ).catch((e) => ({ ok: false, reproduced: [], unrecorded: [], passages: [], error: (e as Error).message }));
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

// ---------------------------------------------------------------------------------------------
// Training ingestion (design 005, C; review decisions 12, 13). What can be paid for honestly is what a trainer
// took, not what a model learned from it: the agent signs usage-1 receipts naming exactly the passages it takes for
// training, at the training price on the ledger, keeps a manifest of them next to the text, and queues the fees;
// the flush records them with recordTraining. Only trusted or admitted sources, only where the owner set a price.

export interface IngestResult {
  sourceId: Hex;
  slug: string;
  publisher: string;
  price: string; // per passage, token units
  passages: number; // ingested in this run
  receipts: Hex[];
  amount: string; // fees queued in this run
  manifest: string; // path of the manifest file
  license?: string;
  skipped: number; // passages already in the manifest
  stopped?: string; // why the run ended before `max`
}

const maxTrainPriceAgent = () => BigInt(envInt("PAYER_MAX_TRAIN_PRICE", 20_000, 0));
const maxTrainSpend = () => BigInt(envInt("PAYER_MAX_TRAIN_SPEND", 400_000, 0));
const TRAIN_CHUNK = 16;

export async function ingestForTraining(sourceId: Hex, max = 50): Promise<IngestResult> {
  const { HttpError } = await import("../shared/http.ts");
  const { appendFileSync, existsSync, mkdirSync, readFileSync } = await import("node:fs");
  const { resolve } = await import("node:path");
  const { paths } = await import("../shared/config.ts");
  const p = (await discoverPublishers(true)).find((x) => x.sourceId.toLowerCase() === sourceId.toLowerCase());
  if (!p) throw new HttpError(404, "not a trusted or admitted source, or its agent is unreachable");
  const price = (p.onChain as { pricePerTrain?: bigint }).pricePerTrain ?? 0n;
  if (price === 0n) throw new HttpError(409, "this source does not license training (no training price on the ledger)");
  if (price > maxTrainPriceAgent()) throw new HttpError(409, `the training price ${price} is above this agent's ceiling ${maxTrainPriceAgent()}`);
  const dir = resolve(paths.var, "training");
  mkdirSync(dir, { recursive: true });
  const manifest = resolve(dir, `${p.sourceId}.jsonl`);
  const root = p.onChain.contentRoot;
  const have = new Set<number>();
  if (existsSync(manifest))
    for (const line of readFileSync(manifest, "utf8").split("\n")) {
      try {
        const e = JSON.parse(line) as { index?: number; contentRoot?: string };
        if (e.contentRoot?.toLowerCase() === root.toLowerCase() && Number.isInteger(e.index)) have.add(e.index!);
      } catch {
        /* blank line */
      }
    }
  const affordable = Number(maxTrainSpend() / price);
  const limit = Math.max(0, Math.min(Math.floor(max), affordable));
  const todo = Array.from({ length: p.onChain.passageCount }, (_, i) => i).filter((i) => !have.has(i)).slice(0, limit);
  const license = `${p.base}/license.xml`;
  const out: IngestResult = { sourceId: p.sourceId, slug: p.slug, publisher: p.name, price: price.toString(), passages: 0, receipts: [], amount: "0", manifest, license, skipped: have.size };
  if (limit < Math.floor(max)) out.stopped = `limited by the spending cap: at most ${affordable} passages per run at this price`;
  let amount = 0n;
  for (let k = 0; k < todo.length; k += TRAIN_CHUNK) {
    const indexes = normalizeIndexes(todo.slice(k, k + TRAIN_CHUNK));
    const fields: ReceiptFields = { chainId: settings.chainId(), ledger: settings.ledger(), sourceId: p.sourceId, contentRoot: root, payer: payerAddress(), indexes, issuedAt: Math.floor(Date.now() / 1000), nonce: newReceiptNonce(), usage: 1, price };
    const digest = receiptDigest(fields);
    const signature = await signReceipt(account(), fields);
    let fresh: Served[];
    try {
      const reply = await pubPost<{ passages: unknown }>(p, "/passages", { payer: fields.payer, indexes, issuedAt: fields.issuedAt, nonce: fields.nonce, signature, usage: 1, price: price.toString() });
      fresh = keepVerified(reply.passages, indexes, p.sourceId, root);
    } catch (e) {
      out.stopped = `the publisher did not serve a training receipt: ${(e as Error).message.split("\n")[0]!.replace(/^https?:\/\/\S+ -> /, "").slice(0, 120)}`;
      break;
    }
    if (!fresh.length) {
      out.stopped = "the publisher served nothing that proves against its registered root";
      break;
    }
    // only what arrived intact is paid for
    queueTraining({ sourceId: p.sourceId, receiptDigest: digest, passages: fresh.length, readPrice: price, version: p.onChain.version, at: new Date().toISOString() });
    for (const x of fresh) appendFileSync(manifest, `${JSON.stringify({ index: x.index, kind: x.kind, textHash: passageHash(x.kind, x.text), contentRoot: root, receipt: digest, price: price.toString(), license, text: x.text })}\n`, { mode: 0o600 });
    out.passages += fresh.length;
    out.receipts.push(digest);
    amount += BigInt(fresh.length) * price;
  }
  out.amount = amount.toString();
  return out;
}
