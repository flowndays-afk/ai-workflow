# Contract & Regression Review Lens

> Mandatory checklist for R3/CRITICAL changes and single-vendor self-reviews. Inspect only the current diff and its direct impact.

1. **Authorization & Tenant Isolation**: Derive caller identity server-side (never trust client-supplied user IDs, roles, prices, or tiers); verify access rules and queries isolate data per account/tenant and prevent client mutation of protected records.
2. **Idempotency & Retry Safety**: Protect mutations, deductions, grants, and state transitions with stable idempotency keys or unique constraints; ensure retries, double clicks, and concurrent races never double-apply or roll back committed state.
3. **Transaction Boundaries & External Calls**: Apply state and ledger updates inside atomic transactions; keep external network, AI, payment, or messaging calls outside retryable transactions; distinguish invoked from delivered and define compensation or rollback.
4. **API & Data Compatibility**: Preserve backward compatibility for request/response DTOs, legacy field reads, and null/default handling; ensure versioned data migrations never drop or corrupt existing records.
5. **Genuine Counterexample Tests**: Require tests that truly fail if behavior breaks (unauthenticated access, cross-tenant access, concurrent race, replay, invalid input, timezone boundaries); never skip, delete, or weaken existing assertions to pass.
6. **Scope & Reversibility**: Keep changes strictly inside `WRITE_SCOPE` and reversible; blocking defects require `[REVIEW:FIX:N]` and may not be deferred as technical debt.
