// Full flow on a local chain (anvil) with the simulated gateway: deploy, register, answer, record,
// then pay in three steps (prepare, approve, submit) and follow the payment to confirmation.
// Also the ways it must not go wrong. Skipped when anvil (Foundry) is not installed.
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";

const anvilBin = [process.env.ANVIL_BIN, join(homedir(), ".foundry/bin/anvil"), "anvil"].find((b) => b && (b === "anvil" ? spawnSync("anvil", ["--version"]).status === 0 : existsSync(b)));
const RPC_PORT = 47990;
const skip = !anvilBin && "anvil not installed";

let anvil: ChildProcess | undefined;
let varDir = "";
const servers: { close: () => void }[] = [];
const rpc = (method: string, params: unknown[] = []) => fetch(process.env.RPC_URL!, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) }).then((r) => r.json());
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

before(async () => {
  if (!anvilBin) return;
  varDir = mkdtempSync(join(tmpdir(), "footnote-e2e-"));
  Object.assign(process.env, {
    FOOTNOTE_VAR_DIR: varDir, RPC_URL: `http://127.0.0.1:${RPC_PORT}`, CHAIN_ID: "133", HSP_MODE: "sim", ANTHROPIC_API_KEY: "",
    SIM_PORT: "47991", PUBLISHER_PORT: "47992", PUBLISHER_URL_OVERRIDE: "http://127.0.0.1:47992", OPERATOR_TOKEN: "", TRUSTED_SOURCE_IDS: "", SIM_AUTH_VALIDITY_S: "3000",
  });
  const { generatePrivateKey, privateKeyToAccount } = await import("viem/accounts");
  const keyNames = ["DEPLOYER_KEY", "PAYER_KEY", "PUB1_KEY", "PUB2_KEY", "PUB3_KEY"];
  for (const name of keyNames) process.env[name] = generatePrivateKey(); // throwaway keys, funded below
  anvil = spawn(anvilBin, ["--port", String(RPC_PORT), "--chain-id", "133", "--silent"], { stdio: "ignore" });
  for (let i = 0; i < 50; i++) {
    if (await rpc("eth_chainId").then(() => true).catch(() => false)) break;
    await sleep(100);
  }
  for (const name of keyNames) await rpc("anvil_setBalance", [privateKeyToAccount(process.env[name] as `0x${string}`).address, "0x56bc75e2d63100000"]);

  const { FootnoteLedgerAbi, FootnoteLedgerBytecode, TestUSDCAbi, TestUSDCBytecode } = await import("../src/chain/artifacts.ts");
  const { accountFromEnv, hskChain, publicClient, walletFor } = await import("../src/chain/client.ts");
  const deployer = accountFromEnv("DEPLOYER_KEY");
  const wallet = walletFor(deployer);
  const deploy = async (abi: unknown, bytecode: string) => {
    const hash = await wallet.deployContract({ abi: abi as never, bytecode: bytecode as `0x${string}`, account: deployer, chain: hskChain() });
    return (await publicClient().waitForTransactionReceipt({ hash })).contractAddress!;
  };
  process.env.LEDGER_ADDRESS = await deploy(FootnoteLedgerAbi, FootnoteLedgerBytecode);
  process.env.SIM_TOKEN_ADDRESS = await deploy(TestUSDCAbi, TestUSDCBytecode);
  const mint = await wallet.writeContract({ account: deployer, chain: hskChain(), address: process.env.SIM_TOKEN_ADDRESS as `0x${string}`, abi: TestUSDCAbi, functionName: "mint", args: [accountFromEnv("PAYER_KEY").address, 50_000_000n] });
  await publicClient().waitForTransactionReceipt({ hash: mint });

  const { PUBLISHERS } = await import("../src/shared/config.ts");
  const { loadCorpus } = await import("../src/shared/corpus.ts");
  const { registerSource } = await import("../src/chain/ledger.ts");
  for (const p of PUBLISHERS) {
    const corpus = loadCorpus(p.slug);
    const account = accountFromEnv(p.keyEnv);
    await registerSource(account, { sourceId: corpus.sourceId, payTo: account.address, price: p.pricePerCitation, root: corpus.root, count: corpus.passages.length, uri: `http://127.0.0.1:47992/pub/${p.slug}` });
  }
  const { serve } = await import("@hono/node-server");
  const { buildSimApp } = await import("../src/hsp/sim/server.ts");
  const { buildPublisherApp } = await import("../src/publisher/server.ts");
  servers.push(serve({ fetch: buildSimApp().fetch, port: 47991, hostname: "127.0.0.1" }));
  servers.push(serve({ fetch: buildPublisherApp().fetch, port: 47992, hostname: "127.0.0.1" }));
});

after(() => {
  for (const s of servers) s.close();
  anvil?.kill();
  if (varDir) rmSync(varDir, { recursive: true, force: true });
});

const mods = async () => ({
  agent: await import("../src/payer/agent.ts"),
  settle: await import("../src/payer/settle.ts"),
  ledger: await import("../src/chain/ledger.ts"),
  chain: await import("../src/chain/client.ts"),
  abi: await import("../src/chain/artifacts.ts"),
});
const balanceOf = async (a: `0x${string}`) => {
  const { chain, abi } = await mods();
  return chain.publicClient().readContract({ address: process.env.SIM_TOKEN_ADDRESS as `0x${string}`, abi: abi.TestUSDCAbi, functionName: "balanceOf", args: [a] });
};
let nextPassage = 0;
/** Runs up a tab with a chosen publisher by recording one proven citation directly; returns its ledger row. */
async function oweTo(slug: string) {
  const { agent, ledger, chain } = await mods();
  const { loadCorpus, proofOf } = await import("../src/shared/corpus.ts");
  const { keccak256, stringToBytes } = await import("viem");
  const corpus = loadCorpus(slug);
  const onChain = (await ledger.getSource(corpus.sourceId))!;
  const p = corpus.passages[nextPassage++ % corpus.passages.length]!;
  await ledger.recordCitations(chain.accountFromEnv("PAYER_KEY"), keccak256(stringToBytes(`test-answer-${slug}-${nextPassage}-${Date.now()}`)), corpus.sourceId, [{ index: p.index, textHash: p.textHash, proof: proofOf(corpus, p.index) }], onChain.pricePerCitation, onChain.version);
  return (await agent.ledgerRows()).find((r) => r.publisher.sourceId === corpus.sourceId)!;
}
/** Pays whatever is owed to a publisher, start to finish. */
async function payOff(sourceId: `0x${string}`) {
  const { settle } = await mods();
  const review = await settle.prepareSettlement(sourceId);
  await settle.approveIntent(review.id);
  await settle.submitIntent(review.id);
  return settle.runIntent(review.id, 60_000, 300);
}
/** Rewrites an intent on disk and reloads, as if the process had stopped in that state and restarted. */
async function restartWith(id: string, patch: Record<string, unknown>) {
  const { settle } = await mods();
  const { readFileSync, writeFileSync } = await import("node:fs");
  const file = join(varDir, "intents.json");
  const data = JSON.parse(readFileSync(file, "utf8")) as { list: Record<string, unknown>[] };
  Object.assign(data.list.find((i) => i.id === id)!, patch);
  writeFileSync(file, JSON.stringify(data));
  settle.reloadIntents();
}

