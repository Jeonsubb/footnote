/**
 * Local stand-in for the HSP Agentic Payment MCP server.
 *
 * It takes the same arguments and returns the same field names as the live QA gateway
 * (see fixtures/hsp-qa-tools.json), so the same client code runs against both. It is used in
 * tests and when the gateway is not reachable.
 *
 * What is real here: the payer signs a genuine EIP-712 TransferWithAuthorization (EIP-3009) and
 * this server, acting as the gateway, verifies it and broadcasts the transfer of a test token on
 * the configured chain.
 * What is not: it is not HSP. Minimum amounts and most error codes are not modelled.
 *
 * Switches (environment, read at call time) for situations the real gateway can produce:
 *   SIM_QUOTE_TTL_S        how long a quote lasts (default 300)
 *   SIM_AUTH_VALIDITY_S    how long the authorization stays valid (default 900)
 *   SIM_FEE_UNITS          network fee added to the token amount, as when gas is not advanced (default 0)
 *   SIM_HIDE_TX_HASH=1     query_payment returns no transaction hash
 *   SIM_FORCE_STATUS       query_payment always reports this status (e.g. payment-timeout) while the payment proceeds
 *   SIM_PREPARE_CODE       prepare_payment answers with this error code
 *   SIM_FINALIZE_CODE      finalize_payment answers with this error code
 *   SIM_SUBMIT_CODE        submit_payment answers with this error code and executes nothing
 *   SIM_SUBMIT_HTTP_ERROR  accept: execute, then answer HTTP 502; drop: answer HTTP 502 and execute nothing
 *   SIM_HIDE_ECHOES=1      prepare_payment does not repeat recipient, payer and order id next to the data to sign
 *   SIM_ECHO_ARGS=1        simulated refusals repeat the arguments they were given in the error text, as a real gateway might
 */
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { serve } from "@hono/node-server";
import { Hono } from "hono";
import { getAddress, isAddress, parseSignature, verifyTypedData, type Hex } from "viem";
import { TestUSDCAbi } from "../../chain/artifacts.ts";
import { accountFromEnv, hskChain, publicClient, walletFor } from "../../chain/client.ts";
import { env, envOpt, settings } from "../../shared/config.ts";
import { JsonStore } from "../../shared/store.ts";
import { usdToUnits } from "../client.ts";

type Status = "payment-required" | "payment-processing" | "payment-included" | "payment-failed";

interface SimOrder {
  flow_id: string;
  payment_request_id: string;
  merchant_name: string;
  pay_to: Hex;
  payment_amount: string; // USD
  token_total_raw: string;
  contents: Record<string, unknown>; // the cart mandate contents as stored (pay_to overwritten)
  status: Status;
  payer?: Hex;
  quote_expires_at?: string;
  authorization?: { from: Hex; to: Hex; value: string; validAfter: string; validBefore: string; nonce: Hex };
  signature?: Hex;
  tx_hash?: Hex;
  error?: string;
  created_at: string;
}

class ToolError extends Error {
  constructor(readonly code: number, message: string) {
    super(message);
  }
}

const TOKEN = () => getAddress(env("SIM_TOKEN_ADDRESS"));
const NETWORK = "hashkey-testnet";
const TOKEN_NAME = "Footnote Test USDC";
const TOKEN_VERSION = "1";
const quoteTtlMs = () => Number(envOpt("SIM_QUOTE_TTL_S") ?? "300") * 1000;
const feeUnits = () => BigInt(envOpt("SIM_FEE_UNITS") ?? "0");

const echo = (args: unknown) => (envOpt("SIM_ECHO_ARGS") ? ` ${JSON.stringify(args)}` : "");

/** Thrown to make the HTTP layer answer 502 instead of a tool result, like a gateway that is cut off mid-call. */
class HttpFault extends Error {}
const store = new JsonStore<{ orders: Record<string, SimOrder> }>("sim-orders.json", { orders: {} });
const gateway = () => accountFromEnv("DEPLOYER_KEY");

const TYPES = {
  TransferWithAuthorization: [
    { name: "from", type: "address" },
    { name: "to", type: "address" },
    { name: "value", type: "uint256" },
    { name: "validAfter", type: "uint256" },
    { name: "validBefore", type: "uint256" },
    { name: "nonce", type: "bytes32" },
  ],
} as const;

