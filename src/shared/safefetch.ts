import { lookup } from "node:dns/promises";
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { isIP } from "node:net";

/**
 * Fetches a small JSON document from a URL someone else chose (a batch or reads list named on the ledger, or an
 * open publisher's agent), without letting that URL reach this machine's private side (design 004 code review H1,
 * design 005 decision 7):
 *  - http or https only (`httpsOnly` refuses http unless the host is in `allowHttpHosts`), no credentials in the
 *    URL, no redirects;
 *  - the host is resolved once and must resolve only to public addresses (no loopback, private, link-local such as
 *    the cloud metadata service, CGNAT, multicast or reserved ranges), unless it is listed in `allowHosts`;
 *  - the connection goes to exactly the address that was checked (no second DNS lookup, so a name that changes its
 *    answer between the check and the connection cannot reach a private address); TLS still checks the hostname;
 *  - GET or POST; a POST body is capped (64 KB);
 *  - the body is read as a stream and abandoned past `maxBytes`;
 *  - errors never carry the body (a parser error can quote it).
 */
export interface SafeFetchOptions {
  maxBytes?: number;
  timeoutMs?: number;
  /** Hosts (name or name:port) allowed although they resolve to a private address (tests, a local payer). */
  allowHosts?: string[];
  /** Refuse plain http, except for hosts in `allowHttpHosts`. */
  httpsOnly?: boolean;
  allowHttpHosts?: string[];
  method?: "GET" | "POST";
  /** JSON body for POST. */
  body?: unknown;
  headers?: Record<string, string>;
}

const MAX_POST_BYTES = 64 * 1024;

export class SafeFetchError extends Error {
  constructor(message: string, readonly status?: number, readonly body?: unknown) {
    super(message);
  }
}

const hostMatches = (list: string[] | undefined, url: URL, host: string) => (list ?? []).some((h) => h.toLowerCase() === url.host.toLowerCase() || h.toLowerCase() === host.toLowerCase());

/** Resolves a URL's host once and returns the address to connect to, or throws when it is not allowed. */
export async function checkedAddress(url: URL, opts: Pick<SafeFetchOptions, "allowHosts" | "httpsOnly" | "allowHttpHosts"> = {}): Promise<{ address: string; family: 4 | 6 }> {
  if (url.protocol !== "http:" && url.protocol !== "https:") throw new SafeFetchError("only http and https are fetched");
  if (url.username || url.password) throw new SafeFetchError("credentials in the URL are not allowed");
  const host = url.hostname.replace(/^\[|\]$/g, "");
  if (opts.httpsOnly && url.protocol === "http:" && !hostMatches(opts.allowHttpHosts, url, host)) throw new SafeFetchError("only https is fetched from this host");
  const allowed = hostMatches(opts.allowHosts, url, host);
  const addrs = isIP(host) ? [{ address: host, family: isIP(host) as 4 | 6 }] : (await lookup(host, { all: true, verbatim: true }).catch(() => [])).map((a) => ({ address: a.address, family: a.family as 4 | 6 }));
  if (!addrs.length) throw new SafeFetchError("host does not resolve");
  if (!allowed && addrs.some((a) => isPrivateAddress(a.address))) throw new SafeFetchError("host resolves to a private or reserved address");
  return addrs[0]!;
}

