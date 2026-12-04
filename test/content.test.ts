// Content beyond prose (design 004 B) and the publisher CLI (C2). No network, no chain.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { clock, kindOfFile, numbersBacked, numbersIn, parseCsv, parseCues, passageHash, quoteMatches, rowNumbers, safeLabel, splitCLike, splitCsv, splitPython, splitTranscript, toKindPassages, unbackedNumbers, usesRow } from "../src/shared/content.ts";
import { kindsOf, loadCorpus, loadCorpusDir } from "../src/shared/corpus.ts";
import { leafOf, proofFor, verifyProof } from "../src/shared/merkle.ts";
import { canonical, textHash, toPassages } from "../src/shared/text.ts";
import { keccak256, stringToBytes } from "viem";
import { euclidSteps, fibonacci, rows } from "../scripts/gen-euclid-steps.ts";
import { buildSummary, docNameFor, htmlToMarkdown, isFeed, mainHtml, main as cli, pageTitle, parseFeed, slugify, units } from "../scripts/publisher.ts";

// ------------------------------------------------------------------ registered sources stay the same

/** Roots registered on HSK Chain (testnet and mainnet) before other kinds of content existed. */
const PINNED: Record<string, { count: number; root: string }> = {
  "jeonsubb-blog": { count: 15, root: "0x0fdf71bdea01312c375dde21285160676d1da6d0d054f82c6ca84e05a8430795" },
  "algo-notes": { count: 19, root: "0xc5e1a0a05fea526701cb23c0c106e467b0581761441e1eb5b680d3ef505098c0" },
  "cpp-pitfalls": { count: 15, root: "0x35a9f0d3c59d2fdb6b8af6619f438cbc7b539bc7ce5823a9b995087c3e5420ac" },
};

test("the three registered sources give exactly the roots on the ledger", () => {
  for (const [slug, want] of Object.entries(PINNED)) {
    const c = loadCorpus(slug);
    assert.equal(c.passages.length, want.count, slug);
    assert.equal(c.root, want.root, slug);
    assert.ok(c.passages.every((p) => p.kind === "text" && p.loc === undefined), `${slug}: markdown passages are text without a locator`);
    assert.deepEqual(kindsOf(c), ["text"]);
  }
});

test("markdown through toKindPassages is exactly toPassages plus kind", () => {
  const md = "# 제목\n\n첫 문장은 충분히 길다. 두 번째 문장도 충분히 길다.\n\n```c\nint gcd(int a, int b);\n```\n";
  const a = toPassages("d", "u", md, 3);
  const b = toKindPassages("text", "d", "u", md, 3);
  assert.deepEqual(b.map(({ kind, ...rest }) => rest), a);
  assert.ok(b.every((p) => p.kind === "text"));
});

test("file kinds by extension; source.json and raw text are not content", () => {
  assert.equal(kindOfFile("post.md"), "text");
  for (const f of ["a.c", "a.cc", "a.cpp", "a.h", "a.hpp", "A.java", "a.js", "a.ts", "a.py", "a.go", "a.rs"]) assert.equal(kindOfFile(f), "code", f);
  assert.equal(kindOfFile("talk.vtt"), "transcript");
  assert.equal(kindOfFile("talk.SRT"), "transcript");
  assert.equal(kindOfFile("table.csv"), "data");
  for (const f of ["source.json", "gcd-lcm.raw.txt", "notes.txt", "page.html", "README"]) assert.equal(kindOfFile(f), undefined, f);
});

// --------------------------------------------------------------------------------------------- code

