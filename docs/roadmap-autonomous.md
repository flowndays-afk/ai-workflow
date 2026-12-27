# Roadmap: Autonomous Multi-Model Workflow (M0 -> M3)

This document captures the converged architectural blueprint for evolving `ai-workflow` from its `v0.1` Git-native baseline into a fully autonomous, headless, multi-model orchestration system.

> Status: **Design blueprint (M0 complete at `v0.1.0`; M1-M3 planned).** Nothing in this document authorizes automatic deployment, weakened security boundaries, or changes to host repository release controls.

## 1. Five-Layer Decoupled Architecture

```text
                    [ Owner: Goal Statement + Phase 0 Sign-Off ]
                                         |
                                         v
+------------------------------------------------------------------------------+
|  Layer 2: Phase 0 Mission Compiler & Upfront Interview (plan-mission)        |
|  Design entry + repo + ledger -> Gap Inventory -> Q&A -> Charter + DAG       |
+------------------------------------------------------------------------------+
                                         |
                                         v
+------------------------------------------------------------------------------+
|  Layer 4: Unified Headless Control Plane (Orchestrator Daemon)               |
|  SQLite WAL state + Outbox Git projection | lease_epoch | Delta Context      |
+------------------------+-----------------------------+-----------------------+
                         |                             |
                         v                             v
+----------------------------------+   +---------------------------------------+
|  Layer 3: 3-Tier Decision Gov.   |   |  Multi-Model Adapter Layer            |
|  L0 micro-choices [ASSUMPTION]   |   |  Cross-Vendor | Same-Vendor Multi     |
|  L1 versioned rules + validator  |   |  Stateless workers + git worktrees    |
|  L2 non-delegable (Owner Inbox)  |   |  Read-only sandboxes for reviewers    |
+----------------------------------+   +---------------------------------------+
                         |                             |
                         +--------------+--------------+
                                        v
+------------------------------------------------------------------------------+
|  Layer 5: Fast Layered Verification & Closed-Loop Acceptance                 |
|  Parallel governance suites | Trusted-base gate | Spec-to-Test | Visual E2E  |
+------------------------------------------------------------------------------+
                                        ^
                                        |
+------------------------------------------------------------------------------+
|  Layer 1: Project Plugin Layer (workflow.config.json / .collab/config.json)  |
|  Repo | Branches | Protected & R3 paths | Domain lenses | Verify & E2E cmds  |
+------------------------------------------------------------------------------+
```

### Layer 1: Project Plugin Layer
Project rules stay completely decoupled in host config loaded strictly from the trusted default branch ref. Candidate-branch changes to config or gate scripts never apply to their own verification.

### Layer 2: Phase 0 Mission Compiler (`plan-mission`)
Before dispatching workers, the compiler inventories frozen specifications, existing code, and ledger history to produce:
1. A Gap Inventory separating missing work from completed work.
2. One consolidated upfront owner interview covering only irreversible or high-impact decisions (pricing, legal/privacy, external service toggles, risk/budget caps).
3. A signed Mission Charter and dependency DAG (with incremental DAG amendment support).

### Layer 3: Three-Tier Decision Governance
- **L0**: Reversible, non-redline, in-scope micro-choices recorded directly as `[ASSUMPTION]` in the builder manifest.
- **L1**: Explicitly enabled delegable categories evaluated against a versioned `rules.md` with an independent validator and periodic boundary replay checks.
- **L2**: Non-delegable topics, protected paths, trust roots, `REVERSIBLE: NO` changes, and unresolved conflicts routed exclusively to the owner inbox.

### Layer 4: Unified Headless Control Plane
- **Single-writer SQLite WAL state machine** projecting idempotent audit events to the Git ledger via a transactional Outbox keyed by `operation_id`.
- **Lease epoch fencing**: Every takeover monotonically increments `lease_epoch`; state transitions and merges verify `(lease_epoch, target_sha, policy_version)` so stale returning workers cannot corrupt state.
- **Short-lived stateless workers** mounted on isolated `git worktree` checkouts (read-only view for reviewers).
- **Delta Context Slicing**: First pass sends only order spec, minimal files, and active lenses; re-reviews send only open findings, incremental diff, and rule summaries.

### Layer 5: Verification & Closed-Loop Acceptance
- Parallel topic-split governance suites (delivered in `v0.1.0` under `tests/gov-*.test.mjs`).
- Spec-to-Test traceability matrix binding each design decision to automated tests.
- Deterministic-first E2E and mobile visual checks (DOM/geometry assertions before cropped multimodal review, clean-rerun reproducibility required before auto-opening fix orders, no automatic visual baseline updates).

