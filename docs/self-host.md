# Self-Hosting `ai-workflow` Under a Pinned Trusted Runtime

`ai-workflow` develops itself using a **pinned trusted runtime profile** rather than vendoring a recursive copy of itself into its own tree.

## Core Principles

1. **No self-vendoring**: Do not run `ai-workflow init` or `ai-workflow sync` targeting the `ai-workflow` repository itself. Both commands fail closed when they detect an `ai-workflow` source checkout.
2. **Separate trusted runtime pin**: The launcher and governance helpers (`core/handshake.sh`, `core/config-loader.mjs`, `core/verify-local-ci.sh`, and companion `.mjs` modules) are extracted strictly from an **owner-approved full commit OID** (`--pin <64-hex|40-hex>`, or `$SELF_HOST_PIN`) into a temporary `0700` directory deleted on exit. Mutable branch names, tags, and `HEAD` are rejected.
3. **Host policy strictly from trusted base**: `workflow.config.json` is loaded from `--base` (default `origin/main`) using the pinned `core/config-loader.mjs`. Candidate-branch edits to `workflow.config.json`, `scripts/self-host.mjs`, `core/handshake.sh`, or `core/verify-local-ci.sh` never select or alter the running gate.
4. **Local gate**: `ci.localGateCommand` is set to `npm run verify`.
5. **Protected paths**: `workflow.config.json` protects and forces `R3` on runtime, policy, schema, CI, skills, templates, and release-governance paths (`workflow.config.json`, `package.json`, `config/**`, `bin/**`, `core/**`, `scripts/**`, `.github/**`, `skills/**`, `templates/**`, `LICENSE`, `SECURITY.md`, `CONTRIBUTING.md`).
6. **Zero automatic pin promotion**: Pin upgrades never happen automatically; the owner explicitly selects and records each new approved full commit SHA after independent review and green CI.

## Trusted Invocation From Two Clean Clones

Clone the repository separately for Builder and Reviewer (and keep a clean runtime reference or bare remote so `--pin` resolves without modifying the working tree).

Set the owner-approved runtime commit OID once per session (example placeholder — replace with the owner-approved full SHA-256 or SHA-1 commit OID):

```sh
export SELF_HOST_PIN=<owner-approved-full-commit-sha>
```

1. **Verify the pin, host policy, and clean self-host layout (read-only)**:
   ```sh
   node scripts/self-host.mjs verify-pin --pin "$SELF_HOST_PIN" --base origin/main
   ```

2. **Invoke handshake commands under the pinned runtime and trusted base policy**:
   ```sh
   # Builder clone
   export HS_AGENT=antigravity
   export HS_ROLE=builder
   node scripts/self-host.mjs run --pin "$SELF_HOST_PIN" --base origin/main -- order-list
   node scripts/self-host.mjs run --pin "$SELF_HOST_PIN" --base origin/main -- order-peek builder "$HS_AGENT"

   # Reviewer clone (independent checkout)
   export HS_AGENT=claude
   export HS_ROLE=reviewer
   node scripts/self-host.mjs run --pin "$SELF_HOST_PIN" --base origin/main -- order-peek reviewer "$HS_AGENT"
   ```

3. **Run the credential-isolated local verification gate against a candidate ref**:
   ```sh
   node scripts/self-host.mjs gate \
     --pin "$SELF_HOST_PIN" \
     --base origin/main \
     --candidate origin/feat/plan-5-self-host
   ```
   When `--candidate` is supplied, `gate` creates a disposable clone, checks out the trusted base commit, trial-merges the candidate commit, executes the trusted `ci.localGateCommand` (`npm run verify`), and removes the disposable directory on exit.

If you are reviewing a candidate branch whose own `scripts/self-host.mjs` has been modified, run the launcher extracted from the trusted runtime commit rather than the candidate checkout's copy:

```sh
git show "$SELF_HOST_PIN:scripts/self-host.mjs" > /tmp/trusted-self-host.mjs
node /tmp/trusted-self-host.mjs gate --cwd "$PWD" --pin "$SELF_HOST_PIN" --base origin/main --candidate HEAD
rm -f /tmp/trusted-self-host.mjs
```

## Credential Isolation & Trust Boundary

When executing the local gate (`npm run verify`), `scripts/self-host.mjs` distinguishes **testing candidate code** from **trusting its verdict**:

- Candidate tests execute with an isolated environment built from a minimal allowlist (`PATH`, `LANG`, `LC_ALL`, `LC_CTYPE`, `TERM`, `SHELL`, `USER`, `LOGNAME`, `TZ`), a fresh empty `HOME`, a fresh `TMPDIR`, `GIT_CONFIG_NOSYSTEM=1`, and `GIT_TERMINAL_PROMPT=0`.
- Repository write credentials and governance tokens are stripped (`GITHUB_TOKEN`, `GH_TOKEN`, `SSH_AUTH_SOCK`, `GIT_ASKPASS`, `SSH_ASKPASS`, `NPM_TOKEN`, `NODE_AUTH_TOKEN`, `GIT_CONFIG_*`, `NPM_CONFIG_*`, `GH_*`, `GITHUB_*`, `HS_*`, `NODE_OPTIONS`, `NODE_PATH`, and any variable matching secret/token/password/key/credential patterns).
- Because candidate `package.json` scripts and test files are executed to test candidate code, changes to `package.json`, `scripts/**`, `core/**`, `bin/**`, `config/**`, `.github/**`, and `workflow.config.json` are always protected (`forcedR3`) and must be audited as diffs by an independent reviewer before merge. A candidate script's exit status alone never authorizes a merge or promotes the trusted pin.

## Updating the Trusted Pin

1. Wait for independent `[REVIEW:PASS]`, green CI, and owner merge approval for the candidate PR.
2. Owner confirms the target full commit SHA on `main` (never a branch name or mutable tag).
3. Verify the new pin read-only:
   ```sh
   node scripts/self-host.mjs verify-pin --pin <new-approved-full-sha> --base origin/main
   ```
4. Update `SELF_HOST_PIN` in operator/client sessions (and document the approved pin in the release or milestone record). Never automate pin advancement from `HEAD`.

## Rolling Back to a Prior Trusted Pin

1. Set `SELF_HOST_PIN` back to the previous owner-approved full commit SHA.
2. Verify read-only:
   ```sh
   node scripts/self-host.mjs verify-pin --pin <prior-approved-full-sha> --base origin/main
   ```
3. Continue running `run` and `gate` with the prior pin. Revert any problematic PR through normal review on `main` without rewriting ledger history (`work-orders` / `plan-ids`).
