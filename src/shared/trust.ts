import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { getAddress, isAddress, keccak256, stringToBytes, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { envOpt, paths, PUBLISHERS, settings } from "./config.ts";

export interface TrustedSource {
  sourceId: Hex;
  /** The address that must own the source on the ledger. Without it, whoever registered the id first is believed. */
  owner?: Hex;
  slug?: string;
}

/**
 * The sources this agent reads from, cites and pays, with the owner each one must have on the ledger
 * (design 004, review change 6): a source id is derived from its slug, so anyone could register it
 * first; pinning the owner makes such a squatter's source simply not trusted.
 *
 * In order of precedence:
 *  - TRUSTED_SOURCES="0x<sourceId>@0x<owner>,…" (owner optional per entry);
 *  - TRUSTED_SOURCE_IDS="0x<sourceId>,…" (no owners: the older form);
 *  - deployments/sources-<chainId>.json written by the register script ({ sources: [{ slug, sourceId, owner }] });
 *  - the demo publishers, with owners taken from their keys when those are configured on this machine.
 */
export function trustList(): TrustedSource[] {
  const pinned = envOpt("TRUSTED_SOURCES");
  if (pinned) {
    return pinned.split(",").flatMap((entry) => {
      const [id, owner] = entry.trim().split("@");
      if (!id || !/^0x[0-9a-fA-F]{64}$/.test(id)) return [];
      return [{ sourceId: id.toLowerCase() as Hex, owner: owner && isAddress(owner) ? getAddress(owner) : undefined }];
    });
  }
  const explicit = envOpt("TRUSTED_SOURCE_IDS");
  if (explicit) return settings.trustedSources().map((sourceId) => ({ sourceId }));
  const file = resolve(paths.deployments, `sources-${settings.chainId()}.json`);
  if (existsSync(file)) {
    const list = (JSON.parse(readFileSync(file, "utf8")) as { sources?: { slug?: string; sourceId?: string; owner?: string }[] }).sources ?? [];
    const out = list.flatMap((s) => (s.sourceId && /^0x[0-9a-fA-F]{64}$/.test(s.sourceId) ? [{ sourceId: s.sourceId.toLowerCase() as Hex, owner: s.owner && isAddress(s.owner) ? getAddress(s.owner) : undefined, slug: s.slug }] : []));
    if (out.length) return out;
  }
  return PUBLISHERS.map((p) => {
    const key = envOpt(p.keyEnv);
    return { sourceId: keccak256(stringToBytes(`footnote:source:${p.slug}`)).toLowerCase() as Hex, owner: key ? privateKeyToAccount(key as Hex).address : undefined, slug: p.slug };
  });
}

/** Whether the owner on the ledger is the one the trust list expects (or the list pins none). */
export function ownerMatches(t: TrustedSource, onChainOwner: Hex): boolean {
  return !t.owner || getAddress(onChainOwner) === getAddress(t.owner);
}
