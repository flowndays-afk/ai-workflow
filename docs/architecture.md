# Architecture Overview

`ai-workflow` separates **building**, **independent reviewing**, and **merging** across multiple AI coding clients using plain Git primitives, deterministic Node.js policy checks, and POSIX shell scripts. It has zero external runtime dependencies.

## 1. Three-Branch Git Topology

All collaboration state lives inside Git—no external database or background daemon is required in `v0.1`.

```text
+-------------------------------------------------------------------------+
|  Remote Repository (origin)                                             |
|                                                                         |
|  1. Default branch (main)                                               |
|     - Trusted source of .collab/config.json (or workflow.config.json)   |
|     - Trusted source of scripts/collab/* and ops/agent-skills/*         |
|     - Updated only via reviewed PRs or verified local trial-merge gates |
|                                                                         |
|  2. Ledger branch (work-orders, orphan)                                 |
|     - orders/<ID>.md specifications and immutable audit commits         |
|     - [ORDER:POST], [ORDER:CLAIM], [ORDER:START], [ORDER:TAKEOVER],     |
|       [ORDER:BLOCK], [ORDER:DECIDE], [ORDER:DELEGATE_CONTROL],          |
|       [ORDER:BYPASS], [ORDER:AMEND], [ORDER:DONE]                       |
|                                                                         |
|  3. Sequential ID allocator (plan-ids, orphan)                          |
|     - Monotonic atomic ID allocation via compare-and-push               |
|     - Prevents colliding order IDs across concurrent clients            |
+-------------------------------------------------------------------------+
```

A fourth optional branch (for example `prod`, configured via `branches.release`) isolates releases. Ordinary work orders always carry `DEPLOY: NO` and never merge directly into the release branch.

## 2. Dual SHA-1 and SHA-256 Git Support

GitHub and local Git repositories may use either SHA-1 (40-hex object IDs) or SHA-256 (64-hex object IDs). Every OID parser, commit matcher, ledger reader, and claim token validator across `core/` accepts both formats (`(?:[0-9a-f]{64}|[0-9a-f]{40})`), ensuring consistent behavior regardless of repository object format.

## 3. Ordinary-File Vendoring Layout

Host repositories vendor workflow files as **ordinary regular files**—never Git submodules and never repository symlinks—because trusted base extraction reads files strictly via `git show origin/<default>:<path>`, which cannot traverse gitlinks or symlinks.

```text
host-repo/
├── AGENTS.md                        # Entrypoint contract (user-owned)
├── CLAUDE.md                        # Client adapter pointer (user-owned)
├── GEMINI.md                        # Client adapter pointer (user-owned)
├── .collab/
│   ├── config.json                  # Project policy (or workflow.config.json)
│   ├── config.schema.json           # Managed JSON schema
│   └── ai-workflow.lock.json        # SHA-256 & mode digest lockfile
├── scripts/collab/
│   ├── handshake.sh                 # Core Git ledger & gate engine (0755)
│   ├── verify-local-ci.sh           # Trusted local trial-merge runner (0755)
│   ├── config-loader.mjs            # Policy engine (ESM + CLI)
│   ├── review-carryover.mjs         # Disjoint-base carryover checker
│   ├── review-route.mjs             # Review/merge state machine
│   ├── order-priority.mjs           # DAG priority & cycle evaluator
│   ├── decision-lookup.mjs          # Rules parser & precedent tracker
│   ├── delivery-skills.mjs          # Stage-to-skill router
│   ├── sync-agent-skills.mjs        # Single-source mirror generator
│   ├── setup-labels.mjs             # Idempotent GitHub label initializer
│   └── order-dashboard.mjs          # Optional pinned Issue dashboard
├── ops/agent-skills/
│   ├── registry.json                # Skill manifest (host can add domains)
│   ├── core/                        # 9 canonical workflow skills
│   ├── lenses/                      # 2 dual-lens review checklists
│   ├── factories/                   # Optional polling-mode factories
│   └── domains/                     # Host-owned project guardrails
├── .agents/skills/                  # Ordinary-file mirror (Codex/Antigravity)
└── .claude/skills/                  # Ordinary-file mirror (Claude Code)
```

User-owned files (`AGENTS.md`, `CLAUDE.md`, `GEMINI.md`, host config, `ops/agent-skills/domains/**`, `ops/agent-skills/core/decision-agent/references/rules.md`, and `ops/agent-skills/registry.json`) are preserved untouched across `ai-workflow sync` runs.

## 4. Core Modules

| Module | Responsibility |
| --- | --- |
| `core/config-loader.mjs` | Single source of truth for schema validation, trusted `--git-ref` loading, `BASE_PROTECTED_PATHS` unioning, path/scope/topic policy checks, and shell variable export. |
| `core/handshake.sh` | Atomic ledger operations, claim/takeover leases, review signal verification, stacked PR coordination, `BATCH-WO` checks, `MINOR_FIX_ALLOWED` enforcement, bypass grants, decision tracking, and merge execution. |
| `core/verify-local-ci.sh` | Sandboxed trial-merge local CI wrapper that runs `ci.localGateCommand` and optional `ci.buildCommand` (skipping build only when every changed path matches `paths.docsOnly`). |
| `core/review-route.mjs` | Pure review and merge routing state machine enforcing independence topologies and permanent builder exclusion sets. |
| `core/review-carryover.mjs` | Verifies whether an existing `[REVIEW:PASS]` remains valid after the default branch advances (strictly disjoint files, no sensitive or global inputs). |
| `core/order-priority.mjs` | Dependency DAG evaluator with cycle detection, dead-blocked propagation, and recursive priority inheritance. |
| `core/decision-lookup.mjs` | Parses versioned `rules.md`, enforces non-delegable boundaries, filters owner-only precedents, and replays boundary assertions. |
| `core/delivery-skills.mjs` | Maps delivery stages (`scope`, `design`, `plan`, `build`, `repair`, `review`, `recheck`, `release`) to required skills, domain overlays, and dual lenses. |
| `core/sync-agent-skills.mjs` | Materializes canonical `skills/` sources into `.agents/skills/` and `.claude/skills/` as ordinary files while rejecting symlinks, unregistered sources, and oversized lenses. |
| `core/setup-labels.mjs` | Idempotent GitHub REST initializer for repository labels. |
| `core/order-dashboard.mjs` | Optional read-only GitHub pinned Issue dashboard renderer and deduplicated alert notifier. |

## 5. Independence Topologies

`core/review-route.mjs` and `core/handshake.sh` classify reviews under three independence labels:

1. **`cross-vendor` (default)**: Builder and Reviewer belong to distinct AI clients/vendors.
2. **`same-vendor-cross-model`**: Same client/vendor using two distinct declared models (requires explicit preauthorization on `R3` / `CRITICAL` orders).
3. **`same-vendor-isolated-session`**: Single-model fallback running in a fresh isolated session with a distinct claim token and mandatory dual lenses (never permitted on protected paths or unauthorized `R3` orders).

**Permanent exclusion set**: Any client that enters `STARTED`, `TAKEOVER`, or `LEGACY` on the Builder role for an order is permanently barred from reviewing that same order.
