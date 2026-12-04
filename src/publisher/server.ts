/**
 * Publisher agents (the receiving side).
 * Each publisher owns a wallet, a set of documents and a price per citation.
 * It serves passages with Merkle proofs, issues HSP orders for what a payer owes,
 * and confirms a reported payment on-chain only after checking it with the HSP gateway.
 */
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { serve } from "@hono/node-server";
import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { cors } from "hono/cors";
import { getAddress, isAddress, verifyMessage, type Hex } from "viem";
import type { PrivateKeyAccount } from "viem/accounts";
import { accountFromEnv } from "../chain/client.ts";
import { chainReader, transferIn } from "../chain/readers.ts";
import { batchCount, batchLeaf, claimClosed, confirmPayment, escalateClaim, fileClaim, getBatch, getClaim, getSettlement, getSource, isCited, openClaimOf, paymentIdHash, readLeaf, readsRecords, rejectPayment, tabOf, trainingRecords, trustedPayees, type BatchOnChain } from "../chain/ledger.ts";
import { evidenceBytes, evidenceHashOf, judgeIndex, EVIDENCE_KIND, type ClaimEvidence, type EvidenceReceipt } from "../arbiter/evidence.ts";
import { bareOrigin, ownershipDoc, OWNERSHIP_PATH } from "../shared/ownership.ts";
import { buildCartMandate, HspClient, type ChainToken } from "../hsp/client.ts";
import { envOpt, paths, PUBLISHERS, settings, type PublisherConfig } from "../shared/config.ts";
import { answerIdOf, answerSignedBy } from "../shared/answer-id.ts";
import { quoteMatches, usesRow } from "../shared/content.ts";
import { buildTree, leafOf, verifyProof } from "../shared/merkle.ts";
import { findParaphrases } from "../shared/paraphrase.ts";
import { fetchSmallJson } from "../shared/safefetch.ts";
import { timingSafeEqual } from "node:crypto";
import { clientIp, HttpError, jsonObject, RateLimiter } from "../shared/http.ts";
import { invoiceRequestMessage } from "../shared/invoice.ts";
import { operatorCode } from "../shared/operator.ts";
import { kindsOf, loadCorpus, proofOf, type Corpus } from "../shared/corpus.ts";
import { JsonStore, toJson } from "../shared/store.ts";
import { evictReceipts, isBytes32, normalizeIndexes, receiptDigest, verifyReceipt } from "../shared/receipt.ts";
import { canonical, indexText, reproduces, tokens } from "../shared/text.ts";

interface Invoice {
  flowId: string;
  paymentRequestId: string;
  paymentIdHash: Hex;
  payer: Hex;
  amount: bigint;
  token: ChainToken;
  createdAt: string;
  expiresAt: string;
  settlementId?: number;
  outcome?: "confirmed" | "rejected";
  settleTx?: Hex; // the transfer this order was confirmed against
  payTo?: Hex; // the recipient written into the order
  dead?: boolean; // replaced by a fresh order after a failed payment
}

interface StoredReceipt {
  digest: Hex;
  payer: Hex;
  contentRoot: Hex;
  indexes: number[];
  textHashes: Hex[]; // of the passages served, so an audit still matches after the content changes
  issuedAt: number; // Unix seconds, as signed by the payer
  nonce: Hex;
  // the rest of what was signed, so a stored receipt can be verified without this agent's settings
  sourceId: Hex;
  chainId: number;
  ledger: Hex;
  signature: Hex;
  servedAt: string;
  known?: boolean; // the signer has a tab with this source on the ledger
  readPrice?: string; // price per passage read signed into the receipt (decimal units)
  billed?: string; // root of the verified reads record that covers this receipt
  /** What the passages were taken for (design 005, B): 0 or absent = read to answer, 1 = ingest for training. */
  usage?: 0 | 1;
  trainPrice?: string; // price per passage ingested signed into a usage-1 receipt (decimal units)
  trained?: string; // root of the verified training record that covers this receipt
}

/** A batch of this source as the publisher checked it (design 004, review change 2). */
interface BatchCheck {
  id: number;
  payer: Hex;
  root: Hex;
  count: number;
  uri: string;
  ok: boolean;
  problems: string[];
  entries: { answerId: Hex; index: number; textHash: Hex; leafProof: Hex[] }[]; // hashes and proofs only, never text
  duplicates: number; // entries already recorded earlier for the same answer and passage
  checkedAt: string;
}

const MAX_INDEXES_PER_RECEIPT = 16;
const MAX_PASSAGES_PER_PAYER_PER_DAY = 400;
const MAX_STORED_RECEIPTS = 5000;
const MAX_RECEIPTS_PER_PAYER = 600;
const RECEIPT_WINDOW_S = 300; // how old a receipt may be
const RECEIPT_FUTURE_S = 30; // how far ahead of this server's clock
const MAX_AUDIT_TEXT = 20_000; // characters of answer text an audit will compare
const MAX_AUDIT_LOOKUPS = 64; // reproduced passages looked up on the ledger per audit
const MAX_UNPAID_PER_PAYER = 2000; // receipts owed a read fee kept per payer until a reads record covers them
const MAX_TRAIN_PASSAGES_PER_PAYER_PER_DAY = 2000; // ingest for training has its own daily allowance (design 005, review decision 12)
const MAX_TRAINING_RECEIPTS = 10_000; // usage-1 receipts kept until a training record covers them, all payers together
const MAX_CLAIM_INDEXES = 16;
/** Where this agent is reached from outside (the URL registered on the ledger without /pub/<slug>). */
const publicBase = () => (envOpt("PUBLISHER_PUBLIC_URL") ?? settings.publisherBase()).replace(/\/$/, "");
const MAX_BATCH_ENTRIES = 1000; // entries a batch file may have to be checked
const BATCH_SCAN = 200; // most recent batches looked at
/** Hosts a batch or reads list may be fetched from although they resolve to a private address (tests, a local payer). */
const fetchAllow = () => (envOpt("PUBLISHER_FETCH_ALLOW_HOSTS") ?? "").split(",").map((h) => h.trim()).filter(Boolean);
/** How old an answer must be before a claim is filed: its citations may still be queued for the payer's next batch. */
const claimMinAgeMs = () => Number(envOpt("PUBLISHER_CLAIM_MIN_AGE_S") ?? "4200") * 1000;

/**
 * What of the stored receipts is kept (newest first), in place of the list:
 *  - read receipts owed a read fee, for payers that owe this source something, until a reads record covers them
 *    (30 days, at most MAX_UNPAID_PER_PAYER per payer; code review H5);
 *  - training receipts until a training record covers them, for any payer (a trainer may owe nothing yet),
 *    at most MAX_TRAINING_RECEIPTS in all (design 005, review decision 12);
 *  - everything else under the usual caps, never dropping a receipt that could still be replayed.
 */
export function keepReceipts<T extends { payer: Hex; issuedAt: number; servedAt: string; known?: boolean; usage?: 0 | 1; readPrice?: string; billed?: string; trained?: string }>(list: T[], now = Date.now()): T[] {
  const keepUntil = now - 30 * 24 * 3600_000;
  const perPayer = new Map<Hex, number>();
  const unpaidReads = list.filter((r) => {
    if ((r.usage ?? 0) !== 0 || !r.readPrice || r.billed || !r.known || Date.parse(r.servedAt) <= keepUntil) return false;
    const n = (perPayer.get(r.payer) ?? 0) + 1;
    perPayer.set(r.payer, n);
    return n <= MAX_UNPAID_PER_PAYER;
  });
  const untrained = list.filter((r) => r.usage === 1 && !r.trained).slice(0, MAX_TRAINING_RECEIPTS);
  const kept = new Set<T>([...unpaidReads, ...untrained]);
  const rest = list.filter((r) => !kept.has(r));
  evictReceipts(rest, { total: MAX_STORED_RECEIPTS, perPayer: MAX_RECEIPTS_PER_PAYER, replayableSince: Math.floor(now / 1000) - RECEIPT_WINDOW_S - RECEIPT_FUTURE_S });
  return [...kept, ...rest].sort((a, b) => b.issuedAt - a.issuedAt);
}

interface Decision {
  outcome: "confirmed" | "rejected" | "pending";
  tx?: Hex;
  reason?: string;
  checks: Record<string, boolean | string>;
}

class Publisher {
  readonly corpus: Corpus;
  readonly account: PrivateKeyAccount;
  readonly hsp: HspClient;
  readonly invoices: JsonStore<{ list: Invoice[] }>;
  readonly lastInvoiceRequest = new Map<Hex, number>();
  readonly receipts: JsonStore<{ list: StoredReceipt[] }>;
  private registeredRoot: { at: number; root: Hex | undefined; readPrice: bigint; trainPrice: bigint; version: number } | undefined;
  readonly batchChecks: JsonStore<{ list: BatchCheck[] }>;
  readonly claimsFiled: JsonStore<{ list: { claimId: number; answerId: Hex; payer: Hex; indexes: number[]; evidenceUri: string; evidenceHash: Hex; tx: Hex; filedAt: string }[] }>;
  private readonly knownPayers = new Map<Hex, { at: number; known: boolean }>();
  private readonly df = new Map<string, number>();
  private readonly passageTokens: string[][];

