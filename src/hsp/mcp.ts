/**
 * Minimal MCP client for the Streamable HTTP transport.
 * It only does what the payment flow needs: initialize, list tools, call tools.
 */
export interface McpTool {
  name: string;
  description?: string;
  inputSchema?: { type?: string; properties?: Record<string, unknown>; required?: string[] };
}

export class McpError extends Error {
  constructor(message: string, readonly detail?: unknown, readonly status?: number, readonly code?: number) {
    super(message);
  }
}

export class McpClient {
  private sessionId: string | undefined;
  private protocolVersion = "2025-03-26";
  private nextId = 1;
  private ready: Promise<void> | undefined;
  readonly tools = new Map<string, McpTool>();

  constructor(readonly url: string, private readonly clientName = "footnote") {}

  connect(): Promise<void> {
    this.ready ??= this.handshake().catch((e) => {
      this.ready = undefined;
      throw e;
    });
    return this.ready;
  }

  private async handshake(): Promise<void> {
    const init = (await this.rpc("initialize", {
      protocolVersion: this.protocolVersion,
      capabilities: {},
      clientInfo: { name: this.clientName, version: "0.1.0" },
    })) as { protocolVersion?: string };
    if (init?.protocolVersion) this.protocolVersion = init.protocolVersion;
    await this.post({ jsonrpc: "2.0", method: "notifications/initialized" });
    const listed = (await this.rpc("tools/list", {})) as { tools?: McpTool[] };
    this.tools.clear();
    for (const t of listed.tools ?? []) this.tools.set(t.name, t);
  }

  /**
   * Calls a tool and returns its parsed payload (structured content, or the JSON in its text).
   * The gateway wraps results as {code, msg, data}; any non-zero code is an error even when the
   * MCP error flag is not set.
   */
  async callTool<T = unknown>(name: string, args: Record<string, unknown>): Promise<T> {
    try {
      return await this.callOnce<T>(name, args);
    } catch (e) {
      // a session the server no longer knows shows up as 400/404: handshake again and retry once
      if (e instanceof McpError && (e.status === 400 || e.status === 404) && this.sessionId) {
        this.sessionId = undefined;
        this.ready = undefined;
        return this.callOnce<T>(name, args);
      }
      throw e;
    }
  }

  private async callOnce<T>(name: string, args: Record<string, unknown>): Promise<T> {
    await this.connect();
    const res = (await this.rpc("tools/call", { name, arguments: args })) as {
      content?: { type: string; text?: string }[];
      structuredContent?: unknown;
      isError?: boolean;
    };
    const text = (res.content ?? []).filter((c) => c.type === "text").map((c) => c.text ?? "").join("\n");
    let payload: unknown = res.structuredContent;
    if (payload === undefined) {
      try {
        payload = JSON.parse(text);
      } catch {
        payload = text;
      }
    }
    const env = payload && typeof payload === "object" ? (payload as { code?: unknown; msg?: unknown }) : undefined;
    const code = typeof env?.code === "number" ? env.code : undefined;
    if (code !== undefined && code !== 0) throw new McpError(`${name} failed (${code}): ${String(env?.msg ?? "")}`.trim(), payload, undefined, code);
    if (res.isError) {
      // the live gateway reports some refusals as a tool error whose text is "gateway code 30001: ..."; the code is taken from it
      const inText = /gateway code (\d{3,6})\b/.exec(text)?.[1];
      throw new McpError(`${name} failed: ${text || JSON.stringify(payload)}`.slice(0, 400), payload, undefined, inText ? Number(inText) : undefined);
    }
    return payload as T;
  }

  private async rpc(method: string, params: unknown): Promise<unknown> {
    const id = this.nextId++;
    const reply = await this.post({ jsonrpc: "2.0", id, method, params }, id);
    if (!reply) throw new McpError(`${method}: empty reply`);
    if (reply.error) throw new McpError(`${method}: ${reply.error.message ?? "error"}`, reply.error);
    return reply.result;
  }

  private async post(body: unknown, expectId?: number): Promise<{ result?: unknown; error?: { message?: string } } | undefined> {
    const headers: Record<string, string> = {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
    };
    if (this.sessionId) {
      headers["mcp-session-id"] = this.sessionId;
      headers["mcp-protocol-version"] = this.protocolVersion;
    }
    let res: Response;
    try {
      res = await fetch(this.url, { method: "POST", headers, body: JSON.stringify(body), signal: AbortSignal.timeout(60_000) });
    } catch (e) {
      throw new McpError(`cannot reach ${this.url}: ${(e as Error).message}`);
    }
    const sid = res.headers.get("mcp-session-id");
    if (sid) this.sessionId = sid;
    if (res.status === 202 || res.status === 204) return undefined;
    const text = await res.text();
    if (!res.ok) {
      const hint = res.status === 403 ? " (403: this IP is probably not on the gateway allowlist)" : "";
      throw new McpError(`HTTP ${res.status} from ${this.url}${hint}`, text.slice(0, 300), res.status);
    }
    const type = res.headers.get("content-type") ?? "";
    if (type.includes("text/event-stream")) {
      for (const event of text.split(/\r?\n\r?\n/)) {
        const data = event.split(/\r?\n/).filter((l) => l.startsWith("data:")).map((l) => l.slice(5).trim()).join("");
        if (!data) continue;
        try {
          const msg = JSON.parse(data);
          if (expectId === undefined || msg.id === expectId) return msg;
        } catch {
          /* not a JSON event */
        }
      }
      return undefined;
    }
    if (!text) return undefined;
    return JSON.parse(text);
  }
}
