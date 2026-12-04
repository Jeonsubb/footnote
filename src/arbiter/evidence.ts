/**
 * Claim evidence and the rule both sides apply to it (design 005, review decisions 1-3).
 *
 * The publisher writes the evidence file when it files a claim and commits its keccak256 on the ledger
 * (`evidenceHash`); the arbiter fetches the same bytes, checks the hash, and applies `judgeIndex` to every
 * claimed passage. Everything here is pure (no chain, no network) so a ruling can be re-run by anyone from the
 * evidence file, the ledger facts listed in the ruling record, and this code.
 *
 * The rule, per claimed passage index:
 *   1. the passage is in the evidence, its text hashes (with its kind) to the textHash given, and it proves
 *      against the content root of a receipt that covers it;
 *   2. a usage-0 receipt (read to answer) signed by the payer for this source names the index; its contentRoot is
 *      one the source had on the ledger when the answer was written; it was issued at most 5 s after the answer's createdAt;
 *   3. the answer uses the passage (repeats its wording, or for a data row states two of its values not given by
 *      the question);
 *   4. the passage is not recorded for that answer by the payer (per answer or in a verified batch);
 *   5. not every sentence that carries the passage's wording already carries a recorded citation (if they all do,
 *      the sentence is paid for already, by whichever source).
 * Training receipts (usage 1) are never evidence for a claim.
 */
import { keccak256, stringToBytes, type Hex } from "viem";
import { passageHash, usesRow, type PassageKind } from "../shared/content.ts";
import { leafOf, verifyProof } from "../shared/merkle.ts";
import { coverage, indexText, reproduces, sharesWording } from "../shared/text.ts";

export const EVIDENCE_KIND = "footnote-claim-evidence/1";
/** A receipt may be issued this long after the answer's createdAt (clock skew between the two agents). */
/** A receipt is signed before the answer is written; a few seconds of clock difference are allowed (code review M6). */
export const RECEIPT_AFTER_ANSWER_S = 5;
export const MAX_EVIDENCE_BYTES = 512 * 1024;

export interface EvidenceAnswer {
  question: string;
  sentences: { text: string; cites: { pid: string; quote: string; sourceId?: string; index?: number }[] }[];
  createdAt: string;
  payer: Hex;
  signature: Hex;
}

export interface EvidencePassage {
  index: number;
  kind: PassageKind;
  text: string;
  textHash: Hex;
  proof: Hex[];
  contentRoot: Hex; // the root the proof is for
  version: number; // the source's version with that root
}

/** Everything a usage-0 access receipt signed, as the publisher stored it (prices as decimal strings). */
export interface EvidenceReceipt {
  digest: Hex;
  fields: { chainId: number; ledger: Hex; sourceId: Hex; contentRoot: Hex; payer: Hex; indexes: number[]; issuedAt: number; nonce: Hex; usage: 0; price: string };
  signature: Hex;
}

export interface ClaimEvidence {
  kind: typeof EVIDENCE_KIND;
  chainId: number;
  ledger: Hex;
  sourceId: Hex;
  slug: string;
  filedAt: string;
  answer: EvidenceAnswer;
  /** Citations the answer's page lists (sentence, source, passage); each is checked on the ledger before it counts. */
  answerCitations: { sentence: number; sourceId: Hex; index: number }[];
  passages: EvidencePassage[];
  receipts: EvidenceReceipt[];
}

/** The exact bytes that are published and hashed. Key order is fixed by construction; nothing is re-serialised later. */
export function evidenceBytes(e: ClaimEvidence): string {
  return JSON.stringify(e, null, 1);
}

export const evidenceHashOf = (bytes: string): Hex => keccak256(stringToBytes(bytes));

const hex32 = (v: unknown): v is Hex => typeof v === "string" && /^0x[0-9a-fA-F]{64}$/.test(v);
const addr = (v: unknown): v is Hex => typeof v === "string" && /^0x[0-9a-fA-F]{40}$/.test(v);
const sig = (v: unknown): v is Hex => typeof v === "string" && /^0x[0-9a-fA-F]{130}$/.test(v);
const int = (v: unknown, max = 2 ** 32): v is number => Number.isInteger(v) && (v as number) >= 0 && (v as number) < max;
const KINDS = new Set(["text", "code", "transcript", "data"]);

