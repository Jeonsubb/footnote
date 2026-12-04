/**
 * The arbiter's ruling procedure (design 005, E, with review decisions 1-3 and 6). Gathers the facts a ruling
 * needs from the ledger and from the files the claim and the refutation name, then applies the pure rule in
 * evidence.ts. Every input is hashed into the ruling record, so anyone can fetch the same files, read the same
 * ledger state and arrive at the same ruling.
 *
 * What makes it rule nothing (yet): a batch file the payer named that cannot be fetched (retried until the
 * deadline, never read as "not recorded"), or claim evidence that cannot be fetched (retried; dismissed only in
 * the last hour before the escalation expires, since serving the evidence is the claimant's job).
 */
import { keccak256, stringToBytes, type Hex } from "viem";
import { batchCount, getBatch, getSource, isCited, priceAt, priceHistory, verifyBatchCitationOnChain, versionRoot, type ClaimOnChain } from "../chain/ledger.ts";
import { answerIdOf, answerSignedBy } from "../shared/answer-id.ts";
import { receiptDigest, verifyReceipt } from "../shared/receipt.ts";
import { batchIdsInReason, evidenceHashOf, judgeIndex, parseEvidence, rulingHashOf, rulingPrice, type ClaimEvidence, type IndexJudgement } from "./evidence.ts";

export const ESCALATION_WINDOW_S = 14 * 24 * 3600;

export interface RulingRecord {
  kind: "footnote-ruling/1";
  arbiter: Hex;
  operatedBy: string;
  codeRef: string;
  chainId: number;
  ledger: Hex;
  readAtBlock: string; // the ledger's head when the facts were read
  claim: { id: number; sourceId: Hex; payer: Hex; answerId: Hex; indexes: number[]; price: string; version: number; escalatedAt: string; evidenceUri: string; evidenceHash: Hex };
  inputs: { evidenceSha: Hex | null; refutationReason: string; batchFiles: { id: number; uri: string; hash: Hex }[]; sourceRoots: Hex[] };
  checks: { evidenceFetched: boolean; evidenceHashMatches: boolean; evidenceParsed: boolean; sameClaim: boolean; answerIdMatches: boolean; payerSigned: boolean };
  indexes: (IndexJudgement & { priceAtReceipt?: string })[];
  upheld: number[];
  price: string;
  outcome: "upheld" | "dismissed";
  reason: string; // what goes on the ledger, at most 280 bytes
  decidedAt: string;
  rulingHash?: Hex;
  tx?: Hex;
}

export class RetryLater extends Error {}

export interface Deps {
  chainId: number;
  ledger: Hex;
  arbiter: Hex;
  codeRef: string;
  blockNumber: () => Promise<bigint>;
  fetchText: (uri: string) => Promise<string>;
  refutationReason: (claimId: number) => Promise<string>;
  now: () => number; // unix seconds
}

const cap = (s: string, bytes = 280) => {
  const b = Buffer.from(s);
  return b.length <= bytes ? s : `${b.subarray(0, bytes - 3).toString("utf8").replace(/\uFFFD+$/, "")}...`;
};
const sha = (s: string): Hex => keccak256(stringToBytes(s));

