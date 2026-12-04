# 004 code review (2026-12-04)

Zero-context reviewer ("Goldfish"). Read: `004-beyond-the-demo.md` with "Changes after review round 1",
`reviews/004-round1.md`, and the implementation. The tree was uncommitted when the review started and was
committed during it as `18c6276`; line numbers are that commit, the diff base is `a186990`.

Checks run: `npx tsc --noEmit` clean. `forge test` 36/36. `npm test`: first run 99/129, all 30 failures in
`e2e-local` from `EADDRINUSE 127.0.0.1:47991/47992` (another run held the ports); `e2e-local` alone 34/34;
second full run 129/129. I also ran two small checks against the code (M1 and M10 below).

Severity: high = money or records can be wrong, or a stranger can cheaply break a service; medium = a stated
property does not hold, or harm needs an unlucky moment or an operator mistake; low = cleanup.

## High

**H1. The publisher fetches URLs anyone picks, with no size cap: SSRF and a cheap crash.**
`src/publisher/server.ts:492-497` (checkBatch), `:552-557` (checkReads). `recordCitationBatch` and `recordReads`
accept any `uri` from any address (`FootnoteLedger.sol:349,382`; a record only adds to the caller's own tab, so a
throwaway key works). The fetch is then triggered by public routes: `GET /pub/:slug/batches/:id?fresh=1`,
`GET /pub/:slug/batches`, `GET /pub/:slug/reads`, or `POST /pub/:slug/audit` with `batches`.
- `res.text()` reads the whole body before the 1 MB check. The v2 publishers run with `--max-old-space-size=160`
  (`ops/v2/footnote-v2-publishers.service`), so one large or slow-streamed response (5 s at EC2 bandwidth) kills
  the process that serves all six publishers, and it can be repeated after every restart.
- No private-address filter: `http://169.254.169.254/...` (the host is on EC2), `127.0.0.1:47200`, etc. Node's
  `JSON.parse` error text includes a piece of the body, and it is returned in `problems` (sliced to 80 chars).
- Amplifiers: one `isCited` RPC call per file entry (`:516`); `batches()` walks every batch of every source until
  it finds 50 of its own (`:529-536`); `readsRecords` scans logs from block 0 in 50k-block steps when the deploy
  block is unknown (`src/chain/ledger.ts:276-303`); up to 50 sequential 5 s fetches per `/reads` call.
Fix: fetch only from payer hosts the publisher knows (an allowlist, or payers with a tab), https or a configured
host, resolve and refuse loopback/private/link-local addresses, stream with a 256 KB cap and abort, never echo
parser errors, require `entries.length == b.count <= 1000`, look batches up by `CitationBatchRecorded` events
filtered on the indexed `sourceId`, and require `LEDGER_DEPLOY_BLOCK`.

**H2. Batch and reads records can be written twice after a timeout or a crash.**
`src/payer/batch.ts:152-158, 172-175`; `src/chain/ledger.ts:139` (90 s receipt timeout). `rootRecorded`
(`ledger.ts:238`) is never called. If the receipt wait times out on a slow RPC, or the process stops after the tx
is mined but before `queue.update`, the entries stay queued. The next flush adds newer entries, so the root
differs, `batchRootUsed` does not match, and the same (answer, passage) is charged again. Neither side sees it:
the payer keeps no record of what was batched beyond the answer store, and the publisher counts duplicates only
inside one file and against `isCited` (`server.ts:516`). The same applies to reads (`checkReads` does not notice
a digest covered by two records, `:566-571`). Per-answer mode is safe only because `_cited` dedups on-chain.
Fix: before sending, persist `{root, entries, txHash}` as pending; on the next flush resolve it first (receipt
or `rootRecorded`), and treat `AlreadyRecorded` as success; keep a persistent set of recorded
(answer, source, index) and read digests and filter the queue against it; the publisher flags any
(payer, answer, index) or digest that appears in two verified records.

**H3. Read fees are recorded at the publisher's price on the day of the flush, up to the citation ceiling.**
`src/payer/batch.ts:166-173`. The check uses `settings.maxPricePerCitation()` (default 50,000) instead of
`PAYER_MAX_READ_PRICE` (10,000), and every queued read is recorded at the current `src.pricePerRead`, not at the
`readPrice` the payer signed into each receipt (the signed price is only used to notice a rise). `euclid-steps`
can serve at 10,000, raise to 50,000 before the hourly flush, and collect five times the signed price for every
read already served. This undoes change 5 ("the read price is part of the signed access receipt").
Fix: group queued reads by signed price; record only the group whose signed price equals the current price;
if the current price is higher, hold those reads and show them to the operator, never record above the signed
price. Apply the same rule to batched citations (`batch.ts:129, 147`): an hour-long queue makes the "retry at the
new price within the ceiling" rule much weaker than it is for per-answer records (round-1 A3-6 is still open).

