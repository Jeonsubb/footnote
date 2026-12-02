import type { Hex } from "viem";
import { complete, llmAvailable, parseJson, pickModel } from "../llm/anthropic.ts";
import { leafOf, verifyProof } from "../shared/merkle.ts";
import { canonical, overlap, quoteInPassage, textHash } from "../shared/text.ts";
import type { Candidate, CheckedCitation, Draft } from "./types.ts";

const MIN_QUOTE_CHARS = 8;
const LEXICAL_THRESHOLD = 0.35;

const JUDGE_SYSTEM = `You check citations. For each numbered pair you get a SENTENCE from an answer and a PASSAGE it cites.
Decide whether the passage supports what the sentence states. "Supports" means a careful reader could verify the sentence's claim from the passage alone. A passage on the same topic that does not contain the claim does not support it.
Return only JSON: [{"n":1,"supported":true,"reason":"..."}] with one entry per pair, reasons under 15 words.`;

interface Pair {
  sentence: string;
  passage: string;
}

/** One judge model's verdict on every pair. */
async function judge(model: string, pairs: Pair[]): Promise<boolean[]> {
  const user = pairs.map((p, i) => `#${i + 1}\nSENTENCE: ${p.sentence}\nPASSAGE: ${p.passage}`).join("\n\n");
  const out = parseJson<{ n: number; supported: boolean }[]>(await complete({ model, system: JUDGE_SYSTEM, user, maxTokens: 1200 }), "[");
  return pairs.map((_, i) => out.find((o) => Number(o.n) === i + 1)?.supported === true);
}

/**
 * Three checks per citation. A citation is billable only when all three pass.
 *  1. proof   - the passage text hashes to a leaf of the root the publisher registered on-chain
 *  2. quote   - the quoted words appear verbatim in that passage
 *  3. support - the passage actually backs the sentence (two judge models must agree;
 *               without a model key, a lexical overlap threshold is used and labelled as such)
 */
export async function checkCitations(draft: Draft, candidates: Candidate[], roots: Map<Hex, Hex>): Promise<CheckedCitation[]> {
  const byPid = new Map(candidates.map((c) => [c.pid, c]));
  const checked: CheckedCitation[] = [];
  draft.sentences.forEach((s, sentence) => {
    for (const cite of s.cites) {
      const c = byPid.get(cite.pid);
      if (!c) continue; // the model named a passage it was never given
      const root = roots.get(c.sourceId);
      const proofOk = Boolean(root) && verifyProof(c.proof, root!, leafOf(c.sourceId, c.index, textHash(c.text)));
      const quoteOk = canonical(cite.quote).length >= MIN_QUOTE_CHARS && quoteInPassage(cite.quote, c.text);
      checked.push({ pid: c.pid, slug: c.slug, publisher: c.publisher, sourceId: c.sourceId, index: c.index, url: c.url, passage: c.text, quote: canonical(cite.quote), sentence, proofOk, quoteOk, supportOk: false, supportBy: "", billable: false });
    }
  });

  const pending = checked.filter((c) => c.proofOk && c.quoteOk);
  if (pending.length) {
    const pairs = pending.map((c) => ({ sentence: draft.sentences[c.sentence]!.text, passage: c.passage }));
    let verdicts: boolean[] | undefined;
    let by = "";
    if (llmAvailable()) {
      try {
        const models = [...new Set([await pickModel("judge"), await pickModel("answer")])];
        const votes = await Promise.all(models.map((m) => judge(m, pairs)));
        verdicts = pairs.map((_, i) => votes.every((v) => v[i]));
        by = `judges agree: ${models.join(" + ")}`;
      } catch (e) {
        by = `judge unavailable (${(e as Error).message.slice(0, 60)}); `;
      }
    }
    pending.forEach((c, i) => {
      if (verdicts) {
        c.supportOk = verdicts[i]!;
        c.supportBy = by;
      } else {
        const score = overlap(pairs[i]!.sentence, pairs[i]!.passage);
        c.supportOk = score >= LEXICAL_THRESHOLD;
        c.supportBy = `${by}lexical overlap ${score.toFixed(2)}`;
      }
    });
  }

  for (const c of checked) {
    c.billable = c.proofOk && c.quoteOk && c.supportOk;
    if (!c.proofOk) c.reason = "passage is not in the registered content";
    else if (!c.quoteOk) c.reason = "quote is not verbatim";
    else if (!c.supportOk) c.reason = "passage does not support the sentence";
  }
  return checked;
}

/** Billable citations grouped per source; a passage counts once per answer. */
export function billableBySource(checked: CheckedCitation[]): Map<Hex, CheckedCitation[]> {
  const out = new Map<Hex, CheckedCitation[]>();
  for (const c of checked) {
    if (!c.billable) continue;
    const list = out.get(c.sourceId) ?? [];
    if (!list.some((x) => x.index === c.index)) list.push(c);
    out.set(c.sourceId, list);
  }
  return out;
}
