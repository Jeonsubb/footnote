# 004 Beyond the demo: adoption, measurement, cost, openness, other content

Status: draft for review, 2026-12-04 22:30 KST. Demo day is 2026-12-05 14:00 KST.

## Why

After the demo the obvious questions are: who else can use this, how often does it charge wrongly, what
does it cost on mainnet, can anyone join, and why only text. This design answers each with working code,
without changing what the live demo runs until a person decides to switch.

## Ground rules

1. **The live demo is not touched.** `http://43.200.46.88/` keeps running the current code against the
   current testnet ledger `0x024bf0d7…3353b0`, which holds the nine real HSP payments. Everything here is
   built and tested locally, and the new contract is deployed to HSK Chain testnet at a new address.
   Switching the site over is a separate, human decision.
2. **Nothing new moves money without a person.** New routes that change state on the ledger or start a
   payment need the operator token, exactly like the existing settle routes. The MCP server exposes no
   payment tools.
3. **Each new mechanism keeps the property the project is built on: either side can check it.** Where a
   check moves off-chain (batched records, reads), the data needed to check it is published and the
   publisher's agent checks it.
4. Existing behaviour stays the default. New behaviour is opt-in by configuration where it changes cost or
   trust (batch recording, open discovery, read fees).

## A. Contract: FootnoteLedger v2

