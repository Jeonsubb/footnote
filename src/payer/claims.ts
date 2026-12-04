/**
 * Claims against this agent (design 004, A5): a publisher states on the ledger that one of this agent's
 * answers used passages it did not record. A person decides: accept (the passages are recorded as
 * citations of that answer at the price stored in the claim) or refute (with a reason, on the ledger).
 * A passage this agent already recorded in a batch is never paid again through a claim.
 */
import type { Hex } from "viem";
import { FootnoteLedgerAbi } from "../chain/artifacts.ts";
import { publicClient } from "../chain/client.ts";
import { withLedgerLock } from "../chain/lock.ts";
import { deployBlock } from "./discovery.ts";
import { acceptClaim, CLAIM_STATUS, claimCount, getClaim, refuteClaim, type ClaimOnChain } from "../chain/ledger.ts";
import { envOpt, settings } from "../shared/config.ts";
import { HttpError } from "../shared/http.ts";
import { trustList } from "../shared/trust.ts";
import { batchFor, getAnswer, hasRulingCharge, markClaimed, payerAccount, payerAddress, recordedFor } from "./agent.ts";
import { dropQueued } from "./batch.ts";

const trusted = () => new Set(trustList().map((t) => t.sourceId.toLowerCase()));
/** Flushes a source's queue before a claim on it is decided (set by the server). */
let flushBefore: (sourceId: Hex) => Promise<unknown> = async () => undefined;
export function setClaimFlush(fn: (sourceId: Hex) => Promise<unknown>): void {
  flushBefore = fn;
}

/** Claim statuses of the v3 ledger (design 005, A1 and decision 4); the ledger's own list wins where it has a name. */
const STATUS = ["none", "open", "accepted", "refuted", "withdrawn", "escalated", "upheld", "dismissed", "expired", "mooted"] as const;
const statusName = (n: number): string => (CLAIM_STATUS as readonly string[])[n] ?? STATUS[n] ?? String(n);
const OPEN = 1;
const ESCALATED = 5;
const UPHELD = 6;

/** Where the arbiter publishes the ruling record of a claim. */
const rulingUrl = (id: number) => `${(envOpt("ARBITER_PUBLIC_URL") ?? "").replace(/\/$/, "")}/arbiter/rulings/${id}`;

export interface ClaimView extends Omit<ClaimOnChain, "status"> {
  status: string; // none, open, accepted, refuted, withdrawn, escalated, upheld, dismissed, expired, mooted
  /** The arbiter's ruling record, once the claim was escalated. */
  ruling?: string;
  /** For an upheld claim: what the ruling charged, when the ledger says. */
  upheld?: { indexes: number[]; price: bigint; tx?: Hex };
  trusted: boolean; // the source is on this agent's trust list
  question?: string; // when the answer is one of this agent's
  recorded: { index: number; how: string }[]; // claimed passages this agent already recorded, and how
}

/** Claims naming this agent, newest first. */
let claimCache: { at: number; list: ClaimView[] } | undefined;
/** Claims naming this agent from sources it trusts first, then others, newest first; the last 200 claims are looked at, cached 30 s (code review M6). */
export async function listClaims(max = 50): Promise<ClaimView[]> {
  if (claimCache && Date.now() - claimCache.at < 30_000) return claimCache.list;
  await syncRulings().catch(() => 0);
  const me = payerAddress().toLowerCase();
  const ok = trusted();
  const n = await claimCount();
  const out: ClaimView[] = [];
  for (let id = n - 1; id >= 0 && out.length < max && id >= n - 200; id--) {
    const c = await getClaim(id);
    if (c.payer.toLowerCase() !== me) continue;
    const a = getAnswer(c.answerId);
    const ruled = await rulingOf(c).catch(() => undefined);
    out.push({ ...c, status: statusName(c.status), ...(c.status >= ESCALATED && envOpt("ARBITER_PUBLIC_URL") ? { ruling: rulingUrl(id) } : {}), ...(ruled ? { upheld: ruled } : {}), trusted: ok.has(c.sourceId.toLowerCase()), question: a?.question, recorded: c.indexes.flatMap((i) => (recordedFor(c.answerId, c.sourceId, i) ? [{ index: i, how: recordedFor(c.answerId, c.sourceId, i)! }] : [])) });
  }
  out.sort((x, y) => Number(y.trusted) - Number(x.trusted) || y.id - x.id);
  claimCache = { at: Date.now(), list: out };
  return out;
}

