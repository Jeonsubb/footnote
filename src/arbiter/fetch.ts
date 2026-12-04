import { lookup } from "node:dns/promises";
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { isIP } from "node:net";
import { isPrivateAddress } from "../shared/safefetch.ts";

/**
 * Fetches the exact bytes of a small document someone else named on the ledger (claim evidence, a batch file),
 * as the arbiter needs them for hashing (design 005, review decisions 6 and 7):
 *  - http(s) only, no credentials, no redirects;
 *  - the host is resolved once, every address must be public unless the host is listed in `allowHosts`, and the
 *    connection goes to the address that was checked (no second lookup, so DNS rebinding cannot redirect it);
 *  - the body is abandoned past `maxBytes`; errors never quote the body.
 */
export async function fetchExactText(uri: string, opts: { maxBytes?: number; timeoutMs?: number; allowHosts?: string[] } = {}): Promise<string> {
  const maxBytes = opts.maxBytes ?? 512 * 1024;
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
  const addrs = isIP(host) ? [{ address: host, family: isIP(host) }] : await lookup(host, { all: true, verbatim: true }).catch(() => []);
  if (!addrs.length) throw new Error("host does not resolve");
  if (!allowed && addrs.some((a) => isPrivateAddress(a.address))) throw new Error("host resolves to a private or reserved address");
  const pinned = addrs[0]!;
  const request = url.protocol === "https:" ? httpsRequest : httpRequest;
  return new Promise<string>((resolvePromise, reject) => {
    // a whole-request deadline, not only an idle timeout: one slow server cannot stall the arbiter (code review M9)
    const deadline = setTimeout(() => {
      req.destroy(new Error("took longer than the deadline"));
    }, (opts.timeoutMs ?? 5000) * 2);
    const req = request(
      url,
      {
        method: "GET",
        headers: { accept: "application/json" },
        timeout: opts.timeoutMs ?? 5000,
        // connect to the address that was checked, whatever DNS says now
        lookup: (_h: string, o: unknown, cb: (err: Error | null, address: string | { address: string; family: number }[], family?: number) => void) =>
          (o as { all?: boolean })?.all ? cb(null, [{ address: pinned.address, family: pinned.family }]) : cb(null, pinned.address, pinned.family),
      },
      (res) => {
        if ((res.statusCode ?? 0) >= 300) {
          res.resume();
          reject(new Error(res.statusCode! < 400 ? "redirects are not followed" : `HTTP ${res.statusCode}`));
          return;
        }
        const declared = Number(res.headers["content-length"] ?? "0");
        if (declared > maxBytes) {
          res.destroy();
          reject(new Error(`larger than ${maxBytes} bytes`));
          return;
        }
        const chunks: Buffer[] = [];
        let size = 0;
        res.on("data", (b: Buffer) => {
          size += b.length;
          if (size > maxBytes) {
            res.destroy();
            reject(new Error(`larger than ${maxBytes} bytes`));
            return;
          }
          chunks.push(b);
        });
        res.on("end", () => resolvePromise(Buffer.concat(chunks).toString("utf8")));
        res.on("error", () => reject(new Error("the reply was cut off")));
      },
    );
    req.on("timeout", () => req.destroy(new Error("timed out")));
    req.on("error", (e) => reject(new Error(e.message.slice(0, 80))));
    req.on("close", () => clearTimeout(deadline));
    req.end();
  });
}
