# 001 Real HSP gateway and approval before signing

- Status: implemented. Revised after review rounds 1 and 2 ([round 1](reviews/001-round1.md), [round 2](reviews/001-round2.md)); the code was then reviewed against this document ([code review](reviews/001-code-review.md))
- Date: 2026-12-02
- Touches: `src/hsp/mcp.ts`, `src/hsp/client.ts`, `src/hsp/sim/server.ts`, `src/chain/readers.ts` (new),
  `src/chain/ledger.ts`, `src/payer/agent.ts` (retrieval only), `src/payer/settle.ts` (new), `src/payer/types.ts`,
  `src/payer/server.ts`, `src/publisher/server.ts`, `src/shared/config.ts`, `src/shared/operator.ts` (new),
  `src/web/public/app.js`, `src/web/public/index.html`, `scripts/e2e.ts`, tests

## Terms

- **Publisher agent**: `src/publisher/server.ts`. Owns a wallet and passages. Registered on the
  `FootnoteLedger` contract (`contracts/src/FootnoteLedger.sol`): a content root, a price per citation and a
  `payTo` address. A registered publisher is a **source**, identified by a bytes32 `sourceId`.
- **Payer**: the answering agent, `src/payer/agent.ts`. Its wallet is `PAYER_KEY`.
- **Units**: 1 USD = 1,000,000 units. All tab amounts are units.
- **Tab**: per (payer, source) on the ledger: `due` (owed), `reported` (part of `due` whose payment report
  awaits the publisher), `paid`. **Outstanding** = `due - reported`.
- **HSP gateway**: the HashKey Settlement Platform's MCP server (`https://mcp-qa.hashkeymerchant.com/`). Its
  tool schemas and descriptions are saved in `fixtures/hsp-qa-tools.json`, its chain config in
  `fixtures/hsp-qa-chain-config.json`.
- **Order**: what `create_order` creates from a **cart mandate** (the receiving side's payment request: amount in
  USD, token, chain, payee). Identified by `flow_id`; `payment_request_id` is the id we chose for it.
- **Quote**: `prepare_payment` fixes the exact token amount (`token_total_raw`) for 5 minutes and returns the
  EIP-712 data to sign. For USDC this is an EIP-3009 `TransferWithAuthorization` (a signed permission for the
  gateway to move that amount from the payer to the payee; it has a random `nonce` and a `validBefore` time).
- **Merchant name**: a label the gateway stores on the order and uses to attribute payments to a hackathon
  team. `query_payment` reports `attribution_verified` when the name we expect equals the stored one.
- **Simulator**: `src/hsp/sim/server.ts`, a local MCP server standing in for the gateway. `HSP_MODE=sim`
  selects it, `HSP_MODE=real` the gateway.

## Problem

1. `src/hsp/client.ts` was written from the public guide before the gateway answered our IP. Against the live
   schemas it sends wrong arguments to `finalize_payment`, `submit_payment` and `query_payment`, takes a token's
   display name as its network name, and does not know the real status strings. A real payment cannot complete.
2. The gateway's tool descriptions require a person to confirm merchant name, recipient and payer, and to
   approve after seeing recipient, payer and `token_total_raw`, before anything is signed. `settleOne()` in
   `src/payer/agent.ts` signs with nobody looking.
3. The demo is public and the ledger is permissionless. Nothing stops a stranger from registering a source that
   pays themselves and having the payer settle with it.
4. The simulator no longer resembles the gateway, so passing tests say little.

## What the gateway expects

| Tool | Arguments | Result fields used |
|---|---|---|
| `get_chain_config` | none | `networks[] {chain_id, name}`, `tokens[] {address, chain_id, decimals, symbol, payment_protocol, version}` |
| `create_order` | `merchant_name`, `pay_to`, `cart_mandate` | `flow_id`, `payment_request_id` |
| `get_order` | `flow_id` | `method_data[].data {chain_id, contract_address, pay_to}`, `payment_amount`, `modifiers` |
| `prepare_payment` | `flow_id`, `payer`, `protocol` | `eip712`, `token_total_raw`, `quote_expires_at`, `payment_payload`, `payment_mandate_contents`, `cart_hash` |
| `finalize_payment` | `signature`, `payment_payload`, `payment_mandate_contents`, `cart_hash` | `payment_mandate_json` |
| `submit_payment` | `payment_mandate_json` (string) | acceptance |
| `query_payment` | `flow_id` or `payment_request_id`, and `expected_merchant_name` | `status`, `attribution_verified` |

