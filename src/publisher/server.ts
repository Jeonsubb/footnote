/**
 * Publisher agents (the receiving side).
 * Each publisher owns a wallet, a set of documents and a price per citation.
 * It serves passages with Merkle proofs, issues HSP orders for what a payer owes,
 * and confirms a reported payment on-chain only after checking it with the HSP gateway.
 */
import { randomBytes } from "node:crypto";
import { serve } from "@hono/node-server";
import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { cors } from "hono/cors";
import { getAddress, isAddress, verifyMessage, type Hex } from "viem";
import type { PrivateKeyAccount } from "viem/accounts";
import { accountFromEnv } from "../chain/client.ts";
import { chainReader, transferIn } from "../chain/readers.ts";
import { answerPayerOf, citedOnChain, confirmPayment, getSettlement, getSource, paymentIdHash, rejectPayment, tabOf, trustedPayees } from "../chain/ledger.ts";
import { buildCartMandate, HspClient, type ChainToken } from "../hsp/client.ts";
import { envOpt, PUBLISHERS, settings, type PublisherConfig } from "../shared/config.ts";
import { answerIdOf } from "../shared/answer-id.ts";
import { clientIp, HttpError, jsonObject, RateLimiter } from "../shared/http.ts";
import { invoiceRequestMessage } from "../shared/invoice.ts";
import { operatorCode } from "../shared/operator.ts";
import { loadCorpus, proofOf, type Corpus } from "../shared/corpus.ts";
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
}

