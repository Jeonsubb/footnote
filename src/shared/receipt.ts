import { randomBytes } from "node:crypto";
import { hashTypedData, verifyTypedData, type Hex } from "viem";
import type { PrivateKeyAccount } from "viem/accounts";
import { leafOf, verifyProof } from "./merkle.ts";
import { passageHash, type PassageKind } from "./content.ts";

/**
 * A payer's signed acknowledgement of exactly which passages it asked a publisher for.
 * Design: docs/designs/002-access-receipts.md
 */
export interface ReceiptFields {
  chainId: number; // the ledger's chain
  ledger: Hex; // the ledger contract
  sourceId: Hex;
  contentRoot: Hex;
  payer: Hex;
  indexes: number[];
  issuedAt: number; // Unix seconds
  nonce: Hex; // 32 random bytes, so two requests for the same passages in the same second are two receipts
  /** What the passages are taken for (design 005, B): 0 = read to answer a question, 1 = ingest for training. */
  usage: 0 | 1;
  /** Price per passage for that usage the payer agreed to (0 when it is free); design 004 review change 5, design 005 B. */
  price: bigint;
}

const TYPES = {
  AccessReceipt: [
    { name: "sourceId", type: "bytes32" },
    { name: "contentRoot", type: "bytes32" },
    { name: "payer", type: "address" },
    { name: "indexes", type: "uint32[]" },
    { name: "issuedAt", type: "uint64" },
    { name: "nonce", type: "bytes32" },
    { name: "usage", type: "uint8" },
    { name: "price", type: "uint64" },
  ],
} as const;

/** Sorted ascending, duplicates removed: the one canonical way to write a set of passage indexes. */
export function normalizeIndexes(indexes: number[]): number[] {
  return [...new Set(indexes)].sort((a, b) => a - b);
}

export function receiptTypedData(f: ReceiptFields) {
  return {
    domain: { name: "Footnote", version: "1", chainId: f.chainId, verifyingContract: f.ledger },
    types: TYPES,
    primaryType: "AccessReceipt" as const,
    message: { sourceId: f.sourceId, contentRoot: f.contentRoot, payer: f.payer, indexes: normalizeIndexes(f.indexes), issuedAt: BigInt(f.issuedAt), nonce: f.nonce, usage: f.usage, price: f.price },
  };
}

/** The receipt's identity: its EIP-712 hash. Two encodings of one signature still give one digest. */
export function receiptDigest(f: ReceiptFields): Hex {
  return hashTypedData(receiptTypedData(f));
}

export function signReceipt(account: PrivateKeyAccount, f: ReceiptFields): Promise<Hex> {
  return account.signTypedData(receiptTypedData(f));
}

/** True when `signature` was made by `f.payer` over exactly these fields. */
export function verifyReceipt(f: ReceiptFields, signature: Hex): Promise<boolean> {
  return verifyTypedData({ address: f.payer, ...receiptTypedData(f), signature }).catch(() => false);
}

export const newReceiptNonce = (): Hex => `0x${randomBytes(32).toString("hex")}`;
export const isBytes32 = (v: unknown): v is Hex => typeof v === "string" && /^0x[0-9a-fA-F]{64}$/.test(v);

export interface ServedPassage {
  sourceId: Hex;
  index: number;
  doc: string;
  url: string;
  text: string;
  proof: Hex[];
  kind: PassageKind;
  loc?: string;
}

/**
 * What a payer keeps of a publisher's reply: only passages it signed for, from the right source,
 * whose text proves against the root on the ledger; each index once. One malformed entry does not
 * discard the others, and a reply padded with repeats is cut off.
 */
export function keepVerified(reply: unknown, signed: number[], sourceId: Hex, contentRoot: Hex): ServedPassage[] {
  if (!Array.isArray(reply)) return [];
  const wanted = new Set(signed);
  const out = new Map<number, ServedPassage>();
  for (const x of reply.slice(0, 4 * signed.length)) {
    try {
      if (x === null || typeof x !== "object") continue;
      const s = x as Partial<ServedPassage>;
      if (s.sourceId !== sourceId || !Number.isInteger(s.index) || !wanted.has(s.index!) || out.has(s.index!) || typeof s.text !== "string") continue;
      if (!Array.isArray(s.proof) || !s.proof.every(isBytes32)) continue;
      // the kind is part of the hash: a passage served under another kind than it was registered with does not prove
      const kind: PassageKind = s.kind === "code" || s.kind === "transcript" || s.kind === "data" ? s.kind : "text";
      if (!verifyProof(s.proof, contentRoot, leafOf(sourceId, s.index!, passageHash(kind, s.text)))) continue;
      const loc = typeof s.loc === "string" ? s.loc.replace(/[\u0000-\u001f\u007f]/g, "").slice(0, 40) : undefined;
      out.set(s.index!, { sourceId, index: s.index!, doc: String(s.doc ?? "").slice(0, 120), url: String(s.url ?? "").slice(0, 300), text: s.text, proof: s.proof, kind, ...(loc ? { loc } : {}) });
    } catch {
      /* skip this entry */
    }
  }
  return [...out.values()];
}

/**
 * Keeps a list of stored receipts (newest first) bounded, in place. A receipt issued after
 * `replayableSince` could still be replayed and is never dropped. Each key keeps its newest
 * `perPayer`; when the whole list is over `total`, receipts of keys with no tab on the ledger go
 * first, so strangers cannot push out the receipts of a payer that owes the source.
 */
export function evictReceipts<T extends { payer: Hex; issuedAt: number; known?: boolean }>(list: T[], caps: { total: number; perPayer: number; replayableSince: number }): void {
  const seen = new Map<Hex, number>();
  for (let k = 0; k < list.length; k++) {
    const r = list[k]!;
    const n = (seen.get(r.payer) ?? 0) + 1;
    seen.set(r.payer, n);
    if (n > caps.perPayer && r.issuedAt < caps.replayableSince) list.splice(k--, 1);
  }
  for (const strangersOnly of [true, false]) {
    for (let k = list.length - 1; k >= 0 && list.length > caps.total; k--) {
      const r = list[k]!;
      if (r.issuedAt < caps.replayableSince && (!strangersOnly || !r.known)) list.splice(k, 1);
    }
  }
}
