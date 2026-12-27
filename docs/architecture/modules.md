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
  CLI --> SIG["packages/signal-codec (Order #10)"]
  CLI --> PRI["packages/order-priority (Order #11)"]
  CLI --> MAN["packages/module-manifest (Order #8)"]
  DASH["core/order-dashboard.mjs"] --> PRI
  DASH --> SIG
  VER --> CON["packages/contracts (Order #7)"]
  SIG --> CON
  PRI --> CON
  MAN --> CON
```

- `packages/contracts` has **zero** dependencies on `core/`, `bin/`, `scripts/`, or external npm packages.
- All packages declare explicit public entrypoints (`packages/<name>/index.mjs`) with zero runtime dependencies.
- Deep imports across package internals are forbidden.

## Module Ownership & Boundaries

| Module | Order | Responsibility | Allowed Dependencies | Public Entrypoint |
|---|---|---|---|---|
| `packages/contracts` | #7 | Versioned v1 schemas, fail-closed validators, merge-authorization guard, legacy adapters | None (Node built-ins unnecessary) | `packages/contracts/index.mjs` |
| `packages/module-manifest` | #8 | Validate module manifests and pinned compatible versions | `packages/contracts` | `packages/module-manifest/index.mjs` |
| `packages/verification` | #9 | Verification planning and evidence emission (`verdict: 'tests-only'`) | `packages/contracts` | `packages/verification/index.mjs` |
| `packages/signal-codec` | #10 | Parse/render handshake signals with legacy interoperability | `packages/contracts` | `packages/signal-codec/index.mjs` |
| `packages/order-priority` | #11 | Single effective-priority and schedule evaluator for CLI & dashboard | `packages/contracts` | `packages/order-priority/index.mjs` |

## Failure Semantics

All validators in `packages/contracts` **fail closed** by throwing `ContractValidationError` with a stable `code` and optional `field`:

| Code | Meaning |
|---|---|
| `UNKNOWN_MAJOR_VERSION` | `version` major is not `1` (e.g., `0.x.y`, `2.x.y`) |
| `MISSING_FIELD` | Required envelope or payload field is absent, null, or blank |
| `INVALID_TYPE` | Field has an unexpected JS type (e.g., non-object, non-array, non-boolean) |
| `INVALID_OID` | Commit/claim OID is not lowercase 64-hex (SHA-256) or 40-hex (SHA-1) |
| `INVALID_FORMAT` | Malformed semver, ISO-8601 UTC timestamp, order ID, branch prefix, actor, or exit code |
| `INVALID_STATUS` | Enum/status outside allowed v1 values or inconsistent `status`/`exitCode` |
| `INVALID_BINDING` | Mixed SHA-1/SHA-256 OIDs in one record or same-actor builder/reviewer pair |
| `STALE_EVIDENCE` | Evidence `baseCommit`, `candidateCommit`, or `expiresAt` no longer matches target |
| `SELF_REPORTED_PASS` | Verification evidence attempts to set `authorizesMerge: true` |

### Merge Authorization Invariant

`VerificationEvidence` always carries `verdict: 'tests-only'` and `authorizesMerge: false`. A self-reported test `PASS` alone **never** authorizes a merge. `canAuthorizeMerge()` requires all of:

1. `order.mergePolicy === 'AUTO_AFTER_PASS'` (and neither `R3` nor `CRITICAL`)
2. `order.state === 'CLAIMED'`
3. Independent reviewer `PASS` signal (`reviewerAgent !== builderAgent`) with `mergeDirective === 'squash'` and `deployDirective === 'NO'`
4. Matching `baseSha` and `readySha`/`commitSha`
5. Fresh `pass` verification evidence (`exitCode === 0`) passing `assertEvidenceNotStale()`

## Compatibility & Versioning Rules

- **Strict semver (`X.Y.Z`)**: Major version `1` (`1.x.y`) is supported. Unknown major versions fail closed (`UNKNOWN_MAJOR_VERSION`).
- **Additive minor evolution**: New optional fields within `1.x.y` must preserve existing required fields and defaults. Removing or renaming required fields requires a major bump (`2.0.0`).
- **Dual Git object formats**: Every OID field accepts lowercase 64-hex (SHA-256) and 40-hex (SHA-1). All OIDs within a single contract object must share the same `objectFormat`.
- **Legacy CLI compatibility**: Existing CLI outputs (`core/handshake.sh`, `core/order-dashboard.mjs`, `bin/cli.mjs`) are unchanged by Order #7.

## Legacy Format Adapters

| Existing Format | Adapter | Output Contract |
|---|---|---|
| `core/order-dashboard.mjs` `parseBranchSignal()` output (display `sha` is 7 chars) | `adaptLegacySignal(legacy, { branch, commitSha, createdAt })` | `ai-workflow.handshake-signal` v1 (full `commitSha` required; short SHA fails closed) |
| Order header + ledger record (`order-dashboard` / `order-priority`) | `adaptLegacyOrderSnapshot(legacy, { ledgerTipSha, capturedAt })` | `ai-workflow.order-snapshot` v1 |
| `scripts/self-host.mjs gate` / `verify-local-merge` summary | `adaptLegacyVerificationResult(raw, { recordedAt, expiresAt })` | `ai-workflow.verification-evidence` v1 (`verdict: 'tests-only'`, `authorizesMerge: false`) |
| `ai-workflow.handshake-signal` v1 | `formatSignalSubject(signal)` | Canonical commit subject (`[BUILD:READY:N] ...`, `[REVIEW:PASS] ...`, etc.) |

## Independent Module Tests

Run the contracts module standalone or via the full verification gate:

```sh
# Standalone contracts test suite
node --test tests/contracts.test.mjs
# or
npm run test:contracts

# Full repository verification (includes packages/**/*.mjs syntax check, leak-check, examples, and tests)
npm run verify
```

## Milestone B Migration Order

1. **Order #7 (`packages/contracts`)**: Define v1 contracts, validators, merge guard, synthetic fixtures, and legacy adapters. (Current PR.)
2. **Order #8 (`packages/module-manifest`)**: Validate module manifests and pinned compatible versions against `packages/contracts`.
3. **Order #9 (`packages/verification`)**: Extract verification planning and evidence generation behind the existing CLI.
4. **Order #10 (`packages/signal-codec`)**: Extract handshake signal parsing/formatting with full legacy interoperability.
5. **Order #11 (`packages/order-priority`)**: Unify live queue and dashboard priority evaluation onto one module.

> **Rollback**: Revert any individual PR on `main` through independent review while keeping the last owner-approved `SELF_HOST_PIN` (`2ed7e69b604e7064a577e7868e5f28599951b7664552be298ea5973160a7c6ef` or newer) and leaving ledger history untouched.
