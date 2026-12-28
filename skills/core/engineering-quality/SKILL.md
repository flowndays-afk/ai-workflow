---
name: engineering-quality
description: Shared architecture boundaries, counterexample checks, and impact-based testing standards for Builders and Reviewers.
---

## Shared Engineering Standards

Inspect only the current delta and its direct impact. Escalate pre-existing security, billing, or data-loss risks when spotted, without refactoring unrelated code.

| Concern | Implementation boundary | Counterexample to verify |
|---|---|---|
| Modules & dependencies | Clients talk to servers through typed APIs. Pure domain logic stays free of platform/SDK imports. Storage and external SDKs stay behind adapters. Cross-module calls use public exports. Before reading upstream data, search the code (`git grep`) for the real collection, path, field, and exported function; never invent a structure that nothing writes. | Compare new imports and re-exports against baseline: zero boundary crossings, zero runtime cycles; swapping storage leaves domain rules intact. |
| State & configuration | Each piece of state has one writer and one authoritative source. Each rule (entitlement, billing, timing, quota, deduplication, permission) has one guard. UI never duplicates server business rules. Variable limits and policies come from validated config. | Changing one parameter needs no multi-file UI patch. Multiple entrypoints share the same plan. Forged client tiers or prices are rejected. |
| Records & entitlements | Define identity, transaction boundary, idempotency key, and compensation. Keep external calls outside retryable transactions; settle on confirmed delivery. | Test account switch, concurrent last-unit race, replay, timeout, day/timezone boundary, and expiry. Verify zero double-charges, cross-account leaks, or lost progress. |
| Async & switching | Save, advance, cleanup, and retry run through a serial queue or transactional lease. A stale request never overwrites newer state. | Retry or switch state after a write landed but its response was lost. Test remount, account or session switch, dirty initial state, and reconnect. |
| Data & content versioning | Adding, updating, or retiring records changes data, not control flow. Use stable IDs and explicit revision numbers; pin active sessions to versions. | Verify archive, withdrawal, and rollback on synthetic items. Ensure hidden answers or private fields never leak before submission. |
| Storage & privacy | Hot paths read by key or pagination. Versioned data migrates without loss. Telemetry uses allowlists with retention and deletion rules and never blocks core flows. | Growing dataset size introduces no full scans. Corrupted snapshots fail closed. Raw media, PII, and secrets stay out of logs and analytics. |
| Cost, reliability & UX | Keep static/cached paths free of live external API calls. Bound retries and distinguish invoked from delivered. Honor locale and mobile usability rules. | Test fallback, permission denial, offline/resume, and accessibility (touch target size, readable inputs, loading and error states). |

Track cross-order non-blocking follow-ups under a PR technical-debt section with location, cost, owner, review trigger, and exit evidence. Never defer blocking defects.

# Impact-Based Testing

- Trace the diff to callers, config, data, and async dependencies; test happy paths, failure paths, and the original bug. Select dynamic dependencies and deleted paths by hand, and investigate a zero-match selection. Do not re-run unrelated suites repeatedly during iteration.
- For each upstream source, at least one test creates its data through the real writer function. If that is impossible, use the same ID generator and real types, and state why.
- Search every path that shares a root cause. Reviewers report them all in round 1; Builders list the paths and their tests, then fix them in one pass.
- Verify authorization, idempotency, reconciliation, and recovery for identity, money, or migration changes. Run full regression when shared foundations change or impact is unclear.
- Cite green CI only when it ran on the exact commit SHA; CI never replaces independent review. When tools are unavailable, design the test cases and explicitly state what was not executed.
