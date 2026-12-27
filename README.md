# ai-workflow

Cross-model AI collaboration workflow with Git-native work orders, independent peer review, and trusted local CI merge gates.

> Status: **v0.1 migration in progress.** Steps 1–5 (config contract, policy engine, decoupled `core/handshake.sh`, generic `core/verify-local-ci.sh`, all 8 companion Node modules, English core skills, generic dual lenses, optional polling-mode factories, vendoring CLI `bin/cli.mjs`, host repo templates, leak guard, tests, and CI) are live.

## Why This Exists

When multiple AI coding clients (such as Claude Code, Codex, and Antigravity) collaborate on the same repository, ad-hoc prompts and self-reported test results break down quickly. `ai-workflow` separates **building**, **independent reviewing**, and **merging** using plain Git primitives and strict fail-closed policy boundaries.

## Core Security Invariants

1. **Trusted Main Extraction**: Review, policy evaluation, and merge gates read rules and configuration strictly from the trusted default branch ref (for example `origin/main` via `git show`), never from candidate branch working trees.
2. **Independent Peer Review**: Every change requires an independent reviewer verdict tied to the exact candidate commit and base commit before merging.
3. **Non-Removable Security Floor**: Governance files (`AGENTS.md`, `CLAUDE.md`, `GEMINI.md`, `.agents/**`, `.claude/**`, `.collab/**`, `workflow.config.json`, `.github/**`, `ops/agent-skills/**`, `scripts/verify-local-ci.sh`, `scripts/collab/**`) and secret patterns (`.env`, `.env.*`, `**/*.pem`, `**/*.key`, `**/.npmrc`, `**/.gitattributes`, `.gitmodules`, `**/.mcp.json`) are always unioned into `paths.protected` even if a repository leaves `paths.protected` empty.
4. **Fail-Closed Policy Evaluation**: Invalid JSON, unknown schema versions, invalid regexes, ambiguous dual configs, or missing trusted refs throw errors rather than silently falling back.
5. **Zero Runtime Dependencies**: Uses only Node.js built-in modules (`>=20`) and POSIX shell tooling.

## Core Engine Components

- [`core/config-loader.mjs`](core/config-loader.mjs) - single source of truth for `workflow.config.json` / `.collab/config.json` validation, trusted Git-ref loading, and path/scope/topic policy checks (ESM API + CLI).
- [`core/handshake.sh`](core/handshake.sh) - config-driven Git ledger, work-order queue, dual-agent claim/review signal protocol, and merge gate runner (with explicit R3 single-vendor preauthorization gating).
- [`core/verify-local-ci.sh`](core/verify-local-ci.sh) - generic trusted trial-merge local CI wrapper executing `ci.localGateCommand` and optional `ci.buildCommand` (skipping build only on verified `docsOnly` diffs).
- [`core/review-route.mjs`](core/review-route.mjs) - pure review and merge state-machine router supporting SHA-1/SHA-256 OIDs and three independence topologies (`cross-vendor`, `same-vendor-cross-model`, `same-vendor-isolated-session`).
- [`core/review-carryover.mjs`](core/review-carryover.mjs) - trusted commit-ref carryover checker verifying non-overlapping, non-sensitive base increments.
- [`core/order-priority.mjs`](core/order-priority.mjs) - dependency-graph evaluator with cycle detection, dead-blocked propagation, and recursive priority inheritance.
- [`core/decision-lookup.mjs`](core/decision-lookup.mjs) - fail-closed decision-agent boundary evaluator, versioned rules parser, owner-precedent tracker, and boundary-case replayer.
- [`core/delivery-skills.mjs`](core/delivery-skills.mjs) - delivery-stage-to-skill router with config-driven domain overlays and dual-lens attachment.
- [`core/sync-agent-skills.mjs`](core/sync-agent-skills.mjs) - single-source skill synchronizer generating ordinary-file mirrors and pointers without repository symlinks.
- [`core/setup-labels.mjs`](core/setup-labels.mjs) - idempotent GitHub REST label initializer respecting configured dashboard labels.
- [`core/order-dashboard.mjs`](core/order-dashboard.mjs) - transitional read-only GitHub pinned Issue dashboard and deduplicated alert notifier.

## Skills Library (`skills/`)

Canonical English skills registered in [`skills/registry.json`](skills/registry.json) (synced as ordinary files, never repository symlinks):

- **Core Skills (`skills/core/`, 9 skills)**: `work-orders`, `work-planning`, `architecture-design`, `engineering-quality` (+ `references/delivery.md`), `implementation`, `independent-review`, `git-handshake` (+ 6 references: `builder`, `reviewer`, `dispatch`, `merge`, `signals`, `schedule`), `release-readiness`, and manual-only `decision-agent` (+ starter `references/rules.md`).
- **Dual Review Lenses (`skills/lenses/`, 2 lenses)**: `lens-domain-compliance.md` and `lens-contract-regression.md` (mandatory for R3/CRITICAL and single-vendor self-reviews).
- **Optional Factory Skills (`skills/factories/`, v0.1 polling mode)**: manual-only `builder-factory` and `review-factory` (with config-driven `scripts/scan.sh`, `scripts/watch.sh`, `references/child.md`, and `references/platforms.md`).

## Configuration Contract (`workflow.config.json` or `.collab/config.json`)

