# ai-workflow

Cross-model AI collaboration workflow with Git-native work orders, independent peer review, and trusted local CI merge gates.

> Status: **v0.1 migration in progress.** Steps 1 and 2 (config contract, policy engine, decoupled `core/handshake.sh`, generic `core/verify-local-ci.sh`, leak guard, tests, and CI) are live.

## Why This Exists

When multiple AI coding clients (such as Claude Code, Codex, and Antigravity) collaborate on the same repository, ad-hoc prompts and self-reported test results break down quickly. `ai-workflow` separates **building**, **independent reviewing**, and **merging** using plain Git primitives and strict fail-closed policy boundaries.

## Core Security Invariants

1. **Trusted Main Extraction**: Review, policy evaluation, and merge gates read rules and configuration strictly from the trusted default branch ref (for example `origin/main` via `git show`), never from candidate branch working trees.
2. **Independent Peer Review**: Every change requires an independent reviewer verdict tied to the exact candidate commit and base commit before merging.
3. **Non-Removable Security Floor**: Governance files (`AGENTS.md`, `CLAUDE.md`, `GEMINI.md`, `.agents/**`, `.claude/**`, `.collab/**`, `.github/**`, `ops/agent-skills/**`, `scripts/verify-local-ci.sh`, `scripts/collab/**`) and secret patterns (`.env`, `.env.*`, `**/*.pem`, `**/*.key`, `**/.npmrc`, `**/.gitattributes`, `.gitmodules`, `**/.mcp.json`) are always unioned into `paths.protected` even if a repository leaves `paths.protected` empty.
4. **Fail-Closed Policy Evaluation**: Invalid JSON, unknown schema versions, invalid regexes, or missing trusted refs throw errors rather than silently falling back.
5. **Zero Runtime Dependencies**: Uses only Node.js built-in modules (`>=20`) and POSIX shell tooling.

## Core Engine Components

- [`core/config-loader.mjs`](core/config-loader.mjs) - single source of truth for `.collab/config.json` validation, trusted Git-ref loading, and path/scope/topic policy checks (ESM API + CLI).
- [`core/handshake.sh`](core/handshake.sh) - config-driven Git ledger, work-order queue, dual-agent claim/review signal protocol, and merge gate runner.
- [`core/verify-local-ci.sh`](core/verify-local-ci.sh) - generic trusted trial-merge local CI wrapper executing `ci.localGateCommand` and optional `ci.buildCommand` (skipping build only on verified `docsOnly` diffs).

## Configuration Contract (`.collab/config.json`)

Every host repository keeps its project-specific rules in a single `.collab/config.json` file conforming to [`config/config.schema.json`](config/config.schema.json). Ready-to-use starters live in [`config/examples/`](config/examples/):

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

## Verification

Run the full verification suite locally (zero external dependencies):

```sh
npm run verify
```

This runs:
1. `npm run syntax-check` (`sh -n` on `core/handshake.sh` and `core/verify-local-ci.sh`).
2. `npm run leak-check` (`scripts/leak-check.mjs`) - blocks symlinks, secret markers, private-project leftovers, and non-English CJK text.
3. `npm run validate-examples` (`scripts/validate-examples.mjs`) - validates every starter configuration against the schema and verifies the non-removable protected path floor.
4. `npm test` (`node --test 'tests/**/*.test.mjs'`) - runs unit, git-ref isolation, policy boundary, CLI, end-to-end handshake, and leak-guard tests.

## v0.1 Migration Roadmap

| Step | Scope | Status |
| :--- | :--- | :--- |
| 1 | Foundation, `.collab/config.json` contract, `core/config-loader.mjs`, examples, leak guard, tests, CI | Complete |
| 2 | Decouple core Git handshake engine (`core/handshake.sh`) and `core/verify-local-ci.sh` onto `core/config-loader.mjs` | Complete |
| 3 | Parameterize Node companion scripts (priority, dashboard, routing, carryover, decision lookup, skill sync) | Planned |
| 4 | Publish English core and optional factory skills | Planned |
| 5 | Add vendoring CLI (`init`, `sync`, `doctor`) and host repo templates | Planned |
| 6 | Migrate isolated mock-repo integration test suite | Planned |
| 7 | Expand quickstart guide, architecture docs, `CONTRIBUTING.md`, `SECURITY.md` | Planned |
| 8 | Final audit and `v0.1.0` tag | Planned |

## License

[MIT](LICENSE)
