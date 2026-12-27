# Contributing to `ai-workflow`

Thank you for contributing! `ai-workflow` is designed to stay small, auditable, and dependency-free.

## Prerequisites

- Node.js `>= 20.0.0` (tested on Node 22)
- Git with SHA-1 and SHA-256 object-format support (Git 2.29+)
- POSIX `sh`

## Ground Rules

1. **Zero external runtime dependencies**: Use only Node.js built-ins and standard POSIX shell tools. Do not add runtime packages to `package.json`.
2. **100% English repository content**: All code, comments, tests, templates, skills, and documentation must be written in English.
3. **Zero symlinks**: Never commit symlinks inside the repository; generated skill mirrors and vendored files must always be ordinary files.
4. **Clean hygiene & leak checks**: `npm run leak-check` blocks symlinks, secret markers, non-English CJK characters, and private-project terms. Keep examples and fixtures strictly generic.
5. **Dual SHA-1 & SHA-256 compatibility**: Any regex matching Git commit hashes or claim tokens must accept both 64-hex (SHA-256) and 40-hex (SHA-1) OIDs (`(?:[0-9a-f]{64}|[0-9a-f]{40})`). Always put `{64}` before `{40}`.
6. **Fail closed**: Reject invalid JSON, unknown schema fields, unsafe relative paths, symlink traversal, and missing trusted refs rather than falling back silently.

## Local Verification

Before opening a pull request, run the full verification suite:

```sh
npm run verify
```

This runs:
- `npm run syntax-check` — POSIX `sh -n` and `node --check` across scripts, CLI, and core modules
- `npm run leak-check` — repository hygiene, symlink, secret, CJK, and leak guard
- `npm run validate-examples` — schema and protected-floor checks on every example config
- `npm test` — parallel `node --test` suites (unit, policy, CLI, handshake, and governance integration tests)

## Pull Request Workflow

1. Branch from `main` (never push directly to `main`).
2. Keep PRs narrowly scoped with tests covering failure/boundary cases, not just the happy path.
3. Ensure `npm run verify` exits `0` locally and GitHub Actions CI passes.
4. Do not skip, delete, or weaken existing tests to make CI green.