/** Runs up a tab with one publisher and returns its ledger row. */
async function owe(question: string) {
  const { agent } = await mods();
  const a = await agent.ask(question);
  const charge = a.charges.find((c) => c.recordTx)!;
  assert.ok(charge, "the answer recorded at least one citation");
  return (await agent.ledgerRows()).find((r) => r.publisher.sourceId === charge.sourceId)!;
}

test("answer, record, then prepare, approve, submit and follow to confirmation", { skip }, async () => {
  const { agent, settle } = await mods();
  const a = await agent.ask("신호등 주기 문제에서 왜 최소공배수까지만 확인하면 되나요? 오버플로는 어떻게 피하나요?");
  assert.ok(a.charges.length >= 2, "answer should cite at least two publishers");
  assert.ok(a.charges.every((c) => c.recordTx), "every charge is recorded on-chain");
  for (const audit of await agent.auditAnswer(a.id)) assert.equal(audit.ok, true, `${audit.publisher} audit`);

  const rows = (await agent.ledgerRows()).filter((r) => r.outstanding > 0n);
  assert.equal(rows.reduce((s, r) => s + r.outstanding, 0n), a.total);
  for (const row of rows) {
    const start = await balanceOf(row.publisher.onChain.payTo);
    const review = await settle.prepareSettlement(row.publisher.sourceId);
    assert.equal(review.state, "review");
    assert.equal(review.signature, undefined, "nothing is signed at prepare");
    assert.equal(review.tokenTotalRaw, row.outstanding);
    assert.equal(review.payTo, row.publisher.onChain.payTo);
    assert.ok(review.checks.every((c) => c.ok === true));
    assert.equal(await balanceOf(row.publisher.onChain.payTo), start, "no money moved at prepare");
    assert.equal((await settle.prepareSettlement(row.publisher.sourceId)).id, review.id, "preparing again returns the same intent");

    const pub = settle.publicIntent(review) as Record<string, unknown>;
    for (const secret of ["eip712", "handoff", "signature", "paymentMandateJson", "flowId"]) assert.ok(!(secret in pub), `${secret} is not exposed`);

    assert.equal((await settle.approveIntent(review.id)).state, "signed");
    await assert.rejects(() => settle.approveIntent(review.id), /expected review/);
    await assert.rejects(() => settle.prepareSettlement(row.publisher.sourceId), /still in progress/);
    assert.equal(await balanceOf(row.publisher.onChain.payTo), start, "no money moved at approve");

    const [first, second] = await Promise.allSettled([settle.submitIntent(review.id), settle.submitIntent(review.id)]);
    assert.equal([first, second].filter((r) => r.status === "fulfilled").length, 1, "only one of two simultaneous submits wins");
    const done = await settle.runIntent(review.id, 60_000, 300);
    assert.equal(done.state, "confirmed", done.note);
    assert.ok(done.txHash && done.reportTx && done.confirmTx);
    assert.equal(done.signature, undefined, "signature is wiped once it is no longer needed");
    assert.equal((await balanceOf(row.publisher.onChain.payTo)) - start, row.outstanding, "the publisher received exactly what was owed, once");
  }
  for (const r of await agent.ledgerRows()) assert.equal(r.tab.due, 0n, `${r.publisher.slug} owes nothing after settlement`);
});

test("the transfer is found on-chain when the gateway reports no transaction hash", { skip }, async () => {
  const { settle } = await mods();
  process.env.SIM_HIDE_TX_HASH = "1";
  try {
    const row = await owe("유클리드 호제법은 왜 빠른가요?");
    const review = await settle.prepareSettlement(row.publisher.sourceId);
    await settle.approveIntent(review.id);
    await settle.submitIntent(review.id);
    const done = await settle.runIntent(review.id, 60_000, 300);
    assert.equal(done.state, "confirmed", done.note);
    assert.match(done.txHash!, /^0x[0-9a-f]{64}$/);
  } finally {
    delete process.env.SIM_HIDE_TX_HASH;
  }
});

test("a payment report that matches no order is rejected, and a decided settlement answers its outcome", { skip }, async () => {
  const { agent, ledger, chain } = await mods();
  const row = await owe("최소공배수는 어떻게 구하나요?");
  const { settlementId } = await ledger.reportPayment(chain.accountFromEnv("PAYER_KEY"), { sourceId: row.publisher.sourceId, amount: row.outstanding, paymentRequestId: "MADE-UP-PAYMENT", settleTx: `0x${"11".repeat(32)}`, settleChainId: 133 });
  const post = () => fetch(`${row.publisher.base}/confirm`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ settlementId }) }).then((r) => r.json()) as Promise<{ outcome: string; reason: string }>;
  const body = await post();
  assert.equal(body.outcome, "rejected");
  assert.match(body.reason, /not one of this publisher's orders/);
  assert.equal((await post()).outcome, "rejected", "asking again returns the recorded outcome instead of an error");
  const tab = await ledger.tabOf(agent.payerAddress(), row.publisher.sourceId);
  assert.equal(tab.reported, 0n);
  assert.equal(tab.due, row.outstanding, "the amount is still owed");
});

