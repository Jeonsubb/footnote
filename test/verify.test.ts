import { test } from "node:test";
import assert from "node:assert/strict";
import type { Hex } from "viem";
import { buildTree, leafOf, proofFor, sourceIdOf } from "../src/shared/merkle.ts";
import { textHash } from "../src/shared/text.ts";
import { extractive } from "../src/payer/generate.ts";
import { billableBySource, checkCitations } from "../src/payer/verify.ts";
import type { Candidate, Draft } from "../src/payer/types.ts";
import { buildCartMandate, find, unitsToUsd, usdToUnits } from "../src/hsp/client.ts";
import { assertSafeToSign } from "../src/payer/safety.ts";

process.env.ANTHROPIC_API_KEY = ""; // these tests exercise the no-model path

const sid = sourceIdOf("blog");
const texts = ["최소공배수는 두 수의 곱을 최대공약수로 나눈 값이다.", "나눗셈을 먼저 하면 중간값이 넘치지 않는다.", "스프링 트랜잭션은 프록시로 동작한다."];
const tree = buildTree(texts.map((t, i) => leafOf(sid, i, textHash(t))));
const roots = new Map<Hex, Hex>([[sid, tree.root]]);
const cand = (i: number, over: Partial<Candidate> = {}): Candidate => ({ pid: `P${i + 1}`, slug: "blog", publisher: "Blog", sourceId: sid, index: i, doc: "d", url: "https://x", text: texts[i]!, proof: proofFor(tree, i), score: 1, pricePerCitation: 10_000n, ...over });

test("a verbatim quote from a registered passage that supports the sentence is billable", async () => {
  const draft: Draft = { mode: "extractive", sentences: [{ text: "최소공배수는 두 수의 곱을 최대공약수로 나눈다.", cites: [{ pid: "P1", quote: "두 수의 곱을 최대공약수로 나눈 값" }] }] };
  const [c] = await checkCitations(draft, [cand(0)], roots);
  assert.equal(c!.proofOk, true);
  assert.equal(c!.quoteOk, true);
  assert.equal(c!.supportOk, true);
  assert.equal(c!.billable, true);
});

test("an altered quote is not billable", async () => {
  const draft: Draft = { mode: "extractive", sentences: [{ text: "최소공배수는 두 수의 곱을 최대공약수로 나눈다.", cites: [{ pid: "P1", quote: "두 수의 합을 최대공약수로 나눈 값" }] }] };
  const [c] = await checkCitations(draft, [cand(0)], roots);
  assert.equal(c!.quoteOk, false);
  assert.equal(c!.billable, false);
  assert.equal(c!.reason, "quote is not verbatim");
});

test("a passage the publisher never registered is not billable", async () => {
  const forged = cand(0, { text: "등록되지 않은 문장을 그럴듯하게 끼워 넣었다." });
  const draft: Draft = { mode: "extractive", sentences: [{ text: forged.text, cites: [{ pid: "P1", quote: forged.text }] }] };
  const [c] = await checkCitations(draft, [forged], roots);
  assert.equal(c!.proofOk, false);
  assert.equal(c!.billable, false);
});

test("a real passage cited for a sentence it does not support is not billable", async () => {
  const draft: Draft = { mode: "extractive", sentences: [{ text: "유클리드 호제법은 로그 시간에 끝난다.", cites: [{ pid: "P3", quote: "스프링 트랜잭션은 프록시로 동작한다." }] }] };
  const [c] = await checkCitations(draft, [cand(2)], roots);
  assert.equal(c!.proofOk && c!.quoteOk, true);
  assert.equal(c!.supportOk, false);
  assert.equal(c!.billable, false);
});

test("the same passage cited twice in one answer is charged once", async () => {
  const draft: Draft = { mode: "extractive", sentences: [{ text: texts[1]!, cites: [{ pid: "P2", quote: texts[1]! }] }, { text: texts[1]!, cites: [{ pid: "P2", quote: "나눗셈을 먼저 하면" }] }] };
  const checked = await checkCitations(draft, [cand(1)], roots);
  assert.equal(checked.filter((c) => c.billable).length, 2);
  assert.equal(billableBySource(checked).get(sid)!.length, 1);
});

test("a citation of a passage id the agent was never given is ignored", async () => {
  const draft: Draft = { mode: "llm", sentences: [{ text: "무언가.", cites: [{ pid: "P9", quote: "아무 문장이나 인용" }] }] };
  assert.deepEqual(await checkCitations(draft, [cand(0)], roots), []);
});

