# Execution Modes by Platform

Pick the first mode supported by your active session tools. Do not infer capabilities from model names; state the selected mode when starting.

| Mode | Required capabilities | Behavior |
|---|---|---|
| Full | Create/resume isolated sessions and wake via background command or schedule | Run the full `review-factory` loop |
| Subagent | Spawn isolated context subagents | One subagent per order in its own clone/worktree; pass prior verdict SHA on re-review if sessions cannot resume |
| Manual relay | Neither | Run one scan and output filled `child.md` templates for the user to paste into fresh sessions |

Choose wait strategy in order:

1. **Background listener**: run `watch.sh` when background processes wake the session on completion.
2. **Scheduled check**: poll once every 5 minutes using platform scheduling.
3. **Single scan**: execute one scan per user prompt without foreground sleep loops.

Map `BASIC` / `STANDARD` / `ADVANCED` tiers to locally available models. If model switching is unavailable, report the actual tier or `unknown`.
