## Daily Schedule: DAY Live, NIGHT Slow (Config-Driven)

Schedule windows come from repository config (`project.timezone`, `schedule.dayStartHour`, `schedule.dayEndHour`; defaults `UTC`, `09:00`–`01:00` DAY, `01:00`–`09:00` NIGHT). Override manually with `HS_PHASE=DAY|NIGHT`.

- `sh "$HS" schedule` prints `PHASE: DAY|NIGHT` and `NEXT_CHECK`.
- **DAY, Builder**: `LIVE`. Blocking calls (`poll`, `watch`, `order-wait`, `init-reviewer`) check every 8–15s up to `HS_MAX_CALL_SEC` (default 540s) and wake immediately on peer signals.
- **Assigned Reviewer, DAY and NIGHT**: Prefer scheduled self-wakes via `sh "$HS" check reviewer` (single non-blocking scan):
  - `WATCH_EVENT`: handle immediately, then run `check` again.
  - `CHECK_IDLE`: schedule one self-wake at `NEXT_CHECK` (`fix` -> 5 min, `order` -> 60 min; capped at day start during NIGHT).
  - `QUEUE_EMPTY`: stop and schedule nothing.
- **Optional review-factory manager**: Uses `review-factory/scripts/watch.sh` in the background (15s DAY / 60s NIGHT, exits on event, `next_deadline`, or 3 consecutive failures).
- **NIGHT, Builder**: Keep building normally; polling commands slow to 60s intervals and respect peer `NEXT` + `GRACE` before pinging.

### Builder Wake Planning (No Idle Polling)

1. Reviewer signals default to `MODE: AWAY` + `NEXT`.
2. `WAKE_AT = Reviewer NEXT + HS_REVIEW_MIN` (default 5 min), printed by `sh "$HS" wake-at <BRANCH>`.
3. When `poll builder` prints `=== POLL_SLEEP ... ===` and `WAKE_AT`:
   - Prefer claiming another ready order (`order-next builder "$HS_AGENT"`),
   - or schedule one wake at `WAKE_AT`,
   - or run `sh "$HS" sleep-until <WAKE_AT>` (quiet blocking wait respecting `HS_SLEEP_MAX_SEC`).
4. When a fix takes longer than ~10 min, push `[SYNC:HEARTBEAT:BUILDER]` with `--mode AWAY --eta <ISO>` so the Reviewer aligns its next check.

### Rendezvous v2 Protocol

All `push-*` and `talk` commands accept `--mode LIVE|AWAY --eta <ISO> --next <ISO>` and append a `## Rendezvous` block (`MODE`, `ETA`, `NEXT`).

- `GRACE = max(5 minutes, 20% of rendezvous interval)`.
- `sh "$HS" rendezvous <BRANCH>` prints both sides' latest Rendezvous block and `OVERDUE: YES|NO`.
- **Unified takeover deadline (`compute_takeover_deadline`)**: `max(peer ETA/NEXT + 2*GRACE, last relevant signal + DAY 60m / NIGHT 480m)`, excluding auto `PING`. Reaching the deadline emits `PEER_STALLED_STOP` while keeping the order `CLAIMED`.
- **Multi-branch watch**: `sh "$HS" watch <builder|reviewer> [max_seconds]` monitors all branches and the ledger branch in one `ls-remote` per tick.
- **Single-vendor waiting rule**: Fallback order is original reviewer -> another qualified client -> **DAY only** wait 60 accumulated DAY minutes (only for non-protected `R1`/`R2`, or for `R3`/`CRITICAL` **only** when `features.singleVendorR3Preauthorized: true` or explicit `owner-only-client` override is active). Waiting never auto-authorizes un-preauthorized `R3`/`CRITICAL` single-vendor review. Stacked orders waiting on upstream never count as stalled or degrade to self-review.