test("extractive answer covers both parts of a two-part question", () => {
  const draft = extractive("최소공배수는 어떻게 구하고 중간값이 넘치지 않게 하려면?", [cand(0), cand(1), cand(2)]);
  const used = draft.sentences.map((s) => s.text);
  assert.ok(used.includes(texts[0]!) && used.includes(texts[1]!));
  assert.ok(!used.includes(texts[2]!));
});

test("USD and base-unit conversion round-trips", () => {
  assert.equal(unitsToUsd(40_000n), "0.04");
  assert.equal(unitsToUsd(1_500_000n), "1.50");
  assert.equal(unitsToUsd(2_000_000n), "2.00");
  assert.equal(unitsToUsd(1n), "0.000001");
  for (const u of [1n, 10_000n, 40_000n, 1_234_567n, 20_000_000n]) assert.equal(usdToUnits(unitsToUsd(u)), u);
  assert.throws(() => usdToUnits("1.2345678"));
});

test("cart mandate has the documented shape and totals", () => {
  const token = { network: "sepolia", chainId: 11155111, symbol: "USDC", address: "0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238" as Hex, decimals: 6, protocol: "eip3009" };
  const cart = buildCartMandate({ cartId: "C1", paymentRequestId: "P1", merchantName: "Footnote", payTo: "0x000000000000000000000000000000000000dEaD", token, amountUnits: 40_000n, items: [{ label: "2 citations", amountUnits: 40_000n }], expiresAt: new Date("2030-01-01T00:00:00Z") }) as any;
  assert.equal(cart.contents.payment_request.method_data[0].supported_methods, "https://www.x402.org/");
  assert.equal(cart.contents.payment_request.method_data[0].data.x402Version, 2);
  assert.equal(cart.contents.payment_request.details.total.amount.currency, "USD");
  assert.equal(cart.contents.payment_request.details.total.amount.value, "0.04");
  assert.equal(cart.contents.cart_expiry, "2030-01-01T00:00:00Z");
  assert.equal(cart.merchant_authorization, undefined);
  assert.equal(find({ a: { b: [{ flow_id: "F" }] } }, ["flow_id"]), "F");
});

test("the agent refuses to sign typed data that does not match what it decided to pay", () => {
  const payer = "0x6C239E20153F7c3EE8E1a139511B25Ff4DcCbF28" as Hex;
  const payTo = "0xC4bd5E1A3ba54ADf2935024FD9707207CcEb9B03" as Hex;
  const token = { address: "0xe329da2033bf3a7b39f0750d1cf70f82f6601931" as Hex, chainId: 133, version: "1" };
  const now = 1_800_000_000;
  const eip3009 = [["from", "address"], ["to", "address"], ["value", "uint256"], ["validAfter", "uint256"], ["validBefore", "uint256"], ["nonce", "bytes32"]].map(([name, type]) => ({ name: name!, type: type! }));
  const good = { domain: { name: "t", version: "1", chainId: 133, verifyingContract: token.address }, types: { TransferWithAuthorization: eip3009 }, primaryType: "TransferWithAuthorization", message: { from: payer, to: payTo, value: "40000", validAfter: "0", validBefore: String(now + 600), nonce: `0x${"ab".repeat(32)}` } };
  const want = { payer, payTo, token, amount: 40_000n, tokenTotalRaw: 40_000n, maxFee: 10_000n, maxValiditySeconds: 3600, nowSeconds: now };
  const ok = assertSafeToSign(good, want);
  assert.equal(ok.value, 40_000n);
  assert.equal(ok.validBefore, now + 600);
  const withMsg = (m: Record<string, unknown>) => ({ ...good, message: { ...good.message, ...m } });
  assert.throws(() => assertSafeToSign(withMsg({ to: "0x000000000000000000000000000000000000dEaD" }), want), /payee differs/);
  assert.throws(() => assertSafeToSign(withMsg({ from: payTo }), want), /not this agent/);
  assert.throws(() => assertSafeToSign(withMsg({ value: "50000" }), want), /differs from token_total_raw/);
  assert.throws(() => assertSafeToSign(withMsg({ value: "60000" }), { ...want, tokenTotalRaw: 60_000n }), /exceeds what is owed/);
  assert.equal(assertSafeToSign(withMsg({ value: "45000" }), { ...want, tokenTotalRaw: 45_000n }).value, 45_000n); // a fee within the allowance
  assert.throws(() => assertSafeToSign(withMsg({ validBefore: String(now + 7200) }), want), /more than the allowed/);
  assert.throws(() => assertSafeToSign(withMsg({ validBefore: String(now - 1) }), want), /already expired/);
  assert.throws(() => assertSafeToSign(withMsg({ validAfter: String(now + 60) }), want), /not valid yet/);
  assert.throws(() => assertSafeToSign(withMsg({ nonce: "0x01" }), want), /nonce/);
  assert.throws(() => assertSafeToSign({ ...good, domain: { ...good.domain, verifyingContract: payTo } }, want), /token contract/);
  assert.throws(() => assertSafeToSign({ ...good, domain: { ...good.domain, chainId: 1 } }, want), /wrong chain/);
  assert.throws(() => assertSafeToSign({ ...good, domain: { ...good.domain, version: "2" } }, want), /token version/);
  assert.throws(() => assertSafeToSign({ ...good, primaryType: "PermitTransferFrom" }, want), /unexpected primaryType/);
  assert.throws(() => assertSafeToSign(withMsg({ value: "30000" }), { ...want, tokenTotalRaw: 30_000n }), /less than what is owed/);
  assert.throws(() => assertSafeToSign({ ...good, types: { TransferWithAuthorization: [...eip3009, { name: "extra", type: "address" }] } }, want), /EIP-3009 fields/);
  assert.throws(() => assertSafeToSign({ ...good, types: { TransferWithAuthorization: eip3009.map((f) => (f.name === "to" ? { name: "to", type: "bytes32" } : f)) } }, want), /EIP-3009 fields/);
});

