/**
 * Open discovery (design 005, D, and review decisions 7, 9, 10): sources registered on the ledger that are not on
 * the agent's trust list can be read, cited and owed, under strict limits, once their owner has proven control of
 * a website; they are paid only after the operator admits them (decision 11).
 *
 * Opt-in with PAYER_OPEN_DISCOVERY=1. A background job (every 10 minutes) looks at up to 50 new or stale
 * candidates; results are kept in var/open-sources.json and re-checked every 24 hours.
 *
 * A candidate is "found" (usable) when all of these hold:
 *  - active on the ledger, not on the trust list, not admitted, not blocked (by id, owner or origin);
 *  - bond at least PAYER_OPEN_MIN_BOND (default: the ledger's minimum), registered at least PAYER_OPEN_MIN_AGE_S
 *    ago (default 3600, from the SourceRegistered event's block time);
 *  - free to read (pricePerRead == 0) and its citation price within the agent's ceiling;
 *  - its agent's terms, fetched safely over https, name this source id and a `site` that is a bare https origin;
 *  - `<origin>/.well-known/footnote.json` lists this source id with its on-chain owner.
 * Every request to an open source goes through the safe fetcher (public addresses only, connect to the checked
 * address, no redirects, small bodies). PAYER_OPEN_ALLOW_HTTP_HOSTS lists hosts allowed over http and on private
 * addresses (tests only).
 */
import type { Hex } from "viem";
import { getAddress } from "viem";
import { FootnoteLedgerAbi } from "../chain/artifacts.ts";
import { publicClient } from "../chain/client.ts";
import { getSource, listSourceIds, minBond, type SourceOnChain } from "../chain/ledger.ts";
import { envInt, envOpt, paths, settings } from "../shared/config.ts";
import { bareOrigin, safeFetchJson, type SafeFetchOptions } from "../shared/safefetch.ts";
import { checkOwnership } from "../shared/ownership.ts";
import { JsonStore } from "../shared/store.ts";
import { admittedSources, isBlocked, trustList, unadmit } from "../shared/trust.ts";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";

export type OpenStatus = "found" | "failed" | "admitted" | "blocked";

export interface OpenSource {
  sourceId: Hex;
  owner: Hex;
  payTo: Hex;
  uri: string; // the agent URL registered on the ledger
  origin?: string; // the proven website origin, once checked
  name: string; // the origin's host (punycode); a publisher's own name is never used as its identity
  bond: string; // wei, decimal
  registeredAt?: number; // unix seconds
  pricePerCitation: string;
  passageCount: number;
  status: OpenStatus;
  problems: string[];
  checkedAt: string;
}

export const openDiscoveryOn = () => envOpt("PAYER_OPEN_DISCOVERY") === "1";
const allowHttp = () => (envOpt("PAYER_OPEN_ALLOW_HTTP_HOSTS") ?? "").split(",").map((h) => h.trim()).filter(Boolean);
const minAgeS = () => envInt("PAYER_OPEN_MIN_AGE_S", 3600, 0);
const MAX_CANDIDATES = 50;
const RECHECK_MS = 24 * 3600_000;
const MAX_OPEN_PER_QUESTION = 3;

/** Options for every request to an open source. */
export const openFetchOptions = (extra: SafeFetchOptions = {}): SafeFetchOptions => ({ httpsOnly: true, allowHttpHosts: allowHttp(), allowHosts: allowHttp(), timeoutMs: 5000, maxBytes: 256 * 1024, ...extra });

let store: JsonStore<{ list: OpenSource[]; at?: string }> | undefined;
const db = () => (store ??= new JsonStore<{ list: OpenSource[]; at?: string }>("open-sources.json", { list: [] }));

export const openSources = (): OpenSource[] => db().get().list;

export function deployBlock(): bigint {
  const fromEnv = envOpt("LEDGER_DEPLOY_BLOCK");
  if (fromEnv && /^\d+$/.test(fromEnv)) return BigInt(fromEnv);
  const file = resolve(paths.deployments, `chain-${settings.chainId()}.json`);
  try {
    const d = existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as { FootnoteLedger?: { address?: string; block?: number } }) : {};
    return d.FootnoteLedger?.address?.toLowerCase() === settings.ledger().toLowerCase() && Number.isInteger(d.FootnoteLedger.block) ? BigInt(d.FootnoteLedger.block!) : 0n;
  } catch {
    return 0n;
  }
}

