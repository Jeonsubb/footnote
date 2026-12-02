# Demo video (v2, 1 minute 50 seconds, captions, no narration)

Recorded on 2026-12-02 against the live site (http://43.200.46.88/) while it was connected to the HSP QA
gateway. The payment shown is a real one: 0.100021 test USDC on Ethereum Sepolia, transaction
`0x6b44a87b9c5f5c221681ca1fe6fb4b8c26758c7f587d10a41385ae9864ebb8ad`. Waiting for the model and for blocks is
sped up; nothing else is edited.

| Scene | Screen | Caption |
|---|---|---|
| 1 | Home, status "HSP: QA gateway" | Footnote is an answering agent that pays the sources it actually cites. Citations are counted on HSK Chain and paid through HSP. |
| 2 | Publishers | A publisher registers the Merkle root of its passages, a price per citation and a payout address on HSK Chain. |
| 3 | A question is typed and asked | The agent first asks each publisher where its relevant passages are, then signs a receipt for the ones it wants to read. |
| 4 | The answer with footnotes | Every sentence cites a passage. A citation is paid only if the passage is in the content registered on-chain, is quoted word for word, and supports the sentence (two models must agree). |
| 5 | "Owed for this answer" | Citations that pass are recorded on HSK Chain; the contract checks the Merkle proofs again. A sentence the agent would not be paying for is left out of the answer. |
| 6 | What the agent owes each publisher, Pay | Paying goes through the HSP gateway in three steps, with a person in between. |
| 7 | Review card | Prepare: the publisher's agent states its terms as an HSP order; the answering agent reads it back and locks a quote. Before signing it compares recipient, amount, token and order with the ledger and the gateway's configuration. |
| 8 | Approve and sign | Only now does the agent sign the EIP-3009 authorization and hand it to the gateway. |
| 9 | Submit payment, states change | The gateway executes the transfer on Sepolia. The agent finds it on-chain, waits until it is two blocks deep, and reports it on HSK Chain. |
| 10 | Settlements | The publisher's agent confirms only after it finds the transfer itself. |
| 11 | Payment page | What the HSP gateway reported (status, team attribution, transaction) next to what was recorded on the ledger. |
| 12 | Receipt page, audit | Any publisher can audit a published answer: it recomputes the answer id, finds its passages the answer repeats, and reads from the ledger whether each was recorded. |
| 13 | End card | Live demo, repository, ledger address, how payments settle. |

The video file is not in the repository (`footnote-demo-v2.mp4`, 1920x1080).