test("C-like code: a block ends at a blank line outside braces; braces in strings and comments do not count", () => {
  const src = [
    "#include <vector>", // 1
    "", // 2
    "// gcd by Euclid", // 3
    "int gcd(int a, int b) {", // 4
    '  const char* s = "}{ not a brace";', // 5
    "", // 6 blank inside the function: no split
    "  /* a } in a comment", // 7
    "", // 8 blank inside a block comment: no split
    "  } still a comment */", // 9
    "  char c = '}';", // 10
    "  return b == 0 ? a : gcd(b, a % b);", // 11
    "}", // 12
    "", // 13
    "", // 14
    "int twice(int x) { return 2 * x; }", // 15
  ].join("\n");
  const pieces = splitCLike(src);
  assert.deepEqual(pieces.map((p) => p.loc), ["line 1", "lines 3-12", "line 15"]);
  assert.ok(pieces[1]!.text.startsWith("// gcd by Euclid int gcd(int a, int b) {"));
  assert.ok(pieces[1]!.text.endsWith("return b == 0 ? a : gcd(b, a % b); }"));
});

test("Python: blocks start at top-level def, class or decorator; blank lines inside a definition stay", () => {
  const src = ["import math, os", "", "@cache", "def gcd(a, b):", "    if b == 0:", "", "        return a", "    return gcd(b, a % b)", "class Pair:", "    pass", "", "", "print(gcd(12, 18))"].join("\n");
  const pieces = splitPython(src);
  assert.deepEqual(pieces.map((p) => p.loc), ["line 1", "lines 3-8", "lines 9-10", "line 13"]);
  assert.ok(pieces[1]!.text.startsWith("@cache def gcd(a, b):"));
});

test("cpp-snippets sample: one passage per function, with line locators", () => {
  const c = loadCorpus("cpp-snippets");
  assert.deepEqual(kindsOf(c), ["code"]);
  const lcm = c.passages.find((p) => p.text.includes("long long lcm_ll"))!;
  assert.equal(lcm.doc, "gcd_lcm");
  assert.match(lcm.loc!, /^lines \d+-\d+$/);
  assert.ok(lcm.text.includes("return a / gcd_ll(a, b) * b;"));
  assert.ok(!lcm.text.includes("lcm_all"), "the next function is its own passage");
});

// -------------------------------------------------------------------------------------- transcripts

const VTT = `WEBVTT
Kind: captions

NOTE this block is not a cue

1
00:00:00.000 --> 00:00:04.500 align:start
<v Lecturer>Euclid's algorithm replaces the larger number</v>

2
00:00:04.500 --> 00:00:08.000
with the remainder,

3
00:00:08.000 --> 00:00:12.250
<c.yellow>until the remainder is zero.</c>

00:12.250 --> 01:01:05.900
A cue with no id &amp; a short clock that runs on and on

00:01:05.900 --> 00:01:10.000
second line one
second line two

00:01:10.000 --> 00:01:15.000
still going

00:01:15.000 --> 00:01:19.000
and the third cue closes it
`;

test("WebVTT cues: header and NOTE skipped, markup removed, optional hours, multi-line cue text", () => {
  const cues = parseCues(VTT);
  assert.equal(cues.length, 7);
  assert.equal(cues[0]!.text, "Euclid's algorithm replaces the larger number");
  assert.equal(cues[2]!.text, "until the remainder is zero.");
  assert.equal(cues[3]!.start, 12.25);
  assert.equal(cues[3]!.end, 3665.9);
  assert.equal(cues[3]!.text, "A cue with no id & a short clock that runs on and on");
  assert.equal(cues[4]!.text, "second line one second line two");
});

test("transcript segments end at a sentence end, at most three cues, located mm:ss-mm:ss", () => {
  const segs = splitTranscript(VTT);
  assert.deepEqual(segs.map((s) => s.loc), ["00:00-00:12", "00:12-01:15", "01:15-01:19"]);
  assert.equal(segs[0]!.text, "Euclid's algorithm replaces the larger number with the remainder, until the remainder is zero.");
  assert.equal(clock(3725.9), "62:05");
});

