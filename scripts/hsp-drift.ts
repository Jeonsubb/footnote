// Compares what the configured HSP gateway exposes now with what was recorded in fixtures/:
// tool names, each tool's input schema, and the tokens in the chain config. Read-only.
//   HSP_MODE=real npm run hsp:drift
import { readFileSync } from "node:fs";
import { HspClient, parseChainConfig } from "../src/hsp/client.ts";
import { settings } from "../src/shared/config.ts";

const canon = (v: unknown): string => JSON.stringify(v, (_k, x) => (x && typeof x === "object" && !Array.isArray(x) ? Object.fromEntries(Object.entries(x).sort(([a], [b]) => (a < b ? -1 : 1))) : x));
const recorded = JSON.parse(readFileSync(new URL("../fixtures/hsp-qa-tools.json", import.meta.url), "utf8")) as { capturedAt: string; tools: Record<string, { description?: string; inputSchema?: unknown }> };
const recordedConfig = JSON.parse(readFileSync(new URL("../fixtures/hsp-qa-chain-config.json", import.meta.url), "utf8"));

const hsp = new HspClient();
console.log(`${settings.hspUrl()} against fixtures recorded ${recorded.capturedAt}`);
let drift = 0;
const names = await hsp.toolNames();
for (const name of new Set([...names, ...Object.keys(recorded.tools)])) {
  const live = hsp.mcp.tools.get(name);
  const old = recorded.tools[name];
  if (!live) console.log(`- ${name}: no longer offered`), drift++;
  else if (!old) console.log(`- ${name}: new tool`), drift++;
  else if (canon(live.inputSchema) !== canon(old.inputSchema)) console.log(`- ${name}: input schema changed`), drift++;
  else if ((live.description ?? "") !== (old.description ?? "")) console.log(`- ${name}: description changed (schema unchanged)`), drift++;
  else console.log(`  ${name}: unchanged`);
}
const token = (t: { chainId: number; symbol: string; address: string; protocol: string; decimals: number }) => `${t.chainId}/${t.symbol}/${t.address.toLowerCase()}/${t.protocol}/${t.decimals}`;
const liveTokens = new Set((await hsp.getChainConfig()).tokens.map(token));
const oldTokens = new Set(parseChainConfig(recordedConfig).map(token));
for (const t of oldTokens) if (!liveTokens.has(t)) console.log(`- token gone: ${t}`), drift++;
for (const t of liveTokens) if (!oldTokens.has(t)) console.log(`- token new: ${t}`), drift++;
console.log(drift ? `${drift} difference(s)` : `no differences; ${liveTokens.size} tokens`);
process.exitCode = drift ? 1 : 0;
