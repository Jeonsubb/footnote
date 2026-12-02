import { keccak256, stringToBytes, type Hex } from "viem";

/**
 * The id under which an answer's citations are recorded on the ledger: the hash of the question,
 * the sentences with their citations, and the time, in this exact order. Anyone holding the
 * published answer can recompute it, so a publisher auditing an answer does not have to take the
 * payer's word for which ledger record belongs to it.
 */
export function answerIdOf(question: string, sentences: { text: string; cites: { pid: string; quote: string }[] }[], createdAt: string): Hex {
  const plain = sentences.map((s) => ({ text: s.text, cites: s.cites.map((c) => ({ pid: c.pid, quote: c.quote })) }));
  return keccak256(stringToBytes(JSON.stringify({ q: question, sentences: plain, createdAt })));
}
