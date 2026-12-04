import { keccak256, stringToBytes, type Hex } from "viem";

/** What a passage is cut from. Off-chain metadata only: the leaf on the ledger is the same for every kind. */
export type ContentKind = "text" | "code" | "transcript" | "data";

/** One citable unit of a source document. */
export interface Passage {
  index: number;
  doc: string; // document slug inside the source
  url: string; // where a reader can find the original
  text: string; // canonical text
  textHash: Hex;
  kind?: ContentKind; // absent means "text"
  loc?: string; // where in the document, for a reader: "lines 3-14", "01:05-01:12", "row 7"
}

/**
 * Canonical form used for hashing and for quote matching.
 * Both sides must produce byte-identical output, so the rules are deliberately few:
 * Unicode NFC, every whitespace run becomes one space, no leading or trailing space.
 */
export function canonical(s: string): string {
  return s.normalize("NFC").replace(/\s+/gu, " ").trim();
}

export function textHash(s: string): Hex {
  return keccak256(stringToBytes(canonical(s)));
}

const MIN_PASSAGE_CHARS = 12;

/**
 * Split a markdown document into passages.
 * - fenced code blocks stay whole (a code listing is cited as one unit)
 * - headings are dropped (they are navigation, not content)
 * - prose is split into sentences
 */
