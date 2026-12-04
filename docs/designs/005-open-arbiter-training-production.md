# 005 Open discovery, a claim arbiter, training licences, production readiness

Status: draft for review, 2026-12-05 00:05 KST. Builds on 004 (v2 at `/v2/`). The v1 demo is not touched.

## Why

004 left four things open: the agent reads only from a fixed trust list; a refuted claim has nobody to rule
on it; training is not paid for; and money is test money. This design closes the first three with working
code and prepares the fourth up to the point where real money would move.

## Ground rules (from 004, unchanged)

The v1 demo is not touched. Nothing moves money without a person. Every new mechanism stays checkable by
either side. New behaviour is opt-in where it changes cost or trust. v3 of the contract is deployed to HSK
Chain testnet as a new ledger and replaces the v2 ledger behind `/v2/` (v2 runs on the HSP simulator and
holds no real payments).

## A. Contract changes (FootnoteLedger v3)

### A1. Claim arbiter

Constructor gains `arbiter` (address, immutable; zero means no arbitration) and `escalationFee` (wei,
immutable). New claim statuses: `Escalated` (5), `Upheld` (6), `Dismissed` (7).

- `escalateClaim(claimId)` payable: only the claimant (or the source's current owner or payTo), only for a
  `Refuted` claim, within `ESCALATION_WINDOW` (7 days) of the refutation, `msg.value == escalationFee`,
  and only when `arbiter != 0`. Status `Escalated`.
- `ruleClaim(claimId, uint32[] upheldIndexes, string reason)`: only the arbiter, only an `Escalated` claim.
  `upheldIndexes` must be a strictly ascending subset of the claim's indexes. Empty: `Dismissed`, the fee
  goes to the payer (for the gas it spent answering). Non-empty: `Upheld`; each upheld index that is still not
  cited for (payer, answer, source) is marked cited and charged at the claim's stored price (an index cited in
  the meantime is skipped, not charged twice); the fee is refunded to the claimant.
- No further transitions after a ruling. Events carry claim id, indexes, amount and reason.

The arbiter can only add to the payer's tab what the claimant asked for, at the price stored when it was
filed, and only after the payer refuted. It cannot move tokens other than the escalation fee.

### A2. Training licence

`Source.pricePerTrain` (uint64, 0 = not licensed for training). `registerSource` and `updateSource` take it.
`recordTraining(sourceId, receiptsRoot, passages, expectedTrainPrice, expectedVersion, uri)` mirrors
`recordReads` (same leaf rule, `AlreadyRecorded` on a repeated root, refuses when the price is 0) and adds to
`Tab.trained`. Training fees are part of `due` and paid through the same HSP flow.

### A3. Root history

`versionRoot(sourceId, version)`: the content root a source had at each version (stored on register and on
every root change), so a ruling or an audit about an old claim proves passages against the right root.

## B. Access receipts carry a usage

The EIP-712 receipt gains `usage` (uint8: 0 = read to answer, 1 = ingest for training); `readPrice` is
renamed `price` and means the price per passage for that usage. A publisher serves a usage-1 receipt only if
its training price on the ledger is non-zero and equals the signed price. Usage-0 receipts behave as in 004.

## C. Training ingestion

What can be paid for honestly is ingestion, not influence: a model's answer cannot be traced back to one
training passage, but what a trainer took can be (design 004 ground: either side can check it).

- `npm run train:ingest -- --source <slug> [--max N]`: a trainer (the payer key in the demo) signs usage-1
  receipts for passages in batches, fetches them with proofs, writes a dataset manifest
  `var/training/<sourceId>.jsonl` (index, textHash, receipt digest, licence terms) next to the text, and
  queues the fees. The queue is flushed with `recordTraining` (same pending-root rules as reads).
- The publisher's agent serves its terms in a machine-readable licence, `GET /pub/:slug/license.xml`, using
  the RSL 1.0 vocabulary (`ai-train` permitted, paid per passage, the ledger as where payment is recorded),
  and checks training records against its stored receipts at `GET /pub/:slug/training` (as `/reads`).
- Spending: `PAYER_MAX_TRAIN_PRICE` (default 10000) and `PAYER_MAX_TRAIN_SPEND` per run (default 200000).

## D. Open discovery

Opt-in with `PAYER_OPEN_DISCOVERY=1`. The trust list stays; open sources are added to it only for reading.

