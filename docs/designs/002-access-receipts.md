# 002 Signed access receipts

- Status: implemented. Revised after review round 1 ([reviews/002-round1.md](reviews/002-round1.md))
- Date: 2026-12-02
- Touches: `src/shared/receipt.ts` (new), `src/publisher/server.ts`, `src/payer/agent.ts`, `src/payer/types.ts`,
  `src/payer/server.ts` (relays only), `src/web/public/app.js`, tests

## Background

A **publisher agent** (`src/publisher/server.ts`) serves passages of its documents, each with a Merkle proof
against the content root it registered on the `FootnoteLedger` contract. The **payer** (the answering agent,
`src/payer/agent.ts`) asks publishers for passages relevant to a question (`gather()`), writes an answer that
cites them and records on the ledger the citations that pass its checks; recorded citations are what it pays
for. A passage is `(sourceId, index)`: `sourceId` is the bytes32 id of the publisher's source, `index` the
passage's position in it (`src/shared/corpus.ts`). Indexes are positional, so they change when content changes;
the content root identifies a version of the content.

## Problem

The payer records its own citations, so it decides what it owes. A publisher can audit a public answer against
its own text (`audit()`), but it cannot show that the payer ever received a passage from it:
`GET /pub/:slug/search` hands out full text to anyone, with no trace. Separately, search returns isolated
sentences, and the sentence that answers a question is often next to the one that matches the query.

## Goals

- A publisher sends full passage text only against the payer's signature naming exactly which passages it is
  asking for. The publisher keeps the signature.
- An audit can say, for each reproduced passage, whether this payer signed for it and when.
- The payer is offered the neighbours of each hit.

## Non-goals

- Stopping a payer from reading the same text elsewhere, or from fetching with one key and recording with
  another. The receipt proves what a key asked this publisher for and was sent. An audit that finds text
  reproduced with no receipt from the payer says exactly that.
- Receipts on-chain, changes to the ledger contract, contract wallets (signatures are checked as ECDSA
  signatures of externally owned accounts).

## Design

### Receipt (`src/shared/receipt.ts`)

EIP-712. Domain `{ name: "Footnote", version: "1", chainId: <ledger chain id>, verifyingContract: <ledger address> }`.

```
AccessReceipt(bytes32 sourceId,bytes32 contentRoot,address payer,uint32[] indexes,uint64 issuedAt,bytes32 nonce)
```

