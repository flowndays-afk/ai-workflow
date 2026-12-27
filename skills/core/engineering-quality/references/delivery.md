# Switching Stages on Demand

- Start with `scope` to confirm user value and non-goals when adding a new alert or capability.
- Move to `design` to lock schemas, version identifiers, ownership, and failure semantics.
- Use `plan` so producers and consumers can develop in parallel against shared synthetic fixtures.
- For threshold-only changes, verify below, equal to, and above the threshold plus deduplication and recovery. For data-contract changes, also check caching, consumers, and in-flight sessions.
- On `[REVIEW:FIX:N]`, Builder enters `repair` to reproduce first; Reviewer enters `recheck` to verify each finding and regression independently.
- Run `release` only when explicitly requested by the owner. Keep specific alert thresholds, recipients, and runbooks in feature documentation.
