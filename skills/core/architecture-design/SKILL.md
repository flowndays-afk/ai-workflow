---
name: architecture-design
description: Design new modules, cross-module contracts, versioned configurations, storage migrations, or boundary replacements.
---

# Architecture Design

1. **Trace real call chains and ownership**: Map readers, writers, dependency direction, and failure compensation across existing contracts and constraints. Cross-check boundaries against [engineering-quality](../engineering-quality/SKILL.md). Keep local edits inside existing boundaries.
2. **Compare modification vs replacement**: Evaluate incremental modification against boundary replacement using identical acceptance cases across implementation effort, compatibility, regression risk, cutover, and maintenance cost. Replace the boundary when patching costs more, while keeping valid contracts and tests. Abstract only demonstrated variation points—avoid speculative platforms.
3. **Design configuration and migrations defensively**: Put high-frequency parameters and policies in versioned, validated configuration (handling missing, invalid, and reverted values). Specify legacy reader compatibility windows, sensitive fields, access scopes, indexes, and read/write cost. For migrations, define synthetic fixtures, batched retries, reconciliation, write cutover, and recovery.
4. **De-risk the highest uncertainty first**: Validate the least-certain external dependency before building around it. Lock minimal input/output schemas, error semantics, versioning, one happy path, and one failure case. Give every external dependency timeouts, fallbacks, and cost caps.

**Handoff**: For cross-domain or hard-to-reverse choices, document only `tradeoffs & evidence / interfaces & ownership / rollback / re-evaluation trigger`. Route unapproved product tradeoffs to the owner.