const domain = () => ({ name: TOKEN_NAME, version: TOKEN_VERSION, chainId: settings.chainId(), verifyingContract: TOKEN() });
const cartHash = (contents: unknown) => createHash("sha256").update(JSON.stringify(contents)).digest("hex");
const all = () => Object.values(store.get().orders);
const save = (flowId: string, fn: (o: SimOrder) => void) => store.update((s) => fn(s.orders[flowId]!));

function byFlow(flowId: unknown): SimOrder {
  const o = store.get().orders[String(flowId)];
  if (!o) throw new ToolError(10003, `no order with flow_id ${String(flowId)}`);
  return o;
}

function byPaymentId(id: unknown): SimOrder {
  const o = all().find((x) => x.payment_request_id === String(id));
  if (!o) throw new ToolError(10003, `no order with payment_request_id ${String(id)}`);
  return o;
}

const quoteExpired = (o: SimOrder) => !o.quote_expires_at || Date.parse(o.quote_expires_at) <= Date.now();

/** Broadcasts the authorized transfer without making the caller wait, like the real gateway. One at a time, so the gateway wallet's nonces do not race. */
let broadcasting: Promise<unknown> = Promise.resolve();
function broadcast(flowId: string): void {
  const o = byFlow(flowId);
  const m = o.authorization!;
  const sig = parseSignature(o.signature!);
  const job = async () => {
    try {
      const account = gateway();
      const hash = await walletFor(account).writeContract({
        account,
        chain: hskChain(),
        address: TOKEN(),
        abi: TestUSDCAbi,
        functionName: "transferWithAuthorization",
        args: [m.from, m.to, BigInt(m.value), BigInt(m.validAfter), BigInt(m.validBefore), m.nonce, Number(sig.v ?? 27n + BigInt(sig.yParity ?? 0)), sig.r, sig.s],
      });
      const receipt = await publicClient().waitForTransactionReceipt({ hash, timeout: 90_000 });
      save(flowId, (x) => {
        x.tx_hash = hash;
        x.status = receipt.status === "success" ? "payment-included" : "payment-failed";
      });
    } catch (e) {
      // a receipt that is merely late is not a failed payment
      if (/Timed out while waiting for transaction/i.test((e as Error).message)) return;
      save(flowId, (x) => {
        x.status = "payment-failed";
        x.error = (e as Error).message.split("\n")[0];
      });
    }
  };
  broadcasting = broadcasting.then(job, job);
}