test("SubRip uses commas in times and works the same", () => {
  const srt = "1\n00:00:01,000 --> 00:00:03,000\n최대공약수는 유클리드 호제법으로 구한다.\n\n2\n00:00:03,000 --> 00:00:06,500\n최소공배수는 먼저 나누고 곱한다.\n";
  const segs = splitTranscript(srt);
  assert.deepEqual(segs, [
    { text: "최대공약수는 유클리드 호제법으로 구한다.", loc: "00:01-00:03" },
    { text: "최소공배수는 먼저 나누고 곱한다.", loc: "00:03-00:06" },
  ]);
});

test("algo-lecture sample: transcript passages with time locators", () => {
  const c = loadCorpus("algo-lecture");
  assert.deepEqual(kindsOf(c), ["transcript"]);
  assert.ok(c.passages.length >= 20);
  assert.ok(c.passages.every((p) => /^\d{2}:\d{2}-\d{2}:\d{2}$/.test(p.loc!)));
  assert.ok(c.passages.some((p) => p.text.includes("라메의 정리")));
  assert.ok(!c.passages.some((p) => p.text.includes("<v")), "speaker tags are removed");
});

// --------------------------------------------------------------------------------------------- data

test("CSV: quoted fields hold commas, quotes and line breaks", () => {
  const rows2 = parseCsv('a,b,c\r\n1,"x, y","say ""hi"""\n2,"two\nlines",\n\n');
  assert.deepEqual(rows2, [["a", "b", "c"], ["1", "x, y", 'say "hi"'], ["2", "two\nlines", ""]]);
});

test("CSV rows become 'col: value' passages; empty cells are left out; locator counts data rows", () => {
  const pieces = splitCsv("n,a,b,note\n10,89,55,\n11,144,89,worst case\n");
  assert.deepEqual(pieces, [
    { text: "n: 10; a: 89; b: 55", loc: "row 1" },
    { text: "n: 11; a: 144; b: 89; note: worst case", loc: "row 2" },
  ]);
});

test("euclid-steps sample is exactly what the generator computes", () => {
  const csv = readFileSync(join(import.meta.dirname, "../data/sources/euclid-steps/fibonacci-steps.csv"), "utf8");
  const want = [["n", "a", "b", "euclid_steps", "digits_of_b", "lame_bound"], ...rows(2, 40)].map((r) => r.join(",")).join("\n") + "\n";
  assert.equal(csv, want);
  assert.equal(fibonacci(10), 55n);
  assert.equal(euclidSteps(89n, 55n), 9);
  assert.equal(euclidSteps(1071n, 1029n), 3);
  const c = loadCorpus("euclid-steps");
  assert.equal(c.passages.length, 39);
  assert.equal(c.passages[8]!.text, "n: 10; a: 89; b: 55; euclid_steps: 9; digits_of_b: 2; lame_bound: 10");
  assert.equal(c.passages[8]!.loc, "row 9");
});

test("every passage of every source proves against its root", () => {
  for (const slug of ["algo-lecture", "cpp-snippets", "euclid-steps"]) {
    const c = loadCorpus(slug);
    assert.equal(loadCorpus(slug).root, c.root, `${slug} is deterministic`);
    c.passages.forEach((p, i) => {
      assert.equal(p.textHash, passageHash(p.kind, p.text));
      assert.notEqual(p.textHash, textHash(p.text), "the kind is in the hash");
      assert.ok(verifyProof(proofFor(c.tree, i), c.root, leafOf(c.sourceId, p.index, p.textHash)), `${slug} #${i}`);
    });
  }
});

// ------------------------------------------------------------------------------------- check 2 by kind

test("quoteMatches: text and transcript are word for word after canonicalisation, at least 8 characters", () => {
  const p = "최소공배수는 두 자연수의 곱을 최대공약수로 나눈 값이다.";
  for (const kind of ["text", "transcript", undefined] as const) {
    assert.ok(quoteMatches(kind, "두 자연수의 곱을\n 최대공약수로", p));
    assert.ok(!quoteMatches(kind, "두 자연수의 합을 최대공약수로", p));
    assert.ok(!quoteMatches(kind, "최소공배수", p), "under 8 characters");
    assert.ok(!quoteMatches(kind, "두자연수의곱을최대공약수로", p), "spaces matter in prose");
  }
});

