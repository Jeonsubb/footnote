/**
 * Paying a publisher through HSP, one payment intent at a time, with a person approving
 * before anything is signed and again before it is submitted.
 * Design: docs/designs/001-real-hsp-and-approval.md
 */
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { getAddress, type Hex } from "viem";
import { withLedgerLock } from "../chain/lock.ts";
import { findSettlement, getSettlement, getSource, hspPaymentUsed, reportPayment, tabOf } from "../chain/ledger.ts";
import { admittedSources, configuredTrustList, ownerMatches } from "../shared/trust.ts";
import { authorizationUsed, chainReader, findAuthorizationTx, tokenBalance, transferIn } from "../chain/readers.ts";
import { GatewayShapeError, HspClient, usdToUnits, type ChainToken, type Handoff, type TypedData } from "../hsp/client.ts";
import { McpError } from "../hsp/mcp.ts";
import { envOpt, paths, settings } from "../shared/config.ts";
import { isProduction } from "../shared/production.ts";
import { HttpError } from "../shared/http.ts";
import { invoiceRequestMessage } from "../shared/invoice.ts";
import { operatorCode } from "../shared/operator.ts";
import { JsonStore, reviver } from "../shared/store.ts";
import { discoverPublishers, payerAccount, payerAddress, pubPost, type PublisherRef } from "./agent.ts";
import { assertSafeToSign } from "./safety.ts";

export { assertSafeToSign };

export type IntentState = "review" | "expired" | "signing" | "signed" | "submitting" | "submitted" | "stale" | "included" | "reported" | "confirmed" | "disputed" | "dismissed" | "failed";

export interface Check {
  label: string;
  ok: true | false | "skipped";
  detail?: string;
}

export interface PaymentIntent {
  id: string;
  sourceId: Hex;
  slug: string;
  publisher: string;
  amount: bigint; // units owed and invoiced
  flowId: string;
  paymentRequestId: string;
  token: ChainToken;
  payer: Hex;
  payTo: Hex;
  tokenTotalRaw: bigint; // exact token amount to authorise
  quoteExpiresAt: string;
  authorization: { nonce: Hex; validAfter: number; validBefore: number };
  fromBlock: bigint;
  checks: Check[];
  eip712: TypedData;
  handoff: Handoff;
  signature?: Hex;
  paymentMandateJson?: string;
  state: IntentState;
  txHash?: Hex;
  settlementId?: number;
  reportTx?: Hex;
  confirmTx?: Hex;
  note?: string;
  attempts?: number; // no longer counted; kept so older files still load
  mismatchSince?: string; // first time the authorization was seen used in a transaction that does not pay the recipient
  usedSince?: string; // first time the authorization was seen used without its event being found
  reportedAt?: string; // when the payment was reported on the ledger
  publisherAskedAt?: string; // when the publisher was last asked to confirm
  released?: boolean; // the operator let new payments to this source go ahead while the publisher has not decided
  /** What the gateway itself last reported for this payment, for the result report. Informational: money decisions come from the chain. */
  merchantName?: string; // the team name the order was created under
  gateway?: { status: string; attributionVerified?: boolean; txHash?: Hex; network?: string; payTo?: Hex; payer?: Hex; reason?: string; checkedAt: string; refusedCode?: number; refusedAt?: string; refusals?: number; askedAt?: string };
  /** Why a dispute was raised: chain (the transfer could not be matched), ledger or publisher. Chain disputes are re-checked. */
  disputeKind?: "chain" | "ledger" | "publisher";
  hspMode: "sim" | "real";
  createdAt: string;
  updatedAt: string;
}

/** States in which a signature exists (or may exist) that could still move money: no new intent for that source. */
const BLOCKING: IntentState[] = ["signing", "signed", "submitting", "submitted", "stale", "included", "reported", "disputed"];
/** A reported payment the operator released stops blocking new payments; it is still watched until the publisher decides. */
const isBlocking = (i: PaymentIntent): boolean => BLOCKING.includes(i.state) && !(i.state === "reported" && i.released === true);
const TERMINAL: IntentState[] = ["expired", "confirmed", "dismissed", "failed"];
const ZERO_TX = `0x${"0".repeat(64)}` as Hex;
/** The payment id is shown once nobody can use it to interfere with the quote. */
const SHOW_PAYMENT_ID: IntentState[] = ["reported", "confirmed", "disputed", "dismissed"];

/** Long hex strings (signatures, signed payloads, hashes) are cut out of anything that is logged. */
const redact = (text: string): string => text.replace(/0x[0-9a-fA-F]{64,}/g, "0x<redacted>").replace(/[A-Za-z0-9+/=_-]{120,}/g, "<redacted>");

/**
 * A short, fixed description of a failure for notes and HTTP replies. Gateway output can echo what
 * we sent (including signed data), so replies and notes carry only the gateway's code, and the log
 * gets the message with long hex removed.
 */
function brief(e: unknown, what: string): string {
  const detail = e instanceof McpError && e.detail !== undefined ? ` detail=${redact(JSON.stringify(e.detail) ?? "").slice(0, 400)}` : "";
  console.error(`[settle] ${what}: ${e instanceof Error ? e.constructor.name : typeof e}: ${redact(e instanceof Error ? e.message.split("\n")[0]! : String(e)).slice(0, 300)}${detail}`);
  if (e instanceof McpError) return e.code !== undefined ? `${what}: gateway code ${e.code}` : e.status ? `${what}: gateway HTTP ${e.status}` : `${what}: gateway error`;
  if (e instanceof HttpError || e instanceof GatewayShapeError) return `${what}: ${(e as Error).message}`;
  return `${what}: error (see server log)`;
}

/** A gateway call during prepare: whatever goes wrong reaches the browser only as a fixed description. */
async function gateway<T>(what: string, fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (e) {
    if (e instanceof HttpError) throw e;
    throw new HttpError(502, brief(e, `${what} failed`));
  }
}

/** A gateway status is shown only if it looks like one; anything else is not copied into a public note. */
const shownStatus = (s: string | undefined): string => (s && /^payment-[a-z-]{1,30}$/.test(s) ? s : s === undefined ? "unreachable" : "unrecognised status");
/** How long a mismatch must persist before a person is asked to look. */
const disputeWaitMs = () => Number(envOpt("PAYER_DISPUTE_WAIT_S") ?? "900") * 1000;

const intents = new JsonStore<{ list: PaymentIntent[] }>("intents.json", { list: [] });
const hsp = new HspClient(settings.hspUrl(), "footnote-payer");

