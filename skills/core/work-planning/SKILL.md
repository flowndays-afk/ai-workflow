---
name: work-planning
description: Break down requirements into independently verifiable work orders with explicit dependencies, parallel lanes, write scopes, and merge order.
---

# Work Planning & Decomposition

Confirm the desired user outcome, success and failure examples, and explicit non-goals first. Prefer existing configuration over adding new features. Re-evaluate only affected acceptance criteria and dependencies when requirements change; escalate product conflicts to the owner.

1. **One verifiable outcome per order**: Bundle tiny changes that share one verification and cannot ship independently. Split multiple paths that can fail independently rather than splitting arbitrarily by file or line count. Prefer separating pure logic (state machines, reconciliation, aggregation) from API and UI wiring. When the expected net diff exceeds 3000 lines, state in the draft why it is not split.
2. **Map dependencies and write scopes accurately**: Separate hard blocking prerequisites (`AFTER`), interface contracts, and shared-file writes. Verify the DAG is acyclic with no missing IDs. Assign a single writer or explicit serial order for shared files. Search callers and tests referencing every changed behavior, constant, copy string, or component (`git grep -n '<symbol>'`) and include them in `WRITE_SCOPE`—especially tests asserting old behavior. Before finalizing, check the draft against current default-branch code (real collections, fields, and exported signatures) and record the commit you checked.
3. **Contract first, parallel second**: Agree on DTOs, error semantics, synthetic examples, integration owner, and merge order before dispatching providers and consumers in parallel. Schedule ready work every round and prioritize unblocking review bottlenecks. Place optional items behind required milestones.
4. **Separate review rigor from merge policy**: Draft each order with `outcome / prerequisites / parallel group / WRITE_SCOPE / acceptance & rollback`. Separate implementation from live enablement or permission expansion so approved code is not tied to pending decisions. Classify `RISK` / `WORKFLOW` independently from `MERGE_POLICY`:
   - `R3` / `CRITICAL` with `AUTO_AFTER_PASS` requires `MERGE_CLASS: APPROVED_IMPL`, non-placeholder `DECISION_BASIS`, `REVERSIBLE: YES`, narrow non-protected `WRITE_SCOPE`, and `ADVANCED` tiers on both sides.
   - `HUMAN_APPROVAL` requires concrete `DECISION_NEEDED`, `DECISION_IMPACT`, and `DECISION_RECOMMENDATION`.
   - Tiny non-redline batches may use `LANE: S` and `BATCH-WO: <batchId>` (1 order = 1 batch, 3–8 unique `- [ITEM]` lines, net diff `<= 150` lines, zero protected or forced-R3 paths, 1 lightweight independent review).

Planning produces drafts only. Do not call `claim-id`, `order-post`, start factories, or edit code until the owner approves.
