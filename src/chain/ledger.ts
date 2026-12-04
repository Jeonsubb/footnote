import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { decodeEventLog, encodeAbiParameters, hashMessage, keccak256, stringToBytes, type Hex, type TransactionReceipt } from "viem";
import type { PrivateKeyAccount } from "viem/accounts";
import { envOpt, paths, settings } from "../shared/config.ts";
import type { Payee } from "../shared/operator.ts";
import { FootnoteLedgerAbi } from "./artifacts.ts";
import { hskChain, publicClient, walletFor } from "./client.ts";

export interface SourceOnChain {
  owner: Hex;
  payTo: Hex;
  pricePerCitation: bigint;
  /** Price per passage served, in token base units; 0 means reads are free. */
  pricePerRead: bigint;
  /** Price per passage ingested for training (usage-1 receipts); 0 means the source is not licensed for training. */
  pricePerTrain: bigint;
  passageCount: number;
  version: number;
  active: boolean;
  /** Retired for good: cannot be reactivated; its bond unlocks at `bondUnlockAt`. */
  retired: boolean;
  /** Unix seconds; 0 until the source is retired. */
  bondUnlockAt: bigint;
  /** Native currency (wei) held as this source's bond. */
  bond: bigint;
  contentRoot: Hex;
  uri: string;
}

export interface Tab {
  due: bigint;
  reported: bigint;
  paid: bigint;
  /** All citations: proven per answer, batched, and accepted claims. */
  citations: bigint;
  /** Part of `citations` recorded through batches (no on-chain proof). */
  batched: bigint;
  /** Passages paid for as reads; not part of `citations`. */
  reads: bigint;
  /** Passages paid for as training ingestion; not part of `citations` or `reads`. */
  trained: bigint;
}

export interface BatchOnChain {
  id: number;
  payer: Hex;
  sourceId: Hex;
  root: Hex;
  /** The source's content root when the batch was recorded; its passages prove against this. */
  contentRoot: Hex;
  count: number;
  price: bigint;
  version: number;
  at: bigint;
  uri: string;
}

/** 0 none, 1 open, 2 accepted, 3 refuted, 4 withdrawn, 5 escalated, 6 upheld, 7 dismissed, 8 expired, 9 mooted */
export type ClaimStatus = 0 | 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9;
export const CLAIM_STATUS = ["none", "open", "accepted", "refuted", "withdrawn", "escalated", "upheld", "dismissed", "expired", "mooted"] as const;

export interface ClaimOnChain {
  id: number;
  sourceId: Hex;
  payer: Hex;
  claimant: Hex;
  answerId: Hex;
  /** Price per citation when the claim was filed; acceptance charges this, a ruling at most this. */
  price: bigint;
  version: number;
  filedAt: bigint;
  /** Last change of status. */
  decidedAt: bigint;
  refutedAt: bigint;
  escalatedAt: bigint;
  ruledAt: bigint;
  status: ClaimStatus;
  /** Strictly ascending. */
  indexes: number[];
  evidenceUri: string;
  /** Hash of the evidence file, committed at filing. */
  evidenceHash: Hex;
  /** Hash of the arbiter's published ruling record (zero until ruled). */
  rulingHash: Hex;
  /** Who paid the escalation fee (zero until escalated). */
  escalator: Hex;
}

export interface SettlementOnChain {
  id: number;
  payer: Hex;
  sourceId: Hex;
  amount: bigint;
  hspPaymentId: Hex;
  settleTx: Hex;
  settleChainId: bigint;
  reportedAt: bigint;
  decidedAt: bigint;
  status: number; // 1 reported, 2 confirmed, 3 rejected
}

export interface CitationArg {
  index: number;
  textHash: Hex;
  proof: Hex[];
}

const base = () => ({ address: settings.ledger(), abi: FootnoteLedgerAbi }) as const;

export const paymentIdHash = (paymentRequestId: string): Hex => keccak256(stringToBytes(paymentRequestId));

export async function getSource(sourceId: Hex): Promise<SourceOnChain | null> {
  const s = await publicClient().readContract({ ...base(), functionName: "getSource", args: [sourceId] });
  if (s.owner === "0x0000000000000000000000000000000000000000") return null;
  return { owner: s.owner, payTo: s.payTo, pricePerCitation: s.pricePerCitation, pricePerRead: s.pricePerRead, pricePerTrain: s.pricePerTrain, passageCount: s.passageCount, version: s.version, active: s.active, retired: s.retired, bondUnlockAt: s.bondUnlockAt, bond: s.bond, contentRoot: s.contentRoot, uri: s.uri };
}

