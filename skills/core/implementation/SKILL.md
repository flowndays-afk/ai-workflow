---
name: implementation
description: Builder workflow for implementing, resuming, or repairing work orders alongside shared engineering standards and impact-based testing.
---

# Builder

1. **Before coding**: Verify the order header, real code signatures, existing rules, and tests. Write 1–3 lines stating goal, allowed files and state ownership, dependencies, and rollback. Then spend about 5 minutes on invariants: each core invariant and its single guard, transaction and external-call boundaries, and a state-transition table covering reordering, retry, replay, switching, concurrency, and crash recovery. Find the real writer of every input you read and the real caller of every entrypoint you add; report a missing one as `not wired`, never as zero or done. Pair each key acceptance item with an observable outcome and the strongest failing counterexample. For L3 or R3 orders and repair rounds, read only the matching sections of [cases](references/cases.md).
2. **Choose minimal sound designs**: De-risk uncertain interfaces first. Follow contracts locked during design; escalate scope conflicts or product tradeoffs via the order flow rather than silently rewriting boundaries.
3. **During implementation**: Write or reproduce the failing test first, make the smallest verifiable change, and test both happy and failure paths. Align inputs, outputs, error semantics, and synthetic fixtures across parallel work, keeping one writer per shared file. Validate version compatibility, timeouts, and retries against real persistence during integration; note explicitly when only mocks were used.
4. **Self-check before handoff**: Run only affected tests until the final gate.
   - Audit the actual diff against [engineering-quality](../engineering-quality/SKILL.md) and each acceptance criterion; add missing tests and remove unintended changes.
   - **Mutation check**: Really break the 3 most critical guards (all of them if fewer), run the tests, and restore every edit. If a test stays green, strengthen it and repeat. Skip only when the diff has no guard, and say so.
   - **State machines only** (billing, timing, cleanup): Run 200–500 random sequences from fixed seeds, injecting lost responses, timeouts, reordering, concurrency, and interruption.
5. **Hand off**: Run the repository's pre-push verification gate once. Handle reversible, non-redline, in-scope micro-choices directly and label them `[ASSUMPTION]` in `## Manifest` (assumption, basis, rollback). Route owner decisions (including price, privacy, security, release, irreversible, or authority items) strictly through `order-block --kind decision` with all 7 required fields. Keep `## Manifest` concise (`scope & tradeoffs / [ASSUMPTION] / counterexamples & results / verification gaps & rollback`); never paste full logs. Add self-check evidence of at most 15 lines, and write `unverified` where you have none:

   ```text
   ### Self-check evidence
   - Data source: <input> <- <real writer, file:line> <- <test name>
   - Wiring: <new entrypoint> <- <real caller, file:line>, or `not wired` and why
   - Mutation: <file:line, what was broken> -> <test that failed>; restored
   - Counterexample: <case section> -> <case tried and result>
   - Model: <actual model name, or unknown>
   ```
6. **Repair the root cause, not the cited line**: Reproduce the feedback first. State the root cause in one sentence, then search every path that shares it: other entrypoints, error codes, accounts or sessions, and failure and retry branches. Fix them in one pass with a test for each path, limited to the delta since the prior delivery. Report `root cause -> paths -> tests`, and check that new counters, flags, or messages introduce no regression.