export function splitDocument(markdown: string): string[] {
  const out: string[] = [];
  const lines = markdown.replace(/\r\n/g, "\n").split("\n");
  let prose: string[] = [];
  let code: string[] | null = null;

  const flushProse = () => {
    if (prose.length === 0) return;
    for (const sentence of splitSentences(prose.join(" "))) out.push(sentence);
    prose = [];
  };

  for (const line of lines) {
    if (/^\s*```/.test(line)) {
      if (code === null) {
        flushProse();
        code = [];
      } else {
        const block = canonical(code.join("\n"));
        if (block.length >= MIN_PASSAGE_CHARS) out.push(block);
        code = null;
      }
      continue;
    }
    if (code !== null) {
      code.push(line);
      continue;
    }
    if (/^\s*$/.test(line)) {
      flushProse();
      continue;
    }
    if (/^\s*#{1,6}\s/.test(line)) {
      flushProse();
      continue;
    }
    const item = line.match(/^\s*(?:[-*+]|\d+\.)\s+(.*)$/);
    if (item) {
      flushProse();
      for (const sentence of splitSentences(item[1] ?? "")) out.push(sentence);
      continue;
    }
    prose.push(line);
  }
  flushProse();
  return out.filter((p) => p.length >= MIN_PASSAGE_CHARS);
}

/** Sentence split that works for Korean and English prose. */
export function splitSentences(text: string): string[] {
  const t = canonical(text);
  if (!t) return [];
  const parts = t.split(/(?<=[.!?。！？])\s+(?=[^\s])/u);
  return parts.map((p) => p.trim()).filter(Boolean);
}

export function toPassages(doc: string, url: string, markdown: string, startIndex: number): Passage[] {
  return splitDocument(markdown).map((text, i) => ({ index: startIndex + i, doc, url, text, textHash: textHash(text) }));
}

/** True when `quote` appears verbatim inside `passage` after canonicalisation. */
export function quoteInPassage(quote: string, passage: string): boolean {
  const q = canonical(quote);
  return q.length > 0 && canonical(passage).includes(q);
}

/** Tokens for lexical matching: lower-cased words plus character bigrams for Korean. */
export function tokens(s: string): string[] {
  const t = canonical(s).toLowerCase();
  const words = t.match(/[a-z0-9_]+|[\uac00-\ud7a3]+/gu) ?? [];
  const out: string[] = [];
  for (const w of words) {
    if (/^[a-z0-9_]+$/.test(w)) {
      if (w.length > 1) out.push(w);
    } else if (w.length === 1) {
      out.push(w);
    } else {
      for (let i = 0; i < w.length - 1; i++) out.push(w.slice(i, i + 2));
    }
  }
  return out;
}

/** Share of `a`'s distinct tokens that also occur in `b` (0..1). */
export function overlap(a: string, b: string): number {
  const ta = new Set(tokens(a));
  if (ta.size === 0) return 0;
  const tb = new Set(tokens(b));
  let hit = 0;
  for (const t of ta) if (tb.has(t)) hit++;
  return hit / ta.size;
}

/**
 * Relevance of each text to a query, weighting rare query tokens more than common ones.
 * IDF is computed over the given texts, so "common" means common in this pool.
 */
export function relevance(query: string, texts: string[]): { scores: number[]; weights: Map<string, number>; sets: Set<string>[] } {
  const q = [...new Set(tokens(query))];
  const sets = texts.map((t) => new Set(tokens(t)));
  const n = Math.max(texts.length, 1);
  const weights = new Map<string, number>();
  for (const t of q) {
    const df = sets.reduce((c, s) => c + (s.has(t) ? 1 : 0), 0);
    if (df > 0) weights.set(t, Math.log(1 + n / df));
  }
  const total = [...weights.values()].reduce((a, b) => a + b, 0) || 1;
  const scores = sets.map((s) => {
    let sum = 0;
    for (const [t, w] of weights) if (s.has(t)) sum += w;
    return sum / total;
  });
  return { scores, weights, sets };
}

/**
 * A text reduced to what counts when looking for repeated wording: compatibility forms folded
 * (full-width letters, composed and decomposed Korean), lower case, and everything that is not a
 * letter or a digit removed (spaces, punctuation, symbols, invisible format characters).
 */
export const strip = (text: string): string => text.normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "");

const RUN = 8; // shortest common run of stripped characters that counts as shared wording
/** Shortest passage, in characters, that is looked for in an answer; and in stripped characters. */
export const MIN_REUSE_CHARS = 20;
const MIN_REUSE_STRIPPED = 12;

/** The sentences of an answer prepared for looking passages up in them: joined without gaps, with every run of RUN characters. */
export interface TextIndex {
  joined: string;
  runs: Set<string>;
}

export function indexText(sentences: string[]): TextIndex {
  const joined = sentences.map(strip).join("");
  const runs = new Set<string>();
  for (let i = 0; i + RUN <= joined.length; i++) runs.add(joined.slice(i, i + RUN));
  return { joined, runs };
}

/** How much of a passage is found in a text: word for word, the share of it covered by common runs, and the longest covered stretch. */
export function coverage(passage: string, text: TextIndex): { verbatim: boolean; share: number; longest: number } {
  const p = strip(passage);
  if (p.length < RUN) return { verbatim: false, share: 0, longest: 0 };
  const covered = new Uint8Array(p.length);
  for (let i = 0; i + RUN <= p.length; i++) if (text.runs.has(p.slice(i, i + RUN))) covered.fill(1, i, i + RUN);
  let total = 0;
  let longest = 0;
  let stretch = 0;
  for (const c of covered) {
    total += c;
    stretch = c ? stretch + 1 : 0;
    if (stretch > longest) longest = stretch;
  }
  return { verbatim: text.joined.includes(p), share: total / p.length, longest };
}

/**
 * Whether an answer repeats a passage. The answer's sentences are taken together, so a passage
 * split over two sentences is found too. A passage counts as repeated when it appears word for
 * word, when common runs of at least eight characters cover 60% of it, or when at least twenty
 * consecutive characters of it appear. Spaces, punctuation and letter forms do not matter. A
 * changed ending or a swapped word still counts; the same idea in other words does not, and
 * neither does sharing a few terms. Passages under 20 characters (12 without spaces and
 * punctuation) are not looked for.
 *
 * The payer runs this before it publishes an answer and a publisher runs it when it audits one,
 * with the same inputs, so both mean the same thing by "repeats".
 */
export function reproduces(passage: string, text: string[] | TextIndex): boolean {
  if (canonical(passage).length < MIN_REUSE_CHARS || strip(passage).length < MIN_REUSE_STRIPPED) return false;
  const c = coverage(passage, Array.isArray(text) ? indexText(text) : text);
  return c.verbatim || c.share >= 0.6 || c.longest >= 20;
}

/** Whether a single sentence shares wording (a run of at least eight characters) with a passage. */
export function sharesWording(passage: string, sentence: string): boolean {
  return coverage(passage, indexText([sentence])).longest >= RUN;
}
