// Connects to the configured HSP gateway and prints what it exposes:
// tool names, their input schemas and the chain config. Run this first after the
// gateway allow-lists your IP:  HSP_MODE=real npm run hsp:probe
import { HSP_TOOLS, HspClient } from "../src/hsp/client.ts";
import { settings } from "../src/shared/config.ts";

const hsp = new HspClient();
console.log(`HSP_MODE=${settings.hspMode()}  ${settings.hspUrl()}`);
try {
  const names = await hsp.toolNames();
  const missing = HSP_TOOLS.filter((t) => !names.includes(t));
  console.log(`tools (${names.length}): ${names.join(", ")}`);
  console.log(missing.length ? `MISSING: ${missing.join(", ")}` : "all eight documented tools are present");
  for (const t of hsp.mcp.tools.values()) console.log(`\n# ${t.name}\n${t.description ?? ""}\n${JSON.stringify(t.inputSchema ?? {}, null, 2)}`);
  const cfg = await hsp.getChainConfig();
  console.log(`\n# get_chain_config (parsed tokens)\n${JSON.stringify(cfg.tokens, null, 2)}\n\n# get_chain_config (raw)\n${JSON.stringify(cfg.raw, null, 2).slice(0, 4000)}`);
} catch (e) {
  console.error(`cannot use the gateway: ${(e as Error).message}`);
  process.exitCode = 1;
}