/** Smallest bond (wei) a source must deposit to register. */
export function minBond(): Promise<bigint> {
  return publicClient().readContract({ ...base(), functionName: "minBond" });
}

export async function listSourceIds(): Promise<Hex[]> {
  const n = await publicClient().readContract({ ...base(), functionName: "sourceCount" });
  const ids: Hex[] = [];
  for (let i = 0n; i < n; i++) ids.push(await publicClient().readContract({ ...base(), functionName: "sourceIds", args: [i] }));
  return ids;
}

export async function tabOf(payer: Hex, sourceId: Hex): Promise<Tab> {
  const t = await publicClient().readContract({ ...base(), functionName: "tabOf", args: [payer, sourceId] });
  return { due: t.due, reported: t.reported, paid: t.paid, citations: t.citations, batched: t.batched, reads: t.reads, trained: t.trained };
}

export async function getSettlement(id: number): Promise<SettlementOnChain> {
  const s = await publicClient().readContract({ ...base(), functionName: "getSettlement", args: [BigInt(id)] });
  return { id, payer: s.payer, sourceId: s.sourceId, amount: s.amount, hspPaymentId: s.hspPaymentId, settleTx: s.settleTx, settleChainId: s.settleChainId, reportedAt: s.reportedAt, decidedAt: s.decidedAt, status: s.status };
}

export async function settlementCount(): Promise<number> {
  return Number(await publicClient().readContract({ ...base(), functionName: "settlementCount" }));
}

export async function verifyPassageOnChain(sourceId: Hex, c: CitationArg): Promise<boolean> {
  return publicClient().readContract({ ...base(), functionName: "verifyPassage", args: [sourceId, c.index, c.textHash, c.proof] });
}

async function sendForReceipt(account: PrivateKeyAccount, functionName: string, args: readonly unknown[], value?: bigint): Promise<TransactionReceipt> {
  const wallet = walletFor(account);
  // simulate first so a revert surfaces as a readable error instead of a failed transaction
  const { request } = await publicClient().simulateContract({ ...base(), functionName, args, account, ...(value ? { value } : {}) } as never);
  const hash = await wallet.writeContract({ ...(request as object), chain: hskChain(), account } as never);
  const receipt = await publicClient().waitForTransactionReceipt({ hash, timeout: 90_000 });
  if (receipt.status !== "success") throw new Error(`${functionName} reverted in ${hash}`);
  return receipt;
}

async function send(account: PrivateKeyAccount, functionName: string, args: readonly unknown[], value?: bigint): Promise<Hex> {
  return (await sendForReceipt(account, functionName, args, value)).transactionHash;
}

/** The first `eventName` log of this ledger in a receipt, decoded. */
function eventIn(receipt: TransactionReceipt, eventName: string): Record<string, unknown> {
  for (const log of receipt.logs) {
    if (log.address.toLowerCase() !== settings.ledger().toLowerCase()) continue;
    try {
      const ev = decodeEventLog({ abi: FootnoteLedgerAbi, data: log.data, topics: log.topics });
      if (ev.eventName === eventName) return ev.args as unknown as Record<string, unknown>;
    } catch {
      /* not one of this ABI's events */
    }
  }
  throw new Error(`transaction ${receipt.transactionHash} has no ${eventName} event`);
}

/** Registers a source; `bond` (wei, at least minBond()) is sent with the transaction. `trainPrice` 0 means no training licence. */
export function registerSource(account: PrivateKeyAccount, a: { sourceId: Hex; payTo: Hex; price: bigint; readPrice: bigint; trainPrice: bigint; root: Hex; count: number; uri: string; bond: bigint }) {
  return send(account, "registerSource", [a.sourceId, a.payTo, a.price, a.readPrice, a.trainPrice, a.root, a.count, a.uri], a.bond);
}

export function updateSource(account: PrivateKeyAccount, a: { sourceId: Hex; payTo: Hex; price: bigint; readPrice: bigint; trainPrice: bigint; root: Hex; count: number; active: boolean; uri: string }) {
  return send(account, "updateSource", [a.sourceId, a.payTo, a.price, a.readPrice, a.trainPrice, a.root, a.count, a.active, a.uri]);
}