Statuses: `payment-required`, `payment-submitted`, `payment-verified`, `payment-processing`, `payment-timeout`,
`payment-included`, `payment-safe`, `payment-finalized`, `payment-failed`. We call the last-but-three the
**included** phase (`payment-included`, `-safe`, `-finalized`), `payment-failed` the **failed** phase, and
everything else **pending**.

Only argument names and the documented result fields above are relied on. `query_payment` is not documented to
return a transaction hash, so the design does not depend on one.

## Goals

- A real payment completes: order, review by a person, signature, gateway execution, ledger report, publisher
  confirmation.
- Nothing is signed before a person has seen recipient, payer and exact token amount and approved. Nothing is
  submitted before they approve again.
- Money can only go to sources the operator trusts, and only an operator can move it.
- No sequence of timeouts, crashes, double clicks or early rejections leads to paying the same debt twice.
- The simulator has the gateway's argument and result shapes, so one client runs against both.

## Non-goals

Permit2 tokens (an order in a permit2 token is refused), automatic approval, refunds, partial payments.

## Design

### 1. Perimeter

- **Trusted sources.** `settings.trustedSources()` is a list of source ids: `TRUSTED_SOURCE_IDS` (comma
  separated) or, when unset, the ids of the publishers in `PUBLISHERS` (`src/shared/config.ts`).
  `discoverPublishers()` ignores every other source, so the payer never fetches, cites or pays them.
- **Operator token.** `OPERATOR_TOKEN`. When set, every `POST /api/settle/*` needs header
  `x-operator-token` with that value (401 otherwise). In real mode the routes answer 503 when it is not set.
  In simulator mode it is optional, so the public demo stays usable with test tokens.
- **Invoice requests are signed.** `POST /pub/:slug/invoice` body is `{ payer, issuedAt, signature, fresh? }`;
  `signature` is the payer's `personal_sign` over the text
  `footnote-invoice\n<sourceId>\n<payer lower-case>\n<issuedAt>\n<fresh|reuse>` (`src/shared/invoice.ts`).
  `issuedAt` is Unix milliseconds within 300 s of the publisher's clock (401 otherwise) and must be greater than
  the last one accepted from that payer (409 otherwise), so a signed request works once.
- `GET /pub/:slug/statement` no longer returns invoices.

### 2. `McpClient` and `HspClient`

- `McpClient.callTool`: a result whose payload is an object with a numeric `code` other than 0 throws
  `McpError` carrying `code`. On an HTTP 400/404 after a session id was set, the client clears the session,
  re-runs the handshake and retries the call once.
- `HspClient` sends exactly the argument names in the table. Before a call it checks every key against the
  tool's declared `inputSchema.properties` and throws on an undeclared key. The alias table is removed.
- `parseChainConfig(raw)`: token network name = `networks[].name` with the same `chain_id`; tokens without a
  network are dropped. Fields kept: `network, chainId, symbol, address, decimals, protocol, version`.
- `getOrder(flowId)` returns `{ methods: { chainId, contract, payTo }[], amountUsd, hasModifiers, raw }`.
  `amountUsd` is `payment_amount` (a string or `{ value }`). It throws when `method_data` or `payment_amount`
  is missing.
- `preparePayment` returns `{ eip712, tokenTotalRaw, quoteExpiresAt, handoff, raw }` with
  `handoff = { payment_payload, payment_mandate_contents, cart_hash }` unmodified; throws if any is missing.
- `finalizePayment({ signature, handoff })` returns the `payment_mandate_json` string (an object is
  stringified once).
- `submitPayment(json)`.
- `queryPayment({ flowId, merchantName })` returns `{ status, phase, attributionVerified?, txHash?, raw }`.
  `txHash` is read only from keys `tx_hash`, `transaction_hash`, `txHash` and only if it is 32 bytes of hex.

### 3. Chain readers (`src/chain/readers.ts`)