  constructor(readonly cfg: PublisherConfig) {
    this.corpus = loadCorpus(cfg.slug);
    this.account = accountFromEnv(cfg.keyEnv);
    this.hsp = new HspClient(settings.hspUrl(), `footnote-publisher-${cfg.slug}`);
    this.invoices = new JsonStore(`invoices-${cfg.slug}.json`, { list: [] });
    this.receipts = new JsonStore(`receipts-${cfg.slug}.json`, { list: [] }, true);
    this.batchChecks = new JsonStore(`batches-${cfg.slug}.json`, { list: [] }, true);
    this.claimsFiled = new JsonStore(`claims-${cfg.slug}.json`, { list: [] });
    // a code block or a table row is found by its document's title too (search only; the passage text and hash are unchanged)
    this.passageTokens = this.corpus.passages.map((p) => tokens(p.kind === "data" || p.kind === "code" ? `${p.text} ${this.corpus.meta.docs[p.doc]?.title ?? ""}` : p.text));
    for (const toks of this.passageTokens) for (const t of new Set(toks)) this.df.set(t, (this.df.get(t) ?? 0) + 1);
  }

  /** This source's licence (RSL 1.0). */
  license(): string {
    return licenseXml({ contentUrl: bareOrigin(this.corpus.meta.site, { allowHttp: envOpt("PUBLISHER_ALLOW_HTTP_SITE") === "1" }) ? `${bareOrigin(this.corpus.meta.site, { allowHttp: envOpt("PUBLISHER_ALLOW_HTTP_SITE") === "1" })}/` : this.corpus.meta.site, termsUrl: `${this.publicUrl()}/terms`, pricePerCitation: this.cfg.pricePerCitation, pricePerRead: this.cfg.pricePerRead, pricePerTrain: this.cfg.pricePerTrain, ledger: settings.ledger(), chainId: settings.chainId(), copyright: this.corpus.meta.name });
  }

  /** Public URL of this publisher's agent (what is registered on the ledger). */
  publicUrl(): string {
    return `${publicBase()}/pub/${this.cfg.slug}`;
  }

  terms() {
    const tp = this.cfg.pricePerTrain;
    return {
      slug: this.cfg.slug,
      name: this.cfg.name,
      note: this.corpus.meta.note,
      // the bare https origin the writer controls, when source.json names one; open discovery checks <site>/.well-known/footnote.json
      site: bareOrigin(this.corpus.meta.site, { allowHttp: envOpt("PUBLISHER_ALLOW_HTTP_SITE") === "1" }) ?? null,
      siteAsGiven: this.corpus.meta.site,
      licenseUrl: `${this.publicUrl()}/license.xml`,
      sourceId: this.corpus.sourceId,
      contentRoot: this.corpus.root,
      passageCount: this.corpus.passages.length,
      pricePerCitation: this.cfg.pricePerCitation,
      pricePerRead: this.cfg.pricePerRead,
      pricePerTrain: tp,
      training: tp > 0n ? "licensed: one charge per passage ingested against a signed training receipt (usage 1); this proves what was taken and paid for, not what a model learned" : "not licensed for training",
      kinds: kindsOf(this.corpus),
      currency: "USD (6 decimals), settled through HSP",
      payTo: this.account.address,
      ledger: settings.ledger(),
      chainId: settings.chainId(),
      billing: [
        "one charge per verified cited passage per answer",
        this.cfg.pricePerRead > 0n ? "one per passage read against a signed receipt" : "reading is free",
        tp > 0n ? "one per passage ingested for training against a signed training receipt" : undefined,
      ]
        .filter(Boolean)
        .join("; "),
    };
  }

  /**
   * TF-IDF search over this publisher's passages. Returns where the matches are, not what they
   * say: a short preview and the neighbouring passages. Full text needs a signed receipt.
   */
  search(q: string, k: number) {
    const qt = [...new Set(tokens(q))];
    const n = this.corpus.passages.length;
    const scored = this.corpus.passages.map((p, i) => {
      const toks = this.passageTokens[i]!;
      const set = new Set(toks);
      let score = 0;
      for (const t of qt) if (set.has(t)) score += Math.log(1 + n / (this.df.get(t) ?? 1));
      return { p, score: score / Math.sqrt(toks.length + 8) };
    });
    const hits = scored
      .filter((s) => s.score > 0)
      .sort((a, b) => b.score - a.score)
      .slice(0, k)
      // in rank order, without the score: a score would let a caller test which words a passage contains
      .map(({ p }) => ({
        index: p.index,
        doc: p.doc,
        kind: p.kind ?? "text",
        ...(p.loc ? { loc: p.loc } : {}),
        preview: this.preview(p.text),
        neighbors: [p.index - 1, p.index + 1, p.index + 2, p.index - 2].filter((i) => this.corpus.passages[i]?.doc === p.doc), // nearest first
      }));
    return { sourceId: this.corpus.sourceId, contentRoot: this.corpus.root, serverTime: Math.floor(Date.now() / 1000), hits };
  }

  private preview(text: string): string {
    return `${text.slice(0, Math.min(24, Math.floor(text.length * 0.4)))}…`;
  }

  /** The root registered on the ledger for this source, re-read at most every PUBLISHER_ROOT_CACHE_S (30) seconds unless `force`. */
  private async ledgerRoot(force = false): Promise<Hex | undefined> {
    return (await this.registered(force)).root;
  }

  /** Root and read price registered on the ledger, re-read at most every PUBLISHER_ROOT_CACHE_S seconds unless `force`. */
  private async registered(force = false): Promise<{ root: Hex | undefined; readPrice: bigint; trainPrice: bigint; version: number }> {
    if (force || !this.registeredRoot || Date.now() - this.registeredRoot.at > Number(envOpt("PUBLISHER_ROOT_CACHE_S") ?? "30") * 1000) {
      const src = await getSource(this.corpus.sourceId);
      this.registeredRoot = { at: Date.now(), root: src?.contentRoot, readPrice: src?.pricePerRead ?? 0n, trainPrice: src?.pricePerTrain ?? 0n, version: src?.version ?? 0 };
    }
    return this.registeredRoot;
  }

  /** Whether a key has ever owed this source anything on the ledger; a throwaway key has not. */
  private async payerKnown(payer: Hex): Promise<boolean> {
    const cached = this.knownPayers.get(payer);
    if (cached && Date.now() - cached.at < 5 * 60_000) return cached.known;
    const known = await tabOf(payer, this.corpus.sourceId).then((t) => t.due > 0n).catch(() => cached?.known ?? false);
    if (this.knownPayers.size > 10_000) this.knownPayers.clear();
    this.knownPayers.set(payer, { at: Date.now(), known });
    return known;
  }

