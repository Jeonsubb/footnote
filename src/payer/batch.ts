/**
 * Batched records (design 004, A3 and A4). With PAYER_RECORD_MODE=batch the agent does not send one
 * ledger transaction per answer: verified citations and served reads are queued per source and
 * written as one `recordCitationBatch` and one `recordReads` per source when the queue is large or
 * old enough, and always before a payment to that source is prepared.
 *
 * Nothing is proven on-chain for a batch. Instead the batch file is published at /api/batches/<root>:
 * every citation with its passage proof, so the publisher (or anyone) can check that each one is a
 * real passage of the registered content and that the entries give the root written on the ledger.
 * A record only ever adds to this agent's own debt, so skipping the on-chain proof cannot cost a
 * publisher anything; it only makes the count cheaper to write.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import type { Hex } from "viem";
import { withLedgerLock } from "../chain/lock.ts";
import { readdirSync } from "node:fs";
import { batchCount, batchLeaf, getBatch, getSource, readLeaf, recordCitationBatch, recordReads, recordTraining } from "../chain/ledger.ts";
import { envInt, envOpt, paths, settings } from "../shared/config.ts";
import { buildTree, proofFor } from "../shared/merkle.ts";
import { JsonStore, replacer } from "../shared/store.ts";

export const recordMode = (): "each" | "batch" => (envOpt("PAYER_RECORD_MODE") === "batch" ? "batch" : "each");
const batchMax = () => envInt("PAYER_BATCH_MAX", 50, 1);
const batchMaxAgeMs = () => envInt("PAYER_BATCH_MAX_AGE_S", 3600, 1) * 1000;

export interface QueuedCitation {
  answerId: Hex;
  sourceId: Hex;
  index: number;
  textHash: Hex;
  contentRoot: Hex; // the root the passage was proven against
  proof: Hex[]; // passage proof against contentRoot
  price: bigint; // price per citation seen when the answer was checked
  version: number;
  at: string;
  pending?: Hex; // root of the batch it was sent in, until that batch is known to be on the ledger or not
}

export interface QueuedRead {
  sourceId: Hex;
  receiptDigest: Hex;
  passages: number;
  readPrice: bigint; // the price signed into the receipt
  version: number;
  at: string;
  pending?: Hex;
}

export interface BatchFile {
  kind: "footnote-citation-batch";
  ledger: Hex;
  chainId: number;
  payer: Hex;
  sourceId: Hex;
  root: Hex;
  count: number;
  price: bigint;
  version: number;
  leaf: "keccak256(bytes.concat(keccak256(abi.encode(payer, answerId, sourceId, index, textHash))))";
  entries: (Omit<QueuedCitation, "price" | "version" | "at" | "sourceId"> & { leafProof: Hex[] })[];
  tx?: Hex;
  batchId?: number;
  recordedAt?: string;
}

/**
 * Training fees (design 005, C and decision 12) are queued like reads, from usage-1 receipts, with their own
 * recorded set. A receipt digest can be paid for as a read or as training, never both: each queue refuses the
 * other's digests.
 */
const queue = new JsonStore<{ citations: QueuedCitation[]; reads: QueuedRead[]; training?: QueuedRead[]; recorded?: string[]; readsRecorded?: string[]; trainingRecorded?: string[] }>("batch-queue.json", { citations: [], reads: [] });
const maxTrainPrice = () => BigInt(envInt("PAYER_MAX_TRAIN_PRICE", 20_000, 0));
const citeKey = (sourceId: Hex, answerId: Hex, index: number) => `${sourceId}:${answerId}:${index}`.toLowerCase();
const maxReadPrice = () => BigInt(envInt("PAYER_MAX_READ_PRICE", 10_000, 0));
const batchDir = () => resolve(paths.var, "batches");

