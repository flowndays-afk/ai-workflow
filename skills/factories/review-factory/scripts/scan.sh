#!/bin/sh
# Read-only Review Factory scanner. Never claims orders. Requires git and authenticated gh.
# Usage: HS_AGENT=<allowed-agent> sh scan.sh
# Output:
#   PENDING ID ROUND TIP REVIEWER/STATUS DELTA_LINES REVIEWER_MODEL RISK CLAIM BRANCH PR ...
#   STALLED ID ROLE HOLDER STATUS CLAIM DEADLINE_ISO BRANCH action=<order-grab|order-takeover>
#   SELF_REVIEW_READY ID ROUND TIP RISK BRANCH ...
#   SELF_REVIEW_TAKEOVER_READY ID ROUND TIP RISK BRANCH prev_claim=<sha> ...
#   NEEDS_OWNER ID REASON BRANCH
#   MERGED_NEEDS_RECONCILE ID BRANCH PR
#   SCAN_DONE ... | SCAN_ERROR ...
set -u

W=$(mktemp -d) || { echo "SCAN_ERROR tmp"; exit 1; }
trap 'rm -rf "$W"' EXIT
fail() { echo "SCAN_ERROR $*"; exit 1; }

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

BOOT_BASE="${HS_DEFAULT_BRANCH:-main}"
git fetch -q origin "+refs/heads/$BOOT_BASE:refs/remotes/origin/$BOOT_BASE" 2>/dev/null || true
if ! git rev-parse -q --verify "origin/$BOOT_BASE^{commit}" >/dev/null 2>&1; then
  git fetch -q origin "+refs/heads/$BOOT_BASE:refs/remotes/origin/$BOOT_BASE" || fail "fetch $BOOT_BASE"
fi
TRUSTED=$(git rev-parse --verify "origin/$BOOT_BASE^{commit}") || fail "$BOOT_BASE"

LOADER="$W/config-loader.mjs"
HS="$W/hs.sh"
OUT="$W/out"
: > "$OUT"

extract_first "$TRUSTED" "$LOADER" \
  core/config-loader.mjs \
  scripts/collab/config-loader.mjs \
  .agents/skills/git-handshake/scripts/config-loader.mjs || fail "config-loader"

DEFAULT_BRANCH=$(env -u NODE_OPTIONS -u NODE_PATH node "$LOADER" --git-ref "$TRUSTED" get branches.default 2>/dev/null || echo "$BOOT_BASE")
[ -n "$DEFAULT_BRANCH" ] || DEFAULT_BRANCH="$BOOT_BASE"

if [ "$DEFAULT_BRANCH" != "$BOOT_BASE" ]; then
  git fetch -q origin "+refs/heads/$DEFAULT_BRANCH:refs/remotes/origin/$DEFAULT_BRANCH" || fail "fetch $DEFAULT_BRANCH"
  TRUSTED=$(git rev-parse --verify "origin/$DEFAULT_BRANCH^{commit}") || fail "$DEFAULT_BRANCH"
fi

ALLOWED_RE=$(env -u NODE_OPTIONS -u NODE_PATH node "$LOADER" --git-ref "$TRUSTED" shell-vars 2>/dev/null | awk -F'\t' '$1=="ALLOWED_AGENTS_RE"{print $2; exit}')
[ -n "$ALLOWED_RE" ] || ALLOWED_RE="claude|codex|antigravity"

printf '%s\n' "${HS_AGENT:-}" | grep -Eq "^(${ALLOWED_RE})$" || fail "HS_AGENT must match configured agents.allowed (${ALLOWED_RE})"
export HS_AGENT

REPO="${HS_GITHUB_REPO:-}"
if [ -z "$REPO" ]; then
  REPO=$(env -u NODE_OPTIONS -u NODE_PATH node "$LOADER" --git-ref "$TRUSTED" get project.repo 2>/dev/null || true)
fi
if [ -z "$REPO" ]; then
  _origin_url=$(git remote get-url origin 2>/dev/null || true)
  REPO=$(printf '%s' "$_origin_url" | sed -nE 's#.*github\.com[:/]([A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+)(\.git)?/?$#\1#p')
fi
[ -n "$REPO" ] || fail "cannot determine GitHub repo slug (set HS_GITHUB_REPO or project.repo)"
REPO_LC=$(printf '%s' "$REPO" | tr '[:upper:]' '[:lower:]')

