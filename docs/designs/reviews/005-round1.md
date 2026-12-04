# 005 review, round 1 (2026-12-05)

Zero-context reviewer ("Goldfish"). Read: design 005, design 004 with its round-1 changes, `reviews/004-round1.md`,
`reviews/004-code-review.md`, the contract, the payer, the publisher server, `shared/*`, `chain/lock.ts`, `app.js`,
`ops/nginx.conf`, `deployments/`. Line numbers are HEAD `7e1eb2f`; the working tree already has part of B (`receipt.ts`)
and F (`production.ts`). Nothing was run against a network. Severity: high = money or records can be wrong or abused;
medium = a stated property does not hold, or an implementer must guess; low = cleanup.

## 1. Comprehension

Ledger v3 adds an immutable arbiter that rules, for a fee, on claims the payer refuted, a training price and training
records, and the content root of every version. Receipts carry a usage and its price. A CLI ingests passages for training
under an RSL licence. Open discovery (opt-in) reads and cites bonded, aged, ownership-proven sources; paying needs an admit.
An arbiter service rules deterministically and publishes the record. A production profile and preflight stop before money.

## 2. Findings

### Arbiter (A1, A3, E)

**AR-1 (high) A ruling charges for passages the payer never received.** Rule 4 is the publisher's audit rule
(`publisher/server.ts:428`): any passage the answer repeats (a 20-character run or 60% coverage, `text.ts:207-211`; two
numbers for a data row, `content.ts:423-434`). It never asks whether this payer was served that passage by this source. The
payer's guard before publishing covers only what it was served (`verify.ts:145-167`). So, with a final ruling: a publisher
copies an answer's sentence (answers are public, `payer/server.ts:122`) into its corpus, files at the new version (stored at
filing, `FootnoteLedger.sol:518-519`), proves it against `versionRoot(claim.version)`: upheld. A passage sharing 20 characters
with text quoted from another, paid source: upheld, one sentence paid twice. The same text at two indexes: the payer paid it
once (`verify.ts:146` keys by text), the other index is upheld. A CSV of number pairs matches any answer with two numbers.
The evidence that settles this exists: the payer-signed receipt binds source, root, indexes and time (`receipt.ts:26-37`).

**AR-2 (high) The ruling price is the claimant's own, with no ceiling.** `c.price` is `pricePerCitation` at filing
(`.sol:518`); a source can raise it to 2^64-1 just before filing. The payer's accept refuses prices above its ceiling
(`claims.ts:60`); the arbiter overrides that refusal at any price. Charge the price in effect when the payer read it.

**AR-3 (high) "Batch file unreachable" turns into "not recorded".** Rule 5 fetches the payer's batch files at ruling time.
`PAYER_PUBLIC_URL` defaults to loopback (`batch.ts:116`), which the safe fetcher refuses; the publisher's own lookup sees
only the newest 200 batches (`server.ts:560`). A payer offline for a minute pays twice, for good (no transition after a
ruling). The payer's refutation is free text (`claims.ts:78`, "already recorded: #3 (batch)"), so it gives the arbiter
nothing to verify, although the free view `verifyBatchCitation` (`.sol:690`) can check a leaf proof without any file.

**AR-4 (high) The payer can deny a ruling by silence; the publisher can harass by re-filing.** Escalation needs `Refuted`.
A payer that never answers leaves a valid claim `Open` for ever, so silence is its best move. Conversely `_closeClaim`
deletes `_openClaim` (`.sol:581-584`), so after a refutation or a ruling the same indexes can be filed again, and the payer
pays gas to refute again, indefinitely.

**AR-5 (medium) Fee mechanics.** (a) The refund goes to "the claimant", but the escalator may be the owner or payTo. (b) Push
transfers in `ruleClaim`: a recipient whose code reverts (payTo contract, 7702 account) blocks the ruling. (c) No deadline:
if the arbiter stops or loses its immutable key, the fee is locked for good. (d) A payer that batches the passage after the
claim was filed (`Batch.at > filedAt`) wins a dismissal and the fee although the claim was right. (e) The arbiter pays gas
for every ruling and gets nothing; the fee is immutable, in HSK, and its value is not given. (f) One good index refunds the
fee for fifteen padded ones.