  /**
   * Sends full passage text against the payer's signed receipt naming exactly these passages,
   * and keeps the receipt. A receipt is honoured once.
   */
  async serve(body: Record<string, unknown>) {
    const { payer, indexes, issuedAt, nonce, signature } = body;
    if (typeof payer !== "string" || !isAddress(payer)) throw new HttpError(400, "payer must be an address");
    if (!Array.isArray(indexes) || indexes.length === 0 || indexes.length > MAX_INDEXES_PER_RECEIPT || !indexes.every((i) => Number.isInteger(i) && i >= 0 && i < this.corpus.passages.length)) throw new HttpError(400, `indexes must be 1 to ${MAX_INDEXES_PER_RECEIPT} passage numbers between 0 and ${this.corpus.passages.length - 1}`);
    if (!Number.isInteger(issuedAt) || typeof signature !== "string" || !isBytes32(nonce)) throw new HttpError(400, "issuedAt, nonce (32 bytes) and signature are required");
    // what the passages are taken for (design 005, B): 0 read to answer (the default), 1 ingest for training
    const usage = body.usage === undefined ? 0 : body.usage;
    if (usage !== 0 && usage !== 1) throw new HttpError(400, "usage must be 0 (read to answer) or 1 (ingest for training)");
    const now = Math.floor(Date.now() / 1000);
    const at = issuedAt as number;
    if (at > now + RECEIPT_FUTURE_S || at < now - RECEIPT_WINDOW_S) throw new HttpError(401, `issuedAt must be within the last ${RECEIPT_WINDOW_S} seconds of this server's clock (server time ${now})`);
    // the price signed into the receipt must be the one registered on the ledger for that usage (design 004 review change 5, design 005 B)
    const priceOf = (r: { readPrice: bigint; trainPrice: bigint }) => (usage === 1 ? r.trainPrice : r.readPrice);
    let price = priceOf(await this.registered());
    if (usage === 1 && price === 0n) price = priceOf(await this.registered(true));
    if (usage === 1 && price === 0n) throw new HttpError(403, "this source is not licensed for training");
    const fields = { chainId: settings.chainId(), ledger: settings.ledger(), sourceId: this.corpus.sourceId, contentRoot: this.corpus.root, payer: getAddress(payer), indexes: normalizeIndexes(indexes as number[]), issuedAt: at, nonce, usage: usage as 0 | 1, price };
    if (!(await verifyReceipt(fields, signature as Hex))) {
      fields.price = priceOf(await this.registered(true));
      if (fields.price === 0n && usage === 1) throw new HttpError(403, "this source is not licensed for training");
      if (!(await verifyReceipt(fields, signature as Hex))) throw new HttpError(401, `receipt is not signed by the payer for these passages, this content version, this usage and the registered ${usage === 1 ? "training" : "read"} price`);
    }
    // the content may have been re-registered within the last minute: look again before refusing
    if ((await this.ledgerRoot()) !== this.corpus.root && (await this.ledgerRoot(true)) !== this.corpus.root) throw new HttpError(409, "this agent's content is not the version registered on the ledger");
    const known = await this.payerKnown(fields.payer);
    const digest = receiptDigest(fields);
    // from here to the write nothing is awaited, so two copies of one receipt cannot both pass
    const stored = this.receipts.get().list;
    const usageOf = (r: StoredReceipt) => r.usage ?? 0;
    if (stored.some((r) => r.digest === digest)) throw new HttpError(409, "receipt already used");
    const sameUsage = stored.filter((r) => usageOf(r) === usage);
    if (usage === 0 && sameUsage.length >= 2 * MAX_STORED_RECEIPTS) throw new HttpError(429, "too many receipts are being stored right now, please retry in a few minutes");
    if (usage === 1 && sameUsage.filter((r) => !r.trained).length >= MAX_TRAINING_RECEIPTS) throw new HttpError(429, "too many training receipts are waiting for a training record; the trainer has to record what it took first");
    // separate daily allowances, so ingesting a corpus does not stop a payer from answering questions
    const dayAgo = Date.now() - 24 * 3600_000;
    const servedToday = sameUsage.filter((r) => r.payer === fields.payer && Date.parse(r.servedAt) > dayAgo).reduce((n, r) => n + r.indexes.length, 0);
    const daily = usage === 1 ? MAX_TRAIN_PASSAGES_PER_PAYER_PER_DAY : MAX_PASSAGES_PER_PAYER_PER_DAY;
    if (servedToday + fields.indexes.length > daily) throw new HttpError(429, `daily ${usage === 1 ? "training" : "passage"} limit for this payer reached`);

    const passages = fields.indexes.map((i) => this.corpus.passages[i]!);
    const priced = fields.price > 0n ? (usage === 1 ? { trainPrice: fields.price.toString() } : { readPrice: fields.price.toString() }) : {};
    this.receipts.update((s) => {
      if (known) for (const r of s.list) if (r.payer === fields.payer) r.known = true;
      s.list.unshift({ digest, payer: fields.payer, contentRoot: fields.contentRoot, indexes: fields.indexes, textHashes: passages.map((p) => p.textHash), issuedAt: fields.issuedAt, nonce, sourceId: fields.sourceId, chainId: fields.chainId, ledger: fields.ledger, signature: signature as Hex, servedAt: new Date().toISOString(), known, usage: fields.usage, ...priced });
      s.list = keepReceipts(s.list);
    });
    return { usage: fields.usage, passages: passages.map((p) => ({ sourceId: this.corpus.sourceId, index: p.index, doc: p.doc, url: p.url, text: p.text, textHash: p.textHash, kind: p.kind ?? "text", ...(p.loc ? { loc: p.loc } : {}), proof: proofOf(this.corpus, p.index) })) };
  }

  /** A payer's receipts, newest first, each with everything that was signed. A signature is shown only once it is too old to be replayed. */
  receiptsOf(payer: Hex) {
    const cutoff = Math.floor(Date.now() / 1000) - RECEIPT_WINDOW_S;
    return this.receipts.get().list.filter((r) => r.payer === payer).slice(0, 100).map((r) => ({ digest: r.digest, payer: r.payer, sourceId: r.sourceId, contentRoot: r.contentRoot, chainId: r.chainId, ledger: r.ledger, indexes: r.indexes, issuedAt: r.issuedAt, nonce: r.nonce, usage: r.usage ?? 0, price: (r.usage === 1 ? r.trainPrice : r.readPrice) ?? "0", servedAt: r.servedAt, ...(r.issuedAt < cutoff ? { signature: r.signature } : {}) }));
  }

  /** The token this publisher invoices in: the configured one on the real gateway, the test token on the simulator. */
  private async token(): Promise<ChainToken> {
    const { tokens: list } = await this.hsp.getChainConfig();
    const usable = list.filter((t) => t.protocol === "eip3009");
    const token = settings.hspMode() === "real" ? usable.find((t) => t.chainId === settings.hspChainId() && t.symbol === settings.hspCoin()) : usable[0];
    if (!token) throw new HttpError(503, "the HSP gateway lists no usable token for this publisher's settings");
    return token;
  }

  /** In real mode orders are only created once the operator has confirmed merchant name, payer and recipients. */
  private async requireOperatorConfirmation(payer: Hex): Promise<void> {
    if (settings.hspMode() !== "real") return;
    if (settings.operatorConfirmed() !== operatorCode(settings.merchantName(), payer, await trustedPayees())) throw new HttpError(403, "the operator has not confirmed the merchant name, payer and recipients currently on the ledger");
  }

  /**
   * States this publisher's payment terms as an HSP order for everything `payer` owes and has not
   * yet reported paying. An open order for the same amount is reused unless `fresh` is set.
   */
  async invoice(payer: Hex, fresh: boolean): Promise<Invoice> {
    await this.requireOperatorConfirmation(payer);
    const tab = await tabOf(payer, this.corpus.sourceId);
    const outstanding = tab.due - tab.reported;
    if (outstanding <= 0n) throw new HttpError(409, "nothing is outstanding for this payer");
    const isOpen = (i: Invoice) => i.payer === payer && !i.outcome && !i.dead && i.settlementId === undefined;
    if (fresh) this.invoices.update((s) => s.list.filter(isOpen).forEach((i) => void (i.dead = true)));
    const open = this.invoices.get().list.find((i) => isOpen(i) && i.amount === outstanding && Date.parse(i.expiresAt) > Date.now() + 10 * 60_000);
    if (open) return open;

    const token = await this.token();
    const registered = await getSource(this.corpus.sourceId);
    if (!registered) throw new HttpError(409, "this publisher is not registered on the ledger");
    const payTo = registered.payTo; // the recipient is whatever the ledger says, never a local default
    const paymentRequestId = `FN-${this.cfg.slug}-${Date.now().toString(36)}-${randomBytes(3).toString("hex")}`;
    const expiresAt = new Date(Date.now() + 2 * 3600_000);
    const price = this.cfg.pricePerCitation;
    const parts = ["Verified citations", ...(this.cfg.pricePerRead > 0n ? ["reads"] : []), ...(this.cfg.pricePerTrain > 0n ? ["training ingest"] : [])];
    const label = `${parts.length > 1 ? `${parts.slice(0, -1).join(", ")} and ${parts[parts.length - 1]}` : parts[0]} of ${this.cfg.name}`.slice(0, 120);
    const order = await this.hsp.createOrder({
      merchantName: settings.merchantName(),
      payTo,
      cartMandate: buildCartMandate({ cartId: `CART-${paymentRequestId}`, paymentRequestId, merchantName: settings.merchantName(), payTo, token, amountUnits: outstanding, items: [{ label, amountUnits: outstanding }], expiresAt }),
    });
    const inv: Invoice = { flowId: order.flowId, paymentRequestId: order.paymentRequestId, paymentIdHash: paymentIdHash(order.paymentRequestId), payer, amount: outstanding, token, payTo, createdAt: new Date().toISOString(), expiresAt: expiresAt.toISOString() };
    this.invoices.update((s) => void s.list.push(inv));
    return inv;
  }

  /**
   * Decides a payment report. The chain is checked first; the gateway is the fallback.
   * - rejects (irreversible on the ledger) only for a positive reason: not our order, wrong payer or
   *   amount, a mined transaction that does not contain the transfer, a transaction already used for
   *   another order, or (when the chain cannot be read) the gateway saying the payment failed;
   * - confirms when the transfer to the registered payTo is in the reported transaction, or, when
   *   the chain cannot be read, when the gateway says the payment is in a block and attributes it
   *   to our merchant name;
   * - otherwise answers pending and changes nothing.
   * A settlement that is already decided answers with the recorded outcome.
   */
  /** One decision at a time per publisher: its wallet sends the transaction, and two requests must not both act. */
  private deciding: Promise<unknown> = Promise.resolve();
  decide(settlementId: number): Promise<Decision> {
    const run = this.deciding.then(() => this.decideNow(settlementId), () => this.decideNow(settlementId));
    this.deciding = run.catch(() => undefined);
    return run;
  }