/** Queues citations, except any (source, answer, passage) already queued or already written in a batch (code review H2). */
export function queueCitations(items: QueuedCitation[]): void {
  if (!items.length) return;
  queue.update((q) => {
    const done = new Set(q.recorded ?? []);
    const have = new Set(q.citations.map((c) => citeKey(c.sourceId, c.answerId, c.index)));
    for (const c of items) {
      const k = citeKey(c.sourceId, c.answerId, c.index);
      if (done.has(k) || have.has(k)) continue;
      have.add(k);
      q.citations.push(c);
    }
  });
}

const usedDigest = (q: ReturnType<typeof queue.get>, d: Hex) => {
  const k = d.toLowerCase();
  return q.reads.some((r) => r.receiptDigest.toLowerCase() === k) || (q.training ?? []).some((r) => r.receiptDigest.toLowerCase() === k) || (q.readsRecorded ?? []).includes(k) || (q.trainingRecorded ?? []).includes(k);
};

export function queueRead(item: QueuedRead): void {
  queue.update((q) => {
    if (!usedDigest(q, item.receiptDigest)) q.reads.push(item);
  });
}

/** Queues a training fee for a usage-1 receipt; `readPrice` is the training price signed into it. */
export function queueTraining(item: QueuedRead): boolean {
  let added = false;
  queue.update((q) => {
    q.training ??= [];
    if (usedDigest(q, item.receiptDigest)) return;
    q.training.push(item);
    added = true;
  });
  return added;
}

export function queued(sourceId?: Hex): { citations: number; reads: number; training: number } {
  const q = queue.get();
  const mine = <T extends { sourceId: Hex }>(l: T[]) => (sourceId ? l.filter((x) => x.sourceId.toLowerCase() === sourceId.toLowerCase()) : l);
  return { citations: mine(q.citations).length, reads: mine(q.reads).reduce((n, r) => n + r.passages, 0), training: mine(q.training ?? []).reduce((n, r) => n + r.passages, 0) };
}

/** The recorded batch (by id) whose file holds a passage of a source for an answer, from the batch files kept here. */
export function batchHoldingFor(answerId: Hex, sourceId: Hex, index: number): number | undefined {
  let files: string[] = [];
  try {
    files = readdirSync(batchDir()).filter((f) => f.endsWith(".json"));
  } catch {
    return undefined;
  }
  for (const f of files) {
    const b = readBatchFile(f.replace(/\.json$/, ""));
    if (!b || b.kind !== "footnote-citation-batch" || b.batchId === undefined || b.sourceId.toLowerCase() !== sourceId.toLowerCase()) continue;
    if (b.entries.some((e) => e.answerId.toLowerCase() === answerId.toLowerCase() && e.index === index)) return b.batchId;
  }
  return undefined;
}

export function readBatchFile(root: string): BatchFile | undefined {
  if (!/^0x[0-9a-f]{64}$/i.test(root)) return undefined;
  const f = resolve(batchDir(), `${root.toLowerCase()}.json`);
  if (!existsSync(f)) return undefined;
  return JSON.parse(readFileSync(f, "utf8"), (_k, v) => (typeof v === "string" && /^-?\d+n$/.test(v) ? BigInt(v.slice(0, -1)) : v)) as BatchFile;
}

function writeBatchFile(b: BatchFile): void {
  mkdirSync(batchDir(), { recursive: true });
  writeFileSync(resolve(batchDir(), `${b.root.toLowerCase()}.json`), JSON.stringify(b, replacer, 2), { mode: 0o644 });
}

function writeReadsFile(f: { kind: "footnote-reads" | "footnote-training"; ledger: Hex; chainId: number; payer: Hex; sourceId: Hex; root: Hex; passages: number; price: bigint; leaf: string; receipts: { receiptDigest: Hex; passages: number }[] }): void {
  mkdirSync(batchDir(), { recursive: true });
  writeFileSync(resolve(batchDir(), `${f.root.toLowerCase()}.json`), JSON.stringify(f, replacer, 2), { mode: 0o644 });
}

/** Public base the batch file is served from, written into the ledger record. */
const publicBase = () => (envOpt("PAYER_PUBLIC_URL") ?? `http://127.0.0.1:${settings.payerPort()}`).replace(/\/$/, "");

