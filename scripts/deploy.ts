// Deploys FootnoteLedger (and the simulator's test token when HSP_MODE=sim) to the configured chain.
import { mkdirSync, writeFileSync, existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { formatEther } from "viem";
import { FootnoteLedgerAbi, FootnoteLedgerBytecode, TestUSDCAbi, TestUSDCBytecode } from "../src/chain/artifacts.ts";
import { accountFromEnv, hskChain, publicClient, walletFor } from "../src/chain/client.ts";
import { envOpt, paths, settings, writeEnv } from "../src/shared/config.ts";

const deployer = accountFromEnv("DEPLOYER_KEY");
const wallet = walletFor(deployer);
const pc = publicClient();
console.log(`chain ${settings.chainId()}  deployer ${deployer.address}  balance ${formatEther(await pc.getBalance({ address: deployer.address }))} HSK`);

async function deploy(name: string, abi: unknown, bytecode: string, args: unknown[] = []) {
  const hash = await wallet.deployContract({ abi: abi as never, bytecode: bytecode as `0x${string}`, args: args as never, account: deployer, chain: hskChain() });
  const r = await pc.waitForTransactionReceipt({ hash, timeout: 120_000 });
  if (r.status !== "success" || !r.contractAddress) throw new Error(`${name} deployment failed: ${hash}`);
  console.log(`${name} ${r.contractAddress}  tx ${hash}  gas ${r.gasUsed}`);
  return { address: r.contractAddress, tx: hash, block: Number(r.blockNumber) };
}

const file = resolve(paths.deployments, `chain-${settings.chainId()}.json`);
const record: Record<string, unknown> = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : {};
const force = process.argv.includes("--force");

if (!envOpt("LEDGER_ADDRESS") || force) {
  // constructor (v3): minBond (wei, default 0.01 HSK), arbiter (ARBITER_ADDRESS, else ARBITER_KEY's address, else none),
  // escalation fee (wei, default 0.001 HSK), ruling delay (seconds, default 48 h)
  const arbiterKey = envOpt("ARBITER_KEY");
  const arbiter = envOpt("ARBITER_ADDRESS") ?? (arbiterKey ? accountFromEnv("ARBITER_KEY").address : "0x0000000000000000000000000000000000000000");
  const minBondWei = BigInt(envOpt("LEDGER_MIN_BOND") ?? "10000000000000000");
  const fee = BigInt(envOpt("ESCALATION_FEE") ?? "1000000000000000");
  const delay = BigInt(envOpt("RULING_DELAY_S") ?? "172800");
  console.log(`constructor: minBond ${minBondWei} wei, arbiter ${arbiter}, escalation fee ${fee} wei, ruling delay ${delay} s`);
  const d = await deploy("FootnoteLedger", FootnoteLedgerAbi, FootnoteLedgerBytecode, [minBondWei, arbiter, fee, delay]);
  Object.assign(d, { version: 3, minBond: minBondWei.toString(), arbiter, escalationFee: fee.toString(), rulingDelay: delay.toString() });
  record.FootnoteLedger = d;
  writeEnv({ LEDGER_ADDRESS: d.address });
} else console.log(`FootnoteLedger already at ${envOpt("LEDGER_ADDRESS")}`);

if (settings.hspMode() === "sim" || process.argv.includes("--with-test-token")) {
  if (!envOpt("SIM_TOKEN_ADDRESS") || force) {
    const d = await deploy("TestUSDC", TestUSDCAbi, TestUSDCBytecode);
    record.TestUSDC = d;
    writeEnv({ SIM_TOKEN_ADDRESS: d.address });
  } else console.log(`TestUSDC already at ${envOpt("SIM_TOKEN_ADDRESS")}`);
}

mkdirSync(paths.deployments, { recursive: true });
writeFileSync(file, JSON.stringify({ chainId: settings.chainId(), deployer: deployer.address, ...record }, null, 2) + "\n");
console.log(`saved ${file}`);
