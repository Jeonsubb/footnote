import { mkdirSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import type { Hex } from "viem";
import { envOpt, paths, settings } from "../shared/config.ts";
import { McpClient, type McpTool } from "./mcp.ts";

/**
 * HSP Agentic Payment, as exposed over MCP (configuration key `hsp-agentic-payment`).
 * Tool names follow the hackathon's "HSP Agentic Payment Setup and Execution Guide":
 *   get_chain_config, create_order, get_order, prepare_payment,
 *   finalize_payment, estimate_fee, submit_payment, query_payment
 *
 * The guide asks callers to use the live input schemas rather than fixed argument
 * names, so arguments are fitted to whatever property names the server declares.
 */
export const HSP_TOOLS = ["get_chain_config", "create_order", "get_order", "prepare_payment", "finalize_payment", "estimate_fee", "submit_payment", "query_payment"] as const;

export interface ChainToken {
  network: string; // networks[].name of the token's chain, e.g. "sepolia"
  chainId: number;
  symbol: string;
  address: Hex;
  decimals: number;
  protocol: string; // eip3009 | permit2
  permit2Spender?: Hex;
  version?: string;
  name?: string; // the token's EIP-712 name as the gateway lists it
}

export interface Order {
  flowId: string;
  paymentRequestId: string;
  paymentUrl?: string;
  raw: unknown;
}

export interface OrderMethod {
  chainId: number;
  contract: Hex;
  payTo: Hex;
  coin?: string;
  network?: string;
}

export interface OrderView {
  flowId: string;
  amountUsd: string; // payment_amount: the USD price of the order
  methods: OrderMethod[]; // accepted payment methods; Footnote requires exactly one
  hasModifiers: boolean; // surcharges on top of the price; Footnote refuses them
  paymentRequestId?: string; // when the gateway returns it
  merchantName?: string; // when the gateway returns it
  raw: unknown;
}

export interface TypedData {
  domain: Record<string, unknown>;
  types: Record<string, { name: string; type: string }[]>;
  primaryType: string;
  message: Record<string, unknown>;
}

/** What prepare_payment returns besides the data to sign. Passed back to finalize_payment untouched. */
export interface Handoff {
  payment_payload: unknown;
  payment_mandate_contents: unknown;
  cart_hash: string;
}

export interface Prepared {
  eip712: TypedData;
  tokenTotalRaw: bigint;
  quoteExpiresAt?: string;
  handoff: Handoff;
  // echoed by the gateway next to the data to sign; compared with what was asked for when present
  payTo?: Hex;
  payer?: Hex;
  paymentRequestId?: string;
  raw: unknown;
}

export type PaymentPhase = "pending" | "included" | "failed";

export interface PaymentState {
  status: string; // the gateway's own status string
  phase: PaymentPhase;
  attributionVerified?: boolean;
  txHash?: Hex; // payment.tx_signature in the organisers' guide; empty before broadcast
  statusReason?: string; // payment.status_reason, given for a failed payment
  network?: string;
  payTo?: Hex; // payment.to_pay_address
  payer?: Hex; // payment.payer_address
  raw: unknown;
}

/**
 * query_payment statuses, from the gateway's tool description:
 * payment-required, payment-submitted, payment-verified, payment-processing, payment-timeout (may still
 * recover), payment-included (in a block), payment-safe, payment-finalized, payment-failed.
 */
export function phaseOf(status: string): PaymentPhase {
  const s = status.toLowerCase().replace(/_/g, "-");
  if (s === "payment-included" || s === "payment-safe" || s === "payment-finalized") return "included";
  if (s === "payment-failed") return "failed";
  return "pending";
}

/**
 * The gateway answered, but not in the shape expected. The message names what is missing and the
 * reply's top-level keys, never its values (they can include what we sent, or data to sign).
 */
export class GatewayShapeError extends Error {}
const keysOf = (raw: unknown): string => (raw && typeof raw === "object" ? Object.keys(raw as object).slice(0, 20).join(", ") : typeof raw);

/**
 * With HSP_CAPTURE=1 the gateway's replies to the calls that carry no signature are written under
 * var/hsp-capture/, so that the first real replies can be turned into fixtures. Never finalize or
 * submit: their arguments and replies contain the signed mandate.
 */
function capture(name: string, result: unknown): void {
  if (envOpt("HSP_CAPTURE") !== "1" || !["create_order", "get_order", "prepare_payment", "query_payment"].includes(name)) return;
  try {
    const dir = resolve(paths.var, "hsp-capture");
    mkdirSync(dir, { recursive: true });
    writeFileSync(resolve(dir, `${name}-${Date.now()}.json`), JSON.stringify(result, null, 2), { mode: 0o600 });
  } catch {
    /* capturing must never break a payment */
  }
}

/** Finds the first of `keys` anywhere in a nested object (breadth first). */
export function find(obj: unknown, keys: string[]): unknown {
  const queue: unknown[] = [obj];
  let guard = 0;
  while (queue.length) {
    if (guard++ >= 5000) throw new GatewayShapeError("the gateway's reply is too large to read safely");
    const cur = queue.shift();
    if (cur === null || typeof cur !== "object") continue;
    const rec = cur as Record<string, unknown>;
    for (const k of keys) if (rec[k] !== undefined && rec[k] !== null) return rec[k];
    for (const v of Object.values(rec)) if (v && typeof v === "object") queue.push(v);
  }
  return undefined;
}

const str = (v: unknown): string | undefined => (v === undefined || v === null ? undefined : String(v));
const isAddr = (v: unknown): v is Hex => typeof v === "string" && /^0x[0-9a-fA-F]{40}$/.test(v);
const isTxHash = (v: unknown): v is Hex => typeof v === "string" && /^0x[0-9a-fA-F]{64}$/.test(v);

/** Parses get_chain_config: a token's network name comes from networks[] by chain id, not from the token's own name. */
export function parseChainConfig(raw: unknown): ChainToken[] {
  const networks = (find(raw, ["networks"]) as { chain_id?: unknown; name?: unknown }[] | undefined) ?? [];
  const tokens = (find(raw, ["tokens"]) as Record<string, unknown>[] | undefined) ?? [];
  const nameOf = new Map<number, string>();
  for (const n of networks) if (n && n.chain_id !== undefined && n.name) nameOf.set(Number(n.chain_id), String(n.name));
  const out: ChainToken[] = [];
  for (const t of tokens) {
    const chainId = Number(t.chain_id);
    const network = nameOf.get(chainId);
    if (!network || !isAddr(t.address) || !t.symbol) continue;
    out.push({ network, chainId, symbol: String(t.symbol), address: t.address, decimals: Number(t.decimals ?? 6), protocol: String(t.payment_protocol ?? ""), permit2Spender: isAddr(t.permit2_spender) ? t.permit2_spender : undefined, version: str(t.version), name: str(t.name) });
  }
  return out;
}

export class HspClient {
  readonly mcp: McpClient;

  constructor(url = settings.hspUrl(), name = "footnote") {
    this.mcp = new McpClient(url, name);
  }

  async toolNames(): Promise<string[]> {
    await this.mcp.connect();
    return [...this.mcp.tools.keys()];
  }

  /** Throws if the gateway does not expose the full documented tool set. */
  async assertTools(): Promise<void> {
    const have = new Set(await this.toolNames());
    const missing = HSP_TOOLS.filter((t) => !have.has(t));
    if (missing.length) throw new Error(`HSP gateway is missing tools: ${missing.join(", ")}`);
  }

  /** Sends exactly the given arguments; a key the tool's schema does not declare is a bug on our side. */
  private async call<T = unknown>(name: (typeof HSP_TOOLS)[number], args: Record<string, unknown>): Promise<T> {
    await this.mcp.connect();
    const clean: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(args)) if (v !== undefined) clean[k] = v;
    const props = (this.mcp.tools.get(name) as McpTool | undefined)?.inputSchema?.properties;
    if (props) for (const k of Object.keys(clean)) if (!(k in props)) throw new Error(`${name}: argument "${k}" is not in the gateway's schema`);
    const result = await this.mcp.callTool<T>(name, clean);
    capture(name, result);
    return result;
  }

  async getChainConfig(): Promise<{ tokens: ChainToken[]; raw: unknown }> {
    const raw = await this.call("get_chain_config", {});
    return { tokens: parseChainConfig(raw), raw };
  }

  async createOrder(a: { merchantName: string; payTo: Hex; cartMandate: unknown }): Promise<Order> {
    const raw = await this.call("create_order", { merchant_name: a.merchantName, pay_to: a.payTo, cart_mandate: a.cartMandate });
    const flowId = str(find(raw, ["flow_id", "flowId"]));
    const paymentRequestId = str(find(raw, ["payment_request_id", "paymentRequestId"]));
    if (!flowId || !paymentRequestId) throw new GatewayShapeError(`create_order returned no flow_id/payment_request_id (reply keys: ${keysOf(raw)})`);
    return { flowId, paymentRequestId, paymentUrl: str(find(raw, ["payment_url", "paymentUrl"])), raw };
  }

  /** Reads the order back from the gateway: who gets paid, on which chain, in which token, how much. */
  async getOrder(flowId: string): Promise<OrderView> {
    const raw = await this.call("get_order", { flow_id: flowId });
    // the live gateway lists the methods twice: flat at the top level, and wrapped in `data` inside the cart
    const methodData = find(raw, ["method_data"]) as (Record<string, unknown> & { data?: Record<string, unknown> })[] | undefined;
    if (!Array.isArray(methodData) || methodData.length === 0) throw new GatewayShapeError(`get_order returned no method_data (reply keys: ${keysOf(raw)})`);
    const methods: OrderMethod[] = methodData.map((m) => {
      const d = m?.data !== null && typeof m?.data === "object" ? m.data : m;
      if (!d || !isAddr(d.contract_address) || !isAddr(d.pay_to) || d.chain_id === undefined) throw new GatewayShapeError(`get_order returned a payment method without chain_id, contract_address or pay_to (method keys: ${keysOf(d)})`);
      return { chainId: Number(d.chain_id), contract: d.contract_address, payTo: d.pay_to, coin: str(d.coin), network: str(d.network) };
    });
    const amount = find(raw, ["payment_amount"]);
    const amountUsd = str(amount !== null && typeof amount === "object" ? find(amount, ["value"]) : amount);
    if (amountUsd === undefined) throw new GatewayShapeError(`get_order returned no payment_amount (reply keys: ${keysOf(raw)})`);
    const modifiers = find(raw, ["modifiers"]);
    return { flowId, amountUsd, methods, hasModifiers: Array.isArray(modifiers) && modifiers.length > 0, paymentRequestId: str(find(raw, ["payment_request_id"])), merchantName: str(find(raw, ["merchant_name"])), raw };
  }

  /** Locks a quote (5 minutes on the live gateway) and returns the data to sign. Nothing is signed here. */
  async preparePayment(a: { flowId: string; payer: Hex; protocol: string }): Promise<Prepared> {
    const raw = await this.call("prepare_payment", { flow_id: a.flowId, payer: a.payer, protocol: a.protocol });
    const eip712 = find(raw, ["eip712"]) as TypedData | undefined;
    const total = find(raw, ["token_total_raw"]);
    const payload = find(raw, ["payment_payload"]);
    const contents = find(raw, ["payment_mandate_contents"]);
    const cartHash = str(find(raw, ["cart_hash"]));
    if (!eip712?.message || !eip712.primaryType || total === undefined) throw new GatewayShapeError(`prepare_payment returned no eip712/token_total_raw (reply keys: ${keysOf(raw)})`);
    if (payload === undefined || contents === undefined || !cartHash) throw new GatewayShapeError(`prepare_payment returned no payment_payload/payment_mandate_contents/cart_hash (reply keys: ${keysOf(raw)})`);
    // top-level echoes only: the same names also occur inside the payload and the typed data
    const top = (raw ?? {}) as Record<string, unknown>;
    const data = (top.data !== null && typeof top.data === "object" ? top.data : top) as Record<string, unknown>;
    return { eip712, tokenTotalRaw: BigInt(String(total)), quoteExpiresAt: str(find(raw, ["quote_expires_at"])), handoff: { payment_payload: payload, payment_mandate_contents: contents, cart_hash: cartHash }, payTo: isAddr(data.pay_to) ? data.pay_to : undefined, payer: isAddr(data.payer) ? data.payer : undefined, paymentRequestId: str(data.payment_request_id), raw };
  }

  /** Hands the wallet signature and the untouched prepare_payment output to the gateway; returns the mandate to submit. */
  async finalizePayment(a: { signature: Hex; handoff: Handoff }): Promise<string> {
    const raw = await this.call("finalize_payment", { signature: a.signature, payment_payload: a.handoff.payment_payload, payment_mandate_contents: a.handoff.payment_mandate_contents, cart_hash: a.handoff.cart_hash });
    const json = find(raw, ["payment_mandate_json"]);
    if (json === undefined) throw new GatewayShapeError(`finalize_payment returned no payment_mandate_json (reply keys: ${keysOf(raw)})`);
    return typeof json === "string" ? json : JSON.stringify(json);
  }

  submitPayment(paymentMandateJson: string): Promise<unknown> {
    return this.call("submit_payment", { payment_mandate_json: paymentMandateJson });
  }

  async queryPayment(a: { flowId?: string; paymentRequestId?: string; merchantName: string }): Promise<PaymentState> {
    const raw = await this.call("query_payment", { flow_id: a.flowId, payment_request_id: a.paymentRequestId, expected_merchant_name: a.merchantName });
    // the guide names the fields payment.status, payment.tx_signature, payment.network, payment.to_pay_address,
    // payment.payer_address and payment.status_reason; they are read from `payment` when it is there
    const payment = find(raw, ["payment"]);
    const scope = payment !== null && typeof payment === "object" ? payment : raw;
    const status = str(find(scope, ["status"])) ?? str(find(raw, ["status"])) ?? "unknown";
    const attribution = find(raw, ["attribution_verified"]);
    const tx = find(scope, ["tx_signature", "tx_hash", "transaction_hash", "txHash"]);
    const payTo = find(scope, ["to_pay_address"]);
    const payer = find(scope, ["payer_address"]);
    return { status, phase: phaseOf(status), attributionVerified: attribution === undefined ? undefined : attribution === true, txHash: isTxHash(tx) ? tx : undefined, statusReason: str(find(scope, ["status_reason"])), network: str(find(scope, ["network"])), payTo: isAddr(payTo) ? payTo : undefined, payer: isAddr(payer) ? payer : undefined, raw };
  }

  /** Polls query_payment until the payment is in a block or has failed, or the timeout passes. */
  async waitForPayment(a: { flowId: string; merchantName: string }, timeoutMs = 180_000): Promise<PaymentState> {
    const deadline = Date.now() + timeoutMs;
    let last = await this.queryPayment(a);
    while (last.phase === "pending" && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 3_000));
      last = await this.queryPayment(a);
    }
    return last;
  }
}

