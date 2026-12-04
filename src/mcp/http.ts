/**
 * Footnote MCP over HTTP (the "Streamable HTTP" transport, JSON responses only, no streams).
 * Mount at POST /mcp:
 *   - the body is one JSON-RPC message or a batch;
 *   - a result of `undefined` means "notification only": answer 202 with an empty body;
 *   - anything else is sent back as JSON with status 200.
 * GET /mcp may answer 405: this server opens no server-to-client stream.
 */
import { defaultContext, handlePayload, PARSE_ERROR, type ToolContext } from "./tools.ts";

export interface McpRequestContext extends Partial<Pick<ToolContext, "baseUrl" | "publicUrl" | "fetch" | "timeoutMs">> {
  /** The caller's address, for rate limits. */
  ip?: string;
  /**
   * Rate limit hook (e.g. the payer app's RateLimiter.allow). When given, footnote_ask is limited with
   * allow(`mcp-ask:${ip}`, 8, 600000) and footnote_audit with allow(`mcp-audit:${ip}`, 10, 600000);
   * a refused call is answered as a tool error.
   */
  allow?: (key: string, max: number, windowMs: number) => boolean;
}

/**
 * `body` is the parsed request body; pass the raw string instead and it is parsed here (a parse
 * error is answered as JSON-RPC requires). `baseUrl` defaults to FOOTNOTE_URL (or the public demo);
 * a server that mounts this should point it at itself, e.g. { baseUrl: "http://127.0.0.1:47100" }.
 */
export async function handleMcpRequest(body: unknown, ctx: McpRequestContext = {}): Promise<unknown> {
  const full: ToolContext = { ...defaultContext(), ...Object.fromEntries(Object.entries(ctx).filter(([, v]) => v !== undefined)) };
  let payload = body;
  if (typeof body === "string") {
    try {
      payload = JSON.parse(body);
    } catch {
      return PARSE_ERROR;
    }
  }
  return handlePayload(payload, full);
}
