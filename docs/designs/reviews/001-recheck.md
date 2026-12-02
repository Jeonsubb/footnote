# 001 second code review by a zero-context reviewer (2026-12-02)

A fresh session checked whether the fifteen fixes recorded in `001-code-review.md` were really in the code
and really tested, and looked for remaining ways to pay twice, pay wrongly, sign without approval, get stuck,
fail an intent whose signature is still usable, or leak signed material. No fix was absent; several were
partial or untested. What was done:

| # | Finding | Severity | Decision |
|---|---|---|---|
| 1 | A real payment could become `disputed` after ten polls (about 40 s) of RPC trouble, because an unreadable receipt was counted like a missing transfer; dismissing the dispute freed the debt to be paid again. | high | Fixed. Nothing is counted any more. A transaction that is mined and does not pay the recipient must stay so for 15 minutes before a person is asked; an unreadable receipt or a missing event means wait. A dispute of this kind is re-checked by the sweeper and returns to `included` when the transfer is found, and it cannot be dismissed while the transfer is visible or the chain cannot be searched. Tested. |
| 2 | A failing event search stopped the check for a dead authorization, so an intent could block a source forever; the search range grew without bound. | high | Fixed. The nonce and the chain's clock are read at one block whether or not the search worked: unused and past `validBefore + 60` is `failed`. The search runs newest first in ranges of 5000 blocks. Writing the test found a second fault: the client's cached block number hid the newest blocks from the search; the head is now read fresh. |
| 3 | Other blocking states had no way out: gateway says included but nothing on-chain; `reported` with an unreachable publisher; a report that keeps reverting; `signed` never swept. | medium | Fixed in part. `signed` is swept. An authorization that expired unused is `failed` whatever the gateway says. An unreachable publisher is written on the intent. Not done: an operator action for an intent stuck in `reported` or `included`. |
| 4 | Gateway text still reached HTTP replies on the prepare path, and the whole gateway payload went to the log. | medium | Fixed. Every gateway call in prepare is wrapped; shape errors name the missing field and the reply's key names, never values; the log line has long hex removed. A gateway status is copied into a note only if it looks like one. Tested with a simulator that repeats what it was sent. |
| 5 | Without a reader: the rule had no test, was only enforced at prepare, and read head and nonce at different blocks. | medium | Fixed. Head and nonce are read at one block. An intent made against the real gateway is never decided without a reader. Not done: a test with a stubbed reader. |
| 6 | The comparisons of order id and merchant name disappeared silently when the gateway omitted the fields. | medium | The review card now shows them as "skipped" with the reason. Not refused in real mode: the shape of the first real reply is still unknown (open question 0 of the design). An over-large reply is an error instead of a silent "not found". |
| 7 | No test reached `disputed` by a real path. | medium | Open. The new dispute tests still set the state on disk; the paths out of it (re-check, refusal to dismiss) are real. |
| 8 | The operator test's positive assertion could not fail; approval's re-checks were untested. | medium | Fixed. Exact status and message on both sides; a test changes `payTo` on the ledger between quote and approval and expects nothing to be signed. |
| 9 | The limits test passed with or without the token-amount check. | low | Fixed. A limit between the debt and the quoted amount is now tested. |
| 10 | Other fixes without a test (signing failure, sweeper, concurrent confirm, invoice backfill, short transfer). | low | Open. |
| 11 | The "leaks nothing" assertions could not fail. | low | Fixed. The simulator can repeat its arguments in error text; the test checks the error, the note, the log, the HTTP body and the file mode. |
| 12 | The `SIM_HIDE_TX_HASH` test proves nothing beyond the base test. | low | Accepted; the event search always runs first by design. |
| 13 | Timing and order dependence in the tests. | low | Open. |
| 14 | Approval did not re-read what is owed. | low | Fixed and tested. |
| 15 | The operator code was 48 bits, its fields were not escaped, and a trusted source missing from the ledger was left out. | low | Fixed and unit tested: 80 bits, JSON-encoded fields, missing sources included. Not included: settlement chain and token, which the review card shows at approval. |
