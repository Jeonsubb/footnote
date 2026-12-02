# How Footnote uses HSP

HSP Agentic Payment is reached over MCP (Streamable HTTP), configuration key `hsp-agentic-payment`, QA endpoint
`https://mcp-qa.hashkeymerchant.com/`. The gateway's tool list (names, descriptions, input schemas) and its
chain config are saved in `fixtures/` exactly as the gateway returned them; the client is written against them
and tested against them (`test/hsp-client.test.ts`). The replies of the first real payment (`create_order`,
`get_order`, `prepare_payment`, `query_payment`) are recorded there too. The full design, with its review history, is
[designs/001-real-hsp-and-approval.md](designs/001-real-hsp-and-approval.md).

## The two sides

| Track wording | In Footnote |
|---|---|
| receiving agent states its payment terms | publisher agent calls `create_order` with a Cart Mandate for what the payer owes |
| Payment Agent creates the Payment Mandate | answering agent calls `prepare_payment`, a person approves, the agent signs the returned EIP-712 data, `finalize_payment` turns it into the mandate |
| wallet signature | the agent's own key, an EIP-3009 `TransferWithAuthorization` |
| HSP Gateway verifies and executes | `submit_payment`, then `query_payment` |

## Calls, in order

| Step | Who | Tool | Arguments | What is done with the result |
|---|---|---|---|---|
| 1 | publisher | `get_chain_config` | none | picks the configured token (USDC on Ethereum Sepolia by default); the network name comes from `networks[]` by chain id |
| 2 | publisher | `create_order` | `merchant_name`, `pay_to` (the `payTo` on the ledger), `cart_mandate` (one x402 v2 method, total in USD, no surcharge, no `merchant_authorization`) | keeps `flow_id`, `payment_request_id` |
| 3 | payer | `get_order` | `flow_id` | must have exactly one method and no modifiers; payee must equal the ledger `payTo`; `payment_amount` must equal what the ledger says is owed; token must be in the chain config, `eip3009`, 6 decimals |
| 4 | payer | `prepare_payment` | `flow_id`, `payer`, `protocol` | checks the EIP-712 data field by field (struct is exactly EIP-3009's, from, to, token contract, chain, version, value equals `token_total_raw` and is neither less than owed nor above owed plus a bounded fee, validity window); keeps `payment_payload`, `payment_mandate_contents`, `cart_hash` untouched |
| | operator | | | sees recipient, payer and the exact token amount; approves |
| 5 | payer | `finalize_payment` | `signature`, `payment_payload`, `payment_mandate_contents`, `cart_hash` | keeps `payment_mandate_json` |
| | operator | | | sees the same values again; approves |
| 6 | payer | `submit_payment` | `payment_mandate_json` | |
| 7 | payer | `query_payment` | `flow_id`, `expected_merchant_name` | `payment-included`, `-safe`, `-finalized` count as in a block; `payment-failed` as failed; everything else is pending. The gateway's last status, `attribution_verified` and `payment.tx_signature` are kept on the payment and shown, and the gateway is asked again until it says finalized |
| 8 | payer | ledger | `reportPayment(source, amount, keccak256(payment_request_id), transaction, chain id)` | the transaction is found on the settlement chain by the token's `AuthorizationUsed(payer, nonce)` event and checked there; the hash the gateway gives (`payment.tx_signature`) is used only if it passes the same check |
| 9 | publisher | ledger | `confirmPayment` | after finding the transfer to its `payTo` in that transaction; `query_payment` is used when the chain cannot be read |

`estimate_fee` is not called: `prepare_payment` already locks the quote.

## What the gateway asks of the caller, and where it is met

| Gateway's tool descriptions | Footnote |
|---|---|
| a person confirms `merchant_name`, then `pay_to`; the payer address is confirmed too | operator confirmation code over all three, checked on both sides before any order or quote (`src/shared/operator.ts`) |
| show recipient, payer and `token_total_raw`, wait for approval before signing, and again before submission | payment intents with separate approve and submit steps (`src/payer/settle.ts`), behind an operator token |
| after creating the order, call `get_order` before signing | step 3 |
| network, chain id, contract, coin only from this `get_chain_config` | steps 1 and 3 |
| sign only the returned `eip712`, do not change domain or message | signed as returned |
| pass `payment_payload`, `payment_mandate_contents`, `cart_hash` and `payment_mandate_json` unchanged | kept opaque, never edited |
| the token is Circle's test USDC on Ethereum Sepolia (organisers' faucet page) | default settings: chain 11155111, coin `USDC`; the token's address comes from `get_chain_config` |
| query the same payment every 15 seconds; never create a replacement order while one is pending | 15 s in real mode; a payment that has a signature out blocks any new one to that publisher until the signature is used or dead |
| `payment-included` is not final | the settlement row shows the gateway's own status next to ours; ours follows the chain and the publisher's confirmation |

## Simulator

`src/hsp/sim/server.ts` is a stand-in used in tests and when the gateway cannot be used. It takes the same
arguments and returns the same field names, with the `{code, msg, data}` envelope and the real status strings.
The payer signs a real EIP-3009 authorization; the simulator verifies it and broadcasts the transfer of a test
token on HSK Chain testnet. It is not HSP: fees, minimum amounts and most error codes are not modelled.

## Switching to the real gateway

1. The machine's public egress IP is on the QA allowlist (ours is).
2. `HSP_MODE=real npm run hsp:probe` prints the tools, their schemas and the chain config; `HSP_MODE=real npm run hsp:drift` says whether they still equal what is recorded in `fixtures/`.
3. The paying agent's wallet holds the gateway's test token (Circle test USDC on Ethereum Sepolia).
4. In `.env`: `HSP_MODE=real`, `HSP_MERCHANT_NAME`, `OPERATOR_TOKEN`, and `HSP_OPERATOR_CONFIRMED` set to the code
   on the `#/operator` page after the operator has read the values there. Restart.