/** Fetches JSON safely; non-2xx answers throw a SafeFetchError carrying the status (and the parsed body when it is small JSON). */
export async function safeFetchJson(uri: string, opts: SafeFetchOptions = {}): Promise<unknown> {
  const maxBytes = opts.maxBytes ?? 256 * 1024;
  let url: URL;
  try {
    url = new URL(uri);
  } catch {
    throw new SafeFetchError("not a URL");
  }
  const target = await checkedAddress(url, opts);
  const method = opts.method ?? "GET";
  let payload: Buffer | undefined;
  if (method === "POST") {
    payload = Buffer.from(JSON.stringify(opts.body ?? {}), "utf8");
    if (payload.length > MAX_POST_BYTES) throw new SafeFetchError(`request body larger than ${MAX_POST_BYTES} bytes`);
  }
  const requester = url.protocol === "https:" ? httpsRequest : httpRequest;
  const timeoutMs = opts.timeoutMs ?? 5000;
  return new Promise((resolve, reject) => {
    let settled = false;
    const done = (fn: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      fn();
    };
    const req = requester(
      {
        protocol: url.protocol,
        hostname: url.hostname.replace(/^\[|\]$/g, ""),
        port: url.port || undefined,
        path: `${url.pathname}${url.search}`,
        method,
        headers: { accept: "application/json", ...(payload ? { "content-type": "application/json", "content-length": String(payload.length) } : {}), ...(opts.headers ?? {}) },
        // connect only to the address that was checked; the hostname is still used for Host and TLS (SNI, certificate)
        lookup: (_host: string, o: unknown, cb: (...a: unknown[]) => void) => {
          const all = (o as { all?: boolean } | undefined)?.all;
          if (all) cb(null, [{ address: target.address, family: target.family }]);
          else cb(null, target.address, target.family);
        },
        servername: isIP(url.hostname.replace(/^\[|\]$/g, "")) ? undefined : url.hostname,
      } as never,
      (res) => {
        const status = res.statusCode ?? 0;
        if (status >= 300 && status < 400) {
          res.resume();
          return done(() => reject(new SafeFetchError(`redirects are not followed (HTTP ${status})`, status)));
        }
        const declared = Number(res.headers["content-length"] ?? "0");
        if (declared > maxBytes) {
          res.destroy();
          return done(() => reject(new SafeFetchError(`larger than ${maxBytes} bytes`, status)));
        }
        const chunks: Buffer[] = [];
        let size = 0;
        res.on("data", (c: Buffer) => {
          size += c.length;
          if (size > maxBytes) {
            res.destroy();
            done(() => reject(new SafeFetchError(`larger than ${maxBytes} bytes`, status)));
            return;
          }
          chunks.push(c);
        });
        res.on("error", () => done(() => reject(new SafeFetchError("connection failed while reading", status))));
        res.on("end", () =>
          done(() => {
            let parsed: unknown;
            let ok = true;
            try {
              parsed = JSON.parse(Buffer.concat(chunks).toString("utf8"));
            } catch {
              ok = false;
            }
            if (status < 200 || status >= 300) return reject(new SafeFetchError(`HTTP ${status}`, status, ok ? parsed : undefined));
            if (!ok) return reject(new SafeFetchError("not JSON", status));
            resolve(parsed);
          }),
        );
      },
    );
    const timer = setTimeout(() => {
      req.destroy();
      done(() => reject(new SafeFetchError(`no answer within ${timeoutMs} ms`)));
    }, timeoutMs);
    req.on("error", (e) => done(() => reject(new SafeFetchError(`connection failed (${(e as NodeJS.ErrnoException).code ?? "error"})`))));
    if (payload) req.write(payload);
    req.end();
  });
}

/** The 004 form, kept for its callers: GET, 256 KB unless said otherwise. */
export function fetchSmallJson(uri: string, opts: { maxBytes?: number; timeoutMs?: number; allowHosts?: string[] } = {}): Promise<unknown> {
  return safeFetchJson(uri, opts);
}

/** Loopback, private, link-local, CGNAT, multicast, reserved and unspecified addresses, IPv4 and IPv6 (incl. mapped IPv4). */
export function isPrivateAddress(addr: string): boolean {
  const a = addr.toLowerCase();
  const v4 = a.startsWith("::ffff:") ? a.slice(7) : a;
  if (isIP(v4) === 4) {
    const [p, q] = v4.split(".").map(Number) as [number, number];
    return p === 0 || p === 10 || p === 127 || (p === 100 && q >= 64 && q <= 127) || (p === 169 && q === 254) || (p === 172 && q >= 16 && q <= 31) || (p === 192 && q === 168) || (p === 192 && q === 0) || (p === 198 && (q === 18 || q === 19)) || p >= 224;
  }
  // IPv6: anything whose leading bits are zero (unspecified, loopback, IPv4-mapped in any spelling, e.g. "::ffff:a9fe:a9fe"
  // as URL parsing writes ::ffff:169.254.169.254, and IPv4-compatible) is refused, as are ULA, link-local, multicast,
  // NAT64 and documentation ranges
  if (isIP(a) === 6) return a.startsWith("::") || /^(0{1,4}:){2,}/.test(a) || /^f[cd]/.test(a) || /^fe[89ab]/.test(a) || /^ff/.test(a) || a.startsWith("64:ff9b:") || a.startsWith("2001:db8");
  return true; // not an address at all: refuse
}

/** Only http(s) URLs are kept from a publisher (design 005, decision 8); anything else becomes undefined. */
export function httpUrlOrUndefined(u: unknown): string | undefined {
  if (typeof u !== "string" || u.length > 500) return undefined;
  try {
    const url = new URL(u);
    return url.protocol === "http:" || url.protocol === "https:" ? url.toString() : undefined;
  } catch {
    return undefined;
  }
}

/** A bare https origin ("https://example.org", no path, query or credentials), or undefined. `allowHttp` lists hosts that may use http (tests). */
export function bareOrigin(u: unknown, allowHttp: string[] = []): string | undefined {
  if (typeof u !== "string") return undefined;
  let url: URL;
  try {
    url = new URL(u);
  } catch {
    return undefined;
  }
  const httpOk = url.protocol === "http:" && allowHttp.some((h) => h.toLowerCase() === url.host.toLowerCase() || h.toLowerCase() === url.hostname.toLowerCase());
  if (url.protocol !== "https:" && !httpOk) return undefined;
  if (url.username || url.password || url.search || url.hash || (url.pathname !== "/" && url.pathname !== "")) return undefined;
  return url.origin;
}