const MAX_INDEXES_PER_RECEIPT = 16;
const MAX_PASSAGES_PER_PAYER_PER_DAY = 400;
const MAX_STORED_RECEIPTS = 5000;
const MAX_RECEIPTS_PER_PAYER = 600;
const RECEIPT_WINDOW_S = 300; // how old a receipt may be
const RECEIPT_FUTURE_S = 30; // how far ahead of this server's clock
const MAX_AUDIT_TEXT = 20_000; // characters of answer text an audit will compare
const MAX_AUDIT_LOOKUPS = 64; // reproduced passages looked up on the ledger per audit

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
  private registeredRoot: { at: number; root: Hex | undefined } | undefined;
  private readonly knownPayers = new Map<Hex, { at: number; known: boolean }>();
  private readonly df = new Map<string, number>();
  private readonly passageTokens: string[][];

  constructor(readonly cfg: PublisherConfig) {
    this.corpus = loadCorpus(cfg.slug);
    this.account = accountFromEnv(cfg.keyEnv);
    this.hsp = new HspClient(settings.hspUrl(), `footnote-publisher-${cfg.slug}`);
    this.invoices = new JsonStore(`invoices-${cfg.slug}.json`, { list: [] });
    this.receipts = new JsonStore(`receipts-${cfg.slug}.json`, { list: [] }, true);
    this.passageTokens = this.corpus.passages.map((p) => tokens(p.text));
    for (const toks of this.passageTokens) for (const t of new Set(toks)) this.df.set(t, (this.df.get(t) ?? 0) + 1);
  }

  terms() {
    return {
      slug: this.cfg.slug,
      name: this.cfg.name,
      note: this.corpus.meta.note,
      site: this.corpus.meta.site,
      sourceId: this.corpus.sourceId,
      contentRoot: this.corpus.root,
      passageCount: this.corpus.passages.length,
      pricePerCitation: this.cfg.pricePerCitation,
      currency: "USD (6 decimals), settled through HSP",
      payTo: this.account.address,
      ledger: settings.ledger(),
      chainId: settings.chainId(),
      billing: "one charge per verified cited passage per answer",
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
    if (force || !this.registeredRoot || Date.now() - this.registeredRoot.at > Number(envOpt("PUBLISHER_ROOT_CACHE_S") ?? "30") * 1000) this.registeredRoot = { at: Date.now(), root: (await getSource(this.corpus.sourceId))?.contentRoot };
    return this.registeredRoot.root;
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
    const now = Math.floor(Date.now() / 1000);
    const at = issuedAt as number;
    if (at > now + RECEIPT_FUTURE_S || at < now - RECEIPT_WINDOW_S) throw new HttpError(401, `issuedAt must be within the last ${RECEIPT_WINDOW_S} seconds of this server's clock (server time ${now})`);
    const fields = { chainId: settings.chainId(), ledger: settings.ledger(), sourceId: this.corpus.sourceId, contentRoot: this.corpus.root, payer: getAddress(payer), indexes: normalizeIndexes(indexes as number[]), issuedAt: at, nonce };
    if (!(await verifyReceipt(fields, signature as Hex))) throw new HttpError(401, "receipt is not signed by the payer for these passages and this content version");
    // the content may have been re-registered within the last minute: look again before refusing
    if ((await this.ledgerRoot()) !== this.corpus.root && (await this.ledgerRoot(true)) !== this.corpus.root) throw new HttpError(409, "this agent's content is not the version registered on the ledger");
    const known = await this.payerKnown(fields.payer);
    const digest = receiptDigest(fields);
    // from here to the write nothing is awaited, so two copies of one receipt cannot both pass
    const stored = this.receipts.get().list;
    if (stored.some((r) => r.digest === digest)) throw new HttpError(409, "receipt already used");
    if (stored.length >= 2 * MAX_STORED_RECEIPTS) throw new HttpError(429, "too many receipts are being stored right now, please retry in a few minutes");
    const dayAgo = Date.now() - 24 * 3600_000;
    const servedToday = stored.filter((r) => r.payer === fields.payer && Date.parse(r.servedAt) > dayAgo).reduce((n, r) => n + r.indexes.length, 0);
    if (servedToday + fields.indexes.length > MAX_PASSAGES_PER_PAYER_PER_DAY) throw new HttpError(429, "daily passage limit for this payer reached");

    const passages = fields.indexes.map((i) => this.corpus.passages[i]!);
    this.receipts.update((s) => {
      if (known) for (const r of s.list) if (r.payer === fields.payer) r.known = true;
      s.list.unshift({ digest, payer: fields.payer, contentRoot: fields.contentRoot, indexes: fields.indexes, textHashes: passages.map((p) => p.textHash), issuedAt: fields.issuedAt, nonce, sourceId: fields.sourceId, chainId: fields.chainId, ledger: fields.ledger, signature: signature as Hex, servedAt: new Date().toISOString(), known });
      evictReceipts(s.list, { total: MAX_STORED_RECEIPTS, perPayer: MAX_RECEIPTS_PER_PAYER, replayableSince: Math.floor(Date.now() / 1000) - RECEIPT_WINDOW_S - RECEIPT_FUTURE_S });
    });
    return { passages: passages.map((p) => ({ sourceId: this.corpus.sourceId, index: p.index, doc: p.doc, url: p.url, text: p.text, textHash: p.textHash, proof: proofOf(this.corpus, p.index) })) };
  }

  /** A payer's receipts, newest first, each with everything that was signed. A signature is shown only once it is too old to be replayed. */
  receiptsOf(payer: Hex) {
    const cutoff = Math.floor(Date.now() / 1000) - RECEIPT_WINDOW_S;
    return this.receipts.get().list.filter((r) => r.payer === payer).slice(0, 100).map((r) => ({ digest: r.digest, payer: r.payer, sourceId: r.sourceId, contentRoot: r.contentRoot, chainId: r.chainId, ledger: r.ledger, indexes: r.indexes, issuedAt: r.issuedAt, nonce: r.nonce, servedAt: r.servedAt, ...(r.issuedAt < cutoff ? { signature: r.signature } : {}) }));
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
    const label = price > 0n && outstanding % price === 0n ? `${outstanding / price} verified citations of ${this.cfg.name}` : `Verified citations of ${this.cfg.name}`;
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
   * Audit of a published answer against this publisher's content: which passages the answer
   * reproduces, which of them were not recorded as cited, and for each whether (and when) the
   * payer signed a receipt for that text.
   *
   * When the answer itself is given (question, sentences, time) nothing is taken on the caller's
   * word: the answer id is recomputed from it, and who recorded citations for that id and which
   * passages they recorded are read from the ledger. The older form, a text plus the caller's own
   * list of recorded passages, is still accepted and marked as such.
   */
  async audit(input: { answer?: { question: string; sentences: { text: string; cites: { pid: string; quote: string }[] }[]; createdAt: string }; answerText?: string; recorded?: { index: number; textHash?: Hex }[]; payer?: Hex }) {
    const text = canonical(input.answer ? input.answer.sentences.map((s) => s.text).join(" ") : (input.answerText ?? ""));
    if (text.length > MAX_AUDIT_TEXT) throw new HttpError(400, `the answer is longer than ${MAX_AUDIT_TEXT} characters`);
    // the same question the payer asks itself before publishing: do the answer's sentences, taken together, repeat this passage?
    const answerText = indexText(input.answer ? input.answer.sentences.slice(0, 300).map((s) => s.text) : [text]);
    const used = this.corpus.passages.filter((p) => reproduces(p.text, answerText));

    let basis: "ledger" | "caller";
    let answerId: Hex | undefined;
    let payer = input.payer;
    let isRecorded: (p: { index: number; textHash: Hex }) => boolean;
    if (input.answer) {
      basis = "ledger";
      answerId = answerIdOf(input.answer.question, input.answer.sentences, input.answer.createdAt);
      const onChain = new Map<number, boolean>();
      try {
        payer = await answerPayerOf(answerId); // undefined: nobody recorded anything under this answer
        // one read per reproduced passage, a few at a time; an answer reproduces a handful of passages, and the rest are not looked up
        const look = payer ? used.slice(0, MAX_AUDIT_LOOKUPS) : [];
        for (let k = 0; k < look.length; k += 8) await Promise.all(look.slice(k, k + 8).map(async (p) => void onChain.set(p.index, await citedOnChain(answerId!, this.corpus.sourceId, p.index))));
      } catch (e) {
        console.error(`[publisher] audit could not read the ledger: ${(e as Error).message.split("\n")[0]!.slice(0, 200)}`);
        throw new HttpError(503, "the ledger could not be read; try again");
      }
      isRecorded = (p) => onChain.get(p.index) === true;
    } else {
      basis = "caller";
      const recorded = input.recorded ?? [];
      const recHashes = new Set(recorded.flatMap((r) => (r.textHash ? [r.textHash.toLowerCase()] : [])));
      const recIndexes = new Set(recorded.flatMap((r) => (r.textHash ? [] : [r.index]))); // bare numbers mean the current version
      isRecorded = (p) => recHashes.has(p.textHash.toLowerCase()) || recIndexes.has(p.index);
    }
    const mine = payer ? this.receipts.get().list.filter((r) => r.payer === payer) : [];
    /** The earliest receipt of this payer that covers a passage text. */
    const evidence = (hash: Hex) => {
      const own = mine.filter((r) => r.textHashes.includes(hash)).sort((a, b) => a.issuedAt - b.issuedAt)[0];
      return { issuedAt: own?.issuedAt ?? null, receiptDigest: own?.digest ?? null };
    };
    return {
      basis, // ledger: read from the chain under the recomputed answer id; caller: the list the caller sent
      answerId,
      payer: payer ?? null,
      recorded: used.filter(isRecorded).length,
      reproduced: used.map((p) => p.index),
      unrecorded: used.filter((p) => !isRecorded(p)).map((p) => ({ index: p.index, preview: this.preview(p.text) })),
      ok: used.every(isRecorded),
      lookedUp: basis === "ledger" ? Math.min(used.length, MAX_AUDIT_LOOKUPS) : undefined,
      // per reproduced passage: was it recorded, and did the payer sign for it (with which receipt, dated when)
      passages: used.map((p) => ({ index: p.index, recorded: isRecorded(p), ...evidence(p.textHash) })),
      signedFor: payer ? new Set(mine.flatMap((r) => r.textHashes)).size : undefined,
    };
  }
}

export function buildPublisherApp(): Hono {
  const publishers = new Map(PUBLISHERS.map((cfg) => [cfg.slug, new Publisher(cfg)]));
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
  app.get("/pub/:slug", (c) => json(c, get(c.req.param("slug")).terms()));
  app.get("/pub/:slug/terms", (c) => json(c, get(c.req.param("slug")).terms()));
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
    if (!allow(`audit:${ip(c)}`, 30, 10 * 60_000)) throw new HttpError(429, "too many audits, please slow down");
    const body = (await jsonObject(c)) as { answer?: unknown; answerText?: unknown; recorded?: unknown; payer?: unknown };
    const p = get(c.req.param("slug"));
    if (body.answer !== undefined) {
      // the answer as published: question, sentences with their citations, and the time it was written
      const a = body.answer as { question?: unknown; sentences?: unknown; createdAt?: unknown } | null;
      const okSentence = (s: unknown): s is { text: string; cites: { pid: string; quote: string }[] } => {
        const o = s as { text?: unknown; cites?: unknown } | null;
        return !!o && typeof o.text === "string" && o.text.length <= 4000 && Array.isArray(o.cites) && o.cites.length <= 20 && o.cites.every((x: unknown) => !!x && typeof (x as { pid?: unknown }).pid === "string" && typeof (x as { quote?: unknown }).quote === "string");
      };
      if (!a || typeof a.question !== "string" || typeof a.createdAt !== "string" || !Array.isArray(a.sentences) || a.sentences.length === 0 || a.sentences.length > 60 || !a.sentences.every(okSentence)) throw new HttpError(400, "answer must be { question, sentences: [{ text, cites: [{ pid, quote }] }], createdAt }");
      return json(c, await p.audit({ answer: { question: a.question, sentences: a.sentences, createdAt: a.createdAt } }));
    }
    if (typeof body.answerText !== "string" || !body.answerText) throw new HttpError(400, "answer or answerText is required");
    if (body.answerText.length > 20_000) throw new HttpError(400, "answerText is too long");
    if (body.payer !== undefined && (typeof body.payer !== "string" || !isAddress(body.payer))) throw new HttpError(400, "payer must be an address");
    // each recorded passage is a number (index in the current version) or { index, textHash }
    const recorded = (Array.isArray(body.recorded) ? body.recorded : []).slice(0, 500).flatMap((r: unknown) => {
      if (Number.isInteger(r)) return [{ index: r as number }];
      const o = r as { index?: unknown; textHash?: unknown } | null;
      return o && typeof o === "object" && Number.isInteger(o.index) ? [{ index: o.index as number, textHash: isBytes32(o.textHash) ? o.textHash : undefined }] : [];
    });
    return json(c, await p.audit({ answerText: body.answerText, recorded, payer: body.payer ? getAddress(body.payer as string) : undefined }));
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
  const port = settings.publisherPort();
  serve({ fetch: buildPublisherApp().fetch, port, hostname: envOpt("BIND_HOST") ?? "127.0.0.1" });
  console.log(`publisher agents on http://127.0.0.1:${port}/pub  (${PUBLISHERS.map((p) => p.slug).join(", ")})  HSP ${settings.hspMode()} ${settings.hspUrl()}`);
}
