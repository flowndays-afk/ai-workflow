---
name: implementation
description: Builder workflow for implementing, resuming, or repairing work orders alongside shared engineering standards and impact-based testing.
---

# Builder

1. **Before coding**: Verify the order header, real code signatures, existing rules, and tests. Write 1–3 lines stating goal and invariants, allowed files and state ownership, dependencies, and rollback. Pair each key acceptance item with an observable outcome and the strongest failing counterexample. On repair rounds, reproduce the feedback first and apply only the delta since the prior delivery.
2. **Choose minimal sound designs**: De-risk uncertain interfaces first. Follow contracts locked during design; escalate scope conflicts or product tradeoffs via the order flow rather than silently rewriting boundaries.
3. **During implementation**: Write or reproduce the failing test first, make the smallest verifiable change, and test both happy and failure paths. Align inputs, outputs, error semantics, and synthetic fixtures across parallel work, keeping one writer per shared file. Validate version compatibility, timeouts, and retries against real persistence during integration; note explicitly when only mocks were used.
4. **Before handoff**: Audit the actual diff against [engineering-quality](../engineering-quality/SKILL.md) and each acceptance criterion; add missing tests and remove unintended changes. Run the repository's pre-push verification gate. Handle reversible, non-redline, in-scope micro-choices directly and label them `[ASSUMPTION]` in `## Manifest` (assumption, basis, rollback). Route owner decisions (including price, privacy, security, release, irreversible, or authority items) strictly through `order-block --kind decision` with all 7 required fields. Keep `## Manifest` concise (`scope & tradeoffs / [ASSUMPTION] / counterexamples & results / verification gaps & rollback`); never paste full logs.
