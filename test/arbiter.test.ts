// The arbiter's rule (design 005, review decisions 1-3, 6), without a chain: evidence shape and hashing, and the
// judgement per claimed passage from the evidence and the ledger facts.
// The last test runs the whole claim flow on a local chain (anvil, ports 47950-47952): a receipt-backed claim filed
// by the publisher, refuted, escalated, and ruled by the arbiter agent (upheld), and a claim with forged evidence
// (dismissed). Skipped when anvil is not installed.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import type { Hex } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";

// before any project module is loaded: state directory, chain and the e2e's settings
const anvilBin = [process.env.ANVIL_BIN, join(homedir(), ".foundry/bin/anvil"), "anvil"].find((b) => b && (b === "anvil" ? spawnSync("anvil", ["--version"]).status === 0 : existsSync(b)));
const RPC_PORT = 47950;
const PUB = "http://127.0.0.1:47951";
const varDir = mkdtempSync(join(tmpdir(), "footnote-arbiter-"));
Object.assign(process.env, {
  FOOTNOTE_VAR_DIR: varDir, RPC_URL: `http://127.0.0.1:${RPC_PORT}`, CHAIN_ID: "133", HSP_MODE: "sim", ANTHROPIC_API_KEY: "", PUBLISHER_PORT: "47951", PUBLISHER_BASE_URL: PUB, PUBLISHER_PUBLIC_URL: PUB,
  PUBLISHER_FETCH_ALLOW_HOSTS: "127.0.0.1", ARBITER_FETCH_ALLOW_HOSTS: "127.0.0.1", PUBLISHER_CLAIM_MIN_AGE_S: "0", OPERATOR_TOKEN: "op-token", PUBLISHER_OPERATOR_TOKEN: "", ARBITER_OPERATOR_TOKEN: "", ARBITER_AUTO: "", ARBITER_CODE_REF: "test", LEDGER_DEPLOY_BLOCK: "0",
  TRUSTED_SOURCES: "", TRUSTED_SOURCE_IDS: "",
});
process.env.LEDGER_ADDRESS ??= "0x59f36287ae760946a787c6a5d3c2d1e270ee58ba";
let anvil: ChildProcess | undefined;
const closers: (() => void)[] = [];
after(() => {
  for (const c of closers) c();
  anvil?.kill();
  rmSync(varDir, { recursive: true, force: true });
});

const { answerIdOf, signAnswerId } = await import("../src/shared/answer-id.ts");
const { passageHash } = await import("../src/shared/content.ts");
const { buildTree, leafOf, proofFor, sourceIdOf } = await import("../src/shared/merkle.ts");
const { receiptDigest, signReceipt } = await import("../src/shared/receipt.ts");
const ev = await import("../src/arbiter/evidence.ts");

const CHAIN = 133;
const LEDGER = "0x59f36287ae760946a787c6a5d3c2d1e270ee58ba" as Hex;
const sourceId = sourceIdOf("arbiter-test");
const texts = [
  "최소공배수를 a * b / gcd(a, b)로 쓰면 곱셈이 먼저 계산되어 결과가 범위 안에 있어도 중간값이 넘칠 수 있다.",
  "나눗셈을 먼저 해서 a / gcd(a, b) * b로 쓰면 중간값이 최종 결과보다 커지지 않는다.",
  "int의 최댓값은 2,147,483,647이라서 주기 몇 개만 누적해도 넘칠 수 있다.",
];
const hashes = texts.map((t) => passageHash("text", t));
const tree = buildTree(hashes.map((h, i) => leafOf(sourceId, i, h)));
const payer = privateKeyToAccount(generatePrivateKey());
const stranger = privateKeyToAccount(generatePrivateKey());
const createdAt = "2026-12-05T01:00:00.000Z";
const t0 = Math.floor(Date.parse(createdAt) / 1000);

