/**
 * Footnote MCP server over stdio: newline-delimited JSON-RPC on stdin and stdout, logs on stderr.
 *   FOOTNOTE_URL=http://43.200.46.88 npx tsx src/mcp/stdio.ts
 */
import { createInterface } from "node:readline";
import { defaultContext, handlePayload, PARSE_ERROR, SERVER_INFO, type ToolContext } from "./tools.ts";

export function serveStdio(ctx: ToolContext = defaultContext(), input: NodeJS.ReadableStream = process.stdin, output: NodeJS.WritableStream = process.stdout, log: (s: string) => void = (s) => process.stderr.write(`${s}\n`)): Promise<void> {
  const write = (msg: unknown) => output.write(`${JSON.stringify(msg)}\n`);
  const rl = createInterface({ input, crlfDelay: Infinity });
  const pending = new Set<Promise<void>>();
  rl.on("line", (line) => {
    if (!line.trim()) return;
    let payload: unknown;
    try {
      payload = JSON.parse(line);
    } catch {
      write(PARSE_ERROR);
      return;
    }
    // each message is handled on its own, so a slow footnote_ask does not hold up a ping
    const p = handlePayload(payload, ctx)
      .then((res) => void (res !== undefined && write(res)))
      .catch((e) => log(`[footnote-mcp] ${(e as Error).message}`))
      .finally(() => pending.delete(p));
    pending.add(p);
  });
  return new Promise((resolve) =>
    rl.on("close", async () => {
      await Promise.all(pending);
      resolve();
    }),
  );
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const ctx = defaultContext();
  process.stderr.write(`[footnote-mcp] ${SERVER_INFO.name} ${SERVER_INFO.version} on stdio, Footnote at ${ctx.baseUrl}\n`);
  await serveStdio(ctx);
}
