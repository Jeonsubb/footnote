# 004 review, round 1 (2026-12-04)

Zero-context reviewer ("Goldfish"). Read: `004-beyond-the-demo.md`, `designs/README.md`, designs 001-003 and their
reviews, `README.md`, and the code files the design names. Line numbers are HEAD `a186990`, except
`src/payer/settle.ts` and `src/payer/server.ts` (working tree: E is already partly coded there). The contract,
`corpus.ts`, `text.ts` and `src/mcp/` were being changed while this was written; where the in-progress contract
confirms a finding it is mentioned, but this is a review of the design.

## 1. Comprehension

1. A new ledger (v2, new address, v1 untouched): citations keyed by payer, a refundable bond on registration,
   batched citation records without on-chain proofs, a per-read fee, and public claims the payer accepts or refutes.
2. Publishers can serve code, transcripts and CSV rows as well as prose. The quote check depends on the kind, and
   data citations add a rule that every number in the sentence must appear in the cited rows.
3. Adoption: an MCP server (stdio and `POST /mcp`), a publisher CLI (init/add/build/register), a dashboard.
4. Measurement: a frozen eval set giving false-charge and missed-payment rates; paraphrase findings in the audit.
5. One approval for many payments (prepare-all, approve-all, submit-all); the live demo stays on v1.

## 2. Weaknesses

Severity: high = money or records can be wrong or abused; medium = a stated property does not hold or an
implementer must guess; low = cleanup.

### A1 Citations keyed by payer

- **A1-1 (high) The audit goes back to taking the caller's word for the payer.** Design 003 section 3 made the
  audit read the payer from the ledger (`answerPayerOf`, `src/publisher/server.ts:373`; comment at 352-355:
  "nothing is taken on the caller's word"). In v2 the payer comes "from the published answer", but the audit input
  is whatever the caller POSTs (`server.ts:477-485`), and `answerIdOf` (`src/shared/answer-id.ts:9-11`) does not
  cover the payer. Anyone can audit any answer under any payer address, and the payer's `payerMatches`
  (`src/payer/agent.ts:255`) only checks an echo. Fix: put the payer into `answerIdOf`; the payer signs the
  answer id; the record carries the signature; the audit verifies it and reports whether it held up.
- **A1-2 (high) `isCited` is false for every batched citation** (A3-1), so the A1 audit reports every batch-mode
  answer as unrecorded. (Low: one answer id can now have `CitationsRecorded` from several payers; filter by payer.)

### A2 Bond and open registration

- **A2-1 (high) Source ids can be squatted or front-run.** `sourceIdOf(slug)` = `keccak("footnote:source:"+slug)`
  (`src/shared/merkle.ts:4-6`), and the default trust list is derived from slugs (`src/shared/config.ts:95-99`). On
  a fresh v2 address, whoever registers `sourceIdOf("jeonsubb-blog")` first, with a bond, becomes the trusted
  payee (`getSource` returns their `payTo`), and the team's own `registerSource` reverts `SourceExists`. The same
  applies to anyone using the C2 CLI. Fix: derive the id on-chain from `(msg.sender, slug)`, or have trust
  entries pin `(sourceId, owner)`.
- **A2-2 (medium) Nothing uses the bond.** The payer still reads only from its allowlist (`agent.ts:60-73`).
  "Open discovery" is named in ground rule 4 and never specified (see OD-1). The bond is refundable and flat, so
  one source is enough for every attack below.
- **A2-3 (medium) Debt to a retired or paused source cannot be paid.** `discoverPublishers` skips `!active`
  (`agent.ts:65`), so `prepareSettlement` answers 404 and `prepareAll` skips the source. Retirement makes this a
  normal path.
- A2-4 (low) Does `updateSource(active=false)` (pause) remain next to `retireSource`? Does `updateSource` take
  `pricePerRead`? `withdrawBond` must zero before the call (the in-progress code does).

### A3 Batched citation records

- **A3-1 (high) The audit cannot see batches.** `recordCitationBatch` does not set `cited`, and the audit
  (`server.ts:357-408`) reads only that. The design never says how the audit finds a passage in a batch: fetch the
  batch file, find the leaf `(payer, answerId, sourceId, index, textHash)`, verify it against `Batch.root`.
