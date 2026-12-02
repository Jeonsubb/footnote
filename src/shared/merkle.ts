import { concat, encodeAbiParameters, keccak256, stringToBytes, type Hex } from "viem";

/** Stable identifier of a source, derived from its slug. */
export function sourceIdOf(slug: string): Hex {
  return keccak256(stringToBytes(`footnote:source:${slug}`));
}

/** Must match FootnoteLedger.leafOf. */
export function leafOf(sourceId: Hex, index: number, textHash: Hex): Hex {
  const inner = keccak256(
    encodeAbiParameters([{ type: "bytes32" }, { type: "uint32" }, { type: "bytes32" }], [sourceId, index, textHash]),
  );
  return keccak256(inner);
}

function hashPair(a: Hex, b: Hex): Hex {
  return BigInt(a) < BigInt(b) ? keccak256(concat([a, b])) : keccak256(concat([b, a]));
}

export interface MerkleTree {
  root: Hex;
  layers: Hex[][];
}

/** Sorted-pair tree. An unpaired node is carried up unchanged. */
export function buildTree(leaves: Hex[]): MerkleTree {
  if (leaves.length === 0) throw new Error("cannot build a tree with no leaves");
  const layers: Hex[][] = [leaves.slice()];
  while (layers[layers.length - 1]!.length > 1) {
    const prev = layers[layers.length - 1]!;
    const next: Hex[] = [];
    for (let i = 0; i < prev.length; i += 2) {
      const left = prev[i]!;
      const right = prev[i + 1];
      next.push(right === undefined ? left : hashPair(left, right));
    }
    layers.push(next);
  }
  return { root: layers[layers.length - 1]![0]!, layers };
}

export function proofFor(tree: MerkleTree, index: number): Hex[] {
  const proof: Hex[] = [];
  let i = index;
  for (let l = 0; l < tree.layers.length - 1; l++) {
    const layer = tree.layers[l]!;
    const sibling = layer[i ^ 1];
    if (sibling !== undefined) proof.push(sibling);
    i = Math.floor(i / 2);
  }
  return proof;
}

export function verifyProof(proof: Hex[], root: Hex, leaf: Hex): boolean {
  let h = leaf;
  for (const p of proof) h = hashPair(h, p);
  return h.toLowerCase() === root.toLowerCase();
}
