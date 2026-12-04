// Publisher side of design 005 without a chain: ownership documents, the RSL licence, receipt retention per usage.
import { test } from "node:test";
import assert from "node:assert/strict";
import type { Hex } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";

process.env.LEDGER_ADDRESS ??= "0x59f36287ae760946a787c6a5d3c2d1e270ee58ba";

const own = await import("../src/shared/ownership.ts");
const { licenseXml, keepReceipts } = await import("../src/publisher/server.ts");

const owner = privateKeyToAccount(generatePrivateKey()).address;
const other = privateKeyToAccount(generatePrivateKey()).address;
const sid = `0x${"3b".repeat(32)}` as Hex;

test("ownership: bare https origins only; documents follow the schema", async () => {
  assert.equal(own.bareOrigin("https://www.jeonsubb.com"), "https://www.jeonsubb.com");
  assert.equal(own.bareOrigin("https://www.jeonsubb.com/"), "https://www.jeonsubb.com");
  assert.equal(own.bareOrigin("https://velog.io/@someone"), undefined, "a path-scoped site cannot prove ownership");
  assert.equal(own.bareOrigin("http://example.org"), undefined, "http only when allowed");
  assert.equal(own.bareOrigin("http://127.0.0.1:47202", { allowHttp: true }), "http://127.0.0.1:47202");
  assert.equal(own.bareOrigin("https://example.org/?x=1"), undefined);
  assert.equal(own.bareOrigin("https://user:pw@example.org"), undefined);
  assert.equal(own.bareOrigin("https://bücher.example"), "https://xn--bcher-kva.example", "punycode is the identity shown");
  assert.equal(own.urlOnOrigin("https://www.jeonsubb.com/blog/gcd-lcm", "https://www.jeonsubb.com"), true);
  assert.equal(own.urlOnOrigin("https://jeonsubb.com/blog", "https://www.jeonsubb.com"), false);
  const doc = own.ownershipDoc([{ sourceId: sid, owner: owner.toLowerCase() as Hex }, { sourceId: sid, owner: other }]);
  assert.deepEqual(doc, { footnote: 1, sources: [{ sourceId: sid, owner }] }, "deduplicated by source id, checksummed");
  assert.deepEqual(own.parseOwnershipDoc(JSON.parse(JSON.stringify(doc))), doc);
  assert.equal(own.parseOwnershipDoc({ footnote: 2, sources: [] }), undefined);
  assert.equal(own.parseOwnershipDoc({ footnote: 1, sources: [{ sourceId: "x", owner }] }), undefined);
});

test("ownership: the origin must list the source with its on-chain owner", async () => {
  const doc = own.ownershipDoc([{ sourceId: sid, owner }]);
  const urls: string[] = [];
  const fetcher = async (u: string) => (urls.push(u), doc);
  assert.equal((await own.checkOwnership("https://www.jeonsubb.com", sid, owner, fetcher)).ok, true);
  assert.deepEqual(urls, ["https://www.jeonsubb.com/.well-known/footnote.json"], "fetched at the origin root");
  const wrongOwner = await own.checkOwnership("https://www.jeonsubb.com", sid, other, fetcher);
  assert.equal(wrongOwner.ok, false);
  assert.match(wrongOwner.reason!, /owner/);
  assert.match((await own.checkOwnership("https://www.jeonsubb.com", `0x${"44".repeat(32)}`, owner, fetcher)).reason!, /does not list/);
  assert.match((await own.checkOwnership("https://velog.io/@x", sid, owner, fetcher)).reason!, /bare https origin/);
  assert.match((await own.checkOwnership("https://a.example", sid, owner, async () => { throw new Error("HTTP 404"); })).reason!, /could not be read/);
});