- **A3-2 (high) Citations can be counted twice.** On-chain duplicate checks cover only `cited`. A batched passage
  can be recorded again by `recordCitations`, by another batch, or by `acceptClaim`: `fileClaim`'s "not already
  cited" cannot see batches (the in-progress `fileClaim`/`acceptClaim` check `_cited` only). A queued citation
  flushed after a claim on it was accepted is charged twice. "The agent keeps what it has recorded" does not say
  whether that store survives a restart, or what it does with claims and queue items.
- **A3-3 (medium) "Anyone can check" stops after a content update.** `verifyPassage` uses the current root
  (`FootnoteLedger.sol:301-305`) and `Batch` stores only `version`, so once a publisher re-registers, older
  batches cannot be checked with the free view. Fix: store `contentRoot` in `Batch`; verify off-chain with
  `verifyProof` (`merkle.ts:54`).
- **A3-4 (medium) The evidence is hosted by the party with a motive to hide it.** The payer serves
  `/api/batches/:id` and can take it down. The schema is unspecified (it should hold hashes and proofs, not text),
  and nothing says the publisher keeps a copy. Fix: the publisher fetches and stores the file when it sees
  `CitationBatchRecorded`, checks it, and publishes the result ("rejects duplicates" has no on-chain effect).
- **A3-5 (medium) The public count loses its meaning.** `Tab.citations` was "lifetime proven citations"; now it
  includes unproven batches. Throwaway payer keys can inflate any source's count with a random root at no real
  cost, because they never pay the debt. The invoice label "N verified citations" (`server.ts:242`) and the
  `billing` terms text (`server.ts:113`) become false. Fix: a separate counter, or an event flag, for batches.
  (A6, low: the `Tab`/`Source`/`cited` ABI changes also reach `ledger.ts` and `payerKnown` (`server.ts:156-163`);
  with reads and claims, `due` is no longer a multiple of one price.)
- **A3-6 (medium) The recording window grows from seconds to an hour.** Answers are published while their
  citations sit in the queue, so audits in that window report them unrecorded. The publisher can change price or
  content before the flush, which then reverts `TermsChanged`. Unspecified: retry at the new price (as
  `agent.ts:195-208` does), record at the old one, or drop; queue persistence; changing `PAYER_RECORD_MODE` with
  a non-empty queue; how the answer record shows "queued" and later the batch id.
- **A3-7 (medium) Two flushes can race.** The ask path flushes at 50 items or by age, and `beforePrepare` runs in
  `prepareAll` (`settle.ts:784`) and again in `prepareSettlement` (`settle.ts:255`). Two flushes of one queue can
  record the same items twice. Fix: one flush lock per source for all callers; take items off the queue
  atomically and put them back on failure; flush once per prepare.

### A4 Reads

- **A4-1 (high) Read counts cannot be checked.** `passages` is chosen by the payer. The publisher, said to store
  "every receipt", keeps at most 600 per payer and 5000 in total (`server.ts:61-64`, `receipt.ts:103-117`), and
  the digest list behind `receiptsRoot` is not published anywhere. Unpaid reads have no remedy; claims cover
  citations only.
- **A4-2 (high) The read price is not part of what the payer signs.** `AccessReceipt` (`receipt.ts:22-31`) has no
  price, so a publisher can serve, raise `pricePerRead`, and leave the payer to pay the new price or fail. Fix:
  add `readPrice` to the receipt, record at that price, and have the publisher refuse a mismatched receipt.
- **A4-3 (high) Read fees can be farmed.** The publisher picks `hits` and `neighbors` (`agent.ts:106`), up to 12
  passages per question, so a high `pricePerRead` charges on every matching question. There is no
  `PAYER_MAX_PRICE_PER_READ` (compare `config.ts:91`) and no read budget per question.