test("quoteMatches: code ignores all whitespace but not a changed token", () => {
  const p = "long long lcm_ll(long long a, long long b) { if (a == 0 || b == 0) return 0; return a / gcd_ll(a, b) * b; }";
  assert.ok(quoteMatches("code", "return a / gcd_ll(a, b) * b;", p));
  assert.ok(quoteMatches("code", "return a/gcd_ll(a,b)*b;", p), "other spacing");
  assert.ok(quoteMatches("code", "if (a == 0 || b == 0)\n    return 0;", p), "line breaks");
  assert.ok(!quoteMatches("code", "return a * b / gcd_ll(a, b);", p), "the overflowing order is not in the passage");
  assert.ok(!quoteMatches("code", "  a / b  ", p), "fewer than 8 non-space characters");
});

test("quoteMatches: data is word for word", () => {
  const p = "n: 10; a: 89; b: 55; euclid_steps: 9; digits_of_b: 2; lame_bound: 10";
  assert.ok(quoteMatches("data", "a: 89; b: 55; euclid_steps: 9", p));
  assert.ok(!quoteMatches("data", "a: 89; b: 55; euclid_steps: 8", p));
});

// ------------------------------------------------------------------------------------ numbers in data

test("numbersIn: thousands separators, decimals as written, Korean particles attached", () => {
  assert.deepEqual(numbersIn("1,234명"), ["1234"]);
  assert.deepEqual(numbersIn("3.5배"), ["3.5"]);
  assert.deepEqual(numbersIn("5배, 12회"), ["5", "12"]);
  assert.deepEqual(numbersIn("int의 최댓값은 2,147,483,647입니다."), ["2147483647"]);
  assert.deepEqual(numbersIn("3.0과 3.50과 04"), ["3.0", "3.50", "04"], "kept as written");
  assert.deepEqual(numbersIn("a=89, b=55"), ["89", "55"]);
  assert.deepEqual(numbersIn("1,2,3"), ["1", "2", "3"], "a list, not thousands");
  assert.deepEqual(numbersIn("144, 233일 때"), ["144", "233"]);
  assert.deepEqual(numbersIn("１２개"), ["12"], "full-width digits");
  assert.deepEqual(numbersIn("-3과 +7"), ["3", "7"], "signs are not part of a number");
  assert.deepEqual(numbersIn("int64_t와 utf8, x86에서도 7"), ["7"], "digits inside identifiers");
  assert.deepEqual(numbersIn("v1.2 버전"), []);
  assert.deepEqual(numbersIn("C++17부터"), ["17"]);
});

test("numbersIn on a sentence: footnote markers and list ordinals are not numbers", () => {
  const S = { sentence: true };
  assert.deepEqual(numbersIn("반복은 9번이다.1", S), ["9"], "a digit right after the final punctuation");
  assert.deepEqual(numbersIn("반복은 9번이다. 12", S), ["9"]);
  assert.deepEqual(numbersIn("반복은 9번이다¹²", S), ["9"], "superscripts");
  assert.deepEqual(numbersIn("반복은 9번이다.[1]", S), ["9"]);
  assert.deepEqual(numbersIn("반복은 9번이다 [P3].", S), ["9"]);
  assert.deepEqual(numbersIn("P12에 따르면 9번", S), ["9"], "passage ids");
  assert.deepEqual(numbersIn("1. 89와 55는 9번 나눈다.", S), ["89", "55", "9"], "an ordinal at the start");
  assert.deepEqual(numbersIn("값은 10.5", S), ["10.5"], "a decimal at the end is a number, not a marker");
  assert.deepEqual(numbersIn("2026. 12. 4. 기준", S), ["2026", "12", "4"], "a date is not a list");
  assert.deepEqual(numbersIn("반복은 9번이다. 1", {}), ["9", "1"], "the passage side keeps every number");
});

