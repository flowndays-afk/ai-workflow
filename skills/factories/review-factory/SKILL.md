---
name: review-factory
description: Optional on-demand read-only Review Factory manager (v0.1 polling mode). Monitors pending reviews and dispatches isolated read-only child sessions without merging or deploying.
disable-model-invocation: true
---

# Review Factory Manager

> Optional Module (v0.1 Polling Mode) — superseded in future M1 by a headless daemon and stateless workers.

The manager only schedules: it does not read diffs, review code, claim orders (sole exception: taking over a `STALLED` **`reviewer`** slot with `HS_FACTORY=1`), merge PRs, or deploy. Child sessions only review and never poll.

## Startup

1. Read [work-orders](../work-orders/SKILL.md), [git-handshake](../git-handshake/SKILL.md), and [platforms](references/platforms.md). Export `HS_AGENT` matching the configured `agents.allowed` identity.
2. Confirm no other manager is running under the same `HS_AGENT`. Ensure `gh` is authenticated.
3. Run an initial scan. On platforms supporting background wake-ups, monitor with `watch.sh`; otherwise poll every 5 minutes. Stop and report after 20 minutes with zero pending reviews, zero active child sessions, and `active_other=0`.

## Background Watch

Extract `watch.sh` from the trusted default branch (`$TRUSTED`):

```sh
WATCH=$(mktemp) || exit 1
git show "$TRUSTED:skills/factories/review-factory/scripts/watch.sh" > "$WATCH" || \
  git show "$TRUSTED:.agents/skills/review-factory/scripts/watch.sh" > "$WATCH" || exit 1
sh "$WATCH" --known "<ID:ROUND:TIP,...>" --max <seconds>
```

- `WATCH_EVENT`: handle `NEW`, `STALLED_NEW` (`reviewer` role only), `SELF_REVIEW_NEW` (only when policy allows and `R3` is explicitly preauthorized or owner-only-client approved), `RECONCILE`, `GONE`, and `OWNER`, then restart watching.
- `WATCH_IDLE`: check active child sessions and idle stop threshold.
- `WATCH_LOCKED`: another listener with the same `HS_AGENT` holds the lock; stop without killing it.
- `SCAN_ERROR`: do not dispatch; report the reason.

## Scan & Dispatch

1. Extract `scan.sh` from `$TRUSTED` (never from a candidate branch) and execute it.
2. For each `PENDING` line: verify claim ownership matches the manager's state table, select or spawn an isolated child session using [child.md](references/child.md), and stagger multi-order dispatches.
3. For each `STALLED` line:
   - `reviewer` role: run `HS_FACTORY=1` takeover (`order-grab` if `PENDING`, `order-takeover` if `STARTED`/`LEGACY`) and dispatch a child reviewer. On exit `3` (`STALLED_CIRCUIT_BREAK`), isolate the order.
   - `builder` role: never take over from `review-factory`; report it for a builder pool.
4. For `MERGED_NEEDS_RECONCILE`: run `HS_FACTORY=1 sh "$HS" factory-reconcile --id <ID>`.
5. For `NEEDS_OWNER`: report once and do not dispatch. Route `[ORDER:BLOCKED] kind=decision` only to a fresh isolated [decision-agent](../decision-agent/SKILL.md) session.
6. Archive child sessions on `PASS`, `ESCALATE`, or after 24h idle; keep `FIX` sessions for follow-up rounds.

## Hard Constraints

- Never self-review by default. Single-vendor fallback requires explicit policy eligibility (`features.singleVendorR3Preauthorized: true` or explicit `owner-only-client` override for `R3`/`CRITICAL`, two distinct `ADVANCED` models, dual lenses, remaining unbackfilled cap, and zero protected paths).
- Emit `MERGE: HOLD` for `HUMAN_APPROVAL` or ineligible `CRITICAL` orders. Always keep `DEPLOY: NO`.
- Perform static-only review (never execute candidate scripts) when a candidate branch touches CI workflows, scripts, skills, governance files, or dependency manifests.
- For stacked PRs, review only the `stack_base..HEAD` delta and append `STACK_BASE: <sha>` on `PASS`.

## Minimal 4-Section Factory Skeleton

### Triggers & Boundaries
- Runs only when explicitly started by the owner; forbids default self-review, candidate governance script execution, merging, and deploying (`DEPLOY: NO`).

### Deterministic Verification Entrypoints
- `sh "$SCAN"` (`review-factory/scripts/scan.sh`), `sh "$WATCH"` (`watch.sh`), `sh "$HS" factory-reconcile`, and optional `node core/order-dashboard.mjs --update-issue`.

### Default Verdicts & Circuit Breakers
- Missing critical evidence requires `FIX`; `MERGE: HOLD` is only for approved orders requiring manual merge; decision requests check the trusted rules file (missing fails closed to `owner`); escalate on round cap or zero-progress circuit breaks.

### Output & Rollback Contract
- Outputs independent `[REVIEW:PASS]` (`MERGE: squash` or `MERGE: HOLD`, always `DEPLOY: NO`), `[REVIEW:FIX:N]`, or `[REVIEW:ESCALATE]` signals. Correct mistaken verdicts by pushing a new review signal rather than rewriting history.

Bilateral exchange takes precedence over ordinary round and repeated-failure limits. On sending or receiving FIX, check order-status for paired role changes. Stop stale workers and hand off new sessions per work-orders. Never reuse a pre-exchange PASS.
