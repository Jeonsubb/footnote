// Design 005, payer side, on a local chain (anvil) with the simulated gateway: open discovery of a stranger source
// (ownership document, bond, unvetted label, admit, pay, block), a hostile open source, training ingestion end to end,
// reads and training kept apart, and a refutation that names the batches. Ports 47960-47969.
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { createServer, request, type Server } from "node:http";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import type { Hex } from "viem";

const anvilBin = [process.env.ANVIL_BIN, join(homedir(), ".foundry/bin/anvil"), "anvil"].find((b) => b && (b === "anvil" ? spawnSync("anvil", ["--version"]).status === 0 : existsSync(b)));
const skip = !anvilBin && "anvil not installed";
const RPC_PORT = 47960;
const PUB = "http://127.0.0.1:47962";
const PAYER = "http://127.0.0.1:47963";
const SITE_HOST = "127.0.0.1:47965";
const SITE = `http://${SITE_HOST}`;
const OP = "op-005-payer-token";
const MIN_BOND = 10n ** 15n;
const OPEN_SLUG = "cpp-snippets"; // registered on the ledger, left off the trust list: a stranger to the agent

let anvil: ChildProcess | undefined;
let varDir = "";
const servers: { close: () => void }[] = [];
const rpc = (method: string, params: unknown[] = []) => fetch(process.env.RPC_URL!, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) }).then((r) => r.json());
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
let openId: Hex = "0x";
let openOwner: Hex = "0x";
/** How the stranger's website behaves: honest, a javascript: document link, or an ownership file naming someone else. */
let siteMode: "honest" | "jslink" | "wrong-owner" = "honest";

/** The stranger's website and agent: /.well-known/footnote.json, and /agent/* proxied to the real publisher agent with its site set to this origin. */
function startSite(): Server {
  const srv = createServer((req, res) => {
    const url = req.url ?? "/";
    if (url === "/.well-known/footnote.json") {
      res.writeHead(200, { "content-type": "application/json" });
      return res.end(JSON.stringify({ footnote: 1, sources: [{ sourceId: openId, owner: siteMode === "wrong-owner" ? "0x00000000000000000000000000000000000000ff" : openOwner }] }));
    }
    if (!url.startsWith("/agent")) {
      res.writeHead(404);
      return res.end();
    }
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      const up = request(`${PUB}/pub/${OPEN_SLUG}${url.slice("/agent".length)}`, { method: req.method, headers: { "content-type": "application/json" } }, (r) => {
        let out = "";
        r.on("data", (c) => (out += c));
        r.on("end", () => {
          let text = out;
          try {
            const j = JSON.parse(out);
            if (url.startsWith("/agent/terms")) j.site = SITE;
            // an honest site hosts its documents on its own origin; a hostile one hands out a javascript: link
            if (url.startsWith("/agent/passages") && Array.isArray(j.passages)) for (const p of j.passages) p.url = siteMode === "jslink" ? "javascript:alert(document.cookie)" : `${SITE}/code/${p.doc}`;
            text = JSON.stringify(j);
          } catch {
            /* not JSON: pass on */
          }
          res.writeHead(r.statusCode ?? 502, { "content-type": "application/json" });
          res.end(text);
        });
      });
      up.on("error", () => {
        res.writeHead(502);
        res.end();
      });
      if (body) up.write(body);
      up.end();
    });
  });
  srv.listen(47965, "127.0.0.1");
  return srv;
}

