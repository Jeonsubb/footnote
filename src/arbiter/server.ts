/**
 * The arbiter agent (design 005, E). Its key is the ledger's `arbiter`. It rules escalated claims by a fixed,
 * deterministic rule (src/arbiter/evidence.ts, src/arbiter/rule.ts), publishes every ruling record before the
 * ruling goes on the ledger, and puts the record's hash on the ledger with it. It is operated by the Footnote
 * team: a ruling is only as neutral as that, which is why every record can be re-run by anyone.
 *
 *   GET  /arbiter                    status
 *   GET  /arbiter/rulings            recent rulings
 *   GET  /arbiter/rulings/:claimId   the full record
 *   POST /arbiter/run                rule every escalated claim whose delay has passed (operator token)
 *
 * Automatic rulings every minute only with ARBITER_AUTO=1, which the production profile refuses.
 */
import { timingSafeEqual } from "node:crypto";
import { serve } from "@hono/node-server";
import { Hono } from "hono";
import { getAddress, type Hex } from "viem";
import type { PrivateKeyAccount } from "viem/accounts";
import { FootnoteLedgerAbi } from "../chain/artifacts.ts";
import { accountFromEnv, publicClient } from "../chain/client.ts";
import { arbiterAddress, claimCount, getClaim, rulingDelay, ruleClaim, type ClaimOnChain } from "../chain/ledger.ts";
import { envOpt, settings } from "../shared/config.ts";
import { HttpError } from "../shared/http.ts";
import { isProduction } from "../shared/production.ts";
import { JsonStore, toJson } from "../shared/store.ts";
import { fetchExactText } from "./fetch.ts";
import { ESCALATION_WINDOW_S, RetryLater, rule, sealed, type Deps, type RulingRecord } from "./rule.ts";

const ESCALATED = 5;
const RESEND_AFTER_MS = 10 * 60_000; // a ruling that was sent but not seen mined is sent again only after this

interface Entry {
  claimId: number;
  state: "sending" | "mined" | "waiting" | "failed";
  record?: RulingRecord;
  tx?: Hex;
  sentAt?: string;
  note?: string;
  triedAt: string;
}

const store = new JsonStore<{ list: Entry[] }>("arbiter-rulings.json", { list: [] });
const fetchAllow = () => (envOpt("ARBITER_FETCH_ALLOW_HOSTS") ?? "").split(",").map((h) => h.trim()).filter(Boolean);
const codeRef = () => envOpt("ARBITER_CODE_REF") ?? "unknown";
const account = (): PrivateKeyAccount => accountFromEnv("ARBITER_KEY");

/** The refutation reason of a claim, from its ClaimRefuted event (where the payer names its batches). */
async function refutationReason(claimId: number): Promise<string> {
  const pc = publicClient();
  const latest = await pc.getBlockNumber({ cacheTime: 0 });
  const from = BigInt(envOpt("LEDGER_DEPLOY_BLOCK") ?? "0");
  const q = (fromBlock: bigint, toBlock: bigint) => pc.getContractEvents({ address: settings.ledger(), abi: FootnoteLedgerAbi, eventName: "ClaimRefuted", args: { claimId: BigInt(claimId) }, fromBlock, toBlock } as never) as Promise<{ args: { reason?: string } }[]>;
  let logs: { args: { reason?: string } }[];
  try {
    logs = await q(from, latest);
  } catch {
    logs = [];
    for (let b = from; b <= latest; b += 50_000n) logs.push(...(await q(b, b + 49_999n > latest ? latest : b + 49_999n)));
  }
  return String(logs[logs.length - 1]?.args.reason ?? "");
}

export function deps(): Deps {
  return {
    chainId: settings.chainId(),
    ledger: settings.ledger(),
    arbiter: account().address,
    codeRef: codeRef(),
    blockNumber: () => publicClient().getBlockNumber({ cacheTime: 0 }),
    fetchText: (uri) => fetchExactText(uri, { maxBytes: 1_000_000, allowHosts: fetchAllow() }),
    refutationReason,
    now: () => Math.floor(Date.now() / 1000),
  };
}

/** Escalated claims among the most recent 500. */
async function escalated(): Promise<ClaimOnChain[]> {
  const n = await claimCount();
  const out: ClaimOnChain[] = [];
  for (let id = n - 1; id >= 0 && id >= n - 500; id--) {
    const c = await getClaim(id);
    if (c.status === ESCALATED) out.push(c);
  }
  return out;
}