export interface FlushResult {
  sourceId: Hex;
  citations?: { tx: Hex; batchId: number; root: Hex; count: number } | { error: string };
  reads?: { tx: Hex; passages: number; receipts: Hex[] } | { error: string };
  training?: { tx: Hex; passages: number; receipts: Hex[] } | { error: string };
}

const flushing = new Map<string, Promise<unknown>>();
/** One flush at a time per source (design 004, review change 13). */
export function flushSourceLocked(...args: Parameters<typeof flushSource>): Promise<FlushResult> {
  const k = args[2].toLowerCase();
  const run = (flushing.get(k) ?? Promise.resolve()).then(() => flushSource(...args), () => flushSource(...args));
  flushing.set(k, run.catch(() => undefined));
  return run;
}

/** The batch with this root recorded by this payer for this source, among the most recent ones. */
async function findBatch(payer: Hex, sourceId: Hex, root: Hex): Promise<number | undefined> {
  const n = await batchCount();
  for (let id = n - 1; id >= 0 && id >= n - 300; id--) {
    const b = await getBatch(id);
    if (b.root.toLowerCase() === root.toLowerCase() && b.payer.toLowerCase() === payer.toLowerCase() && b.sourceId.toLowerCase() === sourceId.toLowerCase()) return id;
  }
  return undefined;
}

const alreadyRecorded = (e: unknown) => /AlreadyRecorded/.test(String((e as Error)?.message ?? e));

export interface FlushNotes {
  /** Citations not recorded because the publisher's content changed after they were checked. */
  stale?: QueuedCitation[];
}

/**
 * Writes what is queued for one source to the ledger (code review H2, H3, M5):
 *  - a batch that was sent but not seen on the ledger is sent again with exactly the same entries (same root),
 *    so a timeout or a crash can never record those entries twice; the ledger refuses a root twice
 *    (AlreadyRecorded), which counts as success;
 *  - nothing is recorded above the price the agent saw: citations queued at a lower price than the
 *    publisher's current one, and reads signed at a lower read price, are held until the price comes back down;
 *  - citations of content that has since been replaced are dropped (their proofs are for the old root) and
 *    reported through `notes.stale`.
 */