const tools: Record<string, { description: string; inputSchema: object; run: (a: Record<string, any>) => Promise<unknown> }> = {
  get_chain_config: {
    description: "Networks and tokens enabled by the gateway.",
    inputSchema: { type: "object", properties: {} },
    run: async () => ({
      networks: [{ chain_id: settings.chainId(), name: NETWORK, display_name: "HashKey Chain Testnet (simulator)", is_testnet: true }],
      tokens: [{ address: TOKEN(), chain_id: settings.chainId(), decimals: 6, name: TOKEN_NAME, symbol: "tUSDC", payment_protocol: "eip3009", version: TOKEN_VERSION, is_stablecoin: true }],
    }),
  },
  create_order: {
    description: "Create an order from the receiving side's Cart Mandate.",
    inputSchema: {
      type: "object",
      required: ["merchant_name", "pay_to", "cart_mandate"],
      properties: { merchant_name: { type: "string" }, pay_to: { type: "string" }, cart_mandate: { type: "object" }, redirect_url: { type: "string" } },
    },
    run: async (a) => {
      if (!a.merchant_name || typeof a.merchant_name !== "string") throw new ToolError(10001, "merchant_name is required");
      if (!isAddress(String(a.pay_to))) throw new ToolError(10001, "pay_to must be a 42-character 0x address");
      if (a.cart_mandate?.merchant_authorization) throw new ToolError(10001, "do not send merchant_authorization");
      const c = a.cart_mandate?.contents;
      const pr = c?.payment_request;
      const details = pr?.details;
      const methods = pr?.method_data;
      if (!c?.id || !c?.cart_expiry || !Array.isArray(methods) || methods.length === 0 || !details?.id || !details?.total?.amount) throw new ToolError(10001, "cart_mandate is missing contents.id, cart_expiry, method_data or details");
      for (const m of methods) {
        if (String(m.supported_methods).replace(/\/$/, "") !== "https://www.x402.org" || m.data?.x402Version !== 2) throw new ToolError(10001, "method_data must be x402 version 2");
        if (Number(m.data?.chain_id) !== settings.chainId() || getAddress(String(m.data?.contract_address)) !== TOKEN()) throw new ToolError(10001, "network or token is not enabled; call get_chain_config");
      }
      if (details.total.amount.currency !== "USD") throw new ToolError(10001, "amount.currency must be USD");
      if (Number.isNaN(Date.parse(c.cart_expiry)) || Date.parse(c.cart_expiry) < Date.now()) throw new ToolError(40001, "cart_expiry is missing or in the past");
      const units = usdToUnits(String(details.total.amount.value));
      if (units <= 0n) throw new ToolError(10001, "amount must be greater than 0");
      const items = (details.display_items ?? []) as { amount: { value: string } }[];
      if (items.length && items.reduce((s, i) => s + usdToUnits(String(i.amount.value)), 0n) !== units) throw new ToolError(10001, "sum of display_items does not equal total");
      if (all().some((o) => o.payment_request_id === details.id)) throw new ToolError(10004, "duplicate payment_request_id");
      const payTo = getAddress(String(a.pay_to));
      // the separately supplied pay_to is written into every method, and the merchant name is overwritten
      const contents = JSON.parse(JSON.stringify(c)) as Record<string, any>;
      contents.merchant_name = a.merchant_name;
      for (const m of contents.payment_request.method_data) m.data.pay_to = payTo;
      const o: SimOrder = { flow_id: randomUUID(), payment_request_id: String(details.id), merchant_name: a.merchant_name, pay_to: payTo, payment_amount: String(details.total.amount.value), token_total_raw: units.toString(), contents, status: "payment-required", created_at: new Date().toISOString() };
      store.update((s) => void (s.orders[o.flow_id] = o));
      return { flow_id: o.flow_id, payment_request_id: o.payment_request_id, payment_url: `sim://checkout/${o.flow_id}` };
    },
  },
  get_order: {
    description: "Read the order created by create_order.",
    inputSchema: { type: "object", required: ["flow_id"], properties: { flow_id: { type: "string" } } },
    run: async (a) => {
      const o = byFlow(a.flow_id);
      // shaped like the live gateway's reply (fixtures/hsp-qa-get-order.json): the methods once flat at the
      // top level and once wrapped in `data` inside the cart
      const methods = ((o.contents as any).payment_request.method_data as { data: Record<string, unknown> }[]).map((m) => m.data);
      return {
        flow_id: o.flow_id,
        payment_request_id: o.payment_request_id,
        cart_mandate_id: (o.contents as any).id,
        status: o.status,
        merchant_name: o.merchant_name,
        payment_amount: { currency: "USD", value: o.payment_amount },
        method_data: methods,
        gas_fee_configs: methods.map((m) => ({ gas_fee_advanced: feeUnits() === 0n, network: m.network })),
        cartmandate: { contents: o.contents },
      };
    },
  },
  prepare_payment: {
    description: "Lock a quote and return the unsigned data for a flow_id, a payer address and a protocol.",
    inputSchema: {
      type: "object",
      required: ["flow_id", "payer", "protocol"],
      properties: { flow_id: { type: "string" }, payer: { type: "string" }, protocol: { type: "string" } },
    },
    run: async (a) => {
      const o = byFlow(a.flow_id);
      if (envOpt("SIM_PREPARE_CODE")) throw new ToolError(Number(envOpt("SIM_PREPARE_CODE")), `prepare refused (simulated)${echo(a)}`);
      if (o.status !== "payment-required") throw new ToolError(40001, `order is ${o.status}`);
      if (Date.parse(String((o.contents as any).cart_expiry)) < Date.now()) throw new ToolError(40001, "order expired");
      if (!isAddress(String(a.payer))) throw new ToolError(10001, "payer must be an address");
      if (a.protocol !== "eip3009") throw new ToolError(10001, "this token's payment_protocol is eip3009");
      // when the gateway does not advance gas, the fee is part of the amount the payer authorises
      const total = (BigInt(o.token_total_raw) + feeUnits()).toString();
      const authorization = { from: getAddress(String(a.payer)), to: o.pay_to, value: total, validAfter: "0", validBefore: String(Math.floor(Date.now() / 1000) + Number(envOpt("SIM_AUTH_VALIDITY_S") ?? "900")), nonce: `0x${randomBytes(32).toString("hex")}` as Hex };
      const quote_expires_at = new Date(Date.now() + quoteTtlMs()).toISOString();
      // a new quote replaces the previous one, including any signature given for it
      save(o.flow_id, (x) => {
        x.payer = authorization.from;
        x.authorization = authorization;
        x.quote_expires_at = quote_expires_at;
        x.signature = undefined;
      });
      return {
        flow_id: o.flow_id,
        token_total_raw: total,
        ...(envOpt("SIM_HIDE_ECHOES") === "1" ? {} : { pay_to: o.pay_to, payer: authorization.from, payment_request_id: o.payment_request_id }),
        gas_fee_advanced: feeUnits() === 0n,
        gas_fee: feeUnits().toString(),
        quote_expires_at,
        cart_hash: cartHash(o.contents),
        eip712: { domain: domain(), types: TYPES, primaryType: "TransferWithAuthorization", message: authorization },
        payment_payload: { x402Version: 2, accepted: { scheme: "exact", network: `eip155:${settings.chainId()}`, asset: TOKEN(), payTo: o.pay_to, amount: total, extra: { protocol: "eip3009" } }, payload: { signature: "", authorization } },
        payment_mandate_contents: { payment_mandate_id: o.payment_request_id, payment_details_total: { label: "Total", amount: { currency: "USD", value: o.payment_amount } } },
      };
    },
  },
  finalize_payment: {
    description: "Turn the wallet signature of prepare_payment.eip712 into a submittable PaymentMandate.",
    inputSchema: {
      type: "object",
      required: ["signature", "payment_payload", "payment_mandate_contents", "cart_hash"],
      properties: { signature: { type: "string" }, payment_payload: { type: "object" }, payment_mandate_contents: { type: "object" }, cart_hash: { type: "string" } },
    },
    run: async (a) => {
      const o = byPaymentId(a.payment_mandate_contents?.payment_mandate_id);
      if (a.cart_hash !== cartHash(o.contents)) throw new ToolError(10001, "cart_hash does not match the order");
      if (!o.authorization) throw new ToolError(40001, "call prepare_payment first");
      if (quoteExpired(o)) throw new ToolError(30043, "quote expired; call prepare_payment again");
      if (envOpt("SIM_FINALIZE_CODE")) throw new ToolError(Number(envOpt("SIM_FINALIZE_CODE")), `finalize refused (simulated)${echo(a)}`);
      const m = o.authorization;
      const valid = await verifyTypedData({
        address: m.from,
        domain: domain(),
        types: TYPES,
        primaryType: "TransferWithAuthorization",
        message: { from: m.from, to: m.to, value: BigInt(m.value), validAfter: BigInt(m.validAfter), validBefore: BigInt(m.validBefore), nonce: m.nonce },
        signature: a.signature as Hex,
      }).catch(() => false);
      if (!valid) throw new ToolError(10002, "signature does not match the prepared authorization");
      save(o.flow_id, (x) => void (x.signature = a.signature as Hex));
      const payload = { ...(a.payment_payload as object), payload: { signature: a.signature, authorization: m } };
      return { payment_mandate_json: JSON.stringify({ payment_mandate: { payment_mandate_contents: { ...a.payment_mandate_contents, payment_response: { request_id: o.payment_request_id, method_name: "https://www.x402.org", details: { payment_payload: payload } } }, user_authorization: `sim.${m.from}` } }) };
    },
  },
  estimate_fee: {
    description: "Fee quote for an order.",
    inputSchema: { type: "object", required: ["payment_request_id", "payment_payload", "merchant_name"], properties: { payment_request_id: { type: "string" }, payment_payload: { type: "string" }, merchant_name: { type: "string" } } },
    run: async (a) => {
      const o = byPaymentId(a.payment_request_id);
      return { payment_request_id: o.payment_request_id, gas_fee_advanced: true, gas_fee: "0", token_usd: o.payment_amount, token_total_raw: o.token_total_raw };
    },
  },
  submit_payment: {
    description: "Submit the payment_mandate_json returned by finalize_payment.",
    inputSchema: { type: "object", required: ["payment_mandate_json"], properties: { payment_mandate_json: { type: "string" } } },
    run: async (a) => {
      if (typeof a.payment_mandate_json !== "string") throw new ToolError(10001, "payment_mandate_json must be a string");
      let parsed: any;
      try {
        parsed = JSON.parse(a.payment_mandate_json);
      } catch {
        throw new ToolError(10001, "payment_mandate_json is not JSON");
      }
      const o = byPaymentId(parsed?.payment_mandate?.payment_mandate_contents?.payment_mandate_id);
      if (o.status !== "payment-required") return { payment_request_id: o.payment_request_id, status: o.status };
      if (!o.signature || !o.authorization) throw new ToolError(40001, "call finalize_payment first");
      if (quoteExpired(o)) throw new ToolError(30043, "quote expired; call prepare_payment again");
      if (envOpt("SIM_SUBMIT_CODE")) throw new ToolError(Number(envOpt("SIM_SUBMIT_CODE")), `submit refused (simulated)${echo(a)}`);
      if (envOpt("SIM_SUBMIT_HTTP_ERROR") === "drop") throw new HttpFault("cut off before the gateway acted");
      save(o.flow_id, (x) => void (x.status = "payment-processing"));
      broadcast(o.flow_id);
      if (envOpt("SIM_SUBMIT_HTTP_ERROR") === "accept") throw new HttpFault("cut off after the gateway acted");
      return { payment_request_id: o.payment_request_id, status: "payment-processing" };
    },
  },
  query_payment: {
    description: "Payment status, with the merchant name read back for attribution.",
    inputSchema: { type: "object", required: ["expected_merchant_name"], properties: { flow_id: { type: "string" }, payment_request_id: { type: "string" }, expected_merchant_name: { type: "string" } } },
    run: async (a) => {
      if (!a.expected_merchant_name) throw new ToolError(10001, "expected_merchant_name is required");
      const o = a.flow_id ? byFlow(a.flow_id) : byPaymentId(a.payment_request_id);
      // shaped as the organisers' guide describes the reply: the payment's own fields under `payment`
      const status = envOpt("SIM_FORCE_STATUS") ?? o.status;
      const method = ((o.contents as any).payment_request.method_data[0] ?? {}).data ?? {};
      return {
        flow_id: o.flow_id,
        payment_request_id: o.payment_request_id,
        merchant_name: o.merchant_name,
        attribution_verified: o.merchant_name === a.expected_merchant_name,
        payment: { status, status_reason: o.error ?? "", tx_signature: o.tx_hash && envOpt("SIM_HIDE_TX_HASH") !== "1" ? o.tx_hash : "", network: method.network ?? "", to_pay_address: o.pay_to, payer_address: o.authorization?.from ?? "" },
      };
    },
  },
};