`chainReader(chainId)` returns a read-only client: the ledger chain's client, or one built from
`RPC_URL_<chainId>` or a built-in public RPC for 11155111, 133 and 177; `undefined` for unknown chains.
Helpers over an EIP-3009 token: `tokenBalance(reader, token, owner)`, `authorizationUsed(reader, token, payer, nonce)`
(calls `authorizationState`), `findAuthorizationTx(reader, token, payer, nonce, fromBlock)` (searches the
token's `AuthorizationUsed(authorizer, nonce)` logs from `fromBlock` to latest, returns the transaction hash),
`transferIn(reader, txHash, token, from, to, minValue)` (true when the mined, successful transaction contains
that `Transfer`; `undefined` when the receipt is not available yet).

### 4. Payment intents (`src/payer/settle.ts`)

One intent per payment. Stored in `intents.json` (`JsonStore`).

```
PaymentIntent {
  id; sourceId; slug; publisher;
  amount            // units invoiced = outstanding at prepare
  flowId; paymentRequestId;
  token { network, chainId, symbol, address, decimals, protocol, version? };
  payer; payTo;
  tokenTotalRaw     // exact token amount to authorise
  quoteExpiresAt    // ISO; prepare time + 5 min when the gateway gives none
  authorization { nonce, validAfter, validBefore }   // from eip712.message
  fromBlock         // settlement-chain block number at prepare, for log search (0 if no reader)
  checks { label, ok: true | false | "skipped", detail? }[]
  eip712; handoff;                  // server-side only
  signature?; paymentMandateJson?;  // server-side only, wiped after `included` and on terminal states
  state; txHash?; settlementId?; reportTx?; confirmTx?; note?;
  hspMode; createdAt; updatedAt
}
```

States and what they mean:

| State | Meaning | Blocks a new intent for this source |
|---|---|---|
| `review` | quote locked, nothing signed | no (it is returned again, or dropped when expired) |
| `expired` | quote ran out before signing | no (terminal) |
| `signing` | approval given; the signature is being made and handed to the gateway | yes |
| `signed` | signed and finalized, not submitted | yes |
| `submitting` | `submit_payment` call in flight | yes |
| `submitted` | gateway accepted, or the call's outcome is unknown | yes |
| `stale` | signed, but the quote ran out or the gateway refused the mandate; the authorization may still be usable | yes |
| `included` | the transfer is in a block; `txHash` known | yes |
| `reported` | reported on the ledger; publisher has not decided | yes |
| `confirmed` | publisher confirmed | no (terminal) |
| `disputed` | money moved but the publisher rejected the report | yes, until an operator dismisses it |
| `dismissed` | a dispute closed by the operator; the amount still counts toward spending limits | no (terminal) |
| `failed` | no payment happened and the authorization can no longer be used | no (terminal) |

Every state change is a compare-and-set done inside one synchronous `JsonStore.update()` before any `await`:
`move(id, from[], to)` returns the intent or throws `409 wrong state`.

**prepare** (`prepareSettlement(sourceId)`, `POST /api/settle/prepare { sourceId }`). Runs under a per-source
lock, so two clicks cannot create two intents for one debt.

1. The source must be trusted and have outstanding >= `PAYER_MIN_SETTLEMENT`.
2. Existing intents for the source: a blocking one makes prepare fail with 409 and that intent's id. A `review`
   one with more than 30 s of quote left is returned. An older `review` becomes `expired`.
3. In real mode the operator confirmation must hold (section 6).
4. Policy: `amount <= PAYER_MAX_PER_SETTLEMENT`, and amounts of all intents created in the last 24 h that are
   not `expired`/`failed`, plus this one, `<= PAYER_MAX_PER_DAY`.
5. `POST /pub/:slug/invoice` (signed). `fresh: true` is sent when the last intent for this source ended
   `failed`, which makes the publisher create a new order instead of reusing the open one.
6. `get_order`: exactly one method; no modifiers; its `payTo` equals the ledger `payTo` read just now; its
   token (chain id + contract) is in `get_chain_config` with protocol `eip3009` and 6 decimals;
   `payment_amount` equals the invoiced amount, which equals the outstanding amount the payer read itself.
   Any missing field is a failure.
7. `prepare_payment`, then `assertSafeToSign`: primary type `TransferWithAuthorization`; `from` is the payer;
   `to` is the ledger `payTo`; `verifyingContract` and `chainId` equal the token's; `domain.version` equals the
   token's `version` when both exist; `value == token_total_raw`; `value <= amount + max(amount / 10, PAYER_MAX_FEE)`;
   `validAfter <= now`; `now < validBefore <= now + PAYER_MAX_AUTH_VALIDITY_S` (default 3600).
8. Payer's token balance on the settlement chain `>= tokenTotalRaw` (`"skipped"` when there is no reader).
9. Store as `review`.

**approve** (`approveIntent(id)`, `POST /api/settle/approve { id }`). From `review` only. If less than 30 s
of quote is left the intent becomes `expired` and the call fails with 409. It also fails with 409 when another
intent for the same source is blocking, and it expires any other `review` intent for that source. Balance and
policy are rechecked. The intent then moves to `signing` (blocking) before anything is signed, the agent signs
`eip712` as returned (without the `EIP712Domain` entry of `types`), stores the signature and calls
`finalize_payment`. Success: `signed`. Failure: `stale`. A process that dies in between leaves `signing`,
which `advance` turns into `stale`.

**submit** (`submitIntent(id)`, `POST /api/settle/submit { id }`). `move(id, ["signed"], "submitting")`. If less
than 15 s of quote is left: `stale`. Otherwise `submit_payment`: success gives `submitted`; a gateway error with a
code gives `stale`; any other error (timeout, network) gives `submitted`, because the outcome is unknown. The
route answers immediately with the intent and starts `advanceIntent(id)` in the background, which is repeated
every 4 s for up to 4 minutes or until the intent stops changing.

**advance** (`advanceIntent(id)`, also `POST /api/settle/resume { id }`). One step from the current state:

- `signing`: `stale`. `signed` with less than 15 s of quote left: `stale`. `submitting` (the process restarted
  mid-call): `submitted`.
- `submitted` or `stale`, with a reader for the settlement chain:
  1. `findAuthorizationTx` searches for the token's `AuthorizationUsed(payer, nonce)` event, newest blocks first
     in ranges of 5000 (the head is read fresh, not from the client's cache). If a transaction is found,
     `transferIn` checks it (payer to `payTo`, at least `tokenTotalRaw`): true gives `included` with that hash;
     an unreadable receipt means wait; false (mined, and it does not pay the recipient) starts a clock, and only
     if it is still false after `PAYER_DISPUTE_WAIT_S` (900) does the intent become `disputed`. Nothing is
     counted in polls.
  2. If no event was found, or the search failed, the nonce (`authorizationState`) and the latest block's
     timestamp are read at one block. Used without a visible event: wait, and `disputed` only after the same
     900 s. Unused and the chain's clock more than 60 s past `validBefore`: `failed`, whatever the gateway
     says, because the signature can never move money now. This needs no event search, so a failing search
     cannot block a source forever.
  3. Otherwise `query_payment`: included phase with a `txHash` that passes `transferIn`: `included`; any other
     answer keeps the state.
- `submitted` or `stale`, without a reader: an intent made against the real gateway is never decided (the note
  says which `RPC_URL_<chain id>` to set). On the simulator, included phase with `attribution_verified === true`
  gives `included` with a zero hash, and a gateway `failed` with the local clock more than 120 s past
  `validBefore` gives `failed`.
- `disputed` raised by step 1 or 2 (`disputeKind: "chain"`): the search is repeated, also by the sweeper; when
  the transfer to the recipient is found the intent returns to `included`.
- `included`: wipe `signature` and `paymentMandateJson`. If the ledger already has the payment id
  (`hspPaymentUsed`), find the settlement by scanning settlements from the newest for the same id and payer.
  If the id is used but no settlement of this payer has it, someone else reported it: `disputed`.
  Otherwise `reportPayment`, and read `settlementId` from the `PaymentReported` event in the receipt. Then
  `reported`.
- `reported`: first read the settlement's status on the ledger (confirmed gives `confirmed`, rejected gives
  `disputed`). Otherwise `POST /pub/:slug/confirm { settlementId }`: `confirmed` gives `confirmed`; `rejected`
  gives `disputed` with the reason; pending keeps `reported`.

Approve, submit and advance for one intent run under a per-intent lock.

Ledger writes of the payer (record, report) go through one mutex so their nonces never race.

`POST /api/settle/dismiss { id }` moves `disputed` to `dismissed` (operator decision, after sorting it out with
the publisher). Dismissing frees the debt to be paid again, so a `chain` dispute is dismissed only after the
chain was searched again and shows no payment to the recipient; if the transfer is there, the intent goes to
`included` and the request is refused; if the chain cannot be searched, the request is refused. `GET /api/settle/intents` lists intents (newest first, 50) through `publicIntent()`, an explicit
field list that never includes `eip712`, `handoff`, `signature` or `paymentMandateJson`.

`settleAll`, `settleOne`, `settlements.json` and `POST /api/settle` are removed. `GET /api/settlements` returns
intents in states `submitted` and later in the row shape the UI already uses, followed by legacy rows of an
existing `settlements.json`.

### 5. Publisher (`src/publisher/server.ts`)

- `invoice(payer, fresh)`: signed request (section 1). Reuses an open, unexpired invoice for the same payer
  and amount unless `fresh`; with `fresh` open invoices for that payer are marked dead first. In real mode the
  operator confirmation must hold. The cart mandate has one `method_data` and no modifiers. The token is the
  chain-config token matching `HSP_CHAIN_ID`/`HSP_COIN`, default: symbol exactly `USDC` on chain 11155111.
- The order's `pay_to` is the source's `payTo` read from the ledger, not a local default.
- `decide(settlementId)` answers one of `confirmed`, `rejected`, `pending`. A settlement that is already decided
  answers its recorded outcome. Invoices replaced by a fresh one still count as its orders. The chain is
  checked first:
  - reject (on-chain, irreversible) only when the reported payment id is not one of its invoices, or payer or
    amount differ from the invoice, or the reported transaction is mined but contains no transfer of at least
    the invoiced amount from the payer to its `payTo`, or that transaction was already counted for another
    order;
  - confirm when that transfer is in the reported transaction, whatever the gateway's status says;
  - when it has no reader for the settlement chain, or no transaction was reported: confirm if the gateway
    phase is included and `attribution_verified === true`, reject if the gateway phase is failed;
  - everything else, including "receipt not found yet", is `pending` (HTTP 202) and changes nothing.

### 6. Operator confirmation (`src/shared/operator.ts`)

`operatorCode(merchantName, payer, payees)` = first 20 hex characters (80 bits) of
`keccak256(utf8(JSON.stringify([merchant, payer lower-case, [[sourceId, payTo] lower-case, sorted by sourceId]])))`,
where payees are the trusted sources with their ledger `payTo`, or `"none"` for a trusted source that is not on
the ledger. `GET /api/operator` returns
`{ merchantName, payer, payees, code, confirmed, hspMode }`; the page `#/operator` shows them. The operator
reads the values and sets `HSP_OPERATOR_CONFIRMED=<code>` and restarts the services (settings are read at start). In real mode, prepare (payer) and invoice (publisher,
using the payer from the request) recompute the code from the ledger and refuse on a mismatch, so a changed
`payTo` or merchant name invalidates the confirmation.

### 7. Simulator (`src/hsp/sim/server.ts`)

Same arguments and result field names as section "What the gateway expects", `{code, msg, data}` envelope.

- `get_chain_config`: `{ networks: [{ chain_id, name: "hashkey-testnet", display_name, is_testnet: true }], tokens: [{ address, chain_id, decimals: 6, name, symbol: "tUSDC", payment_protocol: "eip3009", version: "1" }] }`.
- `get_order`: `{ flow_id, payment_request_id, status, merchant_name, payment_amount, cartmandate: { contents } }`
  with the stored cart contents (so `method_data` is where the real gateway has it), `pay_to` overwritten.
- `prepare_payment`: also `quote_expires_at` (now + `SIM_QUOTE_TTL_S`, default 300), `cart_hash` (sha256 of
  the cart contents JSON), `payment_payload` and `payment_mandate_contents` (objects; the latter has
  `payment_mandate_id = payment_request_id`). A new prepare replaces the previous quote.
- `finalize_payment`: finds the order by `payment_mandate_contents.payment_mandate_id`; refuses a wrong
  `cart_hash` (10001), an expired quote (30043) or a signature that does not recover to the payer (10002);
  returns `{ payment_mandate_json }`, a string of `{ payment_mandate: { payment_mandate_contents, user_authorization } }`.
- `submit_payment`: parses the string, refuses an expired quote (30043); answers `{ status: "payment-processing" }`
  at once and broadcasts in the background; the order becomes `payment-included` when the receipt is
  successful and `payment-failed` otherwise. A second submit of the same order answers its current status.
- `query_payment`: requires `expected_merchant_name`; returns `status`, `attribution_verified`,
  and `tx_hash` unless `SIM_HIDE_TX_HASH=1` (to exercise the on-chain lookup).

### 8. Web UI

Each row of the tab table with something outstanding gets a "Pay" button. It prepares one intent and shows a
review card: publisher, recipient, payer, token and network, owed amount next to the exact amount to sign,
time left on the quote, the checks, and "Approve and sign". After approval the card repeats the values with
"Submit payment". After submit the card shows the state, refreshed every 3 s from `GET /api/settle/intents`,
until it is terminal. Blocking intents are listed with a "Resume" button. When the server answers 401 the UI
asks once for the operator token and keeps it in `sessionStorage`.

## Failure cases

| Case | Outcome |
|---|---|
| Quote runs out before approval | `expired`; the same order is prepared again on the next "Pay" |
| Quote runs out after signing | `stale`; blocks until the authorization is used (then `included`) or can no longer be used (then `failed`) |
| `submit_payment` times out | `submitted`; `advance` learns the outcome from the chain or the gateway |
| Process restarts mid-submit | the intent is `submitting` on disk; `resume` treats it like `submitted` |
| Two approves or submits at once | the second gets 409 from `move` |
| Report transaction mined but the reply was lost | `advance` sees the payment id already used and finds the settlement |
| Publisher cannot see the receipt yet | publisher answers pending; intent stays `reported`; `resume` asks again |
| Publisher rejects although money moved | `disputed`; blocks further payment to that source until dismissed |
| Order's payee or amount differs from the ledger | prepare fails; nothing locked or signed |
| A stranger registers a source | ignored: not trusted |

## Testing

- `test/hsp-client.test.ts`: `parseChainConfig` on the chain-config fixture; a fake MCP server serving the
  fixture's tool list records each call's arguments, which must satisfy `required` and declare no extra key;
  `phaseOf` for all nine statuses; envelope `code != 0` throws.
- `test/e2e-local.test.ts` (local chain, simulator): prepare, approve, submit, advance to `confirmed`, tab at
  zero, publisher balances up by the owed amounts; second prepare while `review` returns the same intent;
  approve after the quote ran out (`SIM_QUOTE_TTL_S=1`) gives `expired`; submitting twice gives 409 and one
  transfer; with `SIM_HIDE_TX_HASH=1` the transfer is found on-chain; an untrusted source registered on the
  ledger is not discovered; a made-up payment report is rejected and asking again returns that outcome; an
  unsigned, wrongly signed or replayed invoice request is refused; signed but never submitted
  (`SIM_QUOTE_TTL_S`, `SIM_AUTH_VALIDITY_S`): the intent blocks until the chain's clock passes `validBefore`,
  then a fresh order is paid exactly once. Added after the code review, using the simulator's switches: a
  network fee inside and beyond the allowance; a gateway status stuck on `payment-timeout`; `submit_payment`
  cut off after and before the gateway acted; the mandate or the signature refused with an error code; a
  restart with `signing` or `submitting` on disk; the same transaction reported for a second order; the
  spending limits; the operator gate on payer and publisher; a dispute, its dismissal and the fresh order after.
- Live checklist (real gateway, operator present): confirmation code set; prepare shows Sepolia USDC and the
  checks; approve; submit; `included`; ledger settlement confirmed; transfer visible on Sepolia Etherscan.

## Open questions

Answered by the first real payment on 2026-12-02 (Sepolia transaction `0x547b7fd5419f25f817957d3fcf3e1f313ef13df22295198825159cc3b27d42e0`):

0. Reply shapes. `get_order` lists the payment methods twice, flat at the top level and wrapped in `data` inside
   the cart; the client had expected only the wrapped form and was corrected. `prepare_payment` and
   `query_payment` were read correctly. All four replies are in `fixtures/` (the quote unsigned, the cart's
   gateway-signed token removed) and the client is tested against them.
1. A 0.06 USD order was accepted. The quote was 60013 token units: the gateway converts USD to the token at
   its own rate (0.9998 that day), so the signed amount is slightly above the debt. The allowance above the
   debt (`PAYER_MAX_FEE`) covers it; the ledger is credited with the debt, not the token amount.
2. `validBefore` was one hour after the quote, within `PAYER_MAX_AUTH_VALIDITY_S` (3600).
3. `payment-included` came about ten seconds after submission. The publisher verifies the transfer itself, and
   the gateway's later statuses are recorded on the payment as they arrive.
