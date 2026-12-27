# AGENTS.md — AI Agent Collaboration Rules

This repository uses the Git-native cross-model collaboration workflow powered by `ai-workflow`. Project-specific policy lives in `.collab/config.json` (or `workflow.config.json`). Never keep both config files unless explicitly passing `--config`.

## Entry Points

1. **Delivery stage index**: Read `.agents/skills/delivery-flow/SKILL.md` first (Claude clients use the `.claude/skills/` mirror).
2. **Work orders**: Read `.agents/skills/work-orders/SKILL.md` before creating, previewing, claiming, implementing, reviewing, or merging work orders.
3. **Git handshake protocol**: Read `.agents/skills/git-handshake/SKILL.md` and run commands through:
   ```sh
   HS=.agents/skills/git-handshake/scripts/handshake.sh
   export HS_AGENT=<claude|codex|antigravity>
   ```
4. **Always preview before claiming**: Run `sh "$HS" order-peek "$ROLE" "$HS_AGENT"` before `sh "$HS" order-next "$ROLE" "$HS_AGENT"`. Stop immediately when `QUEUE_EMPTY` is returned.

## Core Invariants

- **Work orders live on the ledger branch** (`branches.orders`, default `work-orders`), never on the default branch. Never edit, merge, or force-push the ledger or `plan-ids` branches manually.
- **Trusted base extraction**: Review rules, policy checks, and local merge gates run from the trusted default branch ref (`origin/<default>`), never from candidate branch working trees.
- **Protected & forced-R3 paths**: Governance files (`AGENTS.md`, `CLAUDE.md`, `GEMINI.md`, `.agents/**`, `.claude/**`, `.collab/**`, `workflow.config.json`, `.github/**`, `ops/agent-skills/**`, `scripts/verify-local-ci.sh`, `scripts/collab/**`) and secret patterns are always protected. Changes touching protected, trust-root, or forced-R3 paths require `R3` / `CRITICAL` review with `ADVANCED` tiers on both sides.
- **No repository symlinks or submodules for workflow files**: Vendored skills and scripts must remain ordinary files so trusted `git show` extraction always works.
- **Branch & release isolation**: Never push directly to the default branch or release/production branch. Ordinary work orders must carry `DEPLOY: NO`. Agents never merge into a release branch or deploy directly.
- **Zero unverified merges**: Every merge requires independent Reviewer `[REVIEW:PASS]` plus green CI (local trusted trial-merge gate by default, or GitHub Actions CI when configured).
- **Secrets**: Never read, print, log, or commit secrets, tokens, or private keys.

## Local Verification & Health Check

- Validate configuration:
  ```sh
  node scripts/collab/config-loader.mjs validate --require-exists
  ```
- Verify vendored skill mirrors (ordinary files, no drift):
  ```sh
  node scripts/collab/sync-agent-skills.mjs --check
  ```
- Never skip, delete, or weaken existing tests to make CI green.
