import { decodeEventLog, encodeAbiParameters, keccak256, stringToBytes, type Hex, type TransactionReceipt } from "viem";
import type { PrivateKeyAccount } from "viem/accounts";
import { settings } from "../shared/config.ts";
import type { Payee } from "../shared/operator.ts";
import { FootnoteLedgerAbi } from "./artifacts.ts";
import { hskChain, publicClient, walletFor } from "./client.ts";

export interface SourceOnChain {
  owner: Hex;
  payTo: Hex;
  pricePerCitation: bigint;
  passageCount: number;
  version: number;
  active: boolean;
  contentRoot: Hex;
  uri: string;
}

export interface Tab {
  due: bigint;
  reported: bigint;
  paid: bigint;
  citations: bigint;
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
  return { owner: s.owner, payTo: s.payTo, pricePerCitation: s.pricePerCitation, passageCount: s.passageCount, version: s.version, active: s.active, contentRoot: s.contentRoot, uri: s.uri };
}

export async function listSourceIds(): Promise<Hex[]> {
  const n = await publicClient().readContract({ ...base(), functionName: "sourceCount" });
  const ids: Hex[] = [];
  for (let i = 0n; i < n; i++) ids.push(await publicClient().readContract({ ...base(), functionName: "sourceIds", args: [i] }));
  return ids;
}

export async function tabOf(payer: Hex, sourceId: Hex): Promise<Tab> {
  const t = await publicClient().readContract({ ...base(), functionName: "tabOf", args: [payer, sourceId] });
  return { due: t.due, reported: t.reported, paid: t.paid, citations: t.citations };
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

async function sendForReceipt(account: PrivateKeyAccount, functionName: string, args: readonly unknown[]): Promise<TransactionReceipt> {
  const wallet = walletFor(account);
  // simulate first so a revert surfaces as a readable error instead of a failed transaction
  const { request } = await publicClient().simulateContract({ ...base(), functionName, args, account } as never);
  const hash = await wallet.writeContract({ ...(request as object), chain: hskChain(), account } as never);
  const receipt = await publicClient().waitForTransactionReceipt({ hash, timeout: 90_000 });
  if (receipt.status !== "success") throw new Error(`${functionName} reverted in ${hash}`);
  return receipt;
}

async function send(account: PrivateKeyAccount, functionName: string, args: readonly unknown[]): Promise<Hex> {
  return (await sendForReceipt(account, functionName, args)).transactionHash;
}

export function registerSource(account: PrivateKeyAccount, a: { sourceId: Hex; payTo: Hex; price: bigint; root: Hex; count: number; uri: string }) {
  return send(account, "registerSource", [a.sourceId, a.payTo, a.price, a.root, a.count, a.uri]);
}

export function updateSource(account: PrivateKeyAccount, a: { sourceId: Hex; payTo: Hex; price: bigint; root: Hex; count: number; active: boolean; uri: string }) {
  return send(account, "updateSource", [a.sourceId, a.payTo, a.price, a.root, a.count, a.active, a.uri]);
}

/** Records citations at the price and content version the payer saw; the ledger reverts if either changed. */
export function recordCitations(account: PrivateKeyAccount, answerId: Hex, sourceId: Hex, cites: CitationArg[], expectedPrice: bigint, expectedVersion: number) {
  return send(account, "recordCitations", [answerId, sourceId, cites, expectedPrice, expectedVersion]);
}

/** Every trusted source with the payTo registered for it right now. Read from the ledger only. */
/** Who recorded citations for an answer id, or undefined when nobody has. */
export async function answerPayerOf(answerId: Hex): Promise<Hex | undefined> {
  const payer = (await publicClient().readContract({ address: settings.ledger(), abi: FootnoteLedgerAbi, functionName: "answerPayer", args: [answerId] })) as Hex;
  return /^0x0+$/.test(payer) ? undefined : payer;
}

/** Whether a passage index of a source was recorded as cited by an answer. */
export function citedOnChain(answerId: Hex, sourceId: Hex, index: number): Promise<boolean> {
  return publicClient().readContract({ address: settings.ledger(), abi: FootnoteLedgerAbi, functionName: "cited", args: [answerId, sourceId, index] }) as Promise<boolean>;
}

export async function trustedPayees(): Promise<Payee[]> {
  const out: Payee[] = [];
  for (const sourceId of settings.trustedSources()) {
    const src = await getSource(sourceId);
    out.push({ sourceId, payTo: src?.payTo });
  }
  return out;
}

/** Reports an HSP payment on the ledger; the settlement id is read from the PaymentReported event. */
export async function reportPayment(account: PrivateKeyAccount, a: { sourceId: Hex; amount: bigint; paymentRequestId: string; settleTx: Hex; settleChainId: number }): Promise<{ hash: Hex; settlementId: number }> {
  const receipt = await sendForReceipt(account, "reportPayment", [a.sourceId, a.amount, paymentIdHash(a.paymentRequestId), a.settleTx, BigInt(a.settleChainId)]);
  for (const log of receipt.logs) {
    try {
      const ev = decodeEventLog({ abi: FootnoteLedgerAbi, data: log.data, topics: log.topics });
      if (ev.eventName === "PaymentReported") return { hash: receipt.transactionHash, settlementId: Number(ev.args.settlementId) };
    } catch {
      /* another contract's log */
    }
  }
  throw new Error(`reportPayment mined in ${receipt.transactionHash} without a PaymentReported event`);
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
