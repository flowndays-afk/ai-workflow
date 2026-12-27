ID: <NEXT_ID_FROM_CLAIM_ID>
TITLE: <Exact title used with claim-id>
BASE: main
BRANCH: feat/plan-<ID>-<short-slug>
AFTER: none
PRIORITY: P1
COMPLEXITY: L2
RISK: R2
WORKFLOW: CROSS
BUILDER_MODEL: STANDARD
REVIEWER_MODEL: ADVANCED
MODEL_WHY: <Why these model tiers match the change complexity and risk>
MERGE_POLICY: AUTO_AFTER_PASS
# For R3/CRITICAL using AUTO_AFTER_PASS, uncomment and complete all three:
# MERGE_CLASS: APPROVED_IMPL
# DECISION_BASIS: <ADR or confirmed owner decision ID>
# REVERSIBLE: YES
# For HUMAN_APPROVAL, uncomment and complete all three (non-placeholder):
# DECISION_NEEDED: <Concrete decision required>
# DECISION_IMPACT: <What changes under each option>
# DECISION_RECOMMENDATION: <Recommended option and rationale>
# Optional lane and micro-batch (1 BATCH-WO order = 1 batch, 3-8 unique - [ITEM] lines):
# LANE: S
# BATCH-WO: <batch-id>
DEPLOY: NO
WRITE_SCOPE: <path/to/file1,path/to/file2>
TEST_SCOPE: <tests/file1.test.mjs>

## Builder

### Goal
Describe the concrete outcome and why it is needed.

### Scope & Exclusions
- Allowed edits: list the exact files/directories inside `WRITE_SCOPE` and `TEST_SCOPE`.
- Explicitly out of scope: list adjacent modules that must not change.

### Acceptance Criteria
- [ ] Criterion 1 (verifiable by test or inspection)
- [ ] Criterion 2

### Rollback
How to revert cleanly (typically reverting the single squash commit).

### Verification Commands
- `<your affected test command>`

## Reviewer

### Independent Checks
- Verify diff stays strictly within `WRITE_SCOPE` and `TEST_SCOPE`.
- Confirm tests genuinely fail if the changed behavior breaks.
- Check boundary/failure cases and fail-closed behavior.

### Counterexamples to Probe
- Counterexample 1
- Counterexample 2

### Approval Criteria
- Independent `[REVIEW:PASS]` tied to exact `BASE` and `HEAD` SHAs.
- `DEPLOY: NO` present on verdict.