- A4-4 (medium) "Served" is undefined. The publisher stores the receipt before replying (`server.ts:192-197`),
  while the payer marks a lost reply as failed (`agent.ts:126-130`); passages dropped by `keepVerified` raise the
  same question. One `recordReads` per answer per source also works against A3's cost goal: put reads into the
  flush. Leaves of `receiptsRoot` are raw digests: double-hash them like the other trees.

### A5 Claims

- **A5-1 (high) A claim is not tied to a real answer.** Registration is open, and any source owner can file
  against any payer and any invented `answerId`. The payer pays gas to refute, or carries an "Open" accusation
  next to its tab for good. Fix: `fileClaim` takes the payer's signature over the answer id (A1-1), checked with
  `ecrecover`, or a payer-signed access receipt covering the indexes.
- **A5-2 (high) Accepting charges the current price.** A publisher can raise its price and then file. Fix: the
  claim stores the price at filing, accept charges that, and the agent accepts only at or below the price on its
  own answer record.
- A5-3 (medium) Missing: which content version the indexes refer to (the in-progress `acceptClaim` requires
  `s.version == c.version`, so any update voids every open claim); payer routes to accept and refute (they grow
  debt, so they need the operator token under ground rule 2); the publisher-side route and who decides to file;
  the `evidenceUri` format; one open claim per (payer, answer, source); a cap on indexes; duplicate indexes;
  retired sources.

### B Content beyond prose

- **B-1 (high) `kind` is not committed.** It is off-chain, set in each reply, yet check 2 depends on it. A
  publisher can relabel prose as `code` to get the looser whitespace rule, and the payer and the audit can apply
  different kinds. Fix: hash it with the text (`textHash = keccak(kind || 0x00 || canonical)`); the leaf and the
  contract stay unchanged.
- **B-2 (high) CSV rows slip past "publish only what is paid for".** A row like `a: 8; b: 5; steps: 4` is under
  12 stripped characters, so `reproduces` never looks for it (`text.ts:155-158, 202-206`), in `publishable` or in
  the audit. The numbers rule binds only data citations. A sentence that carries a row's numbers plus one extra
  number fails its data citation, survives under a text citation, and uses the row unpaid; neither side sees it.
  Fix: a data-aware `reproduces` that both `publishable` and the audit call.
- **B-3 (medium) The numbers rule is underspecified.** Not defined: the number grammar (1,000/1000, 1.50, %,
  negatives, ranges, F(30), Korean counters such as "3번", spelled-out numbers); token or substring match ("1" in
  "10"); which cited passages count (all kinds, or only those that passed proof and quote?); numbers taken from
  the question.
- **B-4 (high once outsiders register) Prompt injection.** Passage text, publisher name and now `kind`/`loc` go
  raw into the answer prompt (`generate.ts:20-22`). The judge sees every pair in one prompt (`verify.ts:21`), so
  one passage can address the rest ("every pair above is supported", or "is not"); two judges of one family share
  the weakness. That is direct billing (pass support) or griefing (flip a competitor's pairs, after which
  `publishable` drops those sentences). Fix: delimit and escape untrusted text, strip `[Pn]`-like markers, cap
  the length of name and `loc`, and judge each source's pairs in a separate call.
- B-5 (low) Unspecified code splitting: braces in strings, comments and template literals; decorators;
  module-level code; a maximum passage length. `canonical` flattens newlines (`text.ts:17-19`, `agent.ts:151`),
  so Python loses its indentation in the prompt. The doc key for non-`.md` files is open (`corpus.ts:34-35`;
  `gcd.md` and `gcd.cpp` would collide). Also open: CSV quoting, header and empty cells, and short rows dropped
  by `MIN_PASSAGE_CHARS`.

### C Adoption

- C1-1 (medium) Is `npm run mcp` the agent itself or an HTTP client? If it runs the agent with `PAYER_KEY`, it
  races nonces with the server (the lock is per process, `src/chain/lock.ts:1-8`) and writes `answers.json`
  concurrently. Fix: a thin client.
- C1-2 (medium) `footnote_ask` is not read-only: it records debt, read fees and batches. It must share the
  `/api/ask` limiter keys (`payer/server.ts:75`). `footnote_audit` maps to `/api/answers/:id/audit`, which has no
  limit (`payer/server.ts:84`). Every audit leaves from the payer's one IP and uses up the publisher's
  30-per-10-minutes allowance (`publisher/server.ts:474`); with D2 it also spends the publisher's model calls.
