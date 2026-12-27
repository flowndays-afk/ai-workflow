# Self-Host Recovery Drill & Milestone A (`v0.1.1`) Acceptance Record

This document records the reproducible two-client self-host recovery drill, the automated fixture results, the Milestone A (`v0.1.1`) release checklist, and the **separate** owner sign-off section.

> **Important**: Automated fixture results below do **not** constitute owner approval, merge authorization, or stable runtime pin promotion.

## Automated Drill Scope

Test suite: [`tests/self-host-e2e.test.mjs`](../tests/self-host-e2e.test.mjs)  
Shared fixture helper: [`tests/helpers/self-host.mjs`](../tests/helpers/self-host.mjs)

Each run executes against a fresh disposable bare origin (`--object-format=sha1` and `--object-format=sha256`), fresh empty `plan-ids` and `work-orders` ledgers (zero writes to live ledgers), and independent `builder`, `reviewer`, and `owner` clones. The nested fixture configures a fast, **non-recursive** `ci.localGateCommand` (`env -u HS_CONFIG_LOADER -u HS_CONFIG_REF node -e ...`) that verifies `HS_*` stripping and toggles failure via a `FAIL_GATE` file — avoiding recursive `npm run verify` invocations.

### Lifecycle & Negative Cases Rehearsed (SHA-1 and SHA-256)

1. `verify-pin` from both independent client clones using the launcher extracted from the seed pin commit (clean worktrees).
2. `claim-id` and `order-post` for an `R3` / `CRITICAL` / `HUMAN_APPROVAL` / `TRUST_RULE` order.
3. Builder `order-take`, rejection of a stale claim on `order-start` (`stale claim`), valid `order-start`, and rejection of same-actor review (`ORDER_UNAVAILABLE` / `NOT_ASSIGNED_OR_INDEPENDENCE`).
4. Independent Reviewer `order-take`, rejection of Builder's claim on Reviewer `order-start`, and valid Reviewer `order-start`.
5. Round 1: Builder `push-ready` (`[BUILD:READY:1]`) followed by Reviewer `push-review` (`[REVIEW:FIX:1]`, `MERGE: HOLD`, `DEPLOY: NO`).
6. Round 2 recovery: Builder repairs and pushes `[BUILD:READY:2]`; Reviewer on the stale Round 1 head is rejected with `TIP_MOVED`; Reviewer fast-forwards to `READY:2`, verifies the updated file, and pushes `[REVIEW:PASS]` tied explicitly to `READY:2` (`MERGE: HOLD`, `DEPLOY: NO`).
7. Trial verification: both `handshake.sh verify-local-merge` and `scripts/self-host.mjs gate` pass with `verdict=tests-only` and leave worktrees clean.
8. Held PR guard: `[REVIEW:PASS]` alone cannot merge a `HUMAN_APPROVAL` / `MERGE: HOLD` PR via `merge-pr` (`MERGE_BLOCKED`; bare `origin/main` unchanged).
9. Failed CI guard: `verify-local-merge` against a branch with `FAIL_GATE` fails closed (`MERGE_BLOCKED_CI` / `FIXTURE_GATE_FAIL`) and leaves the caller worktree clean.
10. Stale approval guard: pushing an unreviewed commit after `[REVIEW:PASS]` causes `merge-pr` to reject with `MERGE_BLOCKED: ... expected [REVIEW:PASS]`.
11. Manual fixture merge (merging the **approved** `PASS` commit, not the post-`PASS` commit) and `order-reconcile-done` (`order-status` reports `STATE: DONE`).
12. Final hygiene: clean worktrees on all three clones and zero leaked `ai-workflow-self-host-*`, `ai-workflow-gate-env-*`, `hs-loader.*`, `local-ci-*`, or `verify-local-ci.*` entries in `TMPDIR`.

## Rehearsal Commands (Pinned Launcher)

Set `SELF_HOST_PIN` to an owner-approved full commit OID (**Order 5 merge commit or later**). Always extract `scripts/self-host.mjs` from the pin into a private temporary directory and put `git show` and `test -s` on separate lines under `set -eu`:

```sh
set -eu
export SELF_HOST_PIN=<owner-approved-full-commit-sha>
SH_TMP=$(mktemp -d)
trap 'rm -rf "$SH_TMP"' EXIT
git show "$SELF_HOST_PIN:scripts/self-host.mjs" > "$SH_TMP/self-host.mjs"
test -s "$SH_TMP/self-host.mjs"

# 1. Verify pin and base policy (read-only)
node "$SH_TMP/self-host.mjs" verify-pin --cwd "$PWD" --pin "$SELF_HOST_PIN" --base origin/main

# 2. Run the automated two-client drill (SHA-1 and SHA-256, isolated fixtures)
node --test tests/self-host-e2e.test.mjs

# 3. Run the full repository verification gate
npm run verify

# 4. Run trial verification against a candidate PR branch (read-only, tests-only)
node "$SH_TMP/self-host.mjs" run --cwd "$PWD" --pin "$SELF_HOST_PIN" --base origin/main -- verify-local-merge main <branch>
node "$SH_TMP/self-host.mjs" gate --cwd "$PWD" --pin "$SELF_HOST_PIN" --base origin/main --candidate origin/<branch>
```

Manual two-client lifecycle commands (run against an isolated fixture or real order branches after pinning `$SH_TMP/self-host.mjs`):

```sh
# Planner / Builder client: reserve ID, post order, claim, and start
HS_AGENT=antigravity HS_ROLE=builder node "$SH_TMP/self-host.mjs" run --cwd "$PWD" --pin "$SELF_HOST_PIN" --base origin/main -- claim-id "<title>"
HS_AGENT=antigravity HS_ROLE=builder node "$SH_TMP/self-host.mjs" run --cwd "$PWD" --pin "$SELF_HOST_PIN" --base origin/main -- order-post <order-file.md>
HS_AGENT=antigravity HS_ROLE=builder node "$SH_TMP/self-host.mjs" run --cwd "$PWD" --pin "$SELF_HOST_PIN" --base origin/main -- order-take builder antigravity <id>
export HS_CLAIM=<returned-builder-claim-oid>
HS_AGENT=antigravity HS_ROLE=builder HS_CLAIM="$HS_CLAIM" node "$SH_TMP/self-host.mjs" run --cwd "$PWD" --pin "$SELF_HOST_PIN" --base origin/main -- order-start builder <id> "$HS_CLAIM"

# Builder client: publish READY:1 (and READY:2 after FIX:1)
HS_AGENT=antigravity HS_ROLE=builder HS_CLAIM="$HS_CLAIM" node "$SH_TMP/self-host.mjs" run --cwd "$PWD" --pin "$SELF_HOST_PIN" --base origin/main -- push-ready <branch> <round> "<summary>" <notes-file>

# Independent Reviewer client: claim, start, and publish FIX:1 / PASS (detached at exact branch tip)
HS_AGENT=claude HS_ROLE=reviewer node "$SH_TMP/self-host.mjs" run --cwd "$PWD" --pin "$SELF_HOST_PIN" --base origin/main -- order-take reviewer claude <id>
export HS_CLAIM=<returned-reviewer-claim-oid>
HS_AGENT=claude HS_ROLE=reviewer HS_CLAIM="$HS_CLAIM" node "$SH_TMP/self-host.mjs" run --cwd "$PWD" --pin "$SELF_HOST_PIN" --base origin/main -- order-start reviewer <id> "$HS_CLAIM"
HS_AGENT=claude HS_ROLE=reviewer HS_CLAIM="$HS_CLAIM" node "$SH_TMP/self-host.mjs" run --cwd "$PWD" --pin "$SELF_HOST_PIN" --base origin/main -- push-review <branch> <review-msg-file>
```

For manual completion in a real PR after owner approval and merge:

```sh
# After GitHub squash-merge of the approved PASS commit and green CI
HS_AGENT=antigravity HS_ROLE=builder \
  node "$SH_TMP/self-host.mjs" run --cwd "$PWD" --pin "$SELF_HOST_PIN" --base origin/main \
  -- order-reconcile-done <id> <merge-commit-sha> "Owner approved and merged PR #<n> after REVIEW:PASS and green CI; deploy=no"
```