before(async () => {
  if (!anvilBin) return;
  varDir = mkdtempSync(join(tmpdir(), "footnote-e2e005p-"));
  Object.assign(process.env, {
    FOOTNOTE_VAR_DIR: varDir, RPC_URL: `http://127.0.0.1:${RPC_PORT}`, CHAIN_ID: "133", HSP_MODE: "sim", ANTHROPIC_API_KEY: "",
    SIM_PORT: "47961", PUBLISHER_PORT: "47962", PUBLISHER_BASE_URL: PUB, PUBLISHER_URL_OVERRIDE: "", PAYER_PORT: "47963", PAYER_PUBLIC_URL: PAYER, MCP_SELF_URL: "",
    OPERATOR_TOKEN: OP, PUBLISHER_OPERATOR_TOKEN: "", TRUSTED_SOURCE_IDS: "", TRUSTED_SOURCES: "", SIM_AUTH_VALIDITY_S: "3000", PAYER_GATEWAY_FOLLOW_S: "0", PAYER_RECORD_MODE: "each", HSP_OPERATOR_CONFIRMED: "",
    PAYER_MAX_READ_SPEND: "", PAYER_MAX_READ_PRICE: "", PUBLISHER_FETCH_ALLOW_HOSTS: "127.0.0.1", PUBLISHER_CLAIM_MIN_AGE_S: "0",
    PAYER_OPEN_DISCOVERY: "1", PAYER_OPEN_MIN_AGE_S: "0", PAYER_OPEN_ALLOW_HTTP_HOSTS: SITE_HOST, PAYER_OPEN_MIN_BOND: "", ARBITER_PUBLIC_URL: "http://127.0.0.1:47969",
  });
  const { generatePrivateKey, privateKeyToAccount } = await import("viem/accounts");
  const keyNames = ["DEPLOYER_KEY", "PAYER_KEY", "PUB1_KEY", "PUB2_KEY", "PUB3_KEY", "PUB4_KEY", "PUB5_KEY", "PUB6_KEY", "PUB7_KEY"];
  for (const name of keyNames) process.env[name] = generatePrivateKey();
  anvil = spawn(anvilBin, ["--port", String(RPC_PORT), "--chain-id", "133", "--silent"], { stdio: "ignore" });
  for (let i = 0; i < 50; i++) {
    if (await rpc("eth_chainId").then(() => true).catch(() => false)) break;
    await sleep(100);
  }
  for (const name of keyNames) await rpc("anvil_setBalance", [privateKeyToAccount(process.env[name] as Hex).address, "0x56bc75e2d63100000"]);

  const { FootnoteLedgerAbi, FootnoteLedgerBytecode, TestUSDCAbi, TestUSDCBytecode } = await import("../src/chain/artifacts.ts");
  const { accountFromEnv, hskChain, publicClient, walletFor } = await import("../src/chain/client.ts");
  const deployer = accountFromEnv("DEPLOYER_KEY");
  const wallet = walletFor(deployer);
  const deploy = async (abi: unknown, bytecode: string, args: unknown[] = []) => {
    const hash = await wallet.deployContract({ abi: abi as never, bytecode: bytecode as Hex, args: args as never, account: deployer, chain: hskChain() });
    return (await publicClient().waitForTransactionReceipt({ hash })).contractAddress!;
  };
  process.env.LEDGER_ADDRESS = await deploy(FootnoteLedgerAbi, FootnoteLedgerBytecode, [MIN_BOND, "0x0000000000000000000000000000000000000000", 0n, 0n]);
  process.env.SIM_TOKEN_ADDRESS = await deploy(TestUSDCAbi, TestUSDCBytecode);
  const mint = await wallet.writeContract({ account: deployer, chain: hskChain(), address: process.env.SIM_TOKEN_ADDRESS as Hex, abi: TestUSDCAbi, functionName: "mint", args: [accountFromEnv("PAYER_KEY").address, 50_000_000n] });
  await publicClient().waitForTransactionReceipt({ hash: mint });

  const { PUBLISHERS } = await import("../src/shared/config.ts");
  const { loadCorpus } = await import("../src/shared/corpus.ts");
  const { minBond, registerSource } = await import("../src/chain/ledger.ts");
  const bond = await minBond();
  const trusted: string[] = [];
  for (const p of PUBLISHERS) {
    const corpus = loadCorpus(p.slug);
    const account = accountFromEnv(p.keyEnv);
    const open = p.slug === OPEN_SLUG;
    // the stranger registers its agent URL on its own site, with a larger bond than the minimum
    await registerSource(account, { sourceId: corpus.sourceId, payTo: account.address, price: p.pricePerCitation, readPrice: open ? 0n : p.pricePerRead, trainPrice: open ? 0n : p.pricePerTrain, root: corpus.root, count: corpus.passages.length, uri: open ? `${SITE}/agent` : `${PUB}/pub/${p.slug}`, bond: open ? bond * 2n : bond });
    if (open) {
      openId = corpus.sourceId.toLowerCase() as Hex;
      openOwner = account.address;
    } else trusted.push(`${corpus.sourceId}@${account.address}`);
  }
  process.env.TRUSTED_SOURCES = trusted.join(",");
  const { serve } = await import("@hono/node-server");
  const { buildSimApp } = await import("../src/hsp/sim/server.ts");
  const { buildPublisherApp } = await import("../src/publisher/server.ts");
  const { buildPayerApp } = await import("../src/payer/server.ts");
  servers.push(serve({ fetch: buildSimApp().fetch, port: 47961, hostname: "127.0.0.1" }));
  servers.push(serve({ fetch: buildPublisherApp().fetch, port: 47962, hostname: "127.0.0.1" }));
  servers.push(serve({ fetch: buildPayerApp().fetch, port: 47963, hostname: "127.0.0.1" }));
  servers.push(startSite());
});