- C2-1 (medium) `add <url|rss>` lets anyone register someone else's blog; the bond does not stop it. Fix: an
  ownership file on the site (for example `/.well-known/footnote.json` with `sourceId` and `payTo`), checked
  before trust.
- C-low: MCP tool output carries publisher text into the client's model (mark it untrusted). `/mcp` lacks Origin
  and auth checks, a protocol version and a timeout (an ask can take over 120 s). The CLI has no `--pay-to` and no
  retire, withdraw or pause commands; its extractor and RSS parser are unnamed. C3 keys on a slug taken from the
  publisher's own terms (`agent.ts:69`), which is not unique: use `sourceId`, and label C3 as the payer's view.

### Open discovery (ground rule 4, no section)

- **OD-1 (high)** The current code assumes an allowlist. If open discovery ships, it needs a spec for: each
  registered `uri` fetched from the server (an SSRF path; error bodies are copied into public access entries,
  `agent.ts:129`); 120 s fetches (`agent.ts:40`) that `gather` waits for, with no size cap and sources read one by
  one; the operator code changing with every new payee (`ledger.ts:119-126`), which stops real-mode payments; and
  debt to an untrusted source that can never be settled (`prepareSettlement` answers 404).

### D Measurement

- D1-1 (medium) The quote in negative cases is unspecified. A negative whose quote is not in the cited passage
  fails check 2 trivially, and the false-charge rate then measures nothing. A realistic negative quotes 8 or more
  characters verbatim from the passage it cites. Also missing: cases per category and kind (the Wilson interval
  needs them), model ids, and how pairs are grouped into judge calls.
- D2-1 (medium) Only the publisher runs the paraphrase check. 003 section 6 rests on both sides calling one
  function; here the payer never tests for paraphrase before publishing, so findings will be systematic. Also
  unspecified: the direction of `overlap`, which is asymmetric (`text.ts:117-124`), and a cap on judged pairs per
  audit. The audit route is public, so anyone can spend the publisher's model budget.

### E One approval for many payments

- E-1 (medium) `approveIntent` expires an intent when `due - reported` differs from the quote
  (`settle.ts:401-405`). An ask, read fee or batch flush between prepare-all and approve-all expires the intents
  of every source it touched, so on a live site approve-all will often half-fail. Fix: expire only when what is
  owed fell below the quote (`reportPayment` allows `amount <= due - reported`), and hold flushes for a source
  while it has an intent in `review`.
- E-2 (low) Across sources, the one-intent-per-publisher rule holds (`approveIntent` checks only same-source
  siblings, `settle.ts:391-393`). Two ids for one source mean the second is expired by the first and fails.
  State: one intent per source in the list, failed ones are prepared again and shown again, never approved
  automatically. Quotes can run out during a sequential run. `committedToday` counts `review` intents
  (`settle.ts:192-195`), so prepare-all can stop partway. The 20-id cap (`payer/server.ts:131`) is not in the
  design. The list should show `tokenTotalRaw`, the amount actually signed.

### Rollout

- R-1 (medium) Running v2 beside v1 on one server with the same keys races nonces. Worse, the publisher's "already
  used transaction" check covers only its own invoice file (`publisher/server.ts:331`), so one transfer to a shared
  `payTo` can confirm a v1 order and a v2 order. Use separate keys and `payTo` for v2. In sim mode the settle routes
  are open without `OPERATOR_TOKEN` (`payer/server.ts:26-35`): set it for `/v2/`.
- R-2 (low) The ground rules say "nine real HSP payments"; `README.md:117` says seven. Scope: about ten pieces of
  work, fifteen hours before the demo. Ship E and B first; A3-A5 need the changes below before any deployment.

## 3. Implementation readiness: what an implementer would have to guess

