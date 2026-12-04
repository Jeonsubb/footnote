import { readFileSync, existsSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { keccak256, stringToBytes, type Hex } from "viem";

const ROOT = resolve(import.meta.dirname, "../..");
const ENV_PATH = resolve(ROOT, ".env");

function parseEnv(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of text.split("\n")) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
    if (m) out[m[1]!] = (m[2] ?? "").replace(/^["']|["']$/g, "");
  }
  return out;
}

const fileEnv = existsSync(ENV_PATH) ? parseEnv(readFileSync(ENV_PATH, "utf8")) : {};

export function env(name: string, fallback?: string): string {
  const v = process.env[name] ?? fileEnv[name];
  if (v !== undefined && v !== "") return v;
  if (fallback !== undefined) return fallback;
  throw new Error(`missing setting ${name} (set it in .env)`);
}

/** A whole number setting of at least `min`; anything else is a configuration error, not a silent default. */
export function envInt(name: string, fallback: number, min = 0): number {
  const raw = envOpt(name);
  if (raw === undefined) return fallback;
  if (!/^\d+$/.test(raw.trim()) || Number(raw) < min) throw new Error(`setting ${name} must be a whole number of at least ${min}, got "${raw}"`);
  return Number(raw);
}

export function envOpt(name: string): string | undefined {
  const v = process.env[name] ?? fileEnv[name];
  return v === undefined || v === "" ? undefined : v;
}

/** Add or replace keys in .env, keeping everything else as it is. */
export function writeEnv(values: Record<string, string>): void {
  const lines = existsSync(ENV_PATH) ? readFileSync(ENV_PATH, "utf8").split("\n") : [];
  for (const [k, v] of Object.entries(values)) {
    const i = lines.findIndex((l) => l.startsWith(`${k}=`));
    if (i >= 0) lines[i] = `${k}=${v}`;
    else lines.push(`${k}=${v}`);
    fileEnv[k] = v;
  }
  writeFileSync(ENV_PATH, lines.filter((l, i, a) => !(l === "" && a[i - 1] === "")).join("\n").replace(/\n*$/, "\n"), { mode: 0o600 });
}

export const paths = {
  root: ROOT,
  var: process.env.FOOTNOTE_VAR_DIR ? resolve(process.env.FOOTNOTE_VAR_DIR) : resolve(ROOT, "var"),
  sources: resolve(ROOT, "data/sources"),
  deployments: resolve(ROOT, "deployments"),
  web: resolve(ROOT, "src/web/public"),
};

export interface PublisherConfig {
  slug: string;
  name: string;
  keyEnv: string; // name of the env var that holds this publisher's key
  pricePerCitation: bigint; // token base units (6 decimals)
  pricePerRead: bigint; // per passage served against a receipt; 0 means reads are free
  /** Per passage ingested for training against a usage-1 receipt (design 005, A2); 0 means not licensed for training. Only owners who opted in set it. */
  pricePerTrain: bigint;
  note?: string;
  /** Registered with a bond but never put on the agent's trust list: found only through open discovery (design 005, D). */
  open?: boolean;
}

/** Demo publishers. Each one is a separate agent with its own wallet and price. */
export const PUBLISHERS: PublisherConfig[] = [
  { slug: "jeonsubb-blog", name: "전섭의 블로그 (jeonsubb.com)", keyEnv: "PUB1_KEY", pricePerCitation: 20_000n, pricePerRead: 0n, pricePerTrain: 0n },
  { slug: "algo-notes", name: "알고리즘 노트 (sample publisher)", keyEnv: "PUB2_KEY", pricePerCitation: 10_000n, pricePerRead: 0n, pricePerTrain: 20_000n, note: "sample text written for this demo" },
  { slug: "cpp-pitfalls", name: "C++ 실수 모음 (sample publisher)", keyEnv: "PUB3_KEY", pricePerCitation: 20_000n, pricePerRead: 0n, pricePerTrain: 0n, note: "sample text written for this demo" },
  // other kinds of content (design 004 B): a lecture transcript, code, and a computed table
  { slug: "algo-lecture", name: "알고리즘 강의 (sample publisher)", keyEnv: "PUB4_KEY", pricePerCitation: 20_000n, pricePerRead: 0n, pricePerTrain: 20_000n, note: "sample lecture transcript written for this demo" },
  { slug: "cpp-snippets", name: "C++ 코드 조각 (sample publisher)", keyEnv: "PUB5_KEY", pricePerCitation: 10_000n, pricePerRead: 0n, pricePerTrain: 0n, note: "sample code written for this demo" },
  { slug: "euclid-steps", name: "유클리드 반복 횟수 표 (sample publisher)", keyEnv: "PUB6_KEY", pricePerCitation: 10_000n, pricePerRead: 10_000n, pricePerTrain: 0n, note: "sample table computed for this demo" },
  { slug: "open-sample", name: "모듈러 노트 (open registration sample)", keyEnv: "PUB7_KEY", pricePerCitation: 10_000n, pricePerRead: 0n, pricePerTrain: 0n, note: "sample text written for this demo; not on the trust list", open: true },
];

export const settings = {
  chainId: () => Number(env("CHAIN_ID", "133")),
  rpcUrl: () => env("RPC_URL", "https://testnet.hsk.xyz"),
  explorer: () => env("EXPLORER_URL", "https://testnet-explorer.hskchain.net"),
  ledger: () => env("LEDGER_ADDRESS") as Hex,
  hspMode: () => env("HSP_MODE", "sim") as "sim" | "real",
  hspUrl: () => (settings.hspMode() === "real" ? env("HSP_MCP_URL", "https://mcp-qa.hashkeymerchant.com/") : env("SIM_MCP_URL", `http://127.0.0.1:${env("SIM_PORT", "47101")}/mcp`)),
  merchantName: () => env("HSP_MERCHANT_NAME", "Footnote"),
  simPort: () => Number(env("SIM_PORT", "47101")),
  publisherPort: () => Number(env("PUBLISHER_PORT", "47102")),
  payerPort: () => Number(env("PAYER_PORT", "47100")),
  publisherBase: () => env("PUBLISHER_BASE_URL", `http://127.0.0.1:${env("PUBLISHER_PORT", "47102")}`),
  /** Spending policy of the paying agent, in token base units. */
  maxPerSettlement: () => BigInt(env("PAYER_MAX_PER_SETTLEMENT", "2000000")),
  maxPerDay: () => BigInt(env("PAYER_MAX_PER_DAY", "10000000")),
  minSettlement: () => BigInt(env("PAYER_MIN_SETTLEMENT", "10000")),
  /** Highest price per citation the agent accepts when a publisher's price changed between reading and recording. */
  maxPricePerCitation: () => BigInt(envInt("PAYER_MAX_PRICE_PER_CITATION", 50_000, 0)),
  /** Longest an authorization may stay valid, in seconds. A longer one is not signed. */
  maxAuthValidity: () => Number(env("PAYER_MAX_AUTH_VALIDITY_S", "3600")),
  /** Sources the payer will fetch from, cite and pay. Anything else on the ledger is ignored. */
  trustedSources: (): Hex[] => {
    const explicit = envOpt("TRUSTED_SOURCE_IDS");
    if (explicit) return explicit.split(",").map((s) => s.trim().toLowerCase() as Hex).filter((s) => /^0x[0-9a-f]{64}$/.test(s));
    return PUBLISHERS.map((p) => keccak256(stringToBytes(`footnote:source:${p.slug}`)));
  },
  /** Shared secret for the settle routes. Mandatory in real mode. */
  operatorToken: () => envOpt("OPERATOR_TOKEN"),
  /** Code the operator set after reading merchant name, payer and recipients on the operator page. */
  operatorConfirmed: () => envOpt("HSP_OPERATOR_CONFIRMED"),
  /** Which token publishers invoice in on the real gateway. */
  hspChainId: () => Number(env("HSP_CHAIN_ID", "11155111")),
  hspCoin: () => env("HSP_COIN", "USDC"),
  /**
   * Blocks a transfer must be buried under before it is acted on (reported by the payer, confirmed by the
   * publisher). The gateway itself treats a payment that is merely in a block as not final.
   */
  payerMinConfirmations: () => envInt("PAYER_MIN_CONFIRMATIONS", settings.hspMode() === "real" ? 2 : 1, 1),
  publisherMinConfirmations: () => envInt("PUBLISHER_MIN_CONFIRMATIONS", settings.hspMode() === "real" ? 2 : 1, 1),
  /** How long a publisher gets to confirm a reported payment before the operator may release it, in seconds. */
  releaseWait: () => envInt("PAYER_RELEASE_WAIT_S", 600, 0),
  /** Largest network fee the agent accepts on top of what it owes, when the gateway charges one. */
  maxFee: () => BigInt(env("PAYER_MAX_FEE", "100000")),
};