test("licence: RSL 1.0 document with ai-input paid per use, ai-train paid or prohibited", () => {
  const base = { contentUrl: "https://www.jeonsubb.com/", termsUrl: "http://43.200.46.88/v3/pub/algo-notes/terms", pricePerCitation: 20_000n, pricePerRead: 0n, pricePerTrain: 0n, ledger: "0x59f36287ae760946a787c6a5d3c2d1e270ee58ba" as Hex, chainId: 133, copyright: "Tom & Jerry <blog>" };
  const x = licenseXml(base);
  assert.match(x, /^<\?xml version="1.0" encoding="UTF-8"\?>\n<rsl xmlns="https:\/\/rslstandard.org\/rsl">/);
  assert.match(x, /<content url="https:\/\/www.jeonsubb.com\/">/);
  assert.match(x, /<permits type="usage">ai-input<\/permits>\s*<payment type="use">\s*<standard>http:\/\/43.200.46.88\/v3\/pub\/algo-notes\/terms<\/standard>\s*<amount currency="USD">0.02<\/amount>/);
  assert.match(x, /<prohibits type="usage">ai-train<\/prohibits>/);
  assert.doesNotMatch(x, /type="training"/);
  assert.doesNotMatch(x, /type="crawl"/);
  assert.match(x, /<copyright>Tom &amp; Jerry &lt;blog&gt;<\/copyright>/, "escaped");
  assert.match(x, /<reporting type="provenance">eip155:133:0x59f3/);
  assert.equal((x.match(/<license>/g) ?? []).length, (x.match(/<\/license>/g) ?? []).length);
  const t = licenseXml({ ...base, pricePerRead: 10_000n, pricePerTrain: 15_000n });
  assert.match(t, /<permits type="usage">ai-train<\/permits>\s*<payment type="training">[\s\S]*<amount currency="USD">0.015<\/amount>/);
  assert.match(t, /<payment type="crawl">[\s\S]*<amount currency="USD">0.01<\/amount>/);
  assert.doesNotMatch(t, /<prohibits/);
});

test("receipts: unpaid reads kept for known payers, training receipts kept until a training record covers them", () => {
  const now = Date.parse("2026-12-05T03:00:00Z");
  const sec = Math.floor(now / 1000);
  const mk = (i: number, o: Partial<{ payer: Hex; usage: 0 | 1; readPrice: string; known: boolean; billed: string; trained: string; age: number }>) => ({
    payer: o.payer ?? owner,
    issuedAt: sec - (o.age ?? 3600) - i,
    servedAt: new Date(now - ((o.age ?? 3600) + i) * 1000).toISOString(),
    known: o.known,
    usage: o.usage,
    readPrice: o.readPrice,
    billed: o.billed,
    trained: o.trained,
    id: i,
  });
  // 7000 old free reads from one payer, plus unpaid reads, training receipts of a payer with no tab, and paid ones
  const list = [
    ...Array.from({ length: 7000 }, (_, i) => mk(i, {})),
    ...Array.from({ length: 5 }, (_, i) => mk(10_000 + i, { readPrice: "10000", known: true })),
    ...Array.from({ length: 5 }, (_, i) => mk(20_000 + i, { readPrice: "10000", known: false, payer: other })),
    ...Array.from({ length: 8 }, (_, i) => mk(30_000 + i, { usage: 1, payer: other })),
    ...Array.from({ length: 3 }, (_, i) => mk(40_000 + i, { usage: 1, payer: other, trained: "0xroot" })),
  ].sort((a, b) => b.issuedAt - a.issuedAt);
  const kept = keepReceipts(list, now);
  const ids = new Set(kept.map((r) => r.id));
  for (let i = 0; i < 5; i++) assert.ok(ids.has(10_000 + i), "unpaid read of a known payer kept");
  for (let i = 0; i < 8; i++) assert.ok(ids.has(30_000 + i), "untrained training receipt kept even without a tab");
  assert.ok(kept.length < list.length, "the rest is evicted under the usual caps");
  assert.ok(kept.every((r, k) => k === 0 || kept[k - 1]!.issuedAt >= r.issuedAt), "newest first");
});