async function makeEvidence(o: { sentences?: { text: string; cites: { pid: string; quote: string }[] }[]; receiptAt?: number; signer?: typeof payer; receiptIndexes?: number[]; usage?: 0 | 1 } = {}) {
  const sentences = o.sentences ?? [
    { text: "최소공배수를 a * b / gcd(a, b)로 쓰면 곱셈이 먼저 계산되어 결과가 범위 안에 있어도 중간값이 넘칠 수 있습니다.", cites: [] },
    { text: "그래서 누적 변수는 long long으로 둡니다.", cites: [{ pid: "P2", quote: "long long으로" }] },
  ];
  const where = { chainId: CHAIN, ledger: LEDGER };
  const answerId = answerIdOf("최소공배수 오버플로?", sentences, createdAt, payer.address, where);
  const signature = await signAnswerId(payer, answerId);
  const fields = { chainId: CHAIN, ledger: LEDGER, sourceId, contentRoot: tree.root, payer: payer.address, indexes: o.receiptIndexes ?? [0, 1], issuedAt: o.receiptAt ?? t0 - 5, nonce: `0x${"ab".repeat(32)}` as Hex, usage: (o.usage ?? 0) as 0, price: 0n };
  const rsig = await signReceipt(o.signer ?? payer, fields);
  const evidence = build();
  function build() {
    return {
      kind: ev.EVIDENCE_KIND,
      chainId: CHAIN,
      ledger: LEDGER,
      sourceId,
      slug: "arbiter-test",
      filedAt: "2026-12-05T03:00:00.000Z",
      answer: { question: "최소공배수 오버플로?", sentences, createdAt, payer: payer.address, signature },
      answerCitations: [] as { sentence: number; sourceId: Hex; index: number }[],
      passages: [0].map((i) => ({ index: i, kind: "text" as const, text: texts[i]!, textHash: hashes[i]!, proof: proofFor(tree, i), contentRoot: tree.root, version: 1 })),
      receipts: [{ digest: receiptDigest(fields), fields: { ...fields, price: "0" }, signature: rsig }],
    } satisfies import("../src/arbiter/evidence.ts").ClaimEvidence;
  }
  return { evidence, answerId, digest: receiptDigest(fields) };
}

const facts = (o: Partial<{ roots: Hex[]; signed: boolean; recorded: boolean; paid: number[] }> = {}) => ({
  sourceRoots: o.roots ?? [tree.root],
  receiptSignedByPayer: () => o.signed ?? true,
  recorded: () => o.recorded ?? false,
  paidSentences: new Set(o.paid ?? []),
});

test("evidence: exact bytes are hashed, parsed back, and malformed evidence is refused", async () => {
  const { evidence } = await makeEvidence();
  const bytes = ev.evidenceBytes(evidence);
  assert.equal(ev.evidenceHashOf(bytes), ev.evidenceHashOf(ev.evidenceBytes(evidence)), "deterministic");
  assert.notEqual(ev.evidenceHashOf(bytes), ev.evidenceHashOf(bytes.replace("최소공배수", "최대공약수")));
  const parsed = ev.parseEvidence(bytes);
  assert.equal(parsed.ok, true);
  assert.equal(ev.parseEvidence("{").ok, false);
  assert.equal(ev.parseEvidence(JSON.stringify({ ...evidence, kind: "x" })).ok, false);
  assert.equal(ev.parseEvidence(JSON.stringify({ ...evidence, receipts: [{ ...evidence.receipts[0], fields: { ...evidence.receipts[0]!.fields, usage: 1 } }] })).ok, false, "a training receipt is never evidence");
  assert.equal(ev.parseEvidence("x".repeat(600 * 1024)).ok, false, "size cap");
});

test("judge: a passage repeated after a read receipt, not recorded, is upheld", async () => {
  const { evidence, digest } = await makeEvidence();
  const j = ev.judgeIndex(0, evidence, facts());
  assert.equal(j.upheld, true, j.reason);
  assert.equal(j.receipt, digest);
  assert.deepEqual(j.checks, { inEvidence: true, proof: true, receipt: true, used: true, notRecorded: true, sentencesUnpaid: true });
});

