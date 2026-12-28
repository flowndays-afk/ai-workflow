# `@ai-workflow/orders` (`packages/orders`)

Pure, read-only order priority, dependency schedule, and queue snapshot evaluator for `ai-workflow`.

## Layout

- **Module version**: `1.0.0` (contract `1.0.0`)
- **Entrypoints**:
  - Local source: `packages/orders/index.mjs` (sibling `packages/contracts/index.mjs`)
  - Vendored host: `scripts/collab/orders/index.mjs` (sibling `scripts/collab/contracts/index.mjs`)
- **Legacy compatibility shim**: `core/order-priority.mjs` re-exports this module's full API for both local and vendored layouts and fails closed if the evaluator or its sibling contracts module is missing.

## Responsibilities

- Single source of truth for:
  - Priority header parsing and validation (`PRIORITY: P0..P3`, missing/invalid/duplicate handling, ignoring body sections after `## `).
  - Natural ID ordering (`7 < 10 < 39 < 39a < 39b < 100`).
  - Legacy downgrade rules (`newPriorityRuleMinId`) and `fixedP0Ids` overrides.
  - Iterative DFS cycle detection (including self-loops) without call-stack depth limits.
  - Direct and transitive dead-blocked detection for `NEW` orders.
  - Recursive fixed-point priority inheritance with deterministic `(rank, rootId, hops, viaId)` tie-breaking.
  - Global, Builder-claimable, and Reviewer-claimable queue ranking with role assignment and independence tracking.
  - 30-column tab-separated snapshot formatting for `core/handshake.sh` (`queue_snapshot_rows`).

## CLI Commands (read-only)

```text
node packages/orders/index.mjs snapshot --tip <ref> [--agent <name>] [--fixed-p0 <csv>] [--new-priority-min-id <n>] [--agents-re <re>] [--input <file|->] [--format tsv|json]
node packages/orders/index.mjs evaluate [--fixed-p0 <csv>] [--new-priority-min-id <n>] [--input <file|->]
```

## Dependency Boundary

- Zero external runtime dependencies.
- Imports only `../contracts/index.mjs`, `node:fs` (read-only CLI input), and `node:url`.
- Performs no writes, subprocess calls, network calls, `eval`, or dynamic imports.

## Trust Model & Rollback

`core/handshake.sh` never executes candidate copies of this module or honors caller-supplied override paths (`HS_ORDER_EVALUATOR`). Before evaluating the live queue, it extracts `orders/index.mjs` and its sibling `contracts/index.mjs` from the exact same layout on the trusted base Git ref with `GIT_NO_REPLACE_OBJECTS=1` into a private `0700` temp directory, and fails closed if either file is missing, non-regular, or tampered.

Rollback by reverting the PR and retaining the last approved trusted runtime pin.
