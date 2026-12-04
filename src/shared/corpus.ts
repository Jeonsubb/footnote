import { readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import type { Hex } from "viem";
import { paths } from "./config.ts";
import { buildTree, leafOf, proofFor, sourceIdOf, type MerkleTree } from "./merkle.ts";
import { docOf, kindOfFile, safeLabel, toKindPassages } from "./content.ts";
import type { ContentKind, Passage } from "./text.ts";

export interface SourceMeta {
  name: string;
  site: string;
  note?: string;
  docs: Record<string, { title: string; url: string }>;
}

export interface Corpus {
  slug: string;
  sourceId: Hex;
  meta: SourceMeta;
  passages: Passage[];
  tree: MerkleTree;
  root: Hex;
}

/**
 * Builds a source's passages and Merkle tree from its files.
 * Deterministic: the same files always give the same root, so anyone holding the
 * files can recompute what was registered on-chain.
 *
 * Files are read in name order. Content files are markdown (.md, kind "text"), code (.c .cc .cpp
 * .h .hpp .java .js .ts .py .go .rs), transcripts (.vtt .srt) and tables (.csv); anything else
 * (source.json, *.raw.txt, ...) is not content. A source with only markdown gives exactly the
 * passages and root it gave before other kinds existed.
 */
export function loadCorpus(slug: string): Corpus {
  return loadCorpusDir(resolve(paths.sources, slug), slug);
}

/** As loadCorpus, from any directory (the publisher CLI and tests use this). */
export function loadCorpusDir(dir: string, slug: string): Corpus {
  const meta = cleanMeta(JSON.parse(readFileSync(resolve(dir, "source.json"), "utf8")) as SourceMeta);
  const sourceId = sourceIdOf(slug);
  const passages: Passage[] = [];
  for (const file of readdirSync(dir).sort()) {
    const kind = kindOfFile(file);
    if (!kind) continue;
    const doc = docOf(file);
    const url = meta.docs[doc]?.url ?? meta.site;
    passages.push(...toKindPassages(kind, doc, url, readFileSync(resolve(dir, file), "utf8"), passages.length, file));
  }
  if (passages.length === 0) throw new Error(`${slug}: no content files in ${dir}`);
  const tree = buildTree(passages.map((p) => leafOf(sourceId, p.index, p.textHash)));
  return { slug, sourceId, meta, passages, tree, root: tree.root };
}

/** source.json is the publisher's own text: names and titles lose control characters and are capped before anyone shows them. */
function cleanMeta(m: SourceMeta): SourceMeta {
  const docs: SourceMeta["docs"] = {};
  for (const [k, d] of Object.entries(m.docs ?? {})) docs[k] = { title: safeLabel(String(d?.title ?? k), 120), url: String(d?.url ?? "") };
  return { ...m, name: safeLabel(String(m.name ?? ""), 80), site: String(m.site ?? ""), ...(m.note !== undefined ? { note: safeLabel(String(m.note), 300) } : {}), docs };
}

/** Which kinds of content a source holds, in a fixed order. */
export function kindsOf(corpus: Corpus): ContentKind[] {
  const have = new Set(corpus.passages.map((p) => p.kind ?? "text"));
  return (["text", "code", "transcript", "data"] as const).filter((k) => have.has(k));
}

export function proofOf(corpus: Corpus, index: number): Hex[] {
  return proofFor(corpus.tree, index);
}
