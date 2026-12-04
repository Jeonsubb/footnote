// Fixes from the 004 code review that can be checked without a chain.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";

test("H1: private, loopback, link-local and reserved addresses are refused; public ones are not", async () => {
  const { isPrivateAddress } = await import("../src/shared/safefetch.ts");
  for (const a of ["127.0.0.1", "10.1.2.3", "172.16.0.1", "172.31.255.1", "192.168.1.1", "169.254.169.254", "100.64.0.1", "0.0.0.0", "224.0.0.1", "::1", "fd00::1", "fe80::1", "::ffff:127.0.0.1", "::ffff:169.254.169.254", "not-an-ip"]) assert.equal(isPrivateAddress(a), true, a);
  for (const a of ["43.200.46.88", "8.8.8.8", "172.32.0.1", "2600:1f18::1"]) assert.equal(isPrivateAddress(a), false, a);
});

test("H1: a document is fetched with a size cap, no redirects, and refused on a private host unless allowed", async () => {
  const { fetchSmallJson } = await import("../src/shared/safefetch.ts");
  const srv = createServer((req, res) => {
    if (req.url === "/big") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(`{"x":"${"a".repeat(300_000)}"}`);
    } else if (req.url === "/redirect") {
      res.writeHead(302, { location: "http://169.254.169.254/" });
      res.end();
    } else {
      res.writeHead(200, { "content-type": "application/json" });
      res.end('{"ok":true}');
    }
  });
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
  const port = (srv.address() as { port: number }).port;
  const base = `http://127.0.0.1:${port}`;
  try {
    await assert.rejects(() => fetchSmallJson(`${base}/ok`), /private/);
    assert.deepEqual(await fetchSmallJson(`${base}/ok`, { allowHosts: ["127.0.0.1"] }), { ok: true });
    await assert.rejects(() => fetchSmallJson(`${base}/big`, { allowHosts: ["127.0.0.1"], maxBytes: 100_000 }), /larger than/);
    await assert.rejects(() => fetchSmallJson(`${base}/redirect`, { allowHosts: ["127.0.0.1"] }));
    await assert.rejects(() => fetchSmallJson("file:///etc/passwd"), /http/);
    await assert.rejects(() => fetchSmallJson("http://user:pw@example.org/"), /credentials/);
  } finally {
    srv.close();
  }
});

test("M1: an answer signature the ledger would refuse (high s, v 0/1) is refused off-chain too", async () => {
  process.env.LEDGER_ADDRESS ??= "0x59f36287ae760946a787c6a5d3c2d1e270ee58ba";
  const { answerSignedBy, signAnswerId } = await import("../src/shared/answer-id.ts");
  const acct = privateKeyToAccount(generatePrivateKey());
  const id = `0x${"12".repeat(32)}` as const;
  const sig = await signAnswerId(acct, id);
  assert.equal(await answerSignedBy(id, sig, acct.address), true);
  const N = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;
  const s = BigInt(`0x${sig.slice(66, 130)}`);
  const v = parseInt(sig.slice(130, 132), 16);
  const flipped = `${sig.slice(0, 66)}${(N - s).toString(16).padStart(64, "0")}${(v === 27 ? 28 : 27).toString(16)}` as `0x${string}`;
  assert.equal(await answerSignedBy(id, flipped, acct.address), false, "the malleable twin");
  const v01 = `${sig.slice(0, 130)}${(v - 27).toString(16).padStart(2, "0")}` as `0x${string}`;
  assert.equal(await answerSignedBy(id, v01, acct.address), false, "v as 0/1");
});

test("M2: the answer id depends on the chain and the ledger", async () => {
  const { answerIdOf } = await import("../src/shared/answer-id.ts");
  const payer = privateKeyToAccount(generatePrivateKey()).address;
  const s = [{ text: "x", cites: [] }];
  const a = answerIdOf("q", s, "2026-12-04T00:00:00.000Z", payer, { chainId: 133, ledger: "0x59f36287ae760946a787c6a5d3c2d1e270ee58ba" });
  assert.notEqual(a, answerIdOf("q", s, "2026-12-04T00:00:00.000Z", payer, { chainId: 177, ledger: "0x59f36287ae760946a787c6a5d3c2d1e270ee58ba" }));
  assert.notEqual(a, answerIdOf("q", s, "2026-12-04T00:00:00.000Z", payer, { chainId: 133, ledger: "0xff613d2486b48d122d5db72ccca38f37555101b4" }));
});

test("M10: numbers the question gave do not make a data row 'used'", async () => {
  const { usesRow } = await import("../src/shared/content.ts");
  const row = "n: 11; a: 89; b: 55; euclid_steps: 9; digits_of_b: 2; lame_bound: 10";
  assert.equal(usesRow(row, ["89과 55의 최대공약수는 1입니다."], { question: "89와 55의 최대공약수는?" }), false);
  assert.equal(usesRow(row, ["89과 55에서는 유클리드 호제법이 9번 반복하고, 라메의 상한은 10번입니다."], { question: "89와 55의 최대공약수는?" }), false, "only one value of the row beyond the question (10) is at least 2 characters");
  assert.equal(usesRow(row, ["F(11)=89와 F(10)=55에서 상한은 10번입니다."], { question: "유클리드 호제법 상한은?" }), true, "without the question's numbers, two row values count");
});