**AR-6 (medium) "Anyone can re-run it" needs more than the claim id.** After an upheld ruling `isCited` is true, so a re-run
at the latest block says "dismissed": the record must name its block, code commit and input hashes. The evidence file is
keyed by answer id and mutable (a re-filed claim overwrites it). Step 2 does not separate "could not fetch" from "invalid".
`POST /arbiter/run` triggers fetches unauthenticated; an unmined ruling tx needs the pending handling of code review H2.

**AR-7 (medium) The payer agent does not know about rulings.** `recordedFor` (`agent.ts:311-316`) knows each, batch, queued
and claim. A citation held in the queue because the price rose (`batch.ts:175-176`), or pending, then upheld, is flushed
later and charged twice. `ruleClaim` should emit `CitationsRecorded` as `acceptClaim` does, and the agent must drop what a
ruling covers, as `dropQueued` (`batch.ts:265`) does for accepted claims.

**AR-8 (medium) Independence and ground rule 2.** The arbiter key belongs to the team that runs the payer and all six
publishers, on the same host: a ruling is a self-ruling and should be labelled as one. The service moves the fee and adds
debt every minute without a person, an exception to "nothing moves money without a person" the design does not state. An
immutable arbiter means a key compromise needs a new ledger; write that down.

**AR-9 (low) Contract details.** Claim indexes are not stored sorted (`.sol:531-541`), yet rulings need an ascending subset.
`decidedAt` would serve refutation and ruling. `reason` is unbounded. v2 is 20,025 deployed bytes, 4.5 KB under EIP-170:
the additions may not fit (`via_ir`, fewer optimizer runs, or a separate arbiter contract calling one ledger hook).

### Training (A2, B, C)

**TR-1 (high) Training receipts look like unpaid reads, and are evicted.** Any priced receipt is stored as `readPrice`
(`server.ts:240`) and counted as an unbilled read (`:619`); priced receipts are kept only for payers that already owe the
source (`:242-251`), so a new trainer's receipts go before its record can be checked. Nothing makes reads and training
records (same leaf rule) reject each other's digests or use separate root maps.

**TR-2 (high) One key from two processes.** `train:ingest` is a CLI using "the payer key in the demo". The ledger lock is per
process (`chain/lock.ts:1-8`) and `JsonStore` is single-process, last writer wins (`store.ts:5,26-31`): nonce collisions
with the running payer and lost queue updates. The publisher's 400 passages per payer per day (`server.ts:83,235`) is shared
by both usages: ingesting one corpus stops answering for a day. `--source <slug>` trusts a publisher-chosen slug (`agent.ts:86`).

**TR-3 (medium) What is proven is not written down.** A training record proves that a trainer who chose to pay signed for N
passages under training terms and was served them. It does not prove training happened, nor that usage-0 text was not
trained on; reads are free at five of six publishers (`config.ts:70-76`), so the free path stays open. Undecided: whether a
usage-1 receipt is evidence for an answer claim (AR-1), and whether the licence covers verbatim output. "RSL vocabulary,
paid per passage" leaves the XML to the implementer (RSL also has a usage for AI input, i.e. usage 0, if I recall it
right; I could not check the spec here), and a file on the agent's origin is not found by crawlers of the writer's site.
`jeonsubb-blog` is a real person's blog (`config.ts:70`): a training licence speaks for them. Labels (`server.ts:146,300`).

### Open discovery (D)

**OD-1 (high) DNS rebinding beats the safe fetcher.** It resolves the name (`safefetch.ts:26`), then `fetch` resolves again
(`:30`): an open source's DNS answers public at the check, `127.0.0.1` or `169.254.169.254` at connect. It allows http (004
change 7 said https). Publishers are read today with `fetchJson` (`agent.ts:44-49`: 120 s, any size).

**OD-2 (high) Publisher-supplied links become script.** Code review L3 was left open: `url` and `uri` go into `href` with
only HTML escaping (`app.js:6,93,660,686,688`) on a page that keeps the operator token in `sessionStorage` (`app.js:20`).
With open discovery a stranger sets them (`javascript:`), on the very page where the operator clicks Admit.

**OD-3 (high) The ownership proof is underspecified where it matters.**
- `<site>/.well-known/footnote.json` reads as concatenation: with `site = https://raw.githubusercontent.com/attacker/x/main`
  the attacker "owns" a well-known host. RFC 8615 puts the file at the origin root; `site` must be a bare https origin.