export const listIntents = () => intents.get().list;
/** Reads the intents from disk again, as a restarted process would. */
export const reloadIntents = () => intents.reload().list;
export function getIntent(id: string): PaymentIntent {
  const i = intents.get().list.find((x) => x.id === id);
  if (!i) throw new HttpError(404, "no such payment intent");
  return i;
}
const msLeft = (i: PaymentIntent) => Date.parse(i.quoteExpiresAt) - Date.now();

/** Compare-and-set of an intent's state, done synchronously so two requests cannot both win. */
function move(id: string, from: IntentState[], to: IntentState, patch: Partial<PaymentIntent> = {}): PaymentIntent {
  let moved: PaymentIntent | undefined;
  intents.update((s) => {
    const i = s.list.find((x) => x.id === id);
    if (!i || !from.includes(i.state)) return;
    Object.assign(i, patch, { state: to, updatedAt: new Date().toISOString() });
    // signed material is kept only while it is still needed
    if (to === "included" || to === "reported" || TERMINAL.includes(to) || to === "disputed") {
      delete i.signature;
      delete i.paymentMandateJson;
    }
    moved = i;
  });
  if (!moved) throw new HttpError(409, `payment intent is ${getIntent(id).state}, expected ${from.join(" or ")}`, { intentId: id });
  return moved;
}

const patch = (id: string, p: Partial<PaymentIntent>) => intents.update((s) => void Object.assign(s.list.find((x) => x.id === id)!, p, { updatedAt: new Date().toISOString() }));

/** One job at a time per key (a source while preparing, an intent while changing it). */
const locks = new Map<string, Promise<unknown>>();
function withLock<T>(key: string, job: () => Promise<T>): Promise<T> {
  const prev = locks.get(key) ?? Promise.resolve();
  const run = prev.then(job, job);
  locks.set(key, run.catch(() => undefined));
  return run;
}

/** What the browser may see of an intent. Never the data to sign, the signature or the mandate. */
export function publicIntent(i: PaymentIntent) {
  return {
    id: i.id,
    sourceId: i.sourceId,
    slug: i.slug,
    publisher: i.publisher,
    amount: i.amount,
    paymentRequestId: SHOW_PAYMENT_ID.includes(i.state) ? i.paymentRequestId : undefined,
    token: { network: i.token.network, chainId: i.token.chainId, symbol: i.token.symbol, address: i.token.address, decimals: i.token.decimals },
    payer: i.payer,
    payTo: i.payTo,
    tokenTotalRaw: i.tokenTotalRaw,
    quoteExpiresAt: i.quoteExpiresAt,
    authorizationValidBefore: new Date(i.authorization.validBefore * 1000).toISOString(),
    checks: i.checks,
    state: i.state,
    blocking: isBlocking(i),
    released: i.released,
    reportedAt: i.reportedAt,
    merchantName: i.merchantName ?? settings.merchantName(),
    minConfirmations: i.hspMode === "real" ? settings.payerMinConfirmations() : undefined,
    txHash: i.txHash,
    settlementId: i.settlementId,
    reportTx: i.reportTx,
    confirmTx: i.confirmTx,
    note: i.note,
    gateway: i.gateway,
    hspMode: i.hspMode,
    createdAt: i.createdAt,
    updatedAt: i.updatedAt,
  };
}

/** Token amounts of intents from the last 24 hours that moved or may still move money. */
function committedToday(excludeId?: string): bigint {
  const since = Date.now() - 24 * 3600_000;
  return intents.get().list.filter((i) => i.id !== excludeId && Date.parse(i.createdAt) > since && i.state !== "expired" && i.state !== "failed").reduce((sum, i) => sum + i.tokenTotalRaw, 0n);
}

function assertPolicy(amount: bigint, excludeId?: string): void {
  if (amount > settings.maxPerSettlement()) throw new HttpError(422, `policy: ${amount} units exceeds the per-settlement limit`);
  if (committedToday(excludeId) + amount > settings.maxPerDay()) throw new HttpError(422, "policy: the 24-hour spending limit would be exceeded");
}

/** The code over merchant name, payer and every trusted recipient, from what is on the ledger right now. */
/**
 * Payees of the configured trust list only (design 005, decision 11): admitting an open source does not change this
 * code, so it never stops payments to everyone else. A source held by another owner than the list pins has no payee.
 */
async function configuredPayees(): Promise<{ sourceId: Hex; payTo?: Hex }[]> {
  const out: { sourceId: Hex; payTo?: Hex }[] = [];
  for (const t of configuredTrustList()) {
    const src = await getSource(t.sourceId);
    out.push({ sourceId: t.sourceId, payTo: src && ownerMatches(t, src.owner) ? src.payTo : undefined });
  }
  return out;
}

export async function currentOperatorCode(): Promise<string> {
  return operatorCode(settings.merchantName(), payerAddress(), await configuredPayees());
}

/** The confirmation code for one admitted payee: merchant name, payer and that payee (what the operator's admit confirmed). */
export const payeeCode = (sourceId: Hex, payTo: Hex): string => operatorCode(settings.merchantName(), payerAddress(), [{ sourceId, payTo }]);

/**
 * An admitted source is paid only while the payee the operator admitted is the one on the ledger: same owner, same payTo,
 * same code. A change stops payments to that source alone, until the operator admits it again.
 */
async function assertAdmittedPayee(sourceId: Hex): Promise<void> {
  const a = admittedSources().find((x) => x.sourceId.toLowerCase() === sourceId.toLowerCase());
  if (!a) return;
  if (configuredTrustList().some((t) => t.sourceId.toLowerCase() === sourceId.toLowerCase())) return; // configured: the global code covers it
  const src = await getSource(sourceId);
  if (!src || getAddress(src.owner) !== getAddress(a.owner) || getAddress(src.payTo) !== getAddress(a.payTo) || payeeCode(sourceId, src.payTo) !== a.code)
    throw new HttpError(409, "this admitted source's owner or payout address changed since the operator admitted it; admit it again before paying it");
}

async function assertOperatorConfirmed(sourceId?: Hex): Promise<void> {
  if (sourceId) await assertAdmittedPayee(sourceId);
  if (settings.hspMode() !== "real") return;
  // an admitted source is confirmed by its own admission, not by the code over the configured list
  if (sourceId && admittedSources().some((x) => x.sourceId.toLowerCase() === sourceId.toLowerCase()) && !configuredTrustList().some((t) => t.sourceId.toLowerCase() === sourceId.toLowerCase())) return;
  if (settings.operatorConfirmed() !== (await currentOperatorCode())) throw new HttpError(403, "the operator has not confirmed the merchant name, payer and recipients currently on the ledger (see the operator page)");
}