  private async decideNow(settlementId: number): Promise<Decision> {
    const st = await getSettlement(settlementId);
    if (st.sourceId !== this.corpus.sourceId) throw new HttpError(400, "settlement belongs to another source");
    const checks: Record<string, boolean | string> = {};
    // already decided (perhaps by a call whose reply was lost): answer the outcome and make sure the order knows it
    if (st.status === 2 || st.status === 3) {
      const outcome = st.status === 2 ? ("confirmed" as const) : ("rejected" as const);
      this.invoices.update((s) => {
        const i = s.list.find((x) => x.paymentIdHash === st.hspPaymentId && x.payer === st.payer);
        if (!i || i.outcome) return;
        i.outcome = outcome;
        if (outcome === "confirmed") Object.assign(i, { settlementId, settleTx: st.settleTx });
      });
      return { outcome, checks, reason: `already ${outcome}` };
    }
    const reject = async (reason: string) => {
      const tx = await rejectPayment(this.account, settlementId, reason);
      this.invoices.update((s) => s.list.filter((i) => i.paymentIdHash === st.hspPaymentId).forEach((i) => void (i.outcome = "rejected")));
      return { outcome: "rejected" as const, tx, reason, checks };
    };
    const confirm = async () => {
      const tx = await confirmPayment(this.account, settlementId);
      this.invoices.update((s) => {
        const i = s.list.find((x) => x.paymentIdHash === st.hspPaymentId)!;
        i.settlementId = settlementId;
        i.outcome = "confirmed";
        i.settleTx = st.settleTx;
      });
      return { outcome: "confirmed" as const, tx, checks };
    };
    const pending = (reason: string) => ({ outcome: "pending" as const, reason, checks });

    // dead (replaced) orders still count: a payment made on one is a payment
    const inv = this.invoices.get().list.find((i) => i.paymentIdHash === st.hspPaymentId);
    checks.ownOrder = Boolean(inv);
    if (!inv) return reject("payment id is not one of this publisher's orders");
    checks.payerMatches = inv.payer === st.payer;
    checks.amountMatches = inv.amount === st.amount;
    if (!checks.payerMatches || !checks.amountMatches) return reject("report does not match the order (payer or amount)");

    const payTo = inv.payTo ?? (await getSource(this.corpus.sourceId))?.payTo ?? this.account.address; // the recipient written into the order
    const pay = await this.hsp.queryPayment({ flowId: inv.flowId, merchantName: settings.merchantName() }).catch(() => undefined);
    checks.gatewayStatus = pay?.status ?? "gateway not reachable";
    checks.attributionVerified = pay?.attributionVerified === true;

    const reader = chainReader(Number(st.settleChainId));
    const zeroTx = /^0x0+$/.test(st.settleTx);
    if (reader && !zeroTx) {
      const depth = settings.publisherMinConfirmations();
      const arrived = await transferIn(reader, st.settleTx, inv.token.address, st.payer, payTo, inv.amount, depth);
      checks.transferOnChain = arrived === undefined ? "not visible, or not deep enough yet" : arrived;
      if (arrived === undefined) return pending(depth > 1 ? `the reported transaction is not visible yet or not ${depth} blocks deep` : "the reported transaction is not visible yet");
      if (!arrived) {
        // rejection is final, so it needs proof of non-payment: a mined transaction with no transfer at all
        const some = await transferIn(reader, st.settleTx, inv.token.address, st.payer, payTo, 1n, depth);
        if (some === undefined) return pending("the reported transaction could not be read again");
        if (some) return pending("a transfer arrived but for less than the order; needs a person");
        return reject("the reported transaction contains no transfer from the payer to this publisher");
      }
      const reused = this.invoices.get().list.some((i) => i.settleTx?.toLowerCase() === st.settleTx.toLowerCase() && i.paymentIdHash !== st.hspPaymentId);
      checks.transactionUnused = !reused;
      if (reused) return reject("the reported transaction was already counted for another order");
      return confirm();
    }
    // the chain cannot be read (or no transaction was reported): rely on the gateway
    checks.transferOnChain = "not checked: no RPC for the settlement chain or no transaction reported";
    if (!pay) return pending("the gateway could not be reached");
    if (pay.phase === "failed") return reject(`gateway reports ${pay.status}`);
    if (pay.phase !== "included") return pending(`gateway reports ${pay.status}`);
    // without the chain to look at, a payment that is merely in a block is not acted on against the real gateway
    if (settings.hspMode() === "real" && pay.status === "payment-included") return pending("gateway reports payment-included; waiting for payment-safe");
    if (pay.attributionVerified !== true) return pending("gateway does not attribute this payment to our merchant name");
    return confirm();
  }

  /**
   * Audit of a published answer against this publisher's content: which passages the answer uses
   * (repeats them, or for a data row states its values), which of them were not recorded as cited,
   * and for each whether (and when) the payer signed a receipt for that text.
   *
   * Nothing is taken on the caller's word (design 004, review change 1): the answer id is recomputed
   * from the answer, which names its payer, and the payer's signature over that id must check out.
   * What was recorded is read from the ledger for that payer, and from the batches the answer names,
   * each checked against the batch root on the ledger.
   *
   * With `claim`, unrecorded passages that are in none of the payer's verified batches are claimed on
   * the ledger (one open claim per payer, answer and source). A paraphrase finding is reported, never claimed.
   */
  async audit(input: { answer: { question: string; sentences: { text: string; cites: { pid: string; quote: string; sourceId?: string; index?: number }[] }[]; createdAt: string; payer: Hex; signature: Hex }; batches?: number[]; claim?: boolean; citations?: { sentence: number; sourceId: Hex; index: number }[] }) {
    const a = input.answer;
    const sentences = a.sentences.slice(0, 300).map((s) => s.text);
    const text = canonical(sentences.join(" "));
    if (text.length > MAX_AUDIT_TEXT) throw new HttpError(400, `the answer is longer than ${MAX_AUDIT_TEXT} characters`);
    const answerId = answerIdOf(a.question, a.sentences, a.createdAt, a.payer);
    if (!(await answerSignedBy(answerId, a.signature, a.payer))) throw new HttpError(400, "the answer is not signed by the payer it names; nothing is audited against that payer");
    const payer = getAddress(a.payer);
    // the same question the payer asks itself before publishing: does the answer use this passage?
    const answerText = indexText(sentences);
    const used = this.corpus.passages.filter((p) => (p.kind === "data" ? usesRow(p.text, sentences, { question: a.question }) : reproduces(p.text, answerText)));

    const onChain = new Map<number, boolean>();
    const inBatch = new Map<number, number>(); // passage index -> verified batch id that records it for this answer
    try {
      const look = used.slice(0, MAX_AUDIT_LOOKUPS);
      for (let k = 0; k < look.length; k += 8) await Promise.all(look.slice(k, k + 8).map(async (p) => void onChain.set(p.index, await isCited(payer, answerId, this.corpus.sourceId, p.index))));
      // the payer's batches are found here, not taken from the caller (code review H4); the ids the caller names are looked at too
      const ids = new Set([...(await this.batchIdsOf(payer)), ...(input.batches ?? []).slice(0, 20)]);
      for (const id of ids) {
        const check = await this.checkBatch(id).catch(() => undefined);
        if (!check) continue;
        if (!check.ok || check.payer.toLowerCase() !== payer.toLowerCase()) continue;
        for (const e of check.entries) if (e.answerId.toLowerCase() === answerId.toLowerCase()) inBatch.set(e.index, id);
      }
    } catch (e) {
      if (e instanceof HttpError) throw e;
      console.error(`[publisher] audit could not read the ledger: ${(e as Error).message.split("\n")[0]!.slice(0, 200)}`);
      throw new HttpError(503, "the ledger could not be read; try again");
    }
    const isRecorded = (p: { index: number }) => onChain.get(p.index) === true || inBatch.has(p.index);
    // receipts taken to answer questions only: a training receipt is never evidence about an answer (design 005, review decision 14)
    const mine = this.receipts.get().list.filter((r) => r.payer === payer && (r.usage ?? 0) === 0);
    /** The earliest receipt of this payer that covers a passage text. */
    const evidence = (hash: Hex) => {
      const own = mine.filter((r) => r.textHashes.includes(hash)).sort((x, y) => x.issuedAt - y.issuedAt)[0];
      return { issuedAt: own?.issuedAt ?? null, receiptDigest: own?.digest ?? null };
    };
    const unrecorded = used.filter((p) => !isRecorded(p));

    // paraphrase: sentences that restate a passage this payer signed for, without its wording (publisher-side finding)
    const signed = new Set(mine.flatMap((r) => r.textHashes.map((h) => h.toLowerCase())));
    const skip = new Set([...used.map((p) => p.index), ...this.corpus.passages.filter((p) => isRecorded(p)).map((p) => p.index)]);
    const pool = this.corpus.passages.filter((p) => signed.has(p.textHash.toLowerCase()) && !skip.has(p.index)).map((p) => ({ index: p.index, text: p.text, source: this.cfg.slug }));
    const para = pool.length ? await findParaphrases(sentences, pool, { max: 12 }).catch((e) => ({ finding: "publisher-side" as const, found: null, looked: 0, reason: (e as Error).message.slice(0, 80) })) : { finding: "publisher-side" as const, found: [], looked: 0 };

    let claim: { claimId?: number; tx?: Hex; open?: number; reason?: string; evidenceUri?: string; evidenceHash?: Hex; notFiled?: { index: number; reason: string }[] } | undefined;
    if (input.claim && unrecorded.length) {
      const open = await openClaimOf(payer, answerId, this.corpus.sourceId).catch(() => undefined);
      const closed = await claimClosed(payer, answerId, this.corpus.sourceId).catch(() => false);
      if (open !== undefined) claim = { open, reason: "a claim for this answer is already open" };
      else if (closed) claim = { reason: "a claim for this answer was refuted, ruled or expired; it cannot be filed again" };
      else if (!unrecorded.some((p) => !inBatch.has(p.index))) claim = { reason: "every unrecorded passage is in a verified batch" };
      else if (Date.now() - Date.parse(a.createdAt) < claimMinAgeMs()) claim = { reason: "the answer is too recent: its citations may still be queued for the payer's next batch" };
      else claim = await this.fileReceiptBacked({ answer: a, answerId, payer, candidates: unrecorded.filter((p) => !inBatch.has(p.index)).map((p) => p.index), onChain, inBatch, citations: input.citations ?? [], receipts: mine });
    }
    return {
      basis: "ledger" as const,
      answerId,
      payer,
      recorded: used.filter(isRecorded).length,
      reproduced: used.map((p) => p.index),
      unrecorded: unrecorded.map((p) => ({ index: p.index, preview: this.preview(p.text) })),
      ok: unrecorded.length === 0,
      lookedUp: Math.min(used.length, MAX_AUDIT_LOOKUPS),
      // per used passage: was it recorded (and how), and did the payer sign for it (with which receipt, dated when)
      passages: used.map((p) => ({ index: p.index, recorded: isRecorded(p), batch: inBatch.get(p.index) ?? null, ...evidence(p.textHash) })),
      signedFor: new Set(mine.flatMap((r) => r.textHashes)).size,
      paraphrased: para.found === null ? null : para.found.map((v) => ({ index: v.index, sentence: v.sentence, preview: this.preview(v.passage) })),
      paraphraseNote: para.found === null ? (para as { reason?: string }).reason : `publisher-side finding; ${para.looked} pairs looked at`,
      ...(claim ? { claim } : {}),
    };
  }