/** The content root a source had at `version` (zero for a version that never existed). */
export function versionRoot(sourceId: Hex, version: number): Promise<Hex> {
  return publicClient().readContract({ ...base(), functionName: "versionRoot", args: [sourceId, version] });
}

export interface PriceEntry {
  /** Unix seconds of the block the terms were set in. */
  at: bigint;
  block: bigint;
  pricePerCitation: bigint;
  pricePerRead: bigint;
  pricePerTrain: bigint;
  version: number;
}

/** Every set of terms a source had, oldest first, from its SourceRegistered and SourceUpdated events. */
export async function priceHistory(sourceId: Hex): Promise<PriceEntry[]> {
  const pc = publicClient();
  const [reg, upd] = await Promise.all([eventLogs("SourceRegistered", sourceId), eventLogs("SourceUpdated", sourceId)]);
  const rows = [
    ...reg.map((l) => ({ l, version: 1 })),
    ...upd.map((l) => ({ l, version: Number((l.args as { version: number }).version) })),
  ].sort((x, y) => (x.l.blockNumber === y.l.blockNumber ? Number(x.l.logIndex) - Number(y.l.logIndex) : x.l.blockNumber! < y.l.blockNumber! ? -1 : 1));
  const times = new Map<bigint, bigint>();
  for (const b of new Set(rows.map((r) => r.l.blockNumber!))) times.set(b, (await pc.getBlock({ blockNumber: b })).timestamp);
  return rows.map(({ l, version }) => {
    const a = l.args as { pricePerCitation: bigint; pricePerRead: bigint; pricePerTrain: bigint };
    return { at: times.get(l.blockNumber!)!, block: l.blockNumber!, pricePerCitation: a.pricePerCitation, pricePerRead: a.pricePerRead, pricePerTrain: a.pricePerTrain, version };
  });
}

/** The terms in effect at `unixSeconds` (the last change at or before it), or undefined before registration. */
export async function priceAt(sourceId: Hex, unixSeconds: number | bigint): Promise<PriceEntry | undefined> {
  const t = BigInt(unixSeconds);
  let found: PriceEntry | undefined;
  for (const e of await priceHistory(sourceId)) if (e.at <= t) found = e;
  return found;
}

/** Takes a source out for good; its bond unlocks after seven days. */
export function retireSource(account: PrivateKeyAccount, sourceId: Hex) {
  return send(account, "retireSource", [sourceId]);
}

/** Pays the bond back to the owner, once, after retirement and the delay. */
export function withdrawBond(account: PrivateKeyAccount, sourceId: Hex) {
  return send(account, "withdrawBond", [sourceId]);
}

/** Records citations at the price and content version the payer saw; the ledger reverts if either changed. */
export function recordCitations(account: PrivateKeyAccount, answerId: Hex, sourceId: Hex, cites: CitationArg[], expectedPrice: bigint, expectedVersion: number) {
  return send(account, "recordCitations", [answerId, sourceId, cites, expectedPrice, expectedVersion]);
}

/**
 * Whether `payer` recorded a passage index of a source as cited by an answer (per answer, through
 * recordCitations or an accepted claim). Citations recorded in a batch are not marked here; they are
 * checked against the batch's published list and root (see batchLeaf, verifyBatchCitation).
 */
export function isCited(payer: Hex, answerId: Hex, sourceId: Hex, index: number): Promise<boolean> {
  return publicClient().readContract({ ...base(), functionName: "isCited", args: [payer, answerId, sourceId, index] });
}

/** Same as isCited, argument order of the v1 helper plus the payer. */
export const citedOnChain = (answerId: Hex, sourceId: Hex, index: number, payer: Hex) => isCited(payer, answerId, sourceId, index);

// ---------------------------------------------------------------- batches

/**
 * Leaf of one citation inside a batch. Must equal FootnoteLedger.batchLeafOf (pinned in
 * contracts/test/FootnoteLedgerV2.t.sol, test_batch_leaf_matches_typescript).
 */
export function batchLeaf(payer: Hex, answerId: Hex, sourceId: Hex, index: number, textHash: Hex): Hex {
  const inner = keccak256(
    encodeAbiParameters(
      [{ type: "address" }, { type: "bytes32" }, { type: "bytes32" }, { type: "uint32" }, { type: "bytes32" }],
      [payer.toLowerCase() as Hex, answerId, sourceId, index, textHash],
    ),
  );
  return keccak256(inner);
}

