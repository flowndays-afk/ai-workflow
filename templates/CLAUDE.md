# CLAUDE.md

Follow [`AGENTS.md`](./AGENTS.md) as the authoritative collaboration contract for this repository.

- Export your client identity before invoking the handshake script:
  ```sh
  export HS_AGENT=claude
  HS=.claude/skills/git-handshake/scripts/handshake.sh
  ```
- Skill instructions are mirrored as ordinary files under `.claude/skills/`. Read `.claude/skills/delivery-flow/SKILL.md` and `.claude/skills/work-orders/SKILL.md` before starting delivery tasks.
- Always preview with `order-peek` before claiming with `order-next`.
- Never edit `.claude/skills/` or `.agents/skills/` directly; edit the canonical source under `ops/agent-skills/` and re-run `node scripts/collab/sync-agent-skills.mjs`.