/**
 * A released payment stops blocking only while the ledger still shows it as reported. Before a new
 * payment to the same source is prepared or signed, every released one is read from the ledger:
 * rejected means its amount is owed again although the money moved, so it becomes a dispute and
 * blocks; confirmed is recorded; an unreadable ledger blocks too.
 */
async function settleReleased(sourceId: Hex, except?: string): Promise<void> {
  for (const r of intents.get().list.filter((x) => x.id !== except && x.sourceId.toLowerCase() === sourceId.toLowerCase() && x.state === "reported" && x.released === true)) {
    let st;
    try {
      st = await getSettlement(r.settlementId!);
    } catch (e) {
      throw new HttpError(503, brief(e, "an earlier payment to this publisher could not be checked on the ledger"), { intentId: r.id });
    }
    if (st.status === 3) {
      move(r.id, ["reported"], "disputed", { disputeKind: "publisher", note: "the publisher rejected the report although the transfer is on-chain" });
      throw new HttpError(409, "the publisher rejected an earlier payment to it; that dispute has to be sorted out first", { intentId: r.id });
    }
    if (st.status === 2) move(r.id, ["reported"], "confirmed", { note: undefined });
  }
}

/** Invoice requests carry a strictly increasing millisecond timestamp; a publisher accepts each one once. */
let lastIssuedAt = 0;
function nextIssuedAt(): number {
  lastIssuedAt = Math.max(Date.now(), lastIssuedAt + 1);
  return lastIssuedAt;
}

interface InvoiceReply {
  flowId: string;
  paymentRequestId: string;
  payer: Hex;
  amount: string;
}