/** Records `count` citations without on-chain proofs; the batch list is published at `uri`. */
export async function recordCitationBatch(
  account: PrivateKeyAccount,
  a: { sourceId: Hex; root: Hex; count: number; expectedPrice: bigint; expectedVersion: number; uri: string },
): Promise<{ hash: Hex; batchId: number }> {
  const receipt = await sendForReceipt(account, "recordCitationBatch", [a.sourceId, a.root, a.count, a.expectedPrice, a.expectedVersion, a.uri]);
  return { hash: receipt.transactionHash, batchId: Number(eventIn(receipt, "CitationBatchRecorded").batchId) };
}

export async function getBatch(id: number): Promise<BatchOnChain> {
  const b = await publicClient().readContract({ ...base(), functionName: "getBatch", args: [BigInt(id)] });
  return { id, payer: b.payer, sourceId: b.sourceId, root: b.root, contentRoot: b.contentRoot, count: b.count, price: b.price, version: b.version, at: b.at, uri: b.uri };
}

export async function batchCount(): Promise<number> {
  return Number(await publicClient().readContract({ ...base(), functionName: "batchCount" }));
}

/** Whether a citation's leaf proves against a recorded batch's root (free view call). */
export function verifyBatchCitationOnChain(batchId: number, answerId: Hex, index: number, textHash: Hex, proof: Hex[]): Promise<boolean> {
  return publicClient().readContract({ ...base(), functionName: "verifyBatchCitation", args: [BigInt(batchId), answerId, index, textHash, proof] });
}

/** Whether this payer already recorded this batch root (or receipts root) for this source. */
export async function rootRecorded(kind: "batch" | "reads" | "training", payer: Hex, sourceId: Hex, root: Hex): Promise<boolean> {
  const key = keccak256(encodeAbiParameters([{ type: "address" }, { type: "bytes32" }, { type: "bytes32" }], [payer.toLowerCase() as Hex, sourceId, root]));
  const fn = kind === "batch" ? "batchRootUsed" : kind === "reads" ? "readsRootUsed" : "trainRootUsed";
  return publicClient().readContract({ ...base(), functionName: fn, args: [key] } as never) as Promise<boolean>;
}

// ------------------------------------------------------------------ reads

/**
 * Leaf of one paid-for receipt under a receiptsRoot: the receipt's digest and how many passages were
 * served under it. Must equal FootnoteLedger.readLeafOf (pinned in contracts/test/FootnoteLedgerV2.t.sol,
 * test_read_leaf_matches_typescript). The root is the sorted-pair Merkle root of these leaves (buildTree).
 */
export function readLeaf(receiptDigest: Hex, passages: number): Hex {
  return keccak256(keccak256(encodeAbiParameters([{ type: "bytes32" }, { type: "uint32" }], [receiptDigest, passages])));
}

/**
 * Pays for `passages` passages served under the receipts listed at `uri` (receipt digests with the
 * passages served under each); `receiptsRoot` is the Merkle root of their readLeaf()s.
 */
export function recordReads(account: PrivateKeyAccount, a: { sourceId: Hex; receiptsRoot: Hex; passages: number; expectedReadPrice: bigint; expectedVersion: number; uri: string }) {
  return send(account, "recordReads", [a.sourceId, a.receiptsRoot, a.passages, a.expectedReadPrice, a.expectedVersion, a.uri]);
}

export interface ReadsRecord {
  payer: Hex;
  sourceId: Hex;
  root: Hex;
  passages: number;
  price: bigint;
  amount: bigint;
  version: number;
  uri: string;
  txHash: Hex;
  blockNumber: bigint;
}

/** Block the ledger was deployed in, from LEDGER_DEPLOY_BLOCK or deployments/chain-<id>.json; 0 if unknown. */
function ledgerDeployBlock(): bigint {
  const fromEnv = envOpt("LEDGER_DEPLOY_BLOCK");
  if (fromEnv && /^\d+$/.test(fromEnv)) return BigInt(fromEnv);
  const file = resolve(paths.deployments, `chain-${settings.chainId()}.json`);
  if (!existsSync(file)) return 0n;
  try {
    const d = JSON.parse(readFileSync(file, "utf8")) as { FootnoteLedger?: { address?: string; block?: number } };
    return d.FootnoteLedger?.address?.toLowerCase() === settings.ledger().toLowerCase() && Number.isInteger(d.FootnoteLedger.block) ? BigInt(d.FootnoteLedger.block!) : 0n;
  } catch {
    return 0n;
  }
}

