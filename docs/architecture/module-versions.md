# Module Manifests, Compatibility & Rollback (`v0.2.0` Plan)

This document defines the `ai-workflow.module-manifest` v1 format, pinned distribution inventory, deterministic layout resolution, legacy `v0.1` host compatibility, one-module patch discipline, and rollback procedure for Order #8 (`packages/registry`).

## Manifest Schema (`ai-workflow.module-manifest` v1)

The repository's pinned distribution inventory lives at [`packages/registry/manifest.json`](../../packages/registry/manifest.json). Vendored host distributions use `.collab/modules.manifest.json`.

Required top-level fields (unknown fields fail closed with `UNKNOWN_FIELD`):

| Field | Type / Rule |
|---|---|
| `schema` | Literal `"ai-workflow.module-manifest"` |
| `version` | Strict semver `X.Y.Z` with supported major `1` (`1.x.y`) |
| `distribution` | Lowercase identifier matching `/^[a-z0-9][a-z0-9._-]{0,63}$/` |
| `distributionVersion` | Strict semver `X.Y.Z` matching the shipped package version |
| `contractVersion` | Strict semver `X.Y.Z` with supported contract major (`1.x.y` from `packages/contracts`) |
| `sourceCommit` | `null`, lowercase 64-hex (SHA-256), or lowercase 40-hex (SHA-1) Git OID |
| `pin` | `null` or non-empty ref without leading `-`, whitespace, or NUL bytes |
| `modules` | Non-empty array of unique module definitions |

Each module entry declares:

- `name`: Unique lowercase kebab-case identifier (`/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/`)
- `version`: Strict semver `X.Y.Z`
- `contractVersion`: Strict semver `X.Y.Z` matching both the supported contract major and the manifest `contractVersion` major
- `description`: Non-empty single-line description
- `entrypoint`: Normalized safe relative path for the `local` layout (must be listed in `files`)
- `vendoredEntrypoint` (optional): Normalized safe relative path for the `vendored` layout (must match the entrypoint file's `vendoredPath`, or defaults to it)
- `dependencies`: Array of `{ name, contractMajor, minVersion }` objects (unique per module)
- `files`: Non-empty array of `{ path, vendoredPath?, sha256, executable? }` objects (`sha256` is lowercase 64-hex; `executable` defaults to `false`)

`packages/registry/manifest.json` intentionally omits itself from `files` to avoid circular self-hashing.

## Deterministic Layout Resolution & Root Containment

`listModules()` selects the layout deterministically in this order (unless `--layout` or `--manifest` is explicitly passed):

1. **`vendored`**: `.collab/modules.manifest.json` — resolves each file strictly via `vendoredPath` (falling back to `path` if `vendoredPath` is omitted in the manifest).
2. **`legacy-v0.1`**: `.collab/ai-workflow.lock.json` (`schemaVersion: 1`) — read-only compatibility view for existing `v0.1` host installs that do not yet carry a `v0.2` module manifest. Probed before `local` so a host repository's own `packages/` directory (or symlinks under `packages/`) never breaks `doctor` on a `v0.1` install; an `ai-workflow` source checkout has no `.collab/ai-workflow.lock.json` because self-vendoring is refused.
3. **`local`**: `packages/registry/manifest.json` — resolves each file strictly via `path` (also selectable explicitly with `--layout local`).
4. **`none`**: Neither a module manifest nor a `v0.1` lockfile is present (`doctor` reports `WARN`).

### Fail-Closed Security Invariants

- **No fallthrough on poisoned paths**: If a higher-precedence manifest path (or any parent directory) exists as a symlink, directory, or unreadable entry, auto-detection fails closed immediately rather than falling through to a lower-precedence layout.
- **No root escape**: All relative paths must be normalized POSIX paths (no `..`, leading `/`, drive letters, backslashes, NUL bytes, `./`, trailing `/`, or `//`). Before reading any file, `packages/registry` rejects symlink ancestors via `lstat`, verifies `realpath` remains strictly inside the selected root directory, checks regular-file type, enforces exact `executable` bit parity, and verifies the SHA-256 digest.
- **No duplicate or colliding ownership**: Duplicate module names, duplicate local or vendored file paths within or across modules, and file-vs-directory prefix collisions (including non-adjacent paths with intervening `-` or `.`) are rejected.
- **Compatibility before resolution/execution**: `resolveTrustedModuleFile()` validates the entire manifest, dependency graph, cycle check, and contract majors before returning any file path.
- **Strictly read-only**: `packages/registry` imports only `node:crypto`, `node:fs`, `node:path`, and `packages/contracts/index.mjs`. It performs zero writes, zero network calls, zero subprocesses, and zero dynamic `import()` or plugin execution.

## Failure Codes

| Code | Meaning |
|---|---|
| `UNKNOWN_MAJOR_VERSION` | Manifest `version`, `contractVersion`, module `contractVersion`, or legacy lockfile `schemaVersion` major is unsupported |
| `INCOMPATIBLE_CONTRACT` | Module contract major differs from manifest/dependency requirement, peer version is below `minVersion`, or peer major changed |
| `MISSING_DEPENDENCY` | Module depends on a module absent from the inventory |
| `DEPENDENCY_CYCLE` | Directed cycle in the module dependency graph (reported with deterministic cycle path, e.g. `a -> b -> a`) |
| `DUPLICATE_MODULE` | Duplicate module name or duplicate dependency name |
| `DUPLICATE_FILE` | Duplicate file path or file-vs-directory prefix collision in `local` or `vendored` layout |
| `MISSING_FILE` | Declared file, entrypoint, or requested root/module path is absent |
| `HASH_MISMATCH` | File SHA-256 does not match the pinned manifest digest (or content/metadata changed without a version bump in `compareModuleInventories`) |
| `MODE_MISMATCH` | File execute permission bits do not match the manifest `executable` flag (missing `+x` when `true`, or unexpected `+x` when `false`) |
| `PATH_TRAVERSAL` | Non-normalized/unsafe relative path or resolved `realpath` escaping the selected root |
| `SYMLINK_FORBIDDEN` | Target file or ancestor directory is a symlink |
| `NOT_REGULAR_FILE` | Target path is not a regular file (or parent is not a directory) |
| `UNKNOWN_FIELD` | Unexpected field in manifest, module, dependency, file, or legacy lockfile object |
| `INVALID_OID` | `sourceCommit` is neither `null` nor a lowercase 64-hex (SHA-256) / 40-hex (SHA-1) OID |
| `INVALID_FORMAT` / `INVALID_TYPE` / `MISSING_FIELD` | Malformed schema, semver, name, hash, pin, or required field |
| `INVALID_MANIFEST_JSON` / `LEGACY_LOCKFILE_INVALID` | Unparseable JSON or invalid legacy `v0.1` lockfile structure |
| `UNKNOWN_LAYOUT` / `UNKNOWN_MODULE` | Requested layout or module name is invalid or absent |

## Read-Only CLI Commands

```sh
# Inspect the current repository or a target host directory (read-only)
node bin/cli.mjs modules list --cwd <repo-root>
node bin/cli.mjs modules list --cwd <repo-root> --layout local --json
node bin/cli.mjs modules list --cwd <repo-root> --layout vendored --manifest .collab/modules.manifest.json --json

# Health check (includes read-only modules.compat check)
node bin/cli.mjs doctor --cwd <repo-root>
```

`--cwd` must point to the repository root; running `modules list` from a subdirectory without `--cwd <repo-root>` prints `MODULES_NONE` because manifest/lockfile paths are probed relative to the selected root.

Subcommands other than `list` (for example, `upgrade`, `install`, `publish`, or `exec`) fail closed. There is no remote plugin execution, publishing, or automatic upgrade.

### Legacy `v0.1` Host Compatibility

Existing `v0.1` host installs created by `ai-workflow init` have `.collab/ai-workflow.lock.json` (`schemaVersion: 1`) and no module manifest. Both `ai-workflow modules list` and `ai-workflow doctor` treat them as readable, read-only `legacy-v0.1` installs as long as the lockfile schema, paths, OIDs (40-hex SHA-1 or 64-hex SHA-256), and SHA-256 entries are valid and free of symlinks. Any non-empty `packageVersion` (matching the `v0.1` lockfile validator, including pre-release tags such as `0.1.1-rc.1`) is accepted.

## Compatible One-Module Patch Workflow

Because dependency constraints are expressed as `{ name, contractMajor, minVersion }` within the same module major:

1. Patch a single module (for example, `contracts` `1.0.0` -> `1.0.1`, or `registry` `1.0.0` -> `1.0.1`).
2. Update only that module's `version` and changed file `sha256` entries in `manifest.json`.
3. Leave unchanged peer modules completely untouched (same `version`, `contractVersion`, `description`, `dependencies`, and file digests).
4. Verify with `compareModuleInventories(baseline, candidate)`:
   - Unchanged peers appear in `unchanged` with byte-for-byte identical metadata and hashes.
   - The patched module appears in `patched`.
   - `majorChanged`, `downgraded`, `removed`, and `problems` are all empty.
5. Re-run `node --test tests/module-registry.test.mjs` and `npm run verify`.

A breaking major change (for example, `contracts` `1.0.0` -> `2.0.0` or `contractVersion: "2.0.0"`) fails closed with `UNKNOWN_MAJOR_VERSION` or `INCOMPATIBLE_CONTRACT` and requires an explicit coordinated migration order.

## Rollback to a Known-Good Version Set

All rollback operations stay under human approval and preserve Git ledger history (`work-orders`, `plan-ids`):

1. **Before merge**: Close the candidate PR without merging and keep the existing approved `SELF_HOST_PIN`.
2. **After merge (repository rollback)**: Revert the offending PR on `main` through an independent review PR (in reverse dependency order if multiple module PRs landed). Do not rewrite or force-push `main`, `work-orders`, or `plan-ids`.
3. **Runtime pin**: Retain the last owner-approved `SELF_HOST_PIN` (`2ed7e69b604e7064a577e7868e5f28599951b7664552be298ea5973160a7c6ef` or newer) while investigating or reverting.
4. **Vendored host rollback**: Re-run `ai-workflow sync --pin <last-known-good-commit>` against the previous approved `ai-workflow` commit (restoring the matching `.collab/ai-workflow.lock.json` and vendored files). Note that `sync --pin` does **not** touch `.collab/modules.manifest.json`; if the host has one, restore the known-good `.collab/modules.manifest.json` or remove it explicitly before confirming `ai-workflow doctor` and `ai-workflow modules list` both pass with zero failures.
5. **Known-good set verification**: Confirm every module hash matches the known-good `manifest.json` before re-enabling workflow operations.

## Known Limitations

- `packages/registry` verifies inventory consistency and file digests against the selected root; it does not yet wire runtime `SELF_HOST_PIN` extraction or signed provenance checks (handled by `scripts/self-host.mjs` and `core/handshake.sh`).
- Legacy `v0.1` `modules list` inspects lockfile schema and path safety read-only; full per-file content/mode verification for `v0.1` lockfiles remains owned by `doctor`'s `lockfile.integrity` check and `ai-workflow sync --check`.
- `packages/registry` intentionally consumes only `CONTRACT_MAJOR_VERSION`, `assertSupportedMajor`, `isCommitOid`, and `parseSemver` from `packages/contracts` (remaining contract domains are exercised by `packages/verification`, `packages/handshake`, and `packages/orders`).
- `ai-workflow init` and `ai-workflow sync` do not yet automatically write `.collab/modules.manifest.json` for `v0.1` host installs; existing `v0.1` installs remain on `legacy-v0.1` compatibility mode until selective module upgrade tooling lands in a later release.

## Verification

```sh
# Focused module registry and CLI tests
node --test tests/module-registry.test.mjs tests/cli.test.mjs

# Full repository verification gate
npm run verify
```