test("numbersBacked: every number the sentence states is in a cited row", () => {
  const rows3 = ["n: 10; a: 89; b: 55; euclid_steps: 9; digits_of_b: 2; lame_bound: 10", "n: 11; a: 144; b: 89; euclid_steps: 10; digits_of_b: 2; lame_bound: 10"];
  assert.ok(numbersBacked("89와 55에 유클리드 호제법을 쓰면 9번 나눈다.", rows3));
  assert.ok(numbersBacked("144와 89는 10번 걸려 상한 10에 닿는다.", rows3), "numbers spread over two cited rows");
  assert.ok(numbersBacked("연속한 피보나치 수가 최악의 경우다.", rows3), "no numbers, nothing to back");
  assert.ok(!numbersBacked("89와 55에 유클리드 호제법을 쓰면 8번 나눈다.", rows3));
  assert.deepEqual(unbackedNumbers("89와 55는 8번, 233과 144는 12번", rows3), ["8", "233", "12"]);
  assert.ok(numbersBacked("89와 55는 9번 나눈다.[1]", rows3), "the citation marker is not a number");
  assert.ok(numbersBacked("1,000번 중 9번", ["count: 1000; hits: 9"]), "1,000 and 1000 are the same number");
});

// ----------------------------------------------------------------------------------------- the CLI

const FEED_RSS = `<?xml version="1.0"?><rss version="2.0" xmlns:content="http://purl.org/rss/1.0/modules/content/"><channel><title>blog</title>
<item><title><![CDATA[GCD &amp; LCM]]></title><link>https://blog.example.com/123</link><description><![CDATA[<p>유클리드 호제법은 나머지 연산을 되풀이한다.</p><pre><code>int g = gcd(a, b);</code></pre>]]></description></item>
<item><title>두 번째 글</title><link>https://blog.example.com/posts/second-post/</link><content:encoded>&lt;p&gt;본문은 여기에 있다.&lt;/p&gt;</content:encoded><description>요약</description></item>
</channel></rss>`;
const FEED_ATOM = `<?xml version="1.0"?><feed xmlns="http://www.w3.org/2005/Atom"><title>t</title>
<entry><title type="html">아톰 글</title><link rel="self" href="https://x.example/self"/><link rel="alternate" href="https://x.example/@me/atom-post"/><content type="html">&lt;p&gt;아톰 본문&lt;/p&gt;</content></entry></feed>`;

test("feeds: RSS with CDATA and content:encoded, Atom with an alternate link", () => {
  assert.ok(isFeed(FEED_RSS) && isFeed(FEED_ATOM) && !isFeed("<html><body>x</body></html>"));
  const rss = parseFeed(FEED_RSS);
  assert.equal(rss.length, 2);
  assert.equal(rss[0]!.title, "GCD & LCM");
  assert.equal(rss[0]!.link, "https://blog.example.com/123");
  assert.match(rss[0]!.html, /<pre><code>int g = gcd\(a, b\);/);
  assert.equal(rss[1]!.html, "<p>본문은 여기에 있다.</p>", "content:encoded wins over description and is decoded");
  const atom = parseFeed(FEED_ATOM);
  assert.deepEqual(atom, [{ title: "아톰 글", link: "https://x.example/@me/atom-post", html: "<p>아톰 본문</p>" }]);
  assert.equal(docNameFor("https://blog.example.com/123"), "post-123");
  assert.equal(docNameFor("https://blog.example.com/posts/second-post/"), "second-post");
  assert.equal(docNameFor("https://velog.io/@me/%EC%9C%A0%ED%81%B4%EB%A6%AC%EB%93%9C-%ED%98%B8%EC%A0%9C%EB%B2%95"), "유클리드-호제법");
  assert.equal(slugify("GCD, LCM 정리!"), "gcd-lcm-정리");
});