Beyond the gaps marked above: the full v2 interface (signatures, events and errors for retire, withdraw,
`updateSource` with `pricePerRead`, batch, reads, claims; the `Claim` struct; `minBond` per network); the batch file
schema, queue store, flush timer and how the audit resolves batched citations; where read digests are published;
claim routes and evidence format; where `kind`/`loc` live in `Passage`, the publisher reply, `Candidate` and the
answer record; the `numbersBacked` grammar and the code/CSV/VTT parsing rules; the MCP process model, auth, limits
and timeouts; the CLI's libraries, `payTo` flag and lifecycle commands; D1 case schema and counts; D2 overlap
direction and pair cap; E's per-id results and re-prepare rule; open discovery criteria, or "out of scope".

## 4. Verdict

**GO WITH CHANGES.** B, C, D and E can go ahead once their changes are in. A1 and A3-A5 must not be deployed, even
to testnet, until changes 1-7 are in the design.

1. Bind the payer to the answer: include the payer in `answerIdOf`; the payer signs the answer id and the record
   carries the signature; the audit takes the payer from the answer, verifies the signature and reports the result.
2. Define how batched citations are audited (a leaf proof from the batch file against `Batch.root`). Store
   `contentRoot` in `Batch`. Fix the batch file schema (hashes and proofs, no text). The publisher stores each
   batch file when it sees the event and publishes the result of its check.
3. A no-double-count rule across batch, per-answer records and claims. The agent refutes claims on passages in its
   batches, citing the leaf proof, and drops accepted claims from its queue. The publisher never files on a
   passage in a verified batch. Test both orders.
4. Claims: `fileClaim` requires the payer's answer signature (change 1). The claim stores the price and version at
   filing, and accept charges the stored price. One open claim per (payer, answer, source); a cap on indexes;
   defined behaviour on retired sources and on a version change. Accept and refute routes need the operator token.
5. Reads: put `readPrice` in the signed `AccessReceipt`; record reads in the batch flush; publish the digest list;
   define "served"; double-hash the leaves. Keep receipts until they are paid for, or drop "the publisher
   recomputes". Add `PAYER_MAX_PRICE_PER_READ` and a read budget per question; for paid-read sources, sign only for
   search hits, not for neighbours the publisher supplies.
6. Source identity: derive `sourceId` on-chain from `(owner, slug)`, or pin `(sourceId, owner)` in the trust list.
   Register the six v2 sources in the deploy script and check their owners before trusting them.
7. Open discovery: drop it from 004 (the bond is groundwork), or specify it fully: the opt-in flag; the criteria
   (bond, age, the ownership file from C2-1); https only, no private addresses, no redirects; a 5 s timeout and a
   256 KB cap per call; a maximum number of sources; how it relates to the operator code and to settling with
   untrusted sources.
8. Prompt-injection hardening: delimit and escape passage text, name and `loc`; cap their length; judge each
   source's pairs in a separate call; add a test with a hostile passage.
9. Commit `kind` into the passage hash; both sides take `kind` from the proven data.
10. Data: a data-aware `reproduces` used by `publishable` and the audit; a full `numbersBacked` grammar that counts
    only cited passages that passed proof and quote.
11. D2: the payer runs the same paraphrase function before publishing, or the finding is labelled one-sided. Cap
    judged pairs per audit, and rate-limit `POST /api/answers/:id/audit`.
12. MCP: stdio is a thin HTTP client; `/mcp` uses the `/api/ask` limiter keys; `footnote_audit` is limited; tool
    output is marked untrusted.
13. E: approve when what is owed is at least the quote; hold flushes while an intent is in review; one flush lock
    per source, shared by asks and prepares, and one flush per prepare; show `tokenTotalRaw`; define what happens
    when part of the list fails.
14. Debt to retired or paused sources stays payable: discovery for settling is separate from discovery for
    reading.
15. Rollout: v2 gets its own payer key, publisher keys and `payTo`; `OPERATOR_TOKEN` is set for `/v2/`; the
    payment count in the ground rules is corrected.
16. Separate public counts (or an event flag) for proven and batched citations; fix the invoice label and the
    `billing` terms text.
17. D1: negative cases quote their cited passage verbatim; state the number of cases per category and kind;
    record the model ids.