type LedgerEvent = "ReadsRecorded" | "TrainingRecorded" | "SourceRegistered" | "SourceUpdated";

/** This ledger's `eventName` logs, oldest first, optionally for one source (all four events index sourceId). */
async function eventLogs(eventName: LedgerEvent, sourceId?: Hex) {
  const pc = publicClient();
  const latest = await pc.getBlockNumber({ cacheTime: 0 }); // not the client's cached head: a record just mined must be seen
  const from = ledgerDeployBlock();
  const query = (fromBlock: bigint, toBlock: bigint) => pc.getContractEvents({ ...base(), eventName, args: sourceId ? { sourceId } : undefined, fromBlock, toBlock } as never);
  let logs: Awaited<ReturnType<typeof query>>;
  try {
    logs = await query(from, latest);
  } catch {
    // RPCs limit the block range of one query: walk it in steps
    logs = [];
    const step = 50_000n;
    for (let b = from; b <= latest; b += step) logs.push(...(await query(b, b + step - 1n > latest ? latest : b + step - 1n)));
  }
  return logs as unknown as { args: Record<string, unknown>; transactionHash: Hex | null; blockNumber: bigint | null; logIndex: number | null }[];
}

async function receiptRecords(eventName: "ReadsRecorded" | "TrainingRecorded", sourceId?: Hex): Promise<ReadsRecord[]> {
  return (await eventLogs(eventName, sourceId)).map((l) => {
    const a = l.args as { payer: Hex; sourceId: Hex; receiptsRoot: Hex; passages: number; price: bigint; amount: bigint; version: number; uri: string };
    return { payer: a.payer, sourceId: a.sourceId, root: a.receiptsRoot, passages: Number(a.passages), price: a.price, amount: a.amount, version: Number(a.version), uri: a.uri, txHash: l.transactionHash!, blockNumber: l.blockNumber! };
  });
}

/** Every ReadsRecorded event of this ledger, oldest first, optionally for one source. */
export function readsRecords(sourceId?: Hex): Promise<ReadsRecord[]> {
  return receiptRecords("ReadsRecorded", sourceId);
}

/** Every TrainingRecorded event of this ledger, oldest first, optionally for one source (same shape as reads). */
export function trainingRecords(sourceId?: Hex): Promise<ReadsRecord[]> {
  return receiptRecords("TrainingRecorded", sourceId);
}

/**
 * Pays for `passages` passages ingested for training under the usage-1 receipts listed at `uri`; same leaf
 * (readLeaf) and root rules as recordReads. A root already paid for as reads cannot be used here, nor the other way.
 */
export function recordTraining(account: PrivateKeyAccount, a: { sourceId: Hex; receiptsRoot: Hex; passages: number; expectedTrainPrice: bigint; expectedVersion: number; uri: string }) {
  return send(account, "recordTraining", [a.sourceId, a.receiptsRoot, a.passages, a.expectedTrainPrice, a.expectedVersion, a.uri]);
}

// ----------------------------------------------------------------- claims

/** What the payer signs for an answer: the EIP-191 personal_sign digest of the 32-byte answer id. */
export function answerSigDigest(answerId: Hex): Hex {
  return hashMessage({ raw: answerId });
}

/** The payer's signature over an answer id (published with the answer; a claim must carry it). */
export function signAnswerId(account: PrivateKeyAccount, answerId: Hex): Promise<Hex> {
  return account.signMessage({ message: { raw: answerId } });
}

/** Who signed an answer id according to the ledger (zero address for a malformed or malleable signature). */
export function answerSignerOnChain(answerId: Hex, sig: Hex): Promise<Hex> {
  return publicClient().readContract({ ...base(), functionName: "answerSigner", args: [answerId, sig] });
}

/**
 * Source owner or payTo of an active source: states that `payer`'s answer used these passages (1 to 16, strictly
 * ascending, none recorded yet) without recording them. `payerSig` is the payer's signature over the answer id
 * (signAnswerId); `evidenceHash` commits to the evidence file at `evidenceUri`. One open claim per (payer, answer,
 * source); none once a claim there was refuted, escalated, ruled, expired or mooted. The current price is stored.
 */
