import { keccak256, recoverMessageAddress, stringToBytes, type Hex } from "viem";
import type { PrivateKeyAccount } from "viem/accounts";
import { settings } from "./config.ts";

/** A published sentence. Since design 005 (code review H1) each citation also names the passage it is (source, index), inside the signed id. */
type Sentences = { text: string; cites: { pid: string; quote: string; sourceId?: string; index?: number }[] }[];

/**
 * The id under which an answer's citations are recorded on the ledger: the hash of the question,
 * the sentences with their citations, the time and the payer, in this exact order. Anyone holding
 * the published answer can recompute it, so a publisher auditing an answer does not have to take
 * the payer's word for which ledger record belongs to it. The payer is part of the id and signs it
 * (design 004, review change 1): an answer cannot be pinned on a payer that did not publish it.
 */
export function answerIdOf(question: string, sentences: Sentences, createdAt: string, payer: Hex, where: { chainId: number; ledger: Hex } = { chainId: settings.chainId(), ledger: settings.ledger() }): Hex {
  const plain = sentences.map((s) => ({ text: s.text, cites: s.cites.map((c) => (c.sourceId !== undefined && c.index !== undefined ? { pid: c.pid, quote: c.quote, sourceId: String(c.sourceId).toLowerCase(), index: c.index } : { pid: c.pid, quote: c.quote })) }));
  // the chain and the ledger are part of the id, so a signature over it is good on this deployment only (code review M2)
  return keccak256(stringToBytes(JSON.stringify({ q: question, sentences: plain, createdAt, payer: payer.toLowerCase(), chainId: where.chainId, ledger: where.ledger.toLowerCase() })));
}

/** The payer's EIP-191 signature over the 32 bytes of the answer id (what FootnoteLedger.fileClaim checks). */
export function signAnswerId(account: PrivateKeyAccount, answerId: Hex): Promise<Hex> {
  return account.signMessage({ message: { raw: answerId } });
}

/** Whether `signature` is `payer`'s signature over `answerId`. */
const HALF_N = 0x7fffffffffffffffffffffffffffffff5d576e7357a4501ddfe92f46681b20a0n;

/**
 * Whether `signature` is `payer`'s signature over `answerId`, under the same rules as the ledger's
 * fileClaim (code review M1): 65 bytes, low s, v 27 or 28. A form the ledger would refuse is refused here too.
 */
export async function answerSignedBy(answerId: Hex, signature: unknown, payer: Hex): Promise<boolean> {
  if (typeof signature !== "string" || !/^0x[0-9a-fA-F]{130}$/.test(signature)) return false;
  const sv = BigInt(`0x${signature.slice(66, 130)}`);
  const v = parseInt(signature.slice(130, 132), 16);
  if (sv > HALF_N || (v !== 27 && v !== 28)) return false;
  try {
    const who = await recoverMessageAddress({ message: { raw: answerId }, signature: signature as Hex });
    return who.toLowerCase() === payer.toLowerCase();
  } catch {
    return false;
  }
}
