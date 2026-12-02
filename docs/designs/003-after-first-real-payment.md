# 003 After the first real payment: depth, audit from the ledger, release, result page, publishing only what is paid

Status: implemented (2026-12-02). Reviews: [code, sections 1 to 5](reviews/003-code-review.md), [code, section 6](reviews/003-publish-review.md).

## Background

On 2026-12-02 the first payments went through the real HSP QA gateway (see the status note in the README). With
the real reply shapes known, and with the open points left by the two code reviews
([001 second pass](reviews/001-recheck.md), [002](reviews/002-code-review.md)), four changes were made. Terms
are those of designs [001](001-real-hsp-and-approval.md) and [002](002-access-receipts.md).

## 1. What the real gateway returns is now required

In real mode (`HSP_MODE=real`), prepare refuses when `get_order` carries no `payment_request_id` or
`merchant_name`, or when `prepare_payment` does not echo `pay_to`, `payer` and `payment_request_id`. Before the
first real replies these comparisons were skipped when a field was missing (shown as "skipped" on the review
card), because the shapes were unknown. On the simulator the old behaviour stays, so older fixtures still work.

## 2. Depth before acting

The gateway treats `payment-included` as not final ("in a block, waiting for safe confirmation"). The agents no
longer act on a transfer that is merely in a block when talking to the real gateway:

- `transferIn(reader, tx, token, from, to, minValue, minConfirmations = 1)` returns `undefined` (meaning "wait")
  until the transaction's block is `minConfirmations` deep, counting its own block as 1; the head is read
  without the client's cache.
- The payer uses `PAYER_MIN_CONFIRMATIONS` (default 2 in real mode, 1 on the simulator) before it moves an
  intent to `included` and reports the payment; while waiting the note says so.
- The publisher uses `PUBLISHER_MIN_CONFIRMATIONS` (same defaults) before it confirms or rejects; until then it
  answers pending. Rejection still needs a mined transaction with no transfer at all.

The gateway's own status keeps being collected after that (`followGateway`) and is shown next to ours: at most
every 30 s per payment, for at most an hour, and no more after a final status or three refusals. The QA gateway
answers error 30001 for a payment some fifteen minutes after reporting it `payment-safe`; the last status and
the time of the first refusal are kept. Both depths are whole numbers of at least 1 (`envInt`); anything else
is a configuration error.

## 3. The audit no longer takes the caller's word

`POST /pub/:slug/audit` accepts `{ answer: { question, sentences: [{ text, cites: [{ pid, quote }] }], createdAt } }`.
The publisher

1. recomputes the answer id with `answerIdOf` (`src/shared/answer-id.ts`), the same function the payer uses
   when it records citations: `keccak256(JSON.stringify({ q, sentences, createdAt }))` with keys in that order;
2. reads `answerPayer(answerId)` from the ledger: the address that recorded citations under that id, if any;
3. finds its passages that the answer reproduces (as before), and for each reads
   `cited(answerId, sourceId, index)` from the ledger;
4. looks up receipts of that ledger payer for each reproduced passage's text.

