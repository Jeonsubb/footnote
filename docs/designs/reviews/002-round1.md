# 002 review, round 1 (2026-12-02)

One zero-context reviewer (comprehension plus antagonistic review) read `002-access-receipts.md` (first draft)
and the files it references.

| # | Finding | Severity | Decision |
|---|---|---|---|
| 1 | The signer is not tied to the payer that owes: text can be fetched with throwaway keys and recorded with the real key. | high | Accepted as a stated limit, with mitigation: per-key and per-IP limits on served passages, and the audit says plainly when a passage was reproduced without any receipt from this payer. |
| 2 | A receipt is a bearer token for 300 seconds and the design publishes signatures. | high | Adopted. A receipt is served once (replay answers 409). Signatures are returned by the public receipts endpoint only after the window has passed. The answer API exposes receipt fields without the signature. |
| 3 | The audit matches receipts by index across content versions; indexes shift when content changes. | high | Adopted. Receipts store the text hash of each served passage; the audit matches on text hash. |
| 4 | The payer signs a root and index list supplied by the publisher without checking them. | high | Adopted. The payer signs only if source id and root equal the ledger's, every index is in range, and afterwards drops passages outside the signed set or failing the Merkle proof. |
| 5 | The evidence claim is stronger than what is signed (the signature precedes delivery; `servedAt` is the publisher's clock). | medium | Adopted. Wording is now "requested and was sent"; the audit reports the signed `issuedAt`. |
| 6 | Text is still available unsigned: the audit returns unrecorded text, short passages fit in the preview. | medium | Adopted. The audit returns index and a preview only; previews are capped at 40% of the passage. |
| 7 | Unbounded storage and synchronous rewrites; dedup by signature bytes is weak. | medium | Adopted. Dedup by receipt digest, a cap on stored receipts, request limits, a cap on audited text length. |
| 8 | The audit response change does not fit the existing shape. | medium | Adopted. A new field `passages` is added; existing fields keep their meaning. |
| 9 | `indexesHash` via packed encoding is ambiguous. | medium | Adopted. The struct carries `uint32[] indexes` natively. |
| 10 | Gather numbers contradict the code; order of hits and neighbours undefined. | medium | Adopted. All hits first, then neighbours by hit rank; numbers stated as deliberate. |
| 11 | "Content root changed" cannot happen as written; the real case is local content differing from the ledger. | low | Adopted. The publisher answers 409 when its content is not the registered one. |
| 12 | `access` cannot verify a receipt on its own (no root, chain id, ledger). | low | Adopted. |
| 13 | Status codes underspecified. | low | Adopted: 400 malformed, 401 bad signature, 409 conflict, 429 limits. |
| 14 | Clock skew; contract wallets. | low | Adopted: search returns server time; only externally owned accounts are supported, stated. |
