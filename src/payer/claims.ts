/**
 * Claims against this agent (design 004, A5): a publisher states on the ledger that one of this agent's
 * answers used passages it did not record. A person decides: accept (the passages are recorded as
 * citations of that answer at the price stored in the claim) or refute (with a reason, on the ledger).
 * A passage this agent already recorded in a batch is never paid again through a claim.
 */
import type { Hex } from "viem";
import { withLedgerLock } from "../chain/lock.ts";
import { acceptClaim, CLAIM_STATUS, claimCount, getClaim, refuteClaim, type ClaimOnChain } from "../chain/ledger.ts";
import { settings } from "../shared/config.ts";
import { HttpError } from "../shared/http.ts";
import { trustList } from "../shared/trust.ts";
import { getAnswer, markClaimed, payerAccount, payerAddress, recordedFor } from "./agent.ts";
import { dropQueued } from "./batch.ts";

const trusted = () => new Set(trustList().map((t) => t.sourceId.toLowerCase()));
/** Flushes a source's queue before a claim on it is decided (set by the server). */
let flushBefore: (sourceId: Hex) => Promise<unknown> = async () => undefined;
export function setClaimFlush(fn: (sourceId: Hex) => Promise<unknown>): void {
  flushBefore = fn;
}

export interface ClaimView extends Omit<ClaimOnChain, "status"> {
  status: (typeof CLAIM_STATUS)[number];
  trusted: boolean; // the source is on this agent's trust list
  question?: string; // when the answer is one of this agent's
  recorded: { index: number; how: string }[]; // claimed passages this agent already recorded, and how
}

/** Claims naming this agent, newest first. */
let claimCache: { at: number; list: ClaimView[] } | undefined;
/** Claims naming this agent from sources it trusts first, then others, newest first; the last 200 claims are looked at, cached 30 s (code review M6). */
export async function listClaims(max = 50): Promise<ClaimView[]> {
  if (claimCache && Date.now() - claimCache.at < 30_000) return claimCache.list;
  const me = payerAddress().toLowerCase();
  const ok = trusted();
  const n = await claimCount();
  const out: ClaimView[] = [];
  for (let id = n - 1; id >= 0 && out.length < max && id >= n - 200; id--) {
    const c = await getClaim(id);
    if (c.payer.toLowerCase() !== me) continue;
    const a = getAnswer(c.answerId);
    out.push({ ...c, status: CLAIM_STATUS[c.status], trusted: ok.has(c.sourceId.toLowerCase()), question: a?.question, recorded: c.indexes.flatMap((i) => (recordedFor(c.answerId, c.sourceId, i) ? [{ index: i, how: recordedFor(c.answerId, c.sourceId, i)! }] : [])) });
  }
  out.sort((x, y) => Number(y.trusted) - Number(x.trusted) || y.id - x.id);
  claimCache = { at: Date.now(), list: out };
  return out;
}

async function openClaim(id: number): Promise<ClaimOnChain> {
  const c = await getClaim(id).catch(() => undefined);
  if (!c || c.payer.toLowerCase() !== payerAddress().toLowerCase()) throw new HttpError(404, "no such claim against this agent");
  if (c.status !== 1) throw new HttpError(409, `the claim is ${CLAIM_STATUS[c.status]}`);
  return c;
}

export async function acceptClaimFor(id: number) {
  const c = await openClaim(id);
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

export async function refuteClaimFor(id: number, reason?: string) {
  const c = await openClaim(id);
  const covered = c.indexes.map((i) => ({ i, how: recordedFor(c.answerId, c.sourceId, i) })).filter((x) => x.how);
  const why = (reason ?? "").trim().slice(0, 200) || (covered.length ? `already recorded: ${covered.map((x) => `#${x.i} (${x.how})`).join(", ")}` : "");
  if (!why) throw new HttpError(400, "a reason is required to refute a claim");
  const tx = await withLedgerLock(() => refuteClaim(payerAccount(), id, why));
  claimCache = undefined;
  return { id, tx, reason: why };
}

export type { Hex };
