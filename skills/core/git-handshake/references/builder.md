### Builder Workflow

1. **State sensing**: Export `HS_ROLE=builder` and your saved `HS_CLAIM`. Run `sh "$HS" order-start builder "$ID" "$HS_CLAIM"` before first edits. On resume, confirm `STARTED` and matching claim via `order-status <ID>` (never swap a stale claim token for a newer ledger value). After an `order-amend`, re-read the order and ignore any branch signal at or before `AMEND_HEAD`. Run `sh "$HS" init-builder "<BASE>" "<BRANCH>"`:
   - `GREENFIELD_START`: proceed to targeted audit and implementation.
   - `EXISTING_BRANCH`: route by `LAST_SIGNAL` (`[BUILD:READY:N]` / `[SYNC:PROPOSE:BUILDER]` -> poll; `[REVIEW:FIX:N]` / `[SYNC:DECIDE:REVIEWER]` -> repair and push `READY:N+1`; `[REVIEW:PASS]` / `[BUILD:MINOR_FIX]` -> merge handoff; `ESCALATE` / `ABORT` -> stop and report).
2. **Targeted audit & implementation**: Read only relevant files before editing. Stay strictly inside `WRITE_SCOPE` (or use `--test-scope` for existing test files / `--auto-scope` for up to 2 cumulative existing regular non-protected, non-forced-R3 files while `CLAIMED`; both check concurrent `CLAIMED` conflicts and void prior `PASS`). Never commit build artifacts. Write tests that truly fail when behavior breaks. Aim to push progress or `[SYNC:HEARTBEAT:BUILDER] --mode AWAY --eta <ISO>` within 60 min on Round 1. Record reversible non-redline micro-choices as `[ASSUMPTION]` in `## Manifest`.
3. **Verify & push `READY`**: Run the repository's affected verification during iteration and pre-push gate once before pushing. Write `## Manifest` into `/tmp/ready_notes.txt`, then run:

   ```sh
   sh "$HS" push-ready "<BRANCH>" "<ROUND>" "<SUMMARY>" /tmp/ready_notes.txt
   ```

4. **Poll for verdict**: Run `sh "$HS" poll builder "<BRANCH>"`.
   - `=== POLL_CONTINUE ... ===`: re-run silently.
   - `=== POLL_SLEEP ... ===`: follow wake planning in [schedule](schedule.md) (take another order, schedule one wake at `WAKE_AT`, or run `sleep-until <WAKE_AT>`).
   - `=== PEER_SIGNAL: [REVIEW:FIX:N] ... ===`: fix findings (or send `[SYNC:PROPOSE:BUILDER]` with reproduction evidence if provably wrong), re-verify, and push `READY:N+1`.
   - `=== PEER_SIGNAL: [REVIEW:PASS] ... ===`: if non-blocking items are authorized by `MINOR_FIX_ALLOWED:` (non-`R3`/`CRITICAL`, `AUTO_AFTER_PASS`), optionally edit strictly those exact files, run affected verification, record results in `/tmp/minor_fix_notes.txt`, run `sh "$HS" push-minor-fix "<BRANCH>" "<SUMMARY>" /tmp/minor_fix_notes.txt` (max 1 commit directly on top of `PASS`), and proceed to merge.
   - `PEER_STALLED_STOP`: keep the order `CLAIMED` (do not block on timeout) so another qualified client can take over. Route owner decisions via `order-block --kind decision` (7 required fields) and rework/stall circuit breaks via `--kind stalled`.
   - **Stacked PRs**: `init-builder` branches from `stack_base` (keeping `BASE` as the default branch); open a draft PR targeting the upstream branch titled `[STACKED: waiting on <upstream_id>]`. After upstream merges, run `sh "$HS" stack-sync <ID> <BRANCH>` (2-parent merge commit, no force push) and retarget the PR to the default branch.

**Bilateral exchange takes precedence over ordinary round limits.** Follow [work-orders](../../work-orders/SKILL.md) on consecutive FIX verdicts or an early swap request. Stop old sessions on ROLE_SWAP. Require fresh claims, a changed READY and full cross-review. For exchanged R3 work always write `MERGE: HOLD` and require manual merge.