/** Rules one escalated claim. Throws RetryLater when a file it needs cannot be read yet. */
export async function rule(c: ClaimOnChain, d: Deps): Promise<RulingRecord> {
  const readAtBlock = (await d.blockNumber()).toString();
  const deadline = Number(c.escalatedAt) + ESCALATION_WINDOW_S;
  const base: Omit<RulingRecord, "checks" | "indexes" | "upheld" | "price" | "outcome" | "reason" | "inputs"> = {
    kind: "footnote-ruling/1",
    arbiter: d.arbiter,
    operatedBy: "operated by the Footnote team; deterministic, re-runnable from this record, the files it names and the ledger",
    codeRef: d.codeRef,
    chainId: d.chainId,
    ledger: d.ledger,
    readAtBlock,
    claim: { id: c.id, sourceId: c.sourceId, payer: c.payer, answerId: c.answerId, indexes: c.indexes, price: c.price.toString(), version: c.version, escalatedAt: c.escalatedAt.toString(), evidenceUri: c.evidenceUri, evidenceHash: c.evidenceHash },
    decidedAt: new Date(d.now() * 1000).toISOString(),
  };
  const checks = { evidenceFetched: false, evidenceHashMatches: false, evidenceParsed: false, sameClaim: false, answerIdMatches: false, payerSigned: false };
  const refutationReason = await d.refutationReason(c.id).catch(() => "");
  const inputs: RulingRecord["inputs"] = { evidenceSha: null, refutationReason, batchFiles: [], sourceRoots: [] };
  const dismiss = (reason: string, indexes: RulingRecord["indexes"] = c.indexes.map((i) => ({ index: i, upheld: false, reason, checks: { inEvidence: false, proof: false, receipt: false, used: false, notRecorded: false, sentencesUnpaid: false } }))): RulingRecord => ({
    ...base,
    inputs,
    checks,
    indexes,
    upheld: [],
    price: "0",
    outcome: "dismissed",
    reason: cap(`dismissed: ${reason}`),
  });

  // 1. the evidence: the bytes whose hash the claimant committed at filing
  let bytes: string;
  try {
    bytes = await d.fetchText(c.evidenceUri);
  } catch (e) {
    if (d.now() < deadline - 3600) throw new RetryLater(`evidence could not be fetched: ${(e as Error).message}`);
    return dismiss("the claimant's evidence could not be fetched before the deadline");
  }
  checks.evidenceFetched = true;
  inputs.evidenceSha = sha(bytes);
  if (evidenceHashOf(bytes).toLowerCase() !== c.evidenceHash.toLowerCase()) return dismiss("the evidence served is not the evidence committed at filing");
  checks.evidenceHashMatches = true;
  const parsed = parseEvidence(bytes);
  if (!parsed.ok) return dismiss(parsed.reason);
  checks.evidenceParsed = true;
  const e: ClaimEvidence = parsed.evidence;
  if (e.chainId !== d.chainId || e.ledger.toLowerCase() !== d.ledger.toLowerCase() || e.sourceId.toLowerCase() !== c.sourceId.toLowerCase() || e.answer.payer.toLowerCase() !== c.payer.toLowerCase()) return dismiss("the evidence is about another ledger, source or payer");
  checks.sameClaim = true;
  const id = answerIdOf(e.answer.question, e.answer.sentences, e.answer.createdAt, e.answer.payer, { chainId: d.chainId, ledger: d.ledger });
  if (id.toLowerCase() !== c.answerId.toLowerCase()) return dismiss("the answer in the evidence does not give the claimed answer id");
  checks.answerIdMatches = true;
  if (!(await answerSignedBy(id, e.answer.signature, c.payer))) return dismiss("the answer is not signed by the payer");
  checks.payerSigned = true;

  // 2. the source's roots, version by version
  // only content the source had registered when the answer was written can be claimed (code review M6)
  const src = await getSource(c.sourceId);
  const versions = Math.min(src?.version ?? c.version, 64);
  const createdAtS = Math.floor(Date.parse(e.answer.createdAt) / 1000);
  const history = await priceHistory(c.sourceId).catch(() => []);
  for (let v = 1; v <= versions; v++) {
    const since = history.find((h) => h.version === v);
    if (!since || Number(since.at) > createdAtS + 5) continue;
    const r = await versionRoot(c.sourceId, v);
    if (!/^0x0+$/.test(r)) inputs.sourceRoots.push(r);
  }

  // 3. receipts: the digest must be what was signed, and the payer's signature must hold
  const signed = new Map<string, boolean>();
  for (const r of e.receipts) {
    const fields = { ...r.fields, price: BigInt(r.fields.price) };
    const ok = receiptDigest(fields).toLowerCase() === r.digest.toLowerCase() && (await verifyReceipt(fields, r.signature));
    signed.set(r.digest.toLowerCase(), ok);
  }

  // 4. what the payer recorded: per answer on the ledger, and in the batches its refutation names (verified on-chain)
  const inBatches = new Map<string, number>(); // `${sourceId}:${index}` -> batch id
  // every batch of this payer for the sources the answer cites, named in the refutation or not (code review H3)
  const sourcesOfInterest = new Set([c.sourceId.toLowerCase(), ...e.answer.sentences.flatMap((s) => s.cites.flatMap((x) => (x.sourceId ? [String(x.sourceId).toLowerCase()] : [])))]);
  const batchIds = new Set(batchIdsInReason(refutationReason));
  const n = await batchCount();
  for (let id = n - 1; id >= 0 && id >= n - 500; id--) {
    const b = await getBatch(id).catch(() => undefined);
    if (b && b.payer.toLowerCase() === c.payer.toLowerCase() && sourcesOfInterest.has(b.sourceId.toLowerCase())) batchIds.add(id);
  }
  const lastHour = d.now() >= deadline - 3600;
  for (const batchId of batchIds) {
    const b = await getBatch(batchId).catch(() => undefined);
    if (!b || b.payer.toLowerCase() !== c.payer.toLowerCase()) continue; // not the payer's batch: names nothing
    let text: string;
    try {
      text = await d.fetchText(b.uri);
    } catch (err) {
      // an unreachable batch file is never read as "not recorded" while there is time to retry; serving it is the
      // payer's job, so in the last hour before the deadline it counts as not shown (code review H2)
      if (!lastHour) throw new RetryLater(`batch ${batchId} could not be fetched: ${(err as Error).message}`);
      inputs.batchFiles.push({ id: batchId, uri: b.uri, hash: "0x" as Hex });
      continue;
    }
    inputs.batchFiles.push({ id: batchId, uri: b.uri, hash: sha(text) });
    let file: { entries?: { answerId?: string; index?: number; textHash?: string; leafProof?: string[] }[] };
    try {
      file = JSON.parse(text);
    } catch {
      continue;
    }
    for (const en of (Array.isArray(file.entries) ? file.entries : []).slice(0, 1000)) {
      if (String(en.answerId).toLowerCase() !== c.answerId.toLowerCase() || !Number.isInteger(en.index) || typeof en.textHash !== "string" || !Array.isArray(en.leafProof)) continue;
      if (await verifyBatchCitationOnChain(batchId, c.answerId, en.index!, en.textHash as Hex, en.leafProof as Hex[]).catch(() => false)) inBatches.set(`${b.sourceId.toLowerCase()}:${en.index}`, batchId);
    }
  }
  const citedCache = new Map<string, boolean>();
  const recordedAt = async (sourceId: Hex, index: number) => {
    const k = `${sourceId.toLowerCase()}:${index}`;
    if (inBatches.has(k)) return true;
    if (!citedCache.has(k)) citedCache.set(k, await isCited(c.payer, c.answerId, sourceId, index));
    return citedCache.get(k)!;
  };
  const recordedHere = new Map<number, boolean>();
  for (const i of c.indexes) recordedHere.set(i, await recordedAt(c.sourceId, i));
  // a sentence is already paid for if a citation the signed answer names for it is recorded (code review H1):
  // the claimant's own list of citations is not used
  const paidSentences = new Set<number>();
  for (const [i, s] of e.answer.sentences.entries()) {
    for (const x of s.cites.slice(0, 20)) {
      if (paidSentences.has(i) || !x.sourceId || x.index === undefined) continue;
      if (await recordedAt(x.sourceId as Hex, x.index)) paidSentences.add(i);
    }
  }

  // 5. judge each claimed index
  const judged = c.indexes.map((i) => judgeIndex(i, e, { sourceRoots: inputs.sourceRoots, receiptSignedByPayer: (dg) => signed.get(dg.toLowerCase()) === true, recorded: (x) => recordedHere.get(x) === true, paidSentences }));
  const indexes: RulingRecord["indexes"] = [];
  const prices: bigint[] = [];
  for (const j of judged) {
    if (j.upheld && j.issuedAt !== undefined) {
      const at = await priceAt(c.sourceId, j.issuedAt);
      if (at) prices.push(at.pricePerCitation);
      indexes.push({ ...j, ...(at ? { priceAtReceipt: at.pricePerCitation.toString() } : {}) });
    } else indexes.push(j);
  }
  const upheld = judged.filter((j) => j.upheld).map((j) => j.index).sort((a, b) => a - b);
  if (!upheld.length) return { ...dismiss(judged[0]?.reason ?? "nothing claimed", indexes), checks };
  const price = rulingPrice(c.price, prices);
  return {
    ...base,
    inputs,
    checks,
    indexes,
    upheld,
    price: price.toString(),
    outcome: "upheld",
    reason: cap(`upheld #${upheld.join(", #")} at ${price} units; ${upheld.length < c.indexes.length ? `${c.indexes.length - upheld.length} not upheld; ` : ""}record at /arbiter/rulings/${c.id}`),
  };
}

/** The record with its hash filled in (the hash covers everything but itself and the tx). */
export function sealed(r: RulingRecord): RulingRecord {
  return { ...r, rulingHash: rulingHashOf(r as unknown as Record<string, unknown>).hash };
}