export async function fileClaim(
  account: PrivateKeyAccount,
  a: { sourceId: Hex; payer: Hex; answerId: Hex; indexes: number[]; evidenceUri: string; evidenceHash: Hex; payerSig: Hex },
): Promise<{ hash: Hex; claimId: number }> {
  const receipt = await sendForReceipt(account, "fileClaim", [a.sourceId, a.payer, a.answerId, a.indexes, a.evidenceUri, a.evidenceHash, a.payerSig]);
  return { hash: receipt.transactionHash, claimId: Number(eventIn(receipt, "ClaimFiled").claimId) };
}

/**
 * The named payer accepts an open or escalated claim: the passages are recorded as citations of that answer at the
 * price stored in the claim (an escalated claim's fee goes back to the escalator).
 */
export function acceptClaim(account: PrivateKeyAccount, claimId: number) {
  return send(account, "acceptClaim", [BigInt(claimId)]);
}

/** The open or escalated claim for (payer, answer, source), or undefined. */
export async function openClaimOf(payer: Hex, answerId: Hex, sourceId: Hex): Promise<number | undefined> {
  const [open, id] = await publicClient().readContract({ ...base(), functionName: "openClaimOf", args: [payer, answerId, sourceId] });
  return open ? Number(id) : undefined;
}

/** Whether no new claim can be filed for (payer, answer, source): one there was refuted, escalated, ruled, expired or mooted. */
export function claimClosed(payer: Hex, answerId: Hex, sourceId: Hex): Promise<boolean> {
  const key = keccak256(encodeAbiParameters([{ type: "address" }, { type: "bytes32" }, { type: "bytes32" }], [payer.toLowerCase() as Hex, answerId, sourceId]));
  return publicClient().readContract({ ...base(), functionName: "claimClosed", args: [key] });
}

/** The named payer refutes an open claim; `reason` at most 280 bytes. Closes the triple; the claimant may escalate within 7 days. */
export function refuteClaim(account: PrivateKeyAccount, claimId: number, reason: string) {
  return send(account, "refuteClaim", [BigInt(claimId), reason]);
}

export function withdrawClaim(account: PrivateKeyAccount, claimId: number) {
  return send(account, "withdrawClaim", [BigInt(claimId)]);
}

/** Who rules escalated claims (zero address: no arbitration on this ledger). */
export function arbiterAddress(): Promise<Hex> {
  return publicClient().readContract({ ...base(), functionName: "arbiter" });
}

/** Wei a claimant pays to escalate. */
export function escalationFee(): Promise<bigint> {
  return publicClient().readContract({ ...base(), functionName: "escalationFee" });
}

/** Seconds between escalation and the earliest ruling. */
export function rulingDelay(): Promise<bigint> {
  return publicClient().readContract({ ...base(), functionName: "rulingDelay" });
}

/**
 * The claimant (or the source's owner or payTo) escalates a refuted claim within 7 days of the refutation, or an
 * open claim unanswered for 7 days. Pays the ledger's escalation fee, read first.
 */
export async function escalateClaim(account: PrivateKeyAccount, claimId: number): Promise<Hex> {
  return send(account, "escalateClaim", [BigInt(claimId)], await escalationFee());
}

/**
 * The arbiter rules an escalated claim, between rulingDelay() and 14 days after escalation: `indexes` a strictly
 * ascending subset of the claim's (empty dismisses), `price` at most the claim's stored price, `rulingHash` the hash
 * of the published ruling record, `reason` at most 280 bytes.
 */
export function ruleClaim(account: PrivateKeyAccount, a: { claimId: number; indexes: number[]; price: bigint; rulingHash: Hex; reason: string }): Promise<Hex> {
  return send(account, "ruleClaim", [BigInt(a.claimId), a.indexes, a.price, a.rulingHash, a.reason]);
}

/** Anyone closes an escalation not ruled within 14 days; the fee is credited back to the escalator. */
export function expireEscalation(account: PrivateKeyAccount, claimId: number): Promise<Hex> {
  return send(account, "expireEscalation", [BigInt(claimId)]);
}