`indexes` is sorted ascending without duplicates (`normalizeIndexes`). `issuedAt` is Unix seconds (a bigint
when signing, a number in JSON). `nonce` is 32 random bytes, so two requests for the same passages in the same
second are two receipts. Exports: `normalizeIndexes`, `receiptTypedData(fields)`, `receiptDigest(fields)`
(the EIP-712 hash, used as the receipt's id), `signReceipt(account, fields)`, `verifyReceipt(fields, signature)`,
`keepVerified(reply, signedIndexes, sourceId, root)` (what a payer keeps of a publisher's reply) and
`evictReceipts(list, caps)` (how a publisher keeps its store bounded).

### Publisher

`GET /pub/:slug/search?q=&k=` returns `{ sourceId, contentRoot, serverTime, hits }`; a hit is
`{ index, doc, preview, neighbors }`, in rank order (no score: a score would let a caller test which words a
passage contains). `preview` is the first `min(24, floor(length * 0.4))` characters
plus `…`. `neighbors` are the passages within two positions of the hit in the same document, nearest first
(one position turned out too narrow: an explanation often runs for two or three sentences after the one that
matches the query). No text, no proofs.

`POST /pub/:slug/passages`, body `{ payer, indexes, issuedAt, nonce, signature }` (a JSON object, at most 256 KB):

| Check | Status on failure |
|---|---|
| `payer` is an address; `indexes` is an array of 1 to 16 integers, each `0 <= i < passageCount` | 400 |
| `nonce` is 32 bytes of hex | 400 |
| `issuedAt` at most 300 s behind and 30 s ahead of the publisher's clock | 401 |
| signature recovers to `payer` for `{ sourceId, contentRoot: <publisher's root>, payer, indexes, issuedAt, nonce }` | 401 |
| the publisher's root equals the root registered on the ledger (cached for a minute, re-read before refusing) | 409 "content is not the registered version" |
| this receipt (by digest) was not served before | 409 "receipt already used" |
| per-IP request limit and per-payer daily passage limit (400) | 429 |

On success it stores `{ digest, payer, sourceId, chainId, ledger, contentRoot, indexes, textHashes, issuedAt, nonce,
signature, servedAt, known }` in `receipts-<slug>.json` and returns `{ passages: [{ sourceId, index, doc, url, text, textHash, proof }] }`.

The store is bounded without letting strangers erase evidence. `known` is whether the signer has ever owed this
source anything on the ledger (read from the tab, cached five minutes). Each key keeps its newest 600 receipts;
when the list is over 5000, receipts of keys that are not `known` are dropped first, oldest first; a receipt young
enough to be replayed (330 s) is never dropped, and above 10,000 new receipts are refused with 429.

The per-IP limits use the socket's address. A forwarded-for header is believed only when the socket is this
machine (the reverse proxy), and then only its last entry.

`GET /pub/:slug/passages/:index` is removed.

`GET /pub/:slug/receipts?payer=0x…`: that payer's receipts, newest first, at most 100, each
`{ digest, payer, sourceId, contentRoot, chainId, ledger, indexes, issuedAt, nonce, servedAt, signature? }`, which is
everything needed to verify it without this agent's settings. `signature` is included only when
`issuedAt` is more than 300 s old, so a published receipt can never be replayed.

`POST /pub/:slug/audit`, body `{ answerText, recorded, payer? }` (`answerText` at most 20,000 characters, rate
limited per address; an invalid `payer` is a 400). `recorded` is a list of `{ index, textHash }`: a recorded
passage is matched by the hash of its text, so the audit holds after the content changes (a bare number is still
accepted and means an index in the current version).
Existing fields keep their meaning except that `unrecorded` items carry a `preview` instead of the full text.
New: `passages: [{ index, recorded, issuedAt, receiptDigest }]`, one per reproduced passage, where `issuedAt` and
`receiptDigest` are the signed time and id of the earliest receipt from `payer` whose `textHashes` contain that
passage's text hash, or `null`;
and `signedFor`, the number of distinct passage texts `payer` has signed for here. Matching on text hash keeps
the audit correct across content versions.

### Payer (`gather()` in `src/payer/agent.ts`)

For each trusted publisher:

1. `GET search?k=6`. Skip the publisher unless the reply's `sourceId` is the publisher's and its `contentRoot`
   equals the root on the ledger.
2. Wanted indexes: all hits in rank order, then their neighbours in hit-rank order; first 12 distinct; each
   below the ledger's `passageCount`.
3. Passages already held from an earlier answer (kept in memory by source, content root and index) are reused
   and not signed for again, so repeated questions do not use up the publisher's daily allowance.
4. Sign one receipt for the rest (`issuedAt` = now, a fresh `nonce`) and `POST passages`. The receipt is written
   into the answer before the request is sent, because the signature leaves the machine either way.
5. Keep a returned passage only if its index was signed for, its `sourceId` matches, its proof is a list of
   32-byte values and verifies against the ledger's root; one passage per index; a malformed entry is skipped
   without discarding the others (`keepVerified`).

Kept passages are ranked with the payer's own scorer; the top 14 become candidates (previously 8 hits per
publisher and 12 candidates). The answer record gains
`access: { slug, publisher, sourceId, contentRoot, chainId, ledger, indexes, issuedAt, digest, nonce, status,
verified, error?, reused? }[]`: `status` is `served` or `failed` (signed, but the publisher did not deliver, with
the reason in `error`), `verified` lists the signed passages that arrived and proved, and `reused` marks an
earlier receipt whose passages were used again. Signatures
are not stored in the answer record; the publisher holds them. `auditAnswer()` sends `payer` and the recorded passages with their text hashes.

### Web UI

The receipt page lists "Signed for N passages from <publisher>" per `access` entry (older answers have none).
The audit table shows, per publisher, how many reproduced passages the payer had signed for.

## Failure cases

| Case | Behaviour |
|---|---|
| Publisher's content differs from the ledger | payer skips it at step 1; a direct request gets 409 |
| Same receipt sent twice | 409, nothing served |
| Signed by another key, or stale | 401 |
| Publisher returns a passage that was not signed for or fails its proof | dropped by the payer |
| Publisher unreachable or refusing | contributes no passages; the answer uses the others |

## Testing

- `test/receipt.test.ts`: normalisation; digest independent of index order; a receipt verifies for its signer
  only; changing any field breaks it.
- `test/e2e-local.test.ts`: after an answer every recorded index is covered by a stored receipt; search returns
  no text; replay 409; wrong signer and stale 401; out-of-range or too many indexes 400; the audit reports a
  signed time for recorded passages.
