// The HSP client against the live gateway's recorded tool list and chain config (fixtures/),
// served by a fake MCP server that records what it is sent.
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { serve } from "@hono/node-server";
import { Hono } from "hono";
import { HspClient, HSP_TOOLS, parseChainConfig, phaseOf } from "../src/hsp/client.ts";
import { McpError } from "../src/hsp/mcp.ts";

const fixture = (name: string) => JSON.parse(readFileSync(new URL(`../fixtures/${name}`, import.meta.url), "utf8"));
const toolList = fixture("hsp-qa-tools.json").tools as Record<string, { description: string; inputSchema: { properties?: Record<string, unknown>; required?: string[] } }>;
const chainConfig = fixture("hsp-qa-chain-config.json");

const calls: { name: string; args: Record<string, unknown> }[] = [];
let handshakes = 0;
let forgetSessionOnce = false;
let nextReply: Record<string, unknown> = {};
let server: { close: () => void };
const PORT = 47980;

before(() => {
  const app = new Hono();
  app.post("/", async (c) => {
    const msg = (await c.req.json()) as { id?: number; method: string; params?: { name: string; arguments: Record<string, unknown> } };
    const reply = (result: unknown) => c.json({ jsonrpc: "2.0", id: msg.id, result });
    if (msg.method === "initialize") {
      handshakes++;
      c.header("mcp-session-id", `session-${handshakes}`);
      return reply({ protocolVersion: "2025-03-26", capabilities: { tools: {} }, serverInfo: { name: "fake", version: "0" } });
    }
    if (msg.method === "notifications/initialized") return c.body(null, 202);
    if (msg.method === "tools/list") return reply({ tools: Object.entries(toolList).map(([name, t]) => ({ name, ...t })) });
    if (forgetSessionOnce) {
      forgetSessionOnce = false;
      return c.text("unknown session", 404); // what a server answers after it lost the session
    }
    calls.push({ name: msg.params!.name, args: msg.params!.arguments });
    const body = nextReply[msg.params!.name] ?? { code: 0, msg: "success", data: {} };
    if (typeof body === "string") return reply({ isError: true, content: [{ type: "text", text: body }] }); // a tool error with plain text
    return reply({ content: [{ type: "text", text: JSON.stringify(body) }] });
  });
  server = serve({ fetch: app.fetch, port: PORT, hostname: "127.0.0.1" });
});
after(() => server.close());

test("chain config: a token's network is its chain's name, not the token's display name", () => {
  const tokens = parseChainConfig(chainConfig);
  const sepolia = tokens.find((t) => t.chainId === 11155111 && t.symbol === "USDC")!;
  assert.equal(sepolia.network, "sepolia");
  assert.equal(sepolia.protocol, "eip3009");
  assert.equal(sepolia.address, "0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238");
  assert.equal(sepolia.version, "2");
  const hsk = tokens.find((t) => t.chainId === 133 && t.symbol === "USDC")!;
  assert.equal(hsk.network, "hashkey-testnet");
  assert.equal(tokens.find((t) => t.chainId === 11155111 && t.symbol === "USDT")!.protocol, "permit2");
  assert.ok(tokens.every((t) => !/usd|tether/i.test(t.network)), "no token display name leaked into network");
});

test("all nine documented statuses map to a phase", () => {
  for (const s of ["payment-required", "payment-submitted", "payment-verified", "payment-processing", "payment-timeout"]) assert.equal(phaseOf(s), "pending", s);
  for (const s of ["payment-included", "payment-safe", "payment-finalized"]) assert.equal(phaseOf(s), "included", s);
  assert.equal(phaseOf("payment-failed"), "failed");
  assert.equal(phaseOf("something-new"), "pending");
});

