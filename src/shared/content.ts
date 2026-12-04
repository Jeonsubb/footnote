/**
 * Content beyond prose (design 004, section B).
 *
 * A source may hold text (.md), code, transcripts (.vtt, .srt) and tables (.csv). Each kind is cut
 * into passages its own way, and each passage carries its kind and a locator a reader can follow
 * ("lines 3-14", "01:05-01:12", "row 7"). The leaf on the ledger does not change with the kind: it is
 * leafOf(sourceId, index, textHash(canonical text)) for every passage, so the contract is the same.
 *
 * Check 2 of a citation ("the quote is really in the passage") depends on the kind: see quoteMatches.
 * Data citations have one more rule: every number the sentence states must be in a cited row
 * (numbersBacked).
 */
import { keccak256, stringToBytes, type Hex } from "viem";
import { canonical, reproduces, splitDocument, textHash, type ContentKind, type Passage } from "./text.ts";

export type { ContentKind } from "./text.ts";
/** The same four kinds under the name receipt.ts uses. */
export type PassageKind = ContentKind;

/** Same floor as markdown passages: shorter pieces are not cited on their own. */
const MIN_PASSAGE_CHARS = 12;
/** Shortest quote, as in the payer's check today: canonical characters for text, non-space characters for code. */
export const MIN_QUOTE_CHARS = 8;

const CODE_EXT = new Set([".c", ".cc", ".cpp", ".h", ".hpp", ".java", ".js", ".ts", ".py", ".go", ".rs"]);

/** The kind of a source file by its extension, or undefined when the file is not content (source.json, *.raw.txt, ...). */
export function kindOfFile(file: string): ContentKind | undefined {
  const ext = extOf(file);
  if (ext === ".md") return "text";
  if (CODE_EXT.has(ext)) return "code";
  if (ext === ".vtt" || ext === ".srt") return "transcript";
  if (ext === ".csv") return "data";
  return undefined;
}

export function extOf(file: string): string {
  const m = file.toLowerCase().match(/\.[a-z0-9]+$/);
  return m ? m[0] : "";
}

/** The document slug of a file: its name without the extension (the key in source.json "docs"). */
export function docOf(file: string): string {
  return file.replace(/\.[A-Za-z0-9]+$/, "");
}

/** A piece of a document before it is numbered. */
export interface Piece {
  text: string; // canonical
  loc?: string;
}

/** Cuts one file into pieces according to its kind. Deterministic: the same bytes give the same pieces. */
export function splitByKind(kind: ContentKind, body: string, file = ""): Piece[] {
  switch (kind) {
    case "text":
      return splitDocument(body).map((text) => ({ text }));
    case "code":
      return extOf(file) === ".py" ? splitPython(body) : splitCLike(body);
    case "transcript":
      return splitTranscript(body);
    case "data":
      return splitCsv(body);
  }
}

/**
 * The hash a passage is committed to on the ledger (the textHash in its leaf). The kind is part of it,
 * so a code block or a table row cannot be passed off as prose with the same characters, or the other
 * way round. Text keeps today's hash, keccak256(canonical(text)), so the roots of the sources already
 * registered do not change; every other kind hashes "<kind>\n<canonical text>".
 */
export function passageHash(kind: ContentKind | undefined, text: string): Hex {
  if (!kind || kind === "text") return textHash(text);
  return keccak256(stringToBytes(`${kind}\n${canonical(text)}`));
}

const MAX_LABEL = 40;
/**
 * Locators and titles come from files a publisher wrote, so they are not trusted: control and
 * bidirectional-override characters are removed, whitespace collapsed, and the result capped
 * (40 characters for a locator by default).
 */
export function safeLabel(s: string, max = MAX_LABEL): string {
  const clean = s
    .normalize("NFC")
    .replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2060-\u2069\ufeff]/gu, " ")
    .replace(/\s+/gu, " ")
    .trim();
  return [...clean].length > max ? `${[...clean].slice(0, max - 1).join("")}…` : clean;
}

/** Numbered passages of one file, starting at `startIndex`. Markdown passages are exactly what toPassages gives, plus kind "text". */
export function toKindPassages(kind: ContentKind, doc: string, url: string, body: string, startIndex: number, file = ""): Passage[] {
  return splitByKind(kind, body, file).map((p, i) => {
    const loc = p.loc ? safeLabel(p.loc) : "";
    return { index: startIndex + i, doc, url, text: p.text, textHash: passageHash(kind, p.text), kind, ...(loc ? { loc } : {}) };
  });
}

// ------------------------------------------------------------------------------------------- code

const lineLoc = (a: number, b: number) => (a === b ? `line ${a}` : `lines ${a}-${b}`);

