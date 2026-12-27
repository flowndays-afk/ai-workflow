# Security Model

`ai-workflow` assumes that candidate branches, PR descriptions, Issue comments, and historical logs are **untrusted data**. Policy enforcement is designed to fail closed whenever inputs are ambiguous, malformed, or missing from the trusted default branch.

## 1. Threat Model & Trust Boundaries

| Surface | Trust Level | Mitigation |
| --- | --- | --- |
| Default branch (`origin/<default>`) | Trusted baseline | All config, policy checks, `handshake.sh`, `verify-local-ci.sh`, and `review-carryover.mjs` are extracted directly via `git show origin/<default>:<path>`. |
| Candidate branch working tree | Untrusted | Never executed as policy or verification logic. Local edits to config, CI wrappers, or skill rules do not apply to the PR being verified. |
| PR / Issue / comment text | Untrusted data | Never parsed as shell commands, permission grants, or policy overrides. |
| Symlinks and Git submodules | Forbidden in managed trees | `sync-agent-skills.mjs`, `bin/cli.mjs`, `scripts/leak-check.mjs`, and `core/handshake.sh` reject symlinks and gitlinks in managed paths and `BATCH-WO` diffs. |
| Shared GitHub accounts | Weak attribution | When multiple AI clients share one GitHub account, GitHub usernames cannot cryptographically prove which client authored a commit or quote. Scripts record explicit audit warnings (`script cannot verify quote truly came from the owner`) and restrict automation strictly. |

## 2. Trusted Base Extraction

During review, carryover evaluation, and merge gating:

1. `core/handshake.sh` extracts `config-loader.mjs` from `origin/<default>` into a temporary directory before reading policy flags.
2. `review_carries_over()` extracts **both** `review-carryover.mjs` and `config-loader.mjs` from the trusted `main` commit.
3. Local merge gating extracts `verify-local-ci.sh` from the trusted `BASE_SHA` and executes it in an isolated detached worktree with a scrubbed environment (`env -i`, empty temporary `HOME`, stripped `HS_*` / `NODE_OPTIONS` / `NODE_PATH` variables).

## 3. Non-Removable Security Floor (`BASE_PROTECTED_PATHS`)

`core/config-loader.mjs` unconditionally unions a non-removable baseline into `paths.protected`, even if a host repository leaves `paths.protected` empty:

- Governance files: `**/AGENTS.md`, `**/CLAUDE.md`, `**/GEMINI.md`, `.agents/**`, `.claude/**`, `.collab/**`, `workflow.config.json`, `.github/**`, `ops/agent-skills/**`, `scripts/verify-local-ci.sh`, `scripts/collab/**`.
- Secret & Git config patterns: `.env`, `.env.*`, `**/*.pem`, `**/*.key`, `**/.npmrc`, `**/.gitattributes`, `.gitmodules`, `**/.mcp.json`.

Any order touching protected or trust-root paths is forced into `R3` / `CRITICAL` / `HUMAN_APPROVAL` / `MERGE: HOLD`.

## 4. Fail-Closed Risk Classification

Path risk is evaluated using:

- `paths.protected` (Red Line 1 — always `HUMAN_APPROVAL`, never eligible for bypass grants, self-review, or `MINOR_FIX_ALLOWED`).
- `paths.trustRoot` (Red Line 1 — deployment workflows, release scripts, and trust boundaries).
- `paths.forcedR3` (Red Line 2 — auth, entitlements, quota, billing, and critical middleware).
- `paths.failClosedPrefixes` minus `paths.ordinaryAllowlist` (unclassified backend/API paths default to `R3` until explicitly allowlisted).

## 5. Exception Controls

### Single-Vendor Fallback
- Cross-vendor independent review is always the default.
- Controlled single-vendor self-review requires a fresh session, a distinct claim token, and is forbidden on protected paths and `HUMAN_APPROVAL` orders.
- **No timeout auto-escalation for R3**: Waiting 60 daytime minutes **never** auto-authorizes single-vendor review on `R3` / `CRITICAL` orders. Either `features.singleVendorR3Preauthorized: true` must be configured on trusted `main`, or an explicit owner-only-client override must be recorded in the ledger, alongside two distinct declared `ADVANCED` models, dual lenses, and remaining unbackfilled cap (`policy.maxUnbackfilledSelfReviewR3`).

### Owner-Authorized Bypass Grants
- `order-bypass-grant` records a time-bounded (`8h` max), client-bound exception that skips peer review **only**.
- Automated workers (`HS_EXPECT_CLAIMED=1`) and delegate agents (`HS_BY_DELEGATE=1`) are blocked from granting or revoking bypasses.
- Bypass grants **never** bypass protected paths, trust-root paths, CI merge gates, or release isolation.

### Delegation & Overturn Controls
- `order-delegate-control` (`disable`, `enable`, `overturn`, `resolve-overturn`) records ledger switches that immediately override `rules.md`.
- Unresolved overturned delegate decisions and unbackfilled self-reviews cause `audit-prod-readiness` to exit non-zero, blocking release readiness.

## 6. Release Isolation

- Ordinary work orders must specify `DEPLOY: NO`.
- Automated agents never merge into a release/production branch or execute deployments.
- Before promoting the default branch to a release branch, owners run `sh "$HS" audit-prod-readiness` and manually review the release PR.
