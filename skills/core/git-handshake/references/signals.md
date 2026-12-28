## Signal Taxonomy & Core Rules

- `[BUILD:READY:<N>] <summary>`: Builder passed pre-push verification gates for review round `<N>`. Commit body contains `## Manifest` (touched files, `[ASSUMPTION]` notes, counterexamples, test results, gaps).
- `[BUILD:MINOR_FIX] <summary>`: Optional single commit pushed via `push-minor-fix` directly on top of a `[REVIEW:PASS]` that declared `MINOR_FIX_ALLOWED:` (non-`R3`/`CRITICAL`, `AUTO_AFTER_PASS`, no later `order-amend`). Proceeds directly to `open-pr` / `merge-pr` where full merge gates still run.
- `[BUILD:ABORT] <reason>`: Unrecoverable external or prerequisite blocker. Stop immediately.
- `[REVIEW:PASS] <summary>`: Zero blocking defects. Commit body includes standalone lines:
  - `READY: <40-or-64-hex>` (exact reviewed `[BUILD:READY:N]` commit SHA)
  - `BASE: <40-or-64-hex>` (exact `origin/<BASE>` commit SHA reviewed against)
  - `REVIEWER: <HS_AGENT>` (matching ledger `STARTED` reviewer)
  - Optional (non-`R3`/`CRITICAL` `AUTO_AFTER_PASS` only): `MINOR_FIX_ALLOWED: <comma-separated exact relative paths>`
  - Optional (single-vendor `R3` self-review): `SELF_REVIEW: true` and `LENSES: lens-domain-compliance,lens-contract-regression`
  - Optional (stacked PRs): `STACK_BASE: <40-or-64-hex>`
  - `MERGE: squash | HOLD`
  - `DEPLOY: NO`
- `[REVIEW:FIX:<N>] <summary>`: Blocking defects for round `<N>`. Body lists `[<TASK_ID>] path:line - root cause - minimal fix` plus `## Technical Defaults`, restating all open items. A later `FIX` supersedes an earlier `PASS`.
- `[REVIEW:ESCALATE] <reason>`: Blockers remain at the round cap (`policy.maxRounds`), repeated identical failure tripped early, or accompanying `order-block --kind decision`. Route owner decisions through `order-block --kind decision` with all 7 fields (`CATEGORY`, `QUESTION`, `OPTIONS`, `REVERSIBLE`, `RECOMMENDATION`, `IMPACT`, `ROLLBACK`).
- `[SYNC:PROPOSE:<ROLE>]` / `[SYNC:DECIDE:<ROLE>]`: Purely technical negotiation backed by `path:line` evidence and Option A/B. Never negotiate policy redlines or patch missing `PASS` directives here.
- `[SYNC:TALK:<ROLE>] <summary>`: Multi-turn technical discussion via `sh "$HS" talk <builder|reviewer> <BRANCH> <MSG_FILE>`, ending with `AGREED: <decision>`.
- `[SYNC:PING:<ROLE>]` / `[SYNC:HEARTBEAT]`: Liveness and schedule updates. `HEARTBEAT` updates the Rendezvous block without waking the peer; auto `PING` never extends takeover deadlines.
- **Ledger control tags**: `[ORDER:ONLY_CLIENT]` (explicit owner single-client override), `[ORDER:BACKFILL_REVIEW]` (`pass|blocked|resolved` peer backfill tracking for self-reviews), `[ORDER:BYPASS]` (`grant|revoke|used` owner bypass audit trail), `[ORDER:DELEGATE_CONTROL]` (`disable|enable|overturn|resolve-overturn`; overrides `rules.md` immediately), `[ORDER:STACK_SYNC]` (records 2-parent `stack-sync` commit and carryover result), `[STACK:SYNC]` (branch signal).

**Bilateral exchange takes precedence over ordinary round limits.** Follow [work-orders](../../work-orders/SKILL.md) on consecutive FIX verdicts or an early swap request. Stop old sessions on ROLE_SWAP. Require fresh claims, a changed READY and full cross-review. For exchanged R3 work always write `MERGE: HOLD` and require manual merge.