let running: Promise<unknown> | undefined;
/** Rules every escalated claim whose delay has passed. One run at a time. */
export function runOnce(d: Deps = deps()): Promise<{ claimId: number; state: string; note?: string; tx?: Hex }[]> {
  const go = async () => {
    const out: { claimId: number; state: string; note?: string; tx?: Hex }[] = [];
    const delay = Number(await rulingDelay());
    // the ledger's clock decides when a ruling may be made, not this machine's
    const now = Math.max(Number((await publicClient().getBlock({ blockTag: "latest" })).timestamp), 0);
    for (const c of await escalated()) {
      const prev = store.get().list.find((e) => e.claimId === c.id);
      if (prev?.state === "sending" && Date.now() - Date.parse(prev.sentAt ?? prev.triedAt) < RESEND_AFTER_MS) {
        out.push({ claimId: c.id, state: "sending", note: "a ruling was sent and is not mined yet" });
        continue;
      }
      if (now < Number(c.escalatedAt) + delay) {
        out.push({ claimId: c.id, state: "waiting", note: `ruling possible from ${new Date((Number(c.escalatedAt) + delay) * 1000).toISOString()}` });
        continue;
      }
      if (now >= Number(c.escalatedAt) + ESCALATION_WINDOW_S) {
        out.push({ claimId: c.id, state: "expired", note: "past the ruling window; anyone can expire it" });
        continue;
      }
      let record: RulingRecord;
      try {
        // a ruling that was sent before (and may have been mined) is sent again with the same record, so the hash on the
        // ledger always points at the record that was published (code review M5)
        const published = prev?.record && (prev.state === "sending" || prev.state === "failed") ? prev.record : undefined;
        record = published ?? sealed(await rule(c, d));
      } catch (e) {
        const note = e instanceof RetryLater ? e.message : `could not rule: ${(e as Error).message.split("\n")[0]!.slice(0, 160)}`;
        save({ claimId: c.id, state: "waiting", note, triedAt: new Date().toISOString() });
        out.push({ claimId: c.id, state: "waiting", note });
        continue;
      }
      // published before it is sent: the hash on the ledger must point at a record anyone can read
      save({ claimId: c.id, state: "sending", record, sentAt: new Date().toISOString(), triedAt: new Date().toISOString() });
      try {
        const tx = await ruleClaim(account(), { claimId: c.id, indexes: record.upheld, price: BigInt(record.price), rulingHash: record.rulingHash!, reason: record.reason });
        save({ claimId: c.id, state: "mined", record: { ...record, tx }, tx, sentAt: new Date().toISOString(), triedAt: new Date().toISOString() });
        out.push({ claimId: c.id, state: record.outcome, tx });
      } catch (e) {
        const note = `the ruling was not accepted: ${(e as Error).message.split("\n")[0]!.slice(0, 160)}`;
        save({ claimId: c.id, state: "failed", record, note, triedAt: new Date().toISOString() });
        out.push({ claimId: c.id, state: "failed", note });
      }
    }
    return out;
  };
  const run = (running ?? Promise.resolve()).then(go, go);
  running = run.catch(() => undefined);
  return run;
}

function save(e: Entry): void {
  store.update((s) => {
    const prev = s.list.find((x) => x.claimId === e.claimId);
    // a mined ruling is final: nothing replaces its record
    if (prev?.state === "mined") return;
    s.list = [{ ...prev, ...e }, ...s.list.filter((x) => x.claimId !== e.claimId)].slice(0, 2000);
  });
}

export const rulingOf = (claimId: number) => store.get().list.find((e) => e.claimId === claimId);

function operatorOk(header: string | undefined): boolean {
  const token = envOpt("ARBITER_OPERATOR_TOKEN") ?? envOpt("OPERATOR_TOKEN");
  if (!token || !header) return false;
  const a = Buffer.from(header);
  const b = Buffer.from(token);
  return a.length === b.length && timingSafeEqual(a, b);
}

export function buildArbiterApp(): Hono {
  const app = new Hono();
  const json = (c: any, body: unknown, status = 200) => c.body(toJson(body), status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
  app.onError((e, c) => (e instanceof HttpError ? json(c, { error: e.message }, e.status) : (console.error(`[arbiter] ${c.req.path}: ${e.message.split("\n")[0]!.slice(0, 200)}`), json(c, { error: "internal error" }, 500))));
  app.get("/arbiter", async (c) => {
    const onLedger = await arbiterAddress().catch(() => undefined);
    return json(c, {
      label: "operated by the Footnote team; deterministic, re-runnable",
      arbiter: account().address,
      isLedgerArbiter: onLedger ? getAddress(onLedger) === account().address : null,
      chainId: settings.chainId(),
      ledger: settings.ledger(),
      codeRef: codeRef(),
      auto: envOpt("ARBITER_AUTO") === "1",
      rule: "upheld only for a passage that a read receipt signed by the payer names, for the content version it proves against, issued at most 60 s after the answer; that the answer uses; that the payer did not record (per answer or in a batch named in its refutation and verified on-chain); and whose carrying sentences do not all carry a recorded citation. Price: at most the claim's, and at most the price when the receipt was issued.",
      rulings: store.get().list.length,
    });
  });
  app.get("/arbiter/rulings", (c) => json(c, store.get().list.slice(0, 100).map((e) => ({ claimId: e.claimId, state: e.state, outcome: e.record?.outcome, upheld: e.record?.upheld, rulingHash: e.record?.rulingHash, tx: e.tx, note: e.note }))));
  app.get("/arbiter/rulings/:claimId", (c) => {
    const e = rulingOf(Number(c.req.param("claimId")));
    if (!e?.record) return json(c, { error: "no ruling record for that claim", ...(e ? { state: e.state, note: e.note } : {}) }, 404);
    return json(c, { state: e.state, note: e.note, record: e.record });
  });
  app.post("/arbiter/run", async (c) => {
    if (!operatorOk(c.req.header("x-operator-token"))) throw new HttpError(401, "running the arbiter needs its operator token");
    return json(c, { results: await runOnce() });
  });
  return app;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  (await import("../shared/production.ts")).assertProductionProfile("arbiter");
  if (isProduction() && envOpt("ARBITER_AUTO") === "1") throw new Error("arbiter: ARBITER_AUTO=1 is refused with HSP_ENV=production; rule by hand with POST /arbiter/run");
  const port = Number(envOpt("ARBITER_PORT") ?? "47103");
  serve({ fetch: buildArbiterApp().fetch, port, hostname: envOpt("BIND_HOST") ?? "127.0.0.1" });
  console.log(`arbiter ${account().address} on http://127.0.0.1:${port}/arbiter  ledger ${settings.ledger()}  auto ${envOpt("ARBITER_AUTO") === "1"}`);
  if (envOpt("ARBITER_AUTO") === "1") setInterval(() => void runOnce().catch((e) => console.error(`[arbiter] run: ${(e as Error).message.slice(0, 200)}`)), 60_000);
}
