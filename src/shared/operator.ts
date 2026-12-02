import { keccak256, stringToBytes, type Hex } from "viem";

export interface Payee {
  sourceId: Hex;
  payTo?: Hex; // undefined when a trusted source is not registered on the ledger
}

/**
 * Code over the three things the gateway wants a person to have confirmed: the merchant name,
 * the payer address and every recipient. If any of them changes, the code changes and the stored
 * confirmation no longer matches. 80 bits of the hash, so a recipient address cannot be searched
 * for that keeps the code; fields are JSON-encoded so that no name can imitate another layout; a
 * trusted source missing from the ledger is part of the code as such.
 */
export function operatorCode(merchantName: string, payer: Hex, payees: Payee[]): string {
  const pairs = payees.map((p) => [p.sourceId.toLowerCase(), p.payTo ? p.payTo.toLowerCase() : "none"] as const).sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  return keccak256(stringToBytes(JSON.stringify([merchantName, payer.toLowerCase(), pairs]))).slice(2, 22);
}
