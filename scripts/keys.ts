// Creates the testnet keys the demo needs and stores them in .env (never committed).
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import type { Hex } from "viem";
import { envOpt, writeEnv } from "../src/shared/config.ts";

const names = ["DEPLOYER_KEY", "PAYER_KEY", "PUB1_KEY", "PUB2_KEY", "PUB3_KEY", "PUB4_KEY", "PUB5_KEY", "PUB6_KEY", "PUB7_KEY"];
const fresh: Record<string, string> = {};
for (const n of names) if (!envOpt(n)) fresh[n] = generatePrivateKey();
if (Object.keys(fresh).length) writeEnv(fresh);
for (const n of names) {
  const key = (envOpt(n) ?? fresh[n]) as Hex;
  console.log(`${n.replace("_KEY", "").padEnd(9)} ${privateKeyToAccount(key).address}${fresh[n] ? "  (new)" : ""}`);
}
