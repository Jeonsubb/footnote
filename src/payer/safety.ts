import { getAddress, type Hex } from "viem";
import type { ChainToken, TypedData } from "../hsp/client.ts";

const EIP3009_FIELDS = "address from,address to,uint256 value,uint256 validAfter,uint256 validBefore,bytes32 nonce";

/**
 * Refuses to sign anything that is not exactly the transfer this agent decided to make.
 * The typed data comes from the gateway, so every field that moves money is compared with
 * values obtained independently: the ledger, the gateway's chain config, the tab.
 */
export function assertSafeToSign(td: TypedData, want: { payer: Hex; payTo: Hex; token: Pick<ChainToken, "address" | "chainId" | "version">; amount: bigint; tokenTotalRaw: bigint; maxFee: bigint; maxValiditySeconds: number; nowSeconds?: number }): { value: bigint; nonce: Hex; validAfter: number; validBefore: number } {
  const now = want.nowSeconds ?? Math.floor(Date.now() / 1000);
  const m = td.message as Record<string, unknown>;
  const same = (a: unknown, b: string) => typeof a === "string" && /^0x[0-9a-fA-F]{40}$/.test(a) && getAddress(a) === getAddress(b);
  if (td.primaryType !== "TransferWithAuthorization") throw new Error(`refusing to sign: unexpected primaryType ${td.primaryType} (only EIP-3009 transfers are supported)`);
  // the struct must be exactly EIP-3009's, so the wallet cannot be made to sign a look-alike
  const fields = (td.types?.TransferWithAuthorization ?? []).map((f) => `${f.type} ${f.name}`).join(",");
  if (fields !== EIP3009_FIELDS) throw new Error("refusing to sign: TransferWithAuthorization does not have the EIP-3009 fields");
  if (!same(m.from, want.payer)) throw new Error("refusing to sign: 'from' is not this agent");
  if (!same(m.to, want.payTo)) throw new Error("refusing to sign: payee differs from the address registered on the ledger");
  if (!same(td.domain.verifyingContract, want.token.address)) throw new Error("refusing to sign: token contract differs from the gateway's chain config");
  if (Number(td.domain.chainId) !== want.token.chainId) throw new Error("refusing to sign: wrong chain");
  if (want.token.version !== undefined && td.domain.version !== undefined && String(td.domain.version) !== want.token.version) throw new Error("refusing to sign: token version differs from the gateway's chain config");
  const value = BigInt(String(m.value));
  if (value !== want.tokenTotalRaw) throw new Error("refusing to sign: amount in the data to sign differs from token_total_raw");
  const allowance = want.amount / 10n > want.maxFee ? want.amount / 10n : want.maxFee;
  if (value < want.amount) throw new Error(`refusing to sign: amount ${value} is less than what is owed (${want.amount}); the publisher would not accept it`);
  if (value > want.amount + allowance) throw new Error(`refusing to sign: amount ${value} exceeds what is owed (${want.amount}) plus the fee allowance (${allowance})`);
  const validAfter = Number(m.validAfter);
  const validBefore = Number(m.validBefore);
  if (!Number.isFinite(validAfter) || validAfter > now) throw new Error("refusing to sign: authorization is not valid yet");
  if (!Number.isFinite(validBefore) || validBefore <= now) throw new Error("refusing to sign: authorization already expired");
  if (validBefore - now > want.maxValiditySeconds) throw new Error(`refusing to sign: authorization would stay valid for ${validBefore - now}s, more than the allowed ${want.maxValiditySeconds}s`);
  if (typeof m.nonce !== "string" || !/^0x[0-9a-fA-F]{64}$/.test(m.nonce)) throw new Error("refusing to sign: authorization has no 32-byte nonce");
  return { value, nonce: m.nonce as Hex, validAfter, validBefore };
}

