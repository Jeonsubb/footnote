# Moving to real money

Status, 2026-12-05: Footnote has made nine real payments through HSP's agent payment server, which is a QA
service for testnets (`mcp-qa.hashkeymerchant.com`). HashKey's merchant documentation lists three environments
for the merchant API: QA (testnet and mainnet tokens), staging and production (mainnet tokens only, at
`merchant.hashkey.com`). Real USDC needs the production side, and that needs merchant onboarding that only the
team can do. Everything below that Footnote can do on its own is built; the steps that need the team, money or a
signature are marked.

## 1. Onboarding (the team)

1. **Team:** generate the merchant key pair (secp256k1, ES256K), keep the private key on the server only.
2. **Team:** submit the organisation details and the public key, verify the email, create an application and
   obtain the app key and secret from the merchant console.
3. **Team:** ask HashKey whether the agent payment MCP server is offered in production for this merchant, and
   for its URL. Footnote talks to the gateway only through its MCP tools (`get_chain_config`, `create_order`,
   `get_order`, `prepare_payment`, `finalize_payment`, `submit_payment`, `query_payment`); a test checks the
   client against the recorded tool list, and `npm run hsp:drift` compares it with a live server.

## 2. Ledger and publishers (done, mainnet)

FootnoteLedger v1 is on HSK Chain mainnet at `0xff613d2486b48d122d5db72ccca38f37555101b4` with the three demo
publishers. For production, deploy the current contract (v3) to chain 177 the same way (`npm run deploy` with
`CHAIN_ID=177`, `RPC_URL=https://mainnet.hsk.xyz`), register the publishers (`npm run register`), which writes
`deployments/sources-177.json` with each source's owner for the trust list. **Costs real HSK for gas.**

## 3. Settings

```
HSP_ENV=production            # turns on the checks below at startup
HSP_MODE=real
HSP_MCP_URL=<production MCP URL from step 1.3>
HSP_MERCHANT_NAME=<merchant name>
HSP_CHAIN_ID=<settlement chain id>   HSP_COIN=USDC
RPC_URL_<settlement chain id>=<RPC>
CHAIN_ID=177  RPC_URL=https://mainnet.hsk.xyz  LEDGER_ADDRESS=<v3 on 177>
OPERATOR_TOKEN=<24+ characters>
PAYER_MAX_PER_SETTLEMENT=1000000  PAYER_MAX_PER_DAY=5000000   # $1 and $5; raising them needs PROD_RAISE_CAPS=yes
```

With `HSP_ENV=production` the services refuse to start unless the ledger is on chain 177, the gateway URL is set
explicitly and is not the QA one, the operator token and confirmation are set, the settlement chain has its own
RPC and is not a testnet, and the caps are within the limits above. The web app shows a "real money" banner.

## 4. Preflight (read-only)

`npm run prod:check` prints PASS or FAIL for: the settings above; the gateway reachable and its tools matching
the recorded schemas; an EIP-3009 USDC with 6 decimals listed for the settlement chain; the ledger reachable;
every trusted source registered, active and owned by the address the trust list pins; HSK for gas; USDC on the
settlement chain; caps; the operator confirmation matching the merchant name, payer and recipients as they are
on the ledger now; every tab readable. It sends nothing.

## 5. Funding and the first payment (the team)

1. **Team, real money:** send USDC to the payer on the settlement chain, and a little HSK on chain 177 to the
   payer and each publisher key for gas.
2. Open the operator page, compare merchant name, payer and recipients with what you expect, and set
   `HSP_OPERATOR_CONFIRMED` to the code shown.
3. Run `npm run prod:check` until it passes.
4. **Team, real money:** make one small payment by hand (Settlements, prepare, approve, submit) and check it on
   both chains before leaving the site open.

The QA demo and v2 stay on testnet; nothing in this document changes them.
