# GEMINI.md

Follow [`AGENTS.md`](./AGENTS.md) as the authoritative collaboration contract for this repository.

- Export your client identity before invoking the handshake script:
  ```sh
  export HS_AGENT=antigravity
  HS=.agents/skills/git-handshake/scripts/handshake.sh
  ```
- Skill instructions are mirrored as ordinary files under `.agents/skills/`. Read `.agents/skills/delivery-flow/SKILL.md` and `.agents/skills/work-orders/SKILL.md` before starting delivery tasks.
- Always preview with `order-peek` before claiming with `order-next`.
- Never edit `.agents/skills/` or `.claude/skills/` directly; edit the canonical source under `ops/agent-skills/` and re-run `node scripts/collab/sync-agent-skills.mjs`.
