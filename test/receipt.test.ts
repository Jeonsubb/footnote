import { test } from "node:test";
import assert from "node:assert/strict";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { evictReceipts, keepVerified, newReceiptNonce, normalizeIndexes, receiptDigest, signReceipt, verifyReceipt, type ReceiptFields } from "../src/shared/receipt.ts";
import { loadCorpus, proofOf } from "../src/shared/corpus.ts";

const a = privateKeyToAccount(generatePrivateKey());
const b = privateKeyToAccount(generatePrivateKey());
const base: ReceiptFields = { chainId: 133, ledger: "0xff613d2486b48d122d5db72ccca38f37555101b4", sourceId: `0x${"11".repeat(32)}`, contentRoot: `0x${"22".repeat(32)}`, payer: a.address, indexes: [7, 3, 3, 12], issuedAt: 1_800_000_000, nonce: `0x${"ab".repeat(32)}`, usage: 0, price: 0n };

test("indexes are written one way: sorted, without duplicates", () => {
  assert.deepEqual(normalizeIndexes([7, 3, 3, 12]), [3, 7, 12]);
  assert.equal(receiptDigest(base), receiptDigest({ ...base, indexes: [12, 7, 3] }));
  assert.notEqual(receiptDigest(base), receiptDigest({ ...base, indexes: [3, 7] }));
});

test("a receipt verifies only for its signer and only for the exact fields signed", async () => {
  const sig = await signReceipt(a, base);
  assert.equal(await verifyReceipt(base, sig), true);
  assert.equal(await verifyReceipt({ ...base, indexes: [3, 12, 7] }, sig), true, "order of indexes does not matter");
  assert.equal(await verifyReceipt({ ...base, payer: b.address }, sig), false, "another payer");
  assert.equal(await verifyReceipt({ ...base, indexes: [3, 7, 12, 13] }, sig), false, "one more passage");
  assert.equal(await verifyReceipt({ ...base, contentRoot: `0x${"33".repeat(32)}` }, sig), false, "another content version");
  assert.equal(await verifyReceipt({ ...base, sourceId: `0x${"44".repeat(32)}` }, sig), false, "another source");
  assert.equal(await verifyReceipt({ ...base, issuedAt: base.issuedAt + 1 }, sig), false, "another time");
  assert.equal(await verifyReceipt({ ...base, nonce: newReceiptNonce() }, sig), false, "another nonce");
  assert.notEqual(receiptDigest(base), receiptDigest({ ...base, nonce: newReceiptNonce() }), "the same passages in the same second are still two receipts");
  assert.equal(await verifyReceipt({ ...base, chainId: 177 }, sig), false, "another chain");
  assert.equal(await verifyReceipt({ ...base, ledger: "0x000000000000000000000000000000000000dEaD" }, sig), false, "another ledger");
  assert.equal(await verifyReceipt(base, await signReceipt(b, base)), false, "signed by someone else");
  assert.equal(await verifyReceipt(base, "0x1234"), false, "garbage");
});

test("the payer keeps only passages it signed for that prove against the registered root, each once", () => {
  const corpus = loadCorpus("algo-notes");
  const entry = (i: number) => ({ sourceId: corpus.sourceId, index: i, doc: corpus.passages[i]!.doc, url: corpus.passages[i]!.url, text: corpus.passages[i]!.text, proof: proofOf(corpus, i) });
  const signed = [0, 1, 2];
  const reply = [
    entry(0),
    entry(0), // repeated
    { ...entry(1), proof: "x" }, // malformed proof must not throw or discard the rest
    { ...entry(1), proof: ["zz"] },
    { ...entry(1), text: `${corpus.passages[1]!.text} and a little more` }, // text that is not the registered one
    entry(3), // not signed for
    { ...entry(2), sourceId: `0x${"99".repeat(32)}` }, // another source
    null,
    "junk",
    entry(2),
  ];
  const kept = keepVerified(reply, signed, corpus.sourceId, corpus.root);
  assert.deepEqual(kept.map((k) => k.index), [0, 2]);
  assert.equal(kept[0]!.text, corpus.passages[0]!.text);
  assert.deepEqual(keepVerified(reply, signed, corpus.sourceId, `0x${"00".repeat(32)}`), [], "nothing proves against another root");
  assert.deepEqual(keepVerified({ passages: "no" }, signed, corpus.sourceId, corpus.root), []);
  assert.equal(keepVerified(Array.from({ length: 5000 }, () => entry(0)), signed, corpus.sourceId, corpus.root).length, 1, "a padded reply is cut off");
});

test("strangers cannot push a real payer's receipts out of the store, and a replayable receipt is never dropped", () => {
  const now = 1_800_000_000;
  const caps = { total: 100, perPayer: 30, replayableSince: now - 330 };
  const real = a.address;
  // newest first: 200 receipts from 200 throwaway keys, then the real payer's 20 older ones
  const list = [
    ...Array.from({ length: 200 }, (_, k) => ({ payer: privateKeyToAccount(generatePrivateKey()).address, issuedAt: now - 1000 - k, known: false })),
    ...Array.from({ length: 20 }, (_, k) => ({ payer: real, issuedAt: now - 5000 - k, known: true })),
  ];
  evictReceipts(list, caps);
  assert.equal(list.length, 100);
  assert.equal(list.filter((r) => r.payer === real).length, 20, "every receipt of the payer that owes the source is still there");

  // one key cannot keep more than its share, oldest dropped first
  const one = Array.from({ length: 50 }, (_, k) => ({ payer: b.address, issuedAt: now - 1000 - k, known: true }));
  evictReceipts(one, caps);
  assert.equal(one.length, 30);
  assert.equal(one[29]!.issuedAt, now - 1029);

  // receipts still inside the replay window stay even when the store is over its cap
  const fresh = Array.from({ length: 150 }, (_, k) => ({ payer: privateKeyToAccount(generatePrivateKey()).address, issuedAt: now - (k % 300), known: false }));
  evictReceipts(fresh, caps);
  assert.equal(fresh.length, 150);
});