export function buildSimApp(): Hono {
  const app = new Hono();
  app.get("/", (c) => c.json({ service: "HSP simulator (not HSP)", tools: Object.keys(tools), token: TOKEN(), chain_id: settings.chainId(), gateway: gateway().address }));
  app.post("/mcp", async (c) => {
    const msg = (await c.req.json().catch(() => null)) as { id?: number; method?: string; params?: any } | null;
    if (!msg?.method) return c.json({ jsonrpc: "2.0", id: null, error: { code: -32600, message: "invalid request" } }, 400);
    const reply = (result: unknown) => c.json({ jsonrpc: "2.0", id: msg.id, result });
    switch (msg.method) {
      case "initialize":
        c.header("mcp-session-id", randomUUID());
        return reply({ protocolVersion: "2025-03-26", capabilities: { tools: {} }, serverInfo: { name: "hsp-agentic-payment-simulator", version: "0.2.0" } });
      case "notifications/initialized":
        return c.body(null, 202);
      case "ping":
        return reply({});
      case "tools/list":
        return reply({ tools: Object.entries(tools).map(([name, t]) => ({ name, description: t.description, inputSchema: t.inputSchema })) });
      case "tools/call": {
        const tool = tools[String(msg.params?.name)];
        if (!tool) return c.json({ jsonrpc: "2.0", id: msg.id, error: { code: -32602, message: `unknown tool ${String(msg.params?.name)}` } });
        try {
          const body = { code: 0, msg: "success", data: await tool.run((msg.params?.arguments ?? {}) as Record<string, any>) };
          return reply({ content: [{ type: "text", text: JSON.stringify(body) }], structuredContent: body });
        } catch (e) {
          if (e instanceof HttpFault) return c.text("bad gateway (simulated)", 502);
          const body = { code: e instanceof ToolError ? e.code : 10005, msg: (e as Error).message, data: null };
          // like the live gateway, errors come back as an envelope without the MCP error flag
          return reply({ content: [{ type: "text", text: JSON.stringify(body) }], structuredContent: body });
        }
      }
      default:
        return c.json({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: `method ${msg.method} not found` } });
    }
  });
  return app;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const port = settings.simPort();
  serve({ fetch: buildSimApp().fetch, port, hostname: "127.0.0.1" });
  console.log(`HSP simulator on http://127.0.0.1:${port}/mcp  token ${TOKEN()}  gateway ${gateway().address}`);
}