Every host repository keeps its project-specific rules in either `workflow.config.json` or `.collab/config.json` (having both fails closed unless `--config` is passed) conforming to [`config/config.schema.json`](config/config.schema.json). Ready-to-use starters live in [`config/examples/`](config/examples/):

- `config/examples/minimal.json` - smallest starter configuration
- `config/examples/node-ts.json` - Node.js / TypeScript web application
- `config/examples/python.json` - Python application using `pytest`
- `config/examples/go.json` - Go service using `go test ./...`

Minimal example:

```json
{
  "$schema": "https://github.com/flowndays-afk/ai-workflow/config/config.schema.json",
  "schemaVersion": 1,
  "project": {
    "name": "my-app",
    "timezone": "UTC"
  },
  "paths": {
    "protected": ["infra/**"],
    "forcedR3": ["src/auth/**", "src/billing/**"]
  }
}
```

### Policy CLI (`core/config-loader.mjs`)

```sh
node core/config-loader.mjs validate --config config/examples/minimal.json
node core/config-loader.mjs --git-ref HEAD json
node core/config-loader.mjs --config config/examples/node-ts.json get branches.default
node core/config-loader.mjs --config config/examples/node-ts.json check-path protected AGENTS.md
node core/config-loader.mjs --config config/examples/node-ts.json check-scope auto-valid src/app/page.tsx
node core/config-loader.mjs --config config/examples/node-ts.json check-topic "update pricing table"
```

## Vendoring CLI & Host Templates

Host repositories vendor ordinary files (never Git submodules or symlinks) so trusted `git show origin/<default>:<path>` extraction always succeeds:

```sh
# Initialize a host repository with config, templates, vendored files, and optional local ledger branches
node bin/cli.mjs init --cwd /path/to/host-repo --preset node-ts --init-ledgers

# Include optional polling-mode factory skills and place config at workflow.config.json
node bin/cli.mjs init --cwd /path/to/host-repo --preset minimal --config-path workflow.config.json --with-factories

# Re-sync from a pinned Git commit or tag in a local ai-workflow checkout
node bin/cli.mjs sync --cwd /path/to/host-repo --source /path/to/ai-workflow --pin v0.1.0

# Verify zero drift without modifying files
node bin/cli.mjs sync --cwd /path/to/host-repo --check

# Run read-only repository health checks
node bin/cli.mjs doctor --cwd /path/to/host-repo
```

Vendored host layout:

- `.collab/config.json` (or `workflow.config.json`), `.collab/config.schema.json`, and `.collab/ai-workflow.lock.json` (records SHA-256 digests and executable bits of managed files; user-owned files such as `AGENTS.md`, `ops/agent-skills/domains/**`, `ops/agent-skills/core/decision-agent/references/rules.md`, and `ops/agent-skills/registry.json` stay editable).
- `scripts/collab/` — `handshake.sh`, `verify-local-ci.sh`, and all companion `.mjs` modules.
- `ops/agent-skills/` — canonical skill sources (including `handshake.sh` + `config-loader.mjs` under `core/git-handshake/scripts/`), mirrored as ordinary files into `.agents/skills/` and `.claude/skills/`.
- `templates/` — starter `AGENTS.md`, `CLAUDE.md`, `GEMINI.md`, `work-order.md` (copied to `docs/work-order-template.md`), and optional `ci-workflow.yml`.

## Verification

Run the full verification suite locally (zero external dependencies):

```sh
npm run verify
```

This runs:
1. `npm run syntax-check` (`sh -n` on core and factory shell scripts and `node --check` on all `bin/*.mjs`, `core/*.mjs`, and `scripts/*.mjs`).
2. `npm run leak-check` (`scripts/leak-check.mjs`) - blocks symlinks, secret markers, private-project leftovers, and non-English CJK text.
3. `npm run validate-examples` (`scripts/validate-examples.mjs`) - validates every starter configuration against the schema and verifies the non-removable protected path floor.
4. `npm test` (`node --test 'tests/**/*.test.mjs'`) - runs unit, git-ref isolation, policy boundary, CLI, end-to-end handshake, companion module, skills library, and vendoring CLI tests.

## v0.1 Migration Roadmap

| Step | Scope | Status |
| :--- | :--- | :--- |
| 1 | Foundation, config contract, `core/config-loader.mjs`, examples, leak guard, tests, CI | Complete |
| 2 | Decouple core Git handshake engine (`core/handshake.sh`) and `core/verify-local-ci.sh` onto `core/config-loader.mjs` | Complete |
| 3 | Parameterize Node companion scripts (`review-route`, `review-carryover`, `order-priority`, `decision-lookup`, `delivery-skills`, `sync-agent-skills`, `setup-labels`, `order-dashboard`), forward-compat schema, and R3 preauth hardening | Complete |
| 4 | Publish English core skills (9), generic dual lenses (2), and optional polling-mode factory skills (2 + decoupled `scan.sh`/`watch.sh`) | Complete |
| 5 | Add vendoring CLI (`init`, `sync`, `doctor`) and host repo templates | Complete |
| 6 | Migrate isolated mock-repo integration test suite | Planned |
| 7 | Expand quickstart guide, architecture docs, `CONTRIBUTING.md`, `SECURITY.md` | Planned |
| 8 | Final audit and `v0.1.0` tag | Planned |

## License

[MIT](LICENSE)
