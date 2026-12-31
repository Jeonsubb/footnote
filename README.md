<div align="center">

<img src="docs/readme/logo.svg" width="64" height="64" alt="Footnote">

<h1>Footnote</h1>

<p>An answering agent that pays the sources it actually cited.</p>

<p>
  <a href="http://43.200.46.88/"><b>Live demo</b></a>
  &nbsp;·&nbsp;
  <a href="docs/video/footnote-demo-v2.mp4"><b>Demo video</b></a> (1 min 50 s)
  &nbsp;·&nbsp;
  <a href="https://dorahacks.io/buidl/53071"><b>DoraHacks build</b></a>
  &nbsp;·&nbsp;
  <a href="README.ko.md">한국어 요약</a>
</p>

<a href="https://dorahacks.io/buidl/53071"><img src="https://img.shields.io/badge/HSK%20Chain%20Horizon%20Hackathon-Seoul%2C%20Track%202-1f2328?style=flat-square" alt="HSK Chain Horizon Hackathon Seoul, Track 2"></a>
<img src="https://img.shields.io/badge/HSK%20Chain-testnet%20133%20%7C%20mainnet%20177-3d444d?style=flat-square" alt="HSK Chain testnet 133 and mainnet 177">
<img src="https://img.shields.io/badge/payments-HSP%20over%20MCP-3d444d?style=flat-square" alt="Payments through HSP over MCP">
<img src="https://img.shields.io/badge/stack-TypeScript%20%C2%B7%20Solidity-57606a?style=flat-square" alt="TypeScript and Solidity">
<a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-57606a?style=flat-square" alt="MIT license"></a>

</div>

<br>

<a href="http://43.200.46.88/"><img src="docs/readme/hero.jpg" width="100%" alt="Footnote home page: ask a question, the sources that get cited get paid"></a>

When the agent answers a question, every sentence cites the passage it relies on. Citations that hold up are recorded on HSK Chain, the agent's tab with each publisher grows by that publisher's price per citation, and the tab is settled agent to agent through HSP (HashKey Settlement Platform).

Built for the HSK Chain Horizon Hackathon Seoul, Track 2 (Agent Payments & A2A Settlement).

