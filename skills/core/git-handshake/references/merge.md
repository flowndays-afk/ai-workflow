### Opening PRs & Executing Merge Gates

1. Open the PR with `sh "$HS" open-pr "<BASE>" "<BRANCH>" "<PR_TITLE>" "<PR_BODY>"`.
2. Verify directives inside the `[REVIEW:PASS]` commit body:
   - Missing `MERGE:`, `DEPLOY:`, `READY:`, `BASE:`, or `REVIEWER:` blocks the merge. Re-push `[BUILD:READY:<N+1>]` and obtain a fresh `[REVIEW:PASS]` rather than patching directives with `SYNC:DECIDE`.
   - **Default branch moved after `PASS`**: For `AUTO_AFTER_PASS` orders in `HS_CI_MODE=local`, run `merge-pr` directly first. It extracts `review-carryover.mjs` and `config-loader.mjs` from trusted `origin/<BASE>` and reuses the review only when both sides touch disjoint files and neither touches protected paths, forced-R3 paths, global configs, verification scripts, or workflow rules. Otherwise it prints `REVIEW_CARRYOVER: refused` and `review BASE mismatch`, requiring re-sync and re-review.
   - **`MERGE: HOLD`**: Stop with the PR open and report to the owner.
   - **`MERGE: squash`**: Always execute `handshake.sh` extracted from trusted `origin/<BASE>` (`merge-pr` self-checks byte equality against `origin/<BASE>`). Run `sh "$HS" merge-pr "<BASE>" "<BRANCH>"`.
3. **Default local trial-merge gate (`HS_CI_MODE=local`)**:
   - Reads `verify-local-ci.sh` and repository policy config strictly from `origin/<BASE>`.
   - Verifies lockfile parity when `ci.lockfilePath` / `ci.installedLockfilePath` are configured.
   - Runs `ci.localGateCommand` and optional `ci.buildCommand` (skipping build only on 100% `paths.docsOnly` diffs) under an `env -i` allowlist with a fresh credential-free temporary `HOME` inside a detached trial-merge worktree.
   - Re-verifies that `origin/<BASE>`, PR HEAD, ledger state, `MERGE_POLICY`, and role claims did not drift before merging.
   - Set `HS_CI_MODE=github` to switch to `gh pr checks`. Unstarted/paused PR CI never counts as passed.
4. **Read-only manual verification**: For `HUMAN_APPROVAL` or ineligible `CRITICAL` orders, the owner (or a verifier) may run `sh "$HS" verify-local-merge "<BASE>" "<BRANCH>"` without `HS_CLAIM` or an open PR. It runs the same trusted trial-merge gate and never merges or edits the ledger.
5. **Post-PASS minor fix**: On non-`R3`/`CRITICAL` `AUTO_AFTER_PASS` orders with no later `order-amend`, one `[BUILD:MINOR_FIX]` commit directly on top of `PASS` is accepted when all modified files fall strictly inside `MINOR_FIX_ALLOWED:` (non-protected, no symlinks/gitlinks) and the full gate passes on the new `HEAD`.
6. **Hard policy checks in `guard_order_merge`**:
   - Rejects protected paths, trust-root paths, symlinks, gitlinks, and malformed control characters on all branches.
   - Enforces forced-R3 classification using `paths.forcedR3` and `paths.failClosedPrefixes` minus `paths.ordinaryAllowlist`.
   - Enforces `WRITE_SCOPE` containment on `CRITICAL` orders.
   - **Single-vendor R3 guard**: Requires explicit prior authorization (`features.singleVendorR3Preauthorized: true` or explicit `owner-only-client` authorization), two distinct `ADVANCED` models, dual lenses, and remaining unbackfilled cap.
   - **Bypass grants**: `HS_BYPASS_GRANT=<SHA>` skips review only, is client-bound, enforces expiry at merge time, excludes `R3` on `once`/`8h` scopes, keeps full CI gates, and never bypasses protected paths. Run `sh "$HS" audit-prod-readiness` before releasing to a production/release branch.
   - **Stacked PRs**: Merge strictly bottom-up into the default branch. `merge-pr` blocks downstream orders while any `AFTER` upstream is not `DONE`.
7. **After confirmed merge**: Record `order-done <ID> "merged <BASE_SHA> deploy=no"` (including any `review-base=... carried-to=...` line if run from another clone). Any `DEPLOY:` value other than `DEPLOY: NO` blocks the handoff.
8. **Residual trust boundary**: Scripts from `origin/<BASE>` are trusted, while repository test/build commands run from the trial-merged tree as the same OS user (not container-isolated). Independent Reviewer inspection of CI/build/script changes remains essential.

**Bilateral exchange takes precedence over ordinary round limits.** Follow [work-orders](../../work-orders/SKILL.md) on consecutive FIX verdicts or an early swap request. Stop old sessions on ROLE_SWAP. Require fresh claims, a changed READY and full cross-review. For exchanged R3 work always write `MERGE: HOLD` and require manual merge.
