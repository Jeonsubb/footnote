// Ingests passages of one source for training through the answering agent's API (design 005, C and decision 13):
// the agent's process holds the key and the fee queue, so this only asks it. Needs the operator token.
// Usage: FOOTNOTE_URL=http://127.0.0.1:47100 OPERATOR_TOKEN=... npm run train:ingest -- --source 0x<sourceId> [--max 50]
const args = process.argv.slice(2);
const arg = (name: string) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : undefined;
};
const sourceId = arg("source");
const max = Number(arg("max") ?? "50");
const base = (process.env.FOOTNOTE_URL ?? "http://127.0.0.1:47100").replace(/\/$/, "");
const token = process.env.OPERATOR_TOKEN;
if (!sourceId || !/^0x[0-9a-fA-F]{64}$/.test(sourceId)) {
  console.error("usage: npm run train:ingest -- --source 0x<sourceId (32 bytes)> [--max N]");
  process.exit(2);
}
if (!token) {
  console.error("OPERATOR_TOKEN is required: ingesting signs receipts and queues fees");
  process.exit(2);
}
const res = await fetch(`${base}/api/train/ingest`, { method: "POST", headers: { "content-type": "application/json", "x-operator-token": token }, body: JSON.stringify({ sourceId, max: Number.isInteger(max) ? max : 50 }) });
const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
if (!res.ok) {
  console.error(`refused (${res.status}): ${String(body.error ?? "")}`);
  process.exit(1);
}
console.log(`${body.publisher}: ${body.passages} passages ingested at ${body.price} units each, ${body.amount} units queued for the training record`);
console.log(`manifest ${body.manifest}`);
if (body.license) console.log(`licence ${body.license}`);
if (body.skipped) console.log(`${body.skipped} passages were already in the manifest`);
if (body.stopped) console.log(`stopped: ${body.stopped}`);
export {};
