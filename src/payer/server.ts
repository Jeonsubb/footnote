/** Web app and HTTP API of the answering agent. */
import { readFileSync, existsSync } from "node:fs";
import { extname, resolve } from "node:path";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { serve } from "@hono/node-server";
import { Hono } from "hono";
import { formatEther, type Hex } from "viem";
import { publicClient } from "../chain/client.ts";
import { llmAvailable, pickModel } from "../llm/anthropic.ts";
import { envOpt, paths, settings } from "../shared/config.ts";
import { clientIp, HttpError, RateLimiter } from "../shared/http.ts";
import { toJson } from "../shared/store.ts";
import { handleMcpRequest } from "../mcp/http.ts";
import { assertProductionProfile, isProduction } from "../shared/production.ts";
import { getSource, minBond } from "../chain/ledger.ts";
import { admit, admittedSources, block, blockList, configuredTrustList } from "../shared/trust.ts";
import { ask, auditAnswer, discoverPublishers, forgetHeld, getAnswer, hspStatus, ingestForTraining, ledgerRows, listAnswers, markBatched, markReads, markStale, payerAccount, payerAddress } from "./agent.ts";
import { checkCandidate, discoverOpen, openDiscoveryOn, openSources, setOpenStatus, startDiscovery } from "./discovery.ts";
import { dueSources, flushSourceLocked, queued, readBatchFile, recordMode, type FlushNotes } from "./batch.ts";
import { acceptClaimFor, listClaims, refuteClaimFor, setClaimFlush, syncRulings } from "./claims.ts";
import { approveIntent, approveMany, advanceIntent, currentOperatorCode, dismissIntent, payeeCode, releaseIntent, listIntents, prepareAll, prepareSettlement, publicIntent, runIntent, setBeforePrepare, settlementsView, startSweeper, submitIntent, submitMany } from "./settle.ts";

/** Writes what is queued for a source (batched citations, reads) to the ledger; one flush at a time per source. */
export const flushFor = async (sourceId: Hex) => {
  const notes: FlushNotes = {};
  const r = await flushSourceLocked(payerAddress(), payerAccount(), sourceId, markBatched, notes);
  if (notes.stale?.length) markStale(notes.stale);
  if (r.reads && "tx" in r.reads) markReads(r.reads.receipts, r.reads.tx);
  return r;
};
setClaimFlush((sourceId) => flushFor(sourceId));
setBeforePrepare(async (sourceId) => {
  const q = queued(sourceId);
  if (q.citations || q.reads || q.training) await flushFor(sourceId);
});

/** Flushes every source whose queue is due, and takes in upheld rulings, every minute. */
export function startFlusher(everyMs = 60_000): NodeJS.Timeout {
  return setInterval(() => {
    void Promise.all(dueSources().map((s) => flushFor(s).catch(() => undefined)));
    void syncRulings().catch(() => 0);
  }, everyMs);
}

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

/**
 * The MCP tools call this app's own HTTP API over loopback. Their callers are already limited per address
 * at the MCP level (mcp-ask:<ip>), so those internal calls carry this per-process secret and skip the
 * per-address bucket of the routes they call; the global buckets still apply.
 */
/** Where the MCP tools reach this app's API: itself, on its own port (MCP_SELF_URL overrides, e.g. in tests). */
const mcpBase = () => envOpt("MCP_SELF_URL") ?? `http://127.0.0.1:${settings.payerPort()}`;

