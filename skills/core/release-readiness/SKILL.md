---
name: release-readiness
description: Prepare evidence-only release assessments, hotfix evaluations, and rollback plans for owner approval.
---

# Release Readiness

Run only when explicitly requested. Ordinary work orders always keep `DEPLOY: NO`. Agents never merge into a release/production branch, trigger manual deployments, or perform production rollbacks.

1. Compare the release baseline against the exact candidate SHA: list affected user journeys, config/data format changes, dependency ordering, and known gaps. Verify tests, acceptance checks, and human approvals match the exact final commit—any commit change invalidates prior evidence. Run `sh "$HS" audit-prod-readiness` read-only and surface any unbackfilled self-reviews, blocked backfills, or bypass merges.
2. Prepare minimal smoke checks, observation window, baseline metrics, stop conditions, and named owners. For migrations, verify backup restoration, backward read compatibility, and retry reconciliation using non-production data. Note explicitly that code rollback cannot undo external charges or new-format writes; list compensation or forward-fix steps separately.
3. Deliver a concise owner decision packet: `candidate SHA / evidence & gaps / stop conditions / recovery & verification / observation owner`. Mark missing evidence as `unverified`. Only the owner executes the release. Hotfixes follow the same approval discipline and sync back to the default branch.