test("an unsigned or replayed invoice request is refused", { skip }, async () => {
  const { agent, chain } = await mods();
  const { invoiceRequestMessage } = await import("../src/shared/invoice.ts");
  const row = (await agent.ledgerRows()).find((r) => r.outstanding > 0n)!;
  const payer = agent.payerAddress();
  const post = (body: object) => fetch(`${row.publisher.base}/invoice`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  const issuedAt = Date.now() + 5; // ahead of any request the agent itself has made
  assert.equal((await post({ payer })).status, 400);
  const stranger = chain.accountFromEnv("DEPLOYER_KEY");
  assert.equal((await post({ payer, issuedAt, signature: await stranger.signMessage({ message: invoiceRequestMessage(row.publisher.sourceId, payer, issuedAt, false) }) })).status, 401, "signed by someone else");
  const signature = await chain.accountFromEnv("PAYER_KEY").signMessage({ message: invoiceRequestMessage(row.publisher.sourceId, payer, issuedAt, false) });
  assert.equal((await post({ payer, issuedAt, signature })).status, 200);
  assert.equal((await post({ payer, issuedAt, signature })).status, 409, "the same signed request cannot be used twice");
  assert.equal((await post({ payer, issuedAt: issuedAt - 1_000_000, signature })).status, 401, "stale issuedAt");
});

test("a source registered by a stranger is not discovered, fetched from or paid", { skip }, async () => {
  const { agent, settle, ledger } = await mods();
  const { generatePrivateKey, privateKeyToAccount } = await import("viem/accounts");
  const stranger = privateKeyToAccount(generatePrivateKey());
  await rpc("anvil_setBalance", [stranger.address, "0x56bc75e2d63100000"]);
  const sourceId = `0x${"be".repeat(32)}` as const;
  await ledger.registerSource(stranger, { sourceId, payTo: stranger.address, price: 1_000_000n, root: `0x${"01".repeat(32)}`, count: 1, uri: "http://127.0.0.1:1/evil" });
  assert.ok((await ledger.getSource(sourceId))!.active, "it is on the ledger");
  assert.ok(!(await agent.discoverPublishers(true)).some((p) => p.sourceId === sourceId));
  await assert.rejects(() => settle.prepareSettlement(sourceId), /not trusted/);
});

test("settle routes need the operator token when one is configured", { skip }, async () => {
  const { buildPayerApp } = await import("../src/payer/server.ts");
  const app = buildPayerApp();
  const call = (headers: Record<string, string> = {}) => app.request("/api/settle/approve", { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify({ id: "nope" }) });
  process.env.OPERATOR_TOKEN = "s3cret";
  try {
    assert.equal((await call()).status, 401);
    assert.equal((await call({ "x-operator-token": "wrong!" })).status, 401);
    assert.equal((await call({ "x-operator-token": "s3cret" })).status, 404, "with the token the request reaches the handler");
  } finally {
    process.env.OPERATOR_TOKEN = "";
  }
  assert.equal((await call()).status, 404, "simulator mode without a configured token stays open");
});

test("a quote that runs out before approval expires the intent; the same debt can then be paid once", { skip }, async () => {
  const { settle } = await mods();
  const row = await owe("주기 안의 위치는 어떻게 계산하나요?");
  process.env.SIM_QUOTE_TTL_S = "2";
  let expired;
  try {
    expired = await settle.prepareSettlement(row.publisher.sourceId);
    await assert.rejects(() => settle.approveIntent(expired!.id), /quote ran out/);
  } finally {
    delete process.env.SIM_QUOTE_TTL_S;
  }
  assert.equal(settle.getIntent(expired.id).state, "expired");
  assert.equal(settle.getIntent(expired.id).signature, undefined, "an expired review was never signed");
  const again = await settle.prepareSettlement(row.publisher.sourceId);
  assert.notEqual(again.id, expired.id);
  assert.equal(again.paymentRequestId, expired.paymentRequestId, "the same order is quoted again");
  await settle.approveIntent(again.id);
  await settle.submitIntent(again.id);
  assert.equal((await settle.runIntent(again.id, 60_000, 300)).state, "confirmed");
});

test("signed but never submitted: the intent blocks until the authorization is dead, then a fresh order pays once", { skip }, async () => {
  const { settle } = await mods();
  const row = await owe("int의 최댓값은 얼마인가요?");
  const start = await balanceOf(row.publisher.onChain.payTo);
  process.env.SIM_QUOTE_TTL_S = "31"; // just enough to approve
  process.env.SIM_AUTH_VALIDITY_S = "45";
  let stuck;
  try {
    stuck = await settle.prepareSettlement(row.publisher.sourceId);
    await settle.approveIntent(stuck.id);
    await sleep(17_500); // less than 15 s of quote left now
    await assert.rejects(() => settle.submitIntent(stuck!.id), /quote ran out before submission/);
  } finally {
    delete process.env.SIM_QUOTE_TTL_S;
    delete process.env.SIM_AUTH_VALIDITY_S;
  }
  assert.equal(settle.getIntent(stuck.id).state, "stale");
  await assert.rejects(() => settle.prepareSettlement(row.publisher.sourceId), /still in progress/, "a live signature blocks a second payment");
  assert.equal((await settle.advanceIntent(stuck.id)).state, "stale", "still usable on the chain's clock: keep waiting");

  await rpc("evm_increaseTime", [300]); // move the chain past validBefore
  await rpc("evm_mine");
  const dead = await settle.advanceIntent(stuck.id);
  assert.equal(dead.state, "failed", dead.note);
  assert.equal(await balanceOf(row.publisher.onChain.payTo), start, "nothing was paid");

  const fresh = await settle.prepareSettlement(row.publisher.sourceId);
  assert.notEqual(fresh.paymentRequestId, stuck.paymentRequestId, "after a failure the publisher issues a new order");
  await settle.approveIntent(fresh.id);
  await settle.submitIntent(fresh.id);
  assert.equal((await settle.runIntent(fresh.id, 60_000, 300)).state, "confirmed");
  assert.equal((await balanceOf(row.publisher.onChain.payTo)) - start, row.outstanding, "paid exactly once");
});

test("full text needs a signed receipt; receipts are kept, honoured once, and used by the audit", { skip }, async () => {
  const { agent, chain } = await mods();
  const { signReceipt, newReceiptNonce } = await import("../src/shared/receipt.ts");
  const question = "유클리드 호제법의 반복 횟수는 얼마나 되나요?";
  const a = await agent.ask(question);
  assert.ok(a.access && a.access.length >= 1, "the answer records what it signed for");
  assert.ok(a.charges.some((c) => c.recordTx), "the answer recorded at least one citation");
  const pubs = await agent.discoverPublishers();
  const get = (url: string) => fetch(url).then((r) => r.json()) as Promise<any>;
  for (const entry of a.access!) {
    const p = pubs.find((x) => x.sourceId === entry.sourceId)!;
    const found = await get(`${p.base}/search?q=${encodeURIComponent(a.question)}`);
    assert.ok(found.hits.length > 0);
    assert.ok(found.hits.every((h: any) => !("text" in h) && !("proof" in h) && !("score" in h) && h.preview.length <= 25), "search gives no text, no proofs and no scores");
    const { receipts } = await get(`${p.base}/receipts?payer=${a.payer}`);
    const stored = receipts.find((r: any) => r.digest === entry.digest);
    assert.ok(stored, "the publisher holds this very receipt");
    assert.deepEqual(stored.indexes, entry.indexes);
    assert.equal(stored.nonce, entry.nonce);
    assert.equal(stored.sourceId, entry.sourceId, "a stored receipt names everything that was signed");
    assert.equal(stored.signature, undefined, "a fresh signature is not published, so it cannot be replayed");
    assert.equal(entry.status, "served");
  }
  // every recorded passage is covered by a receipt named in this answer and delivered under it
  for (const c of a.charges.filter((c) => c.recordTx)) {
    const mine = a.access!.filter((e) => e.sourceId === c.sourceId);
    for (const i of c.indexes) assert.ok(mine.some((e) => (e.verified ?? e.indexes).includes(i)), `recorded passage ${i} was signed for`);
  }
  let recordedSeen = 0;
  for (const r of await agent.auditAnswer(a.id)) {
    assert.equal(r.ok, true, `${r.publisher} audit`);
    for (const pz of r.passages ?? []) {
      if (!pz.recorded) continue;
      recordedSeen++;
      assert.notEqual(pz.issuedAt, null, "the publisher holds a receipt for a recorded passage");
      assert.ok(a.access!.some((e) => e.digest === pz.receiptDigest), "and it is one of the receipts this answer names");
    }
  }
  assert.ok(recordedSeen > 0, "the audit saw at least one recorded passage");

  // the same question again: nothing new is signed, the earlier receipts are named
  const again = await agent.ask(question);
  assert.ok(again.access!.length >= 1 && again.access!.every((e) => e.reused === true), "held passages are not signed for twice");
  assert.deepEqual(new Set(again.access!.map((e) => e.digest)), new Set(a.access!.map((e) => e.digest)));

  const p = pubs[0]!;
  const payerKey = chain.accountFromEnv("PAYER_KEY");
  const stranger = chain.accountFromEnv("DEPLOYER_KEY");
  const post = (body: unknown) => fetch(`${p.base}/passages`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  const fields = (indexes: number[], issuedAt = Math.floor(Date.now() / 1000)) => ({ chainId: 133, ledger: process.env.LEDGER_ADDRESS as `0x${string}`, sourceId: p.sourceId, contentRoot: p.onChain.contentRoot, payer: payerKey.address, indexes, issuedAt, nonce: newReceiptNonce() });
  const send = async (f: ReturnType<typeof fields>, signer = payerKey, over: object = {}) => post({ payer: f.payer, indexes: f.indexes, issuedAt: f.issuedAt, nonce: f.nonce, signature: await signReceipt(signer, f), ...over });
  const good = fields([0, 1]);
  const first = await send(good);
  assert.equal(first.status, 200);
  const body = (await first.json()) as { passages: { index: number; text: string; proof: string[] }[] };
  assert.deepEqual(body.passages.map((x) => x.index), [0, 1]);
  assert.ok(body.passages.every((x) => x.text.length > 0 && Array.isArray(x.proof)));
  assert.equal((await send(good)).status, 409, "a receipt is honoured once");
  assert.equal((await send({ ...good, nonce: newReceiptNonce() })).status, 200, "the same passages in the same second under another nonce are a second receipt");
  assert.equal((await send(good, payerKey, { indexes: [0, 1, 2] })).status, 401, "signature does not cover a third passage");
  assert.equal((await send(fields([2]), stranger)).status, 401, "signed by someone else");
  assert.equal((await send(fields([3], Math.floor(Date.now() / 1000) - 1000))).status, 401, "stale");
  assert.equal((await send(fields([3], Math.floor(Date.now() / 1000) + 120))).status, 401, "dated in the future");
  assert.equal((await send(good, payerKey, { indexes: Array.from({ length: 17 }, (_, i) => i % 5) })).status, 400, "too many indexes");
  assert.equal((await send(good, payerKey, { indexes: [99_999] })).status, 400, "out of range");
  assert.equal((await send(good, payerKey, { nonce: "0x12" })).status, 400, "nonce must be 32 bytes");
  assert.equal((await post(null)).status, 400, "a body that is not an object is a bad request, not a crash");
  assert.equal((await fetch(`${p.base}/passages/0`)).status, 404, "the unsigned single-passage read is gone");
  assert.ok((await get(`${p.base}/search?k=abc&q=${encodeURIComponent(question)}`)).hits.length > 0, "a malformed k falls back to the default");
  const audit = (b: unknown) => fetch(`${p.base}/audit`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(b) });
  assert.equal((await audit({ answerText: "x".repeat(30), payer: "not-an-address" })).status, 400, "an invalid payer is refused, not ignored");
  // asked in-process: over HTTP the server drops the connection mid-upload, which would break the next request on that socket
  const { buildPublisherApp } = await import("../src/publisher/server.ts");
  const oversized = await buildPublisherApp().request(`/pub/${p.slug}/audit`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ answerText: "x".repeat(300_000) }) });
  assert.equal(oversized.status, 413, "an oversized body is refused");
  // the audit matches recorded passages by text, not by position
  const passage = [...body.passages].sort((x, y) => y.text.length - x.text.length)[0]!;
  assert.ok(passage.text.length >= 20);
  const { keccak256, stringToBytes } = await import("viem");
  const byText = (await (await audit({ answerText: passage.text, recorded: [{ index: 9_999, textHash: keccak256(stringToBytes(passage.text)) }], payer: payerKey.address })).json()) as any;
  assert.deepEqual(byText.reproduced, [passage.index]);
  assert.equal(byText.ok, true, "recorded under another index but the same text still counts as recorded");
  assert.equal(byText.passages[0].receiptDigest !== null, true);
  const unrecorded = (await (await audit({ answerText: passage.text, recorded: [], payer: payerKey.address })).json()) as any;
  assert.equal(unrecorded.ok, false);
  assert.ok(unrecorded.unrecorded[0].preview.length < passage.text.length, "an unrecorded passage is named with a preview, not its text");
});