/** Step A. Locks a quote for what is owed to one source and checks everything. Signs nothing. */
export function prepareSettlement(sourceId: Hex, opts: { flushed?: boolean } = {}): Promise<PaymentIntent> {
  return withLock(`source:${sourceId.toLowerCase()}`, async () => {
    // fresh ledger read: payTo may have changed; a paused or retired source is still owed what it is owed
    const publishers = await discoverPublishers(true, { forSettling: true });
    const pub = publishers.find((p) => p.sourceId.toLowerCase() === sourceId.toLowerCase());
    if (!pub) throw new HttpError(404, "this source is not trusted, not registered, or its agent is unreachable");
    const payer = payerAddress();
    if (!opts.flushed) await beforePrepare(pub.sourceId); // queued records go on the ledger before the tab is read
    await settleReleased(pub.sourceId); // before the tab is read: a rejection changes what is owed
    const tab = await tabOf(payer, pub.sourceId);
    const amount = tab.due - tab.reported;
    if (amount < settings.minSettlement()) throw new HttpError(409, "nothing to settle for this publisher");

    const mine = intents.get().list.filter((i) => i.sourceId.toLowerCase() === pub.sourceId.toLowerCase());
    const blocking = mine.find(isBlocking);
    if (blocking) throw new HttpError(409, `a payment to this publisher is still in progress (${blocking.state})`, { intentId: blocking.id });
    for (const r of mine.filter((i) => i.state === "review")) {
      // an unsigned quote is reused only while it is fresh, for the same amount, and its order is still unpaid
      if (msLeft(r) > 30_000 && r.amount === amount && !(await hspPaymentUsed(payer, pub.sourceId, r.paymentRequestId))) return r;
      move(r.id, ["review"], "expired", { note: "quote no longer usable" });
    }

    await assertOperatorConfirmed(pub.sourceId);
    assertPolicy(amount);

    // 1. the receiving agent states its terms as an HSP order
    const requestInvoice = async (fresh: boolean) => {
      const issuedAt = nextIssuedAt();
      const signature = await payerAccount().signMessage({ message: invoiceRequestMessage(pub.sourceId, payer, issuedAt, fresh) });
      // an admitted source is reached only through the safe fetcher (code review H4)
      return pubPost<InvoiceReply>(pub, "/invoice", { payer, issuedAt, signature, fresh });
    };
    // an order that was already paid, or already has a signature out, must never be quoted again
    const spent = async (id: string) => (await hspPaymentUsed(payer, pub.sourceId, id)) || intents.get().list.some((i) => i.paymentRequestId === id && i.state !== "review" && i.state !== "expired");
    let inv = await requestInvoice(["failed", "dismissed"].includes(mine[0]?.state ?? ""));
    if (await spent(inv.paymentRequestId)) inv = await requestInvoice(true);
    if (await spent(inv.paymentRequestId)) throw new HttpError(502, "the publisher keeps returning an order that was already used");
    if (BigInt(inv.amount) !== amount) throw new HttpError(502, `publisher invoiced ${inv.amount} units, the ledger says ${amount}`);

    // 2. read the order back from the gateway and compare it with the ledger; a missing field is a failure
    await gateway("listing the gateway's tools", () => hsp.assertTools());
    const order = await gateway("get_order", () => hsp.getOrder(inv.flowId));
    const checks: Check[] = [];
    if (order.paymentRequestId !== undefined && order.paymentRequestId !== inv.paymentRequestId) throw new HttpError(502, "the order at the gateway is not the one the publisher named");
    if (order.merchantName !== undefined && order.merchantName !== settings.merchantName()) throw new HttpError(502, "the order carries a different merchant name; the payment would not be attributed");
    // the live gateway returns both; against it, a reply without them is not accepted
    if (settings.hspMode() === "real" && (order.paymentRequestId === undefined || order.merchantName === undefined)) throw new HttpError(502, "the gateway's order carries no order id or merchant name to compare");
    // a comparison that could not be made is shown as such, not left out
    checks.push(order.paymentRequestId !== undefined ? { label: "Order at the gateway is the one the publisher named", ok: true } : { label: "Order at the gateway is the one the publisher named", ok: "skipped", detail: "the gateway's reply carries no order id to compare" });
    checks.push(order.merchantName !== undefined ? { label: "Order carries our merchant name", ok: true, detail: order.merchantName } : { label: "Order carries our merchant name", ok: "skipped", detail: "the gateway's reply carries no merchant name to compare" });
    if (order.methods.length !== 1 || order.hasModifiers) throw new HttpError(502, "order must have exactly one payment method and no surcharges");
    checks.push({ label: "Order has one payment method and no surcharges", ok: true });
    const method = order.methods[0]!;
    if (getAddress(method.payTo) !== getAddress(pub.onChain.payTo)) throw new HttpError(502, "order pays an address that is not the publisher's payTo on the ledger");
    checks.push({ label: "Recipient is the payTo registered on the ledger", ok: true, detail: pub.onChain.payTo });
    if (usdToUnits(order.amountUsd) !== amount) throw new HttpError(502, `order amount ${order.amountUsd} USD differs from what the ledger says is owed`);
    checks.push({ label: "Order amount equals what the ledger says is owed", ok: true, detail: `${order.amountUsd} USD` });
    const { tokens } = await gateway("get_chain_config", () => hsp.getChainConfig());
    const token = tokens.find((t) => t.chainId === method.chainId && getAddress(t.address) === getAddress(method.contract));
    if (!token) throw new HttpError(502, "order uses a token the gateway's chain config does not list");
    if (token.protocol !== "eip3009") throw new HttpError(502, `token ${token.symbol} uses ${token.protocol}; only eip3009 tokens are supported`);
    // with real money the token must be the USDC the operator pinned for that chain, whatever the gateway lists (code review M10)
    if (isProduction()) {
      const pinned = envOpt(`HSP_USDC_${token.chainId}`);
      if (!pinned || getAddress(pinned) !== getAddress(token.address)) throw new HttpError(502, `the order's token ${token.address} is not the USDC pinned for chain ${token.chainId}`);
    }
    if (token.decimals !== 6) throw new HttpError(502, `token ${token.symbol} has ${token.decimals} decimals; only 6-decimal dollar tokens are supported`);
    checks.push({ label: "Token is listed by the gateway", ok: true, detail: `${token.symbol} on ${token.network}` });

    // 3. lock the quote and check exactly what would be signed
    const prepared = await gateway("prepare_payment", () => hsp.preparePayment({ flowId: inv.flowId, payer, protocol: "eip3009" }));
    // the gateway repeats recipient, payer and order id next to the data to sign: they must be the ones asked for
    if (prepared.payTo && getAddress(prepared.payTo) !== getAddress(pub.onChain.payTo)) throw new HttpError(502, "the quote names a recipient other than the publisher's payTo on the ledger");
    if (prepared.payer && getAddress(prepared.payer) !== getAddress(payer)) throw new HttpError(502, "the quote names a payer other than this agent's wallet");
    if (prepared.paymentRequestId !== undefined && prepared.paymentRequestId !== inv.paymentRequestId) throw new HttpError(502, "the quote is for an order other than the one the publisher named");
    if (settings.hspMode() === "real" && (!prepared.payTo || !prepared.payer || prepared.paymentRequestId === undefined)) throw new HttpError(502, "the gateway's quote does not name recipient, payer and order");
    if (prepared.paymentRequestId !== undefined) checks.push({ label: "Quote is for the order the publisher named", ok: true });
    let auth;
    try {
      auth = assertSafeToSign(prepared.eip712, { payer, payTo: pub.onChain.payTo, token, amount, tokenTotalRaw: prepared.tokenTotalRaw, maxFee: settings.maxFee(), maxValiditySeconds: settings.maxAuthValidity() });
    } catch (e) {
      throw new HttpError(502, (e as Error).message);
    }
    assertPolicy(prepared.tokenTotalRaw);
    const fee = prepared.tokenTotalRaw - amount;
    checks.push({ label: "Data to sign moves the exact amount from this agent to the recipient", ok: true, detail: fee > 0n ? `${fee} units above the debt: the gateway's token rate and fees` : "nothing on top" });
    checks.push({ label: "Authorization expires soon after the quote", ok: true, detail: `valid until ${new Date(auth.validBefore * 1000).toISOString()}` });
    // informational: a wrong name cannot redirect money, it only makes the signature unusable
    const domainName = prepared.eip712.domain.name;
    if (token.name !== undefined && domainName !== undefined) checks.push({ label: "Signing domain names the token as the gateway lists it", ok: String(domainName) === token.name, detail: `${String(domainName)} / ${token.name}` });

    const reader = chainReader(token.chainId);
    let fromBlock = 0n;
    if (reader) {
      const [balance, head] = await Promise.all([tokenBalance(reader, token.address, payer), reader.getBlockNumber()]);
      fromBlock = head > 5n ? head - 5n : 0n;
      if (balance < prepared.tokenTotalRaw) throw new HttpError(422, `the paying wallet holds ${balance} ${token.symbol} units, needs ${prepared.tokenTotalRaw}`);
      checks.push({ label: `Paying wallet holds enough ${token.symbol}`, ok: true });
    } else {
      // without a way to read the settlement chain a real payment could not be followed safely
      if (settings.hspMode() === "real") throw new HttpError(502, `no RPC is configured for chain ${token.chainId}; set RPC_URL_${token.chainId}`);
      checks.push({ label: `Paying wallet holds enough ${token.symbol}`, ok: "skipped", detail: "no RPC configured for the settlement chain" });
    }
    checks.push({ label: "Within the spending policy", ok: true });

    const now = new Date().toISOString();
    const intent: PaymentIntent = {
      id: randomBytes(8).toString("hex"),
      sourceId: pub.sourceId,
      slug: pub.slug,
      publisher: pub.name,
      amount,
      flowId: inv.flowId,
      paymentRequestId: inv.paymentRequestId,
      token,
      payer,
      payTo: pub.onChain.payTo,
      tokenTotalRaw: prepared.tokenTotalRaw,
      quoteExpiresAt: prepared.quoteExpiresAt && !Number.isNaN(Date.parse(prepared.quoteExpiresAt)) ? new Date(prepared.quoteExpiresAt).toISOString() : new Date(Date.now() + 5 * 60_000).toISOString(),
      authorization: { nonce: auth.nonce, validAfter: auth.validAfter, validBefore: auth.validBefore },
      fromBlock,
      checks,
      eip712: prepared.eip712,
      handoff: prepared.handoff,
      state: "review",
      merchantName: settings.merchantName(),
      hspMode: settings.hspMode(),
      createdAt: now,
      updatedAt: now,
    };
    intents.update((s) => void s.list.unshift(intent));
    return intent;
  });
}

