import { getAddress, isAddress, type Hex } from "viem";
import { fetchSmallJson } from "./safefetch.ts";

/**
 * Proof that a website and a ledger key belong to the same writer (design 005, D and review decision 9).
 *
 * The site's operator publishes, at the root of a bare https origin,
 *
 *   <origin>/.well-known/footnote.json   { "footnote": 1, "sources": [{ "sourceId": "0x…", "owner": "0x…" }] }
 *
 * listing every source id it registered with the address that owns it on the ledger. Only someone who controls
 * the origin's root can publish that file, so a source whose terms name the origin, and whose on-chain owner the
 * file lists, is tied to that origin. Path-scoped platforms (velog.io/@name, medium.com/@name, a tistory sub-path)
 * cannot publish at the origin root and cannot prove ownership this way.
 */
export interface OwnershipDoc {
  footnote: 1;
  sources: { sourceId: Hex; owner: Hex }[];
}

export const OWNERSHIP_PATH = "/.well-known/footnote.json";
const MAX_SOURCES = 200;

/** The document an origin serves for its sources (sorted by source id, addresses checksummed). */
export function ownershipDoc(sources: { sourceId: Hex; owner: Hex }[]): OwnershipDoc {
  const seen = new Set<string>();
  const list = sources
    .filter((s) => /^0x[0-9a-fA-F]{64}$/.test(s.sourceId) && isAddress(s.owner))
    .map((s) => ({ sourceId: s.sourceId.toLowerCase() as Hex, owner: getAddress(s.owner) }))
    .filter((s) => (seen.has(s.sourceId) ? false : (seen.add(s.sourceId), true)))
    .sort((a, b) => (a.sourceId < b.sourceId ? -1 : 1));
  return { footnote: 1, sources: list.slice(0, MAX_SOURCES) };
}

/** A parsed ownership document, or undefined when it does not follow the schema. */
export function parseOwnershipDoc(raw: unknown): OwnershipDoc | undefined {
  const o = raw as { footnote?: unknown; sources?: unknown } | null;
  if (!o || typeof o !== "object" || o.footnote !== 1 || !Array.isArray(o.sources) || o.sources.length > MAX_SOURCES) return undefined;
  const sources: OwnershipDoc["sources"] = [];
  for (const s of o.sources) {
    const e = s as { sourceId?: unknown; owner?: unknown } | null;
    if (!e || typeof e.sourceId !== "string" || !/^0x[0-9a-fA-F]{64}$/.test(e.sourceId) || typeof e.owner !== "string" || !isAddress(e.owner)) return undefined;
    sources.push({ sourceId: e.sourceId.toLowerCase() as Hex, owner: getAddress(e.owner) });
  }
  return { footnote: 1, sources };
}

/**
 * The bare origin of a site, or undefined: `https://host[:port]` with nothing after it (a trailing "/" is
 * allowed). `allowHttp` is for tests and local demos only. The host is returned in its ASCII (punycode) form,
 * which is what the UI must show as the writer's identity.
 */
export function bareOrigin(site: unknown, opts: { allowHttp?: boolean } = {}): string | undefined {
  if (typeof site !== "string" || site.length > 300) return undefined;
  let u: URL;
  try {
    u = new URL(site);
  } catch {
    return undefined;
  }
  if (u.protocol !== "https:" && !(opts.allowHttp && u.protocol === "http:")) return undefined;
  if (u.username || u.password || u.search || u.hash || (u.pathname !== "/" && u.pathname !== "")) return undefined;
  return u.origin; // a non-ASCII host comes back in punycode
}

/** Whether a document URL lives on the origin (same scheme, host and port). */
export function urlOnOrigin(url: unknown, origin: string): boolean {
  if (typeof url !== "string") return false;
  try {
    return new URL(url).origin === origin;
  } catch {
    return false;
  }
}

export interface OwnershipCheck {
  ok: boolean;
  origin?: string;
  reason?: string;
  checkedAt: string;
}

/**
 * Checks that `origin` publishes an ownership document listing `sourceId` with `owner`.
 * `fetcher` defaults to the safe fetcher (public addresses only, no redirects, 64 KB).
 */
export async function checkOwnership(
  origin: string,
  sourceId: Hex,
  owner: Hex,
  fetcher: (url: string) => Promise<unknown> = (url) => fetchSmallJson(url, { maxBytes: 64 * 1024 }),
  opts: { allowHttp?: boolean } = {},
): Promise<OwnershipCheck> {
  const checkedAt = new Date().toISOString();
  const o = bareOrigin(origin, opts);
  if (!o) return { ok: false, reason: "the site is not a bare https origin", checkedAt };
  let raw: unknown;
  try {
    raw = await fetcher(`${o}${OWNERSHIP_PATH}`);
  } catch (e) {
    return { ok: false, origin: o, reason: `${OWNERSHIP_PATH} could not be read: ${(e as Error).message.slice(0, 80)}`, checkedAt };
  }
  const doc = parseOwnershipDoc(raw);
  if (!doc) return { ok: false, origin: o, reason: `${OWNERSHIP_PATH} does not follow the schema { "footnote": 1, "sources": [{ "sourceId", "owner" }] }`, checkedAt };
  const entry = doc.sources.find((s) => s.sourceId === sourceId.toLowerCase());
  if (!entry) return { ok: false, origin: o, reason: "the origin does not list this source id", checkedAt };
  if (entry.owner !== getAddress(owner)) return { ok: false, origin: o, reason: `the origin lists the source with owner ${entry.owner}, the ledger says ${getAddress(owner)}`, checkedAt };
  return { ok: true, origin: o, checkedAt };
}