  /**
   * Files a receipt-backed claim (design 005, review decision 1). The publisher applies to its own case the rule
   * the arbiter will apply (src/arbiter/evidence.ts judgeIndex): only passages a usage-0 receipt of this payer
   * names, for the content version the passage proves against, issued no later than 60 s after the answer; that
   * the answer uses; that are not recorded; and whose carrying sentences do not all carry a recorded citation.
   * The evidence (the answer as published with the payer's signature, the claimed passages with text and proofs,
   * the covering receipts with everything signed) is written once, served at /pub/<slug>/claims/<answerId>.json,
   * and its keccak256 goes on the ledger with the claim.
   *
   * Limits: only the current content version can be claimed (older passages are not kept with proofs); a sentence
   * counts as paid for only through citations this agent can resolve: the answer's listed citations (`citations`,
   * each checked on the ledger) and quotes of this source's own passages.
   */
  private async fileReceiptBacked(x: {
    answer: { question: string; sentences: { text: string; cites: { pid: string; quote: string; sourceId?: string; index?: number }[] }[]; createdAt: string; payer: Hex; signature: Hex };
    answerId: Hex;
    payer: Hex;
    candidates: number[];
    onChain: Map<number, boolean>;
    inBatch: Map<number, number>;
    citations: { sentence: number; sourceId: Hex; index: number }[];
    receipts: StoredReceipt[];
  }) {
    const me = this.corpus.sourceId.toLowerCase();
    const recordedHere = async (index: number) => {
      if (x.inBatch.has(index)) return true;
      if (!x.onChain.has(index)) x.onChain.set(index, await isCited(x.payer, x.answerId, this.corpus.sourceId, index));
      return x.onChain.get(index) === true;
    };
    // sentences that already carry a recorded citation: the answer's listed citations, and quotes of this source's passages
    const paidSentences = new Set<number>();
    for (const c of x.citations.slice(0, 40)) {
      if (!Number.isInteger(c.sentence) || paidSentences.has(c.sentence)) continue;
      const ok = c.sourceId.toLowerCase() === me ? await recordedHere(c.index) : await isCited(x.payer, x.answerId, c.sourceId, c.index).catch(() => false);
      if (ok) paidSentences.add(c.sentence);
    }
    let lookups = 0;
    for (const [i, s] of x.answer.sentences.entries()) {
      if (paidSentences.has(i)) continue;
      for (const q of s.cites) {
        const hits = this.corpus.passages.filter((p) => quoteMatches(p.kind ?? "text", q.quote, p.text)).slice(0, 3);
        for (const p of hits) {
          if (lookups++ > 40) break;
          if (await recordedHere(p.index)) paidSentences.add(i);
        }
      }
    }
    const registered = await this.registered(true);
    if (registered.root?.toLowerCase() !== this.corpus.root.toLowerCase()) return { reason: "this agent's content is not the version registered on the ledger; claims are filed for the current version only" };
    const toEvidenceReceipt = (r: StoredReceipt): EvidenceReceipt => ({
      digest: r.digest,
      fields: { chainId: r.chainId, ledger: r.ledger, sourceId: r.sourceId, contentRoot: r.contentRoot, payer: r.payer, indexes: r.indexes, issuedAt: r.issuedAt, nonce: r.nonce, usage: 0, price: r.readPrice ?? "0" },
      signature: r.signature,
    });
    const candidates = [...new Set(x.candidates)].sort((p, q) => p - q);
    const covering = x.receipts.filter((r) => r.indexes.some((i) => candidates.includes(i)));
    const signed = new Map<string, boolean>();
    for (const r of covering) {
      const f = toEvidenceReceipt(r).fields;
      signed.set(r.digest.toLowerCase(), await verifyReceipt({ ...f, price: BigInt(f.price) }, r.signature));
    }
    const draft: ClaimEvidence = {
      kind: EVIDENCE_KIND,
      chainId: settings.chainId(),
      ledger: settings.ledger(),
      sourceId: this.corpus.sourceId,
      slug: this.cfg.slug,
      filedAt: new Date().toISOString(),
      answer: { question: x.answer.question, sentences: x.answer.sentences.map((s) => ({ text: s.text, cites: s.cites.map((c) => (c.sourceId !== undefined && c.index !== undefined ? { pid: c.pid, quote: c.quote, sourceId: c.sourceId, index: c.index } : { pid: c.pid, quote: c.quote })) })), createdAt: x.answer.createdAt, payer: getAddress(x.payer), signature: x.answer.signature },
      // the citations the signed answer names (code review H1); the arbiter reads them from the answer, not from this list
      answerCitations: x.answer.sentences.flatMap((s, i) => s.cites.flatMap((c) => (c.sourceId !== undefined && c.index !== undefined ? [{ sentence: i, sourceId: c.sourceId.toLowerCase() as Hex, index: c.index }] : []))).slice(0, 200),
      passages: candidates.map((i) => {
        const p = this.corpus.passages[i]!;
        return { index: i, kind: p.kind ?? "text", text: p.text, textHash: p.textHash, proof: proofOf(this.corpus, i), contentRoot: this.corpus.root, version: registered.version };
      }),
      receipts: covering.map(toEvidenceReceipt),
    };
    const facts = { sourceRoots: [this.corpus.root], receiptSignedByPayer: (d: Hex) => signed.get(d.toLowerCase()) === true, recorded: (i: number) => x.onChain.get(i) === true || x.inBatch.has(i), paidSentences };
    const judged = candidates.map((i) => judgeIndex(i, draft, facts));
    const upheld = judged.filter((j) => j.upheld).map((j) => j.index).slice(0, MAX_CLAIM_INDEXES);
    const notFiled = judged.filter((j) => !j.upheld).map((j) => ({ index: j.index, reason: j.reason }));
    if (!upheld.length) return { reason: "no unrecorded passage meets the claim rule", notFiled };
    // the evidence carries only what is claimed: those passages and the receipts that cover them
    const evidence: ClaimEvidence = { ...draft, passages: draft.passages.filter((p) => upheld.includes(p.index)), receipts: draft.receipts.filter((r) => r.fields.indexes.some((i) => upheld.includes(i))) };
    const bytes = evidenceBytes(evidence);
    const evidenceHash = evidenceHashOf(bytes);
    const file = this.evidenceFile(x.answerId);
    mkdirSync(resolve(file, ".."), { recursive: true });
    writeFileSync(file, bytes, { mode: 0o644 }); // published before the ledger points at it
    const evidenceUri = `${this.publicUrl()}/claims/${x.answerId.toLowerCase()}.json`;
    try {
      const r = await fileClaim(this.account, { sourceId: this.corpus.sourceId, payer: x.payer, answerId: x.answerId, indexes: upheld, evidenceUri, evidenceHash, payerSig: x.answer.signature });
      this.claimsFiled.update((s) => void s.list.unshift({ claimId: r.claimId, answerId: x.answerId.toLowerCase() as Hex, payer: x.payer, indexes: upheld, evidenceUri, evidenceHash, tx: r.hash, filedAt: evidence.filedAt }));
      return { claimId: r.claimId, tx: r.hash, evidenceUri, evidenceHash, notFiled };
    } catch (e) {
      return { reason: `the claim could not be filed: ${(e as Error).message.split("\n")[0]!.slice(0, 120)}`, notFiled };
    }
  }

  /** Where the evidence for a claim about an answer is kept (one claim per payer, answer and source can ever be decided). */
  evidenceFile(answerId: Hex): string {
    return resolve(paths.var, "claims", this.cfg.slug, `${answerId.toLowerCase()}.json`);
  }

