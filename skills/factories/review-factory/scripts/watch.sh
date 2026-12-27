#!/bin/sh
# Read-only Review Factory listener. Blocks until an actionable event, deadline, or timeout.
# Usage: HS_AGENT=<allowed-agent> sh watch.sh [--known <ID:ROUND:TIP,...>] [--max <seconds>]
set -u
export LC_ALL=C

KNOWN=""
MAX="${HS_MAX_CALL_SEC:-540}"
while [ "$#" -gt 0 ]; do
  case "$1:$#" in
    --known:1|--max:1) echo "SCAN_ERROR $1 needs a value"; exit 1 ;;
    --known:*) KNOWN="$2" ;;
    --max:*) MAX="$2" ;;
    *) echo "SCAN_ERROR unknown option $1"; exit 1 ;;
  esac
  shift 2
done
case "$MAX" in ''|*[!0-9]*) echo "SCAN_ERROR bad --max"; exit 1 ;; esac
printf '%s' "$KNOWN" | grep -q '[^0-9A-Za-z:,]' && { echo "SCAN_ERROR bad --known"; exit 1; }
[ -n "${HS_AGENT:-}" ] || { echo "SCAN_ERROR HS_AGENT is required"; exit 1; }

extract_first() {
  _ef_ref="$1"
  _ef_dest="$2"
  shift 2
  for _ef_p in "$@"; do
    _ef_ls=$(git ls-tree "$_ef_ref" -- "$_ef_p" 2>/dev/null || true)
    case "$_ef_ls" in
      '100644 blob '*|'100755 blob '*)
        if git show "$_ef_ref:$_ef_p" > "$_ef_dest" 2>/dev/null && [ -s "$_ef_dest" ]; then
          return 0
        fi ;;
    esac
  done
  return 1
}

common=$(git rev-parse --git-common-dir 2>/dev/null) && common=$(cd "$common" && pwd) || { echo "SCAN_ERROR not a repository"; exit 1; }
LOCK="$common/review-factory-$HS_AGENT.lock"
OWNER_LOG="$common/review-factory-$HS_AGENT.owner"
STALLED_LOG="$common/review-factory-$HS_AGENT.stalled"
RECONCILE_LOG="$common/review-factory-$HS_AGENT.reconcile"
SELF_REVIEW_LOG="$common/review-factory-$HS_AGENT.selfreview"

if ! ln -s "$$" "$LOCK" 2>/dev/null; then
  owner=$(readlink "$LOCK" 2>/dev/null || true)
  if [ -n "$owner" ] && kill -0 "$owner" 2>/dev/null; then
    echo "=== WATCH_LOCKED === pid=$owner"
    exit 1
  fi
  if mv "$LOCK" "$LOCK.stale.$$" 2>/dev/null; then
    moved=$(readlink "$LOCK.stale.$$" 2>/dev/null || true)
    rm -f "$LOCK.stale.$$"
    if [ "$moved" != "$owner" ]; then
      ln -s "$moved" "$LOCK" 2>/dev/null
      echo "=== WATCH_LOCKED === pid=$moved"
      exit 1
    fi
  fi
  ln -s "$$" "$LOCK" 2>/dev/null || { echo "=== WATCH_LOCKED ==="; exit 1; }
fi

W=$(mktemp -d) || { rm -f "$LOCK"; echo "SCAN_ERROR tmp"; exit 1; }
NAP=""
cleanup() {
  [ -z "$NAP" ] || kill "$NAP" 2>/dev/null
  rm -rf "$W"
  [ "$(readlink "$LOCK" 2>/dev/null)" = "$$" ] && rm -f "$LOCK"
  return 0
}
trap cleanup EXIT
trap 'exit 143' TERM
trap 'exit 130' INT
trap 'exit 129' HUP

BOOT_BASE="${HS_DEFAULT_BRANCH:-main}"
DEFAULT_BRANCH="$BOOT_BASE"
ALLOWED_RE="claude|codex|antigravity"
if git rev-parse -q --verify "origin/$BOOT_BASE^{tree}" >/dev/null 2>&1; then
  if extract_first "origin/$BOOT_BASE" "$W/config-loader.mjs" \
    core/config-loader.mjs scripts/collab/config-loader.mjs .agents/skills/git-handshake/scripts/config-loader.mjs; then
    _db=$(env -u NODE_OPTIONS -u NODE_PATH node "$W/config-loader.mjs" --git-ref "origin/$BOOT_BASE" get branches.default 2>/dev/null || true)
    [ -n "$_db" ] && DEFAULT_BRANCH="$_db"
    _ar=$(env -u NODE_OPTIONS -u NODE_PATH node "$W/config-loader.mjs" --git-ref "origin/$BOOT_BASE" shell-vars 2>/dev/null | awk -F'\t' '$1=="ALLOWED_AGENTS_RE"{print $2; exit}')
    [ -n "$_ar" ] && ALLOWED_RE="$_ar"
  fi
