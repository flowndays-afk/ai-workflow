# Self-Hosting `ai-workflow` Under a Pinned Trusted Runtime

`ai-workflow` develops itself using a **pinned trusted runtime profile** rather than vendoring a recursive copy of itself into its own tree.

> The first usable self-host pin is the **merge commit of Order 5 or later** (earlier commits do not contain `scripts/self-host.mjs` and are rejected fail-closed).

## Core Principles

1. **No self-vendoring**: Do not run `ai-workflow init` or `ai-workflow sync` targeting the `ai-workflow` repository itself (or any subdirectory inside it). Both commands fail closed when they detect an `ai-workflow` source checkout.
2. **Always pin the launcher and runtime helpers**: Every `verify-pin`, `run`, and `gate` invocation extracts `scripts/self-host.mjs` and governance helpers (`core/handshake.sh`, `core/config-loader.mjs`, `core/verify-local-ci.sh`, and companion `.mjs` modules) strictly from an **owner-approved full commit OID** (`--pin <64-hex|40-hex>`, or `$SELF_HOST_PIN`) into a private `0700` temporary directory deleted on exit. Mutable branch names, tags, and `HEAD` are rejected.
3. **Host policy strictly from trusted base**: `workflow.config.json` is loaded from `--base` (default `origin/main`, resolved preferring `refs/remotes/origin/main` so local tags cannot shadow it) using the pinned `core/config-loader.mjs`. Candidate-branch edits to `workflow.config.json`, `scripts/self-host.mjs`, `core/handshake.sh`, or `core/verify-local-ci.sh` never select or alter the running gate.
4. **Local gate**: `ci.localGateCommand` is set to `env -u HS_CONFIG_LOADER -u HS_CONFIG_REF npm run verify` so nested fixture repositories run cleanly under `handshake.sh verify-local-merge`.
5. **Protected paths**: `workflow.config.json` protects and forces `R3` on runtime, policy, schema, modular packages, CI, skills, templates, and release-governance paths (`workflow.config.json`, `package.json`, `config/**`, `bin/**`, `core/**`, `packages/**`, `scripts/**`, `.github/**`, `skills/**`, `templates/**`, `LICENSE`, `SECURITY.md`, `CONTRIBUTING.md`).
6. **Zero automatic pin promotion**: Pin upgrades never happen automatically; the owner explicitly selects and records each new approved full commit SHA after independent review and green CI.

## Trusted Invocation From Two Clean Clones

Clone the repository separately for Builder and Reviewer. Always extract the launcher from `$SELF_HOST_PIN` into a private temp directory and stop immediately if `git show` fails (never run `scripts/self-host.mjs` from a candidate checkout):

```sh
set -eu
export SELF_HOST_PIN=<owner-approved-full-commit-sha>
SH_TMP=$(mktemp -d)
trap 'rm -rf "$SH_TMP"' EXIT
git show "$SELF_HOST_PIN:scripts/self-host.mjs" > "$SH_TMP/self-host.mjs"
test -s "$SH_TMP/self-host.mjs"
```

1. **Verify the pin, host policy, and clean self-host layout (read-only)**:
   ```sh
   node "$SH_TMP/self-host.mjs" verify-pin --cwd "$PWD" --pin "$SELF_HOST_PIN" --base origin/main
   ```

2. **Invoke handshake commands under the pinned runtime and trusted base policy**:
   ```sh
   # Builder clone
   export HS_AGENT=antigravity
   export HS_ROLE=builder
   node "$SH_TMP/self-host.mjs" run --cwd "$PWD" --pin "$SELF_HOST_PIN" --base origin/main -- order-list
   node "$SH_TMP/self-host.mjs" run --cwd "$PWD" --pin "$SELF_HOST_PIN" --base origin/main -- order-peek builder "$HS_AGENT"

   # Reviewer clone (independent checkout)
   export HS_AGENT=claude
   export HS_ROLE=reviewer
   node "$SH_TMP/self-host.mjs" run --cwd "$PWD" --pin "$SELF_HOST_PIN" --base origin/main -- order-peek reviewer "$HS_AGENT"
   ```

3. **Run the credential-isolated local verification gate against a candidate ref**:
   ```sh
   node "$SH_TMP/self-host.mjs" gate \
     --cwd "$PWD" \
     --pin "$SELF_HOST_PIN" \
     --base origin/main \
     --candidate origin/feat/plan-5-self-host
   ```
   `gate` **always** runs inside a disposable `--no-hardlinks` clone with `origin` and `.git/logs` removed (trial-merging `--candidate` onto `--base`, or detaching at `HEAD` when `--candidate` is omitted), executes the trusted `ci.localGateCommand`, prints `verdict=tests-only`, and deletes the disposable directory on exit.