/** Step B. The person approved: sign exactly what was reviewed and hand it to the gateway. */
export function approveIntent(id: string): Promise<PaymentIntent> {
  return withLock(`intent:${id}`, async () => {
    const i = getIntent(id);
    if (i.state !== "review") throw new HttpError(409, `payment intent is ${i.state}, expected review`, { intentId: id });
    if (msLeft(i) < 30_000) {
      move(id, ["review"], "expired", { note: "quote ran out before approval" });
      throw new HttpError(409, "the quote ran out; prepare the payment again", { intentId: id });
    }
    try {
      await settleReleased(i.sourceId, id);
    } catch (e) {
      move(id, ["review"], "expired", { note: "an earlier payment to this publisher has to be sorted out first" });
      throw e;
    }
    const siblings = intents.get().list.filter((x) => x.id !== id && x.sourceId === i.sourceId);
    if (siblings.some(isBlocking)) throw new HttpError(409, "another payment to this publisher is in progress");
    for (const r of siblings.filter((x) => x.state === "review")) move(r.id, ["review"], "expired", { note: "superseded by another approval" });
    assertPolicy(i.tokenTotalRaw, id);
    await assertOperatorConfirmed(i.sourceId);
    if (await hspPaymentUsed(i.payer, i.sourceId, i.paymentRequestId)) {
      move(id, ["review"], "expired", { note: "this order is already reported as paid on the ledger" });
      throw new HttpError(409, "this order is already reported as paid; prepare the payment again", { intentId: id });
    }
    // what is owed must still be at least what was quoted: a report made elsewhere since prepare is not paid again,
    // while a citation recorded in between only means more stays owed after this payment (design 004, review change 13)
    const tab = await tabOf(i.payer, i.sourceId);
    if (tab.due - tab.reported < i.amount) {
      move(id, ["review"], "expired", { note: "the amount owed on the ledger changed after the quote" });
      throw new HttpError(409, "the amount owed changed; prepare the payment again", { intentId: id });
    }
    // the recipient must still be the one on the ledger: a payTo changed since prepare is not signed for
    const src = await getSource(i.sourceId);
    if (!src || getAddress(src.payTo) !== getAddress(i.payTo)) {
      move(id, ["review"], "expired", { note: "the publisher's payTo on the ledger changed after the quote" });
      throw new HttpError(409, "the recipient on the ledger changed; prepare the payment again", { intentId: id });
    }
    const reader = chainReader(i.token.chainId);
    if (reader && (await tokenBalance(reader, i.token.address, i.payer)) < i.tokenTotalRaw) throw new HttpError(422, "the paying wallet no longer holds enough to pay");

    move(id, ["review"], "signing"); // from here on a signature may exist: the intent blocks
    let signature: Hex;
    try {
      const { EIP712Domain: _derived, ...types } = i.eip712.types;
      signature = await payerAccount().signTypedData({ domain: i.eip712.domain, types, primaryType: i.eip712.primaryType, message: i.eip712.message } as never);
    } catch (e) {
      move(id, ["signing"], "review", { note: brief(e, "signing failed, nothing was signed") }); // no signature exists
      throw new HttpError(500, "the data could not be signed; nothing was sent", { intentId: id });
    }
    patch(id, { signature });
    try {
      const paymentMandateJson = await hsp.finalizePayment({ signature, handoff: i.handoff });
      return move(id, ["signing"], "signed", { paymentMandateJson });
    } catch (e) {
      move(id, ["signing"], "stale", { note: brief(e, "finalize_payment failed after signing") });
      throw new HttpError(502, "the gateway did not accept the signature; the authorization is being watched until it can no longer be used", { intentId: id });
    }
  });
}

/** Step C. The person approved again: ask the gateway to execute. Returns as soon as the gateway has answered. */
export function submitIntent(id: string): Promise<PaymentIntent> {
  return withLock(`intent:${id}`, async () => {
    const i = move(id, ["signed"], "submitting");
    if (msLeft(i) < 15_000) {
      move(id, ["submitting"], "stale", { note: "quote ran out before submission" });
      throw new HttpError(409, "the quote ran out before submission; the signed authorization is being watched until it can no longer be used", { intentId: id });
    }
    try {
      await hsp.submitPayment(i.paymentMandateJson!);
      return move(id, ["submitting"], "submitted");
    } catch (e) {
      if (e instanceof McpError && e.code !== undefined) {
        move(id, ["submitting"], "stale", { note: brief(e, "the gateway refused the mandate") });
        throw new HttpError(502, `the gateway refused the payment (code ${e.code})`, { intentId: id });
      }
      // timeout or network error: the gateway may have accepted it; the chain or the gateway will tell
      return move(id, ["submitting"], "submitted", { note: brief(e, "outcome of submit_payment unknown") });
    }
  });
}

/** Statuses after which the gateway's report no longer changes. */
const GATEWAY_FINAL = ["payment-finalized", "payment-failed"];

/** Asks the gateway about this payment and keeps what it said on the intent; undefined when it cannot be asked. */
async function askGateway(i: PaymentIntent) {
  let refusal: number | undefined;
  const pay = await hsp.queryPayment({ flowId: i.flowId, merchantName: settings.merchantName() }).catch((e) => {
    // an answer from the gateway that is an error counts as a refusal (code -1 when it gave none); a network failure does not
    if (e instanceof McpError && (e.code !== undefined || (e.status === undefined && !/^cannot reach|empty reply/.test(e.message)))) refusal = e.code ?? -1;
    return undefined;
  });
  const now = new Date().toISOString();
  if (pay) patch(i.id, { gateway: { status: shownStatus(pay.status), attributionVerified: pay.attributionVerified, txHash: pay.txHash, network: pay.network?.slice(0, 40), payTo: pay.payTo, payer: pay.payer, reason: pay.phase === "failed" ? "see the server log" : undefined, checkedAt: now } });
  // the gateway answered, but with an error code instead of a status: remembered next to the last status it gave
  else if (refusal !== undefined && i.gateway) patch(i.id, { gateway: { ...i.gateway, refusedCode: refusal, refusedAt: i.gateway.refusedAt ?? now, refusals: (i.gateway.refusals ?? 0) + 1, askedAt: now } });
  if (pay?.phase === "failed" && pay.statusReason) console.error(`[settle] gateway reports ${shownStatus(pay.status)} for intent ${i.id}: ${redact(pay.statusReason).slice(0, 300)}`);
  return pay;
}

/**
 * After the money has moved the gateway keeps counting confirmations (included, safe, finalized).
 * Its last word is kept for the result report; it does not change the intent's state. The gateway
 * is asked at most every 30 seconds per payment, for at most an hour, and no more once it has given
 * a final status or has refused the question three times (the QA gateway answers "payment invalid"
 * for a payment some time after it reported it safe).
 */