fi
printf '%s\n' "$HS_AGENT" | grep -Eq "^(${ALLOWED_RE})$" || { echo "SCAN_ERROR HS_AGENT must match configured agents.allowed ($ALLOWED_RE)"; exit 1; }

printf '%s\n' "$KNOWN" | tr ',' '\n' | sed '/^$/d' | sort -u > "$W/known"

scan() {
  git fetch -q origin "+refs/heads/$DEFAULT_BRANCH:refs/remotes/origin/$DEFAULT_BRANCH" 2>/dev/null || { echo "SCAN_ERROR fetch $DEFAULT_BRANCH" > "$W/scan"; return 1; }
  extract_first "origin/$DEFAULT_BRANCH" "$W/scan.sh" \
    .agents/skills/review-factory/scripts/scan.sh \
    skills/factories/review-factory/scripts/scan.sh || { echo "SCAN_ERROR scan script" > "$W/scan"; return 1; }
  sh "$W/scan.sh" > "$W/scan" 2>/dev/null && grep -q '^SCAN_DONE ' "$W/scan"
}

follow_heartbeats() {
  while IFS=: read -r id round tip; do
    new=$(awk -F: -v i="$id" -v r="$round" '$1==i && $2==r {print $3; exit}' "$W/cur")
    if [ -n "$new" ] && [ "$new" != "$tip" ] && git merge-base --is-ancestor "$tip" "$new" 2>/dev/null && \
       ! git log --format=%s "$tip..$new" | grep -Evq '^\[SYNC:(PING|HEARTBEAT)'; then
      tip=$new
    fi
    echo "$id:$round:$tip"
  done < "$W/known" | sort -u > "$W/known.now"
}

interval() {
  if [ -n "${WATCH_INTERVAL:-}" ]; then echo "$WATCH_INTERVAL"; return; fi
  if extract_first "origin/$DEFAULT_BRANCH" "$W/hs.sh" \
    core/handshake.sh .agents/skills/git-handshake/scripts/handshake.sh scripts/collab/handshake.sh; then
    case "$(sh "$W/hs.sh" schedule 2>/dev/null)" in *"PHASE: NIGHT"*) echo 60 ;; *) echo 15 ;; esac
  else
    echo 15
  fi
}

START=$(date -u +%s)
SEEN="-"
FAILS=0
NEXT_DEADLINE=""
FIRED_DEADLINE=""