test("two prepares at once give one intent; the HTTP list shows no secrets and no order id before the report", { skip }, async () => {
  const { settle } = await mods();
  const { buildPayerApp } = await import("../src/payer/server.ts");
  const row = await owe("신호등 주기는 어떻게 구하나요?");
  const [one, two] = await Promise.all([settle.prepareSettlement(row.publisher.sourceId), settle.prepareSettlement(row.publisher.sourceId)]);
  assert.equal(one.id, two.id, "a double click cannot create two quotes for one debt");
  const listed = (await (await buildPayerApp().request("/api/settle/intents")).json()) as Record<string, unknown>[];
  const mine = listed.find((i) => i.id === one.id)!;
  for (const secret of ["eip712", "handoff", "signature", "paymentMandateJson", "flowId", "authorization", "paymentRequestId"]) assert.equal(mine[secret], undefined, `${secret} is not in the HTTP response`);
  assert.ok(!JSON.stringify(listed).includes(one.paymentRequestId), "the order id of an unreported payment is not published");
  await settle.approveIntent(one.id);
  await settle.submitIntent(one.id);
  const done = await settle.runIntent(one.id, 60_000, 300);
  assert.equal(done.state, "confirmed", done.note);
  assert.equal(settle.publicIntent(done).paymentRequestId, one.paymentRequestId, "shown once reported");
});

