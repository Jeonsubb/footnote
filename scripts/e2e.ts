// End-to-end run: starts the simulator (when HSP_MODE=sim) and the publisher agents in this
// process, then lets the paying agent answer a question, record citations and settle.
// The chain is whatever .env points at (HSK testnet by default).
import { serve } from "@hono/node-server";
import { formatUnits } from "viem";
import { settings } from "../src/shared/config.ts";

process.env.PUBLISHER_URL_OVERRIDE ??= `http://127.0.0.1:${settings.publisherPort()}`;
const servers: { close: () => void }[] = [];
if (settings.hspMode() === "sim") {
  const { buildSimApp } = await import("../src/hsp/sim/server.ts");
  servers.push(serve({ fetch: buildSimApp().fetch, port: settings.simPort(), hostname: "127.0.0.1" }));
}
const { buildPublisherApp } = await import("../src/publisher/server.ts");
servers.push(serve({ fetch: buildPublisherApp().fetch, port: settings.publisherPort(), hostname: "127.0.0.1" }));
const agent = await import("../src/payer/agent.ts");
const usd = (v: bigint) => `$${formatUnits(v, 6)}`;

try {
  const question = process.argv.slice(2).join(" ") || "신호등 주기 문제에서 왜 최소공배수까지만 확인하면 되나요? 오버플로는 어떻게 피하나요?";
  console.log(`HSP mode: ${settings.hspMode()}  payer: ${agent.payerAddress()}\n\nQ: ${question}\n`);
  const a = await agent.ask(question);
  console.log(`answer ${a.id}  (${a.mode}${a.model ? ` ${a.model}` : ""})`);
  a.sentences.forEach((s, i) => console.log(`  ${i + 1}. ${s.text}`));
  console.log("\ncitations:");
  for (const c of a.citations) console.log(`  [${c.billable ? "billable" : "rejected"}] ${c.publisher} #${c.index}  proof=${c.proofOk} quote=${c.quoteOk} support=${c.supportOk} (${c.supportBy})${c.reason ? `  -> ${c.reason}` : ""}`);
  console.log("\ncharges recorded on-chain:");
  for (const ch of a.charges) console.log(`  ${ch.publisher}: ${ch.count} x ${usd(ch.pricePerCitation)} = ${usd(ch.amount)}  ${ch.recordTx ?? `ERROR ${ch.error}`}`);

  console.log("\naudit by publishers:");
  for (const r of await agent.auditAnswer(a.id)) console.log(`  ${r.publisher}: ${r.ok ? "nothing unrecorded" : `UNRECORDED ${JSON.stringify(r.unrecorded)}`}`);

  console.log("\nsettling through HSP (prepare, approve, submit):");
  const settle = await import("../src/payer/settle.ts");
  const done = [];
  for (const row of await agent.ledgerRows()) {
    if (row.outstanding <= 0n) continue;
    const review = await settle.prepareSettlement(row.publisher.sourceId);
    console.log(`  ${review.publisher}: pay ${review.tokenTotalRaw} ${review.token.symbol} units on ${review.token.network} to ${review.payTo}`);
    for (const c of review.checks) console.log(`     [${c.ok === true ? "ok" : c.ok}] ${c.label}${c.detail ? ` (${c.detail})` : ""}`);
    await settle.approveIntent(review.id); // this script stands in for the person pressing the two buttons
    await settle.submitIntent(review.id);
    const s = await settle.runIntent(review.id, 240_000, 2_000);
    done.push(s);
    console.log(`     ${s.state}  payment ${s.paymentRequestId}\n     transfer ${s.txHash}\n     report   ${s.reportTx}\n     confirm  ${s.confirmTx ?? s.note}`);
  }

  console.log("\ntabs after settlement:");
  for (const r of await agent.ledgerRows()) console.log(`  ${r.publisher.name}: due ${usd(r.tab.due)}  paid ${usd(r.tab.paid)}  citations ${r.tab.citations}`);
  const failed = a.charges.some((c) => !c.recordTx) || done.some((s) => s.state !== "confirmed");
  process.exitCode = failed ? 1 : 0;
} finally {
  for (const s of servers) s.close();
}
