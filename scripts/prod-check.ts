// Read-only preflight before real money (design 005, F). Prints PASS, FAIL or SKIP for each check and exits
// non-zero on any FAIL. It sends no transaction and creates no order: every call is a read.
import { formatEther, formatUnits, getAddress } from "viem";
import { publicClient } from "../src/chain/client.ts";
import { getSource, tabOf } from "../src/chain/ledger.ts";
import { chainReader, tokenBalance } from "../src/chain/readers.ts";
import { HspClient } from "../src/hsp/client.ts";
import { payerAddress } from "../src/payer/agent.ts";
import { currentOperatorCode } from "../src/payer/settle.ts";
import { envOpt, settings } from "../src/shared/config.ts";
import { productionProblems } from "../src/shared/production.ts";
import { ownerMatches, trustList } from "../src/shared/trust.ts";

type Result = "PASS" | "FAIL" | "SKIP";
const rows: { result: Result; check: string; detail: string }[] = [];
const add = (result: Result, check: string, detail = "") => rows.push({ result, check, detail });
const step = async (check: string, fn: () => Promise<[Result, string]>) => {
  try {
    const [r, d] = await fn();
    add(r, check, d);
  } catch (e) {
    add("FAIL", check, (e as Error).message.split("\n")[0]!.slice(0, 160));
  }
};

// 1. settings
const problems = productionProblems();
if (problems.length) for (const p of problems) add("FAIL", `setting ${p.setting}`, p.problem);
else add("PASS", "production settings", "chain 177, real gateway set explicitly, operator token and confirmation, caps");

// 2. gateway
const hsp = new HspClient(settings.hspUrl(), "footnote-prod-check");
await step("gateway reachable, tools match the recorded schemas", async () => {
  await hsp.assertTools();
  return ["PASS", settings.hspUrl()];
});
let token: { chainId: number; address: `0x${string}`; symbol: string; decimals: number; protocol: string } | undefined;
await step("gateway lists an EIP-3009 USDC with 6 decimals on the settlement chain", async () => {
  const { tokens } = await hsp.getChainConfig();
  token = tokens.find((t) => t.chainId === settings.hspChainId() && t.symbol === settings.hspCoin() && t.protocol === "eip3009" && t.decimals === 6);
  if (!token) return ["FAIL", `none for chain ${settings.hspChainId()} / ${settings.hspCoin()}; listed: ${tokens.map((t) => `${t.symbol}@${t.chainId}`).join(", ")}`];
  const pinned = envOpt(`HSP_USDC_${token.chainId}`);
  if (!pinned || getAddress(pinned) !== getAddress(token.address)) return ["FAIL", `the gateway lists ${token.address}; HSP_USDC_${token.chainId} pins ${pinned ?? "nothing"}`];
  return ["PASS", `${token.symbol} ${token.address} on chain ${token.chainId}, matches the pinned address`];
});

// 3. ledger and sources
await step("ledger reachable on the configured chain", async () => {
  const id = await publicClient().getChainId();
  return id === settings.chainId() ? ["PASS", `chain ${id}, ledger ${settings.ledger()}`] : ["FAIL", `RPC is chain ${id}, settings say ${settings.chainId()}`];
});
for (const t of trustList()) {
  await step(`source ${t.slug ?? t.sourceId.slice(0, 10)} registered, owner pinned`, async () => {
    const s = await getSource(t.sourceId);
    if (!s) return ["FAIL", "not registered on this ledger"];
    if (!t.owner) return ["FAIL", "the trust list pins no owner for it (use TRUSTED_SOURCES=id@owner or deployments/sources-<chain>.json)"];
    if (!ownerMatches(t, s.owner)) return ["FAIL", `owned by ${s.owner}, the trust list expects ${t.owner}`];
    return [s.active ? "PASS" : "FAIL", `${s.active ? "active" : "not active"}, payTo ${s.payTo}, ${s.pricePerCitation} units per citation`];
  });
}

// 4. wallets
const payer = payerAddress();
await step("payer has HSK for gas on the ledger's chain", async () => {
  const b = await publicClient().getBalance({ address: payer });
  return [b >= 10n ** 16n ? "PASS" : "FAIL", `${formatEther(b)} HSK at ${payer}`];
});
await step("settlement chain RPC configured and payer holds USDC there", async () => {
  if (!token) return ["SKIP", "no token from the gateway"];
  const reader = chainReader(token.chainId);
  if (!reader) return ["FAIL", `no RPC_URL_${token.chainId}`];
  const b = await tokenBalance(reader, token.address, payer);
  return [b > 0n ? "PASS" : "FAIL", `${formatUnits(b, 6)} ${token.symbol} at ${getAddress(payer)}`];
});

// 5. spending policy and operator
add(settings.maxPerDay() <= 5_000_000n || envOpt("PROD_RAISE_CAPS") === "yes" ? "PASS" : "FAIL", "spending caps", `${formatUnits(settings.maxPerSettlement(), 6)} per payment, ${formatUnits(settings.maxPerDay(), 6)} per day`);
await step("operator confirmed merchant name, payer and recipients as they are now", async () => {
  const code = await currentOperatorCode();
  return settings.operatorConfirmed() === code ? ["PASS", `code ${code}`] : ["FAIL", `the current code is ${code}; HSP_OPERATOR_CONFIRMED is ${settings.operatorConfirmed() ?? "unset"}`];
});
await step("nothing owed is lost: every trusted source's tab is readable", async () => {
  let n = 0;
  for (const t of trustList()) {
    await tabOf(payer, t.sourceId);
    n++;
  }
  return ["PASS", `${n} tabs read`];
});

const width = Math.max(...rows.map((r) => r.check.length));
for (const r of rows) console.log(`${r.result.padEnd(4)}  ${r.check.padEnd(width)}  ${r.detail}`);
const failed = rows.filter((r) => r.result === "FAIL").length;
console.log(failed ? `\n${failed} check(s) failed. Nothing was sent.` : "\nAll checks passed. Nothing was sent.");
process.exit(failed ? 1 : 0);