/** Unix time of the block the source was registered in, from its SourceRegistered event. */
async function registeredAt(sourceId: Hex): Promise<number | undefined> {
  const pc = publicClient();
  const latest = await pc.getBlockNumber();
  let from = deployBlock();
  const step = 50_000n;
  while (from <= latest) {
    const to = from + step - 1n < latest ? from + step - 1n : latest;
    const logs = await pc.getContractEvents({ address: settings.ledger(), abi: FootnoteLedgerAbi, eventName: "SourceRegistered", args: { sourceId }, fromBlock: from, toBlock: to } as never);
    const first = (logs as { blockNumber: bigint }[])[0];
    if (first) return Number((await pc.getBlock({ blockNumber: first.blockNumber })).timestamp);
    from = to + 1n;
  }
  return undefined;
}

interface Terms {
  sourceId?: string;
  site?: string;
  name?: string;
}

/**
 * Checks one ledger source as an open candidate. Pure with respect to the store; `bondMin` is passed in so a run
 * reads it once. The ownership document is `{ "footnote": 1, "sources": [{ "sourceId", "owner" }] }`.
 */
export async function checkCandidate(sourceId: Hex, onChain: SourceOnChain, bondMin: bigint): Promise<OpenSource> {
  const problems: string[] = [];
  const base: OpenSource = { sourceId: sourceId.toLowerCase() as Hex, owner: getAddress(onChain.owner), payTo: getAddress(onChain.payTo), uri: onChain.uri, name: "", bond: onChain.bond.toString(), pricePerCitation: onChain.pricePerCitation.toString(), passageCount: onChain.passageCount, status: "failed", problems, checkedAt: new Date().toISOString() };
  if (!onChain.active) problems.push("not active on the ledger");
  if (onChain.bond < bondMin) problems.push(`bond ${onChain.bond} wei is below the ${bondMin} wei this agent requires`);
  if (onChain.pricePerRead !== 0n) problems.push("charges for reading; open sources must be free to read");
  if (onChain.pricePerCitation > settings.maxPricePerCitation()) problems.push(`citation price ${onChain.pricePerCitation} is above this agent's ceiling`);
  if (minAgeS() > 0) {
    const at = await registeredAt(sourceId).catch(() => undefined);
    base.registeredAt = at;
    if (at === undefined) problems.push("its registration could not be found on the ledger");
    else if (Date.now() / 1000 - at < minAgeS()) problems.push(`registered less than ${minAgeS()} s ago`);
  }
  if (problems.length) return base;
  // the agent's terms, from the URL on the ledger
  let terms: Terms;
  try {
    terms = (await safeFetchJson(`${onChain.uri.replace(/\/$/, "")}/terms`, openFetchOptions({ maxBytes: 64 * 1024 }))) as Terms;
  } catch (e) {
    problems.push(`terms could not be read: ${(e as Error).message.slice(0, 80)}`);
    return base;
  }
  if (String(terms?.sourceId ?? "").toLowerCase() !== sourceId.toLowerCase()) problems.push("the agent's terms name another source id");
  const origin = bareOrigin(terms?.site, allowHttp());
  if (!origin) problems.push("the terms' site is not a bare https origin");
  if (problems.length) return base;
  base.origin = origin!;
  base.name = new URL(origin!).host; // URL gives the punycode form
  if (isBlocked({ sourceId, owner: base.owner, origin: base.origin })) return { ...base, status: "blocked" };
  // ownership: the website lists this source id with the owner on the ledger (src/shared/ownership.ts)
  const own = await checkOwnership(origin!, sourceId, base.owner, (url) => safeFetchJson(url, openFetchOptions({ maxBytes: 64 * 1024 })), { allowHttp: origin!.startsWith("http:") });
  if (!own.ok) problems.push(own.reason ?? "ownership not proven");
  return { ...base, status: problems.length ? "failed" : "found" };
}

let running: Promise<OpenSource[]> | undefined;

