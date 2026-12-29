# ai-workflow

Cross-model AI collaboration workflow with Git-native work orders, independent peer review, and trusted local CI merge gates. Zero external runtime dependencies (Node.js 20+ and POSIX `sh`).

> Status: **`v0.2.0` candidate — Milestone A (pinned self-hosting, Orders #1-#6) and Milestone B (versioned modular contracts, registry, verification, handshake codec, and unified order priority, Orders #7-#11) complete and verified on both SHA-1 and SHA-256 Git repositories.**

## Why This Exists

When multiple AI coding clients (such as Claude Code, Codex, and Antigravity) collaborate on the same repository, ad-hoc prompts and self-reported test results break down quickly. `ai-workflow` separates **building**, **independent reviewing**, and **merging** using plain Git primitives and strict fail-closed policy boundaries.

## Architecture Overview

```text
  [ Owner / Planner ]          [ Builder Client ]          [ Reviewer Client ]
           |                            |                           |
           | claim-id / order-post      | order-take / push-ready   | order-take / push-review
           v                            v                           v
  +------------------+         +------------------+        +-------------------+
  | plan-ids branch  |         | work-orders      |        | Feature Branch    |
  | (sequential IDs) |         | (audit ledger)   |        | (READY / PASS)    |
  +------------------+         +------------------+        +-------------------+
                                                                    |
                                                 merge-pr (reads rules & CI strictly
                                                 from trusted origin/<default>)
                                                                    v
                                                       +-------------------------+
                                                       | main (default branch)   |
                                                       | DEPLOY: NO on orders    |
                                                       +-------------------------+
                                                                    |
                                                 Owner manually approves release PR
                                                 after audit-prod-readiness passes
                                                                    v
                                                       +-------------------------+
                                                       | prod (release branch)   |
                                                       +-------------------------+
```

See [`docs/architecture.md`](docs/architecture.md) for the full layout, SHA-1/SHA-256 dual support, and independence topologies.

## 5-Minute Quickstart

1. **Initialize a host repository** (vendors ordinary files—never Git submodules or symlinks):
   ```sh
   node /path/to/ai-workflow/bin/cli.mjs init \
     --cwd /path/to/host-repo \
     --preset node-ts \
     --init-ledgers
   ```
   Supported presets: `minimal`, `node-ts`, `python`, `go` (from [`config/examples/`](config/examples/)). Pass `--with-factories` to include optional polling-mode factory skills, or `--config-path workflow.config.json` to place config at the repo root.

   `--init-ledgers` is **local only**: it never contacts or pushes to remotes. Missing `plan-ids` and `work-orders` branches are created as orphan empty-tree commits with the canonical bootstrap subjects (`plan-id 0: bootstrap` and `[ORDER:INIT] bootstrap`). Re-running `init --init-ledgers` preserves existing branch tips and files, and fails closed without resetting any malformed ledger tip.

2. **Explicitly publish the vendored workflow and ledger branches** (when you are ready for collaboration):
   ```sh
   git add .
   git commit -m "chore: vendor ai-workflow"
   git push -u origin main plan-ids work-orders
   git fetch origin main plan-ids work-orders
   ```
   After this first publication, `claim-id` allocates sequential IDs starting at `1`, repeats return the existing ID for the same title, and `order-post` / `order-list` operate against `origin/work-orders`.

3. **Run read-only health checks**:
   ```sh
   node /path/to/ai-workflow/bin/cli.mjs doctor --cwd /path/to/host-repo
   ```

4. **Preview and claim your first work order**:
   ```sh
   export HS_AGENT=claude
   HS=.agents/skills/git-handshake/scripts/handshake.sh
   sh "$HS" order-peek builder "$HS_AGENT"
   ```

5. **Re-sync or verify drift later** (`--pin` selects the exact version to install, so passing an older commit or tag downgrades the host):
   ```sh
   node /path/to/ai-workflow/bin/cli.mjs sync --cwd /path/to/host-repo --source /path/to/ai-workflow --pin <approved-commit-or-tag>
   node /path/to/ai-workflow/bin/cli.mjs sync --cwd /path/to/host-repo --check
   ```

### Diagnosing Existing Invalid Ledgers (Non-Destructive)

Earlier `v0.1.0` `init --init-ledgers` runs wrote `Initialize plan-ids ledger` and `Initialize work-orders ledger` subjects, which cause `claim-id` to fail with `PLAN_ID_LEDGER_CORRUPT`. Both `init --init-ledgers` and `doctor` reject malformed local ledger tips without resetting or overwriting them.

Inspect local and remote state with read-only commands before taking any manual recovery action:

```sh
git log -n 5 --oneline --decorate plan-ids
git log -n 5 --oneline --decorate work-orders
git ls-remote --heads origin plan-ids work-orders
node /path/to/ai-workflow/bin/cli.mjs doctor --cwd /path/to/host-repo
```

Never force-push or reset a ledger branch that already contains published IDs or work orders. Only recreate a ledger if the owner confirms it holds no real history (for example, a single unpublished bootstrap commit).

## Core vs Optional Features Matrix

| Component | Tier | Description |
| --- | --- | --- |
| `core/config-loader.mjs` | Core | Config schema validation, trusted `--git-ref` loading, non-removable `BASE_PROTECTED_PATHS` floor, path/scope/topic policy engine. |
| `core/handshake.sh` | Core | Git-native ledger, sequential `claim-id`, dual-role claims, anti-self-review, takeover circuit breakers, and merge gate runner. |
| `core/verify-local-ci.sh` | Core | Trusted trial-merge local CI runner executing `ci.localGateCommand` and optional `ci.buildCommand` (skipping build on verified `docsOnly` diffs). |
| `core/review-route.mjs` & `core/review-carryover.mjs` | Core | Pure review/merge state machine and disjoint-base carryover verification. |
| `core/order-priority.mjs` & `core/delivery-skills.mjs` | Core | Dependency DAG priority inheritance, cycle detection, and delivery-stage skill routing. |
| `core/sync-agent-skills.mjs` & `bin/cli.mjs` | Core | Ordinary-file skill synchronizer and vendoring CLI (`init`, `sync`, `doctor`, `modules list`). |
| `packages/` (`contracts`, `registry`, `verification`, `handshake`, `orders`) | Core | Zero-dependency versioned v1 modules for contracts, manifest verification, verification planning, signal codec, and unified queue/dashboard priority evaluation. |
| `skills/core/` (9 skills) & `skills/lenses/` (2 lenses) | Core | Complete English skill library and mandatory R3/self-review dual lenses. |
| `skills/factories/` (`builder-factory`, `review-factory`) | Optional | Manual-only polling-mode factory orchestration with decoupled `scan.sh`/`watch.sh` (`--with-factories`). |
| `core/order-dashboard.mjs` & `core/setup-labels.mjs` | Optional | Read-only pinned GitHub Issue dashboard and label initializer. |
| Stacked PRs (`stack-sync`) | Optional | Straight-chain stacked PR claiming and 2-parent merge sync (up to `policy.maxStackedChain`). |
| `BATCH-WO` / `LANE: S` (`batch-wo-check`) | Optional | Single-order micro-batches (3–8 unique `[ITEM]` entries, net diff `<= 150` lines, zero red-line paths). |
| `MINOR_FIX_ALLOWED` (`push-minor-fix`) | Optional | Single allowlisted non-R3 post-PASS polish commit without re-review (still passes full merge gate). |
| `core/decision-lookup.mjs` / `order-delegate-control` | Optional | Versioned L1 delegation rules, owner-precedent filtering, and immediate ledger overturn switches. |
| Single-vendor fallback & `order-bypass-grant` | Optional | Strictly gated fallback exceptions (R3 single-vendor requires explicit preauthorization; bypass never skips protected paths or CI). |

## Core Security Invariants

1. **Trusted Base Extraction**: Review, policy evaluation, and merge gates read rules and configuration strictly from the trusted default branch ref (`origin/main` via `git show`), never from candidate branch working trees.
2. **Independent Peer Review**: Every change requires an independent reviewer verdict tied to the exact candidate commit and base commit before merging.
3. **Non-Removable Security Floor**: Governance files (`AGENTS.md`, `CLAUDE.md`, `GEMINI.md`, `.agents/**`, `.claude/**`, `.collab/**`, `workflow.config.json`, `.github/**`, `ops/agent-skills/**`, `scripts/verify-local-ci.sh`, `scripts/collab/**`) and secret patterns (`.env`, `.env.*`, `**/*.pem`, `**/*.key`, `**/.npmrc`, `**/.gitattributes`, `.gitmodules`, `**/.mcp.json`) are always unioned into `paths.protected`.
4. **Fail-Closed Policy Evaluation**: Invalid JSON, unknown schema versions, invalid regexes, ambiguous dual configs, or missing trusted refs throw errors rather than silently falling back.
5. **Dual SHA-1 & SHA-256 Support**: Every OID parser, ledger reader, and claim validator supports both 40-hex SHA-1 and 64-hex SHA-256 repositories.
6. **Zero Runtime Dependencies**: Uses only Node.js built-in modules (`>=20`) and POSIX shell tooling.

## Documentation

- [`docs/architecture.md`](docs/architecture.md) — 3-branch Git topology, vendored layout, modules, and independence topologies
- [`docs/architecture/modules.md`](docs/architecture/modules.md) — `v0.2.0` modular architecture, versioned v1 contracts, merge-authorization guard, and legacy adapters
- [`docs/architecture/module-versions.md`](docs/architecture/module-versions.md) — module manifests, deterministic layout resolution, `legacy-v0.1` compatibility, and rollback procedure
- [`docs/security-model.md`](docs/security-model.md) — threat model, trusted extraction, protected floor, exception controls, and release isolation
- [`docs/self-host.md`](docs/self-host.md) — self-hosting `ai-workflow` under a pinned trusted runtime without vendoring into itself
- [`docs/self-host-acceptance.md`](docs/self-host-acceptance.md) — Milestone A (`v0.1.1`) two-client self-host recovery drill record
- [`docs/v0.2.0-acceptance.md`](docs/v0.2.0-acceptance.md) — Milestone B (`v0.2.0`) acceptance, compatibility evidence, rollback plan, and owner sign-off record
- [`docs/roadmap-autonomous.md`](docs/roadmap-autonomous.md) — M0 -> M3 autonomous multi-model architecture blueprint and `design-discuss-v1` protocol
- [`CONTRIBUTING.md`](CONTRIBUTING.md) — development rules, leak guard, SHA-1/SHA-256 requirements, and PR workflow
- [`SECURITY.md`](SECURITY.md) — supported versions, private disclosure, and known attribution limits

## Verification

Run the full verification suite locally (zero external dependencies):

```sh
npm run verify
```

This runs:
1. `npm run syntax-check` — `sh -n` on core and factory shell scripts and `node --check` on all `bin/*.mjs`, `core/*.mjs`, `scripts/*.mjs`, and `packages/**/*.mjs`.
2. `npm run leak-check` — blocks symlinks, secret markers, private-project leftovers, and non-English CJK text.
3. `npm run validate-examples` — validates every starter configuration against [`config/config.schema.json`](config/config.schema.json) and verifies the protected path floor.
4. `npm test` — parallel `node --test 'tests/**/*.test.mjs'` covering config policy, CLI, end-to-end handshake, self-hosting recovery drills, versioned `packages/*` modules, companion modules, skills library, and topic-split governance suites (`gov-batch-minorfix`, `gov-stacked-prs`, `gov-bypass-audit-takeover`, `gov-decide-factory`).

## Delivery History

### v0.1 Migration Roadmap

| Step | Scope | Status |
| :--- | :--- | :--- |
| 1 | Foundation, config contract, `core/config-loader.mjs`, examples, leak guard, tests, CI | Complete |
| 2 | Decouple core Git handshake engine (`core/handshake.sh`) and `core/verify-local-ci.sh` onto `core/config-loader.mjs` | Complete |
| 3 | Parameterize Node companion scripts (`review-route`, `review-carryover`, `order-priority`, `decision-lookup`, `delivery-skills`, `sync-agent-skills`, `setup-labels`, `order-dashboard`), forward-compat schema, and R3 preauth hardening | Complete |
| 4 | Publish English core skills (9), generic dual lenses (2), and optional polling-mode factory skills (2 + decoupled `scan.sh`/`watch.sh`) | Complete |
| 5 | Add vendoring CLI (`init`, `sync`, `doctor`) and host repo templates | Complete |
| 6 | Add parallel topic-split governance integration test suites | Complete |
| 7 | Expand quickstart guide, architecture & security docs, autonomous roadmap, `CONTRIBUTING.md`, `SECURITY.md` | Complete |
| 8 | Final audit, compatibility dry-runs, and `v0.1.0` release | Complete |

### Milestone A & B (`v0.1.1` -> `v0.2.0` Candidate)

| Milestone | Orders | Scope | Status |
| :--- | :--- | :--- | :--- |
| **Milestone A (`v0.1.1`)** | #1-#6 | Canonical ledger bootstrap, mandatory hotfix builds, strict sync inventory checks, safe factory skill removal, pinned self-host runtime (`scripts/self-host.mjs`), two-client SHA-1/SHA-256 recovery drill | Complete |
| **Milestone B (`v0.2.0`)** | #7-#11 | Versioned `packages/contracts`, `packages/registry` manifest validator & `modules list`, `packages/verification` planner/evidence, `packages/handshake` v1 signal codec, `packages/orders` unified queue/dashboard evaluator, `packages/**` trust-root protection | Complete (pending owner tag & pin sign-off; see [`docs/v0.2.0-acceptance.md`](docs/v0.2.0-acceptance.md)) |

## License

[MIT](LICENSE)
