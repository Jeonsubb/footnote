import { test } from "node:test";
import assert from "node:assert/strict";
import { canonical, overlap, quoteInPassage, splitDocument, textHash, toPassages } from "../src/shared/text.ts";
import { buildTree, leafOf, proofFor, sourceIdOf, verifyProof } from "../src/shared/merkle.ts";

test("canonical collapses whitespace and normalises unicode", () => {
  assert.equal(canonical("  a\n\n b\t c  "), "a b c");
  assert.equal(canonical("\u1100\u1161"), "\uac00");
  assert.equal(textHash("a  b"), textHash("a b"));
});

test("splitDocument keeps code blocks whole, drops headings and very short fragments", () => {
  const md = ["# 제목은 내용이 아니다", "", "첫 번째 문장은 충분히 길게 쓴다. 두 번째 문장도 충분히 길게 쓴다! 짧다.", "", "```c", "int a = 1;", "int b = 2;", "```", "", "- 목록 항목은 한 줄씩 따로 센다."].join("\n");
  assert.deepEqual(splitDocument(md), ["첫 번째 문장은 충분히 길게 쓴다.", "두 번째 문장도 충분히 길게 쓴다!", "int a = 1; int b = 2;", "목록 항목은 한 줄씩 따로 센다."]);
});

test("quote must appear verbatim in the passage", () => {
  const passage = "최소공배수는 두 자연수의 곱을 최대공약수로 나눈 값이다.";
  assert.ok(quoteInPassage("두 자연수의 곱을  최대공약수로 나눈", passage));
  assert.ok(!quoteInPassage("두 자연수의 합을 최대공약수로 나눈", passage));
  assert.ok(!quoteInPassage("", passage));
});

test("overlap is high for a paraphrase and low for an unrelated sentence", () => {
  const p = "유클리드 호제법은 나머지 연산을 반복해 최대공약수를 구한다.";
  assert.ok(overlap("최대공약수는 유클리드 호제법으로 구한다", p) > 0.5);
  assert.ok(overlap("스프링 트랜잭션 전파 속성", p) < 0.2);
});

test("every passage proves against the root, and a changed text does not", () => {
  const sid = sourceIdOf("blog-a");
  const md = "하나의 문장이 여기에 있다. 다른 문장도 여기에 있다. 세 번째 문장까지 있다. 네 번째. 다섯 번째 문장은 홀수 개를 만든다.";
  const passages = toPassages("post", "https://example.com/post", md, 0);
  assert.ok(passages.length >= 4);
  const leaves = passages.map((p) => leafOf(sid, p.index, p.textHash));
  const tree = buildTree(leaves);
  passages.forEach((p, i) => {
    assert.ok(verifyProof(proofFor(tree, i), tree.root, leaves[i]!), `passage ${i}`);
  });
  const forged = leafOf(sid, 0, textHash("없는 문장"));
  assert.ok(!verifyProof(proofFor(tree, 0), tree.root, forged));
  const wrongIndex = leafOf(sid, 1, passages[0]!.textHash);
  assert.ok(!verifyProof(proofFor(tree, 0), tree.root, wrongIndex));
});

test("single-leaf tree has an empty proof", () => {
  const leaf = leafOf(sourceIdOf("x"), 0, textHash("only one passage here"));
  const tree = buildTree([leaf]);
  assert.equal(tree.root, leaf);
  assert.deepEqual(proofFor(tree, 0), []);
  assert.ok(verifyProof([], tree.root, leaf));
});
