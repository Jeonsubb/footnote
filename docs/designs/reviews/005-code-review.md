# 005 code review (2026-12-05)

Zero-context reviewer ("Goldfish"). Read: design 005 with "Changes after review round 1", `reviews/005-round1.md`, and the
implementation commit `8be53d8`. While I was reviewing, `5f11eb0` (v3 side deployment: one-process service, open-registration
sample publisher, nginx paths) landed on top. I read it too because it is what would be deployed. Line numbers refer to HEAD
`5f11eb0`. Nothing was deployed and no network was called.

What I ran:
- `npx tsc --noEmit`: clean.
- `forge test`: 55/55 pass. `forge build --sizes`: FootnoteLedger runtime is 22,771 B, 1,805 B under EIP-170.
- `npm test` at HEAD: **49 of 154 fail**, all with "missing setting PUB7_KEY" (see 11).
- The same suite on a clean export of `8be53d8`: 154/154 pass.

Severity: high = money or records can be wrong, or a secret leaks; medium = a stated property does not hold;
low = cleanup.

## Findings

### High

**1. (high) The claimant writes the "already paid" defence, so it can leave it out.** `arbiter/rule.ts:161-162`,
`arbiter/evidence.ts:65,184-185`, `publisher/server.ts:626`, `shared/answer-id.ts:15`.
The arbiter treats a sentence as paid only through `evidence.answerCitations`, and the publisher writes that list into
its own evidence file. The signed answer cannot be used to check the list, because each signed cite holds only a
positional `pid` ("P3") and a quote, with no source or index. So a publisher drops the entry for the other source that
the sentence cites and recorded, every carrying sentence then looks unpaid, and the index is upheld. The payer pays for
one sentence twice, which decision 1 was meant to prevent.

Concrete case: an open mirror copies a trusted passage. The payer signs a receipt and is served the copy, then drops it
as a duplicate (`payer/agent.ts:224-225`, after the receipt exists). The answer cites and records the trusted source.
The mirror files with an empty `answerCitations` list and the claim is upheld.

Fix: put `(sourceId, index, textHash)` into every cite covered by `answerIdOf`. The arbiter then ignores the evidence's
`answerCitations` and works out paid sentences from the signed answer plus the ledger (isCited, or a defended batch,
see 2). A recorded cite should count for passage p only if its signed quote shares p's wording. Otherwise a payer
could pad every sentence with a cheap self-citation and block every ruling. Add an e2e test where evidence that omits
citations is dismissed.

**2. (high) A payer can make every escalation expire by naming a batch the arbiter cannot fetch.** `arbiter/rule.ts:130-139`,
`payer/batch.ts:156`.
Any `batch:<id>` in the refutation that belongs to the payer qualifies. It can be for any source, because `:132` does not
compare `b.sourceId`. If its file cannot be fetched, the arbiter throws `RetryLater` on every run until the 14-day
deadline. `expireEscalation` is final and the triple stays closed. An honest payer causes the same result by default:
`PAYER_PUBLIC_URL` falls back to loopback, which the arbiter's fetcher refuses.

Fix: move the batch defence on-chain. Add `defendClaim(claimId, batchId, index, textHash, leafProof)`, callable by the
payer while the claim is Refuted or Escalated, which checks `verifyBatchCitation` and marks the index cited (no charge).
The arbiter then needs no payer-hosted file, and `_upheld` skips the index. At a minimum: accept only batches of
`c.sourceId`, and treat a payer file still unreachable after `rulingDelay` as no defence, the same way `:93` treats
missing evidence.

**3. (high) Double charge for a batch that the refutation did not name.** `arbiter/rule.ts:130`, `payer/claims.ts:166-172`,
`payer/batch.ts:216-217`, `FootnoteLedger.sol:754-768`.
`_upheld` skips only `_cited`, and batches never set `_cited`. The arbiter looks only at batches named in the
refutation. Three cases slip through:
- A citation held in the queue because the publisher raised its price is in no batch when the payer refutes, and
  `refuteClaimFor` does not flush first, although accept does. The publisher then lowers the price during the 48 h
  delay, the flusher writes the batch, and the arbiter upholds the same index. `syncRulings` drops queued entries only
  if the ruling comes first.