test("judge: each condition alone stops it", async () => {
  const { evidence } = await makeEvidence();
  assert.match(ev.judgeIndex(2, evidence, facts()).reason, /not in the evidence/);
  assert.match(ev.judgeIndex(0, evidence, facts({ roots: [`0x${"11".repeat(32)}`] })).reason, /never this source's root/, "a root the source never had");
  assert.match(ev.judgeIndex(0, evidence, facts({ signed: false })).reason, /no read receipt/, "a receipt not signed by the payer");
  assert.match(ev.judgeIndex(0, evidence, facts({ recorded: true })).reason, /recorded this passage/);
  assert.match(ev.judgeIndex(0, evidence, facts({ paid: [0] })).reason, /already carries a recorded citation/, "the sentence is paid for through another citation");
  const late = await makeEvidence({ receiptAt: t0 + 61 });
  assert.match(ev.judgeIndex(0, late.evidence, facts()).reason, /no read receipt/, "a receipt issued after the answer");
  const ok5 = await makeEvidence({ receiptAt: t0 + 5 });
  assert.equal(ev.judgeIndex(0, ok5.evidence, facts()).upheld, true, "5 s of clock skew is allowed (code review M6)");
  const late6 = await makeEvidence({ receiptAt: t0 + 6 });
  assert.equal(ev.judgeIndex(0, late6.evidence, facts()).upheld, false, "a receipt signed after the answer was written is not evidence");
  const other = await makeEvidence({ receiptIndexes: [1, 2] });
  assert.match(ev.judgeIndex(0, other.evidence, facts()).reason, /no read receipt/, "the receipt names other passages");
  const unused = await makeEvidence({ sentences: [{ text: "최소공배수는 두 수의 공배수 중 가장 작은 수입니다.", cites: [] }] });
  assert.match(ev.judgeIndex(0, unused.evidence, facts()).reason, /does not repeat/);
  // a tampered passage text no longer hashes to its textHash
  const tampered = JSON.parse(JSON.stringify(evidence));
  tampered.passages[0].text = `${tampered.passages[0].text} 추가`;
  assert.match(ev.judgeIndex(0, tampered, facts()).reason, /does not hash/);
  // a passage claimed under another kind does not prove (the kind is in the hash)
  const kinded = JSON.parse(JSON.stringify(evidence));
  kinded.passages[0].kind = "code";
  assert.match(ev.judgeIndex(0, kinded, facts()).reason, /does not hash/);
});

test("judge: the receipt must be for the same chain, ledger, payer and source", async () => {
  const { evidence } = await makeEvidence();
  const otherLedger = JSON.parse(JSON.stringify(evidence));
  otherLedger.receipts[0].fields.ledger = "0x000000000000000000000000000000000000dEaD";
  assert.equal(ev.judgeIndex(0, otherLedger, facts()).upheld, false);
  const otherPayer = JSON.parse(JSON.stringify(evidence));
  otherPayer.receipts[0].fields.payer = stranger.address;
  assert.equal(ev.judgeIndex(0, otherPayer, facts()).upheld, false);
});

test("carrying sentences, batch tokens, ruling price and record hash", () => {
  const s = ["관계없는 문장입니다.", "최소공배수를 a * b / gcd(a, b)로 쓰면 곱셈이 먼저 계산되어 결과가 범위 안에 있어도 중간값이 넘칠 수 있습니다."];
  assert.deepEqual(ev.carryingSentences({ kind: "text", text: texts[0]! }, s, "q"), [1]);
  assert.deepEqual(ev.batchIdsInReason("already recorded: batch:7, batch:12 and batch#7"), [7, 12]);
  assert.deepEqual(ev.batchIdsInReason(undefined), []);
  assert.equal(ev.rulingPrice(20_000n, [10_000n, 30_000n]), 10_000n, "never above any receipt-time price");
  assert.equal(ev.rulingPrice(20_000n, [50_000n]), 20_000n, "never above the claim's stored price");
  const a = ev.rulingHashOf({ claimId: 1, price: 10_000n, upheld: [0] });
  const b = ev.rulingHashOf({ claimId: 1, price: 10_000n, upheld: [0], rulingHash: "0x1", tx: "0x2" });
  assert.equal(a.hash, b.hash, "the hash covers the record without its own hash and tx");
  assert.notEqual(a.hash, ev.rulingHashOf({ claimId: 1, price: 10_000n, upheld: [] }).hash);
});

test("on a chain: a receipt-backed claim is filed, refuted, escalated and upheld; forged evidence is dismissed", { skip: !anvilBin && "anvil not installed" }, async () => {
  const rpc = (method: string, params: unknown[] = []) => fetch(process.env.RPC_URL!, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) }).then((r) => r.json());
  for (const n of ["DEPLOYER_KEY", "PAYER_KEY", "PUB1_KEY", "PUB2_KEY", "PUB3_KEY", "PUB4_KEY", "PUB5_KEY", "PUB6_KEY", "PUB7_KEY", "ARBITER_KEY"]) process.env[n] = generatePrivateKey();
  anvil = spawn(anvilBin!, ["--port", String(RPC_PORT), "--chain-id", "133", "--silent"], { stdio: "ignore" });
  for (let i = 0; i < 60 && !(await rpc("eth_chainId").then(() => true).catch(() => false)); i++) await new Promise((r) => setTimeout(r, 100));
  for (const n of ["DEPLOYER_KEY", "PAYER_KEY", "PUB2_KEY", "ARBITER_KEY"]) await rpc("anvil_setBalance", [privateKeyToAccount(process.env[n] as Hex).address, "0x56bc75e2d63100000"]);
  const { FootnoteLedgerAbi, FootnoteLedgerBytecode } = await import("../src/chain/artifacts.ts");
  const { accountFromEnv, hskChain, publicClient, walletFor } = await import("../src/chain/client.ts");
  const deployer = accountFromEnv("DEPLOYER_KEY");
  const arbiterKey = accountFromEnv("ARBITER_KEY");
  const FEE = 10n ** 15n;
  const hash = await walletFor(deployer).deployContract({ abi: FootnoteLedgerAbi as never, bytecode: FootnoteLedgerBytecode as Hex, args: [10n ** 16n, arbiterKey.address, FEE, 0n] as never, account: deployer, chain: hskChain() });
  process.env.LEDGER_ADDRESS = (await publicClient().waitForTransactionReceipt({ hash })).contractAddress!;
  const ledger = await import("../src/chain/ledger.ts");
  const { loadCorpus } = await import("../src/shared/corpus.ts");
  const pubKey = accountFromEnv("PUB2_KEY");
  const payerKey = accountFromEnv("PAYER_KEY");
  const corpus = loadCorpus("algo-notes");
  await ledger.registerSource(pubKey, { sourceId: corpus.sourceId, payTo: pubKey.address, price: 10_000n, readPrice: 0n, trainPrice: 20_000n, root: corpus.root, count: corpus.passages.length, uri: `${PUB}/pub/algo-notes`, bond: await ledger.minBond() });
  const { serve } = await import("@hono/node-server");
  const { buildPublisherApp } = await import("../src/publisher/server.ts");
  const srv = serve({ fetch: buildPublisherApp().fetch, port: 47951, hostname: "127.0.0.1" });
  closers.push(() => srv.close());

  // the payer reads two passages against a signed receipt
  const { newReceiptNonce, signReceipt } = await import("../src/shared/receipt.ts");
  const read = async (indexes: number[]) => {
    const f = { chainId: 133, ledger: process.env.LEDGER_ADDRESS as Hex, sourceId: corpus.sourceId, contentRoot: corpus.root, payer: payerKey.address, indexes, issuedAt: Math.floor(Date.now() / 1000), nonce: newReceiptNonce(), usage: 0 as const, price: 0n };
    const r = await fetch(`${PUB}/pub/algo-notes/passages`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ payer: f.payer, indexes, issuedAt: f.issuedAt, nonce: f.nonce, signature: await signReceipt(payerKey, f) }) });
    assert.equal(r.status, 200);
    return ((await r.json()) as { passages: { index: number; text: string }[] }).passages;
  };
  const served = await read([3, 4]);
  // training receipts are refused: wrong price, and refused outright for a source not licensed (checked in the unit-level flow)
  const tf = { chainId: 133, ledger: process.env.LEDGER_ADDRESS as Hex, sourceId: corpus.sourceId, contentRoot: corpus.root, payer: payerKey.address, indexes: [5], issuedAt: Math.floor(Date.now() / 1000), nonce: newReceiptNonce(), usage: 1 as const, price: 1n };
  const badTrain = await fetch(`${PUB}/pub/algo-notes/passages`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ payer: tf.payer, indexes: tf.indexes, issuedAt: tf.issuedAt, nonce: tf.nonce, usage: 1, signature: await signReceipt(payerKey, tf) }) });
  assert.equal(badTrain.status, 401, "a training receipt at another price than the registered one");
  const okTrain = await fetch(`${PUB}/pub/algo-notes/passages`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ payer: tf.payer, indexes: tf.indexes, issuedAt: tf.issuedAt, nonce: tf.nonce, usage: 1, signature: await signReceipt(payerKey, { ...tf, price: 20_000n }) }) });
  assert.equal(okTrain.status, 200, "a training receipt at the registered training price");

  // an answer that repeats passage 3 (read) and passage 7 (never read), recording nothing
  const p7 = corpus.passages[7]!.text;
  const { answerIdOf, signAnswerId } = await import("../src/shared/answer-id.ts");
  const sentences = [{ text: served.find((p) => p.index === 3)!.text, cites: [] }, { text: p7, cites: [] }];
  const createdAt = new Date().toISOString();
  const answerId = answerIdOf("질문", sentences, createdAt, payerKey.address);
  const signature = await signAnswerId(payerKey, answerId);
  const answer = { question: "질문", sentences, createdAt, payer: payerKey.address, signature };
  const audit = async (claim: boolean, token?: string) => fetch(`${PUB}/pub/algo-notes/audit`, { method: "POST", headers: { "content-type": "application/json", ...(token ? { "x-operator-token": token } : {}) }, body: JSON.stringify({ answer, claim }) });
  assert.equal((await audit(true)).status, 401, "filing needs the publisher's operator token");
  const r = (await (await audit(true, "op-token")).json()) as { claim: { claimId: number; evidenceUri: string; evidenceHash: Hex; notFiled: { index: number; reason: string }[] } };
  assert.ok(r.claim?.claimId !== undefined, JSON.stringify(r.claim));
  const claimId = r.claim.claimId;
  let c = await ledger.getClaim(claimId);
  assert.deepEqual(c.indexes, [3], "only the passage the payer signed a receipt for is claimed");
  assert.ok(r.claim.notFiled.some((n) => n.index === 7 && /no read receipt/.test(n.reason)));
  const bytes = await (await fetch(r.claim.evidenceUri)).text();
  const ev2 = await import("../src/arbiter/evidence.ts");
  assert.equal(ev2.evidenceHashOf(bytes), c.evidenceHash, "the evidence served is the evidence committed");

  // the payer refutes; the publisher escalates (fee); the arbiter rules
  await ledger.refuteClaim(payerKey, claimId, "the answer does not use it");
  const esc = await fetch(`${PUB}/pub/algo-notes/claims/${claimId}/escalate`, { method: "POST", headers: { "x-operator-token": "op-token" } });
  assert.equal(esc.status, 200, await esc.clone().text());
  const before = await ledger.tabOf(payerKey.address, corpus.sourceId);
  const arb = await import("../src/arbiter/server.ts");
  const results = await arb.runOnce();
  assert.deepEqual(results.map((x) => [x.claimId, x.state]), [[claimId, "upheld"]], JSON.stringify(results));
  c = await ledger.getClaim(claimId);
  assert.equal(ledger.CLAIM_STATUS[c.status], "upheld");
  const rec = arb.rulingOf(claimId)!.record!;
  assert.equal(c.rulingHash, rec.rulingHash, "the record's hash is on the ledger");
  assert.equal((await ledger.tabOf(payerKey.address, corpus.sourceId)).due - before.due, 10_000n);
  assert.equal(await ledger.isCited(payerKey.address, answerId, corpus.sourceId, 3), true);
  assert.deepEqual((await arb.runOnce()).length, 0, "a ruled claim is not ruled again");

  // forged evidence: a receipt signed by someone else; filed directly, refuted, escalated, dismissed
  const forger = privateKeyToAccount(generatePrivateKey());
  const s2 = [{ text: corpus.passages[9]!.text, cites: [] }];
  const at2 = new Date().toISOString();
  const id2 = answerIdOf("다른 질문", s2, at2, payerKey.address);
  const sig2 = await signAnswerId(payerKey, id2);
  const { proofOf } = await import("../src/shared/corpus.ts");
  const { receiptDigest } = await import("../src/shared/receipt.ts");
  const f2 = { chainId: 133, ledger: process.env.LEDGER_ADDRESS as Hex, sourceId: corpus.sourceId, contentRoot: corpus.root, payer: payerKey.address, indexes: [9], issuedAt: Math.floor(Date.now() / 1000) - 5, nonce: newReceiptNonce(), usage: 0 as const, price: 0n };
  const forged = ev2.evidenceBytes({ kind: ev2.EVIDENCE_KIND, chainId: 133, ledger: process.env.LEDGER_ADDRESS as Hex, sourceId: corpus.sourceId, slug: "algo-notes", filedAt: at2, answer: { question: "다른 질문", sentences: s2, createdAt: at2, payer: payerKey.address, signature: sig2 }, answerCitations: [], passages: [{ index: 9, kind: "text", text: corpus.passages[9]!.text, textHash: corpus.passages[9]!.textHash, proof: proofOf(corpus, 9), contentRoot: corpus.root, version: 1 }], receipts: [{ digest: receiptDigest(f2), fields: { ...f2, price: "0" }, signature: await signReceipt(forger, f2) }] });
  const host = createServer((_q, res) => res.end(forged));
  await new Promise<void>((ok) => host.listen(47952, "127.0.0.1", ok));
  closers.push(() => host.close());
  const filed = await ledger.fileClaim(pubKey, { sourceId: corpus.sourceId, payer: payerKey.address, answerId: id2, indexes: [9], evidenceUri: "http://127.0.0.1:47952/e.json", evidenceHash: ev2.evidenceHashOf(forged), payerSig: sig2 });
  await ledger.refuteClaim(payerKey, filed.claimId, "I never read it");
  await ledger.escalateClaim(pubKey, filed.claimId);
  const out2 = await arb.runOnce();
  assert.deepEqual(out2.map((x) => [x.claimId, x.state]), [[filed.claimId, "dismissed"]]);
  assert.equal(ledger.CLAIM_STATUS[(await ledger.getClaim(filed.claimId)).status], "dismissed");
  assert.match(arb.rulingOf(filed.claimId)!.record!.indexes[0]!.reason, /no read receipt/);
  assert.equal(await ledger.creditOf(payerKey.address), FEE, "a dismissed escalation's fee goes to the payer");
});