test("every call sends only declared arguments and all required ones", async () => {
  const hsp = new HspClient(`http://127.0.0.1:${PORT}/`);
  await hsp.assertTools();
  const eip712 = { domain: {}, types: {}, primaryType: "TransferWithAuthorization", message: { nonce: "0x01" } };
  nextReply = {
    get_chain_config: { code: 0, msg: "success", data: chainConfig },
    create_order: { code: 0, data: { flow_id: "F1", payment_request_id: "P1", payment_url: "https://x" } },
    get_order: { code: 0, data: { payment_amount: "0.04", cartmandate: { contents: { payment_request: { method_data: [{ data: { chain_id: 11155111, contract_address: "0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238", pay_to: "0xC4bd5E1A3ba54ADf2935024FD9707207CcEb9B03", coin: "USDC" } }], details: {} } } } } },
    prepare_payment: { code: 0, data: { eip712, token_total_raw: "40000", quote_expires_at: "2030-01-01T00:00:00Z", cart_hash: "abc", payment_payload: { a: 1 }, payment_mandate_contents: { b: 2 } } },
    finalize_payment: { code: 0, data: { payment_mandate_json: "{\"payment_mandate\":{}}" } },
    submit_payment: { code: 0, data: {} },
    query_payment: { code: 0, data: { status: "payment-included", attribution_verified: true } },
  };
  await hsp.getChainConfig();
  const order = await hsp.createOrder({ merchantName: "Team", payTo: "0xC4bd5E1A3ba54ADf2935024FD9707207CcEb9B03", cartMandate: { contents: {} } });
  assert.deepEqual([order.flowId, order.paymentRequestId], ["F1", "P1"]);
  const view = await hsp.getOrder("F1");
  assert.equal(view.amountUsd, "0.04");
  assert.equal(view.methods.length, 1);
  assert.equal(view.methods[0]!.chainId, 11155111);
  assert.equal(view.hasModifiers, false);
  const prepared = await hsp.preparePayment({ flowId: "F1", payer: "0x6C239E20153F7c3EE8E1a139511B25Ff4DcCbF28", protocol: "eip3009" });
  assert.equal(prepared.tokenTotalRaw, 40_000n);
  assert.deepEqual(prepared.handoff, { payment_payload: { a: 1 }, payment_mandate_contents: { b: 2 }, cart_hash: "abc" });
  const mandate = await hsp.finalizePayment({ signature: "0xabcd", handoff: prepared.handoff });
  assert.equal(mandate, "{\"payment_mandate\":{}}");
  await hsp.submitPayment(mandate);
  const state = await hsp.queryPayment({ flowId: "F1", merchantName: "Team" });
  assert.deepEqual([state.phase, state.attributionVerified, state.txHash], ["included", true, undefined]);

  const seen = new Set(calls.map((c) => c.name));
  for (const name of HSP_TOOLS.filter((t) => t !== "estimate_fee")) assert.ok(seen.has(name), `${name} was called`);
  for (const c of calls) {
    const schema = toolList[c.name]!.inputSchema;
    for (const key of Object.keys(c.args)) assert.ok(key in (schema.properties ?? {}), `${c.name}: "${key}" is not declared by the gateway`);
    for (const req of schema.required ?? []) assert.ok(c.args[req] !== undefined, `${c.name}: required "${req}" missing`);
  }
  const fin = calls.find((c) => c.name === "finalize_payment")!.args;
  assert.deepEqual(Object.keys(fin).sort(), ["cart_hash", "payment_mandate_contents", "payment_payload", "signature"]);
  assert.equal(typeof calls.find((c) => c.name === "submit_payment")!.args.payment_mandate_json, "string");
  assert.equal(calls.find((c) => c.name === "query_payment")!.args.expected_merchant_name, "Team");
});

