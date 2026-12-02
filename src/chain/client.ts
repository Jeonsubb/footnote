import { createPublicClient, createWalletClient, defineChain, http, type Hex, type PublicClient, type WalletClient } from "viem";
import { privateKeyToAccount, type PrivateKeyAccount } from "viem/accounts";
import { env, settings } from "../shared/config.ts";

export const hskChain = () =>
  defineChain({
    id: settings.chainId(),
    name: settings.chainId() === 177 ? "HashKey Chain" : "HashKey Chain Testnet",
    nativeCurrency: { name: "HSK", symbol: "HSK", decimals: 18 },
    rpcUrls: { default: { http: [settings.rpcUrl()] } },
    blockExplorers: { default: { name: "Explorer", url: settings.explorer() } },
  });

let _public: PublicClient | undefined;
export function publicClient(): PublicClient {
  _public ??= createPublicClient({ chain: hskChain(), transport: http(settings.rpcUrl(), { retryCount: 3, timeout: 20_000 }) });
  return _public;
}

export function accountFromEnv(name: string): PrivateKeyAccount {
  return privateKeyToAccount(env(name) as Hex);
}

export function walletFor(account: PrivateKeyAccount): WalletClient {
  return createWalletClient({ account, chain: hskChain(), transport: http(settings.rpcUrl(), { retryCount: 3, timeout: 20_000 }) });
}

export const txUrl = (hash: string) => `${settings.explorer()}/tx/${hash}`;
export const addressUrl = (address: string) => `${settings.explorer()}/address/${address}`;