export async function flushSource(payer: Hex, account: Parameters<typeof recordCitationBatch>[0], sourceId: Hex, onRecorded?: (b: BatchFile) => void, notes: FlushNotes = {}): Promise<FlushResult> {
  const sid = sourceId.toLowerCase();
  const out: FlushResult = { sourceId };
  const src = await getSource(sourceId);
  if (!src) return out;

  // ---- citations
  const mineNow = () => queue.get().citations.filter((c) => c.sourceId.toLowerCase() === sid);
  const stale = mineNow().filter((c) => !c.pending && c.contentRoot.toLowerCase() !== src.contentRoot.toLowerCase());
  if (stale.length) {
    queue.update((q) => void (q.citations = q.citations.filter((c) => !stale.includes(c))));
    notes.stale = stale;
  }
  const all = mineNow();
  const resend = all.find((c) => c.pending)?.pending;
  const entries = resend ? all.filter((c) => c.pending === resend) : all.filter((c) => !c.pending && c.price >= src.pricePerCitation);
  const held = resend ? 0 : all.filter((c) => !c.pending && c.price < src.pricePerCitation).length;
  if (entries.length) {
    const leaves = entries.map((c) => batchLeaf(payer, c.answerId, sourceId, c.index, c.textHash));
    const tree = buildTree(leaves);
    const file: BatchFile = {
      kind: "footnote-citation-batch",
      ledger: settings.ledger(),
      chainId: settings.chainId(),
      payer,
      sourceId,
      root: tree.root,
      count: entries.length,
      price: src.pricePerCitation,
      version: src.version,
      leaf: "keccak256(bytes.concat(keccak256(abi.encode(payer, answerId, sourceId, index, textHash))))",
      entries: entries.map((c, i) => ({ answerId: c.answerId, index: c.index, textHash: c.textHash, contentRoot: c.contentRoot, proof: c.proof, leafProof: proofFor(tree, i) })),
    };
    writeBatchFile(file); // published before the ledger points at it
    const sent = new Set(entries);
    queue.update((q) => q.citations.forEach((c) => void (sent.has(c) && (c.pending = tree.root))));
    const finish = (batchId: number, tx: Hex) => {
      Object.assign(file, { tx, batchId, recordedAt: new Date().toISOString() });
      writeBatchFile(file);
      queue.update((q) => {
        q.citations = q.citations.filter((c) => c.pending !== tree.root);
        q.recorded = [...(q.recorded ?? []), ...entries.map((c) => citeKey(c.sourceId, c.answerId, c.index))].slice(-20_000);
      });
      out.citations = { tx, batchId, root: tree.root, count: entries.length };
      onRecorded?.(file);
    };
    try {
      const r = await withLedgerLock(() => recordCitationBatch(account, { sourceId, root: tree.root, count: entries.length, expectedPrice: src.pricePerCitation, expectedVersion: src.version, uri: `${publicBase()}/api/batches/${tree.root}` }));
      finish(r.batchId, r.hash);
    } catch (e) {
      const id = alreadyRecorded(e) ? await findBatch(payer, sourceId, tree.root).catch(() => undefined) : undefined;
      if (id !== undefined) finish(id, file.tx ?? ("0x" as Hex)); // recorded by the earlier attempt
      else out.citations = { error: `${(e as Error).message.split("\n")[0]!.slice(0, 160)} (the same batch is sent again next time)` };
    }
  }
  if (held) out.citations ??= { error: `${held} citation(s) held: the publisher raised its price after they were checked` };

  // ---- reads: one record over the receipts served since the last one, never above the price signed into a receipt
  const reads = queue.get().reads.filter((r) => r.sourceId.toLowerCase() === sid);
  if (reads.length && src.pricePerRead === 0n && !reads.some((r) => r.pending)) {
    // the publisher stopped charging for reads: nothing to record
    queue.update((q) => void (q.reads = q.reads.filter((r) => !reads.includes(r))));
  } else if (reads.length) {
    const resendR = reads.find((r) => r.pending)?.pending;
    const group = resendR ? reads.filter((r) => r.pending === resendR) : src.pricePerRead <= maxReadPrice() ? reads.filter((r) => !r.pending && r.readPrice >= src.pricePerRead) : [];
    if (group.length) {
      const passages = group.reduce((n, r) => n + r.passages, 0);
      const root = buildTree(group.map((r) => readLeaf(r.receiptDigest, r.passages))).root;
      // the list of receipts this record pays for is published first, so the publisher can match it against what it served
      writeReadsFile({ kind: "footnote-reads", ledger: settings.ledger(), chainId: settings.chainId(), payer, sourceId, root, passages, price: src.pricePerRead, leaf: "keccak256(bytes.concat(keccak256(abi.encode(receiptDigest, passages))))", receipts: group.map((r) => ({ receiptDigest: r.receiptDigest, passages: r.passages })) });
      const sentR = new Set(group);
      queue.update((q) => q.reads.forEach((r) => void (sentR.has(r) && (r.pending = root))));
      const finishR = (tx: Hex) => {
        queue.update((q) => {
          q.reads = q.reads.filter((r) => r.pending !== root);
          q.readsRecorded = [...(q.readsRecorded ?? []), ...group.map((r) => r.receiptDigest.toLowerCase())].slice(-20_000);
        });
        out.reads = { tx, passages, receipts: group.map((r) => r.receiptDigest) };
      };
      try {
        finishR(await withLedgerLock(() => recordReads(account, { sourceId, receiptsRoot: root, passages, expectedReadPrice: src.pricePerRead, expectedVersion: src.version, uri: `${publicBase()}/api/batches/${root}` })));
      } catch (e) {
        if (alreadyRecorded(e)) finishR("0x" as Hex);
        else out.reads = { error: `${(e as Error).message.split("\n")[0]!.slice(0, 160)} (the same record is sent again next time)` };
      }
    } else out.reads = { error: src.pricePerRead > maxReadPrice() ? "reads held: the publisher's read price is above this agent's ceiling" : "reads held: the publisher raised its read price after they were signed" };
  }

  // ---- training: like reads, from usage-1 receipts, at most the price signed into each (design 005, decision 12)
  const trainPrice = (src as { pricePerTrain?: bigint }).pricePerTrain ?? 0n;
  const training = (queue.get().training ?? []).filter((r) => r.sourceId.toLowerCase() === sid);
  if (training.length) {
    const resendT = training.find((r) => r.pending)?.pending;
    const group = resendT ? training.filter((r) => r.pending === resendT) : trainPrice > 0n && trainPrice <= maxTrainPrice() ? training.filter((r) => !r.pending && r.readPrice >= trainPrice) : [];
    if (group.length) {
      const passages = group.reduce((n, r) => n + r.passages, 0);
      const root = buildTree(group.map((r) => readLeaf(r.receiptDigest, r.passages))).root;
      writeReadsFile({ kind: "footnote-training", ledger: settings.ledger(), chainId: settings.chainId(), payer, sourceId, root, passages, price: trainPrice, leaf: "keccak256(bytes.concat(keccak256(abi.encode(receiptDigest, passages))))", receipts: group.map((r) => ({ receiptDigest: r.receiptDigest, passages: r.passages })) });
      const sentT = new Set(group);
      queue.update((q) => (q.training ?? []).forEach((r) => void (sentT.has(r) && (r.pending = root))));
      const finishT = (tx: Hex) => {
        queue.update((q) => {
          q.training = (q.training ?? []).filter((r) => r.pending !== root);
          q.trainingRecorded = [...(q.trainingRecorded ?? []), ...group.map((r) => r.receiptDigest.toLowerCase())].slice(-20_000);
        });
        out.training = { tx, passages, receipts: group.map((r) => r.receiptDigest) };
      };
      try {
        finishT(await withLedgerLock(() => recordTraining(account, { sourceId, receiptsRoot: root, passages, expectedTrainPrice: trainPrice, expectedVersion: src.version, uri: `${publicBase()}/api/batches/${root}` })));
      } catch (e) {
        if (alreadyRecorded(e)) finishT("0x" as Hex);
        else out.training = { error: `${(e as Error).message.split("\n")[0]!.slice(0, 160)} (the same record is sent again next time)` };
      }
    } else out.training = { error: trainPrice === 0n ? "training held: the publisher no longer licenses training; the fees signed for stay queued" : trainPrice > maxTrainPrice() ? "training held: the publisher's training price is above this agent's ceiling" : "training held: the publisher raised its training price after the receipts were signed" };
  }
  return out;
}

