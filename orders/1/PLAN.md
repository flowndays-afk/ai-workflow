# Self-hosting and modularization delivery plan

Baseline main 2259c454bfb9c0647055b460f2dd7c7348584d8c0dfb799df433e5d2e79e3044. The live queue is on work-orders. This attachment is the initial plan. Consult order-status and amendments before starting.

The first usable release must manage development of the next one. Keep the existing Git workflow working throughout. All orders are for ai-workflow only.

## Team and operating procedure

- Codex owns planning, dependencies and scope clarification. Antigravity builds and repairs. Claude independently reviews. These are dispatch instructions. Open-role claims are enforced by the existing protocol. Stop on a conflicting claim.
- Owner approves merges and separately selects a stable runtime. No deployment, tag, package release, settings changes or automatic promotion.
- Use separate clean clones and a trusted launcher. Initially use the reviewed main baseline for governance. Read skills/core/work-orders/SKILL.md and CONTRIBUTING.md. Fetch origin/main and both ledgers. Set HS_AGENT to antigravity or claude and HS_ROLE to builder or reviewer. Run order-peek then order-take for that role, actor and explicit ID. Save the returned HS_CLAIM privately and run order-start before working. Never reuse a peer claim. No claims from the planner.
- Start with 1. Order 2 is independent. With one builder prefer ascending order. No stacked shortcuts. Wait for all AFTER predecessors to be DONE. Work on one PR per order. Include test evidence, exact SHAs, assumptions and unresolved gaps. Claude issues FIX or PASS tied to the reviewed change. PASS remains HOLD for owner merge. Reconcile completion after merge.
- If blocked, provide a narrow decision request to the planner and owner. No silent scope expansion. Revert an affected PR through review in reverse dependency order. Preserve ledger history and restore the previous trusted runtime pin.

## Milestones

A. v0.1.1 candidate, orders 1-6. Fix first-run and drift failures, protect required builds and demonstrate self-hosting without copying the repository into itself. Exit after both hash formats, full CI and a two-client drill pass. Owner confirms the stable runtime pin before starting B. Rough planning estimate 3-6 engineering days excluding approval queues.

B. v0.2.0 candidate, orders 7-11. Keep one distribution with explicit contracts and pinned compatible modules. Extract verification, signal codec and priority logic one at a time. Exit after clean installation, legacy compatibility, isolated module tests and the self-host drill pass. Estimate 8-15 engineering days, recalibrate after 6.

## Dependency and delivery register

| ID | After | Deliverable | Evidence |
|---|---|---|---|
| 1 | None | [Bootstrap ledgers that support the first native claim](../1.md) | Builder and reviewer sections |
| 2 | None | [Keep hotfix builds mandatory during detached trial merges](../2.md) | Builder and reviewer sections |
| 3 | 1 | [Reject incomplete managed file inventories during sync checks](../3.md) | Builder and reviewer sections |
| 4 | 3 | [Reconcile removed factory skills without losing local edits](../4.md) | Builder and reviewer sections |
| 5 | 2,4 | [Run this repository under a pinned trusted workflow runtime](../5.md) | Builder and reviewer sections |
| 6 | 5 | [Prove the self-host workflow through a two-client recovery drill](../6.md) | Builder and reviewer sections |
| 7 | 6 | [Define versioned contracts and module boundaries](../7.md) | Builder and reviewer sections |
| 8 | 7 | [Validate module manifests and compatible pinned versions](../8.md) | Builder and reviewer sections |
| 9 | 8 | [Extract verification planning and evidence behind the existing CLI](../9.md) | Builder and reviewer sections |
| 10 | 9 | [Extract the handshake signal codec with legacy interoperability](../10.md) | Builder and reviewer sections |
| 11 | 10 | [Use one priority evaluator for the live queue and dashboard](../11.md) | Builder and reviewer sections |

## Later work

Selective upgrade and rollback tooling, wider module extraction, a daemon, SQLite, providers, mission planning and automatic deployment are outside these orders. Keep production releases under owner control. Measure actual CI duration, handoffs, review rounds and human interventions with each milestone.