test("an order with surcharges or without a payee is reported as such", async () => {
  const hsp = new HspClient(`http://127.0.0.1:${PORT}/`);
  nextReply = { get_order: { code: 0, data: { payment_amount: { currency: "USD", value: "5.00" }, cartmandate: { contents: { payment_request: { method_data: [{ data: { chain_id: 133, contract_address: "0x8FE3cB719Ee4410E236Cd6b72ab1fCDC06eF53c6", pay_to: "0xC4bd5E1A3ba54ADf2935024FD9707207CcEb9B03" } }], details: { modifiers: [{ total: {} }] } } } } } } };
  const view = await hsp.getOrder("F2");
  assert.equal(view.hasModifiers, true);
  assert.equal(view.amountUsd, "5.00");
  nextReply = { get_order: { code: 0, data: { payment_amount: "1.00", cartmandate: { contents: { payment_request: { method_data: [{ data: { chain_id: 133 } }] } } } } } };
  await assert.rejects(() => hsp.getOrder("F3"), /without chain_id, contract_address or pay_to/);
  nextReply = { get_order: { code: 0, data: { cartmandate: {} } } };
  await assert.rejects(() => hsp.getOrder("F4"), /no method_data/);
});

test("a gateway envelope with a non-zero code is an error even without the MCP error flag", async () => {
  const hsp = new HspClient(`http://127.0.0.1:${PORT}/`);
  nextReply = { submit_payment: { code: 30043, msg: "quote expired", data: null } };
  await assert.rejects(() => hsp.submitPayment("{}"), (e: unknown) => e instanceof McpError && e.code === 30043 && /quote expired/.test(e.message));
});

