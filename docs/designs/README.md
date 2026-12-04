# Designs

Changes after the first build are designed here before they are coded, following Google's
[Elephant-Goldfish Model](https://github.com/google/elephant-goldfish-model): the session that holds the
project context drafts the design ("Elephant"), and fresh sessions with no context review the document and
the files it references ("Goldfish") for comprehension, weaknesses and implementation readiness.
Review reports are kept in [reviews/](reviews/), with what was changed because of them. After each
implementation a fresh session reviews the code against the design, and that report is kept too.

| Doc | Status | Reviews |
|---|---|---|
| [001 Real HSP gateway and approval before signing](001-real-hsp-and-approval.md) | implemented; first real payment made 2026-12-02 | [design 1](reviews/001-round1.md), [design 2](reviews/001-round2.md), [code](reviews/001-code-review.md), [code, second pass](reviews/001-recheck.md) |
| [002 Signed access receipts](002-access-receipts.md) | implemented | [design](reviews/002-round1.md), [code](reviews/002-code-review.md) |
| [003 After the first real payment](003-after-first-real-payment.md) | implemented | [code](reviews/003-code-review.md), [code, publishing rule](reviews/003-publish-review.md) |
| [004 Beyond the demo: adoption, measurement, cost, openness, other content](004-beyond-the-demo.md) | implemented; runs beside v1 at /v2/ | [design](reviews/004-round1.md), [gas](reviews/004-gas.md) |
| [005 Open discovery, a claim arbiter, training licences, production readiness](005-open-arbiter-training-production.md) | implemented; runs at /v3/ | [design](reviews/005-round1.md), [code](reviews/005-code-review.md), [gas](reviews/005-gas.md) |
