// Registers (or updates) every demo publisher's content root and price on the ledger.
import { accountFromEnv } from "../src/chain/client.ts";
import { getSource, registerSource, updateSource } from "../src/chain/ledger.ts";
import { env, PUBLISHERS } from "../src/shared/config.ts";
import { loadCorpus } from "../src/shared/corpus.ts";

const publicBase = env("PUBLISHER_PUBLIC_URL", "http://43.200.46.88");
for (const p of PUBLISHERS) {
  const corpus = loadCorpus(p.slug);
  if (p.pricePerCitation % 10_000n !== 0n) throw new Error(`${p.slug}: price must be a whole number of cents, so every tab is an amount the gateway can charge`);
  const account = accountFromEnv(p.keyEnv);
  const uri = `${publicBase}/pub/${p.slug}`;
  const onChain = await getSource(corpus.sourceId);
  const args = { sourceId: corpus.sourceId, payTo: account.address, price: p.pricePerCitation, root: corpus.root, count: corpus.passages.length, uri };
  if (!onChain) {
    const tx = await registerSource(account, args);
    console.log(`registered ${p.slug}  passages ${corpus.passages.length}  price ${p.pricePerCitation}  tx ${tx}`);
  } else if (onChain.contentRoot !== corpus.root || onChain.pricePerCitation !== p.pricePerCitation || onChain.uri !== uri || onChain.payTo !== account.address) {
    const tx = await updateSource(account, { ...args, active: true });
    console.log(`updated ${p.slug}  passages ${corpus.passages.length}  price ${p.pricePerCitation}  tx ${tx}`);
  } else console.log(`unchanged ${p.slug}  passages ${corpus.passages.length}  version ${onChain.version}`);
}