/** Parses evidence bytes, or says why they are not evidence. Shapes and sizes only; the rule checks the content. */
export function parseEvidence(bytes: string): { ok: true; evidence: ClaimEvidence } | { ok: false; reason: string } {
  if (bytes.length > MAX_EVIDENCE_BYTES) return { ok: false, reason: "evidence larger than 512 KB" };
  let o: ClaimEvidence;
  try {
    o = JSON.parse(bytes) as ClaimEvidence;
  } catch {
    return { ok: false, reason: "evidence is not JSON" };
  }
  const bad = (why: string) => ({ ok: false as const, reason: `evidence: ${why}` });
  if (!o || o.kind !== EVIDENCE_KIND) return bad("unknown kind");
  if (!int(o.chainId) || !addr(o.ledger) || !hex32(o.sourceId) || typeof o.filedAt !== "string") return bad("chain, ledger, source or time missing");
  const a = o.answer;
  if (!a || typeof a.question !== "string" || typeof a.createdAt !== "string" || !addr(a.payer) || !sig(a.signature) || !Array.isArray(a.sentences) || a.sentences.length === 0 || a.sentences.length > 60) return bad("answer malformed");
  for (const s of a.sentences) if (!s || typeof s.text !== "string" || s.text.length > 4000 || !Array.isArray(s.cites) || s.cites.length > 20 || !s.cites.every((c) => c && typeof c.pid === "string" && typeof c.quote === "string" && (c.sourceId === undefined || hex32(c.sourceId)) && (c.index === undefined || int(c.index)))) return bad("a sentence is malformed");
  if (!Array.isArray(o.answerCitations) || o.answerCitations.length > 200 || !o.answerCitations.every((c) => c && int(c.sentence, 60) && hex32(c.sourceId) && int(c.index))) return bad("answer citations malformed");
  if (!Array.isArray(o.passages) || o.passages.length === 0 || o.passages.length > 16) return bad("passages missing or too many");
  for (const p of o.passages) if (!p || !int(p.index) || !KINDS.has(p.kind) || typeof p.text !== "string" || p.text.length > 20_000 || !hex32(p.textHash) || !Array.isArray(p.proof) || p.proof.length > 64 || !p.proof.every(hex32) || !hex32(p.contentRoot) || !int(p.version)) return bad("a passage is malformed");
  if (!Array.isArray(o.receipts) || o.receipts.length > 64) return bad("receipts malformed");
  for (const r of o.receipts) {
    const f = r?.fields;
    if (!r || !hex32(r.digest) || !sig(r.signature) || !f || !int(f.chainId) || !addr(f.ledger) || !hex32(f.sourceId) || !hex32(f.contentRoot) || !addr(f.payer) || !Array.isArray(f.indexes) || f.indexes.length > 16 || !f.indexes.every((i) => int(i)) || !int(f.issuedAt, 2 ** 53) || !hex32(f.nonce) || f.usage !== 0 || typeof f.price !== "string" || !/^\d{1,20}$/.test(f.price)) return bad("a receipt is malformed");
  }
  return { ok: true, evidence: o };
}

/** Indexes of the sentences that carry a passage: its wording (for a data row, its values); if it only shows across a sentence boundary, the one that carries most of it. */
export function carryingSentences(p: { kind: PassageKind; text: string }, sentences: string[], question: string): number[] {
  const own = sentences.map((s, i) => ({ s, i })).filter(({ s }) => (p.kind === "data" ? usesRow(p.text, [s], { question }) : sharesWording(p.text, s)));
  if (own.length) return own.map((x) => x.i);
  let best = -1;
  let share = 0;
  sentences.forEach((s, i) => {
    const c = coverage(p.text, indexText([s])).share;
    if (c > share) {
      share = c;
      best = i;
    }
  });
  return best >= 0 ? [best] : [];
}

/** Whether the answer uses the passage, by the rule the payer applies before publishing and the publisher in its audit. */
export function answerUses(p: { kind: PassageKind; text: string }, sentences: string[], question: string): boolean {
  return p.kind === "data" ? usesRow(p.text, sentences, { question }) : reproduces(p.text, sentences);
}

export interface IndexFacts {
  /** The contentRoots the source had on the ledger (versionRoot for every version up to the current one). */
  sourceRoots: Hex[];
  /** Whether a receipt's signature is the payer's over exactly these fields (verifyReceipt, usage 0). */
  receiptSignedByPayer: (digest: Hex) => boolean;
  /** Whether the ledger, or a batch named by the payer and verified on-chain, records (answer, this source, index) for the payer. */
  recorded: (index: number) => boolean;
  /** Sentences that carry at least one citation recorded on the ledger for this answer and payer. */
  paidSentences: Set<number>;
}

