import { createPublicClient, getAddress, http, parseAbi, parseAbiItem, type Hex, type PublicClient } from "viem";
import { envOpt, settings } from "../shared/config.ts";
import { publicClient } from "./client.ts";

const DEFAULT_RPC: Record<number, string> = {
  11155111: "https://ethereum-sepolia-rpc.publicnode.com",
  133: "https://testnet.hsk.xyz",
  177: "https://mainnet.hsk.xyz",
};
const readers = new Map<number, PublicClient>();

/** A read-only client for the chain a payment settles on; undefined when no RPC is known for it. */
export function chainReader(chainId: number): PublicClient | undefined {
  if (chainId === settings.chainId()) return publicClient();
  const url = envOpt(`RPC_URL_${chainId}`) ?? DEFAULT_RPC[chainId];
  if (!url) return undefined;
  if (!readers.has(chainId)) readers.set(chainId, createPublicClient({ transport: http(url, { retryCount: 2, timeout: 15_000 }) }));
  return readers.get(chainId);
}

const tokenAbi = parseAbi([
  "function balanceOf(address) view returns (uint256)",
  "function authorizationState(address authorizer, bytes32 nonce) view returns (bool)",
  "event Transfer(address indexed from, address indexed to, uint256 value)",
]);
const authorizationUsedEvent = parseAbiItem("event AuthorizationUsed(address indexed authorizer, bytes32 indexed nonce)");
const TRANSFER_TOPIC = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";

export function tokenBalance(reader: PublicClient, token: Hex, owner: Hex): Promise<bigint> {
  return reader.readContract({ address: token, abi: tokenAbi, functionName: "balanceOf", args: [owner] });
}

/** Whether an EIP-3009 authorization (payer, nonce) has already been used or cancelled on-chain. */
export function authorizationUsed(reader: PublicClient, token: Hex, payer: Hex, nonce: Hex, blockNumber?: bigint): Promise<boolean> {
  return reader.readContract({ address: token, abi: tokenAbi, functionName: "authorizationState", args: [payer, nonce], ...(blockNumber !== undefined ? { blockNumber } : {}) });
}

/** Finds the transaction that used an authorization, by the token's AuthorizationUsed event. */
export async function findAuthorizationTx(reader: PublicClient, token: Hex, payer: Hex, nonce: Hex, fromBlock: bigint): Promise<Hex | undefined> {
  // searched newest first in bounded ranges: public RPCs refuse wide eth_getLogs calls
  const head = await reader.getBlockNumber({ cacheTime: 0 }); // not the client's cached number: the newest blocks are the ones that matter
  const span = 5_000n;
  for (let to = head, rounds = 0; to >= fromBlock; to -= span, rounds++) {
    if (rounds >= 60) throw new Error("the block range to search for the authorization is too wide");
    const from = to - span + 1n > fromBlock ? to - span + 1n : fromBlock;
    const logs = await reader.getLogs({ address: token, event: authorizationUsedEvent, args: { authorizer: payer, nonce }, fromBlock: from, toBlock: to });
    if (logs[0]?.transactionHash) return logs[0].transactionHash;
    if (from === fromBlock) break;
  }
  return undefined;
}

/**
 * Whether `txHash` moved at least `minValue` of `token` from `from` to `to`.
 * true / false for a mined transaction; undefined when the receipt is not available yet, or when
 * the transaction is not yet `minConfirmations` blocks deep (1 = in a block).
 */
export async function transferIn(reader: PublicClient, txHash: Hex, token: Hex, from: Hex, to: Hex, minValue: bigint, minConfirmations = 1): Promise<boolean | undefined> {
  const receipt = await reader.getTransactionReceipt({ hash: txHash }).catch(() => null);
  if (!receipt) return undefined;
  if (minConfirmations > 1) {
    const head = await reader.getBlockNumber({ cacheTime: 0 }).catch(() => undefined);
    if (head === undefined || head - receipt.blockNumber + 1n < BigInt(minConfirmations)) return undefined;
  }
  if (receipt.status !== "success") return false;
  const pad = (a: Hex) => `0x${"0".repeat(24)}${getAddress(a).slice(2).toLowerCase()}`;
  return receipt.logs.some(
    (log) => getAddress(log.address) === getAddress(token) && log.topics[0] === TRANSFER_TOPIC && log.topics[1]?.toLowerCase() === pad(from) && log.topics[2]?.toLowerCase() === pad(to) && BigInt(log.data) >= minValue,
  );
}