test("the publisher rejects only on proof: a mined transaction without the transfer is rejected, an unseen one is pending", { skip }, async () => {
  const { agent, settle, ledger, chain } = await mods();
  const a = await agent.ask("나머지 연산으로 위치를 구할 때 주의할 점은?");
  const charge = a.charges.find((c) => c.recordTx)!;
  const row = (await agent.ledgerRows()).find((r) => r.publisher.sourceId === charge.sourceId)!;
  const payer = chain.accountFromEnv("PAYER_KEY");
  const confirm = (settlementId: number) => fetch(`${row.publisher.base}/confirm`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ settlementId }) });

  // a real order of this publisher, reported with a mined transaction that pays nobody
  const first = await settle.prepareSettlement(row.publisher.sourceId);
  const wrong = await ledger.reportPayment(payer, { sourceId: row.publisher.sourceId, amount: row.outstanding, paymentRequestId: first.paymentRequestId, settleTx: charge.recordTx!, settleChainId: 133 });
  const rejected = await confirm(wrong.settlementId);
  assert.equal(rejected.status, 200);
  assert.match(((await rejected.json()) as { reason: string }).reason, /no transfer from the payer/);
  assert.equal((await ledger.tabOf(payer.address, row.publisher.sourceId)).reported, 0n, "rejection frees the reported amount");

  // the old quote's order id is now used on the ledger, so it is not offered again
  const second = await settle.prepareSettlement(row.publisher.sourceId);
  assert.notEqual(second.id, first.id);
  assert.notEqual(second.paymentRequestId, first.paymentRequestId);
  assert.equal(settle.getIntent(first.id).state, "expired");

  // a report whose transaction the publisher cannot see yet decides nothing
  const unseen = await ledger.reportPayment(payer, { sourceId: row.publisher.sourceId, amount: row.outstanding, paymentRequestId: second.paymentRequestId, settleTx: `0x${"ab".repeat(32)}`, settleChainId: 133 });
  const pending = await confirm(unseen.settlementId);
  assert.equal(pending.status, 202);
  assert.equal(((await pending.json()) as { outcome: string }).outcome, "pending");
  assert.equal((await ledger.getSettlement(unseen.settlementId)).status, 1, "still undecided on the ledger");
});

test("in real mode the settle routes are closed without an operator token", { skip }, async () => {
  const { buildPayerApp } = await import("../src/payer/server.ts");
  const app = buildPayerApp();
  process.env.HSP_MODE = "real";
  try {
    const res = await app.request("/api/settle/prepare", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ sourceId: `0x${"00".repeat(32)}` }) });
    assert.equal(res.status, 503);
  } finally {
    process.env.HSP_MODE = "sim";
  }
});

test("a network fee on top of the debt is shown, bounded, and paid as quoted", { skip }, async () => {
  const { settle } = await mods();
  const row = await oweTo("algo-notes");
  const start = await balanceOf(row.publisher.onChain.payTo);
  try {
    process.env.SIM_FEE_UNITS = "200000"; // more than the allowance for a debt this small
    await assert.rejects(() => settle.prepareSettlement(row.publisher.sourceId), /exceeds what is owed/);
    process.env.SIM_FEE_UNITS = "5000";
    const review = await settle.prepareSettlement(row.publisher.sourceId);
    assert.equal(review.tokenTotalRaw, row.outstanding + 5_000n);
    assert.equal(review.amount, row.outstanding, "the ledger amount stays what is owed");
    assert.match(review.checks.find((c) => /exact amount/.test(c.label))!.detail!, /network fee of 5000 units/);
    await settle.approveIntent(review.id);
    await settle.submitIntent(review.id);
    const done = await settle.runIntent(review.id, 60_000, 300);
    assert.equal(done.state, "confirmed", done.note);
    assert.ok(review.checks.some((c) => c.label === "Quote is for the order the publisher named" && c.ok === true));
    // what the gateway itself says about the payment is kept for the result report
    const followed = await settle.followGateway(review.id);
    assert.match(followed.gateway!.status, /^payment-(included|safe|finalized)$/);
    assert.equal(followed.gateway!.attributionVerified, true, "the gateway attributes the payment to our merchant name");
    assert.equal(followed.gateway!.txHash, done.txHash, "and names the same transaction the chain search found");
    assert.equal(followed.state, "confirmed", "following the gateway does not change the state");
  } finally {
    delete process.env.SIM_FEE_UNITS;
  }
  assert.equal((await balanceOf(row.publisher.onChain.payTo)) - start, row.outstanding + 5_000n);
  assert.equal((await (await mods()).agent.ledgerRows()).find((r) => r.publisher.sourceId === row.publisher.sourceId)!.tab.due, 0n);
});