- Candidates: active sources on the ledger, not on the trust list or the local block list, with bond at least
  `PAYER_OPEN_MIN_BOND` (default the ledger's minimum), registered at least `PAYER_OPEN_MIN_AGE_S` ago
  (default 3600, from the `SourceRegistered` event's block time), prices within the agent's ceilings.
- Ownership: the source's terms name a `site`; `<site>/.well-known/footnote.json` must list the source id with
  its on-chain owner. This ties a website the writer controls to the key that registered the source.
- Every request to an open source goes through the safe fetcher (public addresses only, no redirects, 5 s,
  256 KB; POST added), at most `PAYER_OPEN_MAX` (default 3) open sources per question, passages capped at 600
  characters, and they are marked "unvetted" in the prompt and on the receipt.
- Citations of open sources are recorded on the ledger like any other (the agent owes them). Paying an open
  source needs a person to admit it first: `POST /api/sources/:id/admit` (operator) pins its current owner
  into a local admitted list, which the trust list includes; in real mode the operator code changes and must
  be confirmed again, as today. `POST /api/sources/:id/block` (operator) stops reading it.
- The Publishers page lists open sources found, with Admit and Block.

## E. Arbiter agent

`src/arbiter/server.ts`, its own key (`ARBITER_KEY`, the contract's arbiter), its own service. Every minute,
and on `POST /arbiter/run`, it rules every `Escalated` claim, deterministically, and publishes the full record
at `GET /arbiter/rulings/:claimId` so anyone can re-run it:

1. Fetch the claim's evidence from `evidenceUri` (safe fetcher). The publisher now writes, when filing, an
   evidence file at `/pub/:slug/claims/<answerId>.json`: the answer as published (question, sentences,
   createdAt, payer, signature) and each claimed passage with text, kind and proof.
2. The answer id recomputed from the evidence (with this chain and ledger) must equal the claim's, and the
   payer's signature over it must hold. Otherwise: dismissed.
3. Each passage must prove against `versionRoot(source, claim.version)`.
4. The answer must use the passage (`reproduces`, or `usesRow` with the question for data rows).
5. The passage must not be recorded for that answer by the payer: not `isCited`, and not in any verified batch
   of that payer for that source (batch files fetched safely and checked against the batch roots).
6. Upheld indexes: those passing 3 to 5. None: dismissed.

No model is used: the ruling repeats the publisher's deterministic audit rule, so it can be checked. Paraphrase
findings are never ruled on.

Publisher side: filing writes the evidence file; `POST /pub/:slug/claims/:id/escalate` (publisher operator
token) escalates a refuted claim and pays the fee. Payer side: the Settlements page shows escalated and ruled
claims with the ruling's link.

## F. Production readiness (real USDC)

HSP's agent payment server is QA only (testnets). Real USDC goes through HashKey Merchant production, which
needs merchant onboarding (organisation, ES256K key pair, email verification, app key and secret) that only the
team can do. This design therefore stops before money moves:

- `HSP_ENV=production` profile: refuses to start unless the ledger is on chain 177, `OPERATOR_TOKEN` and the
  operator confirmation are set, the gateway URL is set explicitly, spending caps are at most $5 a day and $1
  a payment unless raised explicitly; the web app shows a "real money" banner.
- `npm run prod:check`: read-only preflight that prints PASS or FAIL for each: gateway reachable and its tools
  match the recorded schemas; its chain config lists an EIP-3009 USDC with 6 decimals; ledger reachable on 177
  with the sources registered and owners pinned; payer USDC balance on the settlement chain and HSK for gas on
  177; settlement chain RPC configured; caps; operator code. It sends nothing.
- `docs/production.md`: the steps the team takes (onboarding, keys, funding, switching), with what is checked
  at each.

## Not in this design

Paying per model output for training (not attributable), slashing bonds, multiple arbiters or appeals, a
merchant REST adapter (needs credentials to build and test against).

## Tests

Foundry: escalate permissions, window, fee; ruling subset rules, skip already cited, fee to the right side;
training record like reads; version roots. TypeScript e2e on anvil (own ports): open discovery with a stranger
source (ownership file, bond, age, limits, admit, block, unvetted label); usage-1 receipts and the training flow
end to end with the publisher's check; claim filed, refuted, escalated, ruled by the arbiter agent (upheld and
dismissed cases); prod:check against a local setup reports FAIL items without sending anything.

## Changes after review round 1

The fresh review ([reviews/005-round1.md](reviews/005-round1.md)) returned GO WITH CHANGES. Decisions, by its numbers:

1. **Rulings are receipt-backed.** An index is upheld only if the evidence holds a usage-0 receipt signed by the payer for
   this source that names the index, whose `contentRoot` is the root the passage proves against, and whose `issuedAt` is
   at most 60 s after the answer's `createdAt`. An index is dismissed if every sentence that carries its wording also
   carries a citation the ledger shows recorded for that answer (the sentence is already paid for, by any source). The
   publisher files by the same rule.
2. **Ruling price.** `ruleClaim(claimId, indexes, price, rulingHash, reason)` with `price <= claim.price`; the arbiter
   sets it to the citation price in effect at the receipt's `issuedAt`, read from the source's events, and records it.
3. **Batch defence.** The payer's refutation names its batches (`batch:<id>` entries in the reason). The arbiter checks
   each with the on-chain `verifyBatchCitation`; a batch file it cannot fetch is retried until the deadline and is never
   read as "not recorded". The contract enforces a minimum delay between escalation and ruling (`rulingDelay`,
   immutable: 48 h by default, shorter on the testnet demo).
4. **Claim lifecycle on-chain.** An open claim unanswered for 7 days can be escalated; the payer may still accept an
   escalated claim (fee refunded). Once a claim for (payer, answer, source) is refuted, ruled or expired, no new claim
   for that triple can be filed (a withdrawn one can be re-filed). The claim stores `escalator`, `refutedAt`,
   `escalatedAt`, `ruledAt`, `evidenceHash`, `rulingHash`. Fees are credited and withdrawn (`withdrawCredit`), never
   pushed. `expireEscalation` after 14 days without a ruling refunds the fee and is final. If every upheld index was
   recorded after filing, the outcome is `Mooted` (nothing charged, fee refunded). `ruleClaim` emits
   `CitationsRecorded`. Indexes must be ascending at filing; reasons are capped at 280 bytes. The contract must stay
   under the EIP-170 size limit.
5. **Payer agent.** `recordedFor` knows rulings; an upheld ruling drops queued and held entries it covers.
6. **Re-runnable, labelled rulings.** The ruling record holds the block number it read at, the code commit
   (`ARBITER_CODE_REF`) and the hash of every input; its hash goes on-chain. `evidenceHash` is committed at filing.
   Fetch failures are retried. `/arbiter/run` needs the arbiter's operator token; a sent ruling is not sent twice. The
   arbiter is labelled as the team's own, pays its own gas (the fee covers it), and automatic rulings are off unless
   `ARBITER_AUTO=1`, which production refuses.
7. **Safe fetcher** connects only to the address it checked (no second DNS lookup), supports POST with a body cap, and
   open sources are fetched over https only (tests may allow named http hosts explicitly).
8. **Links.** Every publisher-supplied link is kept and rendered only if it is http(s). A hostile open-source e2e test.
9. **Ownership.** `site` is a bare https origin; the file is `<origin>/.well-known/footnote.json`, schema
   `{ "footnote": 1, "sources": [{ "sourceId", "owner" }] }`; every document URL must be on that origin. The UI shows the
   proven origin as the identity. Re-checked at admit and every 24 h. Block by source id, owner or origin.
   Path-scoped platforms (velog, medium, tistory subpaths) cannot join through open discovery in 005.
10. **Discovery bounds.** Discovery runs in the background (every 10 minutes, at most 50 candidates, cached). A question
    reaches at most 3 open sources: those with the largest bond, ties by older registration. The answer page says that
    open sources received the question. Open sources must have `pricePerRead == 0`. Open passages whose text duplicates
    a trusted passage are dropped.
11. **Admit.** The admitted list is part of every trust-list path, pinning owner, payTo and origin. An admitted payee is
    confirmed on its own (the operator's admit is the confirmation, kept with a code over merchant name, payer and that
    payee); a change to it stops only that payee. The operator code over the configured trust list is unchanged.
12. **Training receipts.** Receipts store their usage. Unpaid sets, daily limits and retention are per usage; a usage-1
    receipt is kept until a training record covers it (capped). Reads and training records reject each other's
    digests; the contract keeps `trainRootUsed` and emits `TrainingRecorded`; training is recorded only at the signed
    price.
13. **Trainer** goes through the payer server's API (`POST /api/train/ingest`, operator), so one process holds the key
    and the queue; it takes a source id.
14. **Licence.** A training record proves which passages a key ingested under which terms, and that it paid for them;
    it does not prove what a model learned or limits what it later outputs (answers still pay per citation). Usage-1
    receipts are not evidence for claims. `license.xml` follows the RSL 1.0 text as published; crawlers find it from
    the terms (`licenseUrl`) and an HTTP `Link: rel="license"` header. Only sample publishers set a training price.
15. **Production.** prod:check fails until the team states that HashKey confirmed a production agent payment server
    (`HSP_PRODUCTION_CONFIRMED=yes`), requires an https public URL, pins USDC per settlement chain
    (`HSP_USDC_<chainId>`), requires batch mode, refuses open discovery, training, automatic rulings and sample
    publishers unless explicitly allowed. v3 on chain 177 is not deployed (real gas); the steps are in
    docs/production.md.
16. **Migration.** v3 starts from a fresh state directory and its own path (`/v3/`); `/v2/` stays as it is through the
    14:00 demo.