test("an argument the gateway does not declare is refused before it is sent", async () => {
  const hsp = new HspClient(`http://127.0.0.1:${PORT}/`);
  await hsp.assertTools();
  const before = calls.length;
  await assert.rejects(() => (hsp as unknown as { call: (n: string, a: object) => Promise<unknown> }).call("get_order", { flow_id: "F", payer: "0x" }), /not in the gateway's schema/);
  assert.equal(calls.length, before);
});

test("a session the gateway no longer knows is re-established once and the call is retried", async () => {
  const hsp = new HspClient(`http://127.0.0.1:${PORT}/`);
  nextReply = { query_payment: { code: 0, data: { status: "payment-processing", attribution_verified: true } } };
  await hsp.assertTools();
  const before = handshakes;
  forgetSessionOnce = true;
  const state = await hsp.queryPayment({ flowId: "F", merchantName: "Team" });
  assert.equal(state.phase, "pending");
  assert.equal(handshakes, before + 1, "exactly one new handshake");
});

test("query_payment is read as the organisers' guide describes it: fields under payment, hash in tx_signature", async () => {
  const hsp = new HspClient(`http://127.0.0.1:${PORT}/`);
  const hash = `0x${"ab".repeat(32)}`;
  nextReply = { query_payment: { code: 0, data: { attribution_verified: true, merchant_name: "Team", payment: { status: "payment-safe", tx_signature: hash, network: "sepolia", to_pay_address: "0xC4bd5E1A3ba54ADf2935024FD9707207CcEb9B03", payer_address: "0x6C239E20153F7c3EE8E1a139511B25Ff4DcCbF28", status_reason: "" } } } };
  const done = await hsp.queryPayment({ flowId: "F", merchantName: "Team" });
  assert.deepEqual({ status: done.status, phase: done.phase, tx: done.txHash, attributed: done.attributionVerified, network: done.network, payTo: done.payTo, payer: done.payer }, { status: "payment-safe", phase: "included", tx: hash, attributed: true, network: "sepolia", payTo: "0xC4bd5E1A3ba54ADf2935024FD9707207CcEb9B03", payer: "0x6C239E20153F7c3EE8E1a139511B25Ff4DcCbF28" });
  // before broadcast the hash is an empty string, and a failure carries its reason
  nextReply = { query_payment: { code: 0, data: { attribution_verified: false, payment: { status: "payment-failed", tx_signature: "", status_reason: "insufficient balance" } } } };
  const failed = await hsp.queryPayment({ flowId: "F", merchantName: "Other" });
  assert.deepEqual({ phase: failed.phase, tx: failed.txHash, attributed: failed.attributionVerified, reason: failed.statusReason }, { phase: "failed", tx: undefined, attributed: false, reason: "insufficient balance" });
  // a flat reply is still understood
  nextReply = { query_payment: { code: 0, data: { status: "payment-processing", attribution_verified: true } } };
  assert.equal((await hsp.queryPayment({ flowId: "F", merchantName: "Team" })).phase, "pending");
});

test("the first real order's get_order reply is read correctly", async () => {
  const { readFileSync } = await import("node:fs");
  const real = JSON.parse(readFileSync(new URL("../fixtures/hsp-qa-get-order.json", import.meta.url), "utf8")) as { result: unknown };
  const hsp = new HspClient(`http://127.0.0.1:${PORT}/`);
  nextReply = { get_order: { code: 0, data: real.result } };
  const order = await hsp.getOrder("F");
  assert.equal(order.methods.length, 1);
  assert.deepEqual(order.methods[0], { chainId: 11155111, contract: "0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238", payTo: "0xCEAb8bc111e12EcBB8d933d6B1683C70e8bBbd80", coin: "USDC", network: "sepolia" });
  assert.equal(order.amountUsd, "0.06");
  assert.equal(order.hasModifiers, false);
  assert.equal(order.merchantName, "Footnote");
  assert.match(order.paymentRequestId!, /^FN-cpp-pitfalls-/);
});

test("the first real quote and status replies are read correctly", async () => {
  const { readFileSync } = await import("node:fs");
  const load = (name: string) => (JSON.parse(readFileSync(new URL(`../fixtures/${name}`, import.meta.url), "utf8")) as { result: unknown }).result;
  const hsp = new HspClient(`http://127.0.0.1:${PORT}/`);
  nextReply = { prepare_payment: { code: 0, data: load("hsp-qa-prepare-payment.json") }, query_payment: { code: 0, data: load("hsp-qa-query-payment.json") } };
  const quote = await hsp.preparePayment({ flowId: "F", payer: "0x6C239E20153F7c3EE8E1a139511B25Ff4DcCbF28", protocol: "eip3009" });
  assert.equal(quote.tokenTotalRaw, 60013n);
  assert.equal(quote.eip712.primaryType, "TransferWithAuthorization");
  assert.equal(quote.payTo, "0xCEAb8bc111e12EcBB8d933d6B1683C70e8bBbd80");
  assert.equal(quote.payer, "0x6C239E20153F7c3EE8E1a139511B25Ff4DcCbF28");
  assert.match(quote.paymentRequestId!, /^FN-cpp-pitfalls-/);
  assert.equal(quote.quoteExpiresAt, "2026-12-02T10:22:19Z");
  assert.equal((quote.handoff.payment_payload as { payload: { signature: string } }).payload.signature, "", "the recorded quote is unsigned");
  const paid = await hsp.queryPayment({ flowId: "F", merchantName: "Footnote" });
  assert.deepEqual({ status: paid.status, phase: paid.phase, attributed: paid.attributionVerified, tx: paid.txHash, network: paid.network, payTo: paid.payTo, payer: paid.payer }, { status: "payment-included", phase: "included", attributed: true, tx: "0x547b7fd5419f25f817957d3fcf3e1f313ef13df22295198825159cc3b27d42e0", network: "sepolia", payTo: "0xCEAb8bc111e12EcBB8d933d6B1683C70e8bBbd80", payer: "0x6C239E20153F7c3EE8E1a139511B25Ff4DcCbF28" });
});

test("a refusal the live gateway sends as a tool error with text still yields its code", async () => {
  const { McpError } = await import("../src/hsp/mcp.ts");
  const hsp = new HspClient(`http://127.0.0.1:${PORT}/`);
  // seen on the QA gateway for a payment some fifteen minutes after it was reported safe
  nextReply = { query_payment: "gateway code 30001: payment invalid" };
  await assert.rejects(
    () => hsp.queryPayment({ flowId: "F", merchantName: "Team" }),
    (e: unknown) => e instanceof McpError && e.code === 30001 && /payment invalid/.test(e.message),
  );
  nextReply = { query_payment: "something else went wrong" };
  await assert.rejects(() => hsp.queryPayment({ flowId: "F", merchantName: "Team" }), (e: unknown) => e instanceof McpError && e.code === undefined);
});