async function openClaim(id: number, allowed: number[] = [OPEN]): Promise<ClaimOnChain> {
  const c = await getClaim(id).catch(() => undefined);
  if (!c || c.payer.toLowerCase() !== payerAddress().toLowerCase()) throw new HttpError(404, "no such claim against this agent");
  if (!allowed.includes(c.status)) throw new HttpError(409, `the claim is ${statusName(c.status)}`);
  return c;
}

const rulings = new Map<number, { indexes: number[]; price: bigint; tx?: Hex }>();
/** What an upheld ruling charged, from the ledger's ClaimRuled event: the indexes actually charged and the price. */
async function rulingOf(c: ClaimOnChain): Promise<{ indexes: number[]; price: bigint; tx?: Hex } | undefined> {
  if (Number(c.status) !== UPHELD) return undefined;
  const hit = rulings.get(c.id);
  if (hit) return hit;
  const pc = publicClient();
  const latest = await pc.getBlockNumber();
  for (let from = deployBlock(); from <= latest; from += 50_000n) {
    const to = from + 49_999n < latest ? from + 49_999n : latest;
    const logs = (await pc.getContractEvents({ address: settings.ledger(), abi: FootnoteLedgerAbi, eventName: "ClaimRuled", args: { claimId: BigInt(c.id) }, fromBlock: from, toBlock: to } as never)) as { args: { charged?: readonly number[]; price?: bigint }; transactionHash?: Hex }[];
    const ev = logs[0]?.args;
    if (ev) {
      const r = { indexes: [...(ev.charged ?? [])].map(Number), price: ev.price ?? c.price, tx: logs[0]!.transactionHash };
      rulings.set(c.id, r);
      return r;
    }
  }
  return undefined;
}

/**
 * Upheld rulings against this agent (design 005, decision 5): each is added to the answer it is about as a charge
 * of mode "ruling", and queued entries it covers are dropped, so the same passage is not also sent in a batch.
 * Run by the flusher every minute and when the claims are listed.
 */
export async function syncRulings(): Promise<number> {
  const me = payerAddress().toLowerCase();
  const n = await claimCount();
  let added = 0;
  for (let id = n - 1; id >= 0 && id >= n - 200; id--) {
    const c = await getClaim(id);
    if (c.payer.toLowerCase() !== me || Number(c.status) !== UPHELD || hasRulingCharge(c.answerId, id) || !getAnswer(c.answerId)) continue;
    const r = await rulingOf(c).catch(() => undefined);
    if (!r) continue;
    dropQueued(c.answerId, c.sourceId, r.indexes);
    const a = getAnswer(c.answerId)!;
    const pub = a.charges.find((x) => x.sourceId.toLowerCase() === c.sourceId.toLowerCase()) ?? a.citations.find((x) => x.sourceId.toLowerCase() === c.sourceId.toLowerCase());
    // a ruling that charged nothing (every index recorded meanwhile) still marks the claim as taken in
    markClaimed(c.answerId, { slug: pub?.slug ?? c.sourceId.slice(0, 10), publisher: pub?.publisher ?? c.sourceId.slice(0, 10), sourceId: c.sourceId, indexes: r.indexes, count: r.indexes.length, pricePerCitation: r.price, amount: BigInt(r.indexes.length) * r.price, recordTx: r.tx ?? (("0x" + "0".repeat(64)) as Hex), mode: "ruling", claimId: id });
    added++;
  }
  if (added) claimCache = undefined;
  return added;
}