function pieceOf(lines: { n: number; s: string }[]): Piece | undefined {
  while (lines.length && /^\s*$/.test(lines[lines.length - 1]!.s)) lines.pop();
  while (lines.length && /^\s*$/.test(lines[0]!.s)) lines.shift();
  if (!lines.length) return undefined;
  const text = canonical(lines.map((l) => l.s).join("\n"));
  if (text.length < MIN_PASSAGE_CHARS) return undefined;
  return { text, loc: lineLoc(lines[0]!.n, lines[lines.length - 1]!.n) };
}

/**
 * C-like languages (C, C++, Java, JavaScript, TypeScript, Go, Rust): a block ends at a blank line
 * outside every brace. Braces inside strings, character literals and comments are not counted.
 * A comment directly above a function (no blank line between) stays with it.
 */
export function splitCLike(source: string): Piece[] {
  const lines = source.replace(/\r\n?/g, "\n").split("\n");
  const out: Piece[] = [];
  let block: { n: number; s: string }[] = [];
  let depth = 0;
  let inBlockComment = false;
  const flush = () => {
    const p = pieceOf(block);
    if (p) out.push(p);
    block = [];
  };
  lines.forEach((s, i) => {
    if (/^\s*$/.test(s) && depth <= 0 && !inBlockComment) {
      flush();
      return;
    }
    block.push({ n: i + 1, s });
    // scan the line for braces outside strings and comments
    let quote: string | null = null;
    for (let k = 0; k < s.length; k++) {
      const c = s[k]!;
      const next = s[k + 1];
      if (inBlockComment) {
        if (c === "*" && next === "/") {
          inBlockComment = false;
          k++;
        }
        continue;
      }
      if (quote) {
        if (c === "\\") k++;
        else if (c === quote) quote = null;
        continue;
      }
      if (c === "/" && next === "/") break;
      if (c === "/" && next === "*") {
        inBlockComment = true;
        k++;
        continue;
      }
      if (c === '"' || c === "'" || c === "`") {
        // a Rust lifetime ('a) or a lone apostrophe is not a character literal: only treat ' as one when it closes on this line
        if (c === "'" && s.indexOf("'", k + 1) < 0) continue;
        quote = c;
        continue;
      }
      if (c === "{") depth++;
      else if (c === "}") depth = Math.max(0, depth - 1);
    }
  });
  flush();
  return out;
}

/**
 * Python: a block starts at an unindented `def`, `class` or decorator (a decorator keeps the
 * definition under it), and at any unindented statement that follows a blank line. Indented lines
 * and blank lines inside a definition stay in the block.
 */
export function splitPython(source: string): Piece[] {
  const lines = source.replace(/\r\n?/g, "\n").split("\n");
  const out: Piece[] = [];
  let block: { n: number; s: string }[] = [];
  let afterBlank = false;
  let lastNonBlank = "";
  const flush = () => {
    const p = pieceOf(block);
    if (p) out.push(p);
    block = [];
  };
  lines.forEach((s, i) => {
    if (/^\s*$/.test(s)) {
      afterBlank = true;
      block.push({ n: i + 1, s });
      return;
    }
    const top = !/^\s/.test(s);
    const opens = /^(?:async\s+def|def|class)\b|^@/.test(s);
    const underDecorator = /^@/.test(lastNonBlank);
    if (top && block.some((l) => !/^\s*$/.test(l.s)) && ((opens && !underDecorator) || afterBlank)) flush();
    block.push({ n: i + 1, s });
    afterBlank = false;
    lastNonBlank = s;
  });
  flush();
  return out;
}

// ------------------------------------------------------------------------------------- transcripts

interface Cue {
  start: number; // seconds
  end: number;
  text: string;
}

const TIMING = /^\s*((?:\d+:)?\d{1,2}:\d{2}[.,]\d{1,3})\s*-->\s*((?:\d+:)?\d{1,2}:\d{2}[.,]\d{1,3})/;

function seconds(t: string): number {
  const [hms, frac = "0"] = t.split(/[.,]/);
  const parts = hms!.split(":").map(Number);
  while (parts.length < 3) parts.unshift(0);
  return parts[0]! * 3600 + parts[1]! * 60 + parts[2]! + Number(`0.${frac}`);
}

/** mm:ss, minutes not wrapped at an hour (75:03). */
export function clock(sec: number): string {
  const s = Math.floor(sec);
  return `${String(Math.floor(s / 60)).padStart(2, "0")}:${String(s % 60).padStart(2, "0")}`;
}