/** Token base units (6 decimals) -> USD decimal string, e.g. 40000n -> "0.04". */
export function unitsToUsd(units: bigint): string {
  const whole = units / 1_000_000n;
  const frac = (units % 1_000_000n).toString().padStart(6, "0").replace(/0+$/, "");
  return frac ? `${whole}.${frac.padEnd(2, "0")}` : `${whole}.00`;
}

export function usdToUnits(usd: string): bigint {
  const m = usd.trim().match(/^(\d+)(?:\.(\d{1,6}))?$/);
  if (!m) throw new Error(`not a USD amount with at most 6 decimals: ${usd}`);
  return BigInt(m[1]!) * 1_000_000n + BigInt((m[2] ?? "").padEnd(6, "0") || "0");
}

/** Cart Mandate in the shape the HSP docs describe ("Building a Cart Mandate"). */
export function buildCartMandate(a: {
  cartId: string;
  paymentRequestId: string;
  merchantName: string;
  payTo: Hex;
  token: ChainToken;
  amountUnits: bigint;
  items: { label: string; amountUnits: bigint }[];
  expiresAt: Date;
}): unknown {
  const usd = (u: bigint) => ({ currency: "USD", value: unitsToUsd(u) });
  return {
    contents: {
      id: a.cartId,
      user_cart_confirmation_required: false,
      payment_request: {
        method_data: [
          {
            supported_methods: "https://www.x402.org/",
            data: { x402Version: 2, network: a.token.network, chain_id: a.token.chainId, contract_address: a.token.address, pay_to: a.payTo, coin: a.token.symbol },
          },
        ],
        details: {
          id: a.paymentRequestId,
          display_items: a.items.map((i) => ({ label: i.label, amount: usd(i.amountUnits) })),
          total: { label: "Total", amount: usd(a.amountUnits) },
        },
      },
      cart_expiry: a.expiresAt.toISOString().replace(/\.\d{3}Z$/, "Z"),
      merchant_name: a.merchantName,
    },
  };
}