while :; do
  NOW_TS="${RENDEZVOUS_NOW_EPOCH:-$(date -u +%s)}"
  DUE_SCAN=0
  if [ -n "$NEXT_DEADLINE" ] && [ "$NEXT_DEADLINE" != "$FIRED_DEADLINE" ] && [ "$NOW_TS" -ge "$NEXT_DEADLINE" ]; then
    DUE_SCAN=1
  fi
  now=$(git ls-remote --heads origin 2>/dev/null) || now=""
  if [ -z "$now" ] || [ "$now" != "$SEEN" ] || [ "$DUE_SCAN" = 1 ]; then
    if [ -n "$now" ] && scan; then
      FAILS=0
      SEEN="$now"
      [ "$DUE_SCAN" = 1 ] && FIRED_DEADLINE="$NEXT_DEADLINE"
      _nd=$(sed -n 's/^SCAN_DONE .* next_deadline=\([0-9][0-9]*\).*/\1/p' "$W/scan" | tail -n 1)
      NEXT_DEADLINE="$_nd"
      awk '$1=="PENDING" {print $2 ":" $3 ":" $4}' "$W/scan" | sort -u > "$W/cur"
      follow_heartbeats
      comm -13 "$W/known.now" "$W/cur" | awk -F: '{print "NEW", $1, $2, $3}' > "$W/events"
      comm -23 "$W/known.now" "$W/cur" | awk -F: '{print "GONE", $1, $2, $3}' >> "$W/events"
      grep -E '^NEEDS_OWNER ' "$W/scan" | sort > "$W/owner"
      if [ -f "$OWNER_LOG" ]; then comm -13 "$OWNER_LOG" "$W/owner" | sed 's/^/OWNER /' >> "$W/events"; fi
      cp "$W/owner" "$OWNER_LOG"
      grep -E '^MERGED_NEEDS_RECONCILE ' "$W/scan" | sort > "$W/reconcile"
      if [ -f "$RECONCILE_LOG" ]; then comm -13 "$RECONCILE_LOG" "$W/reconcile" | sed 's/^/RECONCILE /' >> "$W/events"; fi
      cp "$W/reconcile" "$RECONCILE_LOG"
      grep -E '^STALLED ' "$W/scan" | sort > "$W/stalled"
      _rewarn="${HS_STALLED_REWARN_SEC:-300}"
      case "$_rewarn" in ''|*[!0-9]*) _rewarn=300 ;; esac
      _now_st="${RENDEZVOUS_NOW_EPOCH:-$(date -u +%s)}"
      : > "$W/stalled.next"
      while IFS= read -r _sline; do
        [ -n "$_sline" ] || continue
        _prev_ts=""
        if [ -f "$STALLED_LOG" ]; then
          _prev_ts=$(awk -F'\t' -v line="$_sline" '$2==line {print $1; exit}' "$STALLED_LOG")
        fi
        if [ -z "$_prev_ts" ] || [ $(( _now_st - _prev_ts )) -ge "$_rewarn" ]; then
          echo "STALLED_NEW $_sline" >> "$W/events"
          printf '%s\t%s\n' "$_now_st" "$_sline" >> "$W/stalled.next"
        else
          printf '%s\t%s\n' "$_prev_ts" "$_sline" >> "$W/stalled.next"
        fi
      done < "$W/stalled"
      cp "$W/stalled.next" "$STALLED_LOG"
      grep -E '^SELF_REVIEW_(READY|TAKEOVER_READY) ' "$W/scan" | sort > "$W/selfreview.raw"
      awk '{ k=($1=="SELF_REVIEW_TAKEOVER_READY" ? "T" : "R"); print k ":" $2 ":" $3 ":" $4 "\t" $0 }' "$W/selfreview.raw" | sort -u > "$W/selfreview"
      cut -f1 "$W/selfreview" | sort -u > "$W/selfreview.keys"
      if [ -f "$SELF_REVIEW_LOG" ]; then
        cut -f1 "$SELF_REVIEW_LOG" | sort -u > "$W/selfreview.prevkeys"
        comm -13 "$W/selfreview.prevkeys" "$W/selfreview.keys" > "$W/selfreview.newkeys"
        if [ -s "$W/selfreview.newkeys" ]; then
          awk -F'\t' 'NR==FNR { want[$1]=1; next } ($1 in want) { print "SELF_REVIEW_NEW " $2 }' "$W/selfreview.newkeys" "$W/selfreview" >> "$W/events"
        fi
      else
        awk -F'\t' '{ print "SELF_REVIEW_NEW " $2 }' "$W/selfreview" >> "$W/events"
      fi
      cp "$W/selfreview" "$SELF_REVIEW_LOG"
      if [ -s "$W/events" ]; then
        echo "=== WATCH_EVENT ==="
        cat "$W/scan" "$W/events"
        exit 0
      fi
    else
      FAILS=$((FAILS + 1))
      if [ "$FAILS" -ge 3 ]; then
        grep '^SCAN_ERROR' "$W/scan" 2>/dev/null || echo "SCAN_ERROR remote unavailable"
        exit 1
      fi
    fi
  fi
  left=$((MAX - ($(date -u +%s) - START)))
  [ "$left" -gt 0 ] || { echo "=== WATCH_IDLE ==="; exit 0; }
  gap=$(interval)
  if [ -n "$NEXT_DEADLINE" ]; then
    _now_gap="${RENDEZVOUS_NOW_EPOCH:-$(date -u +%s)}"
    _dl_rem=$((NEXT_DEADLINE - _now_gap))
    if [ "$_dl_rem" -gt 0 ] && [ "$_dl_rem" -lt "$gap" ]; then
      gap="$_dl_rem"
    fi
  fi
  [ "$gap" -le "$left" ] || gap=$left
  sleep "$gap" &
  NAP=$!
  wait "$NAP" || exit 1
  NAP=""
done