> [!NOTE]
> **Status of the HSP connection (2026-12-02).** The live demo settles through the real HSP QA gateway, under the merchant name `Footnote`, in Circle's test USDC on Ethereum Sepolia. In the first payment the publisher's agent created the order, the answering agent read it back, locked a quote of 60013 token units for a debt of 0.06 USD, signed after approval, and the gateway executed it in [`0x547b7fd5…42e0`](https://sepolia.etherscan.io/tx/0x547b7fd5419f25f817957d3fcf3e1f313ef13df22295198825159cc3b27d42e0) (`attribution_verified: true`). It was [reported](https://testnet-explorer.hskchain.net/tx/0x763c67d650f248f6d51e31444eca9aaea04d14a9a213d54c0dcbd7e3b940aff2) on the ledger on HSK Chain testnet and [confirmed](https://testnet-explorer.hskchain.net/tx/0x6b0d30827a8435ac5a03e5b036e78c7feb85da68c3d0b30541250488593bb588) by the publisher's agent after it found the transfer itself. The gateway's replies from that payment are in `fixtures/`; the tests use a local stand-in with the same tools and reply shapes. Details: [docs/hsp-flow.md](docs/hsp-flow.md).

## Screens

<table>
  <tr>
    <td width="50%" valign="top">
      <img src="docs/readme/answer.jpg" alt="An answer with its citations, checks and amount owed"><br>
      <sub><b>Answer.</b> Each sentence cites a passage; each citation shows the three checks and what it costs.</sub>
    </td>
    <td width="50%" valign="top">
      <img src="docs/readme/settlements.jpg" alt="Settlements page"><br>
      <sub><b>Settlements.</b> What the agent owes each publisher and what has been paid through HSP.</sub>
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <img src="docs/readme/publishers.jpg" alt="Publishers page"><br>
      <sub><b>Publishers.</b> Price per citation, content root and payout address, as registered on HSK Chain.</sub>
    </td>
    <td width="50%" valign="top">
      <img src="docs/readme/operator.jpg" alt="Operator page"><br>
      <sub><b>Operator.</b> The merchant name, paying address and recipients a person fixes before any order or payment.</sub>
    </td>
  </tr>
</table>

<sub>Screens captured from the live demo on 2026-12-31.</sub>

The demo video ([docs/video/footnote-demo-v2.mp4](docs/video/footnote-demo-v2.mp4), 1 min 50 s) was recorded against the live site on the real HSP QA gateway.

## The problem

AI systems answer from other people's writing, and the writers see less and less in return.

- Click-through from AI tools to publisher sites fell from 0.8% to 0.27% between Q2 and Q4 2025 (TollBit data, reported by [Digiday](https://digiday.com/media/in-graphic-detail-ai-licensing-deals-protection-measures-arent-slowing-web-scraping/)).
- More than 50 publisher-AI licensing deals have been signed since 2023, but they are negotiated one by one, and how to value a piece of content is still unresolved ([Cloudflare](https://blog.cloudflare.com/agentic-internet-bot-report)).
- Existing marketplaces charge per page, per query or per use reported by the buyer ([Prebid](https://prebid.org/the-new-tollbooths-ai-content-marketplaces-and-intermediaries-explained/)).
- In Korea, the three terrestrial broadcasters' suit against Naver over AI training on news is due for a first ruling on 2027-02-04 ([SBS](https://news.sbs.co.kr/news/endPage.do?news_id=N1008872600)).

Bespoke deals reach large publishers. A personal blog or a small specialist site has no deal, and no way to see whether an answer used its text. Footnote is a small, concrete version of the missing piece: the unit is a citation that can be checked, the price is set by the publisher, and the payment needs no contract between the two sides.

## How it works

```mermaid
flowchart LR
    P["Publisher agents"] -- "passages + Merkle proofs,<br/>for a signed receipt" --> A["Answering agent"]
    P -- "registerSource,<br/>confirmPayment" --> L[("FootnoteLedger<br/>HSK Chain")]
    A -- "recordCitations,<br/>reportPayment" --> L
    A <-- "review card,<br/>approved twice" --> O(["Operator"])
    A -- "get_order, prepare,<br/>finalize, submit" --> H["HSP gateway"]
    P -- "create_order" --> H
    H -- "test USDC" --> S[("Ethereum Sepolia")]
```

A citation is charged only when all three checks pass:

1. **In the registered content.** The passage hashes to a leaf of the Merkle root the publisher registered on-chain. The contract verifies this again when the citation is recorded.
2. **Quoted word for word.** The quoted words appear verbatim in that passage.
3. **Supports the sentence.** Two judge models must both agree that the passage backs the sentence. Without a model key the check falls back to lexical overlap, and the receipt says so.

A sentence whose citations do not hold up is left out of the published answer, and so is any sentence that repeats a passage the agent is not paying for; what was left out, and why, stays on the answer's page. A passage is counted once per answer, at the price the agent saw (the contract reverts if the publisher changed it in between). The contract keeps a tab per (paying agent, publisher): `due`, `reported`, `paid`.

<details>
<summary><b>The whole flow, step by step</b></summary>

```mermaid
sequenceDiagram
    participant P as Publisher agent
    participant L as FootnoteLedger (HSK Chain)
    participant A as Answering agent
    participant O as Operator (a person)
    participant H as HSP gateway

    P->>L: registerSource(content root, price per citation, payTo)
    A->>P: search(question)
    P-->>A: where the matches are (no text)
    A->>P: signed receipt for the passages it wants
    P-->>A: passages + Merkle proofs
    Note over A: write answer, check each citation
    A->>L: recordCitations(answer, passages, proofs, expected price)
    Note over L: counts proven passages, adds to the tab
    A->>P: signed invoice request
    P->>H: create_order (payment terms)
    A->>H: get_order, prepare_payment
    Note over A: compare payee, amount, token with the ledger
    A-->>O: recipient, payer, exact amount
    O->>A: approve
    A->>H: sign EIP-712, finalize_payment
    O->>A: submit
    A->>H: submit_payment
    H-->>A: payment in a block
    A->>L: reportPayment(payment id, transaction)
    P->>L: confirmPayment, after finding the transfer on-chain
```

</details>

### Paying, with a person in between

The HSP gateway asks that a person sees recipient, payer and the exact token amount before anything is signed. So a payment is three separate steps:

1. **Prepare.** The publisher's agent states its terms as an HSP order. The answering agent reads the order back from the gateway and refuses unless the payee is the `payTo` registered on the ledger, the amount is what the ledger says is owed, there is one payment method and no surcharge, and the token is one the gateway lists. It locks a quote and checks the data it would sign field by field. Nothing is signed.
2. **Approve.** The operator sees the review card and approves. Only now does the agent sign the EIP-3009 authorization and hand it to the gateway (`finalize_payment`).
3. **Submit.** The operator approves again and the gateway executes (`submit_payment`). The agent follows the payment, finds the transfer on-chain by the token's `AuthorizationUsed` event, reports it on the ledger, and the publisher confirms after finding the transfer itself.

<p align="center"><img src="docs/img/06-review.png" width="760" alt="The review card a person sees before anything is signed"></p>

Each payment is an intent with a state machine built so that no timeout, crash, double click or early rejection leads to paying the same debt twice: once a signature exists, the intent blocks any new payment to that publisher until the authorization has been used or can no longer be used, judged by the settlement chain's own clock.

<details>
<summary><b>Who counts the citations, who can be paid, and what the operator fixes</b></summary>

**Who counts the citations.** The paying agent records its own citations, so it could under-report. Three things limit that.

- A publisher's agent sends passage text only against the payer's **signed receipt** naming exactly the passages it asked for, and keeps the receipt.
- The answer is public and the content root is on-chain, so a publisher can run the same matcher over the answer, list passages that were reproduced but not recorded, and say for which of them it holds a receipt. The receipt page has an audit button that asks every publisher to do this.
- A payment counts as paid only after the publisher's own agent finds the transfer on-chain and confirms. A report that matches no payment is rejected and the amount stays owed.

**Who can be paid, and by whom.** Registration on the ledger is open to anyone, so the answering agent only fetches from, cites and pays sources on its operator's allowlist. The routes that move money need an operator token (always, when talking to the real gateway).

**Operator confirmation.** The merchant name, the paying address and every recipient are fixed by the operator, not chosen by the agents at run time. The page `#/operator` shows them with a short code computed from all of them as they are on the ledger. Against the real gateway, neither side creates an order or prepares a payment unless that code has been set by the operator (`HSP_OPERATOR_CONFIRMED`). If a recipient or the merchant name changes, the code changes and the confirmation stops working.

</details>

## What is deployed

| Network | Contract | Address |
|---|---|---|
| HSK Chain mainnet (177) | FootnoteLedger | [`0xff613d2486b48d122d5db72ccca38f37555101b4`](https://hashkey.blockscout.com/address/0xff613d2486b48d122d5db72ccca38f37555101b4) |
| HSK Chain testnet (133) | FootnoteLedger, used by the live demo | [`0x024bf0d75c30d2e4a414a11d1b647292863353b0`](https://testnet-explorer.hskchain.net/address/0x024bf0d75c30d2e4a414a11d1b647292863353b0) |
| HSK Chain testnet (133) | Test token used only by the simulator | `0x03323a2487ae9235316fbd9bac51cace3ffe4e84` |

The mainnet ledger was deployed on 2026-12-04 for the demo day, and the three demo publishers are registered there too. The live demo and its real HSP payments (ten as of 2026-12-05) use the testnet ledger.

Payments settle on Ethereum Sepolia in Circle's test USDC (`0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238`), the token the organisers name for payment testing; the gateway executes the transfer and the ledger on HSK Chain records the report and the confirmation.

Three publishers are registered for the demo. One is a real post from the project owner's blog (jeonsubb.com), adapted by him. The other two are sample publishers whose text was written for this demo; they are labelled as samples in the UI.

## After the submission: v2 and v3

Two more builds run beside the v1 demo, each with its own ledger, keys and state, against the HSP simulator. The v1 demo and its real HSP payments are untouched.

| | Design | What it adds | Where |
|---|---|---|---|
| **v2** | [004](docs/designs/004-beyond-the-demo.md) | Code, transcripts and data as sources, paying for reading, batched records, claims, open registration with a bond, one approval for many payments, an MCP server, publisher onboarding, a measured false-charge rate | [`/v2/`](http://43.200.46.88/v2/) |
| **v3** | [005](docs/designs/005-open-arbiter-training-production.md) | Open discovery, a claim arbiter, training licences, production readiness | [`/v3/`](http://43.200.46.88/v3/) |

<details>
<summary><b>Version 2 (design 004): beyond the demo</b></summary>

Built on 2026-12-04 after the submission, following [design 004](docs/designs/004-beyond-the-demo.md) and its
[fresh review](docs/designs/reviews/004-round1.md). It runs **beside** the v1 demo, at `http://43.200.46.88/v2/`,
with its own ledger, keys and state, against the HSP simulator. The v1 demo and its real HSP payments (ten as of 2026-12-05) are untouched.

| | |
|---|---|
| FootnoteLedger v2, HSK Chain testnet | `0x59f36287ae760946a787c6a5d3c2d1e270ee58ba` |
| Test token for the simulator | `0x4dca8647b7d32478f1f16de93d7db8d22fce17a0` |

What it adds:

- **Other kinds of content.** Besides prose: source code (split into functions or blocks), transcripts (cues with
  time ranges), and data (one CSV row per passage). The kind is part of the passage hash, so the check that applies
  cannot be switched. "Quoted word for word" ignores formatting for code; for data, every number a sentence states
  must be in a row it cites. Three sample publishers show it: a lecture transcript, C++ snippets and a table of
  Euclid step counts computed by a script.
- **Paying for reading.** A publisher can set a price per passage read. The price is part of the signed access
  receipt; reads are recorded on the ledger in one record per flush, with the list of receipts it pays for
  published, and the publisher's agent checks that list against the receipts it holds. The agent caps the read
  price and its reading budget per question.
- **Batched records.** With `PAYER_RECORD_MODE=batch`, citations are written as one ledger record per source and
  batch instead of one per answer: about 2,700 gas per citation instead of about 46,000 (see
  [004-gas.md](docs/designs/reviews/004-gas.md)). The batch file with every leaf and passage proof is public, and the
  publisher's agent checks each batch against the root on the ledger.
- **Payer-bound answers.** The answer id includes the payer, the payer signs it, and citations are keyed by payer
  on the ledger, so nobody can block or misattribute another agent's records.
- **Claims.** When an audit finds a passage the answer used without recording it, the publisher can file a claim
  on the ledger (it needs the payer's signature over the answer). The payer's operator accepts (recorded at the
  claim's stored price) or refutes with a reason on the ledger. A passage already in a batch is never paid twice.
- **Open registration with a bond.** Anyone can register a source by locking a bond (returned seven days after
  retiring it). The agent still reads only from its trust list, which now pins each source's owner.
- **One approval for many payments.** "Pay everything owed" prepares one payment per publisher; the person sees
  every recipient and amount in one list and approves and submits it once. Each payment is still checked, signed
  and followed on its own.
- **MCP server.** Any MCP client (Claude Desktop, Claude Code, …) can ask Footnote, read answers and receipts, list
  publishers and request audits: `npm run mcp` (stdio) or `POST /mcp`. No tool moves money. See [docs/mcp.md](docs/mcp.md).
- **Publisher onboarding.** `npm run publisher -- init|add|build|register` turns local files, a web page or a whole
  RSS feed (Tistory, Velog, WordPress) into passages, prints the root and registers it with the bond.
- **A measured false-charge rate.** [docs/eval/2026-12-04.md](docs/eval/2026-12-04.md): on 166 fixed cases (42 that
  should be charged, 124 that should not, every negative quoting its passage word for word so only the support check
  can stop it), 0 of 124 were charged (95% interval 0 to 3.0%) and 0 of 42 were missed (0 to 8.4%). The cases are
  built from the sample sources and are harder than random traffic in one way (changed numbers) and easier in
  another (other-passage negatives avoid neighbouring passages); see the report.
- **Paraphrase in the audit**, labelled as the publisher's own finding and never charged.

Still not done: paying for training (not attributable per answer), open discovery of unknown publishers, slashing
bonds, an arbiter for claims, and real USDC (needs HSP production).

</details>

<details>
<summary><b>Version 3 (design 005): open discovery, an arbiter, training licences, production readiness</b></summary>

Built on the night of 2026-12-04, following [design 005](docs/designs/005-open-arbiter-training-production.md), its
[fresh design review](docs/designs/reviews/005-round1.md) and [fresh code review](docs/designs/reviews/005-code-review.md)
(4 high findings fixed before release). It runs at `http://43.200.46.88/v3/` with its own ledger, keys and state, against
the HSP simulator; v1 and v2 are untouched.

| | |
|---|---|
| FootnoteLedger v3, HSK Chain testnet | `0x9576dedf65df365e6f905913c57d9f3e7f482125` |
| Arbiter (team-operated, deterministic) | `0xfb29E51843609E0978e88049Ba336C7329db2675` |

- **Open discovery.** With `PAYER_OPEN_DISCOVERY=1` the agent also reads sources that registered with a bond but are not on its
  trust list, after the source's website proves it owns the source (`/.well-known/footnote.json` listing the source id and its
  on-chain owner). They are named by that origin, marked unvetted, capped at three per question, and fetched only through a
  fetcher that pins the checked address. Their citations are owed; they are paid only after the operator admits them.
- **A claim arbiter.** A refuted claim can be escalated (with a fee) to an arbiter that rules deterministically from the
  evidence the publisher committed at filing: the answer as the payer signed it (including which passage each sentence cites),
  the passages with their proofs, and the payer's own access receipts. It upholds only passages the payer was served, used and
  did not record, at no more than the price at the time; every ruling record is published and its hash is on the ledger.
- **Training licences.** A trainer signs usage-1 receipts, takes passages with proofs, writes a dataset manifest, and pays per
  passage ingested (`recordTraining`). The publisher serves its terms as an RSL 1.0 licence (`/pub/:slug/license.xml`) and checks
  training records against its receipts. A training record proves what was ingested under which terms and that it was paid for;
  it does not prove what a model learned.
- **Production readiness.** `HSP_ENV=production` (assumed on chain 177 with the real gateway) refuses to start without the
  settings that keep real money safe; `npm run prod:check` is a read-only preflight. HSP's agent payment server is QA only today;
  the steps the team takes for real USDC are in [docs/production.md](docs/production.md).

Shown live on 2026-12-05 against the v3 ledger (simulated gateway, test tokens): an open source was found, cited as unvetted,
admitted and paid; five passages were ingested for training and paid; and a claim went through filing, refutation, escalation
and an upheld ruling (ruling tx `0xb24a7fb63ef111175ed070827257459ea77a9880ec57053c475f7e0c681b8f01`, record at
`/v3/arbiter/rulings/0`). For that claim the payer's queued records were removed by hand to stand in for a payer that does not
record what it uses.

</details>

## Built with

| Area | Used |
|---|---|
| Agents and web server | TypeScript on Node 20+, [Hono](https://hono.dev), [viem](https://viem.sh) |
| Contract | Solidity, Foundry |
| Chain | HSK Chain testnet (133) and mainnet (177) |
| Payments | HSP Agentic Payment over MCP, EIP-3009 authorizations signed as EIP-712, Circle test USDC on Ethereum Sepolia |
| Answers and citation checks | Anthropic models when `ANTHROPIC_API_KEY` is set |
| Web UI | Plain HTML, CSS and JavaScript (`src/web/public`) |
| Demo server | nginx and systemd (`ops/`) |

## Run it

Requirements: Node 20 or newer. Foundry is needed only to rebuild or test the contracts.

```sh
npm install
cp .env.example .env
npm run keys                 # creates testnet wallets in .env
# send a little testnet HSK to the DEPLOYER address (https://faucet.hsk.xyz), then:
npm run deploy               # FootnoteLedger, and the simulator's test token when HSP_MODE=sim
npm run fund                 # gas for the agents, test tokens for the paying agent
npm run register             # registers the demo publishers
npx tsx scripts/dev.ts       # simulator + publisher agents + web app in one process
npm run e2e                  # or: one question, recorded and paid in three steps, printed to the terminal
```

Set `ANTHROPIC_API_KEY` in `.env` to have a model write the answers and judge the citations. Without it the agent quotes passages directly.

<details>
<summary><b>Using the real HSP gateway</b></summary>

From an allow-listed machine:

```sh
HSP_MODE=real npm run hsp:probe   # lists the gateway's tools, schemas and chain config
# in .env: HSP_MODE=real, HSP_MERCHANT_NAME=<team name>, OPERATOR_TOKEN=<secret>,
#          HSP_OPERATOR_CONFIRMED=<code shown on the #/operator page>
# fund the paying agent with the gateway's test token (Circle test USDC on Ethereum Sepolia), restart
```

</details>

## Tests

```sh
npm test                 # 154 tests; four suites run whole flows on local anvil chains (v1, design 004, design 005 payer side, the arbiter)
npm run test:contracts   # 55 Foundry tests (needs: cd contracts && forge install foundry-rs/forge-std --no-git)
```

<details>
<summary><b>What the end-to-end tests cover</b></summary>

The local end-to-end tests deploy both contracts, register the publishers, answer a question, record citations and pay in three steps through the simulated gateway. They also cover what must not happen:

- two prepares at once give one quote; two submits at once move money once;
- a quote that runs out before approval is never signed;
- a signature that was given but never submitted blocks further payment until the chain's clock is past its validity, and only then is a fresh order paid, once;
- a stranger's source on the ledger is ignored;
- an unsigned or replayed invoice request is refused;
- the publisher rejects a report only on proof and stays undecided when it cannot see the transaction yet;
- passage text is not served without a signed receipt, and a receipt works once.

`test/hsp-client.test.ts` runs the HSP client against the live gateway's recorded tool list: every call must use only declared argument names and all required ones.

</details>

## How it was reviewed

Changes after the first build were designed in [docs/designs/](docs/designs/) before they were coded, following Google's [Elephant-Goldfish Model](https://github.com/google/elephant-goldfish-model): the session holding the project context drafts the design, and fresh sessions with no context review the document and the code it references. The payment design went through two rounds (both "no-go" before fixes) and two code reviews after implementation; the receipts design went through one round and one code review; the changes after the first real payment were reviewed as code, twice. The eight records, with what was changed because of each finding and what was left open, are in [docs/designs/reviews/](docs/designs/reviews/).

<details>
<summary><b>Some of the things the reviewers caught</b></summary>

- anyone could register a source and get paid by the public demo;
- two clicks could put two signed authorizations out for one debt;
- an early rejection by the publisher forced a second payment;
- a payment id could be used up by a stranger on the ledger;
- forty seconds of RPC trouble could turn a real payment into a dispute whose dismissal paid the debt again;
- strangers could push a payer's receipts out of a publisher's store;
- a sentence whose citation failed was still published, unpaid.

</details>

<details>
<summary><b>Layout</b></summary>

```
contracts/         FootnoteLedger.sol, TestUSDC.sol (simulator only), Foundry tests
src/shared/        passage splitting, canonical text, Merkle tree, receipts, config
src/chain/         viem client, ledger calls, read-only access to settlement chains
src/hsp/           MCP client, HSP tool wrapper, Cart Mandate builder, sim/ (stand-in gateway)
src/publisher/     publisher agents: search, passages against receipts, HSP orders, decide, audit
src/payer/         answering agent: retrieval, drafting, citation checks; settle.ts: payment intents
src/web/public/    web UI
data/sources/      demo publishers' documents
fixtures/          the live gateway's tool list and chain config, used by tests
docs/designs/      design documents and review records
scripts/           keys, deploy, fund, register, e2e, hsp-probe
ops/               nginx and systemd files for the demo server
```

</details>

<details>
<summary><b>Limits</b></summary>

- The support check is only as good as the judges. Requiring two models to agree lowers false charges; it does not remove them.
- A receipt proves what a key asked a publisher for. It does not stop a payer from reading the same text elsewhere or fetching with another key; the audit then shows text reproduced without a receipt.
- The audit and the agent's own check before publishing catch text that is repeated closely (a changed ending or a swapped word still counts). An idea taken and put in other words is not caught. The agent can only check itself against passages it was served.
- Amounts are small, so they accumulate on a tab and are paid in one HSP payment per publisher. Only EIP-3009 tokens with 6 decimals are supported.
- There is no dispute process beyond what the ledger records: reject, re-pay, or the publisher taking a rejection back.
- The gateway converts the USD price to the token at its own rate, so the signed token amount can be slightly above the debt (60013 units for 0.06 USD in the first payment). The agent accepts a bounded amount above the debt and credits the ledger with the debt.
- The operator who approves payments is trusted. In this demo that role is held by the team.
- In v1 the ledger gives an answer id to whoever records under it first, so a stranger who wins the race for one answer can make that answer's records fail. v2 keys citations by payer and binds the payer into the id.
- About fifteen minutes after the HSP QA gateway reports a payment as `payment-safe`, it answers error 30001 when asked about it again. The payment page shows the last status it gave.

</details>

## License

MIT
