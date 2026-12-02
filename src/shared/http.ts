import { getConnInfo } from "@hono/node-server/conninfo";
import type { Context } from "hono";

/** An error that should reach the HTTP client with a specific status. */
export class HttpError extends Error {
  constructor(readonly status: number, message: string, readonly extra?: Record<string, unknown>) {
    super(message);
  }
}

/**
 * The address a request came from. The socket's address is used; a forwarded-for header is
 * believed only when the socket is this machine (our own reverse proxy), and then only the last
 * entry, which is the one the proxy wrote.
 */
export function clientIp(c: Context): string {
  let socket = "local"; // a request made in-process has no socket
  try {
    socket = getConnInfo(c).remote.address ?? "local";
  } catch {
    /* no socket */
  }
  const loopback = socket === "local" || socket === "127.0.0.1" || socket === "::1" || socket === "::ffff:127.0.0.1";
  const forwarded = c.req.header("x-forwarded-for");
  if (loopback && forwarded) return forwarded.split(",").pop()!.trim() || socket;
  return socket;
}

/** Sliding-window limiter. Keys that have been quiet for a day are dropped, so it cannot grow without bound. */
export class RateLimiter {
  private readonly hits = new Map<string, number[]>();

  allow(key: string, max: number, windowMs: number): boolean {
    const now = Date.now();
    const list = (this.hits.get(key) ?? []).filter((t) => now - t < windowMs);
    const ok = list.length < max;
    if (ok) list.push(now);
    this.hits.set(key, list);
    if (this.hits.size > 20_000) for (const [k, l] of this.hits) if (l.length === 0 || now - l[l.length - 1]! > 24 * 3600_000) this.hits.delete(k);
    return ok;
  }
}

/** The request body as a plain JSON object, or a 400. */
export async function jsonObject(c: Context): Promise<Record<string, unknown>> {
  const body = (await c.req.json().catch(() => null)) as unknown;
  if (body === null || typeof body !== "object" || Array.isArray(body)) throw new HttpError(400, "the request body must be a JSON object");
  return body as Record<string, unknown>;
}