test("the operator code covers name, payer and every recipient, also a missing one", async () => {
  const { operatorCode } = await import("../src/shared/operator.ts");
  const payer = "0x6C239E20153F7c3EE8E1a139511B25Ff4DcCbF28" as const;
  const a = { sourceId: `0x${"11".repeat(32)}`, payTo: "0xC4bd5E1A3ba54ADf2935024FD9707207CcEb9B03" } as const;
  const b = { sourceId: `0x${"22".repeat(32)}`, payTo: "0xf355C0E6499EecB48f230f7A44Fed3C839C6fc04" } as const;
  const code = operatorCode("Footnote", payer, [a, b]);
  assert.match(code, /^[0-9a-f]{20}$/, "80 bits");
  assert.equal(operatorCode("Footnote", payer, [b, a]), code, "order of sources does not matter");
  assert.equal(operatorCode("Footnote", payer.toLowerCase() as `0x${string}`, [a, b]), code, "letter case of addresses does not matter");
  assert.notEqual(operatorCode("Footnote ", payer, [a, b]), code);
  assert.notEqual(operatorCode("Footnote", a.payTo, [a, b]), code);
  assert.notEqual(operatorCode("Footnote", payer, [a, { ...b, payTo: a.payTo }]), code);
  assert.notEqual(operatorCode("Footnote", payer, [a]), code);
  assert.notEqual(operatorCode("Footnote", payer, [a, { sourceId: b.sourceId, payTo: undefined }]), code, "a trusted source missing from the ledger changes the code");
  assert.notEqual(operatorCode("Footnote", payer, [a, { sourceId: b.sourceId, payTo: undefined }]), operatorCode("Footnote", payer, [a]));
  // a name cannot be crafted to look like another layout of the fields
  assert.notEqual(operatorCode(`A","${payer.toLowerCase()}`, payer, []), operatorCode("A", payer, []));
});