test("HTML pages: the article without navigation, scripts or footers, as markdown", () => {
  const page = `<html><head><title>Fallback</title><meta property="og:title" content="최대공약수 정리"><script>var x = "<p>no</p>";</script></head>
<body><nav><a href="/">홈</a></nav><header>사이트 이름</header>
<article><h1>최대공약수</h1><p>유클리드 호제법은 <b>나머지</b>를 되풀이한다.<br>줄바꿈도 문단 안이다.</p>
<div><div><p>안쪽 div의 문단도 남는다 &amp; 엔티티도 풀린다.</p></div></div>
<ul><li>첫 항목은 충분히 길게 쓴다.</li><li>둘째 항목도 충분히 길게 쓴다.</li></ul>
<pre><code>int gcd(int a, int b) {
  return b ? gcd(b, a % b) : a;
}</code></pre></article><footer>저작권</footer></body></html>`;
  assert.equal(pageTitle(page), "최대공약수 정리");
  const md = htmlToMarkdown(mainHtml(page));
  assert.ok(!/홈|사이트 이름|저작권|no<\/p>/.test(md), md);
  assert.match(md, /^# 최대공약수$/m);
  assert.match(md, /유클리드 호제법은 나머지를 되풀이한다\.\n줄바꿈도 문단 안이다\./);
  assert.match(md, /안쪽 div의 문단도 남는다 & 엔티티도 풀린다\./);
  assert.match(md, /^- 첫 항목은 충분히 길게 쓴다\.$/m);
  assert.match(md, /```\nint gcd\(int a, int b\) \{\n {2}return b \? gcd\(b, a % b\) : a;\n\}\n```/);
});

test("CLI: init, add local files of every kind, build (no network)", async () => {
  const root = mkdtempSync(join(tmpdir(), "footnote-cli-"));
  try {
    const src = join(root, "in");
    mkdirSync(src);
    writeFileSync(join(src, "post.md"), "# 글\n\n첫 번째 문장은 충분히 길게 쓴다. 두 번째 문장도 충분히 길게 쓴다.\n");
    writeFileSync(join(src, "gcd.cpp"), "int gcd(int a, int b) {\n  return b ? gcd(b, a % b) : a;\n}\n");
    writeFileSync(join(src, "talk.srt"), "1\n00:00:01,000 --> 00:00:03,000\n강의 자막의 첫 문장이다.\n");
    writeFileSync(join(src, "table.csv"), "n,steps\n10,9\n");
    writeFileSync(join(src, "page.html"), "<html><body><main><p>HTML 문서도 마크다운으로 바뀐다.</p></main></body></html>");
    writeFileSync(join(src, "notes.txt"), "텍스트 파일도 문장 단위로 나뉜다.\n");
    const S = ["--sources", root];
    await cli(["init", "my-blog", "--name", "내 블로그", "--site", "https://my.example", ...S]);
    await assert.rejects(cli(["init", "my-blog", "--name", "x", "--site", "y", ...S]), /exists/);
    for (const f of ["post.md", "gcd.cpp", "talk.srt", "table.csv", "page.html", "notes.txt"]) await cli(["add", "my-blog", join(src, f), ...S]);
    const again = await cli(["add", "my-blog", join(src, "post.md"), ...S]);
    assert.match(again[0]!, /skipped/);
    await assert.rejects(cli(["add", "my-blog", join(src, "nope.bin"), ...S]), /no such file/);
    assert.ok(existsSync(join(root, "my-blog", "page.md")) && existsSync(join(root, "my-blog", "notes.md")));

    const s = buildSummary(join(root, "my-blog"), "my-blog");
    assert.deepEqual(s.kinds, ["text", "code", "transcript", "data"]);
    assert.deepEqual(s.byKind, { code: 1, text: 4, data: 1, transcript: 1 });
    const corpus = loadCorpusDir(join(root, "my-blog"), "my-blog");
    assert.equal(s.root, corpus.root);
    const meta = JSON.parse(readFileSync(join(root, "my-blog", "source.json"), "utf8"));
    assert.deepEqual(Object.keys(meta.docs).sort(), ["gcd", "notes", "page", "post", "table", "talk"]);

    const json = JSON.parse((await cli(["build", "my-blog", "--json", ...S]))[0]!);
    assert.equal(json.root, s.root);
    assert.equal(json.passages.find((p: { kind: string }) => p.kind === "data").loc, "row 1");
    const text = (await cli(["build", "my-blog", ...S])).join("\n");
    assert.match(text, /passages 7/);
    await assert.rejects(cli(["build", "Bad Slug", ...S]), /slug must be/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("prices are whole cents", () => {
  assert.equal(units("20000", "p", false), 20_000n);
  assert.equal(units("0", "p", true), 0n);
  assert.throws(() => units("0", "p", false), /positive/);
  assert.throws(() => units("15000", "p", false), /cents/);
  assert.throws(() => units("0.02", "p", false), /whole number/);
});

test("passageHash: text keeps today's hash, other kinds commit to the kind", () => {
  const t = "long long lcm_ll(long long a, long long b) { return a / gcd_ll(a, b) * b; }";
  assert.equal(passageHash("text", t), textHash(t));
  assert.equal(passageHash(undefined, t), textHash(t));
  assert.equal(passageHash("code", t), keccak256(stringToBytes(`code\n${canonical(t)}`)));
  assert.equal(passageHash("code", `  ${t}\n`), passageHash("code", t), "canonical text");
  const kinds = ["text", "code", "transcript", "data"] as const;
  assert.equal(new Set(kinds.map((k) => passageHash(k, t))).size, 4);
  const md = toKindPassages("text", "d", "u", "첫 문장은 충분히 길게 쓴다.", 0);
  assert.equal(md[0]!.textHash, textHash(md[0]!.text));
});

test("usesRow: a repeated row, or two distinct numbers of at least 2 characters from it in one sentence", () => {
  const row = "n: 10; a: 89; b: 55; euclid_steps: 9; digits_of_b: 2; lame_bound: 10";
  assert.deepEqual(rowNumbers(row).sort(), ["10", "2", "55", "89", "9"]);
  assert.ok(usesRow(row, ["89와 55에 유클리드 호제법을 쓰면 여러 번 나눈다."]));
  assert.ok(usesRow(row, ["처음 문장.", "n이 10일 때 a는 89다."]));
  assert.ok(!usesRow(row, ["89라는 수 하나만 같다."]), "one shared number is a coincidence");
  assert.ok(!usesRow(row, ["89는 크고, 55는 다른 문장에 있다."].flatMap((x) => x.split(", "))), "two numbers must be in one sentence");
  assert.ok(!usesRow(row, ["9번과 2자리는 짧은 수다."]), "numbers under 2 characters do not count");
  assert.ok(usesRow(row, [row]), "repeated word for word");
  assert.ok(!usesRow("name: 유클리드; note: 반복", ["유클리드 반복"]), "a row without numbers is used only when repeated");
});

test("locators and titles are cleaned and capped", () => {
  assert.equal(safeLabel("row\u0000 1\u202e evil"), "row 1 evil");
  assert.equal([...safeLabel("가".repeat(100))].length, 40);
  assert.ok(safeLabel("가".repeat(100)).endsWith("…"));
  assert.equal(safeLabel("x".repeat(200), 120).length, 120);
  const p = toKindPassages("data", "t", "u", "label,value\n" + "\u0007line,1234\n", 0);
  assert.equal(p[0]!.loc, "row 1");
  assert.equal(p[0]!.text, "label: \u0007line; value: 1234".replace("\u0007", "\u0007"), "the text itself is content and is hashed as it is");
});