## Credential Isolation & Trust Boundary

When executing the local gate, `scripts/self-host.mjs` distinguishes **testing candidate code** from **trusting its verdict**:

- Candidate tests run inside a disposable clone with `origin` and `.git/logs` removed so candidate code has no configured remote or clone reflog pointing to the caller repository.
- The process environment uses a minimal allowlist (`PATH`, `LANG`, `LC_ALL`, `LC_CTYPE`, `TERM`, `SHELL`, `USER`, `LOGNAME`, `TZ`), a fresh empty `HOME`, a fresh `TMPDIR`, `GIT_CONFIG_NOSYSTEM=1`, and `GIT_TERMINAL_PROMPT=0`.
- Write credentials and governance tokens are stripped (`GITHUB_TOKEN`, `GH_TOKEN`, `SSH_AUTH_SOCK`, `GIT_ASKPASS`, `SSH_ASKPASS`, `NPM_TOKEN`, `NODE_AUTH_TOKEN`, `GIT_CONFIG_*`, `NPM_CONFIG_*`, `GH_*`, `GITHUB_*`, `HS_*`, `NODE_OPTIONS`, `NODE_PATH`, and any variable matching secret/token/password/key/credential patterns).
- **Residual same-user risk**: Executing candidate `package.json` scripts and tests is **not** an OS-level sandbox. Code running as the same OS user can still attempt to read or write absolute paths (including locating the caller repository through other means), the account's real home from `/etc/passwd`, SSH keys, or ancestor process environments. For untrusted candidates, run `gate` under a dedicated credential-free user account or isolated container.
- Because candidate `package.json` scripts and test files are executed to test candidate code, changes to `package.json`, `packages/**`, `scripts/**`, `core/**`, `bin/**`, `config/**`, `.github/**`, and `workflow.config.json` are always protected (`forcedR3`) and must be audited as diffs by an independent reviewer before merge. A candidate script's exit status alone (`verdict=tests-only`) never authorizes a merge or promotes the trusted pin.

## Updating the Trusted Pin

1. Wait for independent `[REVIEW:PASS]`, green CI, and owner merge approval for the candidate PR.
2. Owner confirms the target full commit SHA on `main` (never a branch name or mutable tag).
3. Extract and verify the new pin read-only:
   ```sh
   set -eu
   NEW_PIN=<new-approved-full-sha>
   SH_TMP=$(mktemp -d)
   trap 'rm -rf "$SH_TMP"' EXIT
   git show "$NEW_PIN:scripts/self-host.mjs" > "$SH_TMP/self-host.mjs"
   test -s "$SH_TMP/self-host.mjs"
   node "$SH_TMP/self-host.mjs" verify-pin --cwd "$PWD" --pin "$NEW_PIN" --base origin/main
   ```
4. Update `SELF_HOST_PIN` in operator/client sessions (never automate pin advancement from `HEAD`).

## Rolling Back to a Prior Trusted Pin

1. Set `SELF_HOST_PIN` back to the previous owner-approved full commit SHA (**Order 5 merge commit or later**).
2. Extract and verify the **prior** launcher from `$SELF_HOST_PIN` (do not run `scripts/self-host.mjs` from the newer `main` checkout):
   ```sh
   set -eu
   export SELF_HOST_PIN=<prior-approved-full-sha>
   SH_TMP=$(mktemp -d)
   trap 'rm -rf "$SH_TMP"' EXIT
   git show "$SELF_HOST_PIN:scripts/self-host.mjs" > "$SH_TMP/self-host.mjs"
   test -s "$SH_TMP/self-host.mjs"
   node "$SH_TMP/self-host.mjs" verify-pin --cwd "$PWD" --pin "$SELF_HOST_PIN" --base origin/main
   ```
3. Continue running `run` and `gate` via `node "$SH_TMP/self-host.mjs"`. Revert any problematic PR through normal review on `main` without rewriting ledger history (`work-orders` / `plan-ids`).

## Acceptance Drill & Release Checklist

The automated two-client recovery drill lives in `tests/self-host-e2e.test.mjs` (backed by `tests/helpers/self-host.mjs`) and exercises the full lifecycle (`claim-id`, `order-post`, `order-take`, `order-start`, `READY:1`, `FIX:1`, `READY:2`, `PASS`, trial verification, manual fixture merge, and `order-reconcile-done`) plus negative checks on both SHA-1 and SHA-256 disposable bare origins. See [docs/self-host-acceptance.md](self-host-acceptance.md) for the Milestone A (`v0.1.1`) drill record and [docs/v0.2.0-acceptance.md](v0.2.0-acceptance.md) for the Milestone B (`v0.2.0`) acceptance record and owner sign-off checklist.
