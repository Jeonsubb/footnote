// Evaluation: case building helpers, scoring and the Wilson interval (no network).
import { test } from "node:test";
import assert from "node:assert/strict";
import { bestQuote, changeNumber, rng, shuffle } from "../scripts/eval-build.ts";
import { render, score, wilson, type CaseResult } from "../scripts/eval.ts";
import { quoteInPassage } from "../src/shared/text.ts";

const close = (a: number, b: number, eps = 1e-4) => assert.ok(Math.abs(a - b) < eps, `${a} vs ${b}`);

test("Wilson interval matches known values", () => {
  const a = wilson(0, 100);
  close(a.rate, 0);
  close(a.low, 0);
  close(a.high, 0.037); // the "rule of three"-like upper bound for 0 of 100
  const b = wilson(5, 100);
  close(b.low, 0.02154, 1e-4);
  close(b.high, 0.11175, 1e-4);
  const c = wilson(50, 100);
  close(c.low, 0.40383, 1e-4);
  close(c.high, 0.59617, 1e-4);
  assert.deepEqual(wilson(0, 0), { rate: 0, low: 0, high: 1 });
});

const r = (id: string, type: CaseResult["type"], billable: boolean, over: Partial<CaseResult> = {}): CaseResult => ({ id, type, kind: "text", expect: type === "positive" ? "charge" : "no-charge", proofOk: true, quoteOk: true, supportOk: billable, billable, supportBy: "judges agree: a + b", ...over });

test("score counts false charges among negatives and missed payments among positives", () => {
  const s = score([r("p1", "positive", true), r("p2", "positive", false), r("n1", "other-passage", true), r("n2", "unrelated", false), r("n3", "changed-number", false), r("n4", "changed-number", false, { quoteOk: false, supportBy: "" })]);
  assert.equal(s.n, 6);
  assert.equal(s.positives, 2);
  assert.equal(s.negatives, 4);
  assert.deepEqual([s.falseCharge.k, s.falseCharge.n], [1, 4]);
  assert.deepEqual([s.missedPayment.k, s.missedPayment.n], [1, 2]);
  assert.deepEqual(s.byType["changed-number"], { n: 2, charged: 0, proof: 2, quote: 1, support: 0, stoppedBy: { proof: 0, quote: 1, support: 1 } });
  assert.deepEqual(s.byType["other-passage"]!.stoppedBy, { proof: 0, quote: 0, support: 0 });
  assert.equal(s.byKind.text!.falseCharge.k, 1);
  assert.deepEqual(s.wrong.map((w) => w.id).sort(), ["n1", "p2"]);
  assert.equal(s.decidedBy["judges agree: a + b"], 5);
  assert.equal(s.decidedBy["(not asked: proof or quote failed)"], 1);
  const md = render(s, { date: "2026-12-04", caseFile: "x.json", builtAt: "2026-12-04T00:00:00Z", writer: "w", models: "a + b", seconds: 3 }, new Map());
  assert.match(md, /False-charge rate \(negatives charged\): \*\*25\.0%\*\* \(1 of 4; 95% CI/);
  assert.match(md, /Judges \(exact model ids\): a \+ b/);
  assert.match(md, /\| 1 \| 1 \|\n/); // changed-number row: stopped by check 2 once and check 3 once
  assert.match(md, /Missed-payment rate \(positives not charged\): \*\*50\.0%\*\* \(1 of 2/);
});

test("the seeded generator is deterministic", () => {
  const a = shuffle([1, 2, 3, 4, 5, 6, 7, 8], rng(42));
  const b = shuffle([1, 2, 3, 4, 5, 6, 7, 8], rng(42));
  assert.deepEqual(a, b);
  assert.notDeepEqual(shuffle([1, 2, 3, 4, 5, 6, 7, 8], rng(43)), a);
});

test("changeNumber changes exactly one number and keeps thousands separators", () => {
  const t = "int의 최댓값은 2,147,483,647이라서 주기 몇 개만 누적해도 넘칠 수 있다.";
  const a = changeNumber(t, 0, 0)!;
  assert.equal(a.from, "2,147,483,647");
  assert.equal(a.to, "2,147,483,648");
  assert.equal(a.text, "int의 최댓값은 2,147,483,648이라서 주기 몇 개만 누적해도 넘칠 수 있다.");
  const b = changeNumber("반복 횟수는 자릿수의 5배를 넘지 않는다.", 0, 1)!;
  assert.equal(b.text, "반복 횟수는 자릿수의 10배를 넘지 않는다.");
  assert.equal(changeNumber("숫자가 없는 문장이다.", 0, 0), null);
  const c = changeNumber("C++17부터 3개의 함수가 있다.", 1, 0)!;
  assert.equal(c.text, "C++17부터 4개의 함수가 있다.");
});

test("bestQuote is copied word for word, 10 to 40 characters, and avoids a given span", () => {
  const passage = "int의 최댓값은 2,147,483,647이라서 주기 몇 개만 누적해도 넘칠 수 있다.";
  const q = bestQuote(passage, "주기를 누적하면 넘칠 수 있다")!;
  assert.ok(quoteInPassage(q, passage));
  assert.ok(q.length >= 10 && q.length <= 40);
  assert.match(q, /넘칠/);
  const start = passage.indexOf("2,147");
  const avoid = { start, end: start + "2,147,483,647".length };
  const q2 = bestQuote(passage, "int의 최댓값은 2,147,483,648", [avoid])!;
  assert.ok(!q2.includes("2,147"));
  assert.ok(quoteInPassage(q2, passage));
  assert.equal(bestQuote("짧다.", "짧다"), null);
});
