import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { getAddress, isAddress, keccak256, stringToBytes, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { envOpt, paths, PUBLISHERS, settings } from "./config.ts";
import { JsonStore } from "./store.ts";

export interface TrustedSource {
  sourceId: Hex;
  /** The address that must own the source on the ledger. Without it, whoever registered the id first is believed. */
  owner?: Hex;
  slug?: string;
  /** Admitted by the operator from open discovery (design 005, decision 11), with what was pinned at admission. */
  admitted?: { payTo: Hex; origin: string; code: string };
}

/** An open source the operator admitted: owner, payTo and the proven origin are pinned, with a confirmation code for that one payee. */
export interface AdmittedSource {
  sourceId: Hex;
  owner: Hex;
  payTo: Hex;
  origin: string;
  /** operatorCode(merchant name, payer, [this payee]) at admission: a change to the payee stops only this payee. */
  code: string;
  name?: string;
  admittedAt: string;
  checkedAt?: string;
}

export interface BlockList {
  sourceIds: string[];
  owners: string[];
  origins: string[];
}

let admittedStore: JsonStore<{ list: AdmittedSource[] }> | undefined;
let blockedStore: JsonStore<BlockList> | undefined;
// the stores are opened on first use, so FOOTNOTE_VAR_DIR set by a test before that is honoured
const admittedDb = () => (admittedStore ??= new JsonStore<{ list: AdmittedSource[] }>("admitted.json", { list: [] }));
const blockedDb = () => (blockedStore ??= new JsonStore<BlockList>("blocked.json", { sourceIds: [], owners: [], origins: [] }));

export const admittedSources = (): AdmittedSource[] => admittedDb().get().list;
export const blockList = (): BlockList => blockedDb().get();

export function admit(a: AdmittedSource): void {
  admittedDb().update((s) => {
    s.list = [...s.list.filter((x) => x.sourceId.toLowerCase() !== a.sourceId.toLowerCase()), { ...a, sourceId: a.sourceId.toLowerCase() as Hex }];
  });
}

export function unadmit(sourceId: Hex): void {
  admittedDb().update((s) => void (s.list = s.list.filter((x) => x.sourceId.toLowerCase() !== sourceId.toLowerCase())));
}

/** Blocks by source id, owner or origin; a blocked admitted source is no longer admitted. */
export function block(by: { sourceId?: string; owner?: string; origin?: string }): void {
  blockedDb().update((b) => {
    if (by.sourceId) b.sourceIds = [...new Set([...b.sourceIds, by.sourceId.toLowerCase()])];
    if (by.owner) b.owners = [...new Set([...b.owners, by.owner.toLowerCase()])];
    if (by.origin) b.origins = [...new Set([...b.origins, by.origin.toLowerCase()])];
  });
  admittedDb().update((s) => void (s.list = s.list.filter((x) => !isBlocked(x))));
}

/** Lifts a block (the operator's own decision; nothing is admitted by it). */
export function unblock(by: { sourceId?: string; owner?: string; origin?: string }): void {
  blockedDb().update((b) => {
    if (by.sourceId) b.sourceIds = b.sourceIds.filter((x) => x !== by.sourceId!.toLowerCase());
    if (by.owner) b.owners = b.owners.filter((x) => x !== by.owner!.toLowerCase());
    if (by.origin) b.origins = b.origins.filter((x) => x !== by.origin!.toLowerCase());
  });
}

export function isBlocked(x: { sourceId?: string; owner?: string; origin?: string }): boolean {
  const b = blockList();
  return Boolean((x.sourceId && b.sourceIds.includes(x.sourceId.toLowerCase())) || (x.owner && b.owners.includes(x.owner.toLowerCase())) || (x.origin && b.origins.includes(x.origin.toLowerCase())));
}

/**
 * Every source this agent reads from, cites and pays: the configured list (below) and the sources the
 * operator admitted from open discovery, each admitted one pinned to its owner (design 005, decision 11).
 * Blocked sources are left out.
 */
export function trustList(): TrustedSource[] {
  const configured = configuredTrustList();
  const have = new Set(configured.map((t) => t.sourceId.toLowerCase()));
  const admitted = admittedSources()
    .filter((a) => !have.has(a.sourceId.toLowerCase()))
    .map((a) => ({ sourceId: a.sourceId.toLowerCase() as Hex, owner: getAddress(a.owner), slug: undefined, admitted: { payTo: getAddress(a.payTo), origin: a.origin, code: a.code } }));
  return [...configured, ...admitted].filter((t) => !isBlocked({ sourceId: t.sourceId, owner: t.owner, origin: t.admitted?.origin }));
}

/**
 * The sources the operator configured, with the owner each one must have on the ledger
 * (design 004, review change 6): a source id is derived from its slug, so anyone could register it
 * first; pinning the owner makes such a squatter's source simply not trusted.
 *
 * In order of precedence:
 *  - TRUSTED_SOURCES="0x<sourceId>@0x<owner>,…" (owner optional per entry);
 *  - TRUSTED_SOURCE_IDS="0x<sourceId>,…" (no owners: the older form);
 *  - deployments/sources-<chainId>.json written by the register script ({ sources: [{ slug, sourceId, owner }] });
 *  - the demo publishers, with owners taken from their keys when those are configured on this machine.
 */
export function configuredTrustList(): TrustedSource[] {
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
  return PUBLISHERS.filter((p) => !p.open).map((p) => {
    const key = envOpt(p.keyEnv);
    return { sourceId: keccak256(stringToBytes(`footnote:source:${p.slug}`)).toLowerCase() as Hex, owner: key ? privateKeyToAccount(key as Hex).address : undefined, slug: p.slug };
  });
}

/** Whether the owner on the ledger is the one the trust list expects (or the list pins none). */
export function ownerMatches(t: TrustedSource, onChainOwner: Hex): boolean {
  return !t.owner || getAddress(onChainOwner) === getAddress(t.owner);
}
