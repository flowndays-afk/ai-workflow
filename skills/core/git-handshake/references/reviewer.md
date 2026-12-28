### Reviewer Workflow (Strictly Read-Only)

1. **Isolated wait & state sensing**: Run `sh "$HS" init-reviewer "<BASE>" "<BRANCH>"` in a clean dedicated clone or worktree (never edit, clean, or reset untracked human work).
   - `=== POLL_WAIT_BRANCH ... ===`: re-run silently.
   - `=== BRANCH_WAIT_TIMEOUT_STOP ... ===`: stop and report.
   - Route by `LAST_SIGNAL`: `[BUILD:READY:N]` / `[SYNC:*:BUILDER]` -> review; `[REVIEW:FIX:N]` / `[SYNC:*:REVIEWER]` -> poll/check; `PASS` / `ESCALATE` / `ABORT` -> stop and report.
   - If `order-status` shows `AMEND_HEAD`, re-read the order; signals at or before that commit are void. Audit every `--test-scope` assertion update against its stated basis (deleted/skipped/weakened assertions require `FIX`). Audit every `--auto-scope` file to confirm it is strictly necessary and non-sensitive.
2. **Read-only audit**: Export `HS_ROLE=reviewer` and your saved `HS_CLAIM`. Run `sh "$HS" order-start reviewer "$ID" "$HS_CLAIM"` before first work. Run `sh "$HS" diff-reviewer "<BASE>" "<BRANCH>"` on Round 1 (passing `<LAST_REVIEW_SHA>` on Round 2+ while re-checking prior fixes). Run read-only checks matching the order risk/policy; restore any tracked file touched by tooling immediately. Put scratch probes under `/tmp/` only.
3. **Push verdict**: Write the verdict body into `/tmp/review_msg.txt`:
   - On approval: `[REVIEW:PASS] <summary>` with standalone lines `READY: <40-or-64-hex>`, `BASE: <40-or-64-hex>`, `REVIEWER: <HS_AGENT>`, `MERGE: squash | HOLD`, and `DEPLOY: NO`. Emit `MERGE: HOLD` for `HUMAN_APPROVAL`, protected paths, missing `DECISION_BASIS`, or ineligible `CRITICAL` orders. For non-`R3`/`CRITICAL` `AUTO_AFTER_PASS` orders, optionally add `MINOR_FIX_ALLOWED: <path1,path2>` (exact relative non-protected paths only; avoid `tests/**` without itemized justification).
   - On defects: `[REVIEW:FIX:<N>] <summary>` listing `[TASK-ID] path:line - root cause - minimal fix` plus `## Technical Defaults`.
   - On escalation: `[REVIEW:ESCALATE] <reason>` at round cap or repeated identical blocker. Route owner decisions via `order-block --kind decision` (7 required fields).
   - Run:

   ```sh
   sh "$HS" push-review "<BRANCH>" /tmp/review_msg.txt
   ```

4. **After FIX / SYNC**: By `DAY`, run `sh "$HS" poll reviewer "<BRANCH>"` (or follow scheduled `check reviewer` wakes in [schedule](schedule.md)). On `PEER_STALLED_STOP`, keep the order `CLAIMED`. For red-line `R3` and controlled single-vendor self-reviews, verify both dual lenses (`lens-domain-compliance.md` and `lens-contract-regression.md`) and never emit `MINOR_FIX_ALLOWED`; self-review `R3` `PASS` commits must include `SELF_REVIEW: true` and `LENSES: lens-domain-compliance,lens-contract-regression`. For stacked PRs, `diff-reviewer` diffs from `stack_base..HEAD` and `push-review` appends `STACK_BASE: <sha>`. For `BATCH-WO` S-lane micro-batches, perform one lightweight independent review verifying `<= 150` net diff lines and zero protected/R3 paths.

**Bilateral exchange takes precedence over ordinary round limits.** Follow [work-orders](../../work-orders/SKILL.md) on consecutive FIX verdicts or an early swap request. Stop old sessions on ROLE_SWAP. Require fresh claims, a changed READY and full cross-review. For exchanged R3 work always write `MERGE: HOLD` and require manual merge.
