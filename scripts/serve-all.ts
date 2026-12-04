// Runs the answering agent, the publisher agents and the arbiter in one process (design 005 side deployment at /v3/,
// on a small server that already runs v1 and v2). Each keeps its own port and routes, exactly as when run on its own.
import { serve } from "@hono/node-server";
import { buildArbiterApp, runOnce } from "../src/arbiter/server.ts";
import { startDiscovery } from "../src/payer/discovery.ts";
import { buildPayerApp, startFlusher } from "../src/payer/server.ts";
import { startSweeper } from "../src/payer/settle.ts";
import { buildPublisherApp } from "../src/publisher/server.ts";
import { envOpt, settings } from "../src/shared/config.ts";
import { assertProductionProfile, isProduction } from "../src/shared/production.ts";

assertProductionProfile("footnote (all services)");
const host = envOpt("BIND_HOST") ?? "127.0.0.1";
const pubPort = settings.publisherPort();
serve({ fetch: buildPublisherApp().fetch, port: pubPort, hostname: host });
setInterval(() => void fetch(`http://127.0.0.1:${pubPort}/pub`).then((r) => r.json()).then((list: { slug: string }[]) => Promise.all(list.map((x) => fetch(`http://127.0.0.1:${pubPort}/pub/${x.slug}/batches`).catch(() => undefined)))).catch(() => undefined), 5 * 60_000);
serve({ fetch: buildPayerApp().fetch, port: settings.payerPort(), hostname: host });
startSweeper();
startFlusher();
startDiscovery();
const arbiterPort = Number(envOpt("ARBITER_PORT") ?? "47103");
serve({ fetch: buildArbiterApp().fetch, port: arbiterPort, hostname: host });
if (envOpt("ARBITER_AUTO") === "1") {
  if (isProduction()) throw new Error("ARBITER_AUTO=1 is refused with HSP_ENV=production");
  setInterval(() => void runOnce().catch((e) => console.error(`[arbiter] run: ${(e as Error).message.slice(0, 200)}`)), 60_000);
}
console.log(`footnote: publishers :${pubPort}, answering agent :${settings.payerPort()}, arbiter :${arbiterPort}, ledger ${settings.ledger()}`);
