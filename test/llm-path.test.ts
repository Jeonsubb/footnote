// Exercises the model-backed path with a stubbed Anthropic API, so the JSON handling and the
// "all judges must agree" rule are tested without a key or network.
import { test } from "node:test";
import assert from "node:assert/strict";
import type { Hex } from "viem";

process.env.ANTHROPIC_API_KEY = "test-key";
const { buildTree, leafOf, proofFor, sourceIdOf } = await import("../src/shared/merkle.ts");
const { textHash } = await import("../src/shared/text.ts");
const { draftAnswer } = await import("../src/payer/generate.ts");
const { checkCitations } = await import("../src/payer/verify.ts");

const sid = sourceIdOf("blog");
const texts = ["나눗셈을 먼저 하면 중간값이 최종 결과보다 커지지 않는다.", "int의 최댓값은 2,147,483,647이다."];
const tree = buildTree(texts.map((t, i) => leafOf(sid, i, textHash(t))));
const roots = new Map<Hex, Hex>([[sid, tree.root]]);
const candidates = texts.map((text, i) => ({ pid: `P${i + 1}`, slug: "blog", publisher: "Blog", sourceId: sid, index: i, doc: "d", url: "https://x", text, proof: proofFor(tree, i), score: 1, pricePerCitation: 10_000n }));

let judgeVerdicts: Record<string, boolean[]> = {};
const calls: { model: string; system: string }[] = [];
const realFetch = globalThis.fetch;
globalThis.fetch = (async (url: string | URL, init?: RequestInit) => {
  const u = String(url);
  if (!u.startsWith("https://api.anthropic.com/")) return realFetch(url as never, init);
  const reply = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
  if (u.includes("/models")) return reply({ data: [{ id: "claude-sonnet-test" }, { id: "claude-haiku-test" }] });
  const req = JSON.parse(String(init?.body)) as { model: string; system: string };
  calls.push({ model: req.model, system: req.system });
  if (req.system.startsWith("You check citations")) {
    const v = judgeVerdicts[req.model] ?? [true, true];
    return reply({ content: [{ type: "text", text: JSON.stringify(v.map((supported, i) => ({ n: i + 1, supported, reason: "stub" }))) }] });
  }
  const answer = { sentences: [{ text: "나눗셈을 먼저 하면 넘치지 않는다.", cites: [{ p: "P1", quote: "나눗셈을 먼저 하면 중간값이" }] }, { text: "int는 약 21억까지 담는다.", cites: [{ p: "P2", quote: "int의 최댓값은 2,147,483,647" }] }] };
  // prose, a bracketed passage id and a code fence around the JSON, as real replies sometimes have
  return reply({ content: [{ type: "text", text: "[P1] is the relevant passage. Here is the JSON:\n```json\n" + JSON.stringify(answer) + "\n```\nDone." }] });
}) as typeof fetch;

test("model answer is parsed even when wrapped in prose and a code fence", async () => {
  const draft = await draftAnswer("오버플로를 피하려면?", candidates);
  assert.equal(draft.mode, "llm");
  assert.equal(draft.model, "claude-sonnet-test");
  assert.equal(draft.sentences.length, 2);
  assert.equal(draft.sentences[0]!.cites[0]!.pid, "P1");
});

test("a citation is billable only when every judge model agrees", async () => {
  const draft = await draftAnswer("오버플로를 피하려면?", candidates);
  judgeVerdicts = { "claude-haiku-test": [true, true], "claude-sonnet-test": [true, false] };
  const checked = await checkCitations(draft, candidates, roots);
  assert.deepEqual(checked.map((c) => c.billable), [true, false]);
  assert.match(checked[0]!.supportBy, /judges agree: claude-haiku-test \+ claude-sonnet-test/);
  assert.equal(checked[1]!.reason, "passage does not support the sentence");
  assert.ok(calls.some((c) => c.model === "claude-haiku-test") && calls.some((c) => c.model === "claude-sonnet-test"));
});
