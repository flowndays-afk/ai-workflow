# `@ai-workflow/verification` (`packages/verification`)

Pure verification gate planning, policy/check binding, and evidence normalization module for `ai-workflow` (`v0.2.0` plan, Order #9).

## Public API

Entrypoint: `packages/verification/index.mjs` (vendored layout: `scripts/collab/verification/index.mjs`).

Depends strictly on `packages/contracts/index.mjs` (resolved as `../contracts/index.mjs` in source, vendored, and trusted-extracted layouts) and Node.js built-ins. Zero external runtime dependencies, zero network calls, zero subprocesses, and zero filesystem writes.

- `planVerification(input)` — Evaluates suite (`standard` / `full`), branch safety (`hotfix/*`, release branch, detached HEAD, candidate OID binding), worktree cleanliness, and changed-file classification into a digest-bound `ai-workflow.verification-plan` v1 object.
- `validateVerificationPlan(plan)` — Re-validates a serialized plan and verifies `planDigest` integrity.
- `normalizeVerificationEvidence(input)` — Binds check execution outcomes to a validated plan, runtime commit, policy digest, plan digest, checks digest, and evidence digest, emitting a contract-compatible `ai-workflow.verification-evidence` v1 record with `verdict: 'tests-only'` and `authorizesMerge: false`.
- `verifyEvidenceBinding(evidence, expectations)` — Rejects stale, unisolated, failing, tampered, missing-check, wrong-command, or replayed evidence across different base commits, candidate commits, runtime commits, policies, plans, or check sets.
- `branchForbidsBuildSkip(branchName, releaseBranch)` / `isValidBranchName(branchName)` — Branch gate-selection helpers matching `core/verify-local-ci.sh`.
- `computePolicyDigest(policy)` / `computePlanDigest(planBody)` / `computeChecksDigest(checks)` / `computeEvidenceDigest(payload)` — Deterministic SHA-256 digests over canonicalized JSON.

## CLI

```sh
node packages/verification/index.mjs plan [--input <file>] [--format json|shell]
node packages/verification/index.mjs evidence [--input <file>]
node packages/verification/index.mjs verify-evidence [--input <file>]
```

## Security Invariants

- Both `core/handshake.sh` and `core/verify-local-ci.sh` extract `verification/index.mjs` and its sibling `contracts/index.mjs` strictly from the trusted base Git ref (same layout — never mixed, never from a candidate working tree, never symlinks or submodules).
- `core/verify-local-ci.sh` removes any pre-existing `HS_EVIDENCE_OUT` before any check can fail, disables Git replace objects (`GIT_NO_REPLACE_OBJECTS=1`) for trusted Git reads, captures the SHA-256 digests of the frozen `plan.json`, `verification/index.mjs`, and `contracts/index.mjs` in shell variables before candidate checks run, parses all post-gate failure handling and exits inside one compound block before candidate code runs, and re-extracts both modules from the base commit OID into a fresh private `0700` directory after checks finish—refusing to emit evidence if any SHA-256 digest differs. As documented in `docs/self-host.md`, this is not an OS sandbox against a hostile same-user process.
- `core/verify-local-ci.sh` emits `expiresAt: null` by default (no implicit TTL policy is invented); `verifyEvidenceBinding()` keeps `requireExpiry: true` by default, so callers verifying raw gate output without an expiry must pass `{ requireExpiry: false }`. Callers must pass `expectedPolicyDigest`, `expectedPlanDigest`, `expectedLocalGateCommand`, and `expectedChecks` for full binding enforcement (omitting any optional expectation skips that assertion).
- `authorizesMerge` is always `false` and `verdict` is always `'tests-only'`. Verification evidence never authorizes a merge on its own.
- Dual SHA-1 (40-hex) and SHA-256 (64-hex) OIDs are supported, with strict same-format binding.

## Tests

```sh
node --test tests/verification.test.mjs
```
