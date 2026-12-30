---
name: architecture-design
description: Design new modules, cross-module contracts, versioned configurations, storage migrations, or boundary replacements.
---

# Architecture Design

1. **Trace real call chains and ownership**: Map readers, writers, dependency direction, and failure compensation across existing contracts and constraints. Cross-check boundaries against [engineering-quality](../engineering-quality/SKILL.md). Keep local edits inside existing boundaries.
2. **Compare modification vs replacement**: Evaluate incremental modification against boundary replacement using identical acceptance cases across implementation effort, compatibility, regression risk, cutover, and maintenance cost. Replace the boundary when patching costs more, while keeping valid contracts and tests. Abstract only demonstrated variation points—avoid speculative platforms.
3. **Design configuration and migrations defensively**: Put high-frequency parameters and policies in versioned, validated configuration (handling missing, invalid, and reverted values). Specify legacy reader compatibility windows, sensitive fields, access scopes, indexes, and read/write cost. For migrations, define synthetic fixtures, batched retries, reconciliation, write cutover, and recovery.
4. **De-risk the highest uncertainty first**: Validate the least-certain external dependency before building around it. Lock minimal input/output schemas, error semantics, versioning, one happy path, and one failure case. Give every external dependency timeouts, fallbacks, and cost caps.

**Handoff**: For cross-domain or hard-to-reverse choices, document `tradeoffs & evidence / interfaces & ownership / rollback / re-evaluation trigger`. Route unapproved product tradeoffs to the owner.

## Mandatory design document review

For every new or revised product or technical design, record these five checks before sign-off. Reviewers independently verify them at first review and re-review.

1. Cost — quantify reads, writes, compute, traffic, storage and external calls per action, per additional user and per month. Label assumptions and distinguish estimates from measurements.
2. Scale — separately model 100× users and 100× history. Identify bottlenecks, limits and fallback behavior.
3. Idle use — bound polling, subscriptions, retries and scheduled work while inactive, backgrounded or reconnecting. State stop conditions.
4. Data lifecycle — identify owners, growth, retention, archival, deletion and backup recovery for each data class.
5. Architecture — trace ownership, coupling, redundant mechanisms, full scans or recomputation, consistency and recovery.

Record a verdict, evidence or assumptions, risk and verification method per check. Explain each N/A. Missing checks, missing critical evidence or unresolved major risks block design approval. Specify fixes and retest criteria. Reuse unchanged evidence by reference and recheck affected paths. Include this record in the handoff.