  /** The exact evidence bytes for a claim, by claim id or answer id. */
  evidence(ref: string): string | undefined {
    let answerId = /^0x[0-9a-fA-F]{64}$/.test(ref) ? ref.toLowerCase() : undefined;
    if (!answerId && /^\d{1,9}$/.test(ref)) answerId = this.claimsFiled.get().list.find((c) => c.claimId === Number(ref))?.answerId;
    if (!answerId) return undefined;
    const f = this.evidenceFile(answerId as Hex);
    return existsSync(f) ? readFileSync(f, "utf8") : undefined;
  }

  /** Escalates a claim this publisher filed and the payer refuted (or left unanswered for 7 days), paying the ledger's fee. */
  async escalate(claimId: number) {
    const c = (await getClaim(claimId).catch(() => undefined)) as { sourceId: Hex; status: number } | undefined;
    if (!c || c.sourceId.toLowerCase() !== this.corpus.sourceId.toLowerCase()) throw new HttpError(404, "no such claim for this source");
    try {
      const tx = await escalateClaim(this.account, claimId);
      return { claimId, tx };
    } catch (e) {
      throw new HttpError(409, `the claim could not be escalated: ${(e as Error).message.split("\n")[0]!.slice(0, 160)}`);
    }
  }

  /**
   * Checks one batch of this source (design 004, review change 2): the file at the batch's uri must give
   * the root on the ledger with the count on the ledger, each leaf proof must reach that root, and each
   * passage proof must reach the content root the batch was recorded against. The result is kept and
   * published; files are fetched with a size and time limit, over http(s) only.
   */
  async checkBatch(id: number, force = false): Promise<BatchCheck> {
    const kept = this.batchChecks.get().list.find((b) => b.id === id);
    // a check that passed is final; one that failed (the file could not be read, say) is tried again after five minutes
    if (kept && !force && (kept.ok || Date.now() - Date.parse(kept.checkedAt) < 5 * 60_000)) return kept;
    const b: BatchOnChain = await getBatch(id);
    if (b.sourceId.toLowerCase() !== this.corpus.sourceId.toLowerCase()) throw new HttpError(400, "batch belongs to another source");
    const problems: string[] = [];
    let entries: BatchCheck["entries"] = [];
    let raw: { root?: string; entries?: { answerId?: string; index?: number; textHash?: string; proof?: string[]; leafProof?: string[] }[] } = {};
    if (b.count > MAX_BATCH_ENTRIES) problems.push(`the ledger counts ${b.count} entries, more than this agent checks (${MAX_BATCH_ENTRIES})`);
    else {
      try {
        raw = (await fetchSmallJson(b.uri, { maxBytes: 1_000_000, allowHosts: fetchAllow() })) as typeof raw;
      } catch (e) {
        problems.push(`batch file could not be read: ${(e as Error).message.slice(0, 80)}`);
      }
    }
    const list = Array.isArray(raw.entries) ? raw.entries.slice(0, MAX_BATCH_ENTRIES + 1) : [];
    if (!problems.length && raw.root?.toLowerCase() !== b.root.toLowerCase()) problems.push("file root differs from the ledger");
    if (!problems.length && list.length !== b.count) problems.push(`file has ${list.length} entries, the ledger counts ${b.count}`);
    // entries this payer already has in another verified batch of this source: a double record (code review H2)
    const elsewhere = new Set(this.batchChecks.get().list.filter((x) => x.ok && x.id !== id && x.payer.toLowerCase() === b.payer.toLowerCase()).flatMap((x) => x.entries.map((e) => `${e.answerId}:${e.index}`.toLowerCase())));
    const seen = new Set<string>();
    let duplicates = 0;
    if (!problems.length) {
      for (const e of list) {
        const ok = isBytes32(e.answerId) && Number.isInteger(e.index) && isBytes32(e.textHash) && Array.isArray(e.proof) && e.proof.length <= 64 && e.proof.every(isBytes32) && Array.isArray(e.leafProof) && e.leafProof.length <= 64 && e.leafProof.every(isBytes32);
        if (!ok) {
          problems.push("an entry is malformed");
          break;
        }
        const leaf = batchLeaf(b.payer, e.answerId as Hex, b.sourceId, e.index!, e.textHash as Hex);
        if (!verifyProof(e.leafProof as Hex[], b.root, leaf)) problems.push(`entry ${e.answerId!.slice(0, 10)}#${e.index} does not prove into the batch root`);
        if (!verifyProof(e.proof as Hex[], b.contentRoot, leafOf(b.sourceId, e.index!, e.textHash as Hex))) problems.push(`passage #${e.index} is not in the content the batch was recorded against`);
        const k = `${e.answerId}:${e.index}`.toLowerCase();
        if (seen.has(k) || elsewhere.has(k)) duplicates++;
        seen.add(k);
        entries.push({ answerId: e.answerId as Hex, index: e.index!, textHash: e.textHash as Hex, leafProof: e.leafProof as Hex[] });
        if (problems.length > 20) break;
      }
      // and against what was recorded one answer at a time (a few at a time, at most 200 lookups)
      const look = entries.slice(0, 200);
      for (let k = 0; k < look.length; k += 8) {
        const hits = await Promise.all(look.slice(k, k + 8).map((e) => isCited(b.payer, e.answerId, b.sourceId, e.index).catch(() => false)));
        duplicates += hits.filter(Boolean).length;
      }
    }
    if (problems.length) entries = [];
    const check: BatchCheck = { id, payer: b.payer, root: b.root, count: b.count, uri: b.uri, ok: problems.length === 0, problems: problems.slice(0, 20), entries, duplicates, checkedAt: new Date().toISOString() };
    this.batchChecks.update((s) => {
      s.list = [check, ...s.list.filter((x) => x.id !== id)].slice(0, 2000);
    });
    return check;
  }

  /** Ids of this source's batches among the most recent BATCH_SCAN on the ledger, optionally only one payer's. */
  private batchIdCache: { at: number; ids: { id: number; payer: Hex }[] } | undefined;
  async batchIdsOf(payer?: Hex): Promise<number[]> {
    if (!this.batchIdCache || Date.now() - this.batchIdCache.at > 30_000) {
      const n = await batchCount();
      const ids: { id: number; payer: Hex }[] = [];
      const from = Math.max(0, n - BATCH_SCAN);
      for (let k = n - 1; k >= from; k -= 8) {
        const chunk = Array.from({ length: Math.min(8, k - from + 1) }, (_, j) => k - j);
        const got = await Promise.all(chunk.map((id) => getBatch(id)));
        for (const b of got) if (b.sourceId.toLowerCase() === this.corpus.sourceId.toLowerCase()) ids.push({ id: b.id, payer: b.payer });
      }
      this.batchIdCache = { at: Date.now(), ids };
    }
    return this.batchIdCache.ids.filter((x) => !payer || x.payer.toLowerCase() === payer.toLowerCase()).map((x) => x.id);
  }

  /** This source's recent batches, checked. */
  async batches(): Promise<BatchCheck[]> {
    const out: BatchCheck[] = [];
    for (const id of (await this.batchIdsOf()).slice(0, 50)) out.push(await this.checkBatch(id).catch((e) => ({ id, payer: "0x" as Hex, root: "0x" as Hex, count: 0, uri: "", ok: false, problems: [(e as Error).message.slice(0, 80)], entries: [], duplicates: 0, checkedAt: new Date().toISOString() })));
    return out;
  }

