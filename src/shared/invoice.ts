import type { Hex } from "viem";

/** The text a payer signs to ask a publisher for an invoice. `issuedAt` is Unix milliseconds. */
export function invoiceRequestMessage(sourceId: Hex, payer: Hex, issuedAt: number, fresh: boolean): string {
  return `footnote-invoice\n${sourceId}\n${payer.toLowerCase()}\n${issuedAt}\n${fresh ? "fresh" : "reuse"}`;
}