test("the payment is followed on-chain even when the gateway's status is stuck", { skip }, async () => {
  const row = await oweTo("jeonsubb-blog");
  process.env.SIM_FORCE_STATUS = "payment-timeout";
  try {
    const done = await payOff(row.publisher.sourceId);
    assert.equal(done.state, "confirmed", done.note);
    assert.ok(done.txHash);
  } finally {
    delete process.env.SIM_FORCE_STATUS;
  }
});

test("a submit call that is cut off after the gateway acted ends in one confirmed payment", { skip }, async () => {
  const { settle } = await mods();
  const row = await oweTo("cpp-pitfalls");
  const start = await balanceOf(row.publisher.onChain.payTo);
  const review = await settle.prepareSettlement(row.publisher.sourceId);
  await settle.approveIntent(review.id);
  process.env.SIM_SUBMIT_HTTP_ERROR = "accept";
  let afterSubmit;
  try {
    afterSubmit = await settle.submitIntent(review.id);
  } finally {
    delete process.env.SIM_SUBMIT_HTTP_ERROR;
  }
  assert.equal(afterSubmit.state, "submitted", "an unknown outcome is not a failure");
  assert.match(afterSubmit.note!, /outcome of submit_payment unknown: gateway HTTP 502/);
  const done = await settle.runIntent(review.id, 60_000, 300);
  assert.equal(done.state, "confirmed", done.note);
  assert.equal((await balanceOf(row.publisher.onChain.payTo)) - start, row.outstanding);
});

test("the same transaction cannot be counted for two orders", { skip }, async () => {
  const { settle, ledger, chain } = await mods();
  const first = await payOff((await oweTo("algo-notes")).publisher.sourceId);
  assert.equal(first.state, "confirmed");
  const row = await oweTo("algo-notes"); // the same amount again
  const review = await settle.prepareSettlement(row.publisher.sourceId);
  const report = await ledger.reportPayment(chain.accountFromEnv("PAYER_KEY"), { sourceId: row.publisher.sourceId, amount: row.outstanding, paymentRequestId: review.paymentRequestId, settleTx: first.txHash!, settleChainId: 133 });
  const res = await fetch(`${row.publisher.base}/confirm`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ settlementId: report.settlementId }) });
  const body = (await res.json()) as { outcome: string; reason: string };
  assert.equal(body.outcome, "rejected");
  assert.match(body.reason, /already counted for another order/);
  await assert.rejects(() => settle.approveIntent(review.id), /already reported as paid/, "an order already reported on the ledger is not signed for");
  assert.equal((await payOff(row.publisher.sourceId)).state, "confirmed", "the debt is then paid with a fresh order");
});

test("spending limits stop a payment before anything is quoted or signed", { skip }, async () => {
  const { settle } = await mods();
  const row = await oweTo("jeonsubb-blog");
  try {
    process.env.PAYER_MAX_PER_SETTLEMENT = "1";
    await assert.rejects(() => settle.prepareSettlement(row.publisher.sourceId), /per-settlement limit/);
    delete process.env.PAYER_MAX_PER_SETTLEMENT;
    process.env.PAYER_MAX_PER_DAY = "1";
    await assert.rejects(() => settle.prepareSettlement(row.publisher.sourceId), /24-hour spending limit/);
    delete process.env.PAYER_MAX_PER_DAY;
    // a limit between what is owed and what would be signed: only the check on the quoted token amount can catch it
    process.env.SIM_FEE_UNITS = "5000";
    process.env.PAYER_MAX_PER_SETTLEMENT = String(row.outstanding + 1000n);
    await assert.rejects(() => settle.prepareSettlement(row.publisher.sourceId), /per-settlement limit/);
    assert.equal(settle.listIntents().filter((i) => i.sourceId === row.publisher.sourceId && i.state === "review").length, 0, "no intent is left behind");
  } finally {
    delete process.env.PAYER_MAX_PER_SETTLEMENT;
    delete process.env.PAYER_MAX_PER_DAY;
    delete process.env.SIM_FEE_UNITS;
  }
  assert.equal((await payOff(row.publisher.sourceId)).state, "confirmed");
});

test("against the real gateway neither side acts until the operator has confirmed names and addresses", { skip }, async () => {
  const { agent, settle, ledger, chain } = await mods();
  const { operatorCode } = await import("../src/shared/operator.ts");
  const { invoiceRequestMessage } = await import("../src/shared/invoice.ts");
  const row = await oweTo("jeonsubb-blog");
  const payer = chain.accountFromEnv("PAYER_KEY");
  const invoice = async () => {
    await new Promise((r) => setTimeout(r, 5)); // request times must strictly increase
    const issuedAt = Date.now();
    return fetch(`${row.publisher.base}/invoice`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ payer: payer.address, issuedAt, fresh: false, signature: await payer.signMessage({ message: invoiceRequestMessage(row.publisher.sourceId, payer.address, issuedAt, false) }) }) });
  };
  process.env.HSP_MODE = "real";
  try {
    process.env.HSP_OPERATOR_CONFIRMED = "";
    await assert.rejects(() => settle.prepareSettlement(row.publisher.sourceId), /operator has not confirmed/);
    assert.equal((await invoice()).status, 403, "the publisher creates no order either");
    process.env.HSP_OPERATOR_CONFIRMED = "0123456789ab"; // a code for other values
    await assert.rejects(() => settle.prepareSettlement(row.publisher.sourceId), /operator has not confirmed/);
    process.env.HSP_OPERATOR_CONFIRMED = operatorCode("Footnote", agent.payerAddress(), await ledger.trustedPayees());
    const opened = await invoice();
    assert.equal(opened.status, 503, "with the right code the gate opens; the simulator then has no real-mode token");
    assert.match(((await opened.json()) as { error: string }).error, /lists no usable token/);
    await assert.rejects(() => settle.prepareSettlement(row.publisher.sourceId), /lists no usable token/, "the payer's gate opens too and it gets as far as the publisher");
  } finally {
    process.env.HSP_MODE = "sim";
    delete process.env.HSP_OPERATOR_CONFIRMED;
  }
  await new Promise((r) => setTimeout(r, 5));
  assert.equal((await payOff(row.publisher.sourceId)).state, "confirmed");
});