  /**
   * Checks the reads records (usage 0) or the training records (usage 1) of this source against the receipts
   * this agent served: every digest in the published list must be a receipt it served to that payer, for that
   * usage, with no more passages than it named, and the list must give the root on the ledger. A training
   * receipt in a reads record, or a read receipt in a training record, is flagged (design 005, review decision
   * 12). Covered receipts are marked; receipts served for that usage that no record covers are reported.
   */
  async checkUsageRecords(usage: 0 | 1) {
    const what = usage === 1 ? "training" : "reads";
    const records = usage === 1 ? await trainingRecords(this.corpus.sourceId) : await readsRecords(this.corpus.sourceId);
    const results = [];
    const counted = new Map<string, string>(); // receipt digest -> root of the first record that paid for it
    for (const r of records.slice(-20)) {
      const problems: string[] = [];
      let digests: { receiptDigest?: string; passages?: number }[] = [];
      try {
        const body = (await fetchSmallJson(r.uri, { maxBytes: 512 * 1024, allowHosts: fetchAllow() })) as { receipts?: typeof digests };
        digests = Array.isArray(body.receipts) ? body.receipts.slice(0, 5000) : [];
      } catch (e) {
        problems.push(`${what} list could not be read: ${(e as Error).message.slice(0, 80)}`);
      }
      const leaves = digests.flatMap((d) => (isBytes32(d.receiptDigest) && Number.isInteger(d.passages) ? [readLeaf(d.receiptDigest as Hex, d.passages!)] : []));
      if (!leaves.length || buildTree(leaves).root.toLowerCase() !== r.root.toLowerCase()) problems.push("the list does not give the root on the ledger");
      const total = digests.reduce((n, d) => n + (Number(d.passages) || 0), 0);
      if (total !== r.passages) problems.push(`the list counts ${total} passages, the ledger ${r.passages}`);
      const stored = this.receipts.get().list;
      for (const d of digests) {
        const key = String(d.receiptDigest).toLowerCase();
        const own = stored.find((x) => x.digest.toLowerCase() === key);
        if (counted.has(key) && counted.get(key) !== r.root) problems.push(`receipt ${key.slice(0, 10)} is paid for in two records`);
        counted.set(key, counted.get(key) ?? r.root);
        if (!own) problems.push(`receipt ${key.slice(0, 10)} is not one this agent served`);
        else if ((own.usage ?? 0) !== usage) problems.push(`receipt ${own.digest.slice(0, 10)} is a ${(own.usage ?? 0) === 1 ? "training" : "read"} receipt, paid for in a ${what} record`);
        else if (own.payer.toLowerCase() !== r.payer.toLowerCase()) problems.push(`receipt ${own.digest.slice(0, 10)} was served to another payer`);
        else if (Number(d.passages) > own.indexes.length) problems.push(`receipt ${own.digest.slice(0, 10)} is paid for more passages than it named`);
        else if (Number(d.passages) < own.indexes.length) problems.push(`receipt ${own.digest.slice(0, 10)}: paid for ${d.passages} of the ${own.indexes.length} passages served (the payer says the rest did not arrive intact)`);
      }
      if (!problems.length)
        this.receipts.update((s) =>
          s.list.filter((x) => digests.some((d) => String(d.receiptDigest).toLowerCase() === x.digest.toLowerCase())).forEach((x) => void (usage === 1 ? (x.trained = r.root) : (x.billed = r.root))),
        );
      results.push({ payer: r.payer, root: r.root, passages: r.passages, amount: r.amount, tx: r.txHash, ok: problems.length === 0, problems: problems.slice(0, 10) });
    }
    const hour = Math.floor(Date.now() / 1000) - 3600;
    const open = this.receipts.get().list.filter((x) => (x.usage ?? 0) === usage && (usage === 1 ? !x.trained : Boolean(x.readPrice) && !x.billed) && x.issuedAt < hour);
    return usage === 1
      ? { records: results, untrainedReceipts: open.length, untrainedPassages: open.reduce((n, x) => n + x.indexes.length, 0) }
      : { records: results, unbilledReceipts: open.length, unbilledPassages: open.reduce((n, x) => n + x.indexes.length, 0) };
  }

  /** Kept for callers of design 004. */
  checkReads() {
    return this.checkUsageRecords(0);
  }

}

const xmlEscape = (t: string) => t.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
/** Token base units (6 decimals) as a USD amount for RSL's <amount currency="USD">. */
const usdAmount = (units: bigint) => {
  const s = (Number(units) / 1e6).toFixed(6).replace(/0+$/, "");
  return s.endsWith(".") ? `${s}00` : s.split(".")[1]!.length < 2 ? `${s}0` : s;
};

/**
 * This source's licence in the RSL 1.0 vocabulary (rslstandard.org/rsl, Recommendation of 2025-12-10), as read on
 * 2026-12-05: an <rsl> document with one <content> for the source and one <license> per use.
 *  - ai-input (retrieval-augmented answers) is permitted, paid per use: <payment type="use"> with the price per
 *    cited passage. Reads, when priced, are a second <payment type="crawl"> in the same licence.
 *  - ai-train is permitted with <payment type="training"> when the owner set a training price, otherwise prohibited.
 *  - No License Server is run (no `server` attribute): <standard> points at this agent's terms, which describe the
 *    Footnote flow (signed access receipts, verified citations, settlement on the ledger, payment through HSP), as
 *    section 3.3.2 allows for platforms with their own licensing framework.
 *  - <reporting type="provenance"> names the ledger, where every paid use is recorded.
 * Crawlers find it from the terms (`licenseUrl`) and from the HTTP header `Link: <…/license.xml>; rel="license"`.
 */
export function licenseXml(x: { contentUrl: string; termsUrl: string; pricePerCitation: bigint; pricePerRead: bigint; pricePerTrain: bigint; ledger: Hex; chainId: number; copyright?: string }): string {
  const terms = xmlEscape(x.termsUrl);
  const lines = [
    `<?xml version="1.0" encoding="UTF-8"?>`,
    `<rsl xmlns="https://rslstandard.org/rsl">`,
    `  <content url="${xmlEscape(x.contentUrl)}">`,
    `    <license>`,
    `      <permits type="usage">ai-input</permits>`,
    `      <payment type="use">`,
    `        <standard>${terms}</standard>`,
    `        <amount currency="USD">${usdAmount(x.pricePerCitation)}</amount>`,
    `      </payment>`,
    ...(x.pricePerRead > 0n ? [`      <payment type="crawl">`, `        <standard>${terms}</standard>`, `        <amount currency="USD">${usdAmount(x.pricePerRead)}</amount>`, `      </payment>`] : []),
    `      <reporting type="provenance">${xmlEscape(`eip155:${x.chainId}:${x.ledger}`)}</reporting>`,
    `    </license>`,
    `    <license>`,
    ...(x.pricePerTrain > 0n
      ? [`      <permits type="usage">ai-train</permits>`, `      <payment type="training">`, `        <standard>${terms}</standard>`, `        <amount currency="USD">${usdAmount(x.pricePerTrain)}</amount>`, `      </payment>`]
      : [`      <prohibits type="usage">ai-train</prohibits>`]),
    `    </license>`,
    ...(x.copyright ? [`    <copyright>${xmlEscape(x.copyright)}</copyright>`] : []),
    `    <terms>${terms}</terms>`,
    `  </content>`,
    `</rsl>`,
  ];
  return `${lines.join("\n")}\n`;
}

/** The publisher operator's token (PUBLISHER_OPERATOR_TOKEN, or OPERATOR_TOKEN when both agents share a machine). */
function publisherOperator(header: string | undefined): boolean {
  const token = envOpt("PUBLISHER_OPERATOR_TOKEN") ?? envOpt("OPERATOR_TOKEN");
  if (!token || !header) return false;
  const a = Buffer.from(header);
  const b = Buffer.from(token);
  return a.length === b.length && timingSafeEqual(a, b);
}