export async function followGateway(id: string): Promise<PaymentIntent> {
  const i = getIntent(id);
  const moved: IntentState[] = ["included", "reported", "confirmed"];
  const g = i.gateway;
  if (!moved.includes(i.state) || (g && GATEWAY_FINAL.includes(g.status))) return i;
  if (Date.now() - Date.parse(i.createdAt) > 3600_000) return i;
  if (g && (g.refusals ?? 0) >= 3) return i;
  const last = Date.parse(g?.askedAt ?? g?.checkedAt ?? "1970-01-01T00:00:00Z");
  if (Date.now() - Math.max(last, Date.parse(g?.checkedAt ?? "1970-01-01T00:00:00Z")) < Number(envOpt("PAYER_GATEWAY_FOLLOW_S") ?? "30") * 1000) return i;
  await askGateway(i);
  return getIntent(id);
}

/** The authorization's state and the chain's clock, both read at one block. */
async function authorizationAt(reader: NonNullable<ReturnType<typeof chainReader>>, i: PaymentIntent): Promise<{ used: boolean; headTime: number }> {
  const head = await reader.getBlock({ blockTag: "latest" });
  return { used: await authorizationUsed(reader, i.token.address, i.payer, i.authorization.nonce, head.number), headTime: Number(head.timestamp) };
}

/** Looks for the transfer on the settlement chain. true: it paid the recipient; false: mined, and it did not; undefined: not known yet. */
async function transferOnChain(i: PaymentIntent): Promise<{ tx?: Hex; paid: boolean | undefined }> {
  const reader = chainReader(i.token.chainId);
  if (!reader) return { paid: undefined };
  const tx = await findAuthorizationTx(reader, i.token.address, i.payer, i.authorization.nonce, i.fromBlock);
  if (!tx) return { paid: undefined };
  return { tx, paid: await transferIn(reader, tx, i.token.address, i.payer, i.payTo, i.tokenTotalRaw, settings.payerMinConfirmations()) };
}

/** Moves an intent one step forward from whatever state it is in. Safe to call any number of times. */
export function advanceIntent(id: string): Promise<PaymentIntent> {
  return withLock(`intent:${id}`, async () => {
    const i = getIntent(id);
    switch (i.state) {
      case "signing":
        return move(id, ["signing"], "stale", { note: "interrupted while signing" });
      case "signed":
        return msLeft(i) < 15_000 ? move(id, ["signed"], "stale", { note: "quote ran out before submission" }) : i;
      case "submitting":
        return move(id, ["submitting"], "submitted", { note: "interrupted during submit_payment; outcome unknown" });
      case "submitted":
      case "stale": {
        const reader = chainReader(i.token.chainId);
        const queryGateway = () => askGateway(i);
        if (reader) {
          // 1. the transfer itself, found by the token's event
          let found: { tx?: Hex; paid: boolean | undefined } = { paid: undefined };
          let searchFailed = false;
          try {
            found = await transferOnChain(i);
          } catch (e) {
            searchFailed = true; // a failed search decides nothing by itself; the nonce below still can
            patch(id, { note: brief(e, "could not search the settlement chain") });
          }
          if (found.tx && found.paid === true) return move(id, [i.state], "included", { txHash: found.tx, note: undefined });
          if (found.tx && found.paid === undefined) {
            const depth = settings.payerMinConfirmations();
            patch(id, { note: depth > 1 ? `the transfer is in a block; waiting until it is ${depth} blocks deep (or until the chain can be read again)` : "the transfer is in a block; waiting for its receipt" });
            return getIntent(id); // mined, not readable or not deep enough yet: wait
          }
          if (found.tx && found.paid === false) {
            // mined and it does not pay the recipient. Only if that stays so for a while is a person asked to look.
            const since = i.mismatchSince ?? new Date().toISOString();
            if (Date.now() - Date.parse(since) >= disputeWaitMs()) return move(id, [i.state], "disputed", { txHash: found.tx, disputeKind: "chain", note: "the authorization was used on-chain in a transaction that does not pay the recipient" });
            patch(id, { mismatchSince: since });
            return getIntent(id);
          }
          // 2. no event found. The nonce, read together with the chain's clock, says whether the signature can still move money.
          let at: { used: boolean; headTime: number };
          try {
            at = await authorizationAt(reader, i);
          } catch (e) {
            patch(id, { note: brief(e, "could not read the settlement chain") });
            return getIntent(id);
          }
          if (at.used) {
            // used (or cancelled) but its event is not visible yet: usually a lagging log index, so wait, and ask a person only much later
            const since = i.usedSince ?? new Date().toISOString();
            if (Date.now() - Date.parse(since) >= disputeWaitMs()) return move(id, [i.state], "disputed", { disputeKind: "chain", note: "the authorization is marked used on-chain but no transfer to the recipient was found" });
            patch(id, { usedSince: since });
            return getIntent(id);
          }
          if (at.headTime > i.authorization.validBefore + 60) {
            // unused, and expired by the chain's own clock: it can never move money. No event search is needed for this.
            const pay = await queryGateway();
            return move(id, [i.state], "failed", { note: `no payment happened (gateway: ${shownStatus(pay?.status)}); the authorization was never used and can no longer be used` });
          }
          if (searchFailed) return getIntent(id);
        }
        const pay = await queryGateway();
        if (pay?.phase === "included") {
          if (reader && pay.txHash && (await transferIn(reader, pay.txHash, i.token.address, i.payer, i.payTo, i.tokenTotalRaw, settings.payerMinConfirmations())) === true) return move(id, [i.state], "included", { txHash: pay.txHash, note: undefined });
          if (!reader && i.hspMode !== "real" && pay.attributionVerified === true) return move(id, [i.state], "included", { txHash: pay.txHash ?? ZERO_TX, note: "settlement chain cannot be read here; relying on the gateway's status" });
          return i; // the gateway says included; wait until the transfer is visible on-chain
        }
        if (!reader) {
          // without a reader nothing about a real payment is decided here; on the simulator the gateway's word and the local clock are used
          if (i.hspMode === "real") {
            patch(id, { note: `the settlement chain cannot be read: set RPC_URL_${i.token.chainId}; nothing is decided until then` });
            return getIntent(id);
          }
          if (pay?.phase === "failed" && Date.now() / 1000 > i.authorization.validBefore + 120) return move(id, [i.state], "failed", { note: `no payment happened (gateway: ${shownStatus(pay.status)}); the authorization can no longer be used` });
        }
        if (pay && i.state === "submitted") patch(id, { note: `gateway: ${shownStatus(pay.status)}` });
        return getIntent(id);
      }
      case "disputed": {
        // a dispute raised because the transfer could not be matched is looked at again: the chain may simply have been slow to show it
        if (i.disputeKind !== "chain") return i;
        const found = await transferOnChain(i);
        if (found.tx && found.paid === true) return move(id, ["disputed"], "included", { txHash: found.tx, disputeKind: undefined, note: "the transfer to the recipient was found after all" });
        return i;
      }
      case "included": {
        const outcome = await withLedgerLock(async () => {
          if (await hspPaymentUsed(i.payer, i.sourceId, i.paymentRequestId)) {
            // our own earlier report whose reply was lost: adopt it only if it is for this very transfer
            const s = await findSettlement(i.payer, i.sourceId, i.paymentRequestId);
            return s && s.amount === i.amount && s.settleTx.toLowerCase() === (i.txHash ?? ZERO_TX).toLowerCase() ? { settlementId: s.id } : undefined;
          }
          let r;
          try {
            r = await reportPayment(payerAccount(), { sourceId: i.sourceId, amount: i.amount, paymentRequestId: i.paymentRequestId, settleTx: i.txHash ?? ZERO_TX, settleChainId: i.token.chainId });
          } catch (e) {
            // a revert carries the ledger's own reason (for example ExceedsDue); it is not secret and tells the operator what is wrong
            brief(e, "report to the ledger failed");
            const reason = /Error: ([A-Za-z]+\([^)\n]{0,40}\))/.exec((e as Error).message)?.[1];
            throw new HttpError(502, reason ? `the ledger refused the report: ${reason}` : "the report could not be sent to the ledger");
          }
          return { settlementId: r.settlementId, reportTx: r.hash };
        });
        if (!outcome) return move(id, ["included"], "disputed", { disputeKind: "ledger", note: "this payment id is already reported on the ledger for a different transfer or amount" });
        return move(id, ["included"], "reported", { ...outcome, reportedAt: new Date().toISOString() });
      }
      case "reported": {
        const st = await getSettlement(i.settlementId!);
        if (st.status === 2) return move(id, ["reported"], "confirmed");
        if (st.status === 3) return move(id, ["reported"], "disputed", { disputeKind: "publisher", note: "the publisher rejected the report although the transfer is on-chain" });
        const pub = (await discoverPublishers(false, { forSettling: true })).find((p) => p.sourceId === i.sourceId && p.reachable);
        if (!pub) {
          patch(id, { note: "the publisher's agent cannot be reached to confirm; it will be asked again" });
          return getIntent(id);
        }
        patch(id, { publisherAskedAt: new Date().toISOString() });
        const d = await pubPost<{ outcome: string; tx?: Hex; reason?: string }>(pub, "/confirm", { settlementId: i.settlementId }).catch((e) => ({ outcome: "pending", reason: brief(e, "publisher did not answer"), tx: undefined }));
        if (d.outcome === "confirmed") return move(id, ["reported"], "confirmed", { confirmTx: d.tx, note: undefined });
        if (d.outcome === "rejected") return move(id, ["reported"], "disputed", { confirmTx: d.tx, disputeKind: "publisher", note: `publisher rejected: ${d.reason ?? ""}` });
        patch(id, { note: `publisher: ${d.reason ?? "pending"}` });
        return getIntent(id);
      }
      default:
        return i;
    }
  });
}

