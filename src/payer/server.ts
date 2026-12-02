/** Web app and HTTP API of the answering agent. */
import { readFileSync, existsSync } from "node:fs";
import { extname, resolve } from "node:path";
import { timingSafeEqual } from "node:crypto";
import { serve } from "@hono/node-server";
import { Hono } from "hono";
import { formatEther, type Hex } from "viem";
import { publicClient } from "../chain/client.ts";
import { llmAvailable, pickModel } from "../llm/anthropic.ts";
import { envOpt, paths, settings } from "../shared/config.ts";
import { clientIp, HttpError, RateLimiter } from "../shared/http.ts";
import { toJson } from "../shared/store.ts";
import { ask, auditAnswer, discoverPublishers, getAnswer, hspStatus, ledgerRows, listAnswers, payerAddress } from "./agent.ts";
import { approveIntent, advanceIntent, currentOperatorCode, dismissIntent, releaseIntent, listIntents, prepareSettlement, publicIntent, runIntent, settlementsView, startSweeper, submitIntent } from "./settle.ts";

const MIME: Record<string, string> = { ".html": "text/html; charset=utf-8", ".css": "text/css; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".svg": "image/svg+xml", ".png": "image/png", ".ico": "image/x-icon" };

/** Small fixed-window limiter: the public demo spends testnet gas and model calls. */
const limiter = new RateLimiter();
const allow = (key: string, max: number, windowMs: number): boolean => limiter.allow(key, max, windowMs);

/**
 * Moving money needs the operator. In real mode a token is mandatory; in simulator mode the routes
 * stay open unless a token is configured, so visitors can try the flow with test tokens.
 */
function requireOperator(header: string | undefined): void {
  const token = settings.operatorToken();
  if (!token) {
    if (settings.hspMode() === "real") throw new HttpError(503, "settlement is disabled: OPERATOR_TOKEN is not configured on this server");
    return;
  }
  const given = Buffer.from(header ?? "");
  const want = Buffer.from(token);
  if (given.length !== want.length || !timingSafeEqual(given, want)) throw new HttpError(401, "operator token required");
}

export function buildPayerApp(): Hono {
  const app = new Hono();
  const json = (c: any, body: unknown, status = 200) => c.body(toJson(body), status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
  const ip = clientIp;
  app.onError((e, c) => (e instanceof HttpError ? json(c, { error: e.message, ...e.extra }, e.status) : json(c, { error: e.message.split("\n")[0] }, 500)));

  app.get("/api/status", async (c) => {
    const [hsp, balance, publishers] = await Promise.all([hspStatus(), publicClient().getBalance({ address: payerAddress() }), discoverPublishers().catch(() => [])]);
    return json(c, {
      hsp,
      llm: llmAvailable() ? { enabled: true, answerModel: await pickModel("answer"), judgeModel: await pickModel("judge") } : { enabled: false, note: "no model key configured: answers quote passages directly and support is checked lexically" },
      chain: { id: settings.chainId(), explorer: settings.explorer(), ledger: settings.ledger() },
      payer: { address: payerAddress(), gas: formatEther(balance) },
      policy: { maxPerSettlement: settings.maxPerSettlement(), maxPerDay: settings.maxPerDay(), minSettlement: settings.minSettlement() },
      publishers: publishers.length,
      operatorTokenRequired: Boolean(settings.operatorToken()) || settings.hspMode() === "real",
    });
  });

  /** What the gateway wants a person to have confirmed: merchant name, payer, recipients. */
  app.get("/api/operator", async (c) => {
    const publishers = await discoverPublishers(true);
    const code = await currentOperatorCode();
    return json(c, {
      hspMode: settings.hspMode(),
      merchantName: settings.merchantName(),
      payer: payerAddress(),
      payees: publishers.map((p) => ({ name: p.name, sourceId: p.sourceId, payTo: p.onChain.payTo })),
      code,
      confirmed: settings.operatorConfirmed() === code,
      needed: settings.hspMode() === "real",
    });
  });

  app.post("/api/ask", async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as { question?: string };
    const question = (body.question ?? "").trim();
    if (question.length < 2 || question.length > 300) return json(c, { error: "question must be 2 to 300 characters" }, 400);
    if (!allow(`ask:${ip(c)}`, 8, 10 * 60_000) || !allow("ask:*", 60, 3600_000) || !allow("ask:day", 300, 24 * 3600_000)) return json(c, { error: "too many questions for now, please try again in a few minutes" }, 429);
    return json(c, await ask(question));
  });

  app.get("/api/answers", (c) => json(c, listAnswers().slice(0, Number(c.req.query("limit") ?? 20))));
  app.get("/api/answers/:id", (c) => {
    const a = getAnswer(c.req.param("id"));
    return a ? json(c, a) : json(c, { error: "no such answer" }, 404);
  });
  app.post("/api/answers/:id/audit", async (c) => json(c, await auditAnswer(c.req.param("id"))));

  app.get("/api/ledger", async (c) =>
    json(c, (await ledgerRows()).map((r) => ({ slug: r.publisher.slug, name: r.publisher.name, note: r.publisher.note, sourceId: r.publisher.sourceId, agentUrl: r.publisher.onChain.uri, payTo: r.publisher.onChain.payTo, pricePerCitation: r.publisher.onChain.pricePerCitation, passageCount: r.publisher.onChain.passageCount, contentRoot: r.publisher.onChain.contentRoot, version: r.publisher.onChain.version, tab: r.tab, outstanding: r.outstanding }))),
  );

  // --- settlement: prepare (nothing signed), approve (sign), submit (execute) ---
  const settleBody = async (c: any) => {
    requireOperator(c.req.header("x-operator-token"));
    if (!allow(`settle:${ip(c)}`, 30, 10 * 60_000)) throw new HttpError(429, "too many settlement requests, please wait a few minutes");
    return (await c.req.json().catch(() => ({}))) as { sourceId?: string; id?: string };
  };
  app.post("/api/settle/prepare", async (c) => {
    const body = await settleBody(c);
    if (!body.sourceId || !/^0x[0-9a-fA-F]{64}$/.test(body.sourceId)) throw new HttpError(400, "sourceId is required");
    return json(c, publicIntent(await prepareSettlement(body.sourceId as Hex)));
  });
  app.post("/api/settle/approve", async (c) => {
    const body = await settleBody(c);
    if (!body.id) throw new HttpError(400, "id is required");
    return json(c, publicIntent(await approveIntent(body.id)));
  });
  app.post("/api/settle/submit", async (c) => {
    const body = await settleBody(c);
    if (!body.id) throw new HttpError(400, "id is required");
    const intent = await submitIntent(body.id);
    void runIntent(intent.id).catch(() => undefined); // continues in the background; the UI polls
    return json(c, publicIntent(intent));
  });
  app.post("/api/settle/resume", async (c) => {
    const body = await settleBody(c);
    if (!body.id) throw new HttpError(400, "id is required");
    return json(c, publicIntent(await advanceIntent(body.id)));
  });
  app.post("/api/settle/dismiss", async (c) => {
    const body = await settleBody(c);
    if (!body.id) throw new HttpError(400, "id is required");
    return json(c, publicIntent(await dismissIntent(body.id)));
  });
  app.post("/api/settle/release", async (c) => {
    const body = await settleBody(c);
    if (!body.id) throw new HttpError(400, "id is required");
    return json(c, publicIntent(await releaseIntent(body.id)));
  });
  app.get("/api/settle/intents", (c) => json(c, listIntents().slice(0, 50).map(publicIntent)));
  app.get("/api/settlements", (c) => json(c, settlementsView().slice(0, 50)));

  app.get("/*", (c) => {
    const path = c.req.path === "/" ? "/index.html" : c.req.path;
    const file = resolve(paths.web, `.${path}`);
    if (!file.startsWith(paths.web) || !existsSync(file)) return c.text("not found", 404);
    return c.body(readFileSync(file), 200, { "content-type": MIME[extname(file)] ?? "application/octet-stream", "cache-control": "no-cache" });
  });
  return app;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const port = settings.payerPort();
  serve({ fetch: buildPayerApp().fetch, port, hostname: envOpt("BIND_HOST") ?? "127.0.0.1" });
  startSweeper();
  console.log(`answering agent on http://127.0.0.1:${port}  payer ${payerAddress()}  HSP ${settings.hspMode()}`);
}
