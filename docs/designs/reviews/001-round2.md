# 001 review, round 2 (2026-12-02)

One zero-context reviewer read the revised `001-real-hsp-and-approval.md`. Verdict: **NO-GO**, "spec gaps fixable
in the document; nothing needs a redesign". All findings were adopted; the document and the code now say:

| # | Finding | Severity | Decision |
|---|---|---|---|
| 1 | Two concurrent prepares create two `review` intents with different nonces; approving both gives the gateway two live authorizations for one debt. | high | Prepare runs under a per-source lock. Approve fails if a sibling intent is blocking and expires sibling `review` intents. |
| 2 | No state between signing and `finalize_payment` returning: a crash leaves a non-blocking `review` and the next click signs again. | high | A blocking `signing` state is set before signing; the signature is stored before the call; `advance` turns `signing` into `stale`. |
| 3 | `submitted` reached through a timeout whose request never arrived can never leave. | high | The "authorization is dead" rule applies to `submitted` and `stale` in any phase that is not included. |
| 4 | The `failed` rule used the local clock: a transfer mined just before `validBefore` can surface after the check, the intent is marked failed and the debt is paid again. | high | Judged by the settlement chain's latest block timestamp, more than 60 s past `validBefore`, and `authorizationState` still false. Without a reader: 120 s past on the local clock. |
| 5 | `reported` never leaves after a lost confirm reply, because `decide` throws on an already decided settlement. | medium | `advance` reads the settlement status from the ledger first; `decide` answers the recorded outcome. A per-intent lock covers approve, submit and advance. |
| 6 | Publisher rules can strand or wrongly reject a real payment (gateway stuck on `payment-timeout`, attribution false, zero hash with a reader). | medium | The chain is checked first: a verified transfer on an own order confirms regardless of gateway status. Gateway status decides only when the chain cannot be read. A transaction is counted for one order only. |
| 7 | `signed` has no advance step; a lost card blocks until someone posts by hand. | medium | `advance` on `signed` with a quote about to end gives `stale`; the list shows "Submit payment" for `signed`. |
| 8 | Dismissing a dispute moved it to `failed`, which means "no payment happened" and is excluded from limits. | medium | New terminal state `dismissed`, counted toward limits. |
| 9 | The first real payment may fail on response shapes: `get_order` and `prepare_payment` responses are not in the fixtures. | medium | Fields are read by name anywhere in the result and a missing one is an error. Open question 0 records that the first real order's responses become fixtures. Not resolvable before the operator confirms. |
| 10 | "Dead" invoices undefined for `decide`; `fresh` is outside the signed text; a signed request can be replayed for 300 s. | medium | Dead invoices still match. `fresh` is part of the signed text. `issuedAt` must increase per payer. |
| 11 | Units: comparisons hold only for 6-decimal tokens; an over-invoice would make the ledger report revert. | low | 6 decimals required; the invoice must equal the payer's own reading of outstanding. |
| 12 | Loop end condition, simulator default token, front-run report, which `pay_to` is used, restart needed for the confirmation. | low | All stated. |