- A claim escalated from Open has no refutation, so the arbiter sees no batches at all.
- A batch older than the publisher's 200-batch scan (`publisher/server.ts:105`) is missed in the same way.

Fix: the on-chain defence from 2. In addition:
- When a claim is filed, the agent flushes or holds entries for that (answer, source) and defends them.
- `refuteClaimFor` flushes before refuting and names the resulting batch.
- The arbiter also counts every `CitationBatchRecorded(payer, source)` recorded before the ruling.

**4. (high) The operator token and an SSRF reach admitted strangers.** `payer/agent.ts:404-417`, `payer/settle.ts:311,662`.
`auditAnswer` loops over every trusted *and admitted* source. It POSTs to `${p.base}/audit` with the plain `fetchJson`,
which follows redirects, waits up to 120 s, has no size cap and does no address check. With `claim: true` it also sends
the payer's `OPERATOR_TOKEN` as `x-operator-token`. That token admits sources, accepts claims, ingests training and
approves payments, and in `serve-all` it also runs the arbiter and the publishers. So an admitted stranger can admit
itself further or approve its own payouts.

Without `claim`, any visitor can start an audit (only rate-limited). The stranger can answer with a 302 to
`169.254.169.254` (the demo host is on AWS), and the JSON reply is spread into our response (`...r`). The settlement
calls `/invoice` and `/confirm` also use the plain client. All of this diverges from decision 7 ("every request to an
open source goes through the safe fetcher").

Fix:
- Send every request to an admitted or open source through `pubGet`/`pubPost`.
- Never send the payer's token to a source outside the configured list. A publisher-claim audit should use the
  publisher's own token from its own config.
- Copy only known fields from the audit reply.

### Medium

**5. (medium) Rulings cannot be re-run from their record, and a resend replaces the record.** `arbiter/rule.ts:61,113-116,156,170`,
`arbiter/server.ts:111-127`. `readAtBlock` is recorded, but every read uses `latest`. Once a claim is upheld, a re-run sees
`isCited` and says "dismissed". The per-index ledger facts (isCited, version roots, priceAt) are not in the record either.
A `ruleClaim` that broadcasts but is not mined within 90 s is stored as "failed". The next run rules again and gets a new
block and time, hence a new hash, and overwrites the published record. If the first tx then mines, its on-chain
`rulingHash` points to a record that is no longer served. Fix: read every fact at `readAtBlock` (`blockNumber`/`toBlock`)
and copy the facts into the record. Keep every record that was sent, keyed by hash. Before ruling again, check the
claim's status and the pending tx, and resend the same record.

**6. (medium) A passage copied from a public answer can be planted and upheld.** `arbiter/evidence.ts:28,171`, `arbiter/rule.ts:112-118`.
A receipt may come up to 60 s after `createdAt`, and the passage may prove against any version, including one registered
after the answer. Answers are public. Within those 60 s a publisher can register a version that contains a sentence of
the answer, ask the payer a question through the public `/api/ask`, and return that index from its own search, so the
payer signs a receipt for it. This pays off whenever the sentence is unpaid (its citation failed to record), or together
with 1. Fix: require that the proving version was registered (by block time) before `createdAt`, and cut the window to a
few seconds of clock skew.

**7. (medium) An open source's citation price is not re-checked after discovery.** `payer/agent.ts:56-66,294`, `payer/batch.ts:216`.
`openRefs` re-reads the source but checks only that it is active, its owner and `pricePerRead`. The ceiling on
`pricePerCitation` was checked by discovery, up to 24 h earlier. A found source can raise its price, and then:
- "each" mode records at the fresh price;
- the batch flush writes at the queued price with no ceiling;
- a ruling charges `priceAt(receipt)`.

The result is an uncapped debt on the ledger. Fix: in `openRefs`, and at record and flush time for every source, skip
any price above `PAYER_MAX_PRICE_PER_CITATION`.

**8. (medium) The 24 h ownership re-check never touches the admitted list.** `payer/discovery.ts:150-161`, `shared/trust.ts:84-91`,
`payer/settle.ts` (`assertAdmittedPayee`). A failed re-check is written only to `open-sources.json`. `admitted.json`,
which `trustList()` and settlement read, does not change. So a source whose site has withdrawn its ownership file is
still read and paid, although decision 9 says sources are re-checked every 24 h. Fix: a failed re-check of an admitted
source suspends it in `trustList` and `assertAdmittedPayee` until the operator admits it again.

**9. (medium) One slow server can stall the arbiter.** `arbiter/fetch.ts:38`, `arbiter/server.ts:89-135`. `timeout` on
`http.request` is an idle timeout. A server that sends a byte every few seconds keeps `fetchExactText` open for hours
(the cap is 1 MB). `runOnce` handles claims one after another, so every escalation queued behind that fetch can pass its
deadline. Either side controls such a URL: the evidence URL or a batch URL. Fix: a total deadline (as in
`safefetch.ts:138`), a time budget per claim, and one claim's fetch must not block the others.

**10. (medium) The production profile is opt-in, and two of its stated checks are missing.** `shared/production.ts:7,33`,
`payer/settle.ts:338-343`, `arbiter/server.ts:187-193`.
- Only `HSP_ENV=production` turns the profile on. With `HSP_MODE=real`, chain 177 or a mainnet `HSP_CHAIN_ID`, and
  `HSP_ENV` unset, there is no $5/$1 cap, no https requirement and no USDC pin.
- `HSP_USDC_<chain>` only has to be set. At payment time the token is whatever the order and the gateway list
  (`settle.ts:339`), and it is never compared with the pin.
- Training is not refused (decision 15).
- The arbiter's own entry point does not assert the profile.

Fix: make `isProduction()` true for `HSP_ENV=production`, or for real mode together with chain 177, a non-testnet
settlement chain or a non-QA gateway. Compare `token.address` with the pin in `prepareSettlement`. Add a training
refusal unless `PROD_ALLOW_TRAINING=yes`. Call `assertProductionProfile` in `arbiter/server.ts`.

**11. (medium) HEAD fails its own tests.** `test/e2e-local.test.ts:30`, `test/e2e-004.test.ts:36`, `test/e2e-005-payer.test.ts:90`,
`scripts/keys.ts:6`. `5f11eb0` added the open-sample publisher, whose key is `PUB7_KEY`. The e2e setups register every
`PUBLISHERS` entry but generate and fund keys only up to `PUB6`, so 49 of 154 tests fail. With a random `PUB7_KEY` the
key is unfunded and the same tests still fail. Fix: generate and fund `PUB7_KEY` in the tests and in `keys.ts`, or skip
open publishers when tests register sources. Deploy only after a green run.

### Low

12. The escalation fee never pays the arbiter (`FootnoteLedger.sol:737-743`): it goes to the payer on Dismissed and back to
    the escalator otherwise. Decision 6 says "the fee covers" the arbiter's gas. Either say who pays the gas or send part
    of the fee to the arbiter.
13. Contract details:
    - The constructor accepts `rulingDelay >= RULING_DEADLINE`, which makes every ruling impossible (`.sol:262`).
    - `ruleClaim`'s `CitationsRecorded` carries `c.version` although the upheld passage may prove against another
      version (`:807`).
    - `acceptClaim` reverts outright if any one index was cited in the meantime (`:660-662`), so the payer cannot
      accept the rest.
14. Safe fetcher:
    - `isPrivateAddress` lets through 6to4 `2002::/16` and Teredo `2001::/32`, which embed IPv4 (`safefetch.ts:164`).
    - `openFetchOptions` reuses the http allow-list as the private-address allow-list (`discovery.ts:59`).
    - An `ARBITER_FETCH_ALLOW_HOSTS` entry without a port allows every port on that host (`fetch.ts:26`).
    - The DNS-rebinding pin itself is correct: one lookup, connect to the checked address, SNI kept.
15. Training:
    - The 10,000 untrained-receipt cap is shared by all payers (`publisher/server.ts:305`), so throwaway keys that never
      pay can lock out every trainer. Cap it per payer.
    - Defaults differ from the design: `PAYER_MAX_TRAIN_PRICE` is 20,000 (design: 10,000, `agent.ts:463`, `batch.ts:73`)
      and `PAYER_MAX_TRAIN_SPEND` is 400,000 (design: 200,000, `agent.ts:464`).
    - Usage separation holds otherwise: separate digests, separate root maps, separate daily limits, and nothing is
      recorded above the signed price.
16. The filer and the arbiter apply different rules. The publisher counts 40 citations plus quotes of its own passages
    (`publisher/server.ts:588-603`); the arbiter counts 60 and only `answerCitations` (`rule.ts:162`). Also, evidence is
    written before `fileClaim` (`:644`), so two concurrent claim audits overwrite it and the mined hash no longer matches.
17. The arbiter scans only the latest 500 claims (`server.ts:80`) and 64 versions (`rule.ts:114`). `ESCALATION_WINDOW_S`
    (`rule.ts:17`) is really the 14-day ruling deadline.
18. Web: no XSS found. Publisher links go through `extLink`, which keeps http(s) only. Ids are encoded, origins are shown in
    punycode, and the Admit dialog shows owner, payTo and origin. One gap: `extLink` resolves a relative URL against the
    app's own origin (`app.js:18`), so a publisher URL like `/api/...` becomes a same-origin link. Require absolute URLs.
19. Side deployment (`5f11eb0`): payer, publishers and arbiter run in one process. One `OPERATOR_TOKEN` serves all three
    (`arbiter/server.ts:149`, `publisher/server.ts:872`). The demo is served over http on port 80 (open-sample site
    `http://43.200.46.88`), so the token travels in clear. That is acceptable on testnet only with a throwaway token.
20. Prompt injection: answer and judge prompts fence passages behind a random boundary (`generate.ts:22-30`, `verify.ts:13`),
    and open sources are labelled "(unvetted)" by their origin. I found no new hole. Residual risk: an open passage can
    still steer how a sentence is worded.

## What holds up

- Arbiter limits: the arbiter can charge only claimed indexes, at no more than the claim's price, and skips any index
  cited in the meantime.
- Contract mechanics:
  - Fees are credited and withdrawn (pull, CEI), with no reentrancy path.
  - Claim triples close for good.
  - The contract fits under EIP-170 after `via_ir`.
- Receipt rules: rulings need a payer-signed usage-0 receipt, recomputed digest and all; usage-1 receipts are never
  evidence.
- Open discovery:
  - It never pays a source that has not been admitted.
  - Each admitted payee has its own code, so one change stops only that payee.
  - Ownership requires a bare origin at the root, and every document URL must be on that origin.

## Verdict

**Ship after fixing the highs** (and get `npm test` green at HEAD, finding 11). Findings 1-3 mean decisions 1 and 3 do not
yet hold: the arbiter can charge a payer twice, and the payer can stop any ruling. Finding 4 leaks the operator token to
the first admitted stranger. If the side deployment has to go up before these are fixed, set `ARBITER_AUTO` off, escalate
nothing, admit no source outside the team, and use a throwaway operator token.

## What was changed because of this review (2026-12-05 02:10)

| Finding | Change |
|---|---|
| H1 | Each published citation names its passage (source id, index) inside the signed answer id. The arbiter decides "already paid" only from those signed citations; the claimant's list is not used. The publisher's evidence is built from them too. |
| H2 | An unreachable batch file is retried while there is time; in the last hour before the escalation's deadline it counts as not shown (serving it is the payer's job), so a payer cannot make every escalation expire. |
| H3 | The arbiter looks at every batch of the payer for the sources the answer cites (the 500 most recent batches), named in the refutation or not. |
| H4 | Audits, invoices and confirmations reach open or admitted sources only through the safe fetcher, and the operator token is never sent to them. |
| M5 | A ruling that was sent before is resent with the same published record, so the hash on the ledger always points at what was published. Facts are still read at the latest block; the record names that block. |
| M6 | A receipt counts only if it was signed at most 5 s after the answer was written, and only roots the source had registered by then are accepted. |
| M7 | Open and admitted sources are read only while their citation price is within the agent's ceiling and reading is free. |
| M8 | An admitted source whose 24-hour re-check fails is taken off the admitted list. |
| M9 | The arbiter's fetches have a whole-request deadline. |
| M10 | Production is assumed on chain 177 with the real gateway even without HSP_ENV; a payment's token must be the pinned USDC; training ingestion is refused in production unless allowed; the arbiter's entry points check the profile. |
| M11 | The test setups create and fund the seventh publisher key. |

Low findings are left as they are. Tests after the fixes: 154 TypeScript, 55 Foundry.