test("repeats: a changed ending or a swapped word still counts; other words, or a few shared terms, do not", async () => {
  const { reproduces, strip } = await import("../src/shared/text.ts");
  const passage = "각 사건의 상태는 자기 주기마다 되풀이되므로, 전체 상태는 모든 주기의 최소공배수마다 똑같이 되풀이된다.";
  assert.equal(reproduces(passage, [passage]), true, "word for word");
  assert.equal(reproduces(passage, ["각 신호등의 상태는 자기 주기마다 되풀이되므로, 전체 상태는 모든 주기의 최소공배수마다 똑같이 되풀이됩니다."]), true, "one word swapped, polite ending");
  assert.equal(reproduces(passage, ["각 사건의  상태는 자기주기마다 되풀이되므로 전체 상태는 모든 주기의 최소공배수마다 똑같이 되풀이된다"]), true, "spacing and punctuation");
  assert.equal(reproduces(passage, ["전체 상태는 모든 주기의 최소공배수마다 똑같이 되풀이된다는 점만 기억하면 충분합니다."]), true, "one clause copied, the rest framing");
  assert.equal(reproduces(passage, ["각 사건의 상태는 자기 주기마다 되풀이되므로,", "전체 상태는 모든 주기의 최소공배수마다 똑같이 되풀이된다."]), true, "split over two sentences");
  assert.equal(reproduces(passage, ["그래서 여러 주기를 함께 볼 때는 가장 작은 공통 배수 하나만 살펴보면 됩니다."]), false, "the same idea in other words");
  assert.equal(reproduces(passage, ["오늘 날씨가 맑다.", "최소공배수는 두 수의 곱을 최대공약수로 나눈 값이다."]), false, "the same topic");
  // a short passage that only shares its terms with a sentence saying something else
  assert.equal(reproduces("최소공배수는 최대공약수로부터 구한다.", ["최소공배수는 두 수의 곱을 최대공약수로 나누어 구한다."]), false);
  assert.equal(reproduces("최소공배수는 최대공약수로부터 구한다.", ["먼저, 최소공배수는 최대공약수로부터 구한다."]), true, "but word for word it is found");
  // the floors: 20 characters, and 12 once spaces and punctuation are gone
  const nineteen = "가나다라마바사아자차카타파하거너더러머";
  assert.equal(nineteen.length, 19);
  assert.equal(reproduces(nineteen, [nineteen]), false, "under 20 characters is not looked for");
  assert.equal(reproduces(`${nineteen}버`, [`${nineteen}버`]), true);
  assert.equal(reproduces("a[i][j] = a[i-1][j] + a[i][j-1];", ["a[i][j] = a[i-1][j] + a[i][j-1];"]), false, "a line that is almost all symbols is not looked for, on either side");
  // a sentence taken from the middle of a long passage
  const long = "유클리드 호제법은 두 수의 최대공약수를 구하는 방법이다. 큰 수를 작은 수로 나눈 나머지를 구하고, 작은 수와 그 나머지에 대해 같은 일을 되풀이한다. 나머지가 0이 되면 그때의 작은 수가 최대공약수다.";
  assert.equal(reproduces(long, ["큰 수를 작은 수로 나눈 나머지를 구하고, 작은 수와 그 나머지에 대해 같은 일을 되풀이한다."]), true);
  assert.equal(reproduces("Signed integer overflow is undefined behaviour in C++ and must be avoided.", ["signed integer overflow is undefined behavior in C++, and must be avoided"]), true, "English, spelling variant");
  // letter forms and invisible characters do not hide a copy
  const hidden = [...passage].map((ch, i) => (i % 2 ? `${ch}\u200b` : ch)).join("");
  assert.equal(reproduces(passage, [hidden]), true, "zero-width characters between letters");
  assert.equal(reproduces("변수는 long long으로 선언하는 편이 안전하다고 본다", ["변수는 ｌｏｎｇ ｌｏｎｇ으로 선언하는 편이 안전하다고 본다"]), true, "full-width letters");
  assert.equal(strip("가 나-다\u200b（ｌ）"), "가나다l");
});

