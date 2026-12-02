// Runs every service in one process for local development:
// the HSP simulator (when HSP_MODE=sim), the publisher agents and the answering agent.
import { serve } from "@hono/node-server";
import { settings } from "../src/shared/config.ts";

process.env.PUBLISHER_URL_OVERRIDE ??= `http://127.0.0.1:${settings.publisherPort()}`;
if (settings.hspMode() === "sim") {
  const { buildSimApp } = await import("../src/hsp/sim/server.ts");
  serve({ fetch: buildSimApp().fetch, port: settings.simPort(), hostname: "127.0.0.1" });
  console.log(`simulator  http://127.0.0.1:${settings.simPort()}/mcp`);
}
const { buildPublisherApp } = await import("../src/publisher/server.ts");
serve({ fetch: buildPublisherApp().fetch, port: settings.publisherPort(), hostname: "127.0.0.1" });
console.log(`publishers http://127.0.0.1:${settings.publisherPort()}/pub`);
const { buildPayerApp } = await import("../src/payer/server.ts");
serve({ fetch: buildPayerApp().fetch, port: settings.payerPort(), hostname: "127.0.0.1" });
(await import("../src/payer/settle.ts")).startSweeper();
console.log(`web        http://127.0.0.1:${settings.payerPort()}`);
