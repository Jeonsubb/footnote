// The safe fetcher used for open sources and for files named on the ledger (design 005, decision 7).
import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer, type IncomingMessage } from "node:http";

async function withServer(handler: (req: IncomingMessage, body: string) => { status?: number; headers?: Record<string, string>; body?: string }, fn: (base: string) => Promise<void>) {
  const srv = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      const r = handler(req, body);
      res.writeHead(r.status ?? 200, { "content-type": "application/json", ...(r.headers ?? {}) });
      res.end(r.body ?? "{}");
    });
  });
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
  try {
    await fn(`http://127.0.0.1:${(srv.address() as { port: number }).port}`);
  } finally {
    srv.close();
  }
}

test("GET and POST JSON, through the checked address only, with caps", async () => {
  const { safeFetchJson, SafeFetchError } = await import("../src/shared/safefetch.ts");
  await withServer(
    (req, body) => (req.url === "/echo" ? { body: JSON.stringify({ method: req.method, got: body ? JSON.parse(body) : null, host: req.headers.host }) } : req.url === "/big" ? { body: `{"x":"${"a".repeat(80_000)}"}` } : req.url === "/moved" ? { status: 301, headers: { location: "http://169.254.169.254/" } } : req.url === "/err" ? { status: 409, body: '{"error":"no"}' } : { body: "not json" }),
    async (base) => {
      const allow = { allowHosts: ["127.0.0.1"] };
      await assert.rejects(() => safeFetchJson(`${base}/echo`), /private/, "loopback is refused unless allowed");
      const got = (await safeFetchJson(`${base}/echo`, { ...allow, method: "POST", body: { a: 1 } })) as { method: string; got: unknown; host: string };
      assert.equal(got.method, "POST");
      assert.deepEqual(got.got, { a: 1 });
      assert.match(got.host, /^127\.0\.0\.1:\d+$/, "the Host header names the host asked for");
      await assert.rejects(() => safeFetchJson(`${base}/echo`, { ...allow, method: "POST", body: { x: "a".repeat(70_000) } }), /request body larger/);
      await assert.rejects(() => safeFetchJson(`${base}/big`, { ...allow, maxBytes: 10_000 }), /larger than 10000/);
      await assert.rejects(() => safeFetchJson(`${base}/moved`, allow), /redirects are not followed/);
      await assert.rejects(() => safeFetchJson(`${base}/text`, allow), /not JSON/);
      const err = await safeFetchJson(`${base}/err`, allow).catch((e) => e);
      assert.ok(err instanceof SafeFetchError);
      assert.equal(err.status, 409);
      assert.deepEqual(err.body, { error: "no" });
      // https only: plain http is refused unless the host is listed
      await assert.rejects(() => safeFetchJson(`${base}/echo`, { ...allow, httpsOnly: true }), /only https/);
      assert.equal(((await safeFetchJson(`${base}/echo`, { ...allow, httpsOnly: true, allowHttpHosts: ["127.0.0.1"] })) as { method: string }).method, "GET");
    },
  );
});

test("a name that resolves to a private address is refused before any connection", async () => {
  const { safeFetchJson, checkedAddress } = await import("../src/shared/safefetch.ts");
  await assert.rejects(() => safeFetchJson("http://localhost:1/"), /private/);
  await assert.rejects(() => checkedAddress(new URL("http://[::1]:80/")), /private/);
  await assert.rejects(() => checkedAddress(new URL("http://[::ffff:169.254.169.254]/")), /private/);
  await assert.rejects(() => checkedAddress(new URL("ftp://example.org/")), /http/);
  const ok = await checkedAddress(new URL("http://8.8.8.8/"));
  assert.equal(ok.address, "8.8.8.8");
});

test("only http(s) links and bare https origins are kept from a publisher", async () => {
  const { httpUrlOrUndefined, bareOrigin } = await import("../src/shared/safefetch.ts");
  assert.equal(httpUrlOrUndefined("javascript:alert(1)"), undefined);
  assert.equal(httpUrlOrUndefined("data:text/html,x"), undefined);
  assert.equal(httpUrlOrUndefined(" JavaScript:alert(1)"), undefined);
  assert.equal(httpUrlOrUndefined("https://example.org/a?b=1"), "https://example.org/a?b=1");
  assert.equal(httpUrlOrUndefined(42), undefined);
  assert.equal(bareOrigin("https://example.org"), "https://example.org");
  assert.equal(bareOrigin("https://example.org/"), "https://example.org");
  assert.equal(bareOrigin("https://velog.io/@writer"), undefined, "path-scoped sites cannot prove an origin");
  assert.equal(bareOrigin("https://example.org/?x=1"), undefined);
  assert.equal(bareOrigin("https://u:p@example.org"), undefined);
  assert.equal(bareOrigin("http://example.org"), undefined);
  assert.equal(bareOrigin("http://127.0.0.1:8080", ["127.0.0.1:8080"]), "http://127.0.0.1:8080");
  assert.equal(bareOrigin("https://xn--bcher-kva.example"), "https://xn--bcher-kva.example");
});