test("only what is paid for is published", async () => {
  const { publishable } = await import("../src/payer/verify.ts");
  const { reproduces } = await import("../src/shared/text.ts");
  const src = `0x${"aa".repeat(32)}` as const;
  const passage = (index: number, text: string) => ({ sourceId: src, index, publisher: "Pub", text });
  const p1 = passage(1, "최소공배수를 누적하는 변수는 long long으로 선언하는 편이 안전하다");
  const p2 = passage(2, "부호 있는 정수의 오버플로는 정의되지 않은 동작이다");
  const p3 = passage(3, "나눗셈을 먼저 하면 중간값이 결과보다 커지지 않는다는 점을 이용한다");
  const p4 = passage(4, "곱셈이 먼저 계산되어 결과가 범위 안에 있어도 중간값이 넘칠 수 있다");
  const served = [p1, p2, p3, p4];
  const chk = (p: { index: number; text: string }, sentence: number, billable: boolean, quote = "q") => ({ pid: `P${p.index}`, slug: "s", publisher: "Pub", sourceId: src, index: p.index, url: "u", passage: p.text, quote, sentence, proofOk: true, quoteOk: true, supportOk: billable, supportBy: "test", billable }) as any;
  const draft = {
    mode: "llm" as const,
    sentences: [
      { text: "누적 변수는 long long으로 두는 것이 좋습니다.", cites: [{ pid: "P1", quote: "q" }] }, // 0: held up
      { text: "정수 오버플로는 항상 예외를 던집니다.", cites: [{ pid: "P2", quote: "q" }] }, // 1: its only citation failed
      { text: "나눗셈을 먼저 하면 중간값이 결과보다 커지지 않는다는 점을 이용합니다.", cites: [] }, // 2: repeats P3, uncited
      { text: "정리하면 자료형과 계산 순서를 함께 봐야 합니다.", cites: [] }, // 3: nobody's text
      { text: "두 가지 모두 중요합니다.", cites: [{ pid: "P1", quote: "q" }, { pid: "P1", quote: "made up" }, { pid: "P2", quote: "q" }] }, // 4: one of three held up
      { text: "곱셈이 먼저 계산되어 결과가 범위 안에 있어도 중간값이 넘칠 수 있습니다.", cites: [{ pid: "P1", quote: "q" }] }, // 5: cites P1 (fine) but repeats P4, unpaid
    ],
  };
  const checked = [chk(p1, 0, true), chk(p2, 1, false), chk(p1, 4, true), chk(p1, 4, false, "made up"), chk(p2, 4, false), chk(p1, 5, true)];
  const out = publishable(draft, checked, served);
  assert.deepEqual(out.sentences.map((s) => s.text), [draft.sentences[0]!.text, draft.sentences[3]!.text, draft.sentences[4]!.text]);
  assert.deepEqual(out.sentences[2]!.cites, [{ pid: "P1", quote: "q" }], "a kept sentence carries only the citation that held up, not another quote of the same passage");
  assert.deepEqual(out.citations.map((c) => [c.pid, c.sentence]), [["P1", 0], ["P1", 2]], "citations point at the published sentences");
  assert.ok(out.citations.every((c) => c.billable));
  assert.deepEqual(out.leftOut.map((l) => l.reason.replace(/ of Pub.*/, "")), ["none of its citations held up", "it repeats passage #3", "it repeats passage #4"]);
  // what is kept of a left-out sentence never carries a publisher's wording
  assert.equal(out.leftOut[0]!.text, draft.sentences[1]!.text, "its own words: shown");
  assert.equal(out.leftOut[1]!.text, undefined, "a copy of an unpaid passage: not shown");
  assert.equal(out.leftOut[2]!.text, undefined);
  assert.ok(!JSON.stringify(out.leftOut).includes(p3.text.slice(0, 12)) && !JSON.stringify(out.leftOut).includes("passage\""), "no passage text among what is stored");
  // the claim itself: what is published repeats no served passage that is not paid
  const paidTexts = new Set(out.citations.map((c) => c.passage));
  for (const p of served) if (!paidTexts.has(p.text)) assert.equal(reproduces(p.text, out.sentences.map((s) => s.text)), false, `passage #${p.index}`);

  // the same repeated sentence is fine once its passage is paid for
  const paid = publishable({ ...draft, sentences: [{ text: draft.sentences[2]!.text, cites: [{ pid: "P3", quote: "q" }] }] }, [chk(p3, 0, true)], served);
  assert.equal(paid.sentences.length, 1);
  assert.equal(paid.leftOut.length, 0);

  // leaving one sentence out can make another unpaid: A pays for P1 but repeats unpaid P4; B repeats P1 and relied on A's payment
  const chain = {
    mode: "llm" as const,
    sentences: [
      { text: "곱셈이 먼저 계산되어 결과가 범위 안에 있어도 중간값이 넘칠 수 있다.", cites: [{ pid: "P1", quote: "q" }] },
      { text: "최소공배수를 누적하는 변수는 long long으로 선언하는 편이 안전합니다.", cites: [] },
    ],
  };
  const two = publishable(chain, [chk(p1, 0, true)], served);
  assert.deepEqual(two.sentences, [], "the second sentence goes too, in a second pass");
  assert.deepEqual(two.leftOut.map((l) => l.reason.replace(/ of Pub.*/, "")), ["it repeats passage #4", "it repeats passage #1"]);

  // a passage split over two sentences, each too short to be caught alone
  const split = publishable({ mode: "llm" as const, sentences: [{ text: "부호 있는 정수의 오버플로는", cites: [] }, { text: "정의되지 않은 동작이다.", cites: [] }] }, [], served);
  assert.ok(split.sentences.length < 2, "at least one half is left out");
  assert.equal(reproduces(p2.text, split.sentences.map((s) => s.text)), false);
});