/** Advances once; a failure is written on the intent instead of being lost. */
async function advanceQuietly(id: string): Promise<PaymentIntent> {
  try {
    return await advanceIntent(id);
  } catch (e) {
    patch(id, { note: brief(e, "could not advance") });
    return getIntent(id);
  }
}

/** Keeps advancing until the intent is settled one way or the other, or the time is up. */
export async function runIntent(id: string, maxMs = 240_000, everyMs = settings.hspMode() === "real" ? 15_000 : 4_000): Promise<PaymentIntent> {
  const deadline = Date.now() + maxMs;
  let i = await advanceQuietly(id);
  while (!TERMINAL.includes(i.state) && i.state !== "disputed" && i.state !== "review" && i.state !== "signed" && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, everyMs));
    i = await advanceQuietly(id);
  }
  return i;
}

/**
 * Background sweep: any intent that is on its way (also after a restart) keeps being advanced,
 * so money that moved is always reported even if nobody is watching the page.
 */
export function startSweeper(everyMs = 20_000): NodeJS.Timeout {
  const onTheWay: IntentState[] = ["signing", "signed", "submitting", "submitted", "stale", "included", "reported"];
  let running = false;
  const timer = setInterval(async () => {
    if (running) return;
    running = true;
    try {
      for (const i of intents.get().list.filter((x) => onTheWay.includes(x.state) || (x.state === "disputed" && x.disputeKind === "chain"))) {
        // a released payment is waiting for a publisher that does not answer: ask every five minutes, not every sweep
        if (i.state === "reported" && i.released && Date.now() - Date.parse(i.publisherAskedAt ?? "1970-01-01T00:00:00Z") < 5 * 60_000) continue;
        await advanceQuietly(i.id);
      }
      for (const i of intents.get().list.slice(0, 50)) await followGateway(i.id).catch(() => undefined);
    } finally {
      running = false;
    }
  }, everyMs);
  timer.unref();
  return timer;
}

/**
 * An operator closes a dispute after sorting it out with the publisher. The amount still counts
 * toward limits. Closing frees the debt to be paid again, so a dispute about a transfer that could
 * not be matched is closed only once the chain has been searched again and still shows no payment
 * to the recipient.
 */
export function dismissIntent(id: string): Promise<PaymentIntent> {
  return withLock(`intent:${id}`, async () => {
    const i = getIntent(id);
    if (i.state !== "disputed") throw new HttpError(409, `payment intent is ${i.state}, expected disputed`, { intentId: id });
    if (i.disputeKind === "chain") {
      if (!chainReader(i.token.chainId)) throw new HttpError(409, "the settlement chain cannot be read here, so it cannot be ruled out that the recipient was paid", { intentId: id });
      let found;
      try {
        found = await transferOnChain(i);
      } catch (e) {
        throw new HttpError(503, brief(e, "the settlement chain could not be searched; try again"), { intentId: id });
      }
      if (found.tx && found.paid === true) {
        move(id, ["disputed"], "included", { txHash: found.tx, disputeKind: undefined, note: "the transfer to the recipient was found after all" });
        throw new HttpError(409, "the transfer to the recipient is on-chain after all; the payment is being reported instead of dismissed", { intentId: id });
      }
      if (found.tx && found.paid === undefined) throw new HttpError(503, "the transaction that used the authorization cannot be read yet; try again", { intentId: id });
    }
    return move(id, ["disputed"], "dismissed", { note: "dismissed by the operator" });
  });
}