The reply gains `basis: "ledger"`, `answerId` and `payer` (null when nothing was recorded under the id).
`recorded` and `payer` in the request are ignored in this form. The earlier form (`answerText` plus the
caller's `recorded` list) is still accepted and answers `basis: "caller"`; the payer uses it only for answers
recorded before the id had one written form.

The answer text is capped at 20,000 characters, at most 64 reproduced passages are looked up (eight at a time),
and a ledger read failure is a 503. The payer's audit result marks a publisher whose answer id or ledger payer
differs from the answer's own.

The ledger gives an answer id to whoever records under it first. Before recording, the payer reads
`answerPayer(id)` and, if another address holds the id, moves `createdAt` forward a millisecond at a time (up to
three times) until the id is free or its own. A stranger who wins that race for a particular answer can still
make its records fail; closing that needs citations keyed by payer and id on the ledger.

Limits: `cited` is keyed by passage index at the content version of the time. After a publisher re-registers
changed content, an audit of an older answer can compare against shifted indexes; receipts are matched by
text hash and are not affected. At most 60 sentences of 4000 characters each.

## 4. Release of a payment the publisher does not confirm

A payment in `reported` used to block every later payment to that publisher until the publisher decided, with
no way out if its agent was down. `releaseIntent(id)` (`POST /api/settle/release`, operator only):

- only in `reported`, only while the ledger still shows the settlement as reported (confirmed is recorded,
  rejected becomes a dispute), and only after the publisher has had `PAYER_RELEASE_WAIT_S` (600) since the
  ledger's own report time;
- sets `released`; `isBlocking` is false for a released `reported` intent, so a new payment can be prepared;
- the ledger has already taken the reported amount off what is owed (`due - reported`), so the new payment
  cannot include it;
- the released intent keeps being advanced by the sweeper (its publisher is asked every five minutes): it
  becomes `confirmed` when the publisher confirms, and `disputed` (which blocks again) if the publisher rejects;
- because a rejection puts the amount back into what is owed, every released payment to a source is read from
  the ledger before a new payment to that source is prepared or approved; a rejected one is turned into a
  dispute there and then, and the request is refused.

Not covered: an intent stuck in `included` because the ledger refuses the report. Releasing it would let the
debt be paid a second time, so it stays blocking; the ledger's reason (for example `ExceedsDue()`) is now
written on the intent.

## 5. Result page

`#/p/<intent id>` shows one payment in the form the organisers' guide asks for (payment status, team,
attribution verified, network, raw authorization amount, recipient, payer, transaction hash), each value as the
gateway returned it or "unavailable", followed by the ledger side (report, publisher's decision).

## 6. Publish only what is paid for

Running the audit over the answers on the live site showed two faults.

- The audit almost never found anything. It looked for a passage word for word, or for a sentence sharing 85%
  of its tokens with a passage in both directions; the model changes an ending or a word, and the match was
  lost. Answers that plainly repeated a passage were reported as reproducing nothing.
- When a citation failed the support check, the sentence was still published, marked "not charged". The
  publisher's text was used and not paid for.

Both sides now use one function, `reproduces(passage, sentences)` in `src/shared/text.ts`. Texts are compared
after `strip`: NFKC folding, lower case, everything but letters and digits removed. The answer's sentences are
joined, so a passage split over two sentences is found. A passage counts as repeated when

- it appears word for word, or
- common runs of at least eight characters cover at least 60% of it, or
- at least twenty consecutive characters of it appear.

Passages under 20 characters (12 after `strip`) are not looked for. A changed ending or a swapped word still
counts; the same idea in other words does not, and neither does sharing a few terms. (The first version counted
shared character trigrams as a bag; a reviewer showed a short passage matching a sentence that merely used the
same terms, see [the review](reviews/003-publish-review.md).)

Before publishing, `publishable(draft, checked, served)` in `src/payer/verify.ts` decides what of the draft is
published. `served` is every passage the agent received for the question, not only the ones shown to the model.

- A sentence that names citations of which none passed all three checks is left out. A citation without a
  quote is kept in the draft so that it fails, instead of disappearing.
- If the remaining sentences together repeat a served passage that is not being paid for, every sentence that
  shares wording with that passage (a common run of eight characters) is left out; if the passage only shows
  across a sentence boundary, the sentence carrying most of it. A passage is identified by its text. This is
  applied until nothing changes, because leaving a sentence out can remove a payment.
- A kept sentence carries only the citations that held up, matched by passage and quote; citations are
  renumbered.

The answer id is computed from the published sentences. For each left-out sentence the answer record keeps the
reason and, per citation, which passage and how the checks went (`leftOut: [{ text?, reason, citations }]`); the
sentence itself only if it shares no wording with any served passage, and never a passage's text. If nothing is
left, the answer says that no supported answer could be written.

Recording on the ledger is retried once at the terms the ledger has by then (a raised price only up to
`PAYER_MAX_PRICE_PER_CITATION`, default 0.05 USD). A footnote says "paid citation" only when its record is on
the ledger.

The publisher's audit asks the same question of the same input. So an answer the agent publishes comes back
from an audit with every repeated passage recorded, as far as passages the agent was served are concerned and
unless recording failed twice. The agent cannot check text it never fetched. Answers published before this
change can be flagged: one on the live site now is (three passages repeated, two recorded).

## Testing

`test/e2e-local.test.ts`: a transfer one and two blocks deep is not acted on with a depth of three, the third
block moves it; a payment the publisher does not confirm blocks, cannot be released early, can be released
after the wait, lets the next debt be paid without including the reported amount, and is confirmed later; the
audit arrives at the payer's answer id, reads payer and recorded passages from the ledger, and for the same
sentences under another time reports them unrecorded whatever list the caller sends; the sweeper alone carries
a submitted payment to `confirmed`; the 121st passage request from one address is refused; content that is not
the registered version is not served and the payer signs nothing new for it; two confirmation requests at once
send one transaction.

`test/verify.test.ts`: `reproduces` on Korean and English pairs (changed ending, swapped word, spacing, one
clause inside framing, a passage split over two sentences, a sentence from the middle of a long passage,
zero-width and full-width characters; other words, the same topic, and a short passage sharing only terms do
not match; the 19 and 20 character floors); `publishable` on a draft with a paid sentence, a failed citation, an
uncited copy, a cited sentence that copies another passage, and a case that needs a second pass.
`test/e2e-local.test.ts`: such a draft goes through `ask`; the publishers then audit the published answer and
find everything repeated recorded, and audit the left-out copy and flag it.