/** Cues of a WebVTT or SubRip file, in file order, with markup removed. */
export function parseCues(body: string): Cue[] {
  const blocks = body.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n").split(/\n\s*\n/);
  const cues: Cue[] = [];
  for (const b of blocks) {
    const lines = b.split("\n").filter((l) => l.trim() !== "");
    const t = lines.findIndex((l) => TIMING.test(l));
    if (t < 0) continue; // header (WEBVTT), NOTE, STYLE, REGION
    const m = lines[t]!.match(TIMING)!;
    const text = lines
      .slice(t + 1)
      .join(" ")
      .replace(/<[^>]*>/g, "") // <v Speaker>, <c.class>, <00:00:01.000>, <i>
      .replace(/&amp;/g, "&")
      .replace(/&lt;/g, "<")
      .replace(/&gt;/g, ">")
      .replace(/&nbsp;/g, " ");
    const clean = canonical(text);
    if (clean) cues.push({ start: seconds(m[1]!), end: seconds(m[2]!), text: clean });
  }
  return cues;
}

const SENTENCE_END = /[.!?。！？]["'”’)\]]*$/u;
const MAX_CUES_PER_SEGMENT = 3;

/** Cues merged into segments that end at the end of a sentence, at most three cues each. */
export function splitTranscript(body: string): Piece[] {
  const out: Piece[] = [];
  let seg: Cue[] = [];
  const flush = () => {
    if (!seg.length) return;
    const text = canonical(seg.map((c) => c.text).join(" "));
    if (text.length >= MIN_PASSAGE_CHARS) out.push({ text, loc: `${clock(seg[0]!.start)}-${clock(seg[seg.length - 1]!.end)}` });
    seg = [];
  };
  for (const cue of parseCues(body)) {
    seg.push(cue);
    if (SENTENCE_END.test(cue.text) || seg.length >= MAX_CUES_PER_SEGMENT) flush();
  }
  flush();
  return out;
}

// -------------------------------------------------------------------------------------------- data

/** RFC 4180 rows: quoted fields may hold commas, quotes ("") and line breaks. */
export function parseCsv(body: string): string[][] {
  const s = body.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let quoted = false;
  for (let i = 0; i < s.length; i++) {
    const c = s[i]!;
    if (quoted) {
      if (c === '"') {
        if (s[i + 1] === '"') {
          field += '"';
          i++;
        } else quoted = false;
      } else field += c;
      continue;
    }
    if (c === '"' && field === "") quoted = true;
    else if (c === ",") {
      row.push(field);
      field = "";
    } else if (c === "\n") {
      row.push(field);
      rows.push(row);
      row = [];
      field = "";
    } else field += c;
  }
  if (field !== "" || row.length) {
    row.push(field);
    rows.push(row);
  }
  return rows.filter((r) => r.some((f) => f.trim() !== ""));
}

/** One passage per data row: "col1: v1; col2: v2; ...", empty cells left out, locator "row n" (n counts data rows from 1). */
export function splitCsv(body: string): Piece[] {
  const [header, ...rows] = parseCsv(body);
  if (!header) return [];
  const cols = header.map((h) => canonical(h));
  const out: Piece[] = [];
  rows.forEach((r, i) => {
    const text = canonical(
      cols
        .map((c, k) => [c, canonical(r[k] ?? "")] as const)
        .filter(([c, v]) => c !== "" && v !== "")
        .map(([c, v]) => `${c}: ${v}`)
        .join("; "),
    );
    if (text.length >= MIN_PASSAGE_CHARS) out.push({ text, loc: `row ${i + 1}` });
  });
  return out;
}

// ---------------------------------------------------------------------------------- check 2 by kind

const noSpace = (s: string) => s.normalize("NFC").replace(/\s+/gu, "");

/**
 * Check 2 by kind: is the quoted part really in the passage?
 * - text, transcript, data: word for word after canonicalisation (Unicode NFC, whitespace runs as one
 *   space), quote at least 8 characters. This is the payer's rule today.
 * - code: word for word after removing all whitespace, so a quote with other indentation or line
 *   breaks still matches; at least 8 characters that are not whitespace.
 * The minimum length is part of the check, so callers need not repeat it.
 */
export function quoteMatches(kind: ContentKind | undefined, quote: string, passage: string): boolean {
  if (kind === "code") {
    const q = noSpace(quote);
    return q.length >= MIN_QUOTE_CHARS && noSpace(passage).includes(q);
  }
  const q = canonical(quote);
  return q.length >= MIN_QUOTE_CHARS && canonical(passage).includes(q);
}

// ------------------------------------------------------------------------------- numbers in data

const SUPERSCRIPTS = /[⁰¹²³⁴⁵⁶⁷⁸⁹]+/gu;
/** Footnote markers at the end of a sentence: a digit right after the final punctuation ("…나눈다.1", but not "3.5"), [1], [P3], ^2. */
const TRAILING_MARKERS = /(?:(?<=[^\d\s][.!?。！？]["'”’)\]]*)\s*\d+|\s*\[\s*P?\d+(?:\s*,\s*P?\d+)*\s*\]|\s*\^\d+)+\s*$/u;
/** An ordinal list marker at the very start: "1. ", "2) " (one or two digits, so "2026. 12. 4." is a date, not a list). */
const LEADING_ORDINAL = /^\s*\d{1,2}[.)]\s+/u;
/** Passage ids the model may leave in a sentence (P3): not numbers. */
const PASSAGE_IDS = /(?<![A-Za-z0-9_])P\d+(?![A-Za-z0-9_])/gu;

/**
 * Numbers written in a text.
 *
 * Grammar: a number is /\d+(?:[.,]\d+)*\/ (after NFKC, so full-width digits count), not preceded
 * directly by a Latin letter or underscore (digits inside identifiers like int64_t, utf8, x86, v1.2
 * are not numbers). Inside a number a comma followed by exactly three digits is a thousands separator
 * and is removed ("2,147,483,647" -> "2147483647"); a number that still holds a comma is a list and is
 * split there ("1,2,3" -> "1", "2", "3"). Everything else is kept as written: "3.5", "3.0" and "04"
 * stay as they are. Signs are not part of a number. Korean particles and units attached to a number do
 * not matter ("5배", "12회", "2,147,483,647입니다"). Number words (다섯, five) are not read.
 *
 * With `sentence: true` (the side that must be backed), footnote markers are not numbers: superscript
 * digits anywhere, and at the end of the sentence a digit right after the final punctuation, [1], [P3]
 * or ^2; nor is an ordinal list marker at the very start ("1. ", "12) "), nor a passage id (P3).
 */
export function numbersIn(text: string, opts: { sentence?: boolean } = {}): string[] {
  let s = text.normalize("NFC");
  if (opts.sentence) {
    s = s.replace(SUPERSCRIPTS, " ").replace(TRAILING_MARKERS, "").replace(LEADING_ORDINAL, "").replace(PASSAGE_IDS, " ");
  }
  s = s.normalize("NFKC");
  const out: string[] = [];
  for (const m of s.matchAll(/(?<![A-Za-z_0-9.,])\d+(?:[.,]\d+)*/gu)) {
    const token = m[0].replace(/,(?=\d{3}(?!\d))/g, "");
    out.push(...token.split(","));
  }
  return out;
}

/** Numbers of `sentence` that appear as a number in none of `passages`. Empty when every number is backed. */
export function unbackedNumbers(sentence: string, passages: string[]): string[] {
  const have = new Set(passages.flatMap((p) => numbersIn(p)));
  return [...new Set(numbersIn(sentence, { sentence: true }))].filter((n) => !have.has(n));
}

/**
 * Data citations: every number the sentence states (see numbersIn, sentence side) appears as a number in
 * at least one of the cited passages. The caller passes only passages that passed proof and quote.
 */
export function numbersBacked(sentence: string, citedPassages: string[]): boolean {
  return unbackedNumbers(sentence, citedPassages).length === 0;
}

/** The numeric cell values of a row passage ("col: value; col: value"), normalised as numbersIn does. */
export function rowNumbers(rowText: string): string[] {
  const out = new Set<string>();
  for (const cell of canonical(rowText).split("; ")) {
    const v = cell.slice(cell.indexOf(": ") + 2).trim();
    if (cell.indexOf(": ") < 0 || !/^[+-]?\d+(?:[.,]\d+)*$/.test(v.normalize("NFKC"))) continue;
    for (const n of numbersIn(v)) out.add(n);
  }
  return [...out];
}

/**
 * Whether an answer uses a data row: the sentences repeat it (`reproduces`, as for prose), or one
 * sentence states at least two distinct numeric cell values of the row, each at least 2 characters
 * long. One shared number is a coincidence; two from the same row in one sentence are the row.
 * The payer (before publishing) and the publisher (auditing) both call this for kind "data", with
 * the question, so that numbers the question gave do not count.
 */
export function usesRow(rowText: string, sentences: string[], opts: { question?: string } = {}): boolean {
  if (reproduces(rowText, sentences)) return true;
  // numbers the question itself gave are not taken from the row (design 004, code review M10):
  // "89과 55의 최대공약수는 1입니다" repeats the inputs, not the table
  const given = new Set(opts.question ? numbersIn(opts.question) : []);
  const values = rowNumbers(rowText).filter((n) => n.length >= 2 && !given.has(n));
  if (values.length < 2) return false;
  return sentences.some((s) => {
    const have = new Set(numbersIn(s, { sentence: true }));
    return values.filter((v) => have.has(v)).length >= 2;
  });
}
