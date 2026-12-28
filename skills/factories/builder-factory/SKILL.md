---
name: builder-factory
description: Optional on-demand 3-worker parallel Builder pool orchestrator (v0.1 polling mode). Invoke only when the owner explicitly starts builder-factory with an initial order list.
disable-model-invocation: true
---

# Builder Factory (3-Worker Parallel Pool)

> Optional Module (v0.1 Polling Mode) — superseded in future M1 by a headless daemon and stateless workers.

## Scope & Core Rules

- **Manual start only**: Load only when the owner assigns this session as Builder, supplies an initial order ID list, and explicitly invokes `builder-factory`.
- **Single source of policy**: All merge, verification, and scheduling rules come strictly from the trusted default branch (`AGENTS.md`, host config, [work-orders](../work-orders/SKILL.md), [git-handshake](../git-handshake/SKILL.md), [merge](../git-handshake/references/merge.md), [schedule](../git-handshake/references/schedule.md)).
- **Coordinator stays metadata-only**: Track `ID`, `AFTER`, `EFFECTIVE_PRIORITY`, `WRITE_SCOPE`, `RISK`, `BRANCH`, `WORKFLOW`, `MERGE_POLICY`, `BUILDER_MODEL`, `REVIEWER_MODEL`, `HS_CLAIM`, `PR`, `HEAD_SHA`, `status`, and `rounds`. Never overlap `WRITE_SCOPE` across concurrent workers.
- **Role & script isolation**: Export `HS_AGENT` matching the current client and `HS_ROLE=builder`. Extract a per-worker temp copy of `handshake.sh` from `origin/<default>` (`WORKER_HS=$(mktemp)`). Workers run only inside isolated detached worktrees (`worker-{1,2,3}`); never call `merge-pr` from a worker worktree or run candidate-branch governance scripts.
- **Dedicated trusted merge checkout**: Keep one clean checkout strictly on the default branch for serial `open-pr`, `merge-pr`, `order-done`, and `factory-reconcile`. Re-fetch, fast-forward, and re-extract `$HS` before every merge. Never run `poll` inside this checkout.

## Execution Loop

1. **Pre-flight**: Confirm the owner's order list (and whether to stop at `--only` or continue with `--list`). Reconcile any already-merged `CLAIMED` prerequisites via `HS_FACTORY=1 sh "$HS" factory-reconcile --id <ID>`.
2. **Prepare 3 isolated worktrees**: Create `worker-1`, `worker-2`, `worker-3` as detached worktrees off `origin/<default>`. Copy dependencies if required—never symlink `node_modules`.
3. **Dispatch**: Call `HS_FACTORY=1 sh "$HS" factory-next --list <ids> --busy <ids>` (or `--only`).
   - `FACTORY_ORDER`: assign to one idle worker slot; pass the full queue ID list for context. Worker runs `order-peek` -> `order-take` -> `order-start` -> `init-builder` -> implement & test -> `push-ready` -> return concise status summary without sleeping.
   - `FACTORY_WAIT`: continue monitoring active orders.
   - `FACTORY_STOP`: refresh dashboard (if enabled), summarize outcomes, and stop.
4. **Monitor & merge**: Follow [schedule.md](../git-handshake/references/schedule.md). Run `poll builder <BRANCH>` only inside the matching idle worker worktree. On `[REVIEW:PASS]` eligible for `AUTO_AFTER_PASS`, switch the idle worker to detached `origin/<default>`, then run `open-pr` -> `merge-pr` -> `order-done` serially in the trusted merge checkout. On `HUMAN_APPROVAL` / `MERGE: HOLD`, leave the PR open, notify the owner, and release the worker slot to continue unrelated orders.
5. **Single-order isolation & decisions**: On `ESCALATE`, gate failure, or stall circuit break, isolate only that order and its `AFTER` dependents (keep unrelated orders running). Launch a fresh isolated [decision-agent](../decision-agent/SKILL.md) session only for `[ORDER:BLOCKED] kind=decision`. On `PEER_STALLED_STOP`, keep the order `CLAIMED` for cross-client takeover.
6. **Context rotation & teardown**: Rotate a worker when context pressure is `HIGH`, completed orders `>= 2`, or fix rounds `>= 2` (only when clean with 0 unpushed commits). When done, remove temporary worktrees and temp `$HS` files, verify the main checkout is clean, and remind the owner if a round-end cross-module joint review is due.

## Minimal 4-Section Factory Skeleton

### Triggers & Boundaries
- Runs only when explicitly started by the owner with an initial order list; never pushes directly to default/release branches, never bypasses `merge-pr` gates, and never commits repository symlinks.

### Deterministic Verification Entrypoints
- `sh "$HS" factory-next`, `sh "$HS" factory-reconcile`, `node core/order-dashboard.mjs --update-issue` (optional), repository affected verification command, and `node core/sync-agent-skills.mjs --check`.

### Default Verdicts & Circuit Breakers
- Route owner decisions via `order-block --kind decision` (using the trusted rules file; missing rules fail closed to `owner`); escalate on round cap (`policy.maxRounds`), repeated identical failure, or 2 consecutive zero-progress takeovers, isolating only the blocked order and its `AFTER` dependents.

### Output & Rollback Contract
- Outputs feature-branch commits, `[BUILD:READY:N]` manifests, and PRs (`DEPLOY: NO`). Close the PR to abort before merge; revert the single squash merge commit after merge.

Bilateral exchange takes precedence over ordinary round and repeated-failure limits. On sending or receiving FIX, check order-status for paired role changes. Stop stale workers and hand off new sessions per work-orders. Never reuse a pre-exchange PASS.