/**
 * An operator lets new payments to a publisher go ahead although an earlier one is still waiting for the
 * publisher's confirmation. Safe because the reported amount is already taken off what is owed on the
 * ledger; the released payment keeps being watched, and blocks again if the publisher rejects it.
 * Only after the publisher has had `PAYER_RELEASE_WAIT_S` (600) to answer.
 */
export function releaseIntent(id: string): Promise<PaymentIntent> {
  return withLock(`intent:${id}`, async () => {
    const i = getIntent(id);
    if (i.state !== "reported") throw new HttpError(409, `payment intent is ${i.state}; only a reported payment that waits for the publisher can be released`, { intentId: id });
    // the ledger says whether the publisher has decided meanwhile, and when the report was made
    let st;
    try {
      st = await getSettlement(i.settlementId!);
    } catch (e) {
      throw new HttpError(503, brief(e, "the payment could not be checked on the ledger"), { intentId: id });
    }
    if (st.status === 2) return move(id, ["reported"], "confirmed", { note: undefined });
    if (st.status === 3) {
      move(id, ["reported"], "disputed", { disputeKind: "publisher", note: "the publisher rejected the report although the transfer is on-chain" });
      throw new HttpError(409, "the publisher has rejected this payment; it is a dispute now and cannot be released", { intentId: id });
    }
    const waited = Date.now() - Number(st.reportedAt) * 1000;
    const need = settings.releaseWait() * 1000;
    if (need > 0 && waited < need) throw new HttpError(409, `the publisher still has ${Math.ceil((need - waited) / 1000)} s to confirm before this can be released`, { intentId: id });
    patch(id, { released: true, note: "released by the operator: new payments may go ahead; this one is still waiting for the publisher" });
    return getIntent(id);
  });
}

/** Rows for the settlements table: intents that reached the gateway, then rows from before intents existed. */
export function settlementsView() {
  const shown: IntentState[] = ["submitted", "stale", "included", "reported", "confirmed", "disputed", "dismissed", "failed"];
  const rows = intents.get().list.filter((i) => shown.includes(i.state)).map((i) => ({ id: i.id, publisher: i.publisher, amount: i.amount, paymentRequestId: SHOW_PAYMENT_ID.includes(i.state) ? i.paymentRequestId : undefined, settleTx: i.txHash, settleChainId: i.token.chainId, reportTx: i.reportTx, confirmTx: i.confirmTx, status: i.state, hspMode: i.hspMode, createdAt: i.createdAt, note: i.note, gateway: i.gateway, payer: i.payer, payTo: i.payTo, tokenTotalRaw: i.tokenTotalRaw, network: i.token.network, merchantName: settings.merchantName() }));
  const legacyFile = resolve(paths.var, "settlements.json");
  const legacy = existsSync(legacyFile) ? ((JSON.parse(readFileSync(legacyFile, "utf8"), reviver) as { list?: Record<string, unknown>[] }).list ?? []) : [];
  return [...rows, ...legacy];
}

// ---------------------------------------------------------------------------------------------
// One approval for many payments (design 004, E). Each payment is still prepared, approved and
// submitted by the single-payment functions above, with every check they make; these only walk a
// list a person has seen, one payment after another, and report what happened to each.

export interface BatchOutcome {
  id?: string;
  slug?: string;
  publisher?: string;
  ok: boolean;
  state?: IntentState;
  error?: string;
  intentId?: string;
}

const outcomeOf = (e: unknown): Pick<BatchOutcome, "error" | "intentId"> => ({
  error: e instanceof HttpError ? e.message : brief(e, "failed"),
  intentId: e instanceof HttpError && typeof e.extra?.intentId === "string" ? e.extra.intentId : undefined,
});

/** Hook run before a source's tab is read for a payment (batched citation records are flushed here). */
let beforePrepare: (sourceId: Hex) => Promise<void> = async () => undefined;
export function setBeforePrepare(fn: (sourceId: Hex) => Promise<void>): void {
  beforePrepare = fn;
}

/** Prepares a payment for every publisher that is owed at least the minimum. Signs nothing. */
export async function prepareAll(): Promise<{ prepared: PaymentIntent[]; skipped: BatchOutcome[] }> {
  const prepared: PaymentIntent[] = [];
  const skipped: BatchOutcome[] = [];
  for (const pub of await discoverPublishers(true, { forSettling: true })) {
    try {
      await beforePrepare(pub.sourceId);
      const tab = await tabOf(payerAddress(), pub.sourceId);
      if (tab.due - tab.reported < settings.minSettlement()) continue;
      prepared.push(await prepareSettlement(pub.sourceId, { flushed: true }));
    } catch (e) {
      skipped.push({ slug: pub.slug, publisher: pub.name, ok: false, ...outcomeOf(e) });
    }
  }
  return { prepared, skipped };
}

/** Approves exactly the listed intents, in order. Each one is checked again as a single approval is. */
export async function approveMany(ids: string[]): Promise<BatchOutcome[]> {
  const out: BatchOutcome[] = [];
  for (const id of [...new Set(ids)]) {
    try {
      const i = await approveIntent(id);
      out.push({ id, slug: i.slug, publisher: i.publisher, ok: true, state: i.state });
    } catch (e) {
      out.push({ id, ok: false, state: intents.get().list.find((x) => x.id === id)?.state, ...outcomeOf(e) });
    }
  }
  return out;
}

/** Submits exactly the listed signed intents, in order. */
export async function submitMany(ids: string[]): Promise<BatchOutcome[]> {
  const out: BatchOutcome[] = [];
  for (const id of [...new Set(ids)]) {
    try {
      const i = await submitIntent(id);
      out.push({ id, slug: i.slug, publisher: i.publisher, ok: true, state: i.state });
    } catch (e) {
      out.push({ id, ok: false, state: intents.get().list.find((x) => x.id === id)?.state, ...outcomeOf(e) });
    }
  }
  return out;
}
