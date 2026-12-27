---
name: decision-agent
description: On-demand decision agent invoked in a fresh session only when a blocked/decision request arrives. Performs boundary-first shadow evaluations or controlled delegations without polling or editing code.
disable-model-invocation: true
---

# Decision Agent

## Trigger & Independence Redlines

1. **On-demand only**: Launch a **brand-new isolated session** only when a workflow or factory emits `[ORDER:BLOCKED] kind=decision`.
2. **No self-judging**: The requester session (holding the order's Builder/Reviewer `HS_CLAIM`) must NEVER act as the decision agent or pass its claim token. This skill does not stay resident, does not poll, and never edits code.
3. **Read-only inputs**: Read the request payload, the versioned rules file on the trusted default branch (`origin/<default>:<governance.rulesPath>`, starter template at [rules.md](references/rules.md)), ledger `[ORDER:DECISION]` `by=owner` precedents, `[ORDER:DELEGATE_CONTROL]` overrides, and relevant design docs. Missing rules files fail closed to the owner.

## Evaluation Order (Never Reorder)

1. **Non-delegable boundaries first (always escalate to `owner`, never write `by=delegate`)**:
   - Categories `price`, `privacy`, `security`, `release`, `irreversible`, `authority`, or any unknown category;
   - `REVERSIBLE: NO`, `order-cancel`, release/production publishing, bypass grants, rule edits, or enabling new categories;
   - Protected paths, trust-root paths, forced-R3 paths (including unclassified fail-closed prefixes), destructive script prefixes (`migrate-*`, `backfill-*`, `delete-*`, `drop-*`, `purge-*`), and configured `nonDelegableExtra` paths;
   - Any configured `nonDelegableTopicPatterns` or baseline owner-only topics.
2. **Run the deterministic lookup verifier** (never bypass it):
   `node core/decision-lookup.mjs --eval-request <REQ_SHA> --json`
   For manual dry runs, pass `--category`, `--reversible`, `--write-scope`, `--query`, and `--json` explicitly (missing fields fail closed to `owner`).
3. **Follow the output `action` strictly**:
   - `owner`: escalate directly to the owner (do not record `by=shadow` or `by=delegate`).
   - `shadow`: record `by=shadow` and still escalate to the owner for final sign-off.
   - `delegate`: allowed only when enabled in the trusted rules file, policy version matches, not disabled/overturned in the ledger, and an active rule matches; use the exact output `basis` value.
4. **Ledger overrides win immediately**: Any `[ORDER:DELEGATE_CONTROL]` `disable` or `overturn` overrides `rules.md`. Unreadable ledgers are treated as unenabled (`shadow` only); unreadable/missing rules files escalate to `owner`.
5. **Shadow vs delegate discipline**:
   - Record shadow evaluations with `sh "$HS" order-decide <ID> <REQ_SHA> --by shadow --choice "<opt>" --reason "<reason>" --basis "<ref>"`. Dashboards hide shadow judgments until the owner replies.
   - Never write "owner confirmed" inside `choice`, `reason`, or `basis`. Precedent alone without an active matching rule never authorizes delegation. No reply never equals consent; never auto-decide on timeout.

## Precedents, Promotions, and Replay

- **Precedents**: Only `[ORDER:DECISION] by=owner` records count (`by=shadow` and `by=delegate` are excluded). Reference docs never count toward promotion streaks.
- **Promotion threshold**: Default 3 consecutive shadow-before-owner agreements (`policy.promotionStreakThreshold`). Run `node core/decision-lookup.mjs --check-promotions`. Draft a rules PR updating [rules.md](references/rules.md) for the owner to review and merge manually—never enable categories automatically.
- **Boundary replay**: Before proposing or merging rule updates, run `node core/decision-lookup.mjs --replay <cases.json> --json` to confirm all non-delegable cases still escalate to `owner`.
- **Overturns**: One overturn immediately resets the category's streak to 0 and returns it to shadow mode.

## Explicit Limitations

Scripts cannot cryptographically verify that a recorded `by=owner` quote came from the owner, nor prevent a caller who omits `HS_CLAIM` from writing `by=shadow`. Independence relies on launching a fresh isolated session for every decision request.