- Path-scoped writers (velog.io/@name, medium.com/@name) cannot place a root file: platforms 004 C2 names are excluded.
  Any other proof ("a page contains a string") must not count comments on the writer's page.
- Owning a site is not authorship: a mirror of someone's blog on the attacker's domain passes. Doc `url`s are not tied to
  `site`; the UI shows the self-chosen `name` and keys pages by slug (`payer/server.ts:190`). No re-check interval is
  given, and a block by source id is undone by re-registering (an hour later it is a candidate again).

**OD-4 (high) A mirror source forces double payment or drops sentences.** `publishable` keys served text by source and text
(`verify.ts:146`): when an open source serves a copy of a trusted passage, every sentence repeating it must pay both or is
left out. A copier gets paid or degrades the trusted publisher's answers.

**OD-5 (medium) Cost and selection are unbounded.** Candidates are all registered sources; on testnet the 0.01 HSK bond
(`scripts/deploy.ts:27`) and the age rule cost nothing. `discoverPublishers` is sequential and refreshed inside `ask` every
60 s (`agent.ts:73-92`). Unsaid: which 3 of N candidates a question reaches, and how many are searched to choose them (each
receives the user's question; a publisher's own search score is attacker-controlled). The read budget is shared across
sources in `gather` (`agent.ts:171-173`), so an open source with a read price spends the trusted sources' budget.

**OD-6 (medium) Admit and the operator code.** `trustList()` returns early when `TRUSTED_SOURCES` is set (`trust.ts:26-33`):
the admitted list needs an explicit merge. The operator code is one hash over all payees, confirmed by env var
(`operator.ts:15-18`, `settle.ts:207-210`): every admit, and every `payTo` change by any admitted owner, stops all real-mode
payments until someone edits the environment and restarts. One stranger can freeze settlement for everyone.

**OD-7 (medium) Injection through the sentence.** Code review L2 is open: a passage can make the model write instructions
into a sentence citing another source, which reaches that source's judge call; now anyone can try. "Unvetted on the
receipt": the answer page or the EIP-712 type?

### Production (F) and rollout

**PR-1 (medium) The profile checks a gateway that does not exist.** The agent server is QA only and the merchant adapter is
out of scope, yet `production.ts:19-20` wants a non-QA MCP gateway. prod:check should FAIL "no production payment adapter",
not compare tool schemas (someone will point it at QA to get a PASS).

**PR-2 (medium) Gaps.** nginx listens on 80 only (`ops/nginx.conf:4`): the operator token travels in clear.
`deployments/chain-177.json` is a v1 ledger; v3 on 177 and its immutable `minBond`, `arbiter`, `escalationFee` are unnamed.
The token is whatever the gateway lists (`settle.ts:305-310`), so prod:check checks the gateway against itself. `each` mode
spends real HSK per answer, uncapped. Unsaid: D/C/E defaults, sample publishers, `var/` backups, key separation.

**RO-1 (medium) v3 behind /v2/ needs a fresh state directory.** Pending batch roots in `batch-queue.json` would be re-sent to
the new ledger (`batch.ts:174-175`); answer ids are bound to the v2 ledger (`answer-id.ts:14-17`); stored receipts are of
the old type. v2 tabs are abandoned (test money); say so. Switching before today's 14:00 demo is a risk with no upside.

## 3. What an implementer would have to guess

Claim struct, events, errors; fee values; withdraw or accept while `Escalated`; evidence schema, key, hash; how the arbiter
finds claims, retries, stores; training queue file and who flushes it; `/training` schema; licence XML; ownership schema and
re-check; candidate selection; admitted/blocked storage and the `TRUSTED_SOURCES` merge; prod:check FAIL vs WARN; mainnet ledger.

## 4. What holds up

The arbiter moves no tokens beyond the fee, charges only claimed indexes, skips ones cited meanwhile, uses no model and
ignores paraphrase. `versionRoot` fixes "which root". Usage and price in the signed receipt is the right place; "ingestion,
not influence" is honest. Open discovery pays nobody until a person admits. `production.ts` already refuses the QA gateway,
testnet chains, short tokens and caps above $5/day and $1/payment.