extract_first "$TRUSTED" "$HS" \
  core/handshake.sh \
  .agents/skills/git-handshake/scripts/handshake.sh \
  scripts/collab/handshake.sh || fail "handshake"

git ls-remote --heads origin > "$W/heads" || fail "ls-remote"
HS_CONFIG_LOADER="$LOADER" HS_CONFIG_REF="$TRUSTED" sh "$HS" order-list > "$W/orders" 2>/dev/null || fail "order-list"
grep -q '^=== NO_ORDER_LEDGER' "$W/orders" && fail "no ledger"

awk '
  function flush() { if (st=="CLAIMED") print id, br, (b==""?"-":b), (r==""?"-":r), (rs==""?"-":rs), (wf==""?"-":wf) }
  /^[0-9]+[a-z]?[[:space:]]+(NEW|CLAIMED|DONE|BLOCKED|CANCELLED)[[:space:]]/ { flush(); id=$1; st=$2; br=$3; b=r=rs=wf=""; next }
  /^BUILDER:/ {b=$2} /^REVIEWER:/ {r=$2} /^REVIEWER_STATUS:/ {rs=$2} /^WORKFLOW:/ {wf=$2}
  END { flush() }' "$W/orders" > "$W/list"

N=0
STALLED_N=0
ACTIVE_OTHER=0
NEXT_DEADLINE=none
NOW_EPOCH="${RENDEZVOUS_NOW_EPOCH:-$(date -u +%s)}"