test("a dispute blocks further payment until the operator dismisses it; then a fresh order is used", { skip }, async () => {
  const { settle } = await mods();
  const row = await oweTo("cpp-pitfalls");
  const again0 = await payOff((await oweTo("algo-notes")).publisher.sourceId); // a confirmed intent, to show it cannot be dismissed
  const review = await settle.prepareSettlement(row.publisher.sourceId);
  await restartWith(review.id, { state: "disputed", disputeKind: "publisher", note: "publisher rejected (test)" });
  await assert.rejects(() => settle.prepareSettlement(row.publisher.sourceId), /still in progress \(disputed\)/);
  await assert.rejects(() => settle.dismissIntent("no-such-id"), /no such payment intent/);
  await assert.rejects(() => settle.dismissIntent(again0.id), /expected disputed/, "only a dispute can be dismissed");
  assert.equal((await settle.dismissIntent(review.id)).state, "dismissed");
  const again = await settle.prepareSettlement(row.publisher.sourceId);
  assert.notEqual(again.paymentRequestId, review.paymentRequestId, "after a dismissed dispute the publisher is asked for a new order");
  await settle.approveIntent(again.id);
  await settle.submitIntent(again.id);
  assert.equal((await settle.runIntent(again.id, 60_000, 300)).state, "confirmed");
});

test("refused, cut off or interrupted after signing: the intent blocks, leaks nothing, and fails only when the authorization is dead", { skip }, async () => {
  const { settle } = await mods();
  // the simulator stamps validBefore from the wall clock; earlier tests moved the chain's clock ahead of it
  const block = (await rpc("eth_getBlockByNumber", ["latest", false])) as { result: { timestamp: string } };
  const ahead = Math.max(0, Number(BigInt(block.result.timestamp)) - Math.floor(Date.now() / 1000));
  process.env.SIM_AUTH_VALIDITY_S = String(ahead + 90);
  const rows = { refusedAtSubmit: await oweTo("jeonsubb-blog"), cutOff: await oweTo("algo-notes"), refusedAtFinalize: await oweTo("cpp-pitfalls") };
  const starts = new Map(await Promise.all(Object.values(rows).map(async (r) => [r.publisher.sourceId, await balanceOf(r.publisher.onChain.payTo)] as const)));
  const ids: string[] = [];
  try {
    // 1. the gateway refuses the mandate with an error code
    const a = await settle.prepareSettlement(rows.refusedAtSubmit.publisher.sourceId);
    await settle.approveIntent(a.id);
    process.env.SIM_ECHO_ARGS = "1"; // the gateway's error text repeats the mandate, signature included
    process.env.SIM_SUBMIT_CODE = "30043";
    const signedA = settle.getIntent(a.id).signature!;
    assert.match(signedA, /^0x[0-9a-f]{130}$/i);
    const logged: string[] = [];
    const realError = console.error;
    console.error = (...args: unknown[]) => void logged.push(args.map(String).join(" "));
    try {
      await assert.rejects(() => settle.submitIntent(a.id), (e: Error) => /refused the payment \(code 30043\)/.test(e.message) && !e.message.includes(signedA.slice(2, 40)));
    } finally {
      console.error = realError;
    }
    assert.ok(logged.length > 0 && logged.every((l) => !l.includes(signedA.slice(2, 40))), "the server log does not contain the signature either");
    delete process.env.SIM_SUBMIT_CODE;
    assert.equal(settle.getIntent(a.id).state, "stale");
    assert.equal(settle.getIntent(a.id).note, "the gateway refused the mandate: gateway code 30043");
    ids.push(a.id);

    // 2. the submit call is cut off before the gateway acted: outcome unknown, so not failed
    const b = await settle.prepareSettlement(rows.cutOff.publisher.sourceId);
    await settle.approveIntent(b.id);
    process.env.SIM_SUBMIT_HTTP_ERROR = "drop";
    assert.equal((await settle.submitIntent(b.id)).state, "submitted");
    delete process.env.SIM_SUBMIT_HTTP_ERROR;
    assert.equal((await settle.advanceIntent(b.id)).state, "submitted", "still usable: keep blocking");
    ids.push(b.id);

    // 3. the gateway refuses the signature at finalize; then the process "restarts" mid-signing on another intent state
    const c = await settle.prepareSettlement(rows.refusedAtFinalize.publisher.sourceId);
    process.env.SIM_FINALIZE_CODE = "10005";
    await assert.rejects(() => settle.approveIntent(c.id), /did not accept the signature/);
    delete process.env.SIM_FINALIZE_CODE;
    assert.equal(settle.getIntent(c.id).state, "stale");
    assert.equal(settle.getIntent(c.id).note, "finalize_payment failed after signing: gateway code 10005");
    await restartWith(c.id, { state: "signing" }); // as if the process had died between signing and the gateway's reply
    assert.equal((await settle.advanceIntent(c.id)).state, "stale", "an interrupted signing is treated as a live signature");
    await restartWith(b.id, { state: "submitting" }); // as if it had died during submit_payment
    assert.equal((await settle.advanceIntent(b.id)).state, "submitted");
    ids.push(c.id);

    for (const id of ids) {
      const pub = settle.publicIntent(settle.getIntent(id)) as Record<string, unknown>;
      assert.equal(pub.blocking, true);
      for (const secret of ["signature", "paymentMandateJson", "eip712", "handoff"]) assert.equal(pub[secret], undefined);
    }
    for (const r of Object.values(rows)) await assert.rejects(() => settle.prepareSettlement(r.publisher.sourceId), /still in progress/);
    // intents hold signatures: the file is readable by its owner only
    const { statSync } = await import("node:fs");
    assert.equal(statSync(join(varDir, "intents.json")).mode & 0o777, 0o600);
  } finally {
    for (const k of ["SIM_SUBMIT_CODE", "SIM_SUBMIT_HTTP_ERROR", "SIM_FINALIZE_CODE", "SIM_ECHO_ARGS"]) delete process.env[k];
    process.env.SIM_AUTH_VALIDITY_S = "3000";
  }
  await rpc("evm_increaseTime", [200]); // past validBefore on the chain's clock
  await rpc("evm_mine");
  for (const id of ids) {
    const dead = await settle.advanceIntent(id);
    assert.equal(dead.state, "failed", `${id}: ${dead.note}`);
    assert.equal(dead.signature, undefined, "signed material is wiped");
  }
  for (const r of Object.values(rows)) {
    assert.equal(await balanceOf(r.publisher.onChain.payTo), starts.get(r.publisher.sourceId), "nothing was paid");
    assert.equal((await payOff(r.publisher.sourceId)).state, "confirmed", "the debt is then paid once with a fresh order");
    assert.equal((await balanceOf(r.publisher.onChain.payTo)) - starts.get(r.publisher.sourceId)!, r.outstanding);
  }
});

