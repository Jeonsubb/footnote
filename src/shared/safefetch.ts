import { lookup } from "node:dns/promises";
import { isIP } from "node:net";

/**
 * Fetches a small JSON document from a URL someone else chose (a batch or reads list named on the ledger),
 * without letting that URL reach this machine's private side (design 004, code review H1):
 *  - http or https only, no credentials in the URL, no redirects;
 *  - the host must resolve only to public addresses (no loopback, private, link-local such as the cloud
 *    metadata service, carrier-grade NAT, multicast or reserved ranges), unless it is listed in `allowHosts`;
 *  - the body is read as a stream and abandoned past `maxBytes`;
 *  - errors never carry the body (a parser error can quote it).
 */
export async function fetchSmallJson(uri: string, opts: { maxBytes?: number; timeoutMs?: number; allowHosts?: string[] } = {}): Promise<unknown> {
  const maxBytes = opts.maxBytes ?? 256 * 1024;
  let url: URL;
  try {
    url = new URL(uri);
  } catch {
    throw new Error("not a URL");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") throw new Error("only http and https are fetched");
  if (url.username || url.password) throw new Error("credentials in the URL are not allowed");
  const host = url.hostname.replace(/^\[|\]$/g, "");
  const allowed = (opts.allowHosts ?? []).some((h) => h.toLowerCase() === url.host.toLowerCase() || h.toLowerCase() === host.toLowerCase());
  if (!allowed) {
    const addrs = isIP(host) ? [host] : (await lookup(host, { all: true, verbatim: true }).catch(() => [])).map((a) => a.address);
    if (!addrs.length) throw new Error("host does not resolve");
    if (addrs.some(isPrivateAddress)) throw new Error("host resolves to a private or reserved address");
  }
  const res = await fetch(url, { redirect: "error", signal: AbortSignal.timeout(opts.timeoutMs ?? 5000), headers: { accept: "application/json" } });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const declared = Number(res.headers.get("content-length") ?? "0");
  if (declared > maxBytes) throw new Error(`larger than ${maxBytes} bytes`);
  const reader = res.body?.getReader();
  if (!reader) throw new Error("empty reply");
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > maxBytes) {
      await reader.cancel().catch(() => undefined);
      throw new Error(`larger than ${maxBytes} bytes`);
    }
    chunks.push(value);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new Error("not JSON");
  }
}

/** Loopback, private, link-local, CGNAT, multicast, reserved and unspecified addresses, IPv4 and IPv6 (incl. mapped IPv4). */
export function isPrivateAddress(addr: string): boolean {
  const a = addr.toLowerCase();
  const v4 = a.startsWith("::ffff:") ? a.slice(7) : a;
  if (isIP(v4) === 4) {
    const [p, q] = v4.split(".").map(Number) as [number, number];
    return p === 0 || p === 10 || p === 127 || (p === 100 && q >= 64 && q <= 127) || (p === 169 && q === 254) || (p === 172 && q >= 16 && q <= 31) || (p === 192 && q === 168) || (p === 192 && q === 0) || (p === 198 && (q === 18 || q === 19)) || p >= 224;
  }
  if (isIP(a) === 6) return a === "::" || a === "::1" || /^f[cd]/.test(a) || /^fe[89ab]/.test(a) || /^ff/.test(a) || a.startsWith("64:ff9b:") || a.startsWith("2001:db8");
  return true; // not an address at all: refuse
}