const INTERNAL_SECRET = randomBytes(24).toString("hex");
const internalCall = (header: string | undefined): boolean => {
  const given = Buffer.from(header ?? "");
  const want = Buffer.from(INTERNAL_SECRET);
  return given.length === want.length && timingSafeEqual(given, want);
};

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
      recordMode: recordMode(),
      production: isProduction(), // real money: the web app shows a banner
      queued: queued(),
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
      // the code covers the configured sources; admitted open sources are confirmed one by one when they are admitted (design 005, decision 11)
      payees: publishers.filter((p) => configuredTrustList().some((t) => t.sourceId.toLowerCase() === p.sourceId)).map((p) => ({ name: p.name, sourceId: p.sourceId, payTo: p.onChain.payTo })),
      admitted: admittedSources().map((a) => ({ sourceId: a.sourceId, origin: a.origin, owner: a.owner, payTo: a.payTo, code: a.code, admittedAt: a.admittedAt })),
      code,
      confirmed: settings.operatorConfirmed() === code,
      needed: settings.hspMode() === "real",
    });
  });

  app.post("/api/ask", async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as { question?: string };
    const question = (body.question ?? "").trim();
    if (question.length < 2 || question.length > 300) return json(c, { error: "question must be 2 to 300 characters" }, 400);
    const internal = internalCall(c.req.header("x-footnote-internal"));
    if ((!internal && !allow(`ask:${ip(c)}`, 8, 10 * 60_000)) || !allow("ask:*", 60, 3600_000) || !allow("ask:day", 300, 24 * 3600_000)) return json(c, { error: "too many questions for now, please try again in a few minutes" }, 429);
    return json(c, await ask(question));
  });

  app.get("/api/answers", (c) => json(c, listAnswers().slice(0, Number(c.req.query("limit") ?? 20))));
  app.get("/api/answers/:id", (c) => {
    const a = getAnswer(c.req.param("id"));
    return a ? json(c, a) : json(c, { error: "no such answer" }, 404);
  });
  app.post("/api/answers/:id/audit", async (c) => {
    if (!internalCall(c.req.header("x-footnote-internal")) && !allow(`audit:${ip(c)}`, 10, 10 * 60_000)) throw new HttpError(429, "too many audits, please try again in a few minutes");
    const body = (await c.req.json().catch(() => ({}))) as { claim?: unknown };
    // asking publishers to file claims against this agent is an operator's demonstration, not a visitor's button
    if (body.claim === true) requireOperator(c.req.header("x-operator-token"));
    return json(c, await auditAnswer(c.req.param("id"), { claim: body.claim === true }));
  });

  // --- MCP over HTTP: the same tools as `npm run mcp`, with the ask and audit limits ---
  app.post("/mcp", async (c) => {
    const body = await c.req.text();
    if (body.length > 64_000) throw new HttpError(413, "request body too large");
    // the tools' own calls to this app carry the internal secret (see INTERNAL_SECRET)
    // /pub belongs to the publisher service (nginx routes it there in production); everything else is this app
    const internalFetch = ((url: string, init: { method?: string; headers?: Record<string, string>; body?: string; signal?: AbortSignal } = {}) => {
      const base = mcpBase().replace(/\/$/, "");
      if (url.startsWith(`${base}/pub`)) return fetch(`${settings.publisherBase().replace(/\/$/, "")}${url.slice(base.length)}`, init);
      return fetch(url, { ...init, headers: { ...(init.headers ?? {}), "x-footnote-internal": INTERNAL_SECRET } });
    }) as unknown as Parameters<typeof handleMcpRequest>[1] extends infer C ? (C extends { fetch?: infer F } ? F : never) : never;
    const reply = await handleMcpRequest(body, { baseUrl: mcpBase(), publicUrl: envOpt("PAYER_PUBLIC_URL"), ip: ip(c), allow, fetch: internalFetch });
    return reply === undefined ? c.body(null, 202) : json(c, reply);
  });
  app.get("/mcp", (c) => c.body(null, 405, { allow: "POST" }));

  // --- batched records (design 004, A3/A4): the files the ledger points at, and the queue ---
  app.get("/api/batches/:root", (c) => {
    const f = readBatchFile(c.req.param("root"));
    return f ? json(c, f) : json(c, { error: "no such batch" }, 404);
  });
  app.get("/api/batches", (c) => json(c, { mode: recordMode(), queued: queued() }));
  app.post("/api/batches/flush", async (c) => {
    requireOperator(c.req.header("x-operator-token"));
    const all = await discoverPublishers(false, { forSettling: true });
    return json(c, { results: await Promise.all(all.filter((p) => queued(p.sourceId).citations || queued(p.sourceId).reads).map((p) => flushFor(p.sourceId))) });
  });

  // --- claims against this agent (design 004, A5) ---
  app.get("/api/claims", async (c) => {
    if (!allow(`claims:${ip(c)}`, 30, 10 * 60_000)) throw new HttpError(429, "too many requests, please slow down");
    return json(c, await listClaims());
  });
  const claimId = (c: any) => {
    const id = Number(c.req.param("id"));
    if (!Number.isInteger(id) || id < 0) throw new HttpError(400, "claim id must be a number");
    return id;
  };
  /** Deciding a claim always needs the operator, also against the simulator (code review M7). */
  const requireClaimOperator = (header: string | undefined) => {
    if (!settings.operatorToken()) throw new HttpError(503, "deciding claims is disabled: OPERATOR_TOKEN is not configured on this server");
    requireOperator(header);
  };
  // --- open discovery (design 005, D; decisions 9 to 11): what was found, and the operator's admit and block ---
  app.get("/api/sources/open", (c) => json(c, { enabled: openDiscoveryOn(), list: openSources(), admitted: admittedSources(), blocked: blockList() }));
  app.post("/api/sources/discover", async (c) => {
    requireClaimOperator(c.req.header("x-operator-token"));
    if (!openDiscoveryOn()) throw new HttpError(409, "open discovery is off (PAYER_OPEN_DISCOVERY=1 turns it on)");
    return json(c, { list: await discoverOpen(true) });
  });
  const sourceIdParam = (c: any): Hex => {
    const id = String(c.req.param("id"));
    if (!/^0x[0-9a-fA-F]{64}$/.test(id)) throw new HttpError(400, "source id must be 32 bytes of hex");
    return id.toLowerCase() as Hex;
  };
  app.post("/api/sources/:id/admit", async (c) => {
    requireClaimOperator(c.req.header("x-operator-token"));
    const id = sourceIdParam(c);
    if (configuredTrustList().some((t) => t.sourceId.toLowerCase() === id)) throw new HttpError(409, "this source is already on the configured trust list");
    const onChain = await getSource(id);
    if (!onChain) throw new HttpError(404, "no such source on the ledger");
    // checked again now: what the operator admits is what holds at this moment
    const fresh = await checkCandidate(id, onChain, BigInt(envOpt("PAYER_OPEN_MIN_BOND") ?? (await minBond()).toString()));
    if (fresh.status !== "found" || !fresh.origin) throw new HttpError(409, `the source does not pass the checks: ${fresh.problems.join("; ") || fresh.status}`);
    const entry = { sourceId: id, owner: fresh.owner, payTo: fresh.payTo, origin: fresh.origin, code: payeeCode(id, fresh.payTo), name: fresh.name, admittedAt: new Date().toISOString(), checkedAt: fresh.checkedAt };
    admit(entry);
    setOpenStatus(id, "admitted");
    await discoverPublishers(true).catch(() => []);
    return json(c, { admitted: entry });
  });
  app.post("/api/sources/:id/block", async (c) => {
    requireClaimOperator(c.req.header("x-operator-token"));
    const id = sourceIdParam(c);
    const body = (await c.req.json().catch(() => ({}))) as { by?: unknown };
    const by = body.by === "owner" || body.by === "origin" ? body.by : "source";
    const known = openSources().find((o) => o.sourceId.toLowerCase() === id) ?? admittedSources().find((a) => a.sourceId.toLowerCase() === id);
    const onChain = await getSource(id).catch(() => null);
    if (by === "owner" && !onChain) throw new HttpError(404, "no such source on the ledger");
    if (by === "origin" && !known?.origin) throw new HttpError(409, "no proven origin is known for this source");
    block(by === "owner" ? { owner: onChain!.owner } : by === "origin" ? { origin: known!.origin } : { sourceId: id });
    setOpenStatus(id, "blocked");
    forgetHeld(id);
    await discoverPublishers(true).catch(() => []);
    return json(c, { blocked: blockList() });
  });

  // --- training ingestion (design 005, C; decision 13): one process holds the key and the queue ---
  app.post("/api/train/ingest", async (c) => {
    if (isProduction() && envOpt("PROD_ALLOW_TRAINING") !== "yes") throw new HttpError(403, "training ingestion is off in production unless PROD_ALLOW_TRAINING=yes");
    requireClaimOperator(c.req.header("x-operator-token"));
    const body = (await c.req.json().catch(() => ({}))) as { sourceId?: unknown; max?: unknown };
    if (typeof body.sourceId !== "string" || !/^0x[0-9a-fA-F]{64}$/.test(body.sourceId)) throw new HttpError(400, "sourceId (32 bytes of hex) is required");
    const max = Number.isInteger(body.max) ? Math.min(Math.max(body.max as number, 1), 1000) : 50;
    return json(c, await ingestForTraining(body.sourceId as Hex, max));
  });

  app.post("/api/claims/:id/accept", async (c) => {
    requireClaimOperator(c.req.header("x-operator-token"));
    return json(c, await acceptClaimFor(claimId(c)));
  });
  app.post("/api/claims/:id/refute", async (c) => {
    requireClaimOperator(c.req.header("x-operator-token"));
    const body = (await c.req.json().catch(() => ({}))) as { reason?: unknown };
    return json(c, await refuteClaimFor(claimId(c), typeof body.reason === "string" ? body.reason : undefined));
  });

  // --- one publisher's dashboard: what of its content was cited and read, owed and paid ---
  app.get("/api/publishers/:slug/stats", async (c) => {
    const slug = c.req.param("slug");
    const pub = (await discoverPublishers(false, { forSettling: true })).find((p) => p.slug === slug);
    if (!pub) return json(c, { error: "unknown publisher" }, 404);
    const terms = pub.reachable ? await fetch(`${pub.base}/terms`, { signal: AbortSignal.timeout(5000) }).then((r) => r.json()).catch(() => null) : null;
    const rows = await ledgerRows();
    const tab = rows.find((r) => r.publisher.sourceId === pub.sourceId)?.tab;
    const sid = pub.sourceId.toLowerCase();
    const mine = listAnswers().filter((a) => a.citations.some((x) => x.sourceId.toLowerCase() === sid) || (a.reads ?? []).some((r) => r.sourceId.toLowerCase() === sid));
    const passages = new Map<number, { index: number; url: string; kind?: string; loc?: string; cited: number; questions: { id: string; question: string }[] }>();
    for (const a of mine)
      for (const x of a.citations.filter((x) => x.sourceId.toLowerCase() === sid && x.billable)) {
        const e = passages.get(x.index) ?? { index: x.index, url: x.url, kind: x.kind, loc: x.loc, cited: 0, questions: [] };
        e.cited++;
        if (!e.questions.some((q) => q.id === a.id) && e.questions.length < 5) e.questions.push({ id: a.id, question: a.question });
        passages.set(x.index, e);
      }
    const claims = (await listClaims().catch(() => [])).filter((x) => x.sourceId.toLowerCase() === sid);
    return json(c, {
      slug: pub.slug,
      name: pub.name,
      sourceId: pub.sourceId,
      terms,
      onChain: pub.onChain,
      tab,
      queued: queued(pub.sourceId),
      answers: mine.length,
      reads: mine.flatMap((a) => (a.reads ?? []).filter((r) => r.sourceId.toLowerCase() === sid)).reduce((n, r) => n + r.passages, 0),
      trained: (tab as { trained?: bigint } | undefined)?.trained ?? 0n, // passages ingested for training and recorded on the ledger
      admitted: admittedSources().find((a) => a.sourceId.toLowerCase() === sid) ?? null,
      passages: [...passages.values()].sort((x, y) => y.cited - x.cited),
      batches: [...new Map(mine.flatMap((a) => a.charges.filter((x) => x.sourceId.toLowerCase() === sid && x.batch).map((x) => [x.batch!.id, x.batch!] as const))).values()],
      claims,
    });
  });

  app.get("/api/ledger", async (c) =>
    json(c, (await ledgerRows()).map((r) => ({ slug: r.publisher.slug, name: r.publisher.name, note: r.publisher.note, sourceId: r.publisher.sourceId, agentUrl: r.publisher.onChain.uri, payTo: r.publisher.onChain.payTo, pricePerCitation: r.publisher.onChain.pricePerCitation, pricePerRead: r.publisher.onChain.pricePerRead, passageCount: r.publisher.onChain.passageCount, contentRoot: r.publisher.onChain.contentRoot, version: r.publisher.onChain.version, active: r.publisher.onChain.active, retired: r.publisher.onChain.retired, bond: r.publisher.onChain.bond, reachable: r.publisher.reachable, kinds: r.publisher.kinds, tab: r.tab, outstanding: r.outstanding, queued: queued(r.publisher.sourceId) }))),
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
  // one approval for many payments: the list a person saw, each payment still checked on its own
  const idList = (body: unknown): string[] => {
    const ids = (body as { ids?: unknown }).ids;
    if (!Array.isArray(ids) || ids.length === 0 || ids.length > 20 || !ids.every((x) => typeof x === "string" && /^[0-9a-f]{16}$/.test(x))) throw new HttpError(400, "ids must be a list of 1 to 20 payment intent ids");
    return ids as string[];
  };
  app.post("/api/settle/prepare-all", async (c) => {
    await settleBody(c);
    const r = await prepareAll();
    return json(c, { prepared: r.prepared.map(publicIntent), skipped: r.skipped });
  });
  app.post("/api/settle/approve-all", async (c) => json(c, { results: await approveMany(idList(await settleBody(c))) }));
  app.post("/api/settle/submit-all", async (c) => {
    const results = await submitMany(idList(await settleBody(c)));
    for (const r of results) if (r.ok && r.id) void runIntent(r.id).catch(() => undefined);
    return json(c, { results });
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
  assertProductionProfile("answering agent");
  const port = settings.payerPort();
  serve({ fetch: buildPayerApp().fetch, port, hostname: envOpt("BIND_HOST") ?? "127.0.0.1" });
  startSweeper();
  startFlusher();
  startDiscovery();
  console.log(`answering agent on http://127.0.0.1:${port}  payer ${payerAddress()}  HSP ${settings.hspMode()}`);
}
