# 003 code review by a zero-context reviewer (2026-12-02)

A fresh session with no context reviewed the change described in design 003 (`git diff 60e95b7 e53994d`)
against the design. It found 12 issues. What was done:

| # | Finding | Severity | Decision |
|---|---|---|---|
| 1 | A released payment that the publisher had already rejected on the ledger did not block: until the sweeper looked again (up to minutes when a publisher hangs), a new payment could be prepared that included the rejected amount, although that money had moved. | high | Fixed. Before a payment to a source is prepared or approved, and before a release, every released payment to that source is read from the ledger: rejected becomes a dispute and the request is refused, confirmed is recorded, an unreadable ledger refuses. Tested with a rejection made directly on the ledger. |
| 2 | The audit did one chain read per reproduced passage for anonymous callers, and the new form accepted twelve times more text than the old one. | medium | Fixed in part. Text is capped at 20,000 characters again; at most 64 passages are looked up, eight at a time; 30 audits per address in ten minutes. Not done: one event query instead of per-passage reads (it would also give the content version), because the block range to search is not known from the answer. |
| 3 | An RPC error in the audit reached the HTTP reply verbatim, and such errors can carry the node's address. | medium | Fixed. The publisher app answers errors that are not its own with a fixed message and logs the first line; ledger read failures in the audit are a 503. |
| 4 | The ledger gives an answer id to whoever records under it first, so a stranger who sees the id can take it; the honest payer's records then revert and the audit names the stranger. | medium | Mitigated, not removed. Before recording, the agent reads who holds the id and moves the time forward until the id is free or its own. The audit result now flags a payer that is not the answer's own. Closing it fully needs the ledger to key citations by payer and id, which means a new deployment; left as a stated limit. |
| 5 | The audit table showed the agent's own list as "Recorded" and claimed a recomputed id for the old form too. | medium | Fixed. The table shows how many reproduced passages the publisher found recorded, words the basis per publisher, and shows a different answer id or payer as a failure. |
| 6 | A mistyped confirmation depth silently disabled the depth (`abc`) or threw in a place that ended in a wrongful dispute (`2.5`). | low-medium | Fixed. Whole-number settings are parsed by `envInt`, which refuses anything else; tested. |
| 7 | Without a chain reader the publisher confirmed on `payment-included`; a stalled depth wait has no exit; the note named the wrong cause. | low | In real mode the publisher's gateway fallback waits for `payment-safe`. The note names both causes. Accepted: an intent waiting for depth on a chain that has stopped stays blocking; nothing is decided wrongly. |
| 8 | The new catch around the ledger report dropped the original error from the log. | low | Fixed. |
| 9 | The result page presented the agent's own values under "what the gateway reported". | low | Fixed. Recipient and payer are the gateway's when it returned them, otherwise the agent's, marked as such; the network and the transaction say where they come from; the team name is the one the order was created under; the depth sentence uses the configured depth. |
| 10 | Release edge cases: wait measured from creation for older intents, a non-numeric wait meant no wait, released payments were polled every 20 s. | low | Fixed. The wait is measured from the ledger's own report time; the setting is validated; a released payment's publisher is asked every five minutes. |
| 11 | Tests missed the risky paths. | - | Added: rejection after release (finding 1) with reinstatement and dismissal; an answer that reproduces one recorded and one unrecorded passage; real-mode refusal of a quote without recipient, payer and order, against the simulator run in real mode. |
| 12 | Timing reliance in the new tests. | low | The two loops that wait on an unconfirming publisher poll once a second for ten seconds, and the environment is restored in `finally`. Open: the depth test assumes one block per transaction. |

While these were being fixed, the live gateway showed a behaviour that no review could have found: about
fifteen minutes after it reported a payment as `payment-safe`, `query_payment` and `get_order` answer error
30001 ("payment invalid") for that payment. The agent now keeps the last status the gateway gave, records since
when the gateway refuses, asks three more times and then stops, and the result page says so.
