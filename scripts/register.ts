// Registers (or updates) every demo publisher whose key is configured: content root, prices and agent URL,
// paying the ledger's bond on first registration. Writes deployments/sources-<chainId>.json with each
// source id and the owner that must hold it, which the answering agent's trust list reads.
import { mkdirSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { accountFromEnv } from "../src/chain/client.ts";
import { getSource, minBond, registerSource, updateSource } from "../src/chain/ledger.ts";
import { env, envOpt, paths, PUBLISHERS, settings } from "../src/shared/config.ts";
import { loadCorpus } from "../src/shared/corpus.ts";

const publicBase = env("PUBLISHER_PUBLIC_URL", "http://43.200.46.88");
const bond = await minBond();
const written: { slug: string; sourceId: string; owner: string; payTo: string }[] = [];
for (const p of PUBLISHERS) {
  if (!envOpt(p.keyEnv)) {
    console.log(`skipped ${p.slug}: ${p.keyEnv} is not set`);
    continue;
  }
  const corpus = loadCorpus(p.slug);
  for (const [what, v] of [["price", p.pricePerCitation], ["read price", p.pricePerRead], ["training price", (p as { pricePerTrain?: bigint }).pricePerTrain ?? 0n]] as const) if (v % 10_000n !== 0n) throw new Error(`${p.slug}: ${what} must be a whole number of cents, so every tab is an amount the gateway can charge`);
  const account = accountFromEnv(p.keyEnv);
  const uri = `${publicBase}/pub/${p.slug}`;
  const onChain = await getSource(corpus.sourceId);
  const trainPrice = (p as { pricePerTrain?: bigint }).pricePerTrain ?? 0n;
  const args = { sourceId: corpus.sourceId, payTo: account.address, price: p.pricePerCitation, readPrice: p.pricePerRead, trainPrice, root: corpus.root, count: corpus.passages.length, uri };
  if (onChain && onChain.owner.toLowerCase() !== account.address.toLowerCase()) throw new Error(`${p.slug}: the source id is registered by ${onChain.owner}, not by this publisher's key`);
  if (!onChain) {
    const tx = await registerSource(account, { ...args, bond });
    console.log(`registered ${p.slug}  passages ${corpus.passages.length}  price ${p.pricePerCitation}  read ${p.pricePerRead}  bond ${bond}  tx ${tx}`);
  } else if (onChain.contentRoot !== corpus.root || onChain.pricePerCitation !== p.pricePerCitation || onChain.pricePerRead !== p.pricePerRead || onChain.pricePerTrain !== trainPrice || onChain.uri !== uri || onChain.payTo !== account.address || !onChain.active) {
    const tx = await updateSource(account, { ...args, active: true });
    console.log(`updated ${p.slug}  passages ${corpus.passages.length}  price ${p.pricePerCitation}  read ${p.pricePerRead}  tx ${tx}`);
  } else console.log(`unchanged ${p.slug}  passages ${corpus.passages.length}  version ${onChain.version}`);
  // an open-registration publisher is registered but never written into the trust list
  if (!p.open) written.push({ slug: p.slug, sourceId: corpus.sourceId, owner: account.address, payTo: account.address });
}
mkdirSync(paths.deployments, { recursive: true });
const file = resolve(paths.deployments, `sources-${settings.chainId()}.json`);
writeFileSync(file, JSON.stringify({ chainId: settings.chainId(), ledger: settings.ledger(), sources: written }, null, 2) + "\n");
console.log(`saved ${file}`);