## 5. Verdict

**GO WITH CHANGES.** B, C and F may be built once changes 12-15 are in the design. The arbiter (A1, E) and open discovery
(D) must not be deployed, even to testnet, until changes 1-11 are in.

1. Receipt-backed rulings: uphold an index only if a payer-signed receipt in the evidence covers it for this source, with
   `contentRoot` = the root the passage proves against (not `claim.version`) and `issuedAt <= createdAt + 60 s`; dismiss
   indexes whose canonical text was recorded for that answer at any index or source. The publisher files by the same rule.
2. Ruling price: `ruleClaim(claimId, upheld, price, reason)` with `price <= c.price`, set to the citation price in effect at
   the receipt's `issuedAt` (from source events, or a price history kept next to `versionRoot`), shown in the record.
3. Batch defence: the payer's refutation carries batch id and leaf proof per index (structured, at a URI or in the reason);
   the arbiter checks them with `verifyBatchCitation` and the batch's `contentRoot`, never reads a failed fetch as "not
   recorded", and rules only after a response window (48 h) from escalation.
4. Claim lifecycle: escalate an `Open` claim unanswered for 7 days; payer may accept an `Escalated` one (fee refunded); no
   re-filing an index of a refuted or ruled (payer, answer, source); store `escalator`, `refutedAt`, `ruledAt`; fees by
   credit and `withdraw()`; `expireEscalation` after 14 days (refund, final); outcome "recorded after filing" (no charge,
   refund); `ruleClaim` emits `CitationsRecorded`; ascending indexes at filing; capped `reason`; full interface, EIP-170 check.
5. Payer agent: add "ruling" to `recordedFor`; drop queued/held/pending entries a ruling covers; test both orders.
6. Re-runnable, labelled rulings: record block, code commit and input hashes, its hash on-chain; `evidenceHash` at filing;
   retry fetch failures until the deadline; `/arbiter/run` operator-only; pending-tx handling; state fee per network and who
   funds the arbiter's gas; label the arbiter as the team's; automatic rulings off in production.
7. Safe fetcher: connect only to the checked address (lookup refusing private ones), https and a POST cap for open sources.
8. Links: http(s) only for every publisher-supplied `href` (`app.js:93,660,686,688`), enforced when stored too; a hostile
   open-source e2e (`javascript:` link, a passage steering a sentence that cites another source, length caps); sentence text
   sanitised in judge prompts.
9. Ownership: `site` a bare https origin, file at its root, schema `{sources:[{sourceId, owner}]}`; doc `url`s on that origin;
   UI shows the proven origin (punycode), never name or slug, as identity; re-check at admit and every 24 h; block by source
   id, owner and origin; state that path-scoped platforms cannot join in 005.
10. Discovery bounds: discovery runs in the background with a cap on candidates and cached results; a stated rule for
    which open sources (at most 3) a question reaches and how many see it, disclosed in the UI; open sources only with
    `pricePerRead == 0` (or their own budget); open passages duplicating a trusted passage are dropped.
11. Admit: merged into every trust-list path, pins owner, payTo, origin; per-payee confirmation so one change stops one payee.
12. Training receipts: `usage` stored per receipt; per-usage unpaid sets, daily limits and retention (usage 1 kept until a
    training record covers it, capped, also for payers with no tab); each record type rejects the other's digests; own
    `trainRootUsed` map and `TrainingRecorded` event; record only at the signed price.
13. Trainer: own key and state directory (or the CLI calls the server API); `--source` takes a trusted or admitted source id.
14. Licence: write what a training record proves and does not; decide whether usage-1 receipts count in change 1 and
    whether the licence covers verbatim output; give the exact `license.xml`, checked against the RSL 1.0 text, and how it
    is found; a training price only where the owner opted in (not `jeonsubb-blog` by default); labels name training.
15. Production: prod:check FAILs "no production payment adapter" until one exists; HTTPS required; USDC pinned per chain;
    v3 on 177 and its immutable values named; gas budget or batch mode; D, C and E off by default; sample publishers out of
    the trust list; `var/` backups; the payer key on its own host.
16. Migration: v3 behind `/v2/` starts from a fresh state dir; v2 tabs declared abandoned; the switch waits for the demo.
