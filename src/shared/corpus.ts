import { readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import type { Hex } from "viem";
import { paths } from "./config.ts";
import { buildTree, leafOf, proofFor, sourceIdOf, type MerkleTree } from "./merkle.ts";
import { toPassages, type Passage } from "./text.ts";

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
 * Builds a source's passages and Merkle tree from its markdown files.
 * Deterministic: the same files always give the same root, so anyone holding the
 * files can recompute what was registered on-chain.
 */
export function loadCorpus(slug: string): Corpus {
  const dir = resolve(paths.sources, slug);
  const meta = JSON.parse(readFileSync(resolve(dir, "source.json"), "utf8")) as SourceMeta;
  const sourceId = sourceIdOf(slug);
  const passages: Passage[] = [];
  for (const file of readdirSync(dir).filter((f) => f.endsWith(".md")).sort()) {
    const doc = file.replace(/\.md$/, "");
    const url = meta.docs[doc]?.url ?? meta.site;
    passages.push(...toPassages(doc, url, readFileSync(resolve(dir, file), "utf8"), passages.length));
  }
  const tree = buildTree(passages.map((p) => leafOf(sourceId, p.index, p.textHash)));
  return { slug, sourceId, meta, passages, tree, root: tree.root };
}

export function proofOf(corpus: Corpus, index: number): Hex[] {
  return proofFor(corpus.tree, index);
}