/** Wei credited to an address by escalations (fees returned or awarded), withdrawable with withdrawCredit. */
export function creditOf(address: Hex): Promise<bigint> {
  return publicClient().readContract({ ...base(), functionName: "creditOf", args: [address] });
}

export function withdrawCredit(account: PrivateKeyAccount): Promise<Hex> {
  return send(account, "withdrawCredit", []);
}

export async function getClaim(id: number): Promise<ClaimOnChain> {
  const c = await publicClient().readContract({ ...base(), functionName: "getClaim", args: [BigInt(id)] });
  return {
    id,
    sourceId: c.sourceId,
    payer: c.payer,
    claimant: c.claimant,
    answerId: c.answerId,
    price: c.price,
    version: c.version,
    filedAt: c.filedAt,
    decidedAt: c.decidedAt,
    refutedAt: c.refutedAt,
    escalatedAt: c.escalatedAt,
    ruledAt: c.ruledAt,
    status: c.status as ClaimStatus,
    indexes: [...c.indexes],
    evidenceUri: c.evidenceUri,
    evidenceHash: c.evidenceHash,
    rulingHash: c.rulingHash,
    escalator: c.escalator,
  };
}

export async function claimCount(): Promise<number> {
  return Number(await publicClient().readContract({ ...base(), functionName: "claimCount" }));
}

/** Every trusted source with the payTo registered for it right now. Read from the ledger only. */
/**
 * Every source on the agent's trust list with the payTo registered for it right now, read from the ledger only.
 * A source held by another owner than the list pins has no payee (code review M8): the operator confirms
 * exactly the recipients the agent would pay.
 */
export async function trustedPayees(): Promise<Payee[]> {
  // the configured trust list only: an admitted source is confirmed on its own (design 005, review change 11)
  const { configuredTrustList, ownerMatches } = await import("../shared/trust.ts");
  const out: Payee[] = [];
  for (const t of configuredTrustList()) {
    const src = await getSource(t.sourceId);
    out.push({ sourceId: t.sourceId, payTo: src && ownerMatches(t, src.owner) ? src.payTo : undefined });
  }
  return out;
}

/** Reports an HSP payment on the ledger; the settlement id is read from the PaymentReported event. */
export async function reportPayment(account: PrivateKeyAccount, a: { sourceId: Hex; amount: bigint; paymentRequestId: string; settleTx: Hex; settleChainId: number }): Promise<{ hash: Hex; settlementId: number }> {
  const receipt = await sendForReceipt(account, "reportPayment", [a.sourceId, a.amount, paymentIdHash(a.paymentRequestId), a.settleTx, BigInt(a.settleChainId)]);
  return { hash: receipt.transactionHash, settlementId: Number(eventIn(receipt, "PaymentReported").settlementId) };
}

/** Whether this payer already reported this HSP payment id for this source. */
export function hspPaymentUsed(payer: Hex, sourceId: Hex, paymentRequestId: string): Promise<boolean> {
  const key = keccak256(encodeAbiParameters([{ type: "address" }, { type: "bytes32" }, { type: "bytes32" }], [payer, sourceId, paymentIdHash(paymentRequestId)]));
  return publicClient().readContract({ ...base(), functionName: "hspPaymentUsed", args: [key] });
}

/** Finds this payer's settlement for a given source and HSP payment id, scanning from the newest. */
export async function findSettlement(payer: Hex, sourceId: Hex, paymentRequestId: string, maxScan = 300): Promise<SettlementOnChain | undefined> {
  const want = paymentIdHash(paymentRequestId);
  const n = await settlementCount();
  for (let id = n - 1; id >= 0 && id >= n - maxScan; id--) {
    const s = await getSettlement(id);
    if (s.hspPaymentId === want && s.sourceId === sourceId && s.payer.toLowerCase() === payer.toLowerCase()) return s;
  }
  return undefined;
}

/** A publisher takes back a rejection it got wrong. */
export function reinstatePayment(account: PrivateKeyAccount, settlementId: number) {
  return send(account, "reinstatePayment", [BigInt(settlementId)]);
}

export function confirmPayment(account: PrivateKeyAccount, settlementId: number) {
  return send(account, "confirmPayment", [BigInt(settlementId)]);
}

export function rejectPayment(account: PrivateKeyAccount, settlementId: number, reason: string) {
  return send(account, "rejectPayment", [BigInt(settlementId), reason]);
}
