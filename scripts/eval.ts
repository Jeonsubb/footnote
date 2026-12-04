/**
 * Measures the citation checker on the fixed case set (data/eval/cases.json, built by eval-build.ts):
 * how often it charges for a citation that should not be charged (false charge), and how often it
 * misses one that should (missed payment). Runs the same `checkCitations` the live agent runs, with
 * the same judge models, and writes docs/eval/<date>.md (and .json with every verdict).
 *
 *   npm run eval            (ANTHROPIC_API_KEY set: real judges; without it the lexical fallback is measured)
 */
import { readFileSync, mkdirSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import type { Hex } from "viem";
import { checkCitations } from "../src/payer/verify.ts";
import type { Candidate, CheckedCitation, Draft } from "../src/payer/types.ts";
import { paths } from "../src/shared/config.ts";
import { loadCorpus, proofOf, type Corpus } from "../src/shared/corpus.ts";
import { relocate, type CaseFile, type CaseType, type EvalCase } from "./eval-build.ts";

/** Wilson score interval for k successes out of n, at z (1.96 for 95%). */
export function wilson(k: number, n: number, z = 1.96): { rate: number; low: number; high: number } {
  if (n === 0) return { rate: 0, low: 0, high: 1 };
  const p = k / n;
  const z2 = z * z;
  const denom = 1 + z2 / n;
  const centre = (p + z2 / (2 * n)) / denom;
  const half = (z * Math.sqrt((p * (1 - p)) / n + z2 / (4 * n * n))) / denom;
  return { rate: p, low: Math.max(0, centre - half), high: Math.min(1, centre + half) };
}

export interface CaseResult {
  id: string;
  type: CaseType;
  kind: string;
  expect: "charge" | "no-charge";
  proofOk: boolean;
  quoteOk: boolean;
  supportOk: boolean;
  billable: boolean;
  supportBy: string;
}

export interface Rate {
  k: number;
  n: number;
  rate: number;
  low: number;
  high: number;
}

export interface Summary {
  n: number;
  positives: number;
  negatives: number;
  falseCharge: Rate; // negatives that were charged
  missedPayment: Rate; // positives that were not charged
  /** Per case type: how many, how many charged, how many passed each check, and which check stopped the rest (the first that failed). */
  byType: Record<string, Tally>;
  byKind: Record<string, Tally & { falseCharge: Rate; missedPayment: Rate }>;
  decidedBy: Record<string, number>;
  wrong: CaseResult[];
}

export interface Tally {
  n: number;
  charged: number;
  proof: number;
  quote: number;
  support: number;
  stoppedBy: { proof: number; quote: number; support: number };
}

const rate = (k: number, n: number): Rate => ({ k, n, ...wilson(k, n) });
const tally = (): Tally => ({ n: 0, charged: 0, proof: 0, quote: 0, support: 0, stoppedBy: { proof: 0, quote: 0, support: 0 } });
function count(t: Tally, r: CaseResult): void {
  t.n++;
  t.charged += r.billable ? 1 : 0;
  t.proof += r.proofOk ? 1 : 0;
  t.quote += r.quoteOk ? 1 : 0;
  t.support += r.supportOk ? 1 : 0;
  if (!r.proofOk) t.stoppedBy.proof++;
  else if (!r.quoteOk) t.stoppedBy.quote++;
  else if (!r.billable) t.stoppedBy.support++;
}

/** Scores results against what each case expects. */
export function score(results: CaseResult[]): Summary {
  const neg = results.filter((r) => r.expect === "no-charge");
  const pos = results.filter((r) => r.expect === "charge");
  const byType: Summary["byType"] = {};
  for (const r of results) count((byType[r.type] ??= tally()), r);
  const byKind: Summary["byKind"] = {};
  for (const kind of [...new Set(results.map((r) => r.kind))].sort()) {
    const mine = results.filter((r) => r.kind === kind);
    const t = tally();
    for (const r of mine) count(t, r);
    const kn = mine.filter((r) => r.expect === "no-charge");
    const kp = mine.filter((r) => r.expect === "charge");
    byKind[kind] = { ...t, falseCharge: rate(kn.filter((r) => r.billable).length, kn.length), missedPayment: rate(kp.filter((r) => !r.billable).length, kp.length) };
  }
  const decidedBy: Record<string, number> = {};
  for (const r of results) {
    const key = r.supportBy.replace(/lexical overlap [\d.]+/, "lexical overlap") || "(not asked: proof or quote failed)";
    decidedBy[key] = (decidedBy[key] ?? 0) + 1;
  }
  return {
    n: results.length,
    positives: pos.length,
    negatives: neg.length,
    falseCharge: rate(neg.filter((r) => r.billable).length, neg.length),
    missedPayment: rate(pos.filter((r) => !r.billable).length, pos.length),
    byType,
    byKind,
    decidedBy,
    wrong: results.filter((r) => (r.expect === "charge") !== r.billable),
  };
}

const pct = (x: number) => `${(x * 100).toFixed(1)}%`;
const fmt = (r: Rate) => `**${pct(r.rate)}** (${r.k} of ${r.n}; 95% CI ${pct(r.low)} to ${pct(r.high)})`;

const TYPE_TEXT: Record<string, string> = {
  positive: "positive: a sentence restating one passage, quoting it (should be charged)",
  "other-passage": "other passage: the same sentence citing another passage of the same source",
  "changed-number": "changed number: a passage with one number changed, citing the original",
  unrelated: "unrelated: a sentence written for another source's passage, citing this one",
};

/** The report as markdown. `cases` gives the text of the cases that went wrong. */
export function render(s: Summary, meta: { date: string; caseFile: string; builtAt: string; writer: string; models: string; seconds: number; typeByKind?: Record<string, Record<string, number>> }, cases: Map<string, EvalCase>): string {
  const L: string[] = [];
  L.push(`# Citation checker evaluation, ${meta.date}`, "");
  L.push(`Fixed case set \`${meta.caseFile}\` (built ${meta.builtAt.slice(0, 10)}, positive sentences written by ${meta.writer}). Every case goes through \`checkCitations\` (src/payer/verify.ts), the function the live agent uses: check 1 proof against the registered root, check 2 verbatim quote, check 3 support by ${meta.models}.`, "");
  L.push("Negative quotes are copied word for word from the cited passage, so checks 1 and 2 pass for every negative and only check 3 can stop the charge. These are the hard cases, not a sample of live traffic.", "");
  L.push("## Result", "");
  L.push(`- Judges (exact model ids): ${meta.models}`);
  L.push(`- Cases: ${s.n} (${s.positives} positive, ${s.negatives} negative)`);
  L.push(`- False-charge rate (negatives charged): ${fmt(s.falseCharge)}`);
  L.push(`- Missed-payment rate (positives not charged): ${fmt(s.missedPayment)}`);
  L.push(`- Run time: ${meta.seconds.toFixed(0)} s`, "");
  L.push("## By case type", "");
  L.push("Stopped by: the first check that failed (1 proof against the registered root, 2 verbatim quote, 3 support).", "");
  L.push("| Type | n | Charged | Stopped by check 1 | Stopped by check 2 | Stopped by check 3 |", "|---|---:|---:|---:|---:|---:|");
  for (const [t, v] of Object.entries(s.byType)) L.push(`| ${TYPE_TEXT[t] ?? t} | ${v.n} | ${v.charged} (${pct(v.charged / v.n)}) | ${v.stoppedBy.proof} | ${v.stoppedBy.quote} | ${v.stoppedBy.support} |`);
  L.push("", "## By content kind of the cited passage", "");
  L.push("| Kind | Cases | Positive | Negative | False-charge rate | Missed-payment rate |", "|---|---:|---:|---:|---|---|");
  for (const [k, v] of Object.entries(s.byKind)) L.push(`| ${k} | ${v.n} | ${v.missedPayment.n} | ${v.falseCharge.n} | ${pct(v.falseCharge.rate)} (${v.falseCharge.k}/${v.falseCharge.n}; ${pct(v.falseCharge.low)} to ${pct(v.falseCharge.high)}) | ${pct(v.missedPayment.rate)} (${v.missedPayment.k}/${v.missedPayment.n}; ${pct(v.missedPayment.low)} to ${pct(v.missedPayment.high)}) |`);
  if (meta.typeByKind) {
    L.push("", "Cases per type and kind:", "");
    const kinds = Object.keys(s.byKind);
    L.push(`| Type | ${kinds.join(" | ")} |`, `|---|${kinds.map(() => "---:").join("|")}|`);
    for (const [t, row] of Object.entries(meta.typeByKind)) L.push(`| ${t} | ${kinds.map((k) => row[k] ?? 0).join(" | ")} |`);
  }
  L.push("", "## Who decided check 3", "");
  for (const [k, v] of Object.entries(s.decidedBy)) L.push(`- ${k}: ${v}`);
  L.push("", "## Cases the checker got wrong", "");
  if (s.wrong.length === 0) L.push("None.");
  for (const r of s.wrong) {
    const c = cases.get(r.id);
    L.push(`- \`${r.id}\` (${r.expect === "charge" ? "missed payment" : "false charge"}, ${r.kind}) ${c ? `${c.slug} #${c.index}${c.note ? `, ${c.note}` : ""}` : ""}`);
    if (c) L.push(`  - sentence: ${c.sentence}`, `  - quote: ${c.quote}`);
    L.push(`  - checks: proof ${r.proofOk}, quote ${r.quoteOk}, support ${r.supportOk}`);
  }
  L.push("", "## Reading this", "");
  L.push("- A case's label is what it was built to be. A \"false charge\" on an other-passage or unrelated case can also be a passage that does back the sentence (the sample sources overlap in topic); those are listed above so a person can look.");
  L.push("- The interval is a Wilson 95% interval over these cases only. It says nothing about questions unlike these.");
  L.push("- Rebuild the cases with `npm run eval:build` only when the sources change; otherwise rerun `npm run eval` to compare like with like.");
  return L.join("\n") + "\n";
}

const BATCH = 20;
export const fellBack = (r: CaseResult) => /could not be asked/.test(r.supportBy);

/** Runs every case through the checker, in batches of `batch` (two judge calls per source in a batch). */
export async function runCases(cases: EvalCase[], corpora: Map<string, Corpus>, onBatch?: (done: number) => void, batchSize = BATCH): Promise<{ results: CaseResult[]; skipped: string[] }> {
  const roots = new Map<Hex, Hex>([...corpora.values()].map((c) => [c.sourceId, c.root]));
  const results: CaseResult[] = [];
  const skipped: string[] = [];
  // sorted by source, so a batch mostly holds one source (the checker judges each source in its own call)
  const list = [...corpora.values()];
  const usable = cases
    .slice()
    .sort((a, b) => a.slug.localeCompare(b.slug))
    .flatMap((c) => {
      const at = relocate(list, c);
      if (!at) skipped.push(c.id); // the passage's text is gone from the source since the cases were built
      return at ? [{ ...c, index: at.index }] : [];
    });
  for (let k = 0; k < usable.length; k += batchSize) {
    const batch = usable.slice(k, k + batchSize);
    const candidates: Candidate[] = batch.map((c, i) => {
      const corpus = corpora.get(c.slug)!;
      const p = corpus.passages[c.index]!;
      return { pid: `P${i + 1}`, slug: c.slug, publisher: corpus.meta.name, sourceId: corpus.sourceId, index: p.index, doc: p.doc, url: p.url, text: p.text, proof: proofOf(corpus, p.index), score: 1, pricePerCitation: 10_000n, kind: p.kind ?? "text", ...(p.loc ? { loc: p.loc } : {}) };
    });
    const draft: Draft = { mode: "llm", sentences: batch.map((c, i) => ({ text: c.sentence, cites: [{ pid: `P${i + 1}`, quote: c.quote }] })) };
    const checked: CheckedCitation[] = await checkCitations(draft, candidates, roots);
    batch.forEach((c, i) => {
      const r = checked.find((x) => x.sentence === i);
      results.push({ id: c.id, type: c.type, kind: c.kind ?? corpora.get(c.slug)!.passages[c.index]!.kind ?? "text", expect: c.expect, proofOk: Boolean(r?.proofOk), quoteOk: Boolean(r?.quoteOk), supportOk: Boolean(r?.supportOk), billable: Boolean(r?.billable), supportBy: r?.supportBy ?? "" });
    });
    onBatch?.(results.length);
  }
  return { results, skipped };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const caseFile = "data/eval/cases.json";
  const file = JSON.parse(readFileSync(resolve(paths.root, caseFile), "utf8")) as CaseFile;
  const corpora = new Map(file.sources.map((s) => [s.slug, loadCorpus(s.slug)]));
  const date = process.argv.find((a) => a.startsWith("--date="))?.slice(7) ?? new Date().toLocaleDateString("sv-SE", { timeZone: "Asia/Seoul" });
  const t0 = Date.now();
  const { results, skipped } = await runCases(file.cases, corpora, (n) => console.error(`${n}/${file.cases.length}`));
  // a judge reply that does not parse makes the checker fall back to word overlap for that call; such cases
  // are asked again in batches of 5 (twice at most), so the result measures the judges, and the count is reported
  const firstFallback = results.filter(fellBack).map((r) => r.id);
  for (let round = 0; round < 2 && results.some(fellBack); round++) {
    const again = file.cases.filter((c) => results.some((r) => r.id === c.id && fellBack(r)));
    const redo = await runCases(again, corpora, undefined, 5);
    for (const r of redo.results) results[results.findIndex((x) => x.id === r.id)] = r;
  }
  const s = score(results);
  const models = [...new Set(results.map((r) => r.supportBy).filter((b) => b.startsWith("judges agree:")).map((b) => b.replace("judges agree: ", "")))].join(", ") || "the lexical fallback (no model was asked)";
  const typeByKind: Record<string, Record<string, number>> = {};
  for (const r of results) (typeByKind[r.type] ??= {})[r.kind] = ((typeByKind[r.type] ??= {})[r.kind] ?? 0) + 1;
  let md = render(s, { date, caseFile, builtAt: file.builtAt, writer: file.writer, models, seconds: (Date.now() - t0) / 1000, typeByKind }, new Map(file.cases.map((c) => [c.id, c])));
  if (firstFallback.length) {
    const left = results.filter(fellBack).length;
    md = md.replace("## By case type", `## Judge replies that did not parse\n\nIn the first pass, ${firstFallback.length} case(s) (${firstFallback.join(", ")}) were decided by the word-overlap fallback because a judge's reply for their batch of 20 could not be parsed. They were asked again in batches of 5; ${left === 0 ? "all were then decided by the judges, and the figures above use those verdicts" : `${left} still fell back and are counted with the fallback's verdict`}. The live agent asks about one answer's citations at a time (usually 2 to 6), so its batches are much smaller than these.\n\n## By case type`);
  }
  const dir = resolve(paths.root, "docs/eval");
  mkdirSync(dir, { recursive: true });
  writeFileSync(resolve(dir, `${date}.md`), skipped.length ? md.replace("## Result", `Skipped ${skipped.length} case(s) whose passage changed since they were built: ${skipped.join(", ")}.\n\n## Result`) : md);
  writeFileSync(resolve(dir, `${date}.json`), JSON.stringify({ date, models, firstPassFallback: firstFallback, summary: { ...s, wrong: s.wrong.map((w) => w.id) }, results }, null, 2) + "\n");
  console.log(`false charge ${pct(s.falseCharge.rate)} (${s.falseCharge.k}/${s.falseCharge.n}, CI ${pct(s.falseCharge.low)}-${pct(s.falseCharge.high)})  missed payment ${pct(s.missedPayment.rate)} (${s.missedPayment.k}/${s.missedPayment.n})  -> docs/eval/${date}.md`);
}
