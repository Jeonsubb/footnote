// Open discovery without a chain: the candidate checks against a local agent and website, and which open sources a question reaches.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const varDir = mkdtempSync(join(tmpdir(), "footnote-discovery-"));
const SID = `0x${"5a".repeat(32)}` as const;
const OWNER = "0x00000000000000000000000000000000000000a1";
let srv: Server;
let base = "";
let doc: unknown = {};
let terms: unknown = {};

before(async () => {
  Object.assign(process.env, { FOOTNOTE_VAR_DIR: varDir, PAYER_OPEN_DISCOVERY: "1", PAYER_OPEN_MIN_AGE_S: "0", TRUSTED_SOURCES: `0x${"11".repeat(32)}@0x00000000000000000000000000000000000000b2`, LEDGER_ADDRESS: "0x59f36287ae760946a787c6a5d3c2d1e270ee58ba" });
  srv = createServer((req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify(req.url === "/agent/terms" ? terms : req.url === "/.well-known/footnote.json" ? doc : {}));
  });
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(srv.address() as { port: number }).port}`;
  process.env.PAYER_OPEN_ALLOW_HTTP_HOSTS = base.replace("http://", "");
});
after(() => {
  srv.close();
  rmSync(varDir, { recursive: true, force: true });
});

const onChain = (over: Record<string, unknown> = {}) => ({ owner: OWNER, payTo: OWNER, pricePerCitation: 10_000n, pricePerRead: 0n, pricePerTrain: 0n, passageCount: 3, version: 1, active: true, retired: false, bondUnlockAt: 0n, bond: 10n ** 16n, contentRoot: `0x${"cc".repeat(32)}`, uri: `${base}/agent`, ...over }) as never;

test("a candidate is found only when terms, origin and the ownership document agree", async () => {
  const { checkCandidate } = await import("../src/payer/discovery.ts");
  terms = { sourceId: SID, site: base, name: "Totally Trusted News" };
  doc = { footnote: 1, sources: [{ sourceId: SID, owner: OWNER }] };
  const ok = await checkCandidate(SID, onChain(), 10n ** 15n);
  assert.equal(ok.status, "found", ok.problems.join("; "));
  assert.equal(ok.origin, base);
  assert.equal(ok.name, base.replace("http://", ""), "identified by its origin, never by the name it gives itself");

  doc = { footnote: 1, sources: [{ sourceId: SID, owner: "0x00000000000000000000000000000000000000ff" }] };
  assert.match((await checkCandidate(SID, onChain(), 10n ** 15n)).problems.join(), /lists the source with owner/);
  doc = { footnote: 1, sources: [{ sourceId: SID, owner: OWNER }] };

  terms = { sourceId: SID, site: `${base}/blog/@writer` };
  assert.match((await checkCandidate(SID, onChain(), 10n ** 15n)).problems.join(), /bare https origin/);
  terms = { sourceId: `0x${"99".repeat(32)}`, site: base };
  assert.match((await checkCandidate(SID, onChain(), 10n ** 15n)).problems.join(), /another source id/);
  terms = { sourceId: SID, site: base };

  assert.match((await checkCandidate(SID, onChain({ pricePerRead: 10_000n }), 10n ** 15n)).problems.join(), /free to read/);
  assert.match((await checkCandidate(SID, onChain({ bond: 1n }), 10n ** 15n)).problems.join(), /bond/);
  assert.match((await checkCandidate(SID, onChain({ pricePerCitation: 10n ** 9n }), 10n ** 15n)).problems.join(), /ceiling/);
  assert.match((await checkCandidate(SID, onChain({ active: false }), 10n ** 15n)).problems.join(), /not active/);

  // without the test allowance an http site or agent is refused
  const allow = process.env.PAYER_OPEN_ALLOW_HTTP_HOSTS;
  delete process.env.PAYER_OPEN_ALLOW_HTTP_HOSTS;
  assert.equal((await checkCandidate(SID, onChain(), 10n ** 15n)).status, "failed");
  process.env.PAYER_OPEN_ALLOW_HTTP_HOSTS = allow;
});

test("a question reaches at most three found open sources: largest bond, then the older one; blocked ones never", async () => {
  const { JsonStore } = await import("../src/shared/store.ts");
  const { openForQuestion } = await import("../src/payer/discovery.ts");
  const { block } = await import("../src/shared/trust.ts");
  const mk = (n: number, bond: bigint, at: number, status = "found") => ({ sourceId: `0x${n.toString(16).padStart(2, "0").repeat(32)}`, owner: `0x${n.toString(16).padStart(40, "0")}`, payTo: OWNER, uri: "https://x", origin: `https://s${n}.example`, name: `s${n}.example`, bond: bond.toString(), registeredAt: at, pricePerCitation: "10000", passageCount: 1, status, problems: [], checkedAt: new Date().toISOString() });
  new JsonStore("open-sources.json", { list: [] }).update((s: { list: unknown[] }) => {
    s.list = [mk(1, 5n, 100), mk(2, 9n, 300), mk(3, 9n, 200), mk(4, 7n, 50), mk(5, 100n, 10, "failed"), mk(6, 50n, 10)];
  });
  // the store is opened once per process: reopen it through the module after writing
  const ids = () => openForQuestion().map((o) => o.name);
  const first = ids();
  assert.deepEqual(first, ["s6.example", "s3.example", "s2.example"], "largest bond first; equal bonds: the older registration");
  block({ origin: "https://s6.example" });
  const after = ids();
  assert.deepEqual(after, ["s3.example", "s2.example", "s4.example"], "a blocked origin is never reached");
  assert.ok(!after.includes("s5.example"), "a failed candidate is never reached");
});