export interface IndexJudgement {
  index: number;
  upheld: boolean;
  reason: string;
  receipt?: Hex; // the covering receipt (the earliest)
  issuedAt?: number;
  checks: { inEvidence: boolean; proof: boolean; receipt: boolean; used: boolean; notRecorded: boolean; sentencesUnpaid: boolean };
}

/**
 * Judges one claimed index against the evidence and the ledger facts. Pure: the same inputs give the same
 * judgement, which is what makes a ruling re-runnable.
 */
export function judgeIndex(index: number, e: ClaimEvidence, facts: IndexFacts): IndexJudgement {
  const checks = { inEvidence: false, proof: false, receipt: false, used: false, notRecorded: false, sentencesUnpaid: false };
  const out = (upheld: boolean, reason: string, extra: Partial<IndexJudgement> = {}): IndexJudgement => ({ index, upheld, reason, checks, ...extra });
  const p = e.passages.find((x) => x.index === index);
  if (!p) return out(false, "the passage is not in the evidence");
  checks.inEvidence = true;
  if (passageHash(p.kind, p.text).toLowerCase() !== p.textHash.toLowerCase()) return out(false, "the passage text does not hash to the textHash given (with its kind)");
  const roots = new Set(facts.sourceRoots.map((r) => r.toLowerCase()));
  if (!roots.has(p.contentRoot.toLowerCase())) return out(false, "the passage's content root was never this source's root on the ledger");
  if (!verifyProof(p.proof, p.contentRoot, leafOf(e.sourceId, p.index, p.textHash))) return out(false, "the passage does not prove against its content root");
  checks.proof = true;

  const createdAt = Math.floor(Date.parse(e.answer.createdAt) / 1000);
  const covering = e.receipts
    .filter((r) => r.fields.usage === 0 && r.fields.payer.toLowerCase() === e.answer.payer.toLowerCase() && r.fields.sourceId.toLowerCase() === e.sourceId.toLowerCase())
    .filter((r) => r.fields.chainId === e.chainId && r.fields.ledger.toLowerCase() === e.ledger.toLowerCase())
    .filter((r) => r.fields.indexes.includes(index) && r.fields.contentRoot.toLowerCase() === p.contentRoot.toLowerCase())
    .filter((r) => Number.isFinite(createdAt) && r.fields.issuedAt <= createdAt + RECEIPT_AFTER_ANSWER_S)
    .filter((r) => facts.receiptSignedByPayer(r.digest))
    .sort((a, b) => a.fields.issuedAt - b.fields.issuedAt);
  const rc = covering[0];
  if (!rc) return out(false, "no read receipt signed by the payer, before the answer, names this passage of this content version");
  checks.receipt = true;
  const extra = { receipt: rc.digest, issuedAt: rc.fields.issuedAt };

  const sentences = e.answer.sentences.map((s) => s.text);
  if (!answerUses(p, sentences, e.answer.question)) return out(false, "the answer does not repeat this passage (or, for a data row, state its values)", extra);
  checks.used = true;
  if (facts.recorded(index)) return out(false, "the payer recorded this passage for this answer", extra);
  checks.notRecorded = true;
  const carriers = carryingSentences(p, sentences, e.answer.question);
  if (carriers.length && carriers.every((i) => facts.paidSentences.has(i))) return out(false, `every sentence that carries it (${carriers.map((i) => i + 1).join(", ")}) already carries a recorded citation`, extra);
  checks.sentencesUnpaid = true;
  return out(true, "used without being recorded, after a read receipt for it", extra);
}

/** `batch:<id>` tokens in a refutation reason: the payer's batches that it says recorded the claimed passages. */
export function batchIdsInReason(reason: string | undefined): number[] {
  return [...new Set([...(reason ?? "").matchAll(/\bbatch[:#](\d{1,9})\b/gi)].map((m) => Number(m[1])))].slice(0, 20);
}

/** The ruling price: never above the price stored in the claim, nor above the price in effect when the covering receipt was issued. */
export function rulingPrice(claimPrice: bigint, pricesAtReceipts: bigint[]): bigint {
  return pricesAtReceipts.reduce((m, p) => (p < m ? p : m), claimPrice);
}

/** Canonical bytes of a ruling record without its own hash, and that hash. */
export function rulingHashOf(record: Record<string, unknown>): { bytes: string; hash: Hex } {
  const { rulingHash: _h, tx: _t, ...rest } = record as Record<string, unknown> & { rulingHash?: unknown; tx?: unknown };
  const bytes = JSON.stringify(rest, (_k, v) => (typeof v === "bigint" ? v.toString() : v), 1);
  return { bytes, hash: keccak256(stringToBytes(bytes)) };
}