export function buildPublisherApp(): Hono {
  // a publisher whose key is not configured on this machine is not run here (the open sample runs only where PUB7_KEY is set)
  const publishers = new Map(PUBLISHERS.filter((cfg) => envOpt(cfg.keyEnv)).map((cfg) => [cfg.slug, new Publisher(cfg)]));
  const app = new Hono();
  app.use("*", cors());
  const json = (c: any, body: unknown, status = 200) => c.body(toJson(body), status, { "content-type": "application/json; charset=utf-8" });
  const get = (slug: string) => {
    const p = publishers.get(slug);
    if (!p) throw new HttpError(404, "unknown publisher");
    return p;
  };
  app.onError((e, c) => {
    if (e instanceof HttpError) return json(c, { error: e.message }, e.status);
    // anything else (an RPC error can carry the node's address and the request) is logged, not passed on
    console.error(`[publisher] ${c.req.method} ${c.req.path}: ${e.message.split("\n")[0]!.slice(0, 300)}`);
    return json(c, { error: "internal error" }, 500);
  });
  app.use("*", bodyLimit({ maxSize: 256 * 1024, onError: (c) => c.json({ error: "request body too large" }, 413) }));
  const ip = clientIp;
  const limiter = new RateLimiter();
  const allow = (key: string, max: number, windowMs: number) => limiter.allow(key, max, windowMs);

  app.get("/pub", (c) => json(c, [...publishers.values()].map((p) => p.terms())));
  // the terms carry the licence link as RSL asks (an HTTP Link header with rel="license")
  const terms = (c: any) => {
    const p = get(c.req.param("slug"));
    c.header("link", `<${p.publicUrl()}/license.xml>; rel="license"; type="application/rsl+xml"`);
    return json(c, p.terms());
  };
  app.get("/pub/:slug", terms);
  app.get("/pub/:slug/terms", terms);
  app.get("/pub/:slug/license.xml", (c) => c.body(get(c.req.param("slug")).license(), 200, { "content-type": "application/rsl+xml; charset=utf-8", "cache-control": "max-age=300" }));
  // proof of ownership for open discovery (design 005, D): served at the origin root; nginx maps a demo origin to this
  app.get(OWNERSHIP_PATH, (c) => json(c, ownershipDoc([...publishers.values()].map((p) => ({ sourceId: p.corpus.sourceId, owner: p.account.address })))));
  app.get("/pub/:slug/search", (c) => {
    if (!allow(`search:${ip(c)}`, 240, 10 * 60_000)) throw new HttpError(429, "too many searches, please slow down");
    const q = (c.req.query("q") ?? "").slice(0, 500);
    const wantK = Number(c.req.query("k") ?? 5);
    const k = Math.min(Math.max(Number.isFinite(wantK) ? Math.floor(wantK) : 5, 1), 10);
    return json(c, get(c.req.param("slug")).search(q, k));
  });
  app.post("/pub/:slug/passages", async (c) => {
    if (!allow(`passages:${ip(c)}`, 120, 10 * 60_000)) throw new HttpError(429, "too many requests, please slow down");
    return json(c, await get(c.req.param("slug")).serve(await jsonObject(c)));
  });
  app.get("/pub/:slug/receipts", (c) => {
    const payer = c.req.query("payer");
    if (!payer || !isAddress(payer)) throw new HttpError(400, "payer address is required");
    return json(c, { receipts: get(c.req.param("slug")).receiptsOf(getAddress(payer)) });
  });
  app.post("/pub/:slug/invoice", async (c) => {
    const p = get(c.req.param("slug"));
    const body = (await jsonObject(c)) as { payer?: string; issuedAt?: number; signature?: string; fresh?: boolean };
    if (!body.payer || !isAddress(body.payer) || !Number.isInteger(body.issuedAt) || typeof body.signature !== "string") throw new HttpError(400, "payer, issuedAt and signature are required");
    if (Math.abs(Date.now() - body.issuedAt!) > 300_000) throw new HttpError(401, "issuedAt (milliseconds) is not within 300 seconds of this server's clock");
    const payer = getAddress(body.payer);
    const fresh = body.fresh === true;
    const ok = await verifyMessage({ address: payer, message: invoiceRequestMessage(p.corpus.sourceId, payer, body.issuedAt!, fresh), signature: body.signature as Hex }).catch(() => false);
    if (!ok) throw new HttpError(401, "invoice request is not signed by the payer");
    // a signed request is good once: issuedAt must move forward for each payer
    if (body.issuedAt! <= (p.lastInvoiceRequest.get(payer) ?? 0)) throw new HttpError(409, "this invoice request was already used");
    p.lastInvoiceRequest.set(payer, body.issuedAt!);
    const inv = await p.invoice(payer, fresh);
    return json(c, { flowId: inv.flowId, paymentRequestId: inv.paymentRequestId, payer: inv.payer, amount: inv.amount, token: inv.token, expiresAt: inv.expiresAt });
  });
  app.post("/pub/:slug/confirm", async (c) => {
    const body = (await jsonObject(c)) as { settlementId?: number };
    if (!Number.isInteger(body.settlementId)) throw new HttpError(400, "settlementId is required");
    if (!allow(`confirm:${ip(c)}`, 120, 10 * 60_000)) throw new HttpError(429, "too many requests, please slow down");
    const r = await get(c.req.param("slug")).decide(body.settlementId!);
    return json(c, r, r.outcome === "pending" ? 202 : 200);
  });
  app.post("/pub/:slug/audit", async (c) => {
    // per publisher: one audit of an answer asks every publisher once, and they share this process
    if (!allow(`audit:${c.req.param("slug")}:${ip(c)}`, 30, 10 * 60_000)) throw new HttpError(429, "too many audits, please slow down");
    const body = (await jsonObject(c)) as { answer?: unknown; batches?: unknown; claim?: unknown; citations?: unknown };
    const p = get(c.req.param("slug"));
    // the answer as published: question, sentences with their citations, the time it was written, its payer and the payer's signature over its id
    const a = body.answer as { question?: unknown; sentences?: unknown; createdAt?: unknown; payer?: unknown; signature?: unknown } | null;
    const okCite = (x: unknown) => {
      const o = x as { pid?: unknown; quote?: unknown; sourceId?: unknown; index?: unknown } | null;
      return !!o && typeof o.pid === "string" && typeof o.quote === "string" && (o.sourceId === undefined || isBytes32(o.sourceId)) && (o.index === undefined || (Number.isInteger(o.index) && (o.index as number) >= 0));
    };
    const okSentence = (s: unknown): s is { text: string; cites: { pid: string; quote: string; sourceId?: string; index?: number }[] } => {
      const o = s as { text?: unknown; cites?: unknown } | null;
      return !!o && typeof o.text === "string" && o.text.length <= 4000 && Array.isArray(o.cites) && o.cites.length <= 20 && o.cites.every(okCite);
    };
    if (!a || typeof a.question !== "string" || typeof a.createdAt !== "string" || !Array.isArray(a.sentences) || a.sentences.length === 0 || a.sentences.length > 60 || !a.sentences.every(okSentence) || typeof a.payer !== "string" || !isAddress(a.payer) || typeof a.signature !== "string")
      throw new HttpError(400, "answer must be { question, sentences: [{ text, cites: [{ pid, quote }] }], createdAt, payer, signature }");
    const batches = (Array.isArray(body.batches) ? body.batches : []).filter((x): x is number => Number.isInteger(x) && (x as number) >= 0).slice(0, 20);
    // filing a claim is this publisher's own act and costs it gas: only its operator may ask for it (code review H4)
    const claim = body.claim === true && publisherOperator(c.req.header("x-operator-token"));
    if (body.claim === true && !claim) throw new HttpError(401, "filing a claim needs this publisher's operator token");
    // the citations the answer's page lists (sentence, source, passage): each is checked on the ledger before it counts
    const citations = (Array.isArray(body.citations) ? body.citations : []).slice(0, 200).flatMap((x: unknown) => {
      const o = x as { sentence?: unknown; sourceId?: unknown; index?: unknown } | null;
      return o && Number.isInteger(o.sentence) && isBytes32(o.sourceId) && Number.isInteger(o.index) && (o.index as number) >= 0 ? [{ sentence: o.sentence as number, sourceId: o.sourceId as Hex, index: o.index as number }] : [];
    });
    // only the fields the signed answer id covers are kept
    const sentences = a.sentences.map((s) => ({ text: s.text, cites: s.cites.map((x) => (x.sourceId !== undefined && x.index !== undefined ? { pid: x.pid, quote: x.quote, sourceId: x.sourceId.toLowerCase(), index: x.index } : { pid: x.pid, quote: x.quote })) }));
    return json(c, await p.audit({ answer: { question: a.question, sentences, createdAt: a.createdAt, payer: getAddress(a.payer), signature: a.signature as Hex }, batches, claim, citations }));
  });
  app.get("/pub/:slug/batches", async (c) => {
    if (!allow(`batches:${ip(c)}`, 30, 10 * 60_000)) throw new HttpError(429, "too many requests, please slow down");
    return json(c, { batches: (await get(c.req.param("slug")).batches()).map(({ entries, ...b }) => ({ ...b, entries: entries.length })) });
  });
  app.get("/pub/:slug/batches/:id", async (c) => {
    const id = Number(c.req.param("id"));
    if (!Number.isInteger(id) || id < 0) throw new HttpError(400, "batch id must be a number");
    if (!allow(`batches:${ip(c)}`, 30, 10 * 60_000)) throw new HttpError(429, "too many requests, please slow down");
    return json(c, await get(c.req.param("slug")).checkBatch(id));
  });
  app.get("/pub/:slug/reads", async (c) => {
    if (!allow(`reads:${ip(c)}`, 20, 10 * 60_000)) throw new HttpError(429, "too many requests, please slow down");
    return json(c, await get(c.req.param("slug")).checkUsageRecords(0));
  });
  app.get("/pub/:slug/training", async (c) => {
    if (!allow(`reads:${ip(c)}`, 20, 10 * 60_000)) throw new HttpError(429, "too many requests, please slow down");
    return json(c, await get(c.req.param("slug")).checkUsageRecords(1));
  });
  // claim evidence: the exact bytes whose keccak256 is on the ledger, by claim id or answer id
  app.get("/pub/:slug/claims/:file", (c) => {
    const ref = c.req.param("file").replace(/\.json$/, "");
    const bytes = get(c.req.param("slug")).evidence(ref);
    return bytes === undefined ? json(c, { error: "no evidence for that claim" }, 404) : c.body(bytes, 200, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
  });
  app.get("/pub/:slug/claims", (c) => json(c, { claims: get(c.req.param("slug")).claimsFiled.get().list.slice(0, 100) }));
  app.post("/pub/:slug/claims/:id/escalate", async (c) => {
    if (!publisherOperator(c.req.header("x-operator-token"))) throw new HttpError(401, "escalating a claim needs this publisher's operator token");
    const id = Number(c.req.param("id"));
    if (!Number.isInteger(id) || id < 0) throw new HttpError(400, "claim id must be a number");
    return json(c, await get(c.req.param("slug")).escalate(id));
  });
  app.get("/pub/:slug/statement", async (c) => {
    const p = get(c.req.param("slug"));
    const payer = c.req.query("payer");
    const onChain = await getSource(p.corpus.sourceId);
    return json(c, { terms: p.terms(), registered: onChain, tab: payer && isAddress(payer) ? await tabOf(getAddress(payer), p.corpus.sourceId) : undefined, orders: p.invoices.get().list.length });
  });
  return app;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  (await import("../shared/production.ts")).assertProductionProfile("publisher agents");
  const port = settings.publisherPort();
  const app = buildPublisherApp();
  serve({ fetch: app.fetch, port, hostname: envOpt("BIND_HOST") ?? "127.0.0.1" });
  // every five minutes each publisher checks (and keeps a copy of the result of) the batches recorded against it (code review M11)
  setInterval(() => void fetch(`http://127.0.0.1:${port}/pub`).then((r) => r.json()).then((list: { slug: string }[]) => Promise.all(list.map((x) => fetch(`http://127.0.0.1:${port}/pub/${x.slug}/batches`).catch(() => undefined)))).catch(() => undefined), 5 * 60_000);
  console.log(`publisher agents on http://127.0.0.1:${port}/pub  (${PUBLISHERS.map((p) => p.slug).join(", ")})  HSP ${settings.hspMode()} ${settings.hspUrl()}`);
}