/** Sources whose queue is due: too many citations, or the oldest entry too old. */
export function dueSources(): Hex[] {
  const q = queue.get();
  const by = new Map<string, { sourceId: Hex; n: number; oldest: number }>();
  for (const x of [...q.citations, ...q.reads, ...(q.training ?? [])]) {
    const k = x.sourceId.toLowerCase();
    const e = by.get(k) ?? { sourceId: x.sourceId, n: 0, oldest: Date.parse(x.at) };
    e.n += "passages" in x ? 0 : 1;
    e.oldest = Math.min(e.oldest, Date.parse(x.at));
    by.set(k, e);
  }
  return [...by.values()].filter((e) => e.n >= batchMax() || Date.now() - e.oldest >= batchMaxAgeMs()).map((e) => e.sourceId);
}

/** Removes queued citations a claim the agent accepted now records (design 004, review change 3). */
export function dropQueued(answerId: Hex, sourceId: Hex, indexes: number[]): number {
  let dropped = 0;
  queue.update((q) => {
    const before = q.citations.length;
    q.citations = q.citations.filter((c) => !(c.answerId.toLowerCase() === answerId.toLowerCase() && c.sourceId.toLowerCase() === sourceId.toLowerCase() && indexes.includes(c.index)));
    dropped = before - q.citations.length;
  });
  return dropped;
}