export async function acceptClaimFor(id: number) {
  // an escalated claim can still be accepted by the payer (the escalation fee goes back to the claimant)
  const c = await openClaim(id, [OPEN, ESCALATED]);
  if (!trusted().has(c.sourceId.toLowerCase())) throw new HttpError(409, "the claim comes from a source this agent does not trust; refute it");
  if (c.price > settings.maxPricePerCitation()) throw new HttpError(409, `the claim's price (${c.price} units per citation) is above this agent's ceiling`);
  const a = getAnswer(c.answerId);
  if (!a) throw new HttpError(409, "the claim is about an answer this agent did not publish; refute it");
  // whatever is queued for this source is written first, so a passage cannot be paid both in a batch and through this claim (code review M4)
  await flushBefore(c.sourceId);
  const inBatch = c.indexes.filter((i) => recordedFor(c.answerId, c.sourceId, i) === "batch");
  if (inBatch.length) throw new HttpError(409, `passage${inBatch.length > 1 ? "s" : ""} #${inBatch.join(", #")} ${inBatch.length > 1 ? "are" : "is"} already recorded in a batch; refute the claim instead`);
  const tx = await withLedgerLock(() => acceptClaim(payerAccount(), id));
  claimCache = undefined;
  dropQueued(c.answerId, c.sourceId, c.indexes);
  const pub = a.charges.find((x) => x.sourceId.toLowerCase() === c.sourceId.toLowerCase()) ?? a.citations.find((x) => x.sourceId.toLowerCase() === c.sourceId.toLowerCase());
  markClaimed(c.answerId, { slug: pub?.slug ?? c.sourceId.slice(0, 10), publisher: pub?.publisher ?? c.sourceId.slice(0, 10), sourceId: c.sourceId, indexes: c.indexes, count: c.indexes.length, pricePerCitation: c.price, amount: BigInt(c.indexes.length) * c.price, recordTx: tx, mode: "claim", claimId: id });
  return { id, tx, accepted: c.indexes };
}

/** Cuts a string to at most `max` UTF-8 bytes without splitting a character. */
function capBytes(text: string, max: number): string {
  if (Buffer.byteLength(text, "utf8") <= max) return text;
  let out = "";
  for (const ch of text) {
    if (Buffer.byteLength(out + ch, "utf8") > max) break;
    out += ch;
  }
  return out;
}

/**
 * The refutation names, as `batch:<id>` tokens, every batch that recorded a claimed passage, so the arbiter can check
 * them on-chain (design 005, decision 3). The tokens come first; the prose is cut to fit 280 bytes.
 */
export function refutationReason(c: Pick<ClaimOnChain, "answerId" | "sourceId" | "indexes">, given?: string): string {
  const batches = [...new Set(c.indexes.map((i) => batchFor(c.answerId, c.sourceId, i)).filter((b): b is number => b !== undefined))];
  const tokens = batches.map((b) => `batch:${b}`).join(" ");
  const covered = c.indexes.map((i) => ({ i, how: recordedFor(c.answerId, c.sourceId, i) })).filter((x) => x.how);
  const prose = (given ?? "").trim() || (covered.length ? `already recorded: ${covered.map((x) => `#${x.i} (${x.how})`).join(", ")}` : "");
  if (!prose && !tokens) return "";
  const head = tokens ? `${tokens}${prose ? " " : ""}` : "";
  return capBytes(`${head}${capBytes(prose, 280 - Buffer.byteLength(head, "utf8"))}`, 280);
}

export async function refuteClaimFor(id: number, reason?: string) {
  const c = await openClaim(id);
  const why = refutationReason(c, reason);
  if (!why) throw new HttpError(400, "a reason is required to refute a claim");
  const tx = await withLedgerLock(() => refuteClaim(payerAccount(), id, why));
  claimCache = undefined;
  return { id, tx, reason: why };
}

export type { Hex };
