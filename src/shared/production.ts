import { envOpt, PUBLISHERS, settings } from "./config.ts";

/**
 * The production profile (design 005, F). With HSP_ENV=production a service refuses to start unless the
 * settings that keep real money safe are in place. Nothing here talks to a gateway or a chain.
 */
/**
 * Production is declared with HSP_ENV=production, and assumed when the settings point at real money anyway: the ledger
 * on HSK Chain mainnet with the real gateway (code review M10). Then every check below applies.
 */
export const isProduction = () => envOpt("HSP_ENV") === "production" || (settings.chainId() === 177 && settings.hspMode() === "real");

export interface ProfileProblem {
  setting: string;
  problem: string;
}

/** What is wrong with the settings for real money; empty when nothing is. */
export function productionProblems(): ProfileProblem[] {
  const out: ProfileProblem[] = [];
  const need = (setting: string, ok: boolean, problem: string) => void (ok || out.push({ setting, problem }));
  need("HSP_MODE", settings.hspMode() === "real", "must be real");
  need("HSP_MCP_URL", Boolean(envOpt("HSP_MCP_URL")), "the production gateway must be set explicitly, never defaulted");
  need("HSP_MCP_URL", !/mcp-qa\./.test(envOpt("HSP_MCP_URL") ?? ""), "points at the QA gateway");
  need("CHAIN_ID", settings.chainId() === 177, "the ledger must be on HSK Chain mainnet (177)");
  need("LEDGER_ADDRESS", /^0x[0-9a-fA-F]{40}$/.test(envOpt("LEDGER_ADDRESS") ?? ""), "must be set");
  need("OPERATOR_TOKEN", (settings.operatorToken() ?? "").length >= 24, "must be set, at least 24 characters");
  need("HSP_OPERATOR_CONFIRMED", Boolean(settings.operatorConfirmed()), "the operator must have confirmed merchant name, payer and recipients");
  const raised = envOpt("PROD_RAISE_CAPS") === "yes";
  need("PAYER_MAX_PER_DAY", raised || settings.maxPerDay() <= 5_000_000n, "above $5 a day; set PROD_RAISE_CAPS=yes to allow");
  need("PAYER_MAX_PER_SETTLEMENT", raised || settings.maxPerSettlement() <= 1_000_000n, "above $1 a payment; set PROD_RAISE_CAPS=yes to allow");
  need(`RPC_URL_${settings.hspChainId()}`, Boolean(envOpt(`RPC_URL_${settings.hspChainId()}`)), "the settlement chain needs its own RPC so transfers can be followed");
  need("HSP_CHAIN_ID", ![11155111, 84532, 133].includes(settings.hspChainId()), "is a testnet");
  // design 005, review change 15
  need("HSP_PRODUCTION_CONFIRMED", envOpt("HSP_PRODUCTION_CONFIRMED") === "yes", "set to yes only after HashKey has confirmed a production agent payment server for this merchant");
  need("PAYER_PUBLIC_URL", /^https:\/\//.test(envOpt("PAYER_PUBLIC_URL") ?? ""), "the site must be served over https (the operator token travels with every payment request)");
  need(`HSP_USDC_${settings.hspChainId()}`, /^0x[0-9a-fA-F]{40}$/.test(envOpt(`HSP_USDC_${settings.hspChainId()}`) ?? ""), "pin the USDC contract of the settlement chain; the gateway's list must match it");
  need("PAYER_RECORD_MODE", envOpt("PAYER_RECORD_MODE") === "batch", "must be batch on mainnet (one ledger record per answer costs real gas)");
  const allow = (what: string) => envOpt(`PROD_ALLOW_${what}`) === "yes";
  need("PAYER_OPEN_DISCOVERY", envOpt("PAYER_OPEN_DISCOVERY") !== "1" || allow("OPEN_DISCOVERY"), "open discovery is off in production unless PROD_ALLOW_OPEN_DISCOVERY=yes");
  need("ARBITER_AUTO", envOpt("ARBITER_AUTO") !== "1", "automatic rulings are never on in production");
  need("PAYER_MAX_TRAIN_SPEND", envOpt("PAYER_MAX_TRAIN_SPEND") === undefined || allow("TRAINING"), "training ingestion is off in production unless PROD_ALLOW_TRAINING=yes");
  const samples = PUBLISHERS.filter((p) => /sample/i.test(`${p.name} ${p.note ?? ""}`) && envOpt(p.keyEnv));
  need("PUBLISHERS", samples.length === 0 || allow("SAMPLES"), `sample publishers are configured (${samples.map((p) => p.slug).join(", ")}); remove them or set PROD_ALLOW_SAMPLES=yes`);
  return out;
}

/** Called at startup by every service. */
export function assertProductionProfile(service: string): void {
  if (!isProduction()) return;
  const p = productionProblems();
  if (p.length) throw new Error(`${service}: HSP_ENV=production but the settings are not safe for real money:\n${p.map((x) => `  - ${x.setting}: ${x.problem}`).join("\n")}`);
}