**H4. Anyone can make a publisher file claims, including on passages the payer recorded in a batch.**
`src/publisher/server.ts:641-658, 418-422, 444-457`. `POST /pub/:slug/audit` is public and honours
`claim: true` for any caller (5 per hour per IP per slug). Answers and their signatures are public
(`GET /api/answers/:id`). The audit looks only at the batch ids the caller sends, so a stranger who sends none
gets every batched or still-queued passage reported as unrecorded and claimed. That contradicts change 3 ("the
publisher never files on a passage that is in a verified batch"). Each filing spends the publisher's gas, puts a
public accusation next to the payer's tab, and costs the payer gas to refute. The payer app requires the operator
token for `claim` (`src/payer/server.ts:121`); the publisher does not.
Fix: filing needs the publisher operator's token (or the CLI), never a public request. The publisher finds the
batches for (payer, answerId) itself, from its stored checks or from events filtered by payer, and does not file
on an answer younger than the payer's announced batch age.

**H5. Unpaid read receipts are never evicted, so strangers can shut a paid-read source for 30 days.**
`src/publisher/server.ts:222, 231-236`. Receipts with a read price and no `billed` mark are kept for 30 days
and are not subject to eviction, including strangers' receipts (throwaway keys never record reads). At 10,000
stored receipts every `/passages` request answers 429, for the real payer too. A new key per request avoids the
per-payer cap; at 120 requests per 10 minutes per IP one address fills the store in about 14 hours, a handful of
addresses in about an hour.
Fix: keep unpaid receipts only for known payers (tab > 0), cap them per payer, evict strangers' unpaid receipts
first, and keep the 429 threshold separate from the unpaid set.

## Medium

**M1. The off-chain signature check accepts signatures the ledger refuses.** `src/shared/answer-id.ts:24-32` vs
`FootnoteLedger.sol:594-601`. Checked: `answerSignedBy` returns true for the high-s twin and for v = 0/1;
`answerSigner` returns `address(0)` for both. A payer that publishes either form passes every audit ("signed"),
but `fileClaim` reverts `BadSignature`, so no claim can ever be filed against it. Fix: reject `s > n/2` and
`v ∉ {27, 28}` in `answerSignedBy` (the contract's rule), or normalise before filing.

**M2. The answer signature replays across chains and ledgers.** `src/shared/answer-id.ts:13-21`. The id has no
chain id or ledger, and the signature is a plain personal_sign over 32 bytes. An answer signed for v2 testnet is a
valid `payerSig` on v2 mainnet or any other deployment that reuses the payer key, and any other 32-byte
personal_sign by that key is a valid "answer". Fix: EIP-712 over `{answerId}` with domain
`{chainId, verifyingContract: ledger}` (checked the same way on-chain), or put chainId and ledger into the id.

**M3. Read fees are paid for passages that were not delivered.** `src/payer/agent.ts:153-158, 255-261`. Any 2xx
reply (202 too) counts as served and the fee is queued for every signed index, even when `keepVerified` kept none
(empty list, bad proofs). Fix: queue `fresh.length` passages, only when it is above 0; the publisher's check
accepts `passages <= indexes.length`.

**M4. Accepting a claim races a flush.** `src/payer/claims.ts:41-48`; `batch.ts:126-157`. `acceptClaimFor` treats
"queued" as safe, but a flush may have taken a snapshot of those entries and be waiting for its tx. The accept
then lands after the batch and both charge (batches do not set `_cited`). Fix: run accept under
`flushSourceLocked` for that source, re-check `recordedFor` inside the lock, and drop queued entries before
sending `acceptClaim`.

**M5. A batch is recorded against content its entries were not proven against.** `src/payer/batch.ts:126-153`.
Entries keep their own `contentRoot`, but the batch is written at the current version, so after a content update
`Batch.contentRoot` is the new root. The publisher's check fails every entry, empties `entries`
(`server.ts:520`), and the whole paid batch counts as unrecorded in audits (and is claimable under H4). Fix:
flush only entries whose root is the current root; hold or drop the rest with a note on the answer.

**M6. Claims from any registered source reach the operator unlabelled; accepting has no price check.**
`src/payer/claims.ts:21-32, 41-51`; `src/web/public/app.js:402-406`; `src/payer/server.ts:154`. Registration is
open and answer signatures are public, so any bonded stranger can file claims on any answer for its own source,
at any price it set before filing. `listClaims` looks only at the newest 500 claims (spam hides real ones) with
up to 500 sequential RPC reads per public `GET /api/claims`, which has no rate limit. The table shows no
publisher and no trust status. `acceptClaimFor` checks neither the trust list (owner pin) nor
`c.price <= maxPricePerCitation` nor the price on the answer record. Fix: list only trusted sources, show the
publisher and price per citation, refuse untrusted sources and prices above the ceiling, read claims from
`ClaimFiled` events filtered by the indexed payer, and rate-limit the route.

**M7. Claim and pay-all routes are open without `OPERATOR_TOKEN` in simulator mode.**
`src/payer/server.ts:41-50, 160-168, 253-263`. Change 4 says accept and refute need the operator token;
`requireOperator` lets every call through in sim mode when no token is set. On `/v2/` a visitor could accept
claims (permanent debt on the testnet ledger) or refute real ones. Fix: always require a token for claim and
settle routes, and refuse to start the v2 payer without one.

**M8. The operator code covers a different payee list than the one the agent pays.** `src/chain/ledger.ts:378-385`
(`trustedPayees` uses `settings.trustedSources()`: it ignores `TRUSTED_SOURCES` owner pins and
`deployments/sources-<id>.json`) vs `src/shared/trust.ts:25-46`; `/api/operator` (`payer/server.ts:89-100`) shows
payees from `discoverPublishers` but a code from `trustedPayees`. In real mode a pinned source outside
`PUBLISHERS` is paid without being in the confirmed list, and a squatter's payTo is in it. Fix: build
`trustedPayees` from `trustList()` with `ownerMatches`, and show exactly that list.

**M9. One MCP request can exhaust the publishers' shared search allowance.** `src/mcp/tools.ts:254-277, 366-372`;
`src/payer/server.ts:131-134`. `footnote_search` has no MCP limit, and one `POST /mcp` (64 KB) can carry a
JSON-RPC batch of hundreds of calls. Each call searches six publishers from loopback without
`X-Forwarded-For`, so every MCP caller shares `search:127.0.0.1` (240 per 10 minutes, all slugs). If the agent
also reaches publishers over loopback (`PUBLISHER_URL_OVERRIDE`, as in the tests), its own asks then get 429 and
find nothing for 10 minutes. Also, `/mcp` and `/api/ask` use separate per-IP buckets (8 + 8), not the shared
limit of change 12. Fix: cap batch size (say 5), limit `footnote_search`, use the `ask:<ip>` key for MCP asks,
and send the caller's address on the `/pub` calls.

**M10. The data-row rule counts numbers that come from the question.** `src/shared/content.ts:422-429`; used at
`src/payer/verify.ts:159` and `src/publisher/server.ts:411`. Checked: "89과 55의 최대공약수는 1입니다." counts as
using the row `n: 10; a: 89; b: 55; euclid_steps: 9; …`. The payer then drops honest sentences that restate the
question (whenever that row was served), and the publisher's audit reports the row as used and unrecorded
(claimable under H4). Fix: on both sides, leave out numbers that appear in the question (it is part of the signed
answer), or require a value from a column other than the ones the question named.

**M11. The publisher does not keep its own copy of a batch when it is recorded.** `src/publisher/server.ts:483-526`.
Change 2 says the publisher fetches each batch of its source, checks it and keeps it. Here it fetches only when
someone asks (a GET or an audit), keeps at most 500 checks across all payers (`:523`, so junk batches push real
ones out), and caches a failed fetch until `?fresh=1`. If the payer's file is gone by then, the batch cannot be
checked. Fix: a background watcher over `CitationBatchRecorded(sourceId)` that fetches and stores the files of
known payers, a store per payer, and retries.

## Low

**L1.** Citations queued for a source that is then paused or retired can never be recorded
(`batch.ts:122-163`; `recordCitationBatch` needs `active`), and the publisher cannot file a claim either
(`FootnoteLedger.sol:497`). Show "queued, source inactive" on the answer and in prepare.
**L2.** Change 8 says passage text in prompts is capped; it is not (`generate.ts:27`, `verify.ts:73`). Judging by
source can be bypassed through the sentence: one publisher's passage can steer the answer model to write text
into a sentence that cites another. Cap passages (e.g. 2,000 characters) and strip `[Pn]` and fence-like lines.
**L3.** Publisher-supplied `url` goes into `href` with no scheme check (`app.js:93` existed at `a186990`, `:686` is
new; `receipt.ts:96`), on a page that keeps the operator token in `sessionStorage`. Allow only http(s).
**L4.** A number after the final punctuation is read as a footnote marker, so "반복 횟수는 9입니다. 999" passes
`numbersBacked` (`content.ts:356`). Strip only the marker forms (`[n]`, `^n`, superscripts).
**L5.** The audit looks up at most 64 passages (`server.ts:416`); the rest count as unrecorded and go into the
claim, which then reverts `AlreadyCited` as a whole. Claim only passages that were looked up.
**L6.** `serve` stores `readPrice` from `this.registeredRoot` after awaits (`server.ts:211-214`); a concurrent
refresh can store a digest that differs from the one signed. Use the price that verified.
**L7.** An answer's reads stay "queued for the reads record" forever (`app.js` reads row); the record is not
updated after the flush. **L8.** `evidenceUri` and refute `reason` are unbounded on-chain strings and flow into
`/api/claims`; cap them.

## Where the code differs from the design

Change 2 (lazy fetch, no kept copy: M11), change 3 (H2, H4, M4), change 4 (M7), change 5 (H3, M3, H5's
receipt store), change 6 (M8), change 8 (L2), change 12 (M9). Not found: the "hostile-passage test" covers fencing
only, not a passage that tries to flip a verdict.

## What holds up

Citations keyed by payer: a stranger can neither block a payer nor add to another payer's tab, by any path
(per answer, batch, reads, claims). Kind in the hash: a text canonical never contains a newline, so
`keccak(canonical)` cannot equal `keccak(kind + "\n" + canonical)`; `keepVerified` and `checkCitations` take the kind
from the proven hash. Claims store price and version, accept works after retirement, low-s and v are enforced
on-chain, and the bond is zeroed before the transfer. Approve-all re-checks each intent and approves when
owed ≥ quote. Leaf helpers are pinned against TypeScript in the forge tests.

## Verdict

**Ship after fixing the highs.** H1 matters most: the v2 publisher would share the EC2 host with the live v1 demo.
H1-H5 are local fixes of a few hours. Before `/v2/` is public, also set `OPERATOR_TOKEN` and make it mandatory
(M7), and fix M1 so claims can be filed.

## What was changed because of this review (2026-12-05 00:00)

| Finding | Change |
|---|---|
| H1 | `src/shared/safefetch.ts`: http(s) only, no credentials, no redirects, the host must resolve to public addresses only (loopback, private, link-local incl. the metadata service, CGNAT, multicast and reserved refused) unless listed in `PUBLISHER_FETCH_ALLOW_HOSTS`, the body is streamed and abandoned past the cap, errors never quote the body. Batch checks require `count <= 1000`, look up duplicates for at most 200 entries, scan only the 200 most recent batches (cached 30 s); reads checks look at the last 20 records. |
| H2 | A batch or reads record that was sent is marked pending with its root; until it is seen on the ledger the next flush sends exactly the same entries again, and the ledger's `AlreadyRecorded` counts as success. The queue keeps the keys it has written and refuses to queue them again. The publisher flags an entry or a receipt that appears in two verified records. |
| H3 | Reads are recorded only at a price at or below the one signed into each receipt, and only below `PAYER_MAX_READ_PRICE`; batched citations only at or below the price the agent saw. Anything else is held and reported. |
| H4 | Filing a claim needs the publisher operator's token. The publisher finds the payer's batches itself (most recent 200 batches of its source) and does not file on an answer younger than `PUBLISHER_CLAIM_MIN_AGE_S` (default 4200 s, longer than the payer's batch age). |
| H5 | Unpaid read receipts are kept only for payers that owe the source something, at most 2000 per payer; strangers' receipts are evicted as before. |
| M1 | `answerSignedBy` refuses high-s and v other than 27/28, like `fileClaim`. |
| M2 | The answer id includes the chain id and the ledger address. |
| M3 | Read fees are queued only for passages that arrived and proved; the publisher's check reports a receipt paid for fewer passages than it served. |
| M4 | Accepting a claim flushes the source's queue first; a passage that lands in a batch is then refused. |
| M5 | Queued citations of content that was replaced are dropped from the batch and marked on the answer as not recorded. |
| M6 | Claims list: sources on the trust list first, labelled; 200 most recent claims, cached 30 s, rate limited. Accept refuses untrusted sources and prices above the ceiling. |
| M7 | Deciding a claim needs a configured `OPERATOR_TOKEN`, also against the simulator. |
| M8 | `trustedPayees` uses the owner-pinned trust list, so the operator confirms the recipients the agent would pay. |
| M9 | `footnote_search` has its own limit (30 per 10 minutes per address); a JSON-RPC batch holds at most 10 messages. |
| M10 | `usesRow` ignores numbers the question gave; the payer and the publisher pass the question. |
| M11 | Each publisher checks the batches recorded against it every five minutes and keeps the results; a failed check is retried after five minutes instead of being kept. |

Tests: `test/review-004.test.ts` (address filter, size cap and redirects, malleable signatures, chain-bound ids, question numbers) and the claim test in `test/e2e-004.test.ts` (claim needs the operator token; accept after flushing). Totals after the fixes: 134 TypeScript tests, 36 Foundry tests. Low findings are left as they are.
