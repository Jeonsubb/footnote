# Demo video script (about 2 minutes 30 seconds)

Screen: http://43.200.46.88/ in a browser, 1280x720 or larger.

| Time | Screen | Say |
|---|---|---|
| 0:00 | Home | AI answers from other people's writing, and small publishers get nothing back. Footnote is an answering agent that pays the sources it actually cites. |
| 0:15 | Publishers page | A publisher registers three things on HSK Chain: the Merkle root of its passages, a price per citation, and a payout address. These three are our demo publishers. |
| 0:35 | Home, type a question, press Ask | I ask a question. The agent gets passages with Merkle proofs from the publishers' agents and writes an answer. |
| 0:50 | Answer with footnotes | Every sentence cites a passage. A citation is charged only if it passes three checks: the passage is in the content registered on-chain, the quote is word for word, and the passage supports the sentence. |
| 1:10 | "Owed for this answer" table, click a transaction link | Citations that pass are recorded on HSK Chain. The contract checks the proofs again and adds price times count to the agent's tab. |
| 1:25 | Tab table, press Settle | Now the agent pays. Each publisher's agent issues an HSP order. The answering agent re-reads the order from the gateway, compares payee and amount with the ledger, and signs. The gateway executes the payment. |
| 1:50 | Settlements table | The agent reports the payment on-chain, and the publisher's agent confirms it only after checking with the gateway itself. Owed goes to zero, paid goes up. |
| 2:05 | Receipt page, press audit | The answer is public, so each publisher can audit it against its own content and see anything that was used but not recorded. |
| 2:20 | How it works page | Contract, agents and tests are in the repository. |

If the status label at the top right still says "local simulator" when you record, say once that the HSP QA gateway had not yet allow-listed the server and that the same code talks to the real gateway with one setting.
