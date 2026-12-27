# `@ai-workflow/contracts` (`packages/contracts`)

Versioned v1 data contracts, fail-closed validators, merge-authorization guards, and pure legacy format adapters for `ai-workflow`.

- **Dependencies**: None (zero external runtime deps; zero imports from `core/`, `bin/`, or `scripts/`).
- **Authority**: Read-only schema layer. Git ledger branches (`work-orders`, `plan-ids`) remain the sole source of truth. `canAuthorizeMerge()` requires `expectedRuntimeCommit` from the owner-approved `SELF_HOST_PIN` (never from `evidence.runtimeCommit`), and returning `{ authorized: true }` is a necessary precondition only — it never replaces the trusted `core/handshake.sh merge-pr` gate.
- **Public entrypoint**: `packages/contracts/index.mjs`.
- **Synthetic fixtures**: `packages/contracts/fixtures/index.mjs` (valid and invalid SHA-1 and SHA-256 payloads).
- **Standalone test**: `node --test tests/contracts.test.mjs` (or `npm run test:contracts`).

See [docs/architecture/modules.md](../../docs/architecture/modules.md) for ownership, failure semantics, compatibility rules, and the Milestone B migration order.