test("a refused quote reaches the browser as a code, not as the gateway's text", { skip }, async () => {
  const { settle } = await mods();
  const { buildPayerApp } = await import("../src/payer/server.ts");
  const row = await oweTo("jeonsubb-blog");
  process.env.SIM_ECHO_ARGS = "1";
  process.env.SIM_PREPARE_CODE = "30001";
  try {
    await assert.rejects(() => settle.prepareSettlement(row.publisher.sourceId), (e: Error) => e.message === "prepare_payment failed: gateway code 30001");
    const res = await buildPayerApp().request("/api/settle/prepare", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ sourceId: row.publisher.sourceId }) });
    assert.equal(res.status, 502);
    const text = await res.text();
    assert.match(text, /prepare_payment failed: gateway code 30001/);
    assert.ok(!text.includes("flow_id") && !text.includes("simulated"), "nothing of the gateway's own text is passed on");
  } finally {
    delete process.env.SIM_ECHO_ARGS;
    delete process.env.SIM_PREPARE_CODE;
  }
  assert.equal((await payOff(row.publisher.sourceId)).state, "confirmed");
});

test("a dispute about a transfer that is on-chain after all cannot be dismissed; the payment is reported instead", { skip }, async () => {
  const { settle } = await mods();
  const row = await oweTo("algo-notes");
  const start = await balanceOf(row.publisher.onChain.payTo);
  const review = await settle.prepareSettlement(row.publisher.sourceId);
  await settle.approveIntent(review.id);
  await settle.submitIntent(review.id);
  for (let k = 0; k < 40 && (await balanceOf(row.publisher.onChain.payTo)) === start; k++) await sleep(250);
  assert.equal((await balanceOf(row.publisher.onChain.payTo)) - start, row.outstanding, "the transfer is mined");
  // as if the chain had been unreadable for long enough that a person was asked to look
  await restartWith(review.id, { state: "disputed", disputeKind: "chain", note: "the authorization is marked used on-chain but no transfer to the recipient was found" });
  await assert.rejects(() => settle.dismissIntent(review.id), /on-chain after all/);
  assert.equal(settle.getIntent(review.id).state, "included", "dismissing would have freed the debt to be paid a second time");
  await assert.rejects(() => settle.prepareSettlement(row.publisher.sourceId), /still in progress/);
  // the same recovery happens without anyone pressing a button
  await restartWith(review.id, { state: "disputed", disputeKind: "chain", txHash: undefined });
  assert.equal((await settle.advanceIntent(review.id)).state, "included");
  assert.equal((await settle.runIntent(review.id, 60_000, 300)).state, "confirmed");
  assert.equal((await balanceOf(row.publisher.onChain.payTo)) - start, row.outstanding, "paid exactly once");
});

test("approval re-checks the ledger: a changed amount or a changed recipient is not signed for", { skip }, async () => {
  const { settle, ledger, chain, agent } = await mods();
  const { PUBLISHERS } = await import("../src/shared/config.ts");
  // more is owed by the time of approval
  const row = await oweTo("cpp-pitfalls");
  const first = await settle.prepareSettlement(row.publisher.sourceId);
  await oweTo("cpp-pitfalls");
  await assert.rejects(() => settle.approveIntent(first.id), /amount owed changed/);
  assert.equal(settle.getIntent(first.id).state, "expired");
  assert.equal(settle.getIntent(first.id).signature, undefined);

  // the publisher's payTo on the ledger changes between the quote and the approval
  const second = await settle.prepareSettlement(row.publisher.sourceId);
  const src = (await ledger.getSource(row.publisher.sourceId))!;
  const publisherKey = chain.accountFromEnv(PUBLISHERS.find((p) => p.slug === "cpp-pitfalls")!.keyEnv);
  const elsewhere = chain.accountFromEnv("DEPLOYER_KEY").address;
  const same = { sourceId: row.publisher.sourceId, price: src.pricePerCitation, root: src.contentRoot, count: src.passageCount, active: true, uri: src.uri };
  await ledger.updateSource(publisherKey, { ...same, payTo: elsewhere });
  try {
    await assert.rejects(() => settle.approveIntent(second.id), /recipient on the ledger changed/);
    assert.equal(settle.getIntent(second.id).state, "expired");
    assert.equal(settle.getIntent(second.id).signature, undefined, "nothing was signed");
  } finally {
    await ledger.updateSource(publisherKey, { ...same, payTo: src.payTo });
    await agent.discoverPublishers(true);
  }
  assert.equal((await payOff(row.publisher.sourceId)).state, "confirmed");
});
