# Modular Architecture & Versioned Contracts (`v0.2.0` Plan)

This document defines the module boundaries, ownership, dependency direction, failure semantics, compatibility rules, legacy CLI adapters, and migration order for `ai-workflow` Milestone B (Orders #7–#11).

## Single Ledger Authority

**One Git ledger authority** governs workflow state across all modules:

- `work-orders` (order definitions, claims, starts, amendments, holds, and completion records)
- `plan-ids` (monotonically reserved order IDs)

No module introduced in Milestone B may maintain a parallel database, cache-as-truth, or out-of-band approval file. Modules read immutable Git commits/trees and return validated contract payloads; write mutations remain behind the guarded `core/handshake.sh` ledger protocol.

## Dependency Direction

Dependencies flow strictly downward toward `packages/contracts`:

```mermaid
flowchart TD
  CLI["bin/cli.mjs & core/handshake.sh"] --> VER["packages/verification (Order #9)"]
  CLI --> SIG["packages/handshake (Order #10)"]
  CLI --> PRI["packages/orders (Order #11)"]
  CLI --> REG["packages/registry (Order #8)"]
  DASH["core/order-dashboard.mjs"] --> PRI
  DASH --> SIG
  VER --> CON["packages/contracts (Order #7)"]
  SIG --> CON
  PRI --> CON
  REG --> CON
```

- `packages/contracts` has **zero** dependencies on `core/`, `bin/`, `scripts/`, or external npm packages.
- All packages declare explicit public entrypoints (`packages/<name>/index.mjs`) with zero runtime dependencies.
- Deep imports across package internals are forbidden.

## Module Ownership & Boundaries

| Module | Order | Responsibility | Allowed Dependencies | Public Entrypoint |
|---|---|---|---|---|
| `packages/contracts` | #7 | Versioned v1 schemas, fail-closed validators, merge-authorization guard, legacy adapters | None | `packages/contracts/index.mjs` |
| `packages/registry` | #8 | Validate module manifests and pinned compatible versions | `packages/contracts` | `packages/registry/index.mjs` |
| `packages/verification` | #9 | Verification planning and evidence emission (`verdict: 'tests-only'`) | `packages/contracts` | `packages/verification/index.mjs` |
| `packages/handshake` | #10 | Handshake signal codec with legacy interoperability | `packages/contracts` | `packages/handshake/index.mjs` |
| `packages/orders` | #11 | Single effective-priority and schedule evaluator for CLI & dashboard | `packages/contracts` | `packages/orders/index.mjs` |

## Failure Semantics

All validators in `packages/contracts` **fail closed** by throwing `ContractValidationError` with a stable `code` and optional `field` (missing options and unprintable values are also wrapped into `ContractValidationError` rather than raw `TypeError`):

| Code | Meaning |
|---|---|
| `UNKNOWN_MAJOR_VERSION` | `version` major is not `1` (e.g., `0.x.y`, `2.x.y`) |
| `MISSING_FIELD` | Required envelope, payload, timestamp, or `isolatedEnv` field is absent, null, or blank |
| `INVALID_TYPE` | Field has an unexpected JS type (e.g., non-object, non-array, non-boolean) |
| `INVALID_OID` | Commit/claim OID is not lowercase 64-hex (SHA-256) or 40-hex (SHA-1) |
| `INVALID_FORMAT` | Malformed semver, impossible calendar date or non-UTC ISO timestamp, order ID, branch prefix, actor, or exit code |
| `INVALID_STATUS` | Enum/status outside allowed v1 values, unsupported legacy tag, or contradictory `ok`/`resultStatus`/`status`/`exitCode` |
| `INVALID_BINDING` | Mixed SHA-1/SHA-256 OIDs in one record, same-actor non-`SWARM` builder/reviewer pair, or `passBindingValid !== true` |
| `STALE_EVIDENCE` | Evidence `baseCommit`, `candidateCommit`, or `expiresAt` no longer matches target |
| `SELF_REPORTED_PASS` | Verification evidence attempts to set `authorizesMerge: true` |

### Merge Authorization Invariant

`VerificationEvidence` always carries `verdict: 'tests-only'` and `authorizesMerge: false`. A self-reported test `PASS` alone **never** authorizes a merge.

> **Important**:
> - `canAuthorizeMerge()` returning `{ authorized: true }` is a **necessary precondition only** and **never** replaces the trusted `core/handshake.sh merge-pr` gate.
> - Callers **must** supply `expectedRuntimeCommit` from the owner-approved `SELF_HOST_PIN`, **never** from `evidence.runtimeCommit`.

`canAuthorizeMerge()` requires all of:

1. Identical `objectFormat` across `order`, `signal`, `evidence`, and `expectedRuntimeCommit`
2. `order.base === 'main'`, `order.mergePolicy === 'AUTO_AFTER_PASS'`, `order.workflow !== 'SWARM'`, neither `R3` nor `CRITICAL`, and `CROSS` restricted to `R1`/`R2`
3. `order.state === 'CLAIMED'`, any non-empty `order.after` dependencies present in caller-supplied `completedOrderIds` (derived from the Git ledger), and both builder and reviewer `STARTED` with non-null claims
4. `signal.branch === order.branch` and `signal.source === 'commit'` (PR comments cannot authorize merges)
5. Independent reviewer `PASS` signal (`signal.reviewerAgent === order.reviewerAgent && signal.reviewerAgent !== order.builderAgent`) with `mergeDirective === 'squash'` and `deployDirective === 'NO'`
6. Matching `baseSha` and `readySha`/`commitSha`
7. Trusted, isolated, fresh `pass` verification evidence: `evidence.runtimeCommit === expectedRuntimeCommit` (from `SELF_HOST_PIN`), `evidence.isolatedEnv === true`, `exitCode === 0`, non-null `expiresAt`, `recordedAt <= now`, and passing `assertEvidenceNotStale()`

**Known limits of `canAuthorizeMerge()` (enforced only by `core/handshake.sh merge-pr`):**

- This pure module has no access to `workflow.config.json`, so it cannot inspect `paths.forcedR3` or `paths.trustRoot`. An `AUTO_AFTER_PASS` order declared `R2` with a forced-R3 path (such as `package.json`) in `writeScope` can pass this guard while `core/handshake.sh merge-pr` blocks it.
- `OrderSnapshot` v1 does not carry pending `DECISION_NEEDED`, order-level `DEPLOY`, `MERGE_CLASS`, `REVERSIBLE`, `DECISION_BASIS`, `BUILDER_MODEL`/`REVIEWER_MODEL`, or a custom default branch (`HS_DEFAULT_BRANCH`). Those checks remain strictly enforced by `core/handshake.sh merge-pr`.

## Compatibility & Versioning Rules

- **Strict semver (`X.Y.Z`)**: Major version `1` (`1.x.y`) is supported. Unknown major versions fail closed (`UNKNOWN_MAJOR_VERSION`).
- **Additive minor evolution**: New optional fields within `1.x.y` must preserve existing required fields and defaults. To support additive minor versions, unknown extra fields on `1.x.y` payloads are intentionally dropped from the frozen normalized output (documented trade-off vs strict unknown-key rejection), while unknown major versions and invalid known fields always fail closed. Removing or renaming required fields requires a major bump (`2.0.0`).
- **Dual Git object formats**: Every OID field accepts lowercase 64-hex (SHA-256) and 40-hex (SHA-1). All OIDs within a single contract object must share the same `objectFormat`.
- **Legacy CLI compatibility**: Existing CLI outputs (`core/handshake.sh`, `core/order-dashboard.mjs`, `bin/cli.mjs`) are unchanged by Order #7.

## Legacy Format Adapters

| Existing Format | Adapter | Output Contract |
|---|---|---|
| `core/order-dashboard.mjs` `parseBranchSignal()` output (display `sha` is 7 chars; `committedAt` may carry timezone offset) | `adaptLegacySignal(legacy, { branch, commitSha, createdAt })` | `ai-workflow.handshake-signal` v1 (full `commitSha` required; offset timestamps converted to UTC; missing timestamp throws `MISSING_FIELD`; `PASS` requires `passBindingValid === true`; single-line `summary` with no CR/LF; preserves `BUILD:MINOR_FIX` and `SYNC:(PROPOSE\|DECIDE\|TALK)`) |
| `core/order-dashboard.mjs` `parseLedgerCommits()` order record (does **not** emit `writeScope`) | `adaptLegacyOrderSnapshot(legacy, { ledgerTipSha, capturedAt, writeScope })` | `ai-workflow.order-snapshot` v1 (maps `'OPEN'` roles to `null`/`'OPEN'`; requires explicit `state`, `base`, `priority`, `risk`, `workflow`, `mergePolicy`, `writeScope` via record or `options.writeScope`, and `capturedAt` with no silent defaults; supports `CROSS`, `SWARM`, `CRITICAL`) |
| `scripts/self-host.mjs` `runPinnedGate()` result object | `adaptLegacyVerificationResult(raw, { recordedAt, expiresAt, isolatedEnv })` | `ai-workflow.verification-evidence` v1 (rejects non-integer `status`/`exitCode`, `status`/`exitCode` mismatches, and `ok`/`resultStatus` contradictions; requires explicit boolean `isolatedEnv` and `recordedAt`; always `verdict: 'tests-only'`, `authorizesMerge: false`) |
| `ai-workflow.handshake-signal` v1 | `formatSignalSubject(signal)` | Single-line canonical commit subject (`[BUILD:READY:N] ...`, `[BUILD:MINOR_FIX] ...`, `[SYNC:PROPOSE\|DECIDE\|TALK:BUILDER\|REVIEWER] ...`, `[REVIEW:PASS] ...`, etc.; CR/LF rejected) |

Note: Raw `verify-local-merge` stdout text is not an accepted input to `adaptLegacyVerificationResult()` (Order #9 will define structured verification output emission).

## Independent Module Tests

Run the contracts module standalone or via the full verification gate:

```sh
# Standalone contracts test suite
node --test tests/contracts.test.mjs
# or
npm run test:contracts

# Full repository verification (includes every packages/**/*.mjs in syntax-check, leak-check, examples, and tests)
npm run verify
```

## Milestone B Migration Order (Complete)

1. **Order #7 (`packages/contracts`, PR #7)**: Define v1 contracts, validators, merge guard, synthetic fixtures, and legacy adapters.
2. **Order #8 (`packages/registry`, PR #9)**: Validate module manifests and pinned compatible versions against `packages/contracts`.
3. **Order #9 (`packages/verification`, PR #10)**: Extract verification planning and evidence generation behind the existing CLI.
4. **Order #10 (`packages/handshake`, PR #11)**: Extract handshake signal codec with full legacy interoperability.
5. **Order #11 (`packages/orders`, PR #13)**: Unify live queue and dashboard priority evaluation onto one module.

> **Rollback**: Revert any individual PR on `main` through independent review in reverse dependency order while keeping the last owner-approved `SELF_HOST_PIN` (`2ed7e69b604e7064a577e7868e5f28599951b7664552be298ea5973160a7c6ef` or newer) and leaving ledger history untouched. See [`docs/v0.2.0-acceptance.md`](../v0.2.0-acceptance.md) for the full Milestone B acceptance record.
