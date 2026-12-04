# DoraHacks Build draft

Track: Agent Payments & A2A Settlement (HSP)

## Name

Footnote

## One line

An answering agent that pays the sources it actually cited: verified citations are counted on HSK Chain and settled agent to agent through HSP.

## Tags

AI Agents, Payments, HSP, HSK Chain, RAG

## Links

- GitHub: https://github.com/Jeonsubb/footnote
- Live demo: http://43.200.46.88/
- Contract (HSK Chain testnet): https://testnet-explorer.hskchain.net/address/0x024bf0d75c30d2e4a414a11d1b647292863353b0
- Demo video: (to add)

## Description

### Problem

AI systems answer from other people's writing, and the writers get less and less back. Click-through from AI tools to publisher sites fell from 0.8% to 0.27% during 2025 (TollBit data via Digiday). Licensing deals exist, but they are negotiated one by one with large publishers, and marketplaces charge per page, per query, or per use reported by the buyer. A personal blog or a small specialist site has no deal and no way to see whether an answer used its text.

### What Footnote does

Footnote makes the citation the unit of payment.

1. A publisher registers the Merkle root of its passages, a price per citation and a payout address on the FootnoteLedger contract on HSK Chain.
2. The answering agent asks publishers where their relevant passages are, signs a receipt naming exactly the passages it wants, and only then receives the text with Merkle proofs. It writes an answer in which each sentence cites the passage it relies on, quoting the exact words.
3. A citation is charged only if three checks pass: the passage is provably in the registered content, the quote is word for word, and the passage supports the sentence (two judge models must agree). A sentence whose citations fail, or that repeats a passage the agent is not paying for, is left out of the published answer.
4. The agent records the proven citations on-chain. The contract verifies the proofs again, counts each passage once per answer at the price the agent saw, and adds to the agent's tab for that publisher.
5. The tab is settled through HSP in three steps with a person in between, as the gateway asks. Prepare: the publisher's agent states its terms as an HSP order (`create_order`); the answering agent reads it back (`get_order`), compares payee, amount and token with the ledger, locks a quote (`prepare_payment`) and checks the data to sign field by field. Approve: the operator sees recipient, payer and exact amount; only then does the agent sign and call `finalize_payment`. Submit: the operator approves again and the gateway executes (`submit_payment`, `query_payment`).
6. The agent finds the transfer on-chain, reports it on the ledger, and the publisher's agent confirms after finding the transfer itself. A report that matches no payment is rejected and the amount stays owed.

### Why it holds together

- **Who counts.** The paying agent records its own citations, so the publisher gets ways to check: it holds the agent's signed receipt for every passage it sent; the answer is public and the content root is on-chain, so it can audit an answer against its own content and list passages that were reproduced but not recorded.
- **What the agent will not sign.** Before signing, the agent compares every field that moves money with values it obtained independently (payee from the ledger, token from the gateway's chain config, amount from its tab, chain id, validity window) and enforces a spending policy.
- **No double payment.** Each payment is an intent with a state machine: once a signature exists, no new payment to that publisher can start until the authorization has been used or can no longer be used, judged by the settlement chain's clock. Double clicks, timeouts, restarts and early rejections are covered by tests.
- **Who can be paid.** Registration on the ledger is open, so the agent only pays sources on its operator's allowlist, and the routes that move money need an operator token.
- **Small amounts.** Citations cost cents, so they accumulate on a tab and are paid in one HSP payment per publisher.

### HSP and HSK Chain usage

- HSP Agentic Payment over MCP: `get_chain_config`, `create_order`, `get_order`, `prepare_payment`, `finalize_payment`, `submit_payment`, `query_payment`, with exactly the argument names of the gateway's live schemas (recorded in the repository and used by the tests).
- FootnoteLedger on HSK Chain testnet (chain 133): source registry, Merkle-proof citation counting, per-publisher tabs, payment report, confirmation, rejection and its reversal.

### How it was built

Designed with Google's Elephant-Goldfish Model: design documents first, reviewed by fresh sessions with no context, then code, then a fresh-eyes code review. The payment design failed review twice before it was implemented; the review records and what changed because of them are in `docs/designs/reviews/`.

### Status

FootnoteLedger is deployed on HSK Chain mainnet at `0xff613d2486b48d122d5db72ccca38f37555101b4` (chain 177), with the three demo publishers registered. Contract deployed, whole flow running on HSK Chain testnet; 15 contract tests and 70 TypeScript tests, including end-to-end tests on a local chain. Payments go through the real HSP QA gateway under the merchant name `Footnote`; the first one is Sepolia transaction `0x547b7fd5419f25f817957d3fcf3e1f313ef13df22295198825159cc3b27d42e0` (`attribution_verified: true`), reported and confirmed on the ledger on HSK Chain testnet.

### Team

Jeonsubb (Pusan National University) and three teammates.