while read -r id br b r rs wf; do
  prs=$(gh api "repos/$REPO/pulls?head=${REPO%%/*}:$br&state=all&per_page=100" \
    --jq "([.[]|select(.merged_at!=null and ((.head.repo.full_name // \"\") | ascii_downcase)==\"$REPO_LC\")|.number|tostring]|join(\",\"))+\"|\"+([.[]|select(.state==\"open\")|.number|tostring]|join(\",\"))" 2>/dev/null </dev/null) || fail "gh $id"
  merged=${prs%%|*}
  pr=${prs#*|}
  if [ -n "$merged" ]; then
    echo "MERGED_NEEDS_RECONCILE $id $br pr=$merged" >> "$OUT"
    continue
  fi

  [ "$wf" != SWARM ] || continue
  has_br=0
  if grep -q "[[:space:]]refs/heads/$br\$" "$W/heads"; then
    git fetch -q origin "+refs/heads/$br:refs/remotes/origin/$br" </dev/null || fail "fetch $br"
    has_br=1
  fi

  HS_CONFIG_LOADER="$LOADER" HS_CONFIG_REF="$TRUSTED" sh "$HS" order-status "$id" > "$W/status" 2>/dev/null </dev/null || fail "order-status $id"
  amend=$(sed -n 's/^AMEND_HEAD: //p' "$W/status" | head -1)
  sig=""
  if [ "$has_br" = 1 ]; then
    if ! sig_excl=$(HS_CONFIG_LOADER="$LOADER" HS_CONFIG_REF="$TRUSTED" sh "$HS" signal-excludes "$id" "$DEFAULT_BRANCH" 2>/dev/null </dev/null); then
      echo "NEEDS_OWNER $id signal-excludes-unavailable $br" >> "$OUT"
      continue
    fi
    set -- "origin/$br"
    for _sc_ex in $sig_excl; do
      if [ -n "$_sc_ex" ] && git rev-parse -q --verify "$_sc_ex" >/dev/null 2>&1; then
        set -- "$@" "^$_sc_ex"
      fi
    done
    git log --format='%H %s' "$@" > "$W/log" || fail "log $br"
    sig=$(grep -Ev '^[0-9a-f]+ \[SYNC:(PING|HEARTBEAT)' "$W/log" | grep -m1 -E '^[0-9a-f]+ (\[(BUILD|REVIEW|SYNC):|\[STACK:SYNC\])' || true)
    if [ -n "$sig" ]; then
      case "$amend" in
        ''|none) ;;
        *) if [ "$amend" = "${sig%% *}" ] || ! git merge-base --is-ancestor "$amend" "${sig%% *}" 2>/dev/null; then sig=""; fi ;;
      esac
    fi
  fi

  _wr_br_arg=none
  [ "$has_br" = 1 ] && _wr_br_arg="$br"
  wait_role=$(HS_CONFIG_LOADER="$LOADER" HS_CONFIG_REF="$TRUSTED" sh "$HS" wait-role "$_wr_br_arg" "$id" "$DEFAULT_BRANCH" 2>/dev/null </dev/null) || fail "wait-role $id"
  case "$wait_role" in builder|reviewer|owner) ;; *) fail "wait-role $id bad=$wait_role" ;; esac

  holder=""
  h_status=""
  h_claim=""
  if [ "$wait_role" = builder ] && [ "$b" != OPEN ] && [ "$b" != "-" ] && [ "$b" != "$HS_AGENT" ]; then
    holder="$b"
    h_status=$(sed -n 's/^BUILDER_STATUS: //p' "$W/status" | head -1)
    h_claim=$(sed -n 's/^BUILDER_CLAIM: //p' "$W/status" | head -1)
  elif [ "$wait_role" = reviewer ] && [ "$r" != OPEN ] && [ "$r" != "-" ] && [ "$r" != "$HS_AGENT" ]; then
    holder="$r"
    h_status=$(sed -n 's/^REVIEWER_STATUS: //p' "$W/status" | head -1)
    h_claim=$(sed -n 's/^REVIEWER_CLAIM: //p' "$W/status" | head -1)
  fi
  if [ -n "$holder" ]; then
    ACTIVE_OTHER=$((ACTIVE_OTHER + 1))
    _td_br_arg=none
    [ "$has_br" = 1 ] && _td_br_arg="$br"
    HS_CONFIG_LOADER="$LOADER" HS_CONFIG_REF="$TRUSTED" sh "$HS" takeover-deadline "$wait_role" "$_td_br_arg" "$id" "$DEFAULT_BRANCH" > "$W/td" 2>/dev/null </dev/null || fail "takeover-deadline $id"
    _td_stalled=$(sed -n 's/^STALLED: //p' "$W/td" | head -1)
    _td_stk_wait=$(sed -n 's/^STACKED_WAITING: //p' "$W/td" | head -1)
    _td_dead=$(sed -n 's/^DEADLINE_EPOCH: //p' "$W/td" | head -1)
    _td_iso=$(sed -n 's/^DEADLINE_ISO: //p' "$W/td" | head -1)
    if [ "$_td_stk_wait" = YES ]; then
      :
    elif [ "$_td_stalled" = YES ]; then
      _elig_rc=0
      HS_CONFIG_LOADER="$LOADER" HS_CONFIG_REF="$TRUSTED" sh "$HS" check-takeover-eligible "$wait_role" "$HS_AGENT" "$id" >/dev/null 2>&1 </dev/null || _elig_rc=$?
      case "$_elig_rc" in
        0)
          _act=order-takeover
          [ "$h_status" = PENDING ] && _act=order-grab
          echo "STALLED $id $wait_role $holder ${h_status:-?} ${h_claim:--} ${_td_iso:-none} $br action=$_act" >> "$OUT"
          STALLED_N=$((STALLED_N + 1)) ;;
        2)
          if [ "$wait_role" = reviewer ] && [ "$b" = "$HS_AGENT" ] && [ "$has_br" = 1 ]; then
            HS_CONFIG_LOADER="$LOADER" HS_CONFIG_REF="$TRUSTED" sh "$HS" self-review-status "$id" "$br" "$DEFAULT_BRANCH" "$HS_AGENT" > "$W/sr" 2>/dev/null </dev/null || true
            _sr_elig=$(sed -n 's/^SELF_REVIEW_ELIGIBLE: //p' "$W/sr" | head -1)
            _sr_dl=$(sed -n 's/^DEADLINE_EPOCH: //p' "$W/sr" | head -1)
            if [ "$_sr_elig" = YES ]; then
              _sr_round=$(printf '%s' "$sig" | sed -n 's/^[0-9a-f]* \[BUILD:READY:\([0-9]*\)\].*/\1/p')
              _sr_tip=$(git rev-parse --short=7 "origin/$br")
              HS_CONFIG_LOADER="$LOADER" HS_CONFIG_REF="$TRUSTED" sh "$HS" order-show "$id" reviewer > "$W/show" 2>/dev/null </dev/null || fail "order-show $id"
              _sr_risk=$(sed -n 's/^RISK: //p' "$W/show" | head -1)
              echo "SELF_REVIEW_TAKEOVER_READY $id ${_sr_round:-?} $_sr_tip ${_sr_risk:-?} $br prev_claim=${h_claim:--} lenses=domain-compliance,contract-regression" >> "$OUT"
            else
              if [ -n "$_sr_dl" ] && [ "$_sr_dl" -gt "$NOW_EPOCH" ] 2>/dev/null; then
                if [ "$NEXT_DEADLINE" = none ] || [ "$_sr_dl" -lt "$NEXT_DEADLINE" ]; then
                  NEXT_DEADLINE="$_sr_dl"
                fi
              fi
              echo "NEEDS_OWNER $id stalled-ineligible $br" >> "$OUT"
            fi
          else
            echo "NEEDS_OWNER $id stalled-ineligible $br" >> "$OUT"
          fi ;;
        *)
          fail "check-takeover-eligible $id (rc=$_elig_rc)" ;;
      esac
    elif [ -n "$_td_dead" ] && [ "$_td_dead" -gt "$NOW_EPOCH" ]; then
      if [ "$NEXT_DEADLINE" = none ] || [ "$_td_dead" -lt "$NEXT_DEADLINE" ]; then
        NEXT_DEADLINE="$_td_dead"
      fi
    fi
  fi

  if [ "$b" = "$HS_AGENT" ] && [ "$r" = "$HS_AGENT" ] && [ "$has_br" = 1 ] && [ -n "$sig" ]; then
    case "${sig#* }" in
      '[BUILD:READY:'*)
        _sr_round=$(printf '%s' "$sig" | sed -n 's/^[0-9a-f]* \[BUILD:READY:\([0-9]*\)\].*/\1/p')
        if [ -n "$_sr_round" ]; then
          _sr_tip=$(git rev-parse --short=7 "origin/$br")
          _sr_rclaim=$(sed -n 's/^REVIEWER_CLAIM: //p' "$W/status" | head -1)
          HS_CONFIG_LOADER="$LOADER" HS_CONFIG_REF="$TRUSTED" sh "$HS" order-show "$id" reviewer > "$W/show" 2>/dev/null </dev/null || fail "order-show $id"
          _sr_risk=$(sed -n 's/^RISK: //p' "$W/show" | head -1)
          echo "SELF_REVIEW_READY $id $_sr_round $_sr_tip ${_sr_risk:-?} $br mode=recheck claim=${_sr_rclaim:--} lenses=domain-compliance,contract-regression" >> "$OUT"
        fi ;;
    esac
    continue
  fi
  if [ "$b" = "$HS_AGENT" ] && [ "$r" = OPEN ] && [ "$has_br" = 1 ] && [ -n "$sig" ]; then
    case "${sig#* }" in
      '[BUILD:READY:'*)
        _sr_round=$(printf '%s' "$sig" | sed -n 's/^[0-9a-f]* \[BUILD:READY:\([0-9]*\)\].*/\1/p')
        if [ -n "$_sr_round" ]; then
          HS_CONFIG_LOADER="$LOADER" HS_CONFIG_REF="$TRUSTED" sh "$HS" self-review-status "$id" "$br" "$DEFAULT_BRANCH" "$HS_AGENT" > "$W/sr" 2>/dev/null </dev/null || true
          _sr_elig=$(sed -n 's/^SELF_REVIEW_ELIGIBLE: //p' "$W/sr" | head -1)
          _sr_dl=$(sed -n 's/^DEADLINE_EPOCH: //p' "$W/sr" | head -1)
          if [ "$_sr_elig" = YES ]; then
            _sr_tip=$(git rev-parse --short=7 "origin/$br")
            HS_CONFIG_LOADER="$LOADER" HS_CONFIG_REF="$TRUSTED" sh "$HS" order-show "$id" reviewer > "$W/show" 2>/dev/null </dev/null || fail "order-show $id"
            _sr_risk=$(sed -n 's/^RISK: //p' "$W/show" | head -1)
            echo "SELF_REVIEW_READY $id $_sr_round $_sr_tip ${_sr_risk:-?} $br lenses=domain-compliance,contract-regression" >> "$OUT"
          elif [ -n "$_sr_dl" ] && [ "$_sr_dl" -gt "$NOW_EPOCH" ] 2>/dev/null; then
            if [ "$NEXT_DEADLINE" = none ] || [ "$_sr_dl" -lt "$NEXT_DEADLINE" ]; then
              NEXT_DEADLINE="$_sr_dl"
            fi
          fi
        fi ;;
    esac
    continue
  fi

  [ "$b" != "$HS_AGENT" ] && [ "$b" != OPEN ] || continue
  [ "$r" = "$HS_AGENT" ] || [ "$r" = OPEN ] || continue
  [ "$has_br" = 1 ] || continue
  [ -n "$sig" ] || continue
  case "${sig#* }" in
    '[BUILD:READY:'*) round=$(printf '%s' "$sig" | sed -n 's/^[0-9a-f]* \[BUILD:READY:\([0-9]*\)\].*/\1/p') ;;
    '[SYNC:PROPOSE:BUILDER]'*|'[SYNC:TALK:BUILDER]'*|'[SYNC:DECIDE:BUILDER]'*) round=SYNC ;;
    *) continue ;;
  esac
  [ -n "$round" ] || { echo "NEEDS_OWNER $id bad-signal $br" >> "$OUT"; continue; }

  if [ "$r" = OPEN ]; then
    HS_CONFIG_LOADER="$LOADER" HS_CONFIG_REF="$TRUSTED" sh "$HS" order-peek reviewer "$HS_AGENT" "$id" >/dev/null 2>&1 </dev/null
    case $? in
      0) ;;
      2) echo "NEEDS_OWNER $id ineligible $br" >> "$OUT"; continue ;;
      *) fail "order-peek $id" ;;
    esac
  else
    case "$rs" in
      PENDING|STARTED) ;;
      LEGACY) echo "NEEDS_OWNER $id legacy-claim $br" >> "$OUT"; continue ;;
      *) echo "NEEDS_OWNER $id fixed-assignment $br" >> "$OUT"; continue ;;
    esac
  fi

  tip=$(git rev-parse --short=7 "origin/$br")
  base=$(grep -m1 -E '^[0-9a-f]+ \[REVIEW:' "$W/log" | cut -d' ' -f1)
  _stk_meta=$(HS_CONFIG_LOADER="$LOADER" HS_CONFIG_REF="$TRUSTED" sh "$HS" order-status "$id" 2>/dev/null || true)
  _stk_on=$(printf '%s\n' "$_stk_meta" | sed -n 's/^STACKED_ON: //p' | head -1)
  _stk_base=$(printf '%s\n' "$_stk_meta" | sed -n 's/^STACK_BASE: //p' | head -1)
  [ -n "$base" ] || { [ -n "$_stk_base" ] && base="$_stk_base" || base=$(git merge-base "$TRUSTED" "origin/$br") || fail "merge-base $br"; }
  delta=$(git diff --numstat "$base" "origin/$br" | awk '{a+=$1+$2} END{print a+0}')
  HS_CONFIG_LOADER="$LOADER" HS_CONFIG_REF="$TRUSTED" sh "$HS" order-show "$id" reviewer > "$W/show" 2>/dev/null </dev/null || fail "order-show $id"
  model=$(sed -n 's/^REVIEWER_MODEL: //p' "$W/show" | head -1)
  risk=$(sed -n 's/^RISK: //p' "$W/show" | head -1)
  claim=$(sed -n 's/^REVIEWER_CLAIM: //p' "$W/status" | head -1)
  _lens_tag=""
  [ "${risk:-}" = "R3" ] && _lens_tag=" lenses=domain-compliance,contract-regression"
  _stk_tag=""
  [ -n "$_stk_on" ] && _stk_tag=" stack_on=$_stk_on"
  echo "PENDING $id $round $tip $r/$rs $delta ${model:-?} ${risk:-?} ${claim:--} $br pr=${pr:--}$_lens_tag$_stk_tag" >> "$OUT"
  N=$((N+1))
done < "$W/list"

cat "$OUT"
echo "SCAN_DONE main=$(git rev-parse --short=7 "$TRUSTED") pending=$N stalled=$STALLED_N active_other=$ACTIVE_OTHER next_deadline=$NEXT_DEADLINE"
