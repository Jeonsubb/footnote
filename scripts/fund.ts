// Sends a little testnet HSK for gas from the deployer to each agent, and mints the
// simulator's test token to the paying agent. Testnet only.
import { formatEther, formatUnits, parseEther } from "viem";
import { TestUSDCAbi } from "../src/chain/artifacts.ts";
import { accountFromEnv, hskChain, publicClient, walletFor } from "../src/chain/client.ts";
import { envOpt, PUBLISHERS } from "../src/shared/config.ts";

const deployer = accountFromEnv("DEPLOYER_KEY");
const wallet = walletFor(deployer);
const pc = publicClient();
const target = parseEther(envOpt("GAS_PER_AGENT") ?? "0.012");
const agents = [["payer", accountFromEnv("PAYER_KEY").address] as const, ...PUBLISHERS.map((p) => [p.slug, accountFromEnv(p.keyEnv).address] as const)];

for (const [name, address] of agents) {
  const bal = await pc.getBalance({ address });
  if (bal >= target / 2n) {
    console.log(`${name.padEnd(14)} ${address} has ${formatEther(bal)} HSK`);
    continue;
  }
  const hash = await wallet.sendTransaction({ account: deployer, chain: hskChain(), to: address, value: target - bal });
  await pc.waitForTransactionReceipt({ hash });
  console.log(`${name.padEnd(14)} ${address} funded to ${formatEther(target)} HSK  tx ${hash}`);
}

const token = envOpt("SIM_TOKEN_ADDRESS") as `0x${string}` | undefined;
if (token) {
  const payer = accountFromEnv("PAYER_KEY").address;
  const bal = await pc.readContract({ address: token, abi: TestUSDCAbi, functionName: "balanceOf", args: [payer] });
  if (bal < 20_000_000n) {
    const hash = await wallet.writeContract({ account: deployer, chain: hskChain(), address: token, abi: TestUSDCAbi, functionName: "mint", args: [payer, 100_000_000n] });
    await pc.waitForTransactionReceipt({ hash });
    console.log(`minted 100 tUSDC to payer  tx ${hash}`);
  } else console.log(`payer holds ${formatUnits(bal, 6)} tUSDC`);
}
console.log(`deployer left: ${formatEther(await pc.getBalance({ address: deployer.address }))} HSK`);