One new contract, `contracts/src/FootnoteLedger.sol` changed in place (v1 stays deployed and is not
upgraded; v1's source is kept in git history and its ABI is not needed by v2 code).

### A1. Citations keyed by payer (fixes the answer-id race)

v1: `cited[answerId][sourceId][index]` and `answerPayer[answerId]` (first recorder owns the id). A stranger
who computes the id first makes the real payer's record revert (`NotAnswerPayer`).

v2: `cited[payer][answerId][sourceId][index]`, no `answerPayer`. A payer can only add to its own tab, so a
stranger recording under the same id only creates its own debt. View `isCited(payer, answerId, sourceId,
index)`. The audit takes the payer from the published answer (it is already in the answer record) and reads
`isCited` for that payer. The agent no longer advances `createdAt` to dodge a taken id.

### A2. Bond and open registration

`registerSource(...)` becomes `payable` and requires `msg.value >= minBond` (constructor argument,
immutable). The bond is held per source. `retireSource(sourceId)` (owner) sets `active = false` and
`bondUnlockAt = block.timestamp + BOND_DELAY` (7 days, constant). `withdrawBond(sourceId)` (owner) after
unlock pays the bond back once and zeroes it. A retired source cannot be reactivated through
`updateSource` (it reverts `Retired`); register a new source id instead. No slashing: the bond only makes
mass registration of fake sources cost something; the payer still decides whom it reads from.

`registerSource` also takes `pricePerRead` (see A4).

### A3. Batched citation records (cost)

`recordCitationBatch(sourceId, batchRoot, count, expectedPrice, expectedVersion, uri)`:
- adds `count * pricePerCitation` to the payer's tab and `count` to `citations`;
- stores `Batch { payer, sourceId, root, count, price, version, at, uri }` and emits `CitationBatchRecorded`;
- does not verify proofs on-chain.

Leaf of a batch: `keccak256(bytes.concat(keccak256(abi.encode(payer, answerId, sourceId, index, textHash))))`
over sorted-pair Merkle, same convention as content trees. The batch file at `uri` (served by the payer at
`/api/batches/:id`) lists every citation with its content proof, so anyone can check that each one is a real
passage of the registered content (with `verifyPassage`, a free view call) and that the leaves give `root`.

Why it is safe to skip the on-chain proof here: a record only ever increases the recorder's own debt. The
on-chain proof in v1 protects the public meaning of the count ("these are real passages"), and the published
batch keeps that checkable. Under-recording, the case that hurts a publisher, was never caught by the proof
anyway; it is caught by the audit (receipts plus the published answer).

Per-answer `recordCitations` stays and is the default (`PAYER_RECORD_MODE=each`). With
`PAYER_RECORD_MODE=batch` the agent queues verified citations and flushes one batch per source when the queue
reaches `PAYER_BATCH_MAX` (default 50) citations, when `PAYER_BATCH_MAX_AGE_S` (default 3600) has passed since
the oldest, and always before preparing a payment for that source, so a payment always covers flushed records.
Duplicate protection within a batch and against earlier records for the same (answer, passage) is done by the
agent before flushing (it keeps what it has recorded); the publisher's batch check also rejects duplicates.

### A4. Reads (pay per read)

`Source.pricePerRead` (uint64, may be 0). `recordReads(sourceId, receiptsRoot, passages, expectedReadPrice,
expectedVersion)` adds `passages * pricePerRead` to the tab and `passages` to a new `Tab.reads`. `receiptsRoot`
is the sorted-pair Merkle root over the digests of the receipts being paid for; the publisher, which stores every
receipt, recomputes it. Reads are recorded once per receipt the publisher served (not for reused passages) and
only when `pricePerRead > 0`. Recording a read fee never blocks an answer: a failure is shown on the answer's
receipt like a failed citation record.

### A5. Claims (disputes beyond reject and re-pay)

`fileClaim(sourceId, payer, answerId, uint32[] indexes, string evidenceUri)` (source owner or payTo): a public
statement that `payer`'s answer `answerId` used these passages without recording them. Indexes must be in range
and not already cited by that payer for that answer. Status `Open`.
- `acceptClaim(claimId, expectedPrice, expectedVersion)` (the named payer): records the claimed indexes as
  citations of that answer at the current price (marks them cited, grows the tab). Status `Accepted`.
- `refuteClaim(claimId, reason)` (the named payer): status `Refuted`, reason in the event.
- `withdrawClaim(claimId)` (claimant): status `Withdrawn`.
There is no on-chain arbiter. The point is that a dispute and its answer become public records tied to the payer,
next to its tab. Views: `getClaim`, `claimCount`.

### A6. Unchanged

`reportPayment`, `confirmPayment`, `rejectPayment`, `reinstatePayment`, `paymentKey`, `leafOf`,
`verifyPassage`, sorted-pair `_verify`. `Tab` gains `reads` (uint64); `due/reported/paid` keep their meaning
(all fees, citations and reads, are in `due`).

## B. Content beyond prose

A passage gets `kind` (`text`, `code`, `transcript`, `data`) and `loc` (human locator), both off-chain metadata
in the publisher's terms and replies. The leaf stays `leafOf(sourceId, index, textHash(canonical text))`, so the
contract does not change for kinds.

Ingest by file extension in `loadCorpus`:
- `.md` text, unchanged splitting (`splitDocument`).
- code (`.c .cc .cpp .h .hpp .java .js .ts .py .go .rs`): split into top-level blocks (C-like: blank line at brace
  depth 0; Python: top-level `def`/`class`), each block one passage, `loc` = `lines a-b`. Canonical text as today.
- transcript (`.vtt`, `.srt`): cues merged into segments that end at sentence punctuation (max 3 cues),
  `loc` = `mm:ss-mm:ss`.
- data (`.csv`): one passage per row, text `col1: v1; col2: v2; ...`, `loc` = `row n`.

Check 2 ("used") by kind, in one function `quoteMatches(kind, quote, passage)`:
- text, transcript: verbatim after canonicalisation (today's rule);
- code: verbatim after removing all whitespace (formatting may differ), at least 8 non-space characters;
- data: verbatim, and additionally every number written in the sentence must appear in at least one passage the
  sentence cites (`numbersBacked(sentence, passages)`); a sentence with a number no cited row contains fails its
  data citations with reason "a number in the sentence is not in the cited rows".

Three new sample publishers, labelled as samples, with their own keys `PUB4_KEY..PUB6_KEY`:
`algo-lecture` (transcript of a short lecture on Euclid and LCM, written for the demo), `cpp-snippets` (C++
gcd/lcm functions), `euclid-steps` (CSV of Euclid iteration counts for consecutive Fibonacci pairs, computed by
a script, `pricePerRead` 10000). The answer prompt shows kind and locator per passage.

## C. Adoption

### C1. MCP server

`src/mcp/tools.ts` holds the tool definitions and handlers; `src/mcp/stdio.ts` serves them over stdio
(`npm run mcp`, for Claude Desktop and similar), and the payer app answers MCP over HTTP at `POST /mcp`
(JSON responses, no streaming). Tools, all read-only or bounded by the existing ask rate limit:
- `footnote_ask(question)`: asks the agent; returns sentences, citations with checks, and what was recorded.
- `footnote_answer(id)`: a published answer and its receipt.
- `footnote_publishers()`: terms of every publisher (price, read price, kinds, root, payTo).
- `footnote_search(query)`: where each publisher has matches (no text, as the publishers' search).
- `footnote_audit(id)`: asks each publisher to audit an answer.
No tool records, prepares, approves or submits anything else.

### C2. Publisher onboarding CLI

`npm run publisher -- <command>` (`scripts/publisher.ts`):
- `init <slug> --name <name> --site <url>`: creates `data/sources/<slug>/source.json`;
- `add <slug> <file|url|rss-url>`: copies a file, or fetches a page (main article text to markdown) or every
  item of an RSS/Atom feed (Tistory, Velog, WordPress all publish one) into `.md` files with `docs` entries;
- `build <slug>`: prints passages by kind, the root and the passage count;
- `register <slug> --price <units> [--read-price <units>] --key-env <NAME> --uri <url>`: registers or updates the
  source on the configured ledger, paying the bond on first registration.

### C3. Publisher dashboard

Web route `#/publisher/<slug>`: for one publisher, from the payer's answers and the ledger: citations and reads,
owed and paid, per document and per passage how often it was cited and in which questions, open claims. API
`GET /api/publishers/:slug/stats`.

## D. Measurement and paraphrase

### D1. Checker evaluation

`npm run eval` (`scripts/eval.ts`) runs the three checks on a fixed, committed case set `data/eval/cases.json`
and writes `docs/eval/<date>.md`. Cases are built from the corpus once by `scripts/eval-build.ts` and committed,
so every run measures the same thing:
- positive: a sentence restating one passage, quoting it (written by the model once, then frozen);
- negative, other passage: the same sentence citing a different passage of the same source (same topic, other
  claim);
- negative, changed number: a passage with one number changed, citing the original passage;
- negative, unrelated: a sentence from another source citing this passage.
Reported: false-charge rate (negatives that pass all three checks) with a 95% Wilson interval, missed-payment
rate (positives that fail), per check and per kind. The judge calls batch pairs as the live checker does.

### D2. Paraphrase in the audit

The publisher's audit adds `paraphrased`: answer sentences that restate a passage this payer signed for, without
repeating its wording and without a recorded citation. Candidates are pairs with token overlap >= 0.3 that
`reproduces` did not catch; a judge model decides "restates the specific claim, not just the topic". Without a
model key the field is `null` with the reason. A paraphrase finding is evidence for a claim (A5); it is not
charged automatically.

## E. Operator: one approval for many payments

`POST /api/settle/prepare-all` prepares an intent for every publisher whose outstanding is at least the minimum
(flushing pending batches first). `POST /api/settle/approve-all {ids}` approves exactly the listed intents, each
still in `review` and each re-checked as `approveIntent` does today; `POST /api/settle/submit-all {ids}` submits
them. The Settlements page gets "Pay everything owed": a list of every prepared payment (recipient, payer,
amount, checks) and one Approve and one Submit for the list. HSP's requirement that a person sees recipient,
payer and amount before signing holds: the list shows each.

## Not in this design

Real USDC (needs HSP production; configuration only: `HSP_CHAIN_ID`, `HSP_COIN`, `LEDGER_ADDRESS`), slashing,
an on-chain arbiter for claims, paying for training (not attributable per output; receipts can serve as an
ingestion log, nothing more).

## Tests

- Foundry: payer-keyed citations (a stranger's record under the same id does not block), bond paid/locked/
  withdrawn once, retired cannot reactivate, batch adds to tab and stores batch, reads add to tab and `reads`,
  claim file/accept (marks cited, tab grows)/refute/withdraw and their permissions, terms-changed reverts for
  batch, reads and accept.
- TypeScript: ingest per kind (deterministic roots), `quoteMatches` per kind, `numbersBacked`, batch leaves and
  root match the contract (anvil), MCP tools list and a call, eval case scoring, paraphrase candidate selection,
  CLI build on a fixture, e2e on anvil: ask with all six publishers, batch mode flush before prepare,
  prepare-all/approve-all/submit-all on the simulator, claim accept, read fee recorded.

## Rollout

1. Implement and test locally. 2. Deploy v2 to HSK Chain testnet, register six sources with bonds. 3. Keep the
live site on v1. Optionally run v2 beside it on the same server under `/v2/` with its own state directory, only
if the e2e suite passes against testnet. 4. Mainnet v2 only on a person's decision (gas is real).

## Changes after review round 1

The fresh review ([reviews/004-round1.md](reviews/004-round1.md)) returned GO WITH CHANGES. Decisions, by its numbers:

1. **Payer bound to the answer.** The answer id now includes the payer: `keccak256(JSON {q, sentences, createdAt, payer})`, and
   the payer signs the id (EIP-191 over the 32 bytes). The signature is part of the published answer. The audit recomputes the id
   from what it is given, checks the signature, and only then reads `isCited(payer, id, …)`. An answer without a valid signature is
   not audited against anyone.
2. **Auditing batched citations.** A batch stores the content root it was recorded against. The batch file holds hashes and proofs
   only, never passage text. The publisher fetches each batch of its source, checks every leaf proof against the root on the ledger
   and every passage proof against the batch's content root, keeps its copy, and publishes the result at
   `/pub/:slug/batches/:id`. The audit of a batched answer uses the batches the answer names and checks the leaf proofs.
3. **No double count.** The agent keeps one index of everything it recorded by any path (per answer, batch, accepted claim). It
   never queues a passage it already recorded for that answer, refutes a claim on a passage that is in one of its verified batches
   (reason names the batch), and drops queued entries a claim it accepts covers. The publisher never files on a passage that is in a
   verified batch for that answer. Tested in both orders.
4. **Claims.** `fileClaim(…, payerSig)` requires the payer's signature over the answer id (checked on-chain with `ecrecover`). The
   claim stores price and content version at filing; `acceptClaim(claimId)` charges the stored price and works after the content
   changed or the source was retired. Filing needs an active source. One open claim per (payer, answer, source), at most 16 indexes.
   The agent's accept and refute routes need the operator token.
5. **Reads.** The read price is part of the signed access receipt. Reads are always queued and written in the flush (never one
   transaction per answer). "Served" means the publisher returned the passages for the receipt. The reads record publishes its list
   of receipt digests at `/api/batches/<root>`; leaves are `keccak256(bytes.concat(keccak256(abi.encode(digest, passages))))`.
   A publisher that charges for reads keeps every receipt until a verified reads record covers it (or 30 days). The agent has a read
   price ceiling (`PAYER_MAX_READ_PRICE`, default 10000) and a read budget per question (`PAYER_MAX_READ_SPEND`, default 50000),
   and for sources that charge for reads it signs for search hits only, not suggested neighbours.
6. **Source identity.** Ids stay derived from the slug, but the agent's trust list pins the owner: a trusted source whose on-chain
   owner is not the expected address is ignored. The deploy script registers the six v2 sources and writes ids and owners to
   `deployments/`.
7. **Open discovery is dropped from 004.** Registration is open on-chain (with a bond), but the agent still reads only from its
   trust list. Open discovery needs its own design (fetch limits, ownership proof, operator code for unknown payees).
8. **Prompt injection.** Passage text, publisher names and locators are delimited and escaped in prompts and capped in length; each
   source's pairs are judged in their own call; a hostile-passage test.
9. **Kind in the hash.** `passageHash(kind, text)`: for `text` it is today's hash (existing roots unchanged), for other kinds the
   kind is prefixed before hashing, so a publisher cannot change which check applies without breaking the proof.
10. **Data rows.** `usesRow(row, sentences)` (repeated wording, or two distinct numeric cells in one sentence) is used before
    publishing and in the audit. The numbers rule has a written grammar and counts only cited passages that passed proof and quote.
11. **Paraphrase** is labelled a publisher-side finding, judged pairs are capped at 12 per audit, and the agent's audit route is
    rate limited.
12. **MCP** is a thin HTTP client; `/mcp` shares the ask and audit rate limits; tool output marks publisher text as untrusted.
13. **Approve-all.** A payment is approved when the amount owed is at least the quoted amount (a citation recorded in between no
    longer voids the quote). One flush per prepare, under a per-source lock. The list shows the exact token amount to sign; a
    failure of one payment does not stop the others and is shown next to it.
14. **Retired sources stay payable.** Discovery for settling includes trusted sources that are inactive or retired.
15. **Rollout.** v2 runs with its own payer and publisher keys and its own state directory, against the HSP simulator, so no
    transfer can be counted on both ledgers. The README's payment count is corrected (nine).
16. **Counts.** `Tab.batched` counts batched citations separately; invoice label and billing text say "citations and reads".
17. **Eval.** Negative cases quote their cited passage verbatim, so only the support check can stop them. The report gives cases
    per category, the model ids and which check stopped each case.