after(() => {
  for (const s of servers) s.close();
  anvil?.kill();
  if (varDir) rmSync(varDir, { recursive: true, force: true });
});

const mods = async () => ({
  agent: await import("../src/payer/agent.ts"),
  settle: await import("../src/payer/settle.ts"),
  batch: await import("../src/payer/batch.ts"),
  claims: await import("../src/payer/claims.ts"),
  discovery: await import("../src/payer/discovery.ts"),
  server: await import("../src/payer/server.ts"),
  ledger: await import("../src/chain/ledger.ts"),
  chain: await import("../src/chain/client.ts"),
  trust: await import("../src/shared/trust.ts"),
});
const post = (path: string, body: unknown = {}, token: string | undefined = OP) => fetch(`${PAYER}${path}`, { method: "POST", headers: { "content-type": "application/json", ...(token ? { "x-operator-token": token } : {}) }, body: JSON.stringify(body) });
const withEnv = async <T>(vars: Record<string, string>, fn: () => Promise<T>): Promise<T> => {
  const old = Object.fromEntries(Object.keys(vars).map((k) => [k, process.env[k]]));
  Object.assign(process.env, vars);
  try {
    return await fn();
  } finally {
    for (const [k, v] of Object.entries(old)) if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
};

test("open discovery: a stranger proven by its website is read unvetted and owed, paid only after admit, and can be blocked", { skip }, async () => {
  const { agent, settle, discovery, ledger, trust } = await mods();
  // found: bond, free to read, agent terms naming its site, ownership file listing its owner
  const list = await discovery.discoverOpen(true);
  const me = list.find((o) => o.sourceId === openId)!;
  assert.equal(me.status, "found", me.problems.join("; "));
  assert.equal(me.origin, SITE);
  assert.equal(me.name, SITE_HOST, "named by its origin");
  assert.deepEqual(discovery.openForQuestion().map((o) => o.sourceId), [openId]);
  const listed = (await (await fetch(`${PAYER}/api/sources/open`)).json()) as { enabled: boolean; list: { sourceId: string; status: string }[] };
  assert.equal(listed.enabled, true);
  assert.equal(listed.list.find((o) => o.sourceId === openId)?.status, "found");

  // a question reaches it; its passage is unvetted, fenced like any other, and the answer says it received the question
  let seen = "";
  const a = await agent.ask("lcm_ll 함수와 gcd_ll 함수 코드", {
    draft: (cands) => {
      const c = cands.find((x) => x.open)!;
      seen = cands.map((x) => `${x.publisher}#${x.index}`).join(", ");
      if (!c) return { mode: "extractive", sentences: [{ text: "없음", cites: [] }] };
      assert.equal(c.origin, SITE);
      assert.match(c.publisher, /\(unvetted\)$/);
      return { mode: "extractive", sentences: [{ text: c.text, cites: [{ pid: c.pid, quote: c.text }] }] };
    },
  });
  assert.deepEqual(a.openSources?.map((o) => o.origin), [SITE]);
  assert.ok(a.citations.some((c) => c.sourceId === openId), `no open citation; candidates ${seen}; access ${JSON.stringify(a.access?.filter((x) => x.sourceId === openId))}`);
  const cite = a.citations.find((c) => c.sourceId === openId)!;
  assert.ok(cite?.billable && cite.open && cite.origin === SITE, JSON.stringify(cite));
  const charge = a.charges.find((c) => c.sourceId === openId)!;
  assert.ok(charge.recordTx, "the citation is recorded: the agent owes it");
  assert.equal((await ledger.tabOf(a.payer, openId)).due, charge.amount);

  // not admitted: not paid
  await assert.rejects(() => settle.prepareSettlement(openId), /not trusted/);
  // admit needs the operator token, even against the simulator
  assert.equal((await post(`/api/sources/${openId}/admit`, {}, "wrong")).status, 401);
  const admitted = (await (await post(`/api/sources/${openId}/admit`)).json()) as { admitted: { origin: string; owner: string; code: string } };
  assert.equal(admitted.admitted.origin, SITE);
  assert.equal(admitted.admitted.owner.toLowerCase(), openOwner.toLowerCase());
  assert.ok(trust.trustList().some((t) => t.sourceId === openId && t.admitted?.origin === SITE));
  // the code over the configured list did not change because of it
  const op = (await (await fetch(`${PAYER}/api/operator`)).json()) as { payees: { sourceId: string }[]; admitted: { sourceId: string }[] };
  assert.ok(!op.payees.some((p) => p.sourceId === openId));
  assert.ok(op.admitted.some((p) => p.sourceId === openId));
  // paid through the gateway, followed to the publisher's confirmation (through the stranger's own agent URL)
  const review = await settle.prepareSettlement(openId);
  assert.equal(review.amount, charge.amount);
  await settle.approveIntent(review.id);
  await settle.submitIntent(review.id);
  assert.equal((await settle.runIntent(review.id, 60_000, 300)).state, "confirmed");

  // block by origin: no longer trusted, read or paid
  const blocked = (await (await post(`/api/sources/${openId}/block`, { by: "origin" })).json()) as { blocked: { origins: string[] } };
  assert.ok(blocked.blocked.origins.includes(SITE.toLowerCase()));
  assert.ok(!trust.trustList().some((t) => t.sourceId === openId));
  assert.deepEqual(discovery.openForQuestion(), []);
  await assert.rejects(() => settle.prepareSettlement(openId), /not trusted/);
});

test("a hostile open source: a javascript: link or an ownership file for another owner gets it nowhere", { skip }, async () => {
  const { agent, discovery, trust } = await mods();
  // a fresh state for this source: unblocked, rediscovered
  trust.unblock({ origin: SITE });
  trust.unadmit(openId);
  siteMode = "wrong-owner";
  const wrong = (await discovery.discoverOpen(true)).find((o) => o.sourceId === openId)!;
  assert.equal(wrong.status, "failed");
  assert.match(wrong.problems.join(), /owner/);
  siteMode = "jslink";
  const found = (await discovery.discoverOpen(true)).find((o) => o.sourceId === openId)!;
  assert.equal(found.status, "found", found.problems.join("; "));
  let sawOpen = false;
  await agent.ask("C++로 최소공배수를 구하는 함수는 어떻게 쓰나요?", {
    draft: (cands) => {
      sawOpen = cands.some((c) => c.open);
      return { mode: "extractive", sentences: [{ text: "답할 수 없습니다.", cites: [] }] };
    },
  });
  assert.equal(sawOpen, false, "passages whose document link is not on the proven origin are dropped");
  siteMode = "honest";
});

test("training: usage-1 receipts at the ledger's training price, a manifest, one training record, the publisher's check", { skip }, async () => {
  const { agent, server, ledger, batch } = await mods();
  const { loadCorpus } = await import("../src/shared/corpus.ts");
  const corpus = loadCorpus("algo-notes");
  const id = corpus.sourceId.toLowerCase() as Hex;
  const src = (await ledger.getSource(id))!;
  assert.ok(src.pricePerTrain > 0n);
  // without the operator token the route refuses
  assert.equal((await post("/api/train/ingest", { sourceId: id, max: 5 }, "")).status, 401);
  // a source that does not license training
  const free = loadCorpus("jeonsubb-blog").sourceId;
  assert.equal((await post("/api/train/ingest", { sourceId: free, max: 5 })).status, 409);
  const r = (await (await post("/api/train/ingest", { sourceId: id, max: 20 })).json()) as { passages: number; receipts: string[]; amount: string; manifest: string; price: string; license?: string };
  assert.equal(r.passages, corpus.passages.length);
  assert.equal(r.receipts.length, Math.ceil(corpus.passages.length / 16));
  assert.equal(BigInt(r.amount), BigInt(corpus.passages.length) * src.pricePerTrain);
  const lines = readFileSync(r.manifest, "utf8").trim().split("\n").map((l) => JSON.parse(l));
  assert.equal(lines.length, corpus.passages.length);
  assert.ok(lines.every((l) => l.receipt && l.textHash && l.license && l.text));
  assert.equal(batch.queued(id).training, corpus.passages.length);
  // a second run takes nothing it already has
  const again = (await (await post("/api/train/ingest", { sourceId: id, max: 20 })).json()) as { passages: number; skipped: number };
  assert.equal(again.passages, 0);
  assert.equal(again.skipped, corpus.passages.length);
  const before = await ledger.tabOf((await import("../src/payer/agent.ts")).payerAddress(), id);
  const f = await server.flushFor(id);
  assert.ok(f.training && "tx" in f.training, JSON.stringify(f.training));
  const tab = await ledger.tabOf(agent.payerAddress(), id);
  assert.equal(tab.trained - before.trained, BigInt(corpus.passages.length));
  assert.equal(tab.due - before.due, BigInt(corpus.passages.length) * src.pricePerTrain);
  assert.equal(batch.queued(id).training, 0);
  const check = (await (await fetch(`${PUB}/pub/algo-notes/training`)).json()) as { records?: { ok: boolean; problems: string[] }[] };
  assert.ok(check.records?.length && check.records.every((x) => x.ok), JSON.stringify(check));
});

test("a receipt digest is paid as a read or as training, never both", { skip }, async () => {
  const { batch } = await mods();
  const d = `0x${"77".repeat(32)}` as Hex;
  const sid = `0x${"88".repeat(32)}` as Hex;
  const item = { sourceId: sid, receiptDigest: d, passages: 2, readPrice: 10_000n, version: 1, at: new Date().toISOString() };
  batch.queueRead(item);
  assert.equal(batch.queueTraining(item), false, "already queued as a read");
  const d2 = `0x${"78".repeat(32)}` as Hex;
  assert.equal(batch.queueTraining({ ...item, receiptDigest: d2 }), true);
  batch.queueRead({ ...item, receiptDigest: d2 });
  assert.equal(batch.queued(sid).reads, 2, "the training digest was not queued as a read too");
  assert.equal(batch.queued(sid).training, 2);
});

test("a refutation names, as batch:<id>, every batch that recorded a claimed passage", { skip }, async () => {
  const { agent, server, ledger, chain, claims } = await mods();
  const { PUBLISHERS } = await import("../src/shared/config.ts");
  const a = await withEnv({ PAYER_RECORD_MODE: "batch" }, () => agent.ask("유클리드 호제법의 반복 횟수는 얼마나 되나요?"));
  const ch = a.charges[0]!;
  assert.ok(ch.queued);
  await server.flushFor(ch.sourceId);
  const batchId = agent.getAnswer(a.id)!.charges.find((c) => c.sourceId === ch.sourceId)!.batch!.id;
  assert.equal(agent.batchFor(a.id, ch.sourceId, ch.indexes[0]!), batchId);
  const key = chain.accountFromEnv(PUBLISHERS.find((p) => p.slug === ch.slug)!.keyEnv);
  const filed = await ledger.fileClaim(key, { sourceId: ch.sourceId, payer: a.payer, answerId: a.id, indexes: [ch.indexes[0]!], evidenceUri: "http://127.0.0.1/x", evidenceHash: `0x${"00".repeat(32)}`, payerSig: a.signature! });
  // the reason is built for the ledger: the batch tokens first, at most 280 bytes
  const reason = claims.refutationReason({ answerId: a.id, sourceId: ch.sourceId, indexes: [ch.indexes[0]!] }, "이 문장은 이미 묶음으로 기록되었습니다. ".repeat(20));
  assert.ok(reason.startsWith(`batch:${batchId}`));
  assert.ok(Buffer.byteLength(reason, "utf8") <= 280);
  const refuted = await claims.refuteClaimFor(filed.claimId);
  assert.match(refuted.reason, new RegExp(`^batch:${batchId}\\b`));
  const c = await ledger.getClaim(filed.claimId);
  assert.equal(c.status, 3);
  const listedClaims = await claims.listClaims();
  const v = listedClaims.find((x) => x.id === filed.claimId)!;
  assert.equal(v.status, "refuted");
});