## Automated Fixture Results (Not Operator Sign-Off)

| Check | Command | Object Format | Result |
|---|---|---|---|
| Two-client recovery drill | `node --test tests/self-host-e2e.test.mjs` | `sha1` & `sha256` | Pass (2/2) |
| Full verification suite | `npm run verify` | Repo default (`sha256`) + mixed fixtures | Recorded in PR #6 verification output |
| Live ledger writes during tests | Isolated bare origins under `os.tmpdir()` | `sha1` & `sha256` | None (0 live writes) |
| Recursive `npm run verify` in fixtures | Non-recursive `DEFAULT_FIXTURE_GATE_COMMAND` | `sha1` & `sha256` | Avoided |

### Findings & Remaining Gaps Recorded During Drill

- **Private log directories (`tmp.*`) in `TMPDIR`**: Two `tmp.<XXXXXX>` directories holding `local_gate.log` remained in the fixture `TMPDIR` after the full drill sequence (both `sha1` and `sha256`). They are created by `core/verify-local-ci.sh` as its private log directory (one per `verify-local-merge` run) rather than stray files from `core/handshake.sh`. All launcher/gate/loader/local-CI directories (`ai-workflow-self-host-*`, `ai-workflow-gate-env-*`, `hs-loader.*`, `local-ci-*`, `verify-local-ci.*`) were removed.
- **Not verified in disposable fixtures**:
  - Live GitHub `merge-pr` PR checks past `HUMAN_APPROVAL` guards (rehearsed with `HS_SKIP_GH_VERIFY=1` on local bare origins).
  - macOS/BSD/busybox shells, `zsh`, and Node versions other than 22.
  - Real SSH keys, credential helpers, and hosted remotes.
  - OS-level sandboxing for untrusted candidate code (residual same-user risk documented in [`docs/self-host.md`](self-host.md)).
- **Open Planner / Milestone B notes carried from Order #5**:
  - `[5-N2]`: Order #7 on `work-orders` is posted as `R2/CROSS` with `package.json` in `WRITE_SCOPE`, which Order #5 marks as a forced-R3 path (`order-amend` on Order #7 will be rejected unless re-posted/adjusted).
  - `[5-N3]`: `tests/**`, `package-lock.json`, and `packages/**` are not yet protected; review before Orders #8–#11 move runtime code under `packages/`.
  - `[5-N11]`–`[5-N15]`, `[5-N21]`: Non-blocking hardening carryovers recorded during Order #5 review.

## Milestone A (`v0.1.1`) Release Checklist & Operator Sign-Off (PENDING)

> **Status: PENDING OWNER REVIEW** — Fixture results above are separate from actual operator sign-off. Do **not** start Milestone B (Orders #7–#11) until the owner confirms the stable runtime pin.

- [ ] Orders #1–#6 merged to `main` after independent `[REVIEW:PASS]` and green GitHub CI.
  - Order #1: PR #1 (`57dd956`) — Done
  - Order #2: PR #2 (`a7796dd`) — Done
  - Order #3: PR #3 (`066c7ff`) — Done
  - Order #4: PR #4 (`9d62f8d`) — Done
  - Order #5: PR #5 (`984434b386c6719dcdc5e123eca3be1192153a973d32f7c0885f284fc61b6245`, first usable pin) — Done
  - Order #6: PR #6 (`feat/plan-6-self-host-drill`) — Pending review & owner merge approval
- [ ] Owner reviews this acceptance record and Order #6 diff.
- [ ] Owner explicitly selects and records the stable `SELF_HOST_PIN` full commit SHA for Milestone B (no automatic promotion from `HEAD`).
- [ ] Planner resolves `[5-N2]` (Order #7 `package.json` vs `R2/CROSS`) before starting Milestone B.
- [ ] Operator sign-off recorded below:
  - Approved stable `SELF_HOST_PIN`: _pending owner confirmation_
  - Approved by: _pending owner_
  - Date (UTC): _pending_
  - Notes: _pending_

## Rollback

If an issue is discovered after merging Order #6, revert the PR on `main` through normal independent review while retaining the last owner-approved `SELF_HOST_PIN` and preserving ledger history on `work-orders` and `plan-ids`.
