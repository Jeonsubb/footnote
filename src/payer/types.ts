import type { Hex } from "viem";
import type { PassageKind } from "../shared/content.ts";

/** A passage offered by a publisher agent, with everything needed to prove it. */
export interface Candidate {
  pid: string; // short id used in prompts, e.g. "P3"
  slug: string;
  publisher: string;
  sourceId: Hex;
  index: number;
  doc: string;
  url: string;
  text: string;
  proof: Hex[];
  score: number;
  pricePerCitation: bigint;
  kind?: PassageKind; // text when absent
  loc?: string;
  /** From an open (not yet admitted) source found by discovery: unvetted, identified by its proven origin (design 005, D). */
  open?: boolean;
  origin?: string;
}

export interface DraftSentence {
  text: string;
  /** In a published answer each citation also names its passage (source id, index), inside the signed answer id. */
  cites: { pid: string; quote: string; sourceId?: Hex; index?: number }[];
}

export interface Draft {
  mode: "llm" | "extractive";
  model?: string;
  note?: string; // why the model was not used, when it was configured but failed
  sentences: DraftSentence[];
}

export interface CheckedCitation {
  pid: string;
  slug: string;
  publisher: string;
  sourceId: Hex;
  index: number;
  url: string;
  passage: string;
  quote: string;
  sentence: number; // index into the answer's sentences
  kind?: PassageKind; // absent on answers written before content kinds
  loc?: string;
  open?: boolean; // the source was an open, unvetted one
  origin?: string;
  proofOk: boolean; // passage is in the content root registered on-chain
  quoteOk: boolean; // quote appears verbatim in the passage
  supportOk: boolean; // the passage supports the sentence
  supportBy: string; // which checker decided, e.g. "judges: a + b" or "lexical 0.71"
  billable: boolean;
  reason?: string;
}

export interface SourceCharge {
  slug: string;
  publisher: string;
  sourceId: Hex;
  indexes: number[];
  count: number;
  pricePerCitation: bigint;
  amount: bigint;
  recordTx?: Hex;
  error?: string;
  /** How it is recorded: one transaction for this answer, or queued and written in a batch (design 004, A3). */
  mode?: "each" | "batch" | "claim" | "ruling";
  queued?: boolean; // waiting in the batch queue
  batch?: { id: number; tx: Hex; root: Hex }; // the batch that recorded it
  claimId?: number; // recorded by accepting a publisher's claim, or by the arbiter upholding it (mode "ruling")
}

/** One signed receipt: which passages the payer asked a publisher for. The publisher holds the signature. */
export interface AccessEntry {
  slug: string;
  publisher: string;
  sourceId: Hex;
  contentRoot: Hex;
  chainId: number;
  ledger: Hex;
  indexes: number[];
  issuedAt: number;
  digest: Hex;
  nonce?: Hex;
  /** requested: signed and sent; served: the publisher answered; failed: it did not (the signature was still sent). */
  status?: "requested" | "served" | "failed";
  verified?: number[]; // of the signed passages, the ones that arrived and proved against the ledger's root
  error?: string;
  reused?: boolean; // signed for an earlier answer; the passages were kept and not requested again
}

/** A citation of a sentence that was not published: which passage, and how the checks went. Never the passage's text. */
export interface LeftOutCitation {
  publisher: string;
  slug: string;
  sourceId: Hex;
  index: number;
  proofOk: boolean;
  quoteOk: boolean;
  supportOk: boolean;
  supportBy: string;
}

export interface LeftOut {
  /** The sentence, kept only when it shares no wording with any passage the agent was served. */
  text?: string;
  reason: string;
  citations: LeftOutCitation[];
}

export interface AnswerRecord {
  id: Hex;
  question: string;
  createdAt: string;
  mode: Draft["mode"];
  model?: string;
  note?: string;
  sentences: DraftSentence[];
  citations: CheckedCitation[];
  charges: SourceCharge[];
  access?: AccessEntry[]; // absent on answers recorded before receipts existed
  /** Sentences the model wrote that were not published, with the reason and the checks of their citations. */
  leftOut?: LeftOut[];
  total: bigint;
  payer: Hex;
  /** The payer's signature over the answer id (design 004, review change 1). Absent on answers written before it. */
  signature?: Hex;
  /** Open (unvetted) sources that received this question, identified by their proven origin (design 005, decision 10). */
  openSources?: { sourceId: Hex; origin: string; name: string }[];
  /** Passages read from publishers that charge for reading, queued for the reads record. */
  reads?: { slug: string; publisher: string; sourceId: Hex; passages: number; readPrice: bigint; amount: bigint; receipt: Hex; tx?: Hex }[];
}

export interface SettlementRecord {
  id: number; // settlement id on the ledger
  slug: string;
  publisher: string;
  sourceId: Hex;
  amount: bigint;
  flowId: string;
  paymentRequestId: string;
  tokenTotalRaw: bigint;
  settleTx?: Hex;
  settleChainId?: number;
  reportTx: Hex;
  confirmTx?: Hex;
  status: "reported" | "confirmed" | "rejected";
  hspMode: "sim" | "real";
  createdAt: string;
  note?: string;
}
