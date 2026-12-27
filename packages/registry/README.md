# `@ai-workflow/registry` (`packages/registry`)

Module manifest validator, pinned distribution inventory inspector, compatibility checker, and deterministic trusted file resolver for `ai-workflow`.

- **Dependencies**: `packages/contracts` only (zero external runtime deps; zero imports from `core/`, `bin/`, or `scripts/`).
- **Authority**: Strictly read-only. Never writes files, never performs network requests, never runs subprocesses, and never dynamically imports or executes module files. Incompatible combinations fail closed before any execution.
- **Public entrypoint**: `packages/registry/index.mjs`.
- **Distribution inventory**: `packages/registry/manifest.json` (pinned SHA-256 inventory of shipped `contracts` and `registry` modules).
- **Supported layouts (auto-detect precedence)**:
  - `vendored`: `.collab/modules.manifest.json` (deterministic `vendoredPath` resolution)
  - `legacy-v0.1`: read-only compatibility view for existing `.collab/ai-workflow.lock.json` (`schemaVersion: 1`) host installs
  - `local`: `packages/registry/manifest.json` (direct repository path resolution)
- **Standalone test**: `node --test tests/module-registry.test.mjs`.

See [docs/architecture/module-versions.md](../../docs/architecture/module-versions.md) for schema details, compatibility rules, one-module patch workflow, and rollback to a known-good version set.