/** One discovery pass: new sources and stale checks, at most 50 candidates. */
export function discoverOpen(force = false): Promise<OpenSource[]> {
  running ??= (async () => {
    try {
      const trusted = new Set(trustList().map((t) => t.sourceId.toLowerCase()));
      const admitted = new Set(admittedSources().map((a) => a.sourceId.toLowerCase()));
      const bondMin = BigInt(envOpt("PAYER_OPEN_MIN_BOND") ?? (await minBond()).toString());
      const known = new Map(db().get().list.map((o) => [o.sourceId.toLowerCase(), o]));
      const ids = (await listSourceIds()).map((x) => x.toLowerCase() as Hex);
      const todo = ids.filter((id) => !trusted.has(id) || admitted.has(id)).filter((id) => {
        const k = known.get(id);
        return force || !k || Date.now() - Date.parse(k.checkedAt) > RECHECK_MS;
      });
      const results: OpenSource[] = [];
      for (const id of todo.slice(0, MAX_CANDIDATES)) {
        const onChain = await getSource(id).catch(() => null);
        if (!onChain) continue;
        const r = await checkCandidate(id, onChain, bondMin).catch((e) => ({ sourceId: id, owner: onChain.owner, payTo: onChain.payTo, uri: onChain.uri, name: "", bond: onChain.bond.toString(), pricePerCitation: onChain.pricePerCitation.toString(), passageCount: onChain.passageCount, status: "failed" as const, problems: [(e as Error).message.slice(0, 80)], checkedAt: new Date().toISOString() }));
        // an admitted source stays admitted while its checks hold; one that fails them is taken off the admitted
        // list (it is no longer read or paid until a person admits it again) (code review M8)
        if (admitted.has(id) && r.status === "found") r.status = "admitted";
        else if (admitted.has(id) && r.status === "failed") {
          unadmit(id);
          r.problems = [...r.problems, "was admitted; taken off the admitted list because its checks no longer hold"];
        }
        results.push(r);
      }
      db().update((s) => {
        const byId = new Map(s.list.map((o) => [o.sourceId.toLowerCase(), o]));
        for (const r of results) byId.set(r.sourceId.toLowerCase(), r);
        s.list = [...byId.values()].filter((o) => ids.includes(o.sourceId.toLowerCase() as Hex)).slice(0, 500);
        s.at = new Date().toISOString();
      });
      return db().get().list;
    } finally {
      running = undefined;
    }
  })();
  return running;
}

/** Marks a stored candidate's status (admitted, blocked) without re-checking it. */
export function setOpenStatus(sourceId: Hex, status: OpenStatus): void {
  db().update((s) => s.list.filter((o) => o.sourceId.toLowerCase() === sourceId.toLowerCase()).forEach((o) => void (o.status = status)));
}

/**
 * The open sources a question reaches: at most three "found" ones (not admitted, not blocked), largest bond first,
 * ties to the older registration (design 005, decision 10).
 */
export function openForQuestion(): OpenSource[] {
  if (!openDiscoveryOn()) return [];
  const trusted = new Set(trustList().map((t) => t.sourceId.toLowerCase()));
  return openSources()
    .filter((o) => o.status === "found" && !trusted.has(o.sourceId.toLowerCase()) && !isBlocked({ sourceId: o.sourceId, owner: o.owner, origin: o.origin }))
    .sort((a, b) => (BigInt(b.bond) > BigInt(a.bond) ? 1 : BigInt(b.bond) < BigInt(a.bond) ? -1 : (a.registeredAt ?? 0) - (b.registeredAt ?? 0)))
    .slice(0, MAX_OPEN_PER_QUESTION);
}

/** Every 10 minutes when open discovery is on. */
export function startDiscovery(everyMs = 10 * 60_000): NodeJS.Timeout | undefined {
  if (!openDiscoveryOn()) return undefined;
  void discoverOpen().catch(() => undefined);
  return setInterval(() => void discoverOpen().catch(() => undefined), everyMs);
}

/** Whether a URL from an open source is on its proven origin. */
export const onOrigin = (u: string | undefined, origin: string): boolean => {
  try {
    return Boolean(u) && new URL(u!).origin === origin;
  } catch {
    return false;
  }
};