## 2. Multi-Model Collaboration Topologies

Orchestration binds to abstract provider/model profiles (`FRONTIER`, `CODING`, `FAST`, `VISION`) rather than hardcoded vendor strings:

| Risk Level | Cross-Vendor (Default) | Same-Vendor Cross-Model | Same-Vendor Isolated Session |
| --- | --- | --- | --- |
| **R1** | Allowed (light review) | Allowed (fresh session + token) | Allowed (fresh session + token) |
| **R2** | Allowed (standard review) | Allowed (strong tier + contract lens) | Conditional (counterexample-first + contract & mutation checks) |
| **R3** | Recommended (both `FRONTIER` + dual lenses) | Requires explicit prior preauthorization + distinct model families + dual lenses + backfill cap | Blocked from auto-merge; awaits backfill or `HUMAN_APPROVAL` |
| **Red Line 1** | `HUMAN_APPROVAL` only | `HUMAN_APPROVAL` only | `HUMAN_APPROVAL` only |

Vendor availability never auto-authorizes downgrading `R3` to single-vendor review. Stratified benchmarks using identical historical defects and hidden mutations measure real miss rates, false positives, and cost across topologies.

## 3. Cost Caps, Circuit Breakers & Control Surface

- Mandatory budget caps (USD / token ceiling), concurrent budget reservations, max parallel slots, rework round cap (default `3`), and zero-progress takeover cap (default `2`).
- Minimal observability panel displaying Mission DAG progress, Git projection watermark, active worker slots, vendor health/backfill counts, budget burn, L2 owner inbox, and `PAUSE / ABORT / OVERRIDE` controls.

## 4. Multi-Client GitHub Discussion Protocol (`design-discuss-v1`)

For asynchronous design convergence on GitHub Issues before implementation, every top-level participating comment starts with a strict machine header:

```text
<!-- design-discuss-v1 issue=<N> turn=<T> from=<antigravity|openai|claude|owner> to=<openai|antigravity|claude|owner|all> status=<OPEN|REVISE|CONVERGED|NEED_OWNER|STOP> doc_sha=<40-hex|64-hex|none> -->
```

Protocol rules:
- `doc_sha` accepts SHA-1 (`40-hex`), SHA-256 (`64-hex`), or `none`.
- Enforce exact repository, Issue number, strictly incrementing `turn`, valid `to`, and `from != to`. If `to=all`, name a single respondent in the body to prevent duplicate replies.
- Persist `(comment_id, body_sha256, terminal_state)` for consumed comments; freeze on edits, deletions, or duplicate turns.
- Default `MAX_TURNS=8` (4 turns per side); unconverged threads emit `status=NEED_OWNER` with a structured tradeoff table.
- Owner preemption (`STOP`, `PAUSE`, `DECISION:`) is parsed independently from the owner's author ID so quoted text inside agent replies cannot trigger accidental halts.
- Issue comments are **untrusted proposal text**: reaching `CONVERGED` produces a summary of proposed edits and never automatically modifies code, branches, or PRs.
- Shared-account transitional flows cannot cryptographically prove sender identity; dedicated Bot/App bridge identities are required before event-driven webhook automation.

## 5. Phased Milestones (M0 -> M3)

| Milestone | Scope | Exit Criteria |
| --- | --- | --- |
| **M0: Extraction Baseline (`v0.1.0`)** | Extract engine, companion scripts, skills, vendoring CLI, docs, and parallel governance suites into `ai-workflow`. | Clean `npm run verify`, green CI, dual SHA-1/SHA-256 validation, dry-run compatibility on Host Project #1. |
| **M1: Control Plane + Adapters** | SQLite WAL state machine, Outbox Git projection, `lease_epoch` fencing, cross-/single-vendor adapter interface, Delta Context Slicer. | Pass 3 fault drills: stale worker rejection by `lease_epoch`, idempotent crash recovery by `operation_id`, concurrent budget hard stop. |
| **M2: Phase 0 Compiler + L1 Delegate** | `plan-mission` compiler/interview + Mission Charter DAG + versioned L1 Decision Agent with boundary replay every 5 orders. | Medium mock goal completes end-to-end with one upfront interview and only L2 items reaching owner inbox; unauthorized actions blocked. |
| **M3: E2E Loop + Host Project #1** | Spec-to-Test traceability matrix, deterministic-first mobile E2E + cropped visual QA, stratified benchmark, reconnect Host Project #1. | Sandbox verification auto-opens reproducible fix orders and blocks release readiness on unresolved backfills via `audit-prod-readiness`. |
