#!/bin/sh
# POSIX Git empty-commit handshake runner for dual-agent Builder & Reviewer workflows.
set -eu

CMD="${1:-help}"

# ---------------------------------------------------------------------------
# Trusted configuration bootstrap (core/config-loader.mjs)
# Security invariant: when inside a Git repository with origin/<default>,
# policy configuration is ALWAYS read from that trusted ref (never working tree).
# ---------------------------------------------------------------------------
_HS_LOADER=""
_HS_EXTRACTED_DIR=""
_HS_CONFIG_REF=""
_HS_CONFIG_LOADED=0

hs_cleanup_loader() {
  if [ -n "${_HS_EXTRACTED_DIR:-}" ]; then
    rm -rf "$_HS_EXTRACTED_DIR" >/dev/null 2>&1 || true
    _HS_EXTRACTED_DIR=""
  fi
}
trap 'hs_cleanup_loader' EXIT

hs_extract_trusted_file() {
  _htf_ref="$1"
  _htf_dest="$2"
  shift 2
  for _htf_p in "$@"; do
    _htf_ls=$(GIT_NO_REPLACE_OBJECTS=1 git ls-tree "$_htf_ref" -- "$_htf_p" 2>/dev/null || true)
    case "$_htf_ls" in
      '100644 blob '*|'100755 blob '*)
        if GIT_NO_REPLACE_OBJECTS=1 git show "$_htf_ref:$_htf_p" > "$_htf_dest" 2>/dev/null && [ -s "$_htf_dest" ]; then
          printf '%s\n' "$_htf_p"
          return 0
        fi ;;
    esac
  done
  return 1
}

# Extract trusted handshake/index.mjs and its sibling contracts/index.mjs from the exact
# same layout on <REF> into <DEST_DIR>. Never trusts caller-supplied overrides or candidate
# branch code. Returns 0 on success, 2 when absent on a legacy base, 1 on tamper/error.
hs_extract_trusted_signal_codec() {
  _htsc_ref="$1"
  _htsc_dir="$2"
  for _htsc_pair in \
    "scripts/collab/handshake/index.mjs:scripts/collab/contracts/index.mjs" \
    "packages/handshake/index.mjs:packages/contracts/index.mjs"
  do
    _htsc_h="${_htsc_pair%%:*}"
    _htsc_c="${_htsc_pair#*:}"
    _htsc_h_ls=$(GIT_NO_REPLACE_OBJECTS=1 git ls-tree "$_htsc_ref" -- "$_htsc_h" 2>/dev/null || true)
    if [ -z "$_htsc_h_ls" ]; then
      continue
    fi
    case "$_htsc_h_ls" in
      '100644 blob '*|'100755 blob '*) ;;
      *)
        echo "=== MERGE_BLOCKED: refusing non-regular handshake codec module on $_htsc_ref ($_htsc_h) ===" >&2
        return 1 ;;
    esac
    _htsc_c_ls=$(GIT_NO_REPLACE_OBJECTS=1 git ls-tree "$_htsc_ref" -- "$_htsc_c" 2>/dev/null || true)
    case "$_htsc_c_ls" in
      '100644 blob '*|'100755 blob '*) ;;
      *)
        echo "=== MERGE_BLOCKED: trusted contracts module missing or non-regular on $_htsc_ref ($_htsc_c) ===" >&2
        return 1 ;;
    esac
    mkdir -p "$_htsc_dir/handshake" "$_htsc_dir/contracts" || return 1
    chmod 700 "$_htsc_dir/handshake" "$_htsc_dir/contracts" || return 1
    if ! hs_extract_trusted_file "$_htsc_ref" "$_htsc_dir/handshake/index.mjs" "$_htsc_h" >/dev/null; then
      echo "=== MERGE_BLOCKED: unable to extract trusted handshake codec module on $_htsc_ref ($_htsc_h) ===" >&2
      return 1
    fi
    if ! hs_extract_trusted_file "$_htsc_ref" "$_htsc_dir/contracts/index.mjs" "$_htsc_c" >/dev/null; then
      echo "=== MERGE_BLOCKED: unable to extract trusted contracts module on $_htsc_ref ($_htsc_c) ===" >&2
      return 1
    fi
    chmod 600 "$_htsc_dir/handshake/index.mjs" "$_htsc_dir/contracts/index.mjs" || return 1
    return 0
  done
  return 2
}

hs_ensure_loader() {
  [ -n "$_HS_LOADER" ] && [ -f "$_HS_LOADER" ] && return 0
  _hs_boot_base="${HS_DEFAULT_BRANCH:-main}"
  _hs_in_git=0
  if git rev-parse --git-dir >/dev/null 2>&1; then
    _hs_in_git=1
  fi

  if [ -n "${HS_CONFIG_REF:-}" ]; then
    _HS_CONFIG_REF="$HS_CONFIG_REF"
  elif [ "$_hs_in_git" = 1 ] && git rev-parse -q --verify "origin/${_hs_boot_base}^{tree}" >/dev/null 2>&1; then
    _HS_CONFIG_REF="origin/${_hs_boot_base}"
  elif [ "$_hs_in_git" = 1 ] && git rev-parse -q --verify "HEAD^{tree}" >/dev/null 2>&1; then
    _HS_CONFIG_REF="HEAD"
  else
    _HS_CONFIG_REF=""
  fi

  if [ -n "${HS_CONFIG_LOADER:-}" ] && [ -f "$HS_CONFIG_LOADER" ] && [ ! -L "$HS_CONFIG_LOADER" ]; then
    _HS_LOADER="$HS_CONFIG_LOADER"
    return 0
  fi

  if [ "$_hs_in_git" = 1 ] && git rev-parse -q --verify "origin/${_hs_boot_base}^{tree}" >/dev/null 2>&1; then
    _HS_EXTRACTED_DIR=$(mktemp -d "${TMPDIR:-/tmp}/hs-loader.XXXXXX") || {
      echo '=== CONFIG_ERROR: mktemp failed for config-loader ===' >&2
      exit 1
    }
    chmod 700 "$_HS_EXTRACTED_DIR"
    if hs_extract_trusted_file "origin/${_hs_boot_base}" "$_HS_EXTRACTED_DIR/config-loader.mjs"       core/config-loader.mjs scripts/collab/config-loader.mjs .agents/skills/git-handshake/scripts/config-loader.mjs >/dev/null; then
      _HS_LOADER="$_HS_EXTRACTED_DIR/config-loader.mjs"
      return 0
    fi
    hs_cleanup_loader
  fi

  _hs_script_dir=$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd)
  if [ -f "$_hs_script_dir/config-loader.mjs" ] && [ ! -L "$_hs_script_dir/config-loader.mjs" ]; then
    _HS_LOADER="$_hs_script_dir/config-loader.mjs"
    return 0
  fi

  if [ "$_hs_in_git" = 1 ]; then
    _hs_top=$(git rev-parse --show-toplevel 2>/dev/null || true)
    if [ -n "$_hs_top" ]; then
      for _hs_cand in         "$_hs_top/core/config-loader.mjs"         "$_hs_top/scripts/collab/config-loader.mjs"         "$_hs_top/.agents/skills/git-handshake/scripts/config-loader.mjs"; do
        if [ -f "$_hs_cand" ] && [ ! -L "$_hs_cand" ]; then
          _HS_LOADER="$_hs_cand"
          return 0
        fi
      done
    fi
  fi

  echo '=== CONFIG_ERROR: core/config-loader.mjs not found ===' >&2
  exit 1
}

hs_cfg() {
  hs_ensure_loader
  command -v node >/dev/null 2>&1 || {
    echo '=== CONFIG_ERROR: node is required to evaluate policy config ===' >&2
    exit 1
  }
  if [ -n "$_HS_CONFIG_REF" ]; then
    env -u NODE_OPTIONS -u NODE_PATH node "$_HS_LOADER" --git-ref "$_HS_CONFIG_REF" "$@"
  else
    env -u NODE_OPTIONS -u NODE_PATH node "$_HS_LOADER" "$@"
  fi
}

hs_load_config_vars() {
  [ "$_HS_CONFIG_LOADED" = 1 ] && return 0
  _hlcv_out=$(hs_cfg shell-vars) || {
    echo '=== CONFIG_ERROR: failed to load repository config ===' >&2
    exit 1
  }
  _hlcv_tab=$(printf '\t')
  while IFS="$_hlcv_tab" read -r _hlcv_k _hlcv_v; do
    case "$_hlcv_k" in
      DEFAULT_BRANCH) _CFG_DEFAULT_BRANCH="$_hlcv_v" ;;
      RELEASE_BRANCH) _CFG_RELEASE_BRANCH="$_hlcv_v" ;;
      ORDERS_BRANCH) _CFG_ORDERS_BRANCH="$_hlcv_v" ;;
      PLAN_IDS_BRANCH) _CFG_PLAN_IDS_BRANCH="$_hlcv_v" ;;
      TIMEZONE) _CFG_TIMEZONE="$_hlcv_v" ;;
      NIGHT_START) _CFG_NIGHT_START="$_hlcv_v" ;;
      NIGHT_END) _CFG_NIGHT_END="$_hlcv_v" ;;
      ALLOWED_AGENTS_RE) _CFG_ALLOWED_AGENTS_RE="$_hlcv_v" ;;
      LEGACY_MERGE_CUTOFF_ID) _CFG_LEGACY_MERGE_CUTOFF_ID="$_hlcv_v" ;;
      FIXED_P0_IDS) _CFG_FIXED_P0_IDS="$_hlcv_v" ;;
      NEW_PRIORITY_RULE_MIN_ID) _CFG_NEW_PRIORITY_RULE_MIN_ID="$_hlcv_v" ;;
      REQUIRE_DEPLOY_NO) _CFG_REQUIRE_DEPLOY_NO="$_hlcv_v" ;;
      MAX_ROUNDS) _CFG_MAX_ROUNDS="$_hlcv_v" ;;
      MAX_STACKED_CHAIN) _CFG_MAX_STACKED_CHAIN="$_hlcv_v" ;;
      MAX_UNBACKFILLED_R3) _CFG_MAX_UNBACKFILLED_R3="$_hlcv_v" ;;
      CI_MODE) _CFG_CI_MODE="$_hlcv_v" ;;
      CI_LOCAL_GATE) _CFG_CI_LOCAL_GATE="$_hlcv_v" ;;
      CI_BUILD_CMD) _CFG_CI_BUILD_CMD="$_hlcv_v" ;;
      CI_LOCKFILE) _CFG_CI_LOCKFILE="$_hlcv_v" ;;
      CI_INSTALLED_LOCKFILE) _CFG_CI_INSTALLED_LOCKFILE="$_hlcv_v" ;;
      SKILLS_SOURCE_ROOT) _CFG_SKILLS_SOURCE_ROOT="$_hlcv_v" ;;
      DECISION_BASIS_RE) _CFG_DECISION_BASIS_RE="$_hlcv_v" ;;
      SINGLE_VENDOR_R3_PREAUTH) _CFG_SINGLE_VENDOR_R3_PREAUTH="$_hlcv_v" ;;
      GOVERNANCE_RULES_PATH) _CFG_GOVERNANCE_RULES_PATH="$_hlcv_v" ;;
    esac
  done <<EOF
$_hlcv_out
EOF
  _HS_CONFIG_LOADED=1
}

_CFG_DEFAULT_BRANCH="main"
_CFG_RELEASE_BRANCH=""
_CFG_ORDERS_BRANCH="work-orders"
_CFG_PLAN_IDS_BRANCH="plan-ids"
_CFG_TIMEZONE="UTC"
_CFG_NIGHT_START="0100"
_CFG_NIGHT_END="0900"
_CFG_ALLOWED_AGENTS_RE="claude|codex|antigravity"
_CFG_LEGACY_MERGE_CUTOFF_ID="0"
_CFG_FIXED_P0_IDS=""
_CFG_NEW_PRIORITY_RULE_MIN_ID="1"
_CFG_REQUIRE_DEPLOY_NO="1"
_CFG_MAX_ROUNDS="3"
_CFG_MAX_STACKED_CHAIN="3"
_CFG_MAX_UNBACKFILLED_R3="5"
_CFG_CI_MODE="local"
_CFG_CI_LOCAL_GATE=""
_CFG_CI_BUILD_CMD=""
_CFG_CI_LOCKFILE=""
_CFG_CI_INSTALLED_LOCKFILE=""
_CFG_SKILLS_SOURCE_ROOT="ops/agent-skills"
_CFG_DECISION_BASIS_RE=""
_CFG_SINGLE_VENDOR_R3_PREAUTH="0"
_CFG_GOVERNANCE_RULES_PATH="ops/agent-skills/core/decision-agent/references/rules.md"

case "$CMD" in
  help|-h|--help) ;;
  *) hs_load_config_vars ;;
esac

HS_DEFAULT_BRANCH="${HS_DEFAULT_BRANCH:-$_CFG_DEFAULT_BRANCH}"
HS_RELEASE_BRANCH="${HS_RELEASE_BRANCH:-$_CFG_RELEASE_BRANCH}"
HS_ALLOWED_AGENTS_RE="${_CFG_ALLOWED_AGENTS_RE:-claude|codex|antigravity}"
HS_FIXED_P0_IDS="$_CFG_FIXED_P0_IDS"
HS_NEW_PRIORITY_RULE_MIN_ID="${_CFG_NEW_PRIORITY_RULE_MIN_ID:-1}"
HS_MAX_STACKED_CHAIN="${_CFG_MAX_STACKED_CHAIN:-3}"
HS_MAX_UNBACKFILLED_R3="${_CFG_MAX_UNBACKFILLED_R3:-5}"
HS_SKILLS_SOURCE_ROOT="${_CFG_SKILLS_SOURCE_ROOT:-ops/agent-skills}"
HS_DECISION_BASIS_RE="${_CFG_DECISION_BASIS_RE:-}"
HS_SINGLE_VENDOR_R3_PREAUTH="${_CFG_SINGLE_VENDOR_R3_PREAUTH:-0}"
HS_GOVERNANCE_RULES_PATH="${_CFG_GOVERNANCE_RULES_PATH:-ops/agent-skills/core/decision-agent/references/rules.md}"
HS_CI_MODE_DEFAULT="${_CFG_CI_MODE:-local}"

# The ordinary work-order runner must never write a default or release branch.
guard_topic() {
  case "$1" in
    main|prod|refs/heads/main|refs/heads/prod|"$HS_DEFAULT_BRANCH"|"refs/heads/$HS_DEFAULT_BRANCH")
      echo "=== PROTECTED_BRANCH: $1 ===" >&2
      exit 1 ;;
  esac
  if [ -n "$HS_RELEASE_BRANCH" ]; then
    case "$1" in
      "$HS_RELEASE_BRANCH"|"refs/heads/$HS_RELEASE_BRANCH")
        echo "=== PROTECTED_BRANCH: $1 ===" >&2
        exit 1 ;;
    esac
  fi
}

guard_base() {
  [ "$1" = "$HS_DEFAULT_BRANCH" ] || { echo "=== ORDINARY_BASE_MUST_BE_DEFAULT_BRANCH ($HS_DEFAULT_BRANCH) ===" >&2; exit 1; }
}

WORK_ORDER_BRANCH="${WORK_ORDER_BRANCH:-$_CFG_ORDERS_BRANCH}"
PLAN_ID_BRANCH="${PLAN_ID_BRANCH:-$_CFG_PLAN_IDS_BRANCH}"
guard_topic "$WORK_ORDER_BRANCH"
guard_topic "$PLAN_ID_BRANCH"

slugify() {
  printf '%s' "$1" | tr '/:' '__'
}

last_meaningful_signal() {
  git log --format=%s "$1" | grep -Ev '^\[SYNC:(PING|HEARTBEAT)' | head -n 1 || true
}

ensure_clean_worktree() {
  if [ -n "$(git status --porcelain)" ]; then
    echo "=== DIRTY_WORKTREE: commit, stash, or restore tracked files first ==="
    git status -s
    exit 1
  fi
}

# ---------------------------------------------------------------------------
# Rendezvous v2 helpers: --mode LIVE|AWAY --eta <ISO> --next <ISO>,
# GRACE = max(300s, 20% of interval), peer signal classification.
# ---------------------------------------------------------------------------
RV_MODE=""
RV_ETA=""
RV_NEXT=""

parse_rendezvous_flags() {
  RV_MODE=""
  RV_ETA=""
  RV_NEXT=""
  while [ "$#" -gt 0 ]; do
    case "$1" in
      --mode)
        RV_MODE="${2:?Missing value for --mode (LIVE|AWAY)}"
        case "$RV_MODE" in
          LIVE|AWAY) ;;
          *) echo "=== INVALID_MODE: '$RV_MODE' (expected LIVE or AWAY) ==="; exit 1 ;;
        esac
        shift 2
        ;;
      --eta)
        RV_ETA="${2:?Missing value for --eta}"
        shift 2
        ;;
      --next)
        RV_NEXT="${2:?Missing value for --next}"
        shift 2
        ;;
      *)
        echo "=== UNKNOWN_FLAG: $1 ==="
        exit 1
        ;;
    esac
  done
}

append_rendezvous_block() {
  _target="$1"
  [ -n "$RV_MODE" ] || [ -n "$RV_ETA" ] || [ -n "$RV_NEXT" ] || return 0
  {
    printf '\n## Rendezvous\n'
    if [ -n "$RV_MODE" ]; then printf 'MODE: %s\n' "$RV_MODE"; fi
    if [ -n "$RV_ETA" ]; then printf 'ETA: %s\n' "$RV_ETA"; fi
    if [ -n "$RV_NEXT" ]; then printf 'NEXT: %s\n' "$RV_NEXT"; fi
  } >> "$_target"
}

iso_to_epoch() {
  _iso="$1"
  [ -n "$_iso" ] || return 1
  _ep=$(date -d "$_iso" +%s 2>/dev/null || true)
  if [ -n "$_ep" ]; then
    printf '%s' "$_ep"
    return 0
  fi
  if command -v node >/dev/null 2>&1; then
    _ep=$(node -e 'const t=Date.parse(process.argv[1]); if(Number.isNaN(t)) process.exit(1); console.log(Math.floor(t/1000));' "$_iso" 2>/dev/null || true)
    if [ -n "$_ep" ]; then
      printf '%s' "$_ep"
      return 0
    fi
  fi
  return 1
}

epoch_to_iso() {
  _ep="$1"
  _iso=$(date -u -d "@$_ep" +%Y-%m-%dT%H:%M:%SZ 2>/dev/null || true)
  if [ -n "$_iso" ]; then
    printf '%s' "$_iso"
    return 0
  fi
  if command -v node >/dev/null 2>&1; then
    node -e 'console.log(new Date(Number(process.argv[1])*1000).toISOString().replace(/\.\d{3}Z$/,"Z"));' "$_ep" 2>/dev/null || printf '%s' "$_ep"
    return 0
  fi
  printf '%s' "$_ep"
}

now_epoch() {
  if [ -n "${RENDEZVOUS_NOW_EPOCH:-}" ]; then
    printf '%s' "$RENDEZVOUS_NOW_EPOCH"
  else
    date -u +%s
  fi
}

real_now_epoch() {
  date -u +%s
}

# ---------------------------------------------------------------------------
# Daily schedule (configured project.timezone, default UTC): DAY = live, frequent handshakes;
# NIGHT = slow, few wake-ups. Defaults: NIGHT 01:00-09:00.
#   HS_NIGHT_START / HS_NIGHT_END  (HHMM, default from config)
#   HS_NIGHT_CHECK_MIN             (Reviewer self-wake at night while waiting on a NEW order /
#                                   first READY / a bundled multi-order review, default 60)
#   HS_NIGHT_FIX_CHECK_MIN         (Reviewer self-wake at night after it pushed FIX / SYNC / TALK,
#                                   i.e. Builder is applying a small delta, default 5)
#   HS_CHECK_KIND=fix|order        (force which interval applies; otherwise auto-detected)
#   HS_PHASE=DAY|NIGHT             (force a phase, e.g. in tests)
#   HS_MAX_CALL_SEC                (max seconds one blocking call may run, default 540)
# ---------------------------------------------------------------------------
HS_TZ="${HS_TZ:-$_CFG_TIMEZONE}"
HS_NIGHT_START="${HS_NIGHT_START:-$_CFG_NIGHT_START}"
HS_NIGHT_END="${HS_NIGHT_END:-$_CFG_NIGHT_END}"
HS_NIGHT_CHECK_MIN="${HS_NIGHT_CHECK_MIN:-60}"
HS_NIGHT_FIX_CHECK_MIN="${HS_NIGHT_FIX_CHECK_MIN:-5}"
HS_CHECK_KIND="${HS_CHECK_KIND:-}"
# Builder wake planning: minutes the Reviewer usually needs after it starts looking.
HS_REVIEW_MIN="${HS_REVIEW_MIN:-5}"
HS_MAX_CALL_SEC="${HS_MAX_CALL_SEC:-540}"

# local_hhmm [EPOCH] -> local HHMM in $HS_TZ (GNU date, BSD date, then node)
local_hhmm() {
  _e="${1:-$(now_epoch)}"
  _hm=$(TZ="$HS_TZ" date -d "@$_e" +%H%M 2>/dev/null || TZ="$HS_TZ" date -r "$_e" +%H%M 2>/dev/null || true)
  if [ -z "$_hm" ] && command -v node >/dev/null 2>&1; then
    _hm=$(node -e 'const p=new Intl.DateTimeFormat("en-GB",{timeZone:process.argv[2],hour:"2-digit",minute:"2-digit",hourCycle:"h23"}).formatToParts(new Date(Number(process.argv[1])*1000));const g=t=>p.find(x=>x.type===t).value;console.log(g("hour")+g("minute"));' "$_e" "$HS_TZ" 2>/dev/null || true)
  fi
  printf '%s' "${_hm:-1200}"
}

hhmm_to_min() {
  _v=$(printf '%s' "$1" | sed 's/^0*//')
  [ -n "$_v" ] || _v=0
  printf '%s' $(( (_v / 100) * 60 + _v % 100 ))
}

# schedule_phase [EPOCH] -> DAY | NIGHT
schedule_phase() {
  if [ -n "${HS_PHASE:-}" ]; then printf '%s' "$HS_PHASE"; return 0; fi
  _m=$(hhmm_to_min "$(local_hhmm "${1:-}")")
  _s=$(hhmm_to_min "$HS_NIGHT_START")
  _n=$(hhmm_to_min "$HS_NIGHT_END")
  if [ "$_s" -le "$_n" ]; then
    if [ "$_m" -ge "$_s" ] && [ "$_m" -lt "$_n" ]; then printf NIGHT; else printf DAY; fi
  else
    if [ "$_m" -ge "$_s" ] || [ "$_m" -lt "$_n" ]; then printf NIGHT; else printf DAY; fi
  fi
}

# night_end_epoch -> epoch of the next HS_NIGHT_END (minute precision)
night_end_epoch() {
  _now=$(now_epoch)
  _m=$(hhmm_to_min "$(local_hhmm "$_now")")
  _n=$(hhmm_to_min "$HS_NIGHT_END")
  _d=$(( (_n - _m + 1440) % 1440 ))
  [ "$_d" -eq 0 ] && _d=1440
  printf '%s' $(( _now - _now % 60 + _d * 60 ))
}

# reviewer_wait_kind -> fix | order
#   fix   = the Reviewer's latest meaningful signal on a recently active branch (tip < 24h old)
#           is [REVIEW:FIX:*] or [SYNC:*:REVIEWER]: the Builder is applying a delta, usually fast.
#   order = otherwise (new order starting, first READY pending, bundled multi-order review).
#   HS_CHECK_KIND=fix|order overrides the detection.
reviewer_wait_kind() {
  case "$HS_CHECK_KIND" in fix|order) printf '%s' "$HS_CHECK_KIND"; return 0 ;; esac
  _cut=$(( $(now_epoch) - 86400 ))
  for _ref in $(git for-each-ref --format='%(refname)' refs/remotes/origin/ 2>/dev/null); do
    case "$_ref" in
      */HEAD|*/main|*/prod|*/"${PLAN_ID_BRANCH:-plan-ids}"|*/"${WORK_ORDER_BRANCH:-work-orders}") continue ;;
    esac
    _ct=$(git log -1 --format=%ct "$_ref" 2>/dev/null || echo 0)
    [ "$_ct" -ge "$_cut" ] || continue
    case "$(last_meaningful_signal "$_ref")" in
      \[REVIEW:FIX*|\[SYNC:PROPOSE:REVIEWER\]*|\[SYNC:DECIDE:REVIEWER\]*|\[SYNC:TALK:REVIEWER\]*)
        printf 'fix'; return 0 ;;
    esac
  done
  printf 'order'
}

# latest_builder_eta_epoch -> newest future ETA announced by the Builder on a branch active in the
# last 24 h (from its latest Rendezvous block), or empty.
latest_builder_eta_epoch() {
  _now2=$(now_epoch); _cut2=$(( _now2 - 86400 )); _best=""
  for _ref2 in $(git for-each-ref --format='%(refname)' refs/remotes/origin/ 2>/dev/null); do
    case "$_ref2" in
      */HEAD|*/main|*/prod|*/"${PLAN_ID_BRANCH:-plan-ids}"|*/"${WORK_ORDER_BRANCH:-work-orders}") continue ;;
    esac
    _ct2=$(git log -1 --format=%ct "$_ref2" 2>/dev/null || echo 0)
    [ "$_ct2" -ge "$_cut2" ] || continue
    _f2=$(find_latest_rv_commit "$_ref2" BUILDER)
    [ -n "$_f2" ] || continue
    _eta2=$(extract_rv_field "$(git log -1 --format=%B "$(printf '%s' "$_f2" | cut -d' ' -f1)")" ETA)
    [ -n "$_eta2" ] || continue
    _e2=$(iso_to_epoch "$_eta2" || true)
    [ -n "$_e2" ] && [ "$_e2" -gt "$_now2" ] || continue
    if [ -z "$_best" ] || [ "$_e2" -gt "$_best" ]; then _best=$_e2; fi
  done
  printf '%s' "$_best"
}

# reviewer_away_next_epoch <REF> -> the Reviewer's announced NEXT check if it is AWAY and NEXT is
# still in the future, else empty.
reviewer_away_next_epoch() {
  _fr=$(find_latest_rv_commit "$1" REVIEWER)
  [ -n "$_fr" ] || return 0
  _rb=$(git log -1 --format=%B "$(printf '%s' "$_fr" | cut -d' ' -f1)")
  [ "$(extract_rv_field "$_rb" MODE)" = AWAY ] || return 0
  _rn=$(extract_rv_field "$_rb" NEXT)
  [ -n "$_rn" ] || return 0
  _rne=$(iso_to_epoch "$_rn" || true)
  [ -n "$_rne" ] && [ "$_rne" -gt "$(now_epoch)" ] && printf '%s' "$_rne"
  return 0
}

# builder_wake_epoch <REF> -> when the Builder should next look for a verdict:
#   Reviewer AWAY with future NEXT -> NEXT + HS_REVIEW_MIN; otherwise now + HS_REVIEW_MIN.
builder_wake_epoch() {
  _base=$(reviewer_away_next_epoch "$1")
  [ -n "$_base" ] || _base=$(now_epoch)
  printf '%s' $(( _base + HS_REVIEW_MIN * 60 ))
}

# next_reviewer_check_epoch -> now + interval (DAY and NIGHT); at NIGHT capped at the night end
#   interval = HS_NIGHT_FIX_CHECK_MIN (kind fix) or HS_NIGHT_CHECK_MIN (kind order)
next_reviewer_check_epoch() {
  _now=$(now_epoch)
  if [ "$(reviewer_wait_kind)" = fix ]; then _min=$HS_NIGHT_FIX_CHECK_MIN; else _min=$HS_NIGHT_CHECK_MIN; fi
  _a=$(( _now + _min * 60 ))
  # If the Builder announced a later ETA (HEARTBEAT --eta) for its fix, wake 2 min after it instead.
  _be=$(latest_builder_eta_epoch)
  if [ -n "$_be" ] && [ "$_be" -gt "$_a" ]; then _a=$(( _be + 120 )); fi
  if [ "$(schedule_phase)" = NIGHT ]; then
    _b=$(night_end_epoch)
    if [ "$_b" -lt "$_a" ]; then printf '%s' "$_b"; else printf '%s' "$_a"; fi
  else
    printf '%s' "$_a"
  fi
}

# by_phase <DAY_VALUE> <NIGHT_VALUE>
by_phase() {
  if [ "$(schedule_phase)" = NIGHT ]; then printf '%s' "$2"; else printf '%s' "$1"; fi
}

# auto_reviewer_rendezvous: at NIGHT, a Reviewer signal without flags gets MODE: AWAY + NEXT.
auto_reviewer_rendezvous() {
  [ -z "$RV_MODE" ] && [ -z "$RV_ETA" ] && [ -z "$RV_NEXT" ] || return 0
  [ "${HS_AUTO_RENDEZVOUS:-1}" = 1 ] || return 0
  # The Reviewer works by scheduled self-wakes (DAY and NIGHT): always tell the Builder when it looks next.
  RV_MODE=AWAY
  RV_NEXT=$(epoch_to_iso "$(next_reviewer_check_epoch)")
}

# compute_grace_sec <COMMIT_EPOCH> <TARGET_EPOCH> -> max(300, 20% of positive interval)
compute_grace_sec() {
  _c="$1"; _t="$2"
  _diff=$((_t - _c))
  [ "$_diff" -lt 0 ] && _diff=0
  _pct=$((_diff * 20 / 100))
  if [ "$_pct" -gt 300 ]; then
    printf '%s' "$_pct"
  else
    printf '300'
  fi
}

# is_signal_from_role <BUILDER|REVIEWER> <SUBJECT> -> exit 0 if commit subject belongs to that role
is_signal_from_role() {
  _r="$1"; _s="$2"
  if [ "$_r" = "BUILDER" ]; then
    case "$_s" in
      \[BUILD:*|\[SYNC:PING:BUILDER\]*|\[SYNC:PROPOSE:BUILDER\]*|\[SYNC:DECIDE:BUILDER\]*|\[SYNC:TALK:BUILDER\]*|\[SYNC:HEARTBEAT:BUILDER\]*) return 0 ;;
      *) return 1 ;;
    esac
  else
    case "$_s" in
      \[REVIEW:*|\[SYNC:PING:REVIEWER\]*|\[SYNC:PROPOSE:REVIEWER\]*|\[SYNC:DECIDE:REVIEWER\]*|\[SYNC:TALK:REVIEWER\]*|\[SYNC:HEARTBEAT:REVIEWER\]*) return 0 ;;
      *) return 1 ;;
    esac
  fi
}

# extract_rv_field <COMMIT_BODY> <MODE|ETA|NEXT>
extract_rv_field() {
  printf '%s\n' "$1" | sed -n '/^## Rendezvous/,$p' | sed -n "s/^$2:[[:space:]]*//p" | head -n 1 | sed 's/[[:space:]]*#.*$//' | sed 's/[[:space:]]*$//'
}

# find_latest_rv_commit <REF> <BUILDER|REVIEWER> -> prints "<SHA> <COMMIT_EPOCH>" or empty
find_latest_rv_commit() {
  _ref="$1"; _r="$2"; _excl="${3:-}"
  set -- "$_ref"
  for _flr_ex in $_excl; do
    if [ -n "$_flr_ex" ] && git rev-parse -q --verify "$_flr_ex" >/dev/null 2>&1; then
      set -- "$@" "^$_flr_ex"
    fi
  done
  for _sha in $(git log -n 40 --format=%H "$@" 2>/dev/null); do
    _subj=$(git log -1 --format=%s "$_sha")
    if is_signal_from_role "$_r" "$_subj"; then
      _body=$(git log -1 --format=%B "$_sha")
      if printf '%s\n' "$_body" | grep -q '^## Rendezvous'; then
        _ce=$(git log -1 --format=%ct "$_sha")
        printf '%s %s' "$_sha" "$_ce"
        return 0
      fi
    fi
  done
  return 0
}

# print_role_rendezvous <REF> <BUILDER|REVIEWER>
print_role_rendezvous() {
  _ref="$1"; _r="$2"
  echo "[$_r]"
  _found=$(find_latest_rv_commit "$_ref" "$_r")
  if [ -z "$_found" ]; then
    echo "  NONE"
    return 0
  fi
  _sha=$(printf '%s' "$_found" | cut -d' ' -f1)
  _ce=$(printf '%s' "$_found" | cut -d' ' -f2)
  _short=$(git rev-parse --short "$_sha")
  _subj=$(git log -1 --format=%s "$_sha")
  _body=$(git log -1 --format=%B "$_sha")
  _mode=$(extract_rv_field "$_body" MODE)
  _eta=$(extract_rv_field "$_body" ETA)
  _next=$(extract_rv_field "$_body" NEXT)
  echo "  COMMIT: $_short ($(epoch_to_iso "$_ce")) $_subj"
  echo "  MODE: ${_mode:-UNSPECIFIED}"
  [ -n "$_eta" ] && echo "  ETA: $_eta"
  [ -n "$_next" ] && echo "  NEXT: $_next"
  _target="${_eta:-$_next}"
  if [ -n "$_target" ]; then
    _te=$(iso_to_epoch "$_target" || true)
    if [ -n "$_te" ]; then
      _grace=$(compute_grace_sec "$_ce" "$_te")
      _dead_ping=$((_te + _grace))
      _dead_stop=$((_te + 2 * _grace))
      _now=$(now_epoch)
      echo "  GRACE_SEC: $_grace"
      if [ "$_now" -ge "$_dead_stop" ]; then
        echo "  OVERDUE: YES (status=OVERDUE_STOP, deadline=$(epoch_to_iso "$_dead_ping"), stop_at=$(epoch_to_iso "$_dead_stop"))"
      elif [ "$_now" -ge "$_dead_ping" ]; then
        echo "  OVERDUE: YES (status=OVERDUE_PING, deadline=$(epoch_to_iso "$_dead_ping"), stop_at=$(epoch_to_iso "$_dead_stop"))"
      else
        echo "  OVERDUE: NO (status=ON_TIME, deadline=$(epoch_to_iso "$_dead_ping"), stop_at=$(epoch_to_iso "$_dead_stop"))"
      fi
    else
      echo "  OVERDUE: UNKNOWN (unparseable timestamp: $_target)"
    fi
  else
    echo "  OVERDUE: NO (no ETA/NEXT)"
  fi
}

# is_peer_watch_signal <builder|reviewer> <SUBJECT> -> exit 0 if this subject should wake <role>
is_peer_watch_signal() {
  _role="$1"; _subj="$2"
  case "$_subj" in
    \[SYNC:HEARTBEAT*) return 1 ;;
  esac
  if [ "$_role" = "builder" ]; then
    is_signal_from_role REVIEWER "$_subj"
  else
    is_signal_from_role BUILDER "$_subj"
  fi
}

# Unified takeover/stall deadline (single source of truth for scan.sh, poll, rendezvous):
#   deadline = max(peer_ETA_or_NEXT + 2*GRACE, last_relevant_signal + DAY 60m / NIGHT 480m)
# stack_effective_signal_base <LEDGER_TIP> <ID> [FALLBACK_BASE_REF]
# stack_effective_signal_excludes <LEDGER_TIP> <ID> [FALLBACK_BASE_REF]
# Prints space-separated git exclusion revisions for downstream order signals ([policy-32]):
# - non-stacked orders: prints FALLBACK_BASE_REF (default origin/$HS_DEFAULT_BRANCH)
# - stacked orders: ALWAYS excludes BOTH current stack_base (from newest [ORDER:STACK_REBASE]
#   or [ORDER:CLAIM]) AND FALLBACK_BASE_REF — even after upstream squash-merges and Mode B
#   STACK_SYNC completes — so upstream READY/PASS commits can never leak into downstream history.
# Fails closed (returns 1) if the required stack_base commit cannot be resolved.
stack_effective_signal_excludes() {
  _sese_tip="$1"
  _sese_id="$2"
  _sese_fb="${3:-origin/$HS_DEFAULT_BRANCH}"
  if [ -z "$_sese_tip" ] || [ -z "$_sese_id" ] || ! git rev-parse -q --verify "$_sese_tip" >/dev/null 2>&1; then
    printf '%s\n' "$_sese_fb"
    return 0
  fi
  _sese_meta=$(stack_claim_meta "$_sese_tip" "$_sese_id")
  if [ -z "$_sese_meta" ]; then
    printf '%s\n' "$_sese_fb"
    return 0
  fi
  _sese_on=$(printf '%s' "$_sese_meta" | cut -f1)
  _sese_base=$(printf '%s' "$_sese_meta" | cut -f2)
  if [ -z "$_sese_on" ] || [ -z "$_sese_base" ]; then
    printf '%s\n' "$_sese_fb"
    return 0
  fi
  if ! git cat-file -e "$_sese_base^{commit}" 2>/dev/null; then
    _sese_up_br=$(order_header_field "$_sese_tip" "$_sese_on" BRANCH)
    if [ -n "$_sese_up_br" ]; then
      git fetch -q origin "+refs/heads/$_sese_up_br:refs/remotes/origin/$_sese_up_br" 2>/dev/null || true
    fi
  fi
  git cat-file -e "$_sese_base^{commit}" 2>/dev/null || return 1
  if [ -n "$_sese_fb" ] && [ "$_sese_fb" != "$_sese_base" ] && git rev-parse -q --verify "$_sese_fb" >/dev/null 2>&1; then
    printf '%s %s\n' "$_sese_base" "$_sese_fb"
  else
    printf '%s\n' "$_sese_base"
  fi
}

# stack_effective_signal_base <LEDGER_TIP> <ID> [FALLBACK_BASE_REF]
# Prints the primary exclusion ref/commit (current stack_base for stacked orders, else FALLBACK_BASE_REF).
stack_effective_signal_base() {
  _sesb_ex=$(stack_effective_signal_excludes "$@") || return 1
  printf '%s\n' "$_sesb_ex" | awk '{print $1}'
}

# Auto PING never extends the deadline.
# Usage: compute_takeover_deadline <BRANCH_REF_OR_EMPTY> <builder|reviewer> [LEDGER_TIP] [ORDER_ID] [BASE_REF] [FALLBACK_IDLE_EPOCH] [FALLBACK_STOP_MIN]
# Prints: <deadline_epoch> <rv_stop_epoch> <sig_epoch> <phase_window_sec> <rv_grace_sec> <rv_ping_epoch> <sig_source>
compute_takeover_deadline() {
  _ctd_ref="$1"
  _ctd_wait="$2"
  _ctd_ltip="${3:-}"
  _ctd_oid="${4:-}"
  _ctd_base="${5:-}"
  _ctd_fb_idle="${6:-}"
  _ctd_fb_stop_min="${7:-}"

  _ctd_phase_win=""
  if [ "$_ctd_wait" = "builder" ]; then
    _ctd_peer_up="BUILDER"
  else
    _ctd_peer_up="REVIEWER"
  fi

  _ctd_rv_stop=0
  _ctd_rv_grace=0
  _ctd_rv_ping=0
  _ctd_sig_excl=""
  _ctd_has_ref=0
  if [ -n "$_ctd_ref" ] && git rev-parse -q --verify "$_ctd_ref" >/dev/null 2>&1; then
    _ctd_has_ref=1
  fi
  # Only resolve stack_base exclusions when downstream branch actually exists ([policy-33]).
  # Missing downstream branch falls straight back to the ledger timestamp.
  if [ "$_ctd_has_ref" = 1 ]; then
    if [ -n "$_ctd_ltip" ] && [ -n "$_ctd_oid" ]; then
      _ctd_fb_ref="${_ctd_base:-origin/$HS_DEFAULT_BRANCH}"
      if _ctd_sb=$(stack_effective_signal_excludes "$_ctd_ltip" "$_ctd_oid" "$_ctd_fb_ref"); then
        _ctd_sig_excl="$_ctd_sb"
      else
        echo "0 0 0 0 0 0 error"
        return 1
      fi
    elif [ -n "$_ctd_base" ] && git rev-parse -q --verify "$_ctd_base" >/dev/null 2>&1; then
      _ctd_sig_excl="$_ctd_base"
    elif git rev-parse -q --verify "origin/$HS_DEFAULT_BRANCH" >/dev/null 2>&1; then
      _ctd_sig_excl="origin/$HS_DEFAULT_BRANCH"
    fi
    _ctd_peer_rv=$(find_latest_rv_commit "$_ctd_ref" "$_ctd_peer_up" "$_ctd_sig_excl" 2>/dev/null || true)
    if [ -n "$_ctd_peer_rv" ]; then
      _ctd_psha=$(printf '%s' "$_ctd_peer_rv" | cut -d' ' -f1)
      _ctd_pce=$(printf '%s' "$_ctd_peer_rv" | cut -d' ' -f2)
      _ctd_pbody=$(git log -1 --format=%B "$_ctd_psha" 2>/dev/null || true)
      _ctd_peta=$(extract_rv_field "$_ctd_pbody" ETA)
      _ctd_pnext=$(extract_rv_field "$_ctd_pbody" NEXT)
      _ctd_ptarget="${_ctd_peta:-$_ctd_pnext}"
      if [ -n "$_ctd_ptarget" ]; then
        _ctd_pte=$(iso_to_epoch "$_ctd_ptarget" || true)
        # Waiting on a Reviewer NEXT (no ETA): add review time after NEXT.
        if [ -n "$_ctd_pte" ] && [ "$_ctd_wait" = "reviewer" ] && [ -z "$_ctd_peta" ]; then
          _ctd_pte=$(( _ctd_pte + HS_REVIEW_MIN * 60 ))
        fi
        if [ -n "$_ctd_pte" ]; then
          _ctd_rv_grace=$(compute_grace_sec "$_ctd_pce" "$_ctd_pte")
          _ctd_rv_ping=$(( _ctd_pte + _ctd_rv_grace ))
          _ctd_rv_stop=$(( _ctd_pte + 2 * _ctd_rv_grace ))
        fi
      fi
    fi
  fi

  _ctd_sig=0
  _ctd_src="none"
  if [ "$_ctd_has_ref" = 1 ]; then
    set -- "$_ctd_ref"
    for _ctd_ex in $_ctd_sig_excl; do
      if [ -n "$_ctd_ex" ] && git rev-parse -q --verify "$_ctd_ex" >/dev/null 2>&1; then
        set -- "$@" "^$_ctd_ex"
      fi
    done
    _ctd_bepoch=$(git log -n 80 --format='%ct %s' "$@" 2>/dev/null | awk -v wait_role="$_ctd_wait" '
      {
        ct=$1 + 0
        sub(/^[0-9]+[[:space:]]+/, "")
        s=$0
        # Auto PING never extends deadlines.
        if (s ~ /^\[SYNC:PING:/) next
        hit=0
        if (wait_role == "reviewer") {
          # Turn handoffs to reviewer + reviewer own pushes (excl. PING)
          if (s ~ /^\[BUILD:READY:[0-9]+\]/ ||
              s ~ /^\[SYNC:(PROPOSE|DECIDE|TALK):BUILDER\]/ ||
              s ~ /^\[REVIEW:/ ||
              s ~ /^\[SYNC:(PROPOSE|DECIDE|TALK|HEARTBEAT):REVIEWER\]/) hit=1
        } else {
          # Turn handoffs to builder + builder own pushes (excl. PING)
          if (s ~ /^\[REVIEW:(FIX:[0-9]+|PASS)\]/ ||
              s ~ /^\[SYNC:(PROPOSE|DECIDE|TALK):REVIEWER\]/ ||
              s ~ /^\[BUILD:/ ||
              s ~ /^\[SYNC:(PROPOSE|DECIDE|TALK|HEARTBEAT):BUILDER\]/ ||
              (s !~ /^\[REVIEW:/ && s !~ /^\[SYNC:[^]]*:REVIEWER\]/)) hit=1
        }
        if (hit && ct > best) best=ct
      }
      END { print best+0 }')
    if [ "${_ctd_bepoch:-0}" -gt "$_ctd_sig" ]; then
      _ctd_sig="$_ctd_bepoch"
      _ctd_src="branch"
    fi
  fi

  if [ -n "$_ctd_ltip" ] && [ -n "$_ctd_oid" ] && git rev-parse -q --verify "$_ctd_ltip" >/dev/null 2>&1; then
    _ctd_lepoch=$(git log --format='%ct %s' "$_ctd_ltip" 2>/dev/null | awk -v id="$_ctd_oid" -v wait_role="$_ctd_wait" '
      {
        ct=$1 + 0
        tag=$2
        oid=$3
        if (("#" oid) != ("#" id)) next
        hit=0
        if (wait_role == "builder" && tag == "[ORDER:CLAIM]") hit=1
        if (wait_role == "reviewer" && tag == "[ORDER:REVIEWER]") hit=1
        if ((tag == "[ORDER:START]" || tag == "[ORDER:TAKEOVER]") && $4 == "role=" wait_role) hit=1
        if (tag == "[ORDER:AMEND]") hit=1
        if (hit && ct > best) best=ct
      }
      END { print best+0 }')
    if [ "${_ctd_lepoch:-0}" -gt "$_ctd_sig" ]; then
      _ctd_sig="$_ctd_lepoch"
      _ctd_src="ledger"
    fi
  fi

  if [ "$_ctd_sig" -eq 0 ] && [ -n "$_ctd_fb_idle" ]; then
    case "$_ctd_fb_idle" in
      ''|*[!0-9]*) ;;
      *)
        _ctd_sig="$_ctd_fb_idle"
        _ctd_src="fallback_idle"
        case "$_ctd_fb_stop_min" in
          ''|*[!0-9]*) ;;
          *) _ctd_phase_win=$(( _ctd_fb_stop_min * 60 )) ;;
        esac
        ;;
    esac
  fi

  # [177-7]: choose DAY (60m) vs NIGHT (480m) from the signal timestamp, not "now".
  if [ -z "$_ctd_phase_win" ]; then
    if [ "$_ctd_sig" -gt 0 ]; then
      _ctd_sig_phase=$(schedule_phase "$_ctd_sig")
    else
      _ctd_sig_phase=$(schedule_phase)
    fi
    if [ "$_ctd_sig_phase" = NIGHT ]; then _ctd_phase_win=28800; else _ctd_phase_win=3600; fi
  fi

  _ctd_sig_stop=0
  if [ "$_ctd_sig" -gt 0 ]; then
    _ctd_sig_stop=$(( _ctd_sig + _ctd_phase_win ))
  fi
  _ctd_deadline="$_ctd_rv_stop"
  if [ "$_ctd_sig_stop" -gt "$_ctd_deadline" ]; then
    _ctd_deadline="$_ctd_sig_stop"
  fi
  printf '%s %s %s %s %s %s %s\n' "$_ctd_deadline" "$_ctd_rv_stop" "$_ctd_sig" "$_ctd_phase_win" "$_ctd_rv_grace" "$_ctd_rv_ping" "$_ctd_src"
}

# takeover_progress_sig <REF_OR_EMPTY> <builder|reviewer> -> newest substantive progress SHA or "none"
takeover_progress_sig() {
  _tps_ref="$1"; _tps_role="$2"
  if [ -z "$_tps_ref" ] || ! git rev-parse -q --verify "$_tps_ref" >/dev/null 2>&1; then
    echo "none"
    return 0
  fi
  _tps_sha=$(git log -n 100 --format='%H %s' "$_tps_ref" 2>/dev/null | awk -v role="$_tps_role" '
    {
      sha=$1
      sub(/^[0-9a-f]+[[:space:]]+/, "")
      if (role == "builder" && $0 ~ /^\[BUILD:READY:[0-9]+\]/) { print sha; exit }
      if (role == "reviewer" && $0 ~ /^\[REVIEW:(PASS|FIX:[0-9]+|ESCALATE)\]/) { print sha; exit }
    }')
  echo "${_tps_sha:-none}"
}

# latest_block_kind <LEDGER_TIP> <ID> -> decision | stalled | (empty if plain/none)
latest_block_kind() {
  _lbk_tip="$1"; _lbk_id="$2"
  _lbk_sha=$(git log --format='%H %s' "$_lbk_tip" 2>/dev/null | awk -v id="$_lbk_id" '
    $2=="[ORDER:BLOCKED]" && ("#" $3)==("#" id) { print $1; exit }')
  [ -n "$_lbk_sha" ] || return 0
  git show -s --format=%B "$_lbk_sha" 2>/dev/null | sed -n 's/^KIND:[[:space:]]*//p' | head -n 1
}

# resolve_wait_role <BRANCH_REF_OR_EMPTY> <ID> <LEDGER_TIP> [BASE_REF]
# Prints: builder | reviewer | owner (single source of truth for scan.sh and HS_FACTORY=1 takeovers).
resolve_wait_role() {
  _rwr_ref="$1"; _rwr_id="$2"; _rwr_tip="$3"; _rwr_base="${4:-}"
  _rwr_amend=""
  if [ -n "$_rwr_tip" ] && [ -n "$_rwr_id" ] && git rev-parse -q --verify "$_rwr_tip" >/dev/null 2>&1; then
    _rwr_amend=$(amend_heads "$_rwr_tip" "$_rwr_id" | head -n 1)
  fi
  _rwr_sig=""
  if [ -n "$_rwr_ref" ] && git rev-parse -q --verify "$_rwr_ref" >/dev/null 2>&1; then
    _rwr_sig_excl=""
    if [ -n "$_rwr_tip" ] && [ -n "$_rwr_id" ]; then
      _rwr_fb_ref="${_rwr_base:-origin/$HS_DEFAULT_BRANCH}"
      if _rwr_sb=$(stack_effective_signal_excludes "$_rwr_tip" "$_rwr_id" "$_rwr_fb_ref"); then
        _rwr_sig_excl="$_rwr_sb"
      else
        echo "owner"
        return 0
      fi
    elif [ -n "$_rwr_base" ] && git rev-parse -q --verify "$_rwr_base" >/dev/null 2>&1; then
      _rwr_sig_excl="$_rwr_base"
    elif git rev-parse -q --verify "origin/$HS_DEFAULT_BRANCH" >/dev/null 2>&1; then
      _rwr_sig_excl="origin/$HS_DEFAULT_BRANCH"
    fi
    set -- "$_rwr_ref"
    for _rwr_ex in $_rwr_sig_excl; do
      if [ -n "$_rwr_ex" ] && git rev-parse -q --verify "$_rwr_ex" >/dev/null 2>&1; then
        set -- "$@" "^$_rwr_ex"
      fi
    done
    _rwr_sig=$(git log --format='%H %s' "$@" 2>/dev/null | grep -Ev '^[0-9a-f]+ \[SYNC:(PING|HEARTBEAT)' | grep -m1 -E '^[0-9a-f]+ (\[(BUILD|REVIEW|SYNC):|\[STACK:SYNC\])' || true)
    if [ -n "$_rwr_sig" ]; then
      case "$_rwr_amend" in
        ''|none) ;;
        *)
          _rwr_ssha="${_rwr_sig%% *}"
          if [ "$_rwr_amend" = "$_rwr_ssha" ] || ! git merge-base --is-ancestor "$_rwr_amend" "$_rwr_ssha" 2>/dev/null; then
            _rwr_sig=""
          fi ;;
      esac
    fi
  fi
  case "${_rwr_sig#* }" in
    '[BUILD:READY:'*|'[SYNC:PROPOSE:BUILDER]'*|'[SYNC:DECIDE:BUILDER]'*|'[SYNC:TALK:BUILDER]'*)
      echo "reviewer" ;;
    '[REVIEW:FIX:'*|'[SYNC:PROPOSE:REVIEWER]'*|'[SYNC:DECIDE:REVIEWER]'*|'[SYNC:TALK:REVIEWER]'*)
      echo "builder" ;;
    '[STACK:SYNC]'*)
      _rwr_ss_sha="${_rwr_sig%% *}"
      _rwr_ss_carry=""
      if [ -n "$_rwr_tip" ] && [ -n "$_rwr_id" ] && git rev-parse -q --verify "$_rwr_tip" >/dev/null 2>&1; then
        _rwr_ss_carry=$(git log --format='%s' "$_rwr_tip" 2>/dev/null | awk -v id="$_rwr_id" -v h="$_rwr_ss_sha" '
          $1=="[ORDER:STACK_SYNC]" && $2==id && index($0, "head=" h)>0 {
            if (index($0, "carryover=true")>0) { print "true"; exit }
            print "false"; exit
          }')
      fi
      if [ "$_rwr_ss_carry" = "true" ]; then
        _rwr_ss_p1=$(git show -s --format='%P' "$_rwr_ss_sha" 2>/dev/null | awk '{print $1}')
        _rwr_ss_p1_subj=""
        [ -n "$_rwr_ss_p1" ] && _rwr_ss_p1_subj=$(git log -1 --format=%s "$_rwr_ss_p1" 2>/dev/null || true)
        case "$_rwr_ss_p1_subj" in
          \[REVIEW:PASS\]*)
            _rwr_mp=""
            if [ -n "$_rwr_tip" ] && [ -n "$_rwr_id" ] && git cat-file -e "$_rwr_tip:orders/$_rwr_id.md" 2>/dev/null; then
              _rwr_mp=$(order_header_field "$_rwr_tip" "$_rwr_id" MERGE_POLICY)
            fi
            if [ "$_rwr_mp" = "AUTO_AFTER_PASS" ] && ! git log -1 --format=%B "$_rwr_ss_p1" 2>/dev/null | grep -Eq '^MERGE:[[:space:]]*HOLD[[:space:]]*$'; then
              echo "builder"
            else
              echo "owner"
            fi ;;
          *)
            echo "builder" ;;
        esac
      else
        echo "builder"
      fi ;;
    '[REVIEW:PASS]'*|'[BUILD:MINOR_FIX]'*)
      _rwr_mp=""
      if [ -n "$_rwr_tip" ] && [ -n "$_rwr_id" ] && git cat-file -e "$_rwr_tip:orders/$_rwr_id.md" 2>/dev/null; then
        _rwr_mp=$(order_header_field "$_rwr_tip" "$_rwr_id" MERGE_POLICY)
      fi
      if [ "$_rwr_mp" = "AUTO_AFTER_PASS" ] && ! git log -1 --format=%B "${_rwr_sig%% *}" 2>/dev/null | grep -Eq '^MERGE:[[:space:]]*HOLD[[:space:]]*$'; then
        echo "builder"
      else
        echo "owner"
      fi ;;
    '[BUILD:ABORT]'*|'[REVIEW:ESCALATE]'*)
      echo "owner" ;;
    *)
      echo "builder" ;;
  esac
}

# takeover_zero_progress_streak <LEDGER_TIP> <ID> <builder|reviewer> <CURRENT_PROGRESS_SIG>
# Counts consecutive prior takeovers that share CURRENT_PROGRESS_SIG (0 if none or progress occurred).
# [177-3]: resets on an owner-confirmed [ORDER:AMEND] (excluding self-serve --test-scope / --auto-scope).
takeover_zero_progress_streak() {
  _tz_tip="$1"; _tz_id="$2"; _tz_role="$3"; _tz_cur="$4"
  git log --format='%H%x1f%ct%x1f%s%x1f%b%x1e' "$_tz_tip" 2>/dev/null | awk -v RS="$(printf '\036')" -v FS="$(printf '\037')" \
    -v id="$_tz_id" -v role="$_tz_role" -v cur="$_tz_cur" '
    {
      sha=$1; gsub(/^[ \t\r\n]+/, "", sha)
      subj=$3; body=$4
      split(subj, tok, /[[:space:]]+/)
      if (("#" tok[2]) != ("#" id)) next
      if (tok[1] == "[ORDER:AMEND]") {
        amode=""
        n=split(body, bl, "\n")
        for (i=1; i<=n; i++) {
          line=bl[i]; sub(/\r$/, "", line)
          if (line ~ /^amend_mode=/) { amode=substr(line, 12); break }
        }
        if (amode == "owner" || (amode == "" && subj !~ / confirm=(test-scope|auto-scope):/)) exit
        next
      }
      if (tok[1] != "[ORDER:TAKEOVER]") next
      if (tok[3] != ("role=" role)) next
      psig=""
      n=split(body, bl, "\n")
      for (i=1; i<=n; i++) {
        line=bl[i]; sub(/\r$/, "", line)
        if (line ~ /^progress_sig=/) { psig=substr(line, 14); break }
      }
      if (psig == "") psig="legacy-unknown"
      if (psig == cur) streak++; else exit
    }
    END { print streak+0 }'
}

# ready_delta_check <BASE_REF> <PREV_READY_SHA> <CUR_SHA>
# Prints "DELTA: ZERO" when the code diff relative to merge-base(BASE) is unchanged
# (ignoring commits brought in by syncing BASE), else "DELTA: NON_EMPTY".
ready_delta_check() {
  _rdc_base="$1"; _rdc_prev="$2"; _rdc_cur="$3"
  if git diff --quiet "$_rdc_prev" "$_rdc_cur" 2>/dev/null; then
    echo "DELTA: ZERO"
    return 0
  fi
  if [ -n "$_rdc_base" ] && git rev-parse -q --verify "$_rdc_base" >/dev/null 2>&1; then
    _rdc_mb1=$(git merge-base "$_rdc_prev" "$_rdc_base" 2>/dev/null || true)
    _rdc_mb2=$(git merge-base "$_rdc_cur" "$_rdc_base" 2>/dev/null || true)
    if [ -n "$_rdc_mb1" ] && [ -n "$_rdc_mb2" ]; then
      _rdc_p1=$(git diff --no-ext-diff --no-color "$_rdc_mb1" "$_rdc_prev" 2>/dev/null | git patch-id --stable 2>/dev/null | awk '{print $1}')
      _rdc_p2=$(git diff --no-ext-diff --no-color "$_rdc_mb2" "$_rdc_cur" 2>/dev/null | git patch-id --stable 2>/dev/null | awk '{print $1}')
      if [ "${_rdc_p1:-empty}" = "${_rdc_p2:-empty}" ]; then
        echo "DELTA: ZERO"
        return 0
      fi
    fi
  fi
  echo "DELTA: NON_EMPTY"
}


# ---------------------------------------------------------------------------
# Work-order queue: a ledger branch (default `work-orders`) whose tree holds
# orders/<ID>.md and whose commit subjects record state:
#   [ORDER:NEW] <ID> <title> | [ORDER:CLAIM] <ID> | [ORDER:REVIEWER] <ID>
#   [ORDER:START|RELEASE] <ID> role=<role> agent=<client> claim=<SHA>
#   [ORDER:TAKEOVER] <ID> role=<role> agent=<client> from=<old> prev=<SHA> reason=<text>
#   [ORDER:DONE] <ID> ...    | [ORDER:BLOCKED] <ID> ... | [ORDER:CANCEL] <ID> ...
#   [ORDER:CANCEL] <ID> replaced-by=<NEW_ID> by=<client|owner> confirm=<text>
#   [ORDER:AMEND] <ID> agent=<client> state=<NEW|CLAIMED> head=<SHA|none> confirm=<text>
#     (state = restored state, head = remote branch tip when amended. Older scripts
#      ignore AMEND, so an amended order still reads as BLOCKED there.)
# Every write is pushed with a lease on the ledger tip, so two agents can never
# claim the same order. The branch is a queue, never a code branch.
# ---------------------------------------------------------------------------
ORDER_LEDGER="${WORK_ORDER_BRANCH:-work-orders}"
HS_AGENT="${HS_AGENT:-}"

sanitize_ledger_text() {
  _max="${2:-160}"
  {
    printf '%s' "$1" | tr '\r\n\t' '   ' | tr -d '\000-\037\177'
    printf '\n'
  } | sed -E "s/^[[:space:]]+//; s/[[:space:]]+$//; s/[[:space:]]+/ /g; s/^(.{0,${_max}}).*/\1/; s/[[:space:]]+$//"
}

# Owner text is stored verbatim on one line, so reject bad input instead of rewriting it.
require_ledger_line() {
  [ -n "$(printf '%s' "$2" | sed 's/　//g; s/[[:space:]]//g')" ] || order_conflict "$1 required"
  if [ "$(printf '%s' "$2" | LC_ALL=C tr -cd '\001-\037\177' | wc -c)" -ne 0 ] ||
     printf '%s\n' "$2" | LC_ALL=C grep -q "$(printf '\342\200[\250\251]')"; then
    order_conflict "$1 must be a single line without control characters"
  fi
  [ "$(printf '%s' "$2" | wc -c)" -le "$3" ] || order_conflict "$1 too long (max $3 bytes)"
}

# Only the header is authoritative. Do not parse examples from the two briefs.
LEGACY_MERGE_CUTOFF_ID="${_CFG_LEGACY_MERGE_CUTOFF_ID:-0}"

# Single shared placeholder rule used by both validate_assignment and is_placeholder_value.
PLACEHOLDER_AWK='
function is_placeholder(v,    t, l) {
  t=v; sub(/^[[:space:]]+/, "", t); sub(/[[:space:]]+$/, "", t)
  if (t=="") return 1
  l=tolower(t)
  if (l ~ /^(tbd|todo|n\/a|na|none|null|unknown|pending|unconfirmed|unset|-|--|\?)$/) return 1
  if (l ~ /^(tbd|todo|pending)[:\/ -]/) return 1
  return 0
}'

is_placeholder_value() {
  awk -v v="$1" "$PLACEHOLDER_AWK"' BEGIN { exit (is_placeholder(v) ? 0 : 1) }'
}

# Strict header parsing: reject CR anywhere in header and trailing whitespace on policy/non-empty keys.
order_header_is_strict() {
  git show "$1:orders/$2.md" 2>/dev/null | awk '
    {
      if (index($0, "\r") > 0) exit 1
    }
    /^## / { exit }
    /^[A-Z_]+:|^BATCH-WO:/ {
      key=$0; sub(/:.*/, "", key)
      val=$0; sub(/^[^:]*:[[:space:]]*/, "", val)
      if (key == "AFTER") {
        if (val != "" && val ~ /[[:space:]]$/) exit 1
      } else {
        if ($0 ~ /[[:space:]]$/) exit 1
      }
      if (++seen[key] > 1) exit 1
    }'
}

order_header_field() {
  git show "$1:orders/$2.md" 2>/dev/null | awk -v k="$3" '
    /^## / { exit }
    {
      if (index($0, k ":") == 1) {
        print substr($0, length(k)+2)
        exit
      }
    }' | sed -E 's/^[[:space:]]+//'
}

is_new_merge_policy_id() {
  printf '%s\n' "$1" | grep -Eq '^[1-9][0-9]*$' && [ "$1" -gt "$LEGACY_MERGE_CUTOFF_ID" ]
}

# Config-backed path & scope policy helpers (single source of truth: core/config-loader.mjs).
is_trust_root_path() {
  hs_cfg check-path trust-root "$1"
}

is_protected_path() {
  hs_cfg check-path protected "$1"
}

is_forced_r3_path() {
  hs_cfg check-path forced-r3 "$1"
}

is_non_delegable_path() {
  hs_cfg check-path non-delegable "$1"
}

write_scope_entry_forbidden_for_auto() {
  hs_cfg check-path auto-scope-forbidden "$1"
}

write_scope_valid_for_auto() {
  _ws_raw="$1"
  _ws_require_nonempty="${2:-0}"
  if [ "$_ws_require_nonempty" = 1 ]; then
    hs_cfg check-scope auto-valid "$_ws_raw" --require-nonempty
  else
    hs_cfg check-scope auto-valid "$_ws_raw"
  fi
}

write_scope_has_trust_root() {
  hs_cfg check-scope has-trust-root "$1"
}

order_touches_protected() {
  [ -n "$1" ] || return 1
  hs_cfg check-scope touches-protected "$1"
}

write_scope_hits_forced_r3() {
  [ -n "$1" ] || return 1
  hs_cfg check-scope has-forced-r3 "$1"
}

diff_hits_forced_r3() {
  [ -n "$1" ] || return 1
  printf '%s\n' "$1" | hs_cfg check-paths forced-r3
}

# Shared awk glob-to-regex helper (safe against regex metacharacters and shell eval).
GLOB_AWK='
function glob_to_re(g,    re, n, i, c) {
  re="^"
  n=length(g)
  for (i=1; i<=n; i++) {
    c=substr(g, i, 1)
    if (c=="*") {
      if (substr(g, i+1, 1)=="*") {
        if (substr(g, i+2, 1)=="/") {
          re=re "(.+/)?"
          i+=2
        } else {
          re=re ".*"
          i+=1
        }
      } else {
        re=re "[^/]*"
      }
    } else if (c=="?") {
      re=re "[^/]"
    } else if (index(".+()[]{}^$|\\", c) > 0) {
      re=re "\\" c
    } else {
      re=re c
    }
  }
  return re "$"
}'

path_matches_scope_pattern() {
  HS_GLOB_PATH="$1" HS_GLOB_PAT="$2" awk "$GLOB_AWK"'
    BEGIN { exit (ENVIRON["HS_GLOB_PATH"] ~ glob_to_re(ENVIRON["HS_GLOB_PAT"]) ? 0 : 1) }'
}

# ---------------------------------------------------------------------------
# Single-client self-review & backfill audit
# ---------------------------------------------------------------------------
# Accumulates seconds falling inside configured DAY phase between START and END.
# Uses Node Intl.DateTimeFormat for DST-safe local time in $HS_TZ (minute precision).
day_seconds_between() {
  _zds_start="$1"
  _zds_end="$2"
  case "$_zds_start:$_zds_end" in :*|*:|*[!0-9:]*) echo 0; return 0 ;; esac
  if [ "$_zds_end" -le "$_zds_start" ]; then echo 0; return 0; fi
  # Over 24h elapsed guarantees well past 3600s of DAY time under normal schedules.
  if [ $(( _zds_end - _zds_start )) -ge 86400 ]; then echo 57600; return 0; fi
  HS_TZ="$HS_TZ" HS_NIGHT_START="$HS_NIGHT_START" HS_NIGHT_END="$HS_NIGHT_END" node -e '
    const start = Number(process.argv[1]);
    const end = Number(process.argv[2]);
    const fmt = new Intl.DateTimeFormat("en-GB", { timeZone: process.env.HS_TZ || "UTC", hour: "2-digit", minute: "2-digit", hour12: false });
    const ns = Number(process.env.HS_NIGHT_START || "0100");
    const ne = Number(process.env.HS_NIGHT_END || "0900");
    const toMin = v => Math.floor(v / 100) * 60 + (v % 100);
    const nsM = toMin(ns), neM = toMin(ne);
    const isDay = (ep) => {
      if (process.env.HS_PHASE === "DAY") return true;
      if (process.env.HS_PHASE === "NIGHT") return false;
      const parts = fmt.formatToParts(new Date(ep * 1000));
      let h = Number(parts.find(p => p.type === "hour").value);
      const m = Number(parts.find(p => p.type === "minute").value);
      if (h === 24) h = 0;
      const cur = h * 60 + m;
      if (nsM < neM) return !(cur >= nsM && cur < neM);
      return !(cur >= nsM || cur < neM);
    };
    let acc = 0;
    for (let t = start; t < end; t += 60) {
      const step = Math.min(60, end - t);
      if (isDay(t)) acc += step;
    }
    console.log(acc);
  ' "$_zds_start" "$_zds_end"
}

# Returns the UTC epoch when TARGET_DAY_SEC of DAY time in $HS_TZ has accumulated after START.
add_day_seconds() {
  _zad_start="$1"
  _zad_need="${2:-3600}"
  HS_TZ="$HS_TZ" HS_NIGHT_START="$HS_NIGHT_START" HS_NIGHT_END="$HS_NIGHT_END" node -e '
    const start = Number(process.argv[1]);
    const need = Number(process.argv[2]);
    const fmt = new Intl.DateTimeFormat("en-GB", { timeZone: process.env.HS_TZ || "UTC", hour: "2-digit", minute: "2-digit", hour12: false });
    const ns = Number(process.env.HS_NIGHT_START || "0100");
    const ne = Number(process.env.HS_NIGHT_END || "0900");
    const toMin = v => Math.floor(v / 100) * 60 + (v % 100);
    const nsM = toMin(ns), neM = toMin(ne);
    const isDay = (ep) => {
      if (process.env.HS_PHASE === "DAY") return true;
      if (process.env.HS_PHASE === "NIGHT") return false;
      const parts = fmt.formatToParts(new Date(ep * 1000));
      let h = Number(parts.find(p => p.type === "hour").value);
      const m = Number(parts.find(p => p.type === "minute").value);
      if (h === 24) h = 0;
      const cur = h * 60 + m;
      if (nsM < neM) return !(cur >= nsM && cur < neM);
      return !(cur >= nsM || cur < neM);
    };
    let acc = 0;
    let t = start;
    const limit = start + 86400 * 3;
    while (acc < need && t < limit) {
      if (isDay(t)) acc += 60;
      t += 60;
    }
    console.log(t);
  ' "$_zad_start" "$_zad_need"
}

# Prints "is_self<TAB>alt_model<TAB>builder_model<TAB>owner_only_client" for a reviewer claim commit SHA.
self_review_take_info() {
  _srt_claim="$1"
  [ -n "$_srt_claim" ] || { printf '0\t\t\t\n'; return 0; }
  git show -s --format=%B "$_srt_claim" 2>/dev/null | awk '
    BEGIN { sr="0"; am=""; bm=""; ooc="" }
    {
      line=$0; sub(/\r$/, "", line)
      if (line=="self_review=true") sr="1"
      else if (line ~ /^self_review_alt_model=/) { am=substr(line, 23) }
      else if (line ~ /^self_review_builder_model=/) { bm=substr(line, 27) }
      else if (line ~ /^owner_only_client=/) { ooc=substr(line, 19) }
    }
    END { printf "%s\t%s\t%s\t%s\n", sr, am, bm, ooc }'
}

normalize_model_name() {
  printf '%s' "${1:-}" | tr '[:upper:]' '[:lower:]' | sed -E 's/^[[:space:]]+//; s/[[:space:]]+$//; s/[[:space:]]+/ /g'
}

# Returns 0 if a ledger event granted owner-only-client wait bypass for <ID> and <AGENT> ([policy-7]).
owner_only_client_active() {
  _ooc_tip="$1"; _ooc_id="$2"; _ooc_agent="$3"
  [ -n "$_ooc_tip" ] || return 1
  git log --format='%s%x1f%b%x1e' "$_ooc_tip" 2>/dev/null | awk -v RS="$(printf '\036')" -v FS="$(printf '\037')" -v id="$_ooc_id" -v ag="$_ooc_agent" '
    BEGIN { found=-1 }
    {
      subj=$1; sub(/^[ \t\n\r]+/, "", subj); body=$2
      if (subj !~ /^\[ORDER:ONLY_CLIENT\]/) next
      match_scope=0; match_client=0; is_clear=0
      m=split(body, bl, "\n")
      for (i=1; i<=m; i++) {
        ln=bl[i]; sub(/\r$/, "", ln)
        if (ln=="scope=all" || ln=="order=" id) match_scope=1
        else if (ln=="action=clear") is_clear=1
        else if (ag=="" || ln=="client=" ag) match_client=1
      }
      if (match_scope) {
        if (is_clear) { found=0; exit }
        if (match_client) { found=1; exit }
      }
    }
    END { exit (found==1 ? 0 : 1) }'
}

# Evaluates whether <ID> is eligible for single-client self-review right now.
# Args: <TIP> <ID> <BRANCH> [BASE] [AGENT] [EXPLICIT_OWNER_QUOTE]
# Outputs key-value lines: SELF_REVIEW_ELIGIBLE, REASON, WAIT_START_EPOCH, DAY_ELAPSED_SEC, DEADLINE_EPOCH, PHASE.
self_review_eval() {
  _sre_tip="$1"; _sre_id="$2"; _sre_br="$3"; _sre_base="${4:-main}"; _sre_agent="${5:-}"; _sre_quote="${6:-}"
  _sre_now=$(now_epoch)
  _sre_phase=$(schedule_phase "$_sre_now")
  _sre_policy=$(order_header_field "$_sre_tip" "$_sre_id" MERGE_POLICY)
  _sre_scope=$(order_header_field "$_sre_tip" "$_sre_id" WRITE_SCOPE)
  _sre_risk=$(order_header_field "$_sre_tip" "$_sre_id" RISK)
  _sre_wf=$(order_header_field "$_sre_tip" "$_sre_id" WORKFLOW)
  if [ "$_sre_policy" = "HUMAN_APPROVAL" ] || order_touches_protected "$_sre_scope"; then
    printf 'SELF_REVIEW_ELIGIBLE: NO\nREASON: protected-or-human-approval\nPHASE: %s\n' "$_sre_phase"
    return 0
  fi
  _sre_br_ref=""
  if [ -n "$_sre_br" ] && [ "$_sre_br" != "none" ] && git rev-parse --verify -q "origin/$_sre_br" >/dev/null 2>&1; then
    _sre_br_ref="origin/$_sre_br"
  fi
  _sre_base_ref=""
  if [ -n "$_sre_base" ] && git rev-parse --verify -q "origin/$_sre_base" >/dev/null 2>&1; then
    _sre_base_ref="origin/$_sre_base"
  fi
  if command -v order_is_stacked_waiting >/dev/null 2>&1 && order_is_stacked_waiting "$_sre_tip" "$_sre_id" "$_sre_br_ref" >/dev/null 2>&1; then
    printf 'SELF_REVIEW_ELIGIBLE: NO\nREASON: stacked-waiting-upstream\nPHASE: %s\n' "$_sre_phase"
    return 0
  fi
  _sre_rrec=$(role_record "$_sre_tip" "$_sre_id" reviewer)
  _sre_sig_excl=""
  if [ -n "$_sre_br_ref" ]; then
    if ! _sre_sig_excl=$(stack_effective_signal_excludes "$_sre_tip" "$_sre_id" "${_sre_base_ref:-origin/$HS_DEFAULT_BRANCH}"); then
      printf 'SELF_REVIEW_ELIGIBLE: NO\nREASON: stack-base-unavailable\nPHASE: %s\n' "$_sre_phase"
      return 0
    fi
  fi
  _sre_wait_start=""
  if [ -z "$_sre_rrec" ]; then
    if [ -n "$_sre_br_ref" ]; then
      _sre_amend=$(amend_heads "$_sre_tip" "$_sre_id" | head -n 1)
      set -- "$_sre_br_ref"
      for _sre_ex in $_sre_sig_excl; do
        if [ -n "$_sre_ex" ] && git rev-parse -q --verify "$_sre_ex" >/dev/null 2>&1; then
          set -- "$@" "^$_sre_ex"
        fi
      done
      _sre_ready_sha=$(git log --format='%H %s' "$@" 2>/dev/null | grep -m1 -E '^[0-9a-f]+ \[BUILD:READY:[0-9]+\]' | awk '{print $1}')
      if [ -z "$_sre_ready_sha" ]; then
        printf 'SELF_REVIEW_ELIGIBLE: NO\nREASON: no-ready-signal\nPHASE: %s\n' "$_sre_phase"
        return 0
      fi
      if [ -n "$_sre_amend" ] && [ "$_sre_amend" != "none" ]; then
        if [ "$_sre_amend" = "$_sre_ready_sha" ] || ! git merge-base --is-ancestor "$_sre_amend" "$_sre_ready_sha" 2>/dev/null; then
          printf 'SELF_REVIEW_ELIGIBLE: NO\nREASON: ready-predates-amend\nPHASE: %s\n' "$_sre_phase"
          return 0
        fi
      fi
      _sre_wait_start=$(git show -s --format=%ct "$_sre_ready_sha" 2>/dev/null || true)
    else
      printf 'SELF_REVIEW_ELIGIBLE: NO\nREASON: no-branch\nPHASE: %s\n' "$_sre_phase"
      return 0
    fi
  else
    # Claimed reviewer takeover requires turn to actually wait on reviewer AND an active non-voided READY ([policy-22]).
    if [ -z "$_sre_br_ref" ]; then
      printf 'SELF_REVIEW_ELIGIBLE: NO\nREASON: no-branch\nPHASE: %s\n' "$_sre_phase"
      return 0
    fi
    _sre_wr=$(resolve_wait_role "$_sre_br_ref" "$_sre_id" "$_sre_tip" "$_sre_base_ref")
    if [ "$_sre_wr" != "reviewer" ]; then
      printf 'SELF_REVIEW_ELIGIBLE: NO\nREASON: wait-role-not-reviewer (%s)\nPHASE: %s\n' "$_sre_wr" "$_sre_phase"
      return 0
    fi
    _sre_amend=$(amend_heads "$_sre_tip" "$_sre_id" | head -n 1)
    set -- "$_sre_br_ref"
    for _sre_ex in $_sre_sig_excl; do
      if [ -n "$_sre_ex" ] && git rev-parse -q --verify "$_sre_ex" >/dev/null 2>&1; then
        set -- "$@" "^$_sre_ex"
      fi
    done
    _sre_ready_sha=$(git log --format='%H %s' "$@" 2>/dev/null | grep -m1 -E '^[0-9a-f]+ \[BUILD:READY:[0-9]+\]' | awk '{print $1}')
    if [ -z "$_sre_ready_sha" ]; then
      printf 'SELF_REVIEW_ELIGIBLE: NO\nREASON: no-ready-signal\nPHASE: %s\n' "$_sre_phase"
      return 0
    fi
    if [ -n "$_sre_amend" ] && [ "$_sre_amend" != "none" ]; then
      if [ "$_sre_amend" = "$_sre_ready_sha" ] || ! git merge-base --is-ancestor "$_sre_amend" "$_sre_ready_sha" 2>/dev/null; then
        printf 'SELF_REVIEW_ELIGIBLE: NO\nREASON: ready-predates-amend\nPHASE: %s\n' "$_sre_phase"
        return 0
      fi
    fi
    # compute_takeover_deadline <BRANCH_REF_OR_EMPTY> <builder|reviewer> [LEDGER_TIP] [ORDER_ID] [BASE_REF] ([policy-6])
    _sre_td=$(compute_takeover_deadline "$_sre_br_ref" reviewer "$_sre_tip" "$_sre_id" "$_sre_base_ref") || {
      printf 'SELF_REVIEW_ELIGIBLE: NO\nREASON: stack-base-unavailable\nPHASE: %s\n' "$_sre_phase"
      return 0
    }
    _sre_dl=$(printf '%s' "$_sre_td" | awk '{print $1}')
    if [ "${_sre_dl:-0}" -le 0 ] || [ "$_sre_now" -lt "$_sre_dl" ]; then
      printf 'SELF_REVIEW_ELIGIBLE: NO\nREASON: reviewer-not-stalled\nDEADLINE_EPOCH: %s\nPHASE: %s\n' "${_sre_dl:-none}" "$_sre_phase"
      return 0
    fi
    _sre_wait_start="$_sre_dl"
  fi
  [ -n "$_sre_wait_start" ] || { printf 'SELF_REVIEW_ELIGIBLE: NO\nREASON: unknown-wait-start\nPHASE: %s\n' "$_sre_phase"; return 0; }
  _sre_owner_skip=0
  # Only honor ledger [ORDER:ONLY_CLIENT] or an explicit non-placeholder owner quote (never bare env var) ([policy-7]).
  if owner_only_client_active "$_sre_tip" "$_sre_id" "$_sre_agent"; then
    _sre_owner_skip=1
  elif [ -n "$_sre_quote" ] && ! is_placeholder_value "$_sre_quote"; then
    _sre_owner_skip=1
  fi
  _sre_day_elapsed=$(day_seconds_between "$_sre_wait_start" "$_sre_now")
  _sre_deadline=$(add_day_seconds "$_sre_wait_start" 3600)
  if [ "$_sre_owner_skip" = 1 ]; then
    printf 'SELF_REVIEW_ELIGIBLE: YES\nREASON: owner-only-client\nWAIT_START_EPOCH: %s\nDAY_ELAPSED_SEC: %s\nDEADLINE_EPOCH: %s\nPHASE: %s\n' \
      "$_sre_wait_start" "$_sre_day_elapsed" "$_sre_deadline" "$_sre_phase"
    return 0
  fi
  if [ "$_sre_risk" = "R3" ] || [ "$_sre_wf" = "CRITICAL" ]; then
    if [ "${HS_SINGLE_VENDOR_R3_PREAUTH:-0}" != "1" ]; then
      printf 'SELF_REVIEW_ELIGIBLE: NO\nREASON: r3-requires-explicit-preauthorization\nWAIT_START_EPOCH: %s\nDAY_ELAPSED_SEC: %s\nDEADLINE_EPOCH: %s\nPHASE: %s\n' \
        "$_sre_wait_start" "$_sre_day_elapsed" "$_sre_deadline" "$_sre_phase"
      return 0
    fi
  fi
  if [ "$_sre_phase" = "NIGHT" ]; then
    printf 'SELF_REVIEW_ELIGIBLE: NO\nREASON: night-phase\nWAIT_START_EPOCH: %s\nDAY_ELAPSED_SEC: %s\nDEADLINE_EPOCH: %s\nPHASE: %s\n' \
      "$_sre_wait_start" "$_sre_day_elapsed" "$_sre_deadline" "$_sre_phase"
    return 0
  fi
  if [ "$_sre_day_elapsed" -ge 3600 ]; then
    printf 'SELF_REVIEW_ELIGIBLE: YES\nREASON: day-wait-exceeded\nWAIT_START_EPOCH: %s\nDAY_ELAPSED_SEC: %s\nDEADLINE_EPOCH: %s\nPHASE: %s\n' \
      "$_sre_wait_start" "$_sre_day_elapsed" "$_sre_deadline" "$_sre_phase"
  else
    printf 'SELF_REVIEW_ELIGIBLE: NO\nREASON: waiting-day-60m\nWAIT_START_EPOCH: %s\nDAY_ELAPSED_SEC: %s\nDEADLINE_EPOCH: %s\nPHASE: %s\n' \
      "$_sre_wait_start" "$_sre_day_elapsed" "$_sre_deadline" "$_sre_phase"
  fi
}

# Lists self-review backfill state across the ledger ([policy-8]).
# Only counts orders that actually MERGED (state == DONE) via self-review (not unmerged, cancelled, or replaced by cross-client reviewer).
# Blocked backfills ONLY clear once a distinct fix_order merges AFTER the blocked record (never by overwriting with pass).
# Output lines:
#   UNBACKFILLED\t<ID>\t<RISK>\t<AGENT>\t<CLAIM_SHA>
#   BLOCKED_BACKFILL\t<ID>\t<RISK>\t<FIX_ORDER>\t<NOTE>
self_review_backfill_rows() {
  _sbr_tip="$1"
  [ -n "$_sbr_tip" ] || return 0
  _sbr_risks=$(order_ids "$_sbr_tip" | while read -r _sid; do
    printf '%s=%s\n' "$_sid" "$(order_header_field "$_sbr_tip" "$_sid" RISK)"
  done)
  git log --reverse --format='%H%x1f%s%x1f%b%x1e' "$_sbr_tip" 2>/dev/null | \
    HS_RISKS="$_sbr_risks" awk -v RS="$(printf '\036')" -v FS="$(printf '\037')" '
    BEGIN {
      seq=0
      n=split(ENVIRON["HS_RISKS"], rl, "\n")
      for (i=1; i<=n; i++) {
        eq=index(rl[i], "=")
        if (eq>0) risk_of[substr(rl[i],1,eq-1)]=substr(rl[i],eq+1)
      }
    }
    {
      sha=$1; gsub(/^[ \t\n\r]+|[ \t\n\r]+$/, "", sha)
      subj=$2; body=$3
      if (sha=="") next
      seq++
      split(subj, t, /[[:space:]]+/)
      id=t[2]; sub(/^#/, "", id)
      if (t[1]=="[ORDER:REVIEWER]" || (t[1]=="[ORDER:TAKEOVER]" && index(subj, "role=reviewer")>0)) {
        ag="unknown"
        for (i=3; i<=length(t); i++) if (t[i] ~ /^agent=/) ag=substr(t[i],7)
        if (index(body, "self_review=true")>0) {
          sr_active[id]=1
          sr_agent[id]=ag
          sr_claim[id]=sha
        } else {
          sr_active[id]=0
        }
      } else if (t[1]=="[ORDER:RELEASE]" && index(subj, "role=reviewer")>0) {
        sr_active[id]=0
      } else if (t[1]=="[ORDER:DONE]") {
        done_seq[id]=seq
        state[id]="DONE"
        sr_merged[id]=(sr_active[id]==1 ? 1 : 0)
      } else if (t[1]=="[ORDER:CANCEL]") {
        state[id]="CANCELLED"
        sr_merged[id]=0
      } else if (t[1]=="[ORDER:BACKFILL_REVIEW]") {
        if (done_seq[id]=="" || sr_merged[id]!=1) next
        st=""; fx=""; nt=""
        m=split(body, bl, "\n")
        for (i=1; i<=m; i++) {
          line=bl[i]; sub(/\r$/, "", line)
          if (line ~ /^status=/) st=substr(line,8)
          else if (line ~ /^fix_order=/) fx=substr(line,11)
          else if (line ~ /^note=/) nt=substr(line,6)
        }
        if (st=="blocked") {
          bf_blocked[id]=1
          bf_fix[id]=fx
          bf_blk_seq[id]=seq
          bf_note[id]=nt
        } else if (st=="pass" && !bf_blocked[id]) {
          bf_passed[id]=1
        }
      }
    }
    END {
      for (id in sr_merged) {
        if (state[id]!="DONE" || sr_merged[id]!=1) continue
        rk=(id in risk_of && risk_of[id]!="" ? risk_of[id] : "?")
        if (bf_blocked[id]) {
          fx=bf_fix[id]
          if (fx!="" && fx!=id && done_seq[fx]!="" && done_seq[fx]>bf_blk_seq[id]) continue
          printf "BLOCKED_BACKFILL\t%s\t%s\t%s\t%s\n", id, rk, (fx=="" ? "MISSING" : fx), bf_note[id]
        } else if (bf_passed[id]) {
          continue
        } else {
          printf "UNBACKFILLED\t%s\t%s\t%s\t%s\n", id, rk, sr_agent[id], sr_claim[id]
        }
      }
    }' | sort -t"$(printf '\t')" -k2,2n
}

unbackfilled_r3_self_review_count() {
  _urc_tip="$1"; _urc_excl="${2:-}"
  self_review_backfill_rows "$_urc_tip" | awk -F'\t' -v ex="$_urc_excl" '
    $2 != ex && $3 == "R3" { c++ }
    END { print c+0 }'
}

# ---------------------------------------------------------------------------
# extended policy (Batch 2, Commit 3): Owner-authorized bypass direct merge
# ---------------------------------------------------------------------------
# Lists [ORDER:BYPASS] ledger records oldest-first.
# Format: <SHA>\t<ACTION>\t<CLIENT>\t<SCOPE>\t<EXPIRES_EPOCH>\t<INCLUDE_FACTORY>\t<ORDERS>\t<QUOTE>\t<REVOKED>\t<GRANT>\t<HEAD>
bypass_list_rows() {
  _blr_tip="$1"
  [ -n "$_blr_tip" ] || return 0
  git log --reverse --format='%H%x1f%s%x1f%b%x1e' "$_blr_tip" 2>/dev/null | \
    awk -v RS="$(printf '\036')" -v FS="$(printf '\037')" '
    {
      sha=$1; gsub(/^[ \t\n\r]+|[ \t\n\r]+$/, "", sha)
      subj=$2; body=$3
      if (sha=="" || subj !~ /^\[ORDER:BYPASS\]/) next
      act=""; cl=""; sc=""; exp_ep=""; inc="false"; ords=""; qt=""; rev=""; gr=""; hd=""
      m=split(body, bl, "\n")
      for (i=1; i<=m; i++) {
        line=bl[i]; sub(/\r$/, "", line)
        if (line ~ /^action=/) act=substr(line,8)
        else if (line ~ /^client=/) cl=substr(line,8)
        else if (line ~ /^scope=/) sc=substr(line,7)
        else if (line ~ /^expires_at_epoch=/) exp_ep=substr(line,18)
        else if (line ~ /^include_factory=/) inc=substr(line,17)
        else if (line ~ /^orders=/) ords=substr(line,8)
        else if (line ~ /^quote=/) qt=substr(line,7)
        else if (line ~ /^revoked_grant=/) rev=substr(line,15)
        else if (line ~ /^grant=/) gr=substr(line,7)
        else if (line ~ /^head=/) hd=substr(line,6)
      }
      printf "%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\n", sha, act, cl, sc, exp_ep, inc, ords, qt, rev, gr, hd
    }'
}

# verify_bypass_grant <TIP> <GRANT_SHA> <CLIENT> <ORDER_ID_OR_EMPTY> <ORDER_RISK> <DIFF_PATHS> <IS_FACTORY> [USE_REAL_CLOCK] [ALLOW_RESERVED_HEAD]
# Prints human-readable failure and returns 1 on any violation.
verify_bypass_grant() {
  _vbg_tip="$1"; _vbg_sha="$2"; _vbg_client="$3"; _vbg_oid="$4"
  _vbg_risk="$5"; _vbg_diff="$6"; _vbg_factory="${7:-0}"
  _vbg_real_clk="${8:-1}"; _vbg_allow_hd="${9:-}"
  printf '%s\n' "$_vbg_sha" | grep -Eq '^([0-9a-f]{40}|[0-9a-f]{64})$' || { echo 'invalid bypass grant SHA'; return 1; }
  _vbg_rows=$(bypass_list_rows "$_vbg_tip")
  _vbg_line=$(printf '%s\n' "$_vbg_rows" | awk -F'\t' -v g="$_vbg_sha" '$1==g && $2=="grant" {print; exit}')
  [ -n "$_vbg_line" ] || { echo "bypass grant $_vbg_sha not found in ledger"; return 1; }
  _vbg_cl=$(printf '%s' "$_vbg_line" | cut -f3)
  _vbg_sc=$(printf '%s' "$_vbg_line" | cut -f4)
  _vbg_exp=$(printf '%s' "$_vbg_line" | cut -f5)
  _vbg_inc=$(printf '%s' "$_vbg_line" | cut -f6)
  _vbg_ords=$(printf '%s' "$_vbg_line" | cut -f7)
  # Check revocation (exact grant or revoke all)
  if printf '%s\n' "$_vbg_rows" | awk -F'\t' -v g="$_vbg_sha" '$2=="revoke" && ($9==g || $9=="all") { found=1; exit } END { exit (found?0:1) }'; then
    echo "bypass grant $_vbg_sha has been revoked"
    return 1
  fi
  # Client binding: cross-client reuse is strictly forbidden.
  if [ "$_vbg_cl" != "$_vbg_client" ]; then
    echo "bypass grant client mismatch (grant=$_vbg_cl actor=$_vbg_client)"
    return 1
  fi
  # Expiry checked at merge-pr execution time using real UTC clock by default ([policy-18]).
  if [ "$_vbg_real_clk" = "1" ]; then
    _vbg_now=$(real_now_epoch)
  else
    _vbg_now=$(now_epoch)
  fi
  case "$_vbg_exp" in ''|*[!0-9]*) echo "bypass grant missing valid expires_at_epoch"; return 1 ;; esac
  if [ "$_vbg_now" -gt "$_vbg_exp" ]; then
    echo "bypass grant expired at merge-pr time (now=$_vbg_now > expires=$_vbg_exp); normal review required"
    return 1
  fi
  # Factory inheritance requires explicit include_factory=true.
  if [ "$_vbg_factory" = "1" ] && [ "$_vbg_inc" != "true" ]; then
    echo "bypass grant is NOT inherited by factory-next / HS_FACTORY=1 without include_factory=true"
    return 1
  fi
  # Single-use consumption and atomic pre-merge reservation check ([policy-10]).
  if [ "$_vbg_sc" = "once" ]; then
    _vbg_res_state=$(printf '%s\n' "$_vbg_rows" | awk -F'\t' -v g="$_vbg_sha" -v ah="$_vbg_allow_hd" '
      $10!=g { next }
      $2=="used" { used=1 }
      $2=="reserved" { res=1; rhd=$11 }
      $2=="released" && $11==rhd { res=0; rhd="" }
      END {
        if (used) print "USED"
        else if (res && (ah=="" || rhd!=ah)) print "RESERVED:" rhd
        else print "FREE"
      }')
    case "$_vbg_res_state" in
      USED)
        echo "bypass grant $_vbg_sha (scope=once) was already consumed"
        return 1 ;;
      RESERVED:*)
        echo "bypass grant $_vbg_sha (scope=once) is already reserved (${_vbg_res_state#RESERVED:})"
        return 1 ;;
    esac
  fi
  # R3 restriction: 8h and once NEVER allow R3 (check both order RISK and actual diff).
  # R3 bypass is ONLY permitted for explicit order IDs in scope=orders.
  _vbg_r3_hit=""
  if _vbg_r3_hit=$(diff_hits_forced_r3 "$_vbg_diff"); then :; else _vbg_r3_hit=""; fi
  case "$_vbg_sc" in
    8h)
      if [ "$_vbg_risk" = "R3" ] || [ -n "$_vbg_r3_hit" ]; then
        echo "8h bypass grant excludes R3 (risk=$_vbg_risk diff_hit=${_vbg_r3_hit:-none}); use per-order ID grant"
        return 1
      fi ;;
    once)
      if [ "$_vbg_risk" = "R3" ] || [ -n "$_vbg_r3_hit" ]; then
        echo "single-change (once) bypass grant excludes R3 (risk=$_vbg_risk diff_hit=${_vbg_r3_hit:-none})"
        return 1
      fi ;;
    orders)
      [ -n "$_vbg_oid" ] || { echo "scope=orders bypass grant requires a matching order ID"; return 1; }
      case ",$_vbg_ords," in
        *",$_vbg_oid,"*) ;;
        *) echo "order $_vbg_oid is not listed in bypass grant orders=$_vbg_ords"; return 1 ;;
      esac ;;
    *)
      echo "invalid bypass grant scope: $_vbg_sc"
      return 1 ;;
  esac
  # Red Line 1 protected paths can NEVER be bypassed (still checked separately by read_diff_paths_checked).
  return 0
}

# amend_scope_entries <RAW> <CURRENT_SCOPE> -> new entries, one per line, without duplicates.
# Checks syntax only. validate_assignment still applies the protected and broad path rules.
# On failure prints the offending entry and returns 1.
amend_scope_entries() {
  if [ "$(printf '%s' "$1" | LC_ALL=C tr -d 'A-Za-z0-9._/@()+=~$,\052\077\133\135-' | wc -c)" -ne 0 ]; then
    echo 'unsupported character'
    return 1
  fi
  printf '%s\n' "$1" | tr ',' '\n' | HS_SCOPE_CUR="$2" LC_ALL=C awk '
    BEGIN {
      n=split(ENVIRON["HS_SCOPE_CUR"], cur, ",")
      for (i=1; i<=n; i++) { gsub(/^[ \t]+|[ \t]+$/, "", cur[i]); have[cur[i]]=1 }
    }
    {
      bad=($0=="" || $0 ~ /^[-*?]/)
      m=split($0, seg, "/")
      for (i=1; i<=m; i++) if (seg[i]=="" || seg[i]=="." || seg[i]=="..") bad=1
      if (bad) { out=($0=="" ? "empty" : $0); failed=1; exit }
      if (!($0 in have)) { have[$0]=1; out=(out=="" ? $0 : out "\n" $0) }
    }
    END { if (out!="") print out; exit (failed ? 1 : 0) }'
}

# test_scope_bad_entry <ENTRIES> <BASE_REF>
# Prints the first entry a Builder may not add alone and returns 0. Returns 1 when all are fine.
# Allowed: a test file that already exists on the base branch, named exactly.
test_scope_bad_entry() {
  while IFS= read -r _ts; do
    case "$_ts" in
      *\**|*\?*) echo "$_ts: no wildcards"; return 0 ;;
      tests/skills/*) echo "$_ts: owner only"; return 0 ;;
      tests/*|test/*|__tests__/*|*.test.*|*.spec.*|*_test.*|test_*.*) ;;
      *) echo "$_ts: not a recognized test file path"; return 0 ;;
    esac
    if is_protected_path "$_ts"; then echo "$_ts: protected"; return 0; fi
    case "$(git ls-tree "$2" -- "$_ts" 2>/dev/null)" in
      '100644 blob '*|'100755 blob '*) ;;
      *) echo "$_ts: not found on $2"; return 0 ;;
    esac
  done <<EOF
$1
EOF
  return 1
}

# auto_scope_bad_entry <ENTRIES> <BASE_REF> [ORDER_RISK]
# extended policy (Batch 2): any existing regular file that is not protected, not trust root,
# and (when ORDER_RISK != R3) not a forced R3 path.
# Prints the first invalid entry and returns 0. Returns 1 when all entries are allowed.
auto_scope_bad_entry() {
  _as_risk="${3:-R1}"
  while IFS= read -r _as; do
    [ -n "$_as" ] || continue
    case "$_as" in
      *\**|*\?*|*\[*|*\]*) echo "$_as: no wildcards"; return 0 ;;
      tests/skills/*) echo "$_as: owner only"; return 0 ;;
    esac
    if is_trust_root_path "$_as"; then echo "$_as: trust root"; return 0; fi
    if is_protected_path "$_as"; then echo "$_as: protected"; return 0; fi
    if [ "$_as_risk" != "R3" ] && is_forced_r3_path "$_as"; then
      echo "$_as: forced R3 path forbidden for $_as_risk order"
      return 0
    fi
    case "$(git ls-tree "$2" -- "$_as" 2>/dev/null)" in
      '100644 blob '*|'100755 blob '*) ;;
      *) echo "$_as: not found as regular file on $2"; return 0 ;;
    esac
  done <<EOF
$1
EOF
  return 1
}

# decision_category_valid <CATEGORY>: exit 0 if CATEGORY is one of the 11 canonical decision categories.
decision_category_valid() {
  case "$1" in
    scope|technical|process|product|copy|price|privacy|security|release|irreversible|authority) return 0 ;;
    *) return 1 ;;
  esac
}

# ---------------------------------------------------------------------------
# extended policy (Batch 2, Commit 4): Decision delegate boundaries & PR #186 alignment
# ---------------------------------------------------------------------------
decision_category_delegable() {
  case "$1" in
    scope|technical|process|product|copy) return 0 ;;
    *) return 1 ;;
  esac
}

scope_has_non_delegable_path() {
  [ -n "$1" ] || return 1
  hs_cfg check-scope has-non-delegable "$1"
}

# decision_requires_owner <TIP> <ID> <REQ_SHA> <DIFF_PATHS>
# Prints reason and returns 0 when the decision MUST go to the owner.
# Never trusts only the requester's declared CATEGORY.
decision_requires_owner() {
  _dro_tip="$1"; _dro_id="$2"; _dro_req="$3"; _dro_diff="$4"
  _dro_body=$(git show -s --format=%B "$_dro_req" 2>/dev/null || true)
  [ -n "$_dro_body" ] || { echo "request commit unreadable"; return 0; }
  _dro_cat=$(printf '%s\n' "$_dro_body" | sed -n 's/^CATEGORY:[[:space:]]*//p' | head -n 1)
  _dro_rev=$(printf '%s\n' "$_dro_body" | sed -n 's/^REVERSIBLE:[[:space:]]*//p' | head -n 1)
  if ! decision_category_delegable "$_dro_cat"; then
    echo "category $_dro_cat is owner-only"
    return 0
  fi
  if [ "$_dro_rev" != "YES" ]; then
    echo "REVERSIBLE=$_dro_rev requires owner"
    return 0
  fi
  _dro_scope=$(order_header_field "$_dro_tip" "$_dro_id" WRITE_SCOPE)
  if _dro_hit=$(scope_has_non_delegable_path "$_dro_scope"); then
    echo "order WRITE_SCOPE touches non-delegable path ($_dro_hit)"
    return 0
  fi
  # Cross-check actual diff paths against non-delegable list.
  if [ -n "$_dro_diff" ]; then
    if _dro_f=$(printf '%s\n' "$_dro_diff" | hs_cfg check-paths non-delegable); then
      echo "actual diff touches non-delegable path ($_dro_f)"
      return 0
    fi
  fi
  # Cross-check request text for baseline governance actions and configured owner-only topics.
  if printf '%s\n' "$_dro_body" | grep -Eiq '(order-bypass-grant|HS_BYPASS_GRANT|order-cancel|merge-pr)'; then
    echo "request text references owner-only governance action"
    return 0
  fi
  if hs_cfg check-topic "$_dro_body"; then
    echo "request text references configured owner-only topic"
    return 0
  fi
  _dro_paths=$(printf '%s\n' "$_dro_body" | grep -oE '([A-Za-z0-9_.-]+(/[A-Za-z0-9_.-]+)+|package\.json|package-lock\.json|tsconfig\.json|pyproject\.toml|go\.mod|go\.sum|AGENTS\.md|GEMINI\.md|CLAUDE\.md)' | sort -u || true)
  if [ -n "$_dro_paths" ]; then
    if _dro_tp=$(printf '%s\n' "$_dro_paths" | hs_cfg check-paths non-delegable); then
      echo "request text references non-delegable path ($_dro_tp)"
      return 0
    fi
  fi
  return 1
}

# delegate_ledger_state <TIP> <CATEGORY>
# Fail-closed: returns DISABLED when ledger tip is missing/empty.
# Ledger [ORDER:DELEGATE_CONTROL] records immediately override rules.md (PR #186 alignment #2).
delegate_ledger_state() {
  _dls_tip="$1"; _dls_cat="$2"
  [ -n "$_dls_tip" ] || { echo "DISABLED"; return 0; }
  git log --reverse --format='%s%x1f%b%x1e' "$_dls_tip" 2>/dev/null | \
    awk -v RS="$(printf '\036')" -v FS="$(printf '\037')" -v cat="$_dls_cat" '
    BEGIN { global_off=0; cat_over=0 }
    {
      subj=$1; sub(/^[ \t\n\r]+/, "", subj); body=$2
      if (subj !~ /^\[ORDER:DELEGATE_CONTROL\]/) next
      act=""; c=""
      m=split(body, bl, "\n")
      for (i=1; i<=m; i++) {
        line=bl[i]; sub(/\r$/, "", line)
        if (line ~ /^action=/) act=substr(line,8)
        else if (line ~ /^category=/) c=substr(line,10)
      }
      if (act=="disable") { global_off=1 }
      else if (act=="enable" && (c=="" || c=="all")) { global_off=0 }
      else if (act=="overturn" && c==cat) { cat_over=1 }
      else if (act=="enable" && c==cat) { cat_over=0 }
    }
    END {
      if (global_off) print "DISABLED"
      else if (cat_over) print "OVERTURNED"
      else print "OK"
    }'
}

# Checks whether rules.md on trusted origin/$HS_DEFAULT_BRANCH exists and explicitly enables <CATEGORY> ([policy-9]).
# Never reads workspace files or env overrides. Default in Batch 2: absent -> returns 1.
delegate_rules_category_enabled() {
  _drc_cat="$1"
  _drc_content=$(git show "origin/$HS_DEFAULT_BRANCH:.collab/decision-rules.md" 2>/dev/null || true)
  if [ -z "$_drc_content" ]; then
    _drc_content=$(git show "origin/$HS_DEFAULT_BRANCH:${HS_SKILLS_SOURCE_ROOT}/core/decision-agent/references/rules.md" 2>/dev/null || true)
  fi
  [ -n "$_drc_content" ] || return 1
  printf '%s\n' "$_drc_content" | grep -Eq "^(ENABLED_CATEGORIES:.*[[:space:],]|- \\[x\\] )${_drc_cat}([[:space:],]|$)" || \
    printf '%s\n' "$_drc_content" | grep -Eq "^category:[[:space:]]*${_drc_cat}[[:space:]]*\\(enabled\\)$"
}

# Lists delegate decisions and unresolved overturned delegate decisions.
# Output lines:
#   DELEGATE\t<SHA>\t<ID>\t<CATEGORY>\t<CHOICE>\t<BASIS>
#   OVERTURNED\t<DEC_SHA>\t<ID>\t<CATEGORY>\t<FIX_ORDER>\t<QUOTE>
delegate_audit_rows() {
  _dar_tip="$1"
  [ -n "$_dar_tip" ] || return 0
  _dar_done_ids=$(order_ids "$_dar_tip" | while read -r _did; do
    [ "$(order_state "$_dar_tip" "$_did")" = "DONE" ] && printf '%s\n' "$_did"
  done | tr '\n' ',')
  git log --reverse --format='%H%x1f%s%x1f%b%x1e' "$_dar_tip" 2>/dev/null | \
    HS_DONE_IDS=",$_dar_done_ids," awk -v RS="$(printf '\036')" -v FS="$(printf '\037')" '
    BEGIN { done_ids=ENVIRON["HS_DONE_IDS"] }
    {
      sha=$1; gsub(/^[ \t\n\r]+|[ \t\n\r]+$/, "", sha)
      subj=$2; body=$3
      if (sha=="") next
      split(subj, t, /[[:space:]]+/)
      if (t[1]=="[ORDER:DECISION]" && index(body, "by=delegate")>0) {
        id=t[2]; sub(/^#/, "", id)
        cat=""; ch=""; bs=""
        m=split(body, bl, "\n")
        for (i=1; i<=m; i++) {
          line=bl[i]; sub(/\r$/, "", line)
          if (line ~ /^category=/) cat=substr(line,10)
          else if (line ~ /^choice=/) ch=substr(line,8)
          else if (line ~ /^basis=/) bs=substr(line,7)
        }
        printf "DELEGATE\t%s\t%s\t%s\t%s\t%s\n", sha, id, cat, ch, bs
      } else if (t[1]=="[ORDER:DELEGATE_CONTROL]") {
        act=""; cat=""; ord=""; dsha=""; fx=""; qt=""
        m=split(body, bl, "\n")
        for (i=1; i<=m; i++) {
          line=bl[i]; sub(/\r$/, "", line)
          if (line ~ /^action=/) act=substr(line,8)
          else if (line ~ /^category=/) cat=substr(line,10)
          else if (line ~ /^order=/) ord=substr(line,7)
          else if (line ~ /^decision_sha=/) dsha=substr(line,14)
          else if (line ~ /^fix_order=/) fx=substr(line,11)
          else if (line ~ /^quote=/) qt=substr(line,7)
        }
        key=(dsha!="" ? dsha : sha)
        if (act=="overturn") {
          ov_active[key]=1; ov_ord[key]=ord; ov_cat[key]=cat; ov_fix[key]=fx; ov_qt[key]=qt
        } else if (act=="resolve-overturn" && dsha!="") {
          delete ov_active[dsha]
        }
      }
    }
    END {
      for (k in ov_active) {
        fx=ov_fix[k]
        if (fx!="" && index(done_ids, "," fx ",")>0) continue
        printf "OVERTURNED\t%s\t%s\t%s\t%s\t%s\n", k, ov_ord[k], ov_cat[k], (fx=="" ? "MISSING" : fx), ov_qt[k]
      }
    }'
}

# ---------------------------------------------------------------------------
# extended policy (Batch 2, Commit 5): Stacked PR support (rules 1-11)
# ---------------------------------------------------------------------------
# Prints "stack_on<TAB>stack_base" from the newest [ORDER:STACK_REBASE] or [ORDER:CLAIM] commit body for <ID> ([policy-2],[policy-4]).
stack_claim_meta() {
  _scm_tip="$1"; _scm_id="$2"
  git log --format='%H%x1f%s%x1f%b%x1e' "$_scm_tip" 2>/dev/null | awk -v RS="$(printf '\036')" -v FS="$(printf '\037')" -v id="$_scm_id" '
    {
      subj=$2; body=$3
      split(subj, t, /[[:space:]]+/)
      if ((t[1]!="[ORDER:CLAIM]" && t[1]!="[ORDER:STACK_REBASE]") || ("#" t[2])!=("#" id)) next
      on=""; base=""
      m=split(body, bl, "\n")
      for (i=1; i<=m; i++) {
        line=bl[i]; sub(/\r$/, "", line)
        if (line ~ /^stack_on=/) on=substr(line,10)
        else if (line ~ /^stack_base=/) base=substr(line,12)
      }
      if (on!="" || base!="") { printf "%s\t%s\n", on, base; exit }
      if (t[1]=="[ORDER:CLAIM]") exit
    }'
}

# Prints all AFTER ancestor IDs of <ID>, space-separated (BFS, cycle-safe).
order_chain_ancestors() {
  _oca_tip="$1"; _oca_id="$2"
  _oca_seen=","
  _oca_queue="$(order_header_field "$_oca_tip" "$_oca_id" AFTER | tr ',' ' ')"
  _oca_out=""
  while [ -n "$_oca_queue" ]; do
    set -- $_oca_queue
    _oca_cur="$1"; shift
    _oca_queue="$*"
    _oca_cur=$(printf '%s' "$_oca_cur" | sed -E 's/^[[:space:]]+//; s/[[:space:]]+$//')
    [ -n "$_oca_cur" ] || continue
    case "$_oca_seen" in *,"$_oca_cur",*) continue ;; esac
    _oca_seen="$_oca_seen$_oca_cur,"
    _oca_out="${_oca_out:+$_oca_out }$_oca_cur"
    git cat-file -e "$_oca_tip:orders/$_oca_cur.md" 2>/dev/null || continue
    _oca_more=$(order_header_field "$_oca_tip" "$_oca_cur" AFTER | tr ',' ' ')
    [ -z "$_oca_more" ] || _oca_queue="${_oca_queue:+$_oca_queue }$_oca_more"
  done
  printf '%s\n' "$_oca_out"
}

# Exit 0 if <A> and <B> share a straight AFTER ancestry line (A ancestor of B or B ancestor of A).
stack_in_same_chain() {
  _ssc_tip="$1"; _ssc_a="$2"; _ssc_b="$3"
  [ "$_ssc_a" = "$_ssc_b" ] && return 0
  _ssc_anc_a=" $(order_chain_ancestors "$_ssc_tip" "$_ssc_a") "
  case "$_ssc_anc_a" in *" $_ssc_b "*) return 0 ;; esac
  _ssc_anc_b=" $(order_chain_ancestors "$_ssc_tip" "$_ssc_b") "
  case "$_ssc_anc_b" in *" $_ssc_a "*) return 0 ;; esac
  return 1
}

# Validates upstream order <DEP_ID> is CLAIMED with a valid [REVIEW:PASS] tip (un-invalidated).
# Always force-fetches origin/<BRANCH> so stale local refs can never masquerade as PASS ([policy-4]).
# Prints the 40-hex PASS SHA and returns 0 on success; prints reason and returns 1 on failure.
order_branch_valid_pass_sha() {
  _obp_tip="$1"; _obp_dep="$2"
  _obp_st=$(order_state "$_obp_tip" "$_obp_dep")
  if [ "$_obp_st" != "CLAIMED" ]; then
    echo "upstream $_obp_dep state is $_obp_st (must be CLAIMED)"
    return 1
  fi
  _obp_scope=$(order_header_field "$_obp_tip" "$_obp_dep" WRITE_SCOPE)
  if write_scope_has_trust_root "$_obp_scope"; then
    echo "upstream $_obp_dep touches trust root (cannot stack)"
    return 1
  fi
  if [ "$(order_header_field "$_obp_tip" "$_obp_dep" REVERSIBLE)" = "NO" ]; then
    echo "upstream $_obp_dep is REVERSIBLE: NO (cannot stack)"
    return 1
  fi
  _obp_br=$(order_header_field "$_obp_tip" "$_obp_dep" BRANCH)
  if ! git fetch -q origin "+refs/heads/$_obp_br:refs/remotes/origin/$_obp_br" 2>/dev/null; then
    echo "upstream $_obp_dep branch $_obp_br fetch failed"
    return 1
  fi
  _obp_sha=$(git rev-parse --verify -q "origin/$_obp_br" 2>/dev/null || true)
  [ -n "$_obp_sha" ] || { echo "upstream $_obp_dep branch SHA unavailable"; return 1; }
  _obp_subj=$(git log -1 --format=%s "$_obp_sha" 2>/dev/null || true)
  case "$_obp_subj" in
    \[REVIEW:PASS\]*) ;;
    *) echo "upstream $_obp_dep tip is not [REVIEW:PASS] ('$_obp_subj')"; return 1 ;;
  esac
  for _obp_ah in $(amend_heads "$_obp_tip" "$_obp_dep"); do
    [ "$_obp_ah" = "none" ] && continue
    if [ "$_obp_ah" = "$_obp_sha" ] || ! git merge-base --is-ancestor "$_obp_ah" "$_obp_sha" 2>/dev/null; then
      echo "upstream $_obp_dep PASS predates amendment"
      return 1
    fi
  done
  printf '%s\n' "$_obp_sha"
  return 0
}

# Evaluates stacked PR eligibility for <ID> (rules ①-③).
# Outputs key-value lines: STACKABLE (NONE|YES|NO), STACKED_ON, STACK_BASE, CHAIN, CHAIN_DEPTH, STACK_REASON.
stack_eval() {
  _se_tip="$1"; _se_id="$2"
  _se_after=$(order_header_field "$_se_tip" "$_se_id" AFTER | tr ',' ' ')
  _se_unmerged=""
  for _se_d in $_se_after; do
    _se_d=$(printf '%s' "$_se_d" | sed -E 's/^[[:space:]]+//; s/[[:space:]]+$//')
    [ -n "$_se_d" ] || continue
    git cat-file -e "$_se_tip:orders/$_se_d.md" 2>/dev/null || {
      printf 'STACKABLE: NO\nSTACK_REASON: missing-upstream-%s\n' "$_se_d"
      return 1
    }
    _se_dst=$(order_state "$_se_tip" "$_se_d")
    [ "$_se_dst" = "DONE" ] && continue
    _se_unmerged="${_se_unmerged:+$_se_unmerged }$_se_d"
  done
  if [ -z "$_se_unmerged" ]; then
    printf 'STACKABLE: NONE\n'
    return 0
  fi
  _se_scope=$(order_header_field "$_se_tip" "$_se_id" WRITE_SCOPE)
  if write_scope_has_trust_root "$_se_scope"; then
    printf 'STACKABLE: NO\nSTACK_REASON: trust-root-cannot-stack\n'
    return 1
  fi
  if [ "$(order_header_field "$_se_tip" "$_se_id" REVERSIBLE)" = "NO" ]; then
    printf 'STACKABLE: NO\nSTACK_REASON: irreversible-cannot-stack\n'
    return 1
  fi
  # Also collect ALL non-DONE transitive ancestors (must all form a single straight chain <= 3 total unmerged).
  _se_all_anc=$(order_chain_ancestors "$_se_tip" "$_se_id")
  _se_chain_unmerged=""
  for _se_a in $_se_all_anc; do
    [ "$(order_state "$_se_tip" "$_se_a")" = "DONE" ] && continue
    _se_chain_unmerged="${_se_chain_unmerged:+$_se_chain_unmerged }$_se_a"
  done
  # Every pair of unmerged ancestors must share a straight ancestry line (no diverging/diamond deps).
  _se_deep=""
  _se_deep_anc_cnt=-1
  for _se_a in $_se_chain_unmerged; do
    for _se_b in $_se_chain_unmerged; do
      if ! stack_in_same_chain "$_se_tip" "$_se_a" "$_se_b"; then
        printf 'STACKABLE: NO\nSTACK_REASON: diverging-unmerged-deps(%s,%s)\n' "$_se_a" "$_se_b"
        return 1
      fi
    done
    _se_cnt=$(order_chain_ancestors "$_se_tip" "$_se_a" | wc -w | tr -d ' ')
    if [ "${_se_cnt:-0}" -gt "$_se_deep_anc_cnt" ]; then
      _se_deep_anc_cnt="$_se_cnt"
      _se_deep="$_se_a"
    fi
  done
  _se_depth=$(( $(printf '%s\n' "$_se_chain_unmerged" | wc -w | tr -d ' ') + 1 ))
  if [ "$_se_depth" -gt "$HS_MAX_STACKED_CHAIN" ]; then
    printf 'STACKABLE: NO\nSTACK_REASON: chain-depth-%s-exceeds-max-%s\n' "$_se_depth" "$HS_MAX_STACKED_CHAIN"
    return 1
  fi
  # Every unmerged ancestor MUST be CLAIMED with a valid [REVIEW:PASS] tip.
  _se_deep_sha=""
  for _se_a in $_se_chain_unmerged; do
    _se_psha=""
    if ! _se_psha=$(order_branch_valid_pass_sha "$_se_tip" "$_se_a"); then
      printf 'STACKABLE: NO\nSTACK_REASON: %s\n' "$_se_psha"
      return 1
    fi
    [ "$_se_a" = "$_se_deep" ] && _se_deep_sha="$_se_psha"
  done
  printf 'STACKABLE: YES\nSTACKED_ON: %s\nSTACK_BASE: %s\nCHAIN: %s\nCHAIN_DEPTH: %s\n' \
    "$_se_deep" "$_se_deep_sha" "$(printf '%s' "$_se_chain_unmerged" | tr ' ' ',')" "$_se_depth"
  return 0
}

# Rule ⑨: returns 0 (prints reason) if upstream changed after downstream's recorded stack_base ([policy-2]).
# Handles BOTH unmerged upstream (PASS moved / FIX / amend / cancel) AND merged upstream (via [ORDER:STACK_SYNC] upstream_head check or optional gh REST check).
stack_upstream_invalidated() {
  _sui_tip="$1"; _sui_id="$2"; _sui_head_arg="${3:-}"
  _sui_meta=$(stack_claim_meta "$_sui_tip" "$_sui_id")
  [ -n "$_sui_meta" ] || return 1
  _sui_on=$(printf '%s' "$_sui_meta" | cut -f1)
  _sui_base=$(printf '%s' "$_sui_meta" | cut -f2)
  [ -n "$_sui_on" ] && [ -n "$_sui_base" ] || return 1
  _sui_st=$(order_state "$_sui_tip" "$_sui_on")
  if [ "$_sui_st" = "DONE" ]; then
    # Check if latest [ORDER:STACK_SYNC] recorded upstream content change (upstream_head_ok=0).
    if [ -n "$_sui_head_arg" ]; then
      _sui_up_ok=$(git log --format='%s%x1f%b%x1e' "$_sui_tip" 2>/dev/null | awk -v RS="$(printf '\036')" -v FS="$(printf '\037')" -v id="$_sui_id" -v hd="$_sui_head_arg" '
        {
          subj=$1; sub(/^[ \t\n\r]+/, "", subj); body=$2
          split(subj, t, /[[:space:]]+/)
          if (t[1]!="[ORDER:STACK_SYNC]" || t[2]!=id) next
          if (index(subj, "head=" hd)==0) next
          m=split(body, bl, "\n")
          for (i=1; i<=m; i++) {
            ln=bl[i]; sub(/\r$/, "", ln)
            if (ln ~ /^upstream_head_ok=/) { print substr(ln,18); exit }
          }
          exit
        }')
      if [ "$_sui_up_ok" = "0" ]; then
        echo "upstream $_sui_on merged head changed after stack_base $_sui_base"
        return 0
      fi
    fi
    return 1
  fi
  if [ "$_sui_st" != "CLAIMED" ]; then
    echo "upstream $_sui_on state changed to $_sui_st"
    return 0
  fi
  _sui_cur=$(order_branch_valid_pass_sha "$_sui_tip" "$_sui_on" 2>&1) || {
    echo "$_sui_cur"
    return 0
  }
  if [ "$_sui_cur" != "$_sui_base" ]; then
    echo "upstream $_sui_on PASS moved ($_sui_base -> $_sui_cur)"
    return 0
  fi
  return 1
}

# Rule ⑩: returns 0 ONLY if order is actually waiting on upstream or owner manual merge (exempt from timeout) ([policy-5]):
#   - downstream tip is already [REVIEW:PASS] while upstream is not DONE, OR
#   - downstream is paused because upstream was invalidated (stack_upstream_invalidated).
# Developing / fixing / awaiting-review (READY) orders are NOT exempt!
order_is_stacked_waiting() {
  _osw_tip="$1"; _osw_id="$2"; _osw_br_ref="${3:-}"
  _osw_meta=$(stack_claim_meta "$_osw_tip" "$_osw_id")
  [ -n "$_osw_meta" ] || return 1
  _osw_on=$(printf '%s' "$_osw_meta" | cut -f1)
  [ -n "$_osw_on" ] || return 1
  [ "$(order_state "$_osw_tip" "$_osw_on")" != "DONE" ] || return 1
  if [ -n "$_osw_br_ref" ] && git rev-parse --verify -q "$_osw_br_ref" >/dev/null 2>&1; then
    _osw_subj=$(git log -1 --format=%s "$_osw_br_ref" 2>/dev/null || true)
    case "$_osw_subj" in
      \[REVIEW:PASS\]*) return 0 ;;
    esac
  fi
  if stack_upstream_invalidated "$_osw_tip" "$_osw_id" >/dev/null 2>&1; then
    return 0
  fi
  return 1
}

# Helper: checks whether two commits have identical tree content (allowing empty signal/review commits).
commits_same_content() {
  _csc_a="$1"; _csc_b="$2"
  [ "$_csc_a" = "$_csc_b" ] && return 0
  git cat-file -e "$_csc_a^{commit}" 2>/dev/null && git cat-file -e "$_csc_b^{commit}" 2>/dev/null || return 1
  [ -z "$(git diff --binary --full-index "$_csc_a" "$_csc_b" 2>/dev/null)" ]
}

# parse_github_slug_from_url <URL>: strips trailing '/' and '.git' without non-greedy regex ([177-1]).
parse_github_slug_from_url() {
  _pgs_url=$(printf '%s' "$1" | sed -E 's#/*$##; s#\.git$##i; s#/*$##')
  printf '%s\n' "$_pgs_url" | sed -nE 's#.*github\.com[:/]([A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+)$#\1#p' | head -n 1
}

# origin_github_repo_slug: strictly reads origin remote URL (ignores HS_GITHUB_REPO).
origin_github_repo_slug() {
  _ogrs_url=$(git remote get-url origin 2>/dev/null || true)
  [ -n "$_ogrs_url" ] || return 0
  parse_github_slug_from_url "$_ogrs_url"
}

# github_repo_slug: prefers origin remote URL; rejects mismatched HS_GITHUB_REPO when origin is GitHub ([177-11]).
github_repo_slug() {
  _grs_orig=$(origin_github_repo_slug)
  if [ -n "$_grs_orig" ]; then
    if [ -n "${HS_GITHUB_REPO:-}" ]; then
      _grs_env_lc=$(printf '%s' "$HS_GITHUB_REPO" | tr '[:upper:]' '[:lower:]')
      _grs_orig_lc=$(printf '%s' "$_grs_orig" | tr '[:upper:]' '[:lower:]')
      [ "$_grs_env_lc" = "$_grs_orig_lc" ] || return 2
    fi
    printf '%s\n' "$_grs_orig"
    return 0
  fi
  if [ -n "${HS_GITHUB_REPO:-}" ]; then
    printf '%s\n' "$HS_GITHUB_REPO"
    return 0
  fi
}

# branch_has_unmerged_commits <BRANCH> <MERGED_PR_HEAD_SHA>
# Returns 0 if remote branch is deleted or only adds [SYNC:(PING|HEARTBEAT) commits on top of MERGED_PR_HEAD_SHA.
# Returns 1 if unmerged non-heartbeat commits or rewritten branch tip remain. Returns 2 on git error.
branch_has_unmerged_commits() {
  _bhu_branch="$1"
  _bhu_head_sha="$2"
  _bhu_ls_rc=0
  _bhu_ls_out=$(git ls-remote --exit-code --heads origin "$_bhu_branch" 2>/dev/null) || _bhu_ls_rc=$?
  case "$_bhu_ls_rc" in
    2) return 0 ;;
    0) ;;
    *) return 2 ;;
  esac
  [ -n "$_bhu_ls_out" ] || return 0
  [ -n "$_bhu_head_sha" ] || return 1
  git fetch -q origin "+refs/heads/$_bhu_branch:refs/remotes/origin/$_bhu_branch" 2>/dev/null || return 2
  _bhu_tip=$(git rev-parse "origin/$_bhu_branch" 2>/dev/null) || return 2
  [ "$_bhu_tip" = "$_bhu_head_sha" ] && return 0
  git cat-file -e "${_bhu_head_sha}^{commit}" 2>/dev/null || return 1
  git merge-base --is-ancestor "$_bhu_head_sha" "$_bhu_tip" 2>/dev/null || return 1
  if git log --format=%s "${_bhu_head_sha}..${_bhu_tip}" 2>/dev/null | grep -Evq '^\[SYNC:(PING|HEARTBEAT)'; then
    return 1
  fi
  return 0
}

# prior_auto_scope_count <LEDGER_TIP> <ID>: total files previously added via --auto-scope for ID.
prior_auto_scope_count() {
  git log --format='%s%x1f%b%x1e' "$1" 2>/dev/null | awk -v RS="$(printf '\036')" -v FS="$(printf '\037')" -v id="$2" '
    {
      subj=$1; body=$2
      split(subj, tok, /[[:space:]]+/)
      if (tok[1] != "[ORDER:AMEND]") next
      if (("#" tok[2]) != ("#" id)) next
      if (subj ~ / confirm=auto-scope:/) {
        n=split(body, bl, "\n")
        for (i=1; i<=n; i++) {
          line=bl[i]; sub(/\r$/, "", line)
          if (line ~ /^auto_scope_count=[0-9]+$/) {
            total += substr(line, 18) + 0
          }
        }
      }
    }
    END { print total+0 }'
}

# verify_merged_pr_rest <REPO_SLUG> <BASE> <BRANCH> [EXPECTED_MERGE_SHA]
# REST-only (GraphQL-free!) PR merge verifier using `gh api`.
# Verifies: same-repo, merged==true, no open PR on same branch ([177-6]), base.ref==BASE,
# head.ref==BRANCH (or integration/* Closes #<num>), and merge_commit_sha matches EXPECTED_MERGE_SHA.
# Prints "<pr_num> <merge_commit_sha> <head_sha_or_empty>" on success.
# Exit codes: 0=verified, 1=not found/mismatch, 2=API/jq failure, 3=open PR still exists on branch.
verify_merged_pr_rest() {
  _vm_repo="$1"
  _vm_base="$2"
  _vm_branch="$3"
  _vm_expect="${4:-}"
  _vm_owner="${_vm_repo%%/*}"
  _vm_repo_lc=$(printf '%s' "$_vm_repo" | tr '[:upper:]' '[:lower:]')

  # Check state=all first so open PRs on the same branch are detected ([177-6]).
  _vm_all_json=$(gh api "repos/${_vm_repo}/pulls?state=all&base=${_vm_base}&head=${_vm_owner}:${_vm_branch}&per_page=100" 2>/dev/null) || return 2
  _vm_open=$(printf '%s' "$_vm_all_json" | jq -r \
    --arg base "$_vm_base" \
    --arg branch "$_vm_branch" \
    --arg repo_lc "$_vm_repo_lc" '
    map(select(
      .state == "open" and
      .base.ref == $base and
      .head.ref == $branch and
      ((.head.repo.full_name // "") | ascii_downcase) == $repo_lc
    )) | length') || return 2
  [ "${_vm_open:-0}" -eq 0 ] || return 3

  _vm_direct_json=$(gh api "repos/${_vm_repo}/pulls?state=closed&base=${_vm_base}&head=${_vm_owner}:${_vm_branch}&per_page=100" 2>/dev/null) || return 2
  _vm_hit=$(printf '%s' "$_vm_direct_json" | jq -r \
    --arg base "$_vm_base" \
    --arg branch "$_vm_branch" \
    --arg repo_lc "$_vm_repo_lc" \
    --arg expect "$_vm_expect" '
    map(select(
      .merged_at != null and
      .base.ref == $base and
      .head.ref == $branch and
      ((.head.repo.full_name // "") | ascii_downcase) == $repo_lc and
      (($expect == "") or (.merge_commit_sha == $expect)) and
      ((.merge_commit_sha // "") | test("^([0-9a-f]{40}|[0-9a-f]{64})$"))
    )) | if length > 0 then "\(.[0].number) \(.[0].merge_commit_sha)" else empty end') || return 2

  _vm_pr_num=""
  _vm_merge_sha=""
  if [ -n "$_vm_hit" ]; then
    _vm_pr_num=$(printf '%s' "$_vm_hit" | awk '{print $1}')
    _vm_merge_sha=$(printf '%s' "$_vm_hit" | awk '{print $2}')
  else
    _vm_branch_prs=$(printf '%s' "$_vm_all_json" | jq -r \
      --arg base "$_vm_base" \
      --arg branch "$_vm_branch" \
      --arg repo_lc "$_vm_repo_lc" '
      map(select(
        .base.ref == $base and
        .head.ref == $branch and
        ((.head.repo.full_name // "") | ascii_downcase) == $repo_lc
      )) | .[].number') || return 2
    if [ -n "$_vm_branch_prs" ]; then
      for _vm_page in 1 2 3; do
        _vm_closed_json=$(gh api "repos/${_vm_repo}/pulls?state=closed&base=${_vm_base}&sort=updated&direction=desc&per_page=100&page=${_vm_page}" 2>/dev/null) || return 2
        _vm_count=$(printf '%s' "$_vm_closed_json" | jq -r 'length') || return 2
        [ "${_vm_count:-0}" -gt 0 ] || break
        _vm_batch_rows=$(printf '%s' "$_vm_closed_json" | jq -r \
          --arg base "$_vm_base" \
          --arg repo_lc "$_vm_repo_lc" \
          --arg expect "$_vm_expect" '
          map(select(
            .merged_at != null and
            .base.ref == $base and
            (.head.ref | startswith("integration/")) and
            ((.head.repo.full_name // "") | ascii_downcase) == $repo_lc and
            (($expect == "") or (.merge_commit_sha == $expect)) and
            ((.merge_commit_sha // "") | test("^([0-9a-f]{40}|[0-9a-f]{64})$"))
          )) | .[] | "\(.number)\u001f\(.merge_commit_sha)\u001f\((.body // "") | gsub("\r"; " ") | gsub("\n"; " "))"') || return 2
        if [ -n "$_vm_batch_rows" ]; then
          while IFS="$(printf '\037')" read -r _vm_bnum _vm_bsha _vm_bbody; do
            [ -n "$_vm_bnum" ] || continue
            for _vm_bp in $_vm_branch_prs; do
              if printf '%s\n' "$_vm_bbody" | grep -Eiq "(^|[^A-Za-z0-9_])Closes[[:space:]]+#${_vm_bp}([^0-9]|$)"; then
                _vm_pr_num="$_vm_bnum"
                _vm_merge_sha="$_vm_bsha"
                break 2
              fi
            done
          done <<EOF
$_vm_batch_rows
EOF
        fi
        [ -n "$_vm_pr_num" ] && break
        [ "${_vm_count:-0}" -lt 100 ] && break
      done
    fi
  fi

  [ -n "$_vm_pr_num" ] && [ -n "$_vm_merge_sha" ] || return 1
  # Re-verify single PR endpoint /pulls/<n> (same-repo, merged, base, merge_commit_sha, head.sha).
  _vm_detail=$(gh api "repos/${_vm_repo}/pulls/${_vm_pr_num}" 2>/dev/null) || return 2
  _vm_ok_line=$(printf '%s' "$_vm_detail" | jq -r \
    --arg base "$_vm_base" \
    --arg branch "$_vm_branch" \
    --arg repo_lc "$_vm_repo_lc" \
    --arg sha "$_vm_merge_sha" \
    --arg expect "$_vm_expect" '
    if (
      .merged == true and
      .base.ref == $base and
      (.head.ref == $branch or (.head.ref | startswith("integration/"))) and
      ((.head.repo.full_name // "") | ascii_downcase) == $repo_lc and
      .merge_commit_sha == $sha and
      (($expect == "") or (.merge_commit_sha == $expect))
    ) then "OK \(.head.sha // "")" else "BAD" end') || return 2
  case "$_vm_ok_line" in
    OK*) _vm_head_sha=$(printf '%s' "$_vm_ok_line" | awk '{print $2}') ;;
    *) return 1 ;;
  esac
  printf '%s %s %s\n' "$_vm_pr_num" "$_vm_merge_sha" "${_vm_head_sha:-}"
  return 0
}

# test_scope_basis_ok <TEXT> <BASE_REF>: matches configured decisionBasisPatterns (or ADR/DEC/RFC ID),
# or a dated YYYY-MM-DD owner decision with substantive description.
test_scope_basis_ok() {
  if [ -n "${HS_DECISION_BASIS_RE:-}" ] && printf '%s\n' "$1" | grep -Eiq "$HS_DECISION_BASIS_RE"; then
    return 0
  fi
  if printf '%s\n' "$1" | grep -Eq '(^|[^A-Za-z0-9-])(ADR|DEC|RFC)-[0-9]+([^0-9]|$)'; then
    return 0
  fi
  printf '%s\n' "$1" | grep -Eiq '\bowner\b' || return 1
  printf '%s\n' "$1" | grep -Eq '(^|[^0-9])20[0-9]{2}-(0[1-9]|1[0-2])-(0[1-9]|[12][0-9]|3[01])([^0-9]|$)' || return 1
  # Require substantive text beyond the date and boilerplate words.
  _tb=$(printf '%s\n' "$1" | sed -E 's/20[0-9]{2}-[0-9]{2}-[0-9]{2}//g; s/\b(owner|decision|confirmed|approved|agreed|in|chat|the|by)\b//Ig; s/[[:space:][:punct:]]//g')
  [ "$(printf '%s' "$_tb" | wc -c)" -ge 6 ]
}

path_in_write_scope() {
  _piw_path="$1"
  _piw_raw="$2"
  case $- in *f*) _piw_had_f=1 ;; *) _piw_had_f=0; set -f ;; esac
  _piw_ifs="$IFS"
  IFS=','
  for _piw_part in $_piw_raw; do
    _piw_entry=$(printf '%s' "$_piw_part" | sed -E 's/^[[:space:]]+//; s/[[:space:]]+$//')
    if [ -n "$_piw_entry" ] && path_matches_scope_pattern "$_piw_path" "$_piw_entry"; then
      IFS="$_piw_ifs"
      [ "$_piw_had_f" = 1 ] || set +f
      return 0
    fi
  done
  IFS="$_piw_ifs"
  [ "$_piw_had_f" = 1 ] || set +f
  return 1
}

# Read diff paths NUL-delimited with core.quotePath=false; reject control chars,
# embedded newlines, leading quotes, symlinks, and gitlinks ([policy-1], [policy-3]).
read_diff_paths_checked() {
  _rd_base="$1"
  _rd_head="$2"
  _rd_raw_z=$(mktemp) || { echo '=== MERGE_BLOCKED: mktemp failed ===' >&2; exit 1; }
  _rd_name_z=$(mktemp) || { rm -f "$_rd_raw_z"; echo '=== MERGE_BLOCKED: mktemp failed ===' >&2; exit 1; }
  if ! git -c core.quotePath=false diff --no-renames --raw -z "origin/$_rd_base...$_rd_head" >"$_rd_raw_z"; then
    rm -f "$_rd_raw_z" "$_rd_name_z"
    echo '=== MERGE_BLOCKED: unable to read raw diff ==='
    exit 1
  fi
  if [ "$(LC_ALL=C tr -cd '\n\r\001-\037\177' <"$_rd_raw_z" | wc -c)" -ne 0 ]; then
    rm -f "$_rd_raw_z" "$_rd_name_z"
    echo '=== MERGE_BLOCKED: unparseable control character or newline in diff path ==='
    exit 1
  fi
  if [ -s "$_rd_raw_z" ]; then
    if LC_ALL=C tr '\000' '\n' <"$_rd_raw_z" | awk 'NR%2==1 { if ($0 ~ /^:(120000|160000) / || $0 ~ /^:[0-7]{6} (120000|160000) /) exit 1 }'; then
      :
    else
      rm -f "$_rd_raw_z" "$_rd_name_z"
      echo '=== MERGE_BLOCKED: symlink or gitlink change requires HUMAN_APPROVAL ==='
      exit 1
    fi
  fi
  if ! git -c core.quotePath=false diff --no-renames --name-only -z "origin/$_rd_base...$_rd_head" >"$_rd_name_z"; then
    rm -f "$_rd_raw_z" "$_rd_name_z"
    echo '=== MERGE_BLOCKED: unable to inspect diff against base ==='
    exit 1
  fi
  if [ "$(LC_ALL=C tr -cd '\n\r\001-\037\177' <"$_rd_name_z" | wc -c)" -ne 0 ]; then
    rm -f "$_rd_raw_z" "$_rd_name_z"
    echo '=== MERGE_BLOCKED: unparseable control character or newline in diff path ==='
    exit 1
  fi
  DIFF_HAS_RAW=0
  [ -s "$_rd_raw_z" ] && DIFF_HAS_RAW=1
  DIFF_PATHS=""
  if [ -s "$_rd_name_z" ]; then
    DIFF_PATHS=$(LC_ALL=C tr '\000' '\n' <"$_rd_name_z")
  fi
  rm -f "$_rd_raw_z" "$_rd_name_z"
  if [ -n "$DIFF_PATHS" ]; then
    while IFS= read -r _rd_p; do
      [ -n "$_rd_p" ] || continue
      case "$_rd_p" in
        \"*)
          echo "=== MERGE_BLOCKED: quoted or unparseable diff path rejected ($_rd_p) ==="
          exit 1 ;;
      esac
      if is_trust_root_path "$_rd_p"; then
        echo "=== MERGE_BLOCKED: trust root requires HUMAN_APPROVAL ($_rd_p) ==="
        exit 1
      fi
      if is_protected_path "$_rd_p"; then
        echo "=== MERGE_BLOCKED: protected path requires HUMAN_APPROVAL ($_rd_p) ==="
        exit 1
      fi
    done <<EOF
$DIFF_PATHS
EOF
  fi
}

# Parse optional single-line `MINOR_FIX_ALLOWED: a.ts,b.ts` from a [REVIEW:PASS] commit.
# Returns: 0 (valid, newline-separated exact paths on stdout), 1 (invalid, reason on stdout), 2 (absent).
parse_minor_fix_allowed() {
  _pmf_sha="$1"
  _pmf_rc=0
  _pmf_raw=$(git log -1 --format=%B "$_pmf_sha" | awk '
    {
      line=$0; sub(/\r$/, "", line)
      if (line ~ /^MINOR_FIX_ALLOWED:/) {
        c++
        val=line
        sub(/^MINOR_FIX_ALLOWED:/, "", val)
        if (val !~ /^ [^[:space:]].*$/ || val ~ /[[:space:]]$/) bad=1
        else { sub(/^ /, "", val); out=val }
      }
    }
    END {
      if (c == 0) exit 2
      if (bad || c != 1 || out == "") exit 1
      print out
    }') || _pmf_rc=$?
  if [ "$_pmf_rc" -eq 2 ]; then
    return 2
  fi
  if [ "$_pmf_rc" -ne 0 ] || [ -z "$_pmf_raw" ]; then
    echo "missing, malformed, duplicate, or whitespace-padded MINOR_FIX_ALLOWED"
    return 1
  fi
  _pmf_ifs="$IFS"
  _pmf_had_f=0
  case "$-" in *f*) _pmf_had_f=1 ;; esac
  set -f
  _pmf_list=""
  _pmf_seen="|"
  _pmf_rest="$_pmf_raw,"
  while [ -n "$_pmf_rest" ]; do
    _pmf_entry="${_pmf_rest%%,*}"
    _pmf_rest="${_pmf_rest#*,}"
    if [ -z "$_pmf_entry" ]; then
      IFS="$_pmf_ifs"; [ "$_pmf_had_f" = 1 ] || set +f
      echo "empty path entry in MINOR_FIX_ALLOWED"
      return 1
    fi
    case "$_pmf_entry" in
      *" "*|*"	"*|*[\*\?\[]*|*\"*|*\'*|*\\*)
        IFS="$_pmf_ifs"; [ "$_pmf_had_f" = 1 ] || set +f
        echo "forbidden whitespace, wildcard, quote, or backslash in MINOR_FIX_ALLOWED ($_pmf_entry)"
        return 1 ;;
      /*|*/)
        IFS="$_pmf_ifs"; [ "$_pmf_had_f" = 1 ] || set +f
        echo "absolute or directory-trailing path in MINOR_FIX_ALLOWED ($_pmf_entry)"
        return 1 ;;
      .|..|./*|*/.|*/..|*/./*|*/../*)
        IFS="$_pmf_ifs"; [ "$_pmf_had_f" = 1 ] || set +f
        echo "relative traversal segment in MINOR_FIX_ALLOWED ($_pmf_entry)"
        return 1 ;;
    esac
    case "$_pmf_seen" in
      *"|$_pmf_entry|"*)
        IFS="$_pmf_ifs"; [ "$_pmf_had_f" = 1 ] || set +f
        echo "duplicate path in MINOR_FIX_ALLOWED ($_pmf_entry)"
        return 1 ;;
    esac
    if is_trust_root_path "$_pmf_entry"; then
      IFS="$_pmf_ifs"; [ "$_pmf_had_f" = 1 ] || set +f
      echo "trust root path forbidden in MINOR_FIX_ALLOWED ($_pmf_entry)"
      return 1
    fi
    if is_protected_path "$_pmf_entry"; then
      IFS="$_pmf_ifs"; [ "$_pmf_had_f" = 1 ] || set +f
      echo "protected path forbidden in MINOR_FIX_ALLOWED ($_pmf_entry)"
      return 1
    fi
    _pmf_seen="${_pmf_seen}${_pmf_entry}|"
    if [ -n "$_pmf_list" ]; then
      _pmf_list="${_pmf_list}
${_pmf_entry}"
    else
      _pmf_list="$_pmf_entry"
    fi
  done
  IFS="$_pmf_ifs"; [ "$_pmf_had_f" = 1 ] || set +f
  [ -n "$_pmf_list" ] || { echo "empty MINOR_FIX_ALLOWED"; return 1; }
  printf '%s\n' "$_pmf_list"
  return 0
}

# Verify a diff (either "$pass_sha $head_sha" or "--cached $pass_sha") is non-empty,
# has no control chars / quotes / symlinks / gitlinks / protected paths,
# and touches ONLY exact paths in the newline-separated allowlist.
check_minor_fix_diff() {
  _cmf_mode="$1"
  _cmf_base="$2"
  _cmf_head="$3"
  _cmf_allowed="$4"
  _cmf_raw_z=$(mktemp) || { echo '=== MERGE_BLOCKED: mktemp failed ==='; return 1; }
  _cmf_name_z=$(mktemp) || { rm -f "$_cmf_raw_z"; echo '=== MERGE_BLOCKED: mktemp failed ==='; return 1; }
  if [ "$_cmf_mode" = "cached" ]; then
    _cmf_ok=0
    git -c core.quotePath=false diff --cached --no-renames --raw -z "$_cmf_base" >"$_cmf_raw_z" &&
    git -c core.quotePath=false diff --cached --no-renames --name-only -z "$_cmf_base" >"$_cmf_name_z" && _cmf_ok=1
  else
    _cmf_ok=0
    git -c core.quotePath=false diff --no-renames --raw -z "$_cmf_base" "$_cmf_head" >"$_cmf_raw_z" &&
    git -c core.quotePath=false diff --no-renames --name-only -z "$_cmf_base" "$_cmf_head" >"$_cmf_name_z" && _cmf_ok=1
  fi
  if [ "$_cmf_ok" != 1 ]; then
    rm -f "$_cmf_raw_z" "$_cmf_name_z"
    echo '=== MERGE_BLOCKED: unable to inspect minor-fix diff ==='
    return 1
  fi
  if [ ! -s "$_cmf_raw_z" ] || [ ! -s "$_cmf_name_z" ]; then
    rm -f "$_cmf_raw_z" "$_cmf_name_z"
    echo '=== MERGE_BLOCKED: empty [BUILD:MINOR_FIX] diff is not allowed ==='
    return 1
  fi
  if [ "$(LC_ALL=C tr -cd '\n\r\001-\037\177' <"$_cmf_raw_z" | wc -c)" -ne 0 ] ||
     [ "$(LC_ALL=C tr -cd '\n\r\001-\037\177' <"$_cmf_name_z" | wc -c)" -ne 0 ]; then
    rm -f "$_cmf_raw_z" "$_cmf_name_z"
    echo '=== MERGE_BLOCKED: unparseable control character or newline in minor-fix diff path ==='
    return 1
  fi
  if ! LC_ALL=C tr '\000' '\n' <"$_cmf_raw_z" | awk 'NR%2==1 { if ($0 ~ /^:(120000|160000) / || $0 ~ /^:[0-7]{6} (120000|160000) /) exit 1 }'; then
    rm -f "$_cmf_raw_z" "$_cmf_name_z"
    echo '=== MERGE_BLOCKED: symlink or gitlink change forbidden in [BUILD:MINOR_FIX] ==='
    return 1
  fi
  _cmf_paths=$(LC_ALL=C tr '\000' '\n' <"$_cmf_name_z")
  rm -f "$_cmf_raw_z" "$_cmf_name_z"
  while IFS= read -r _cmf_p; do
    [ -n "$_cmf_p" ] || continue
    case "$_cmf_p" in
      \"*)
        echo "=== MERGE_BLOCKED: quoted or unparseable minor-fix diff path rejected ($_cmf_p) ==="
        return 1 ;;
    esac
    if is_trust_root_path "$_cmf_p"; then
      echo "=== MERGE_BLOCKED: trust root forbidden in [BUILD:MINOR_FIX] ($_cmf_p) ==="
      return 1
    fi
    if is_protected_path "$_cmf_p"; then
      echo "=== MERGE_BLOCKED: protected path forbidden in [BUILD:MINOR_FIX] ($_cmf_p) ==="
      return 1
    fi
    _cmf_found=0
    while IFS= read -r _cmf_allow; do
      if [ -n "$_cmf_allow" ] && [ "$_cmf_p" = "$_cmf_allow" ]; then
        _cmf_found=1
        break
      fi
    done <<EOF
$_cmf_allowed
EOF
    if [ "$_cmf_found" != 1 ]; then
      echo "=== MERGE_BLOCKED: [BUILD:MINOR_FIX] modified file outside MINOR_FIX_ALLOWED ($_cmf_p) ==="
      return 1
    fi
  done <<EOF
$_cmf_paths
EOF
  return 0
}

# ---------------------------------------------------------------------------
# lane/decision policy (Batch 3a): LANE: S|M|L and BATCH-WO S-lane micro-batch rules
# ---------------------------------------------------------------------------
BATCH_WO_MIN_ITEMS=3
BATCH_WO_MAX_ITEMS=8
BATCH_WO_MAX_DIFF_LINES=150

batch_wo_id_valid() {
  case "$1" in
    '') return 1 ;;
  esac
  printf '%s\n' "$1" | grep -Eq '^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$' || return 1
  ! is_placeholder_value "$1" || return 1
  return 0
}

batch_wo_order_ids() {
  _bwo_tip="$1"; _bwo_batch="$2"
  [ -n "$_bwo_tip" ] && [ -n "$_bwo_batch" ] || return 0
  for _bwo_oid in $(order_ids "$_bwo_tip"); do
    [ "$(order_header_field "$_bwo_tip" "$_bwo_oid" "BATCH-WO")" = "$_bwo_batch" ] || continue
    [ "$(order_state "$_bwo_tip" "$_bwo_oid")" != "CANCELLED" ] || continue
    printf '%s\n' "$_bwo_oid"
  done
}

# Count unique non-empty non-placeholder `- [ITEM] <text>` lines inside `## Builder` (reads stdin).
batch_wo_count_items_stream() {
  awk "$PLACEHOLDER_AWK"'
    { sub(/\r$/, "", $0) }
    /^## Builder([[:space:]]|$)/ { in_b=1; next }
    /^## / { if (in_b) exit }
    in_b && /^- \[ITEM\][[:space:]]+/ {
      item=$0
      sub(/^- \[ITEM\][[:space:]]+/, "", item)
      gsub(/^[[:space:]]+|[[:space:]]+$/, "", item)
      if (item != "" && !is_placeholder(item) && !(item in seen)) {
        seen[item]=1
        cnt++
      }
    }
    END { print cnt+0 }'
}

# Validate a single BATCH-WO micro-batch order:
#   - 1 BATCH-WO order = 1 batch (reject 0 or >1 non-CANCELLED orders sharing the same BATCH-WO id)
#   - Header: LANE: S, WORKFLOW: CROSS, RISK: R1|R2, MERGE_POLICY: AUTO_AFTER_PASS, zero Red Line 1/2/DEV WRITE_SCOPE
#   - Body: 3-8 unique non-placeholder `- [ITEM] <text>` sub-items inside `## Builder`
#   - Actual diff (merge-base..HEAD): non-empty, <= 150 lines (added + deleted), no binary/symlink/gitlink, zero Red Line 1/2/DEV paths.
# Prints "BATCH_WO_OK: batch=<id> order=<oid> items=<n> diff_lines=<m>" on stdout and returns 0 on pass.
batch_wo_validate() {
  _bwv_tip="$1"; _bwv_batch="$2"; _bwv_base="$3"; _bwv_head="$4"; _bwv_expect_oid="${5:-}"
  batch_wo_id_valid "$_bwv_batch" || { echo "invalid BATCH-WO id: $_bwv_batch"; return 1; }
  [ -n "$_bwv_tip" ] || { echo "ledger unavailable for BATCH-WO check"; return 1; }
  _bwv_ids=$(batch_wo_order_ids "$_bwv_tip" "$_bwv_batch")
  _bwv_ord_cnt=0
  _bwv_oid=""
  for _bwv_id_it in $_bwv_ids; do
    _bwv_ord_cnt=$((_bwv_ord_cnt + 1))
    _bwv_oid="$_bwv_id_it"
  done
  if [ "$_bwv_ord_cnt" -eq 0 ]; then
    echo "BATCH-WO $_bwv_batch has no active order"; return 1
  fi
  if [ "$_bwv_ord_cnt" -gt 1 ]; then
    echo "BATCH-WO $_bwv_batch must map to exactly 1 order (found $_bwv_ord_cnt: $(echo $_bwv_ids)); do not split a batch across multiple orders"; return 1
  fi
  if [ -n "$_bwv_expect_oid" ] && [ "$_bwv_oid" != "$_bwv_expect_oid" ]; then
    echo "BATCH-WO $_bwv_batch belongs to order #$_bwv_oid, not #$_bwv_expect_oid"; return 1
  fi

  _bwv_lane=$(order_header_field "$_bwv_tip" "$_bwv_oid" LANE)
  _bwv_wf=$(order_header_field "$_bwv_tip" "$_bwv_oid" WORKFLOW)
  _bwv_rk=$(order_header_field "$_bwv_tip" "$_bwv_oid" RISK)
  _bwv_mp=$(order_header_field "$_bwv_tip" "$_bwv_oid" MERGE_POLICY)
  _bwv_ws=$(order_header_field "$_bwv_tip" "$_bwv_oid" WRITE_SCOPE)
  [ "$_bwv_lane" = "S" ] || { echo "BATCH-WO $_bwv_batch order #$_bwv_oid requires LANE: S (got '${_bwv_lane:-M}')"; return 1; }
  [ "$_bwv_wf" = "CROSS" ] || { echo "BATCH-WO $_bwv_batch order #$_bwv_oid requires WORKFLOW: CROSS (got '$_bwv_wf')"; return 1; }
  case "$_bwv_rk" in
    R1|R2) ;;
    *) echo "BATCH-WO $_bwv_batch order #$_bwv_oid forbids RISK: $_bwv_rk (must be R1 or R2)"; return 1 ;;
  esac
  [ "$_bwv_mp" = "AUTO_AFTER_PASS" ] || { echo "BATCH-WO $_bwv_batch order #$_bwv_oid requires MERGE_POLICY: AUTO_AFTER_PASS"; return 1; }
  if write_scope_has_trust_root "$_bwv_ws"; then
    echo "BATCH-WO $_bwv_batch order #$_bwv_oid WRITE_SCOPE touches trust root"; return 1
  fi
  if order_touches_protected "$_bwv_ws"; then
    echo "BATCH-WO $_bwv_batch order #$_bwv_oid WRITE_SCOPE touches Red Line 1 protected path"; return 1
  fi
  if _bwv_r3w=$(write_scope_hits_forced_r3 "$_bwv_ws"); then
    echo "BATCH-WO $_bwv_batch order #$_bwv_oid WRITE_SCOPE intersects Red Line 2 forced R3 path ($_bwv_r3w)"; return 1
  fi

  _bwv_items=$(git show "$_bwv_tip:orders/$_bwv_oid.md" 2>/dev/null | batch_wo_count_items_stream)
  if [ "${_bwv_items:-0}" -lt "$BATCH_WO_MIN_ITEMS" ]; then
    echo "BATCH-WO $_bwv_batch order #$_bwv_oid requires at least $BATCH_WO_MIN_ITEMS '- [ITEM] ...' sub-items in ## Builder (got ${_bwv_items:-0})"; return 1
  fi
  if [ "${_bwv_items:-0}" -gt "$BATCH_WO_MAX_ITEMS" ]; then
    echo "BATCH-WO $_bwv_batch order #$_bwv_oid allows at most $BATCH_WO_MAX_ITEMS '- [ITEM] ...' sub-items in ## Builder (got ${_bwv_items:-0})"; return 1
  fi

  _bwv_mb=$(git merge-base "$_bwv_base" "$_bwv_head" 2>/dev/null) || { echo "cannot compute merge-base for BATCH-WO diff check"; return 1; }
  _bwv_raw=$(git -c core.quotePath=false diff --no-renames --raw "$_bwv_mb" "$_bwv_head" 2>/dev/null) || { echo "cannot inspect BATCH-WO diff"; return 1; }
  [ -n "$_bwv_raw" ] || { echo "BATCH-WO $_bwv_batch has empty diff"; return 1; }
  if printf '%s\n' "$_bwv_raw" | awk '{ if ($1 ~ /120000$/ || $2 ~ /120000$/ || $1 ~ /160000$/ || $2 ~ /160000$/) exit 1 }'; then
    :
  else
    echo "BATCH-WO $_bwv_batch forbids symlinks and gitlinks"; return 1
  fi
  _bwv_paths=$(git -c core.quotePath=false diff --no-renames --name-only "$_bwv_mb" "$_bwv_head" 2>/dev/null) || { echo "cannot list BATCH-WO diff paths"; return 1; }
  while IFS= read -r _bwv_p; do
    [ -n "$_bwv_p" ] || continue
    if is_trust_root_path "$_bwv_p"; then
      echo "BATCH-WO $_bwv_batch diff touches trust root ($_bwv_p)"; return 1
    fi
    if is_protected_path "$_bwv_p"; then
      echo "BATCH-WO $_bwv_batch diff touches Red Line 1 protected path ($_bwv_p)"; return 1
    fi
    if is_forced_r3_path "$_bwv_p"; then
      echo "BATCH-WO $_bwv_batch diff touches Red Line 2 forced R3 path ($_bwv_p)"; return 1
    fi
  done <<EOF
$_bwv_paths
EOF
  _bwv_stat=$(git diff --no-renames --numstat "$_bwv_mb" "$_bwv_head" 2>/dev/null | awk '
    BEGIN { total=0; bin=0 }
    {
      if ($1 == "-" || $2 == "-") { bin=1; exit }
      total += $1 + $2
    }
    END { if (bin) print "BINARY"; else print total }')
  if [ "$_bwv_stat" = "BINARY" ]; then
    echo "BATCH-WO $_bwv_batch forbids binary files"; return 1
  fi
  if [ "${_bwv_stat:-0}" -gt "$BATCH_WO_MAX_DIFF_LINES" ]; then
    echo "BATCH-WO $_bwv_batch net diff exceeds $BATCH_WO_MAX_DIFF_LINES lines (got $_bwv_stat)"; return 1
  fi
  echo "BATCH_WO_OK: batch=$_bwv_batch order=$_bwv_oid items=${_bwv_items:-0} diff_lines=${_bwv_stat:-0}"
  return 0
}

validate_assignment() {
  awk -v cutoff="$LEGACY_MERGE_CUTOFF_ID" -v agents_re="$HS_ALLOWED_AGENTS_RE" "$PLACEHOLDER_AWK"'
    /^## / { if (index($0, "\r") > 0) bad=1; exit }
    {
      if (index($0, "\r") > 0) {
        if (/^PRIORITY:/) pri_bad=1
        bad=1
        next
      }
    }
    /^[A-Z_]+:|^BATCH-WO:/ {
      line=$0
      key=line; sub(/:.*/, "", key)
      value=line; sub(/^[^:]*:[[:space:]]*/, "", value)
      if (key == "AFTER") {
        if (value != "" && value ~ /[[:space:]]$/) bad=1
      } else {
        if (line ~ /[[:space:]]$/) {
          if (key == "PRIORITY") pri_bad=1
          bad=1
        }
      }
      if (++seen[key]>1) {
        if (key == "PRIORITY") pri_bad=1
        bad=1
      }
      f[key]=value
    }
    END {
      if (seen["PRIORITY"]!=1 || f["PRIORITY"] !~ /^P[0-3]$/) { pri_bad=1; bad=1 }
      b=f["BUILDER"]; r=f["REVIEWER"]; mode=f["WORKFLOW"]; risk=f["RISK"]; level=f["COMPLEXITY"]; policy=f["MERGE_POLICY"]
      id=f["ID"]; is_new=(id ~ /^[1-9][0-9]*$/ && (id+0) > cutoff)
      freeRoles=(!seen["BUILDER"] && !seen["REVIEWER"])
      if (seen["LANE"] && f["LANE"] !~ /^(S|M|L)$/) bad=1
      if (seen["BATCH-WO"]) {
        bw=f["BATCH-WO"]
        if (bw !~ /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/ || is_placeholder(bw)) bad=1
        if (f["LANE"] != "S" || mode != "CROSS" || risk !~ /^R[12]$/ || policy != "AUTO_AFTER_PASS") bad=1
      }
      if (!freeRoles && (b !~ ("^(" agents_re ")$") || r !~ ("^(" agents_re ")$"))) bad=1
      if (level !~ /^L[1-4]$/ || risk !~ /^R[1-3]$/ || f["DEPLOY"]!="NO") bad=1
      if (policy !~ /^(AUTO_AFTER_PASS|HUMAN_APPROVAL)$/) bad=1
      if (mode !~ /^(CROSS|SWARM|CRITICAL)$/ || (risk=="R3" && mode!="CRITICAL")) bad=1
      if (mode=="SWARM") {
        if (b!="antigravity" || r!=b || risk!="R1" || level !~ /^L[12]$/ || f["MAX_WORKERS"]!="2" || f["MAX_REVIEW_ROUNDS"]!="2" || policy!="AUTO_AFTER_PASS") bad=1
      } else if (!freeRoles && b==r) bad=1
      if (f["BUILDER_MODEL"] !~ /^(BASIC|STANDARD|ADVANCED)$/ || f["REVIEWER_MODEL"] !~ /^(BASIC|STANDARD|ADVANCED)$/ || seen["MODEL"] || seen["REVIEW_MODEL"]) bad=1
      if ((risk=="R3" || mode=="CRITICAL") && (f["BUILDER_MODEL"]!="ADVANCED" || f["REVIEWER_MODEL"]!="ADVANCED")) bad=1
      if (!is_new) {
        if (mode=="CRITICAL" && policy!="HUMAN_APPROVAL") bad=1
      } else {
        mclass=f["MERGE_CLASS"]; rev=f["REVERSIBLE"]; basis=f["DECISION_BASIS"]
        needed=f["DECISION_NEEDED"]; impact=f["DECISION_IMPACT"]; rec=f["DECISION_RECOMMENDATION"]
        if (seen["MERGE_CLASS"] && mclass !~ /^(APPROVED_IMPL|TRUST_RULE|PERMISSION_EXPAND|LIVE_MONEY|IRREVERSIBLE_DATA|PROD_CONTROL|NEEDS_DECISION|UNCERTAIN)$/) bad=1
        if (seen["REVERSIBLE"] && rev !~ /^(YES|NO)$/) bad=1
        if (policy=="AUTO_AFTER_PASS") {
          if (seen["MERGE_CLASS"] && mclass!="APPROVED_IMPL") bad=1
          if (seen["REVERSIBLE"] && rev!="YES") bad=1
          if (seen["DECISION_NEEDED"] && needed!="") bad=1
          if (mode=="CRITICAL" || risk=="R3") {
            if (mclass!="APPROVED_IMPL" || rev!="YES" || is_placeholder(basis) || f["WRITE_SCOPE"]=="") bad=1
          }
        } else {
          if (is_placeholder(needed) || is_placeholder(impact) || is_placeholder(rec)) bad=1
        }
      }
      if (pri_bad) exit 2
      if (bad) exit 1
    }' "$1" || {
      _rc=$?
      if [ "$_rc" = 2 ]; then
        echo '=== ORDER_INVALID: require exactly one header PRIORITY in P0|P1|P2|P3 (no CR, trailing space, or duplicates; body text ignored) ==='
      else
        echo '=== ORDER_INVALID: check work-orders skill header, tiers, roles, decision fields and risk policy ==='
      fi
      exit 1
    }

  _va_id=$(awk '/^## /{exit} /^ID:/{sub(/^ID:[[:space:]]*/,""); print; exit}' "$1")
  _va_policy=$(awk '/^## /{exit} /^MERGE_POLICY:/{sub(/^MERGE_POLICY:[[:space:]]*/,""); print; exit}' "$1")
  _va_workflow=$(awk '/^## /{exit} /^WORKFLOW:/{sub(/^WORKFLOW:[[:space:]]*/,""); print; exit}' "$1")
  _va_risk=$(awk '/^## /{exit} /^RISK:/{sub(/^RISK:[[:space:]]*/,""); print; exit}' "$1")
  _va_scope=$(awk '/^## /{exit} /^WRITE_SCOPE:/{sub(/^WRITE_SCOPE:[[:space:]]*/,""); print; exit}' "$1")
  _va_batch=$(awk '/^## /{exit} /^BATCH-WO:/{sub(/^BATCH-WO:[[:space:]]*/,""); print; exit}' "$1")
  if [ -n "$_va_batch" ]; then
    if write_scope_has_trust_root "$_va_scope" || order_touches_protected "$_va_scope"; then
      echo "=== ORDER_INVALID: BATCH-WO $_va_batch forbids Red Line 1 protected or trust root paths ==="
      exit 1
    fi
    if _va_br3=$(write_scope_hits_forced_r3 "$_va_scope"); then
      echo "=== ORDER_INVALID: BATCH-WO $_va_batch forbids Red Line 2 forced R3 path ($_va_br3) ==="
      exit 1
    fi
    _va_items=$(batch_wo_count_items_stream <"$1")
    if [ "${_va_items:-0}" -lt "$BATCH_WO_MIN_ITEMS" ] || [ "${_va_items:-0}" -gt "$BATCH_WO_MAX_ITEMS" ]; then
      echo "=== ORDER_INVALID: BATCH-WO $_va_batch requires $BATCH_WO_MIN_ITEMS-$BATCH_WO_MAX_ITEMS unique '- [ITEM] ...' sub-items in ## Builder (got ${_va_items:-0}) ==="
      exit 1
    fi
  fi
  if is_new_merge_policy_id "$_va_id" && [ "$_va_risk" != "R3" ]; then
    if _va_r3_hit=$(write_scope_hits_forced_r3 "$_va_scope"); then
      echo "=== ORDER_INVALID: WRITE_SCOPE intersects forced R3 path ($_va_r3_hit); narrow scope or set RISK: R3 / WORKFLOW: CRITICAL ==="
      exit 1
    fi
  fi
  if [ "$_va_policy" = "AUTO_AFTER_PASS" ]; then
    if write_scope_has_trust_root "$_va_scope"; then
      echo '=== ORDER_INVALID: trust root WRITE_SCOPE requires HUMAN_APPROVAL ==='
      exit 1
    fi
    if is_new_merge_policy_id "$_va_id"; then
      _va_req=0
      [ "$_va_workflow" = "CRITICAL" ] && _va_req=1
      if ! _va_bad=$(write_scope_valid_for_auto "$_va_scope" "$_va_req"); then
        echo "=== ORDER_INVALID: protected or overly broad WRITE_SCOPE requires HUMAN_APPROVAL (${_va_bad:-empty}) ==="
        exit 1
      fi
    fi
  fi
}

validate_actor() {
  case "$ROLE" in builder|reviewer) ;; *) echo '=== INVALID_ROLE ==='; exit 1 ;; esac
  [ -z "$HS_AGENT" ] || printf '%s\n' "$HS_AGENT" | grep -Eq "^(${HS_ALLOWED_AGENTS_RE})$" || { echo '=== INVALID_AGENT ==='; exit 1; }
}

# Newest event for this role wins. START retains the original claim SHA.
# TAKEOVER yields a new STARTED claim SHA equal to the takeover commit SHA.
# Old claims lack a positive "pending" marker, so default to locked.
role_record() {
  git log --format='%H %s' "$1" | awk -v id="$2" -v role="$3" -v agents_re="$HS_ALLOWED_AGENTS_RE" '
    BEGIN { tag=(role=="builder" ? "[ORDER:CLAIM]" : "[ORDER:REVIEWER]") }
    ("#" $3)!=("#" id) {next}
    $2=="[ORDER:RELEASE]" && $4=="role=" role {exit}
    $2=="[ORDER:TAKEOVER]" && $4=="role=" role {
      actor=($5 ~ ("^agent=(" agents_re ")$") ? substr($5,7) : "unknown")
      print actor, "STARTED", $1; exit
    }
    $2=="[ORDER:START]" && $4=="role=" role {
      print substr($5,7), "STARTED", substr($6,7); exit
    }
    $2==tag {
      actor=($4 ~ ("^agent=(" agents_re ")$") ? substr($4,7) : "unknown")
      print actor, (NF==5 && $5=="pending" ? "PENDING" : "LEGACY"), $1
      exit
    }'
}

# Exit 0 if actor ever entered STARTED, TAKEOVER, or LEGACY on role for id.
role_ever_engaged() {
  git log --format='%s' "$1" | awk -v id="$2" -v role="$3" -v actor="$4" '
    BEGIN {
      if (actor=="") exit 1
      tag=(role=="builder" ? "[ORDER:CLAIM]" : "[ORDER:REVIEWER]")
    }
    ("#" $2)!=("#" id) { next }
    $1=="[ORDER:START]" && $3=="role=" role && $4=="agent=" actor { found=1; exit }
    $1=="[ORDER:TAKEOVER]" && $3=="role=" role && ($4=="agent=" actor || $5=="from=" actor) { found=1; exit }
    $1==tag && NF==3 && $3=="agent=" actor { found=1; exit }
    END { exit !found }'
}

claimed_agent() {
  role_record "$@" | cut -d' ' -f1
}

role_summary() {
  _label=$3
  set -- $(role_record "$1" "$2" "$4")
  echo "$_label: ${1:-OPEN}"
  if [ "$#" = 3 ]; then
    echo "${_label}_STATUS: $2"
    echo "${_label}_CLAIM: $3"
  fi
}

open_roles() {
  git show "$1:orders/$2.md" | awk '
    /^## / {exit}
    /^(BUILDER|REVIEWER):/ {fixed=1}
    /^WORKFLOW:[[:space:]]*(CROSS|CRITICAL)$/ {routed=1}
    END {exit !(routed && !fixed)}'
}

order_conflict() {
  echo "ORDER_CONFLICT: $1" >&2
  exit 2
}

# A session keeps its own claim SHA. Never refresh it from the latest owner
# when resuming: the same client may have lost and regained the role.
require_started() {
  [ "$(order_state "$1" "$2")" = CLAIMED ] || order_conflict "not claimed"
  case "$3" in builder|reviewer) ;; *) order_conflict "invalid role" ;; esac
  record=$(role_record "$1" "$2" "$3")
  [ "$record" = "$HS_AGENT STARTED ${HS_CLAIM:-}" ] || order_conflict "start required or stale session"
}

# Two linked TAKEOVER records preserve existing role readers. Only the second
# record is a published ref tip. Its boundary identifies the reviewed tree.
swap_events() {
  sw_log=$(git log --first-parent --format='%H %s' "$1" --grep="^\\[ORDER:TAKEOVER\\] $2 role=reviewer .* reason=bilateral-swap boundary=") || return 1
  printf '%s\n' "$sw_log" |
    awk '$8=="reason=bilateral-swap" {print $1,substr($9,10)}'
}

swap_context() {
  sw_events=$(swap_events "$1" "$2") || order_conflict "cannot read exchange history"
  sw_count=$(printf '%s\n' "$sw_events" | awk 'NF {n++} END {print n+0}')
  sw_boundary=$(printf '%s\n' "$sw_events" | awk 'NR==1 {print $2}')
  if [ "$sw_count" -gt 0 ]; then
    # A free-text takeover reason must never grant a history exception.
    sw_latest=${sw_events%% *}
    sw_left=$(git show -s --format=%s "$sw_latest^")
    sw_right=$(git show -s --format=%s "$sw_latest")
    sw_from=$(printf '%s\n' "$sw_right" | cut -d' ' -f5 | cut -d= -f2)
    sw_to=$(printf '%s\n' "$sw_right" | cut -d' ' -f4 | cut -d= -f2)
    case "$sw_left" in
      "[ORDER:TAKEOVER] $2 role=builder agent=$sw_from from=$sw_to prev="*" reason=bilateral-swap boundary=$sw_boundary") ;;
      *) order_conflict "incomplete paired exchange" ;;
    esac
    [ "$sw_to" != "$sw_from" ] && [ -n "$sw_boundary" ] ||
      order_conflict "invalid paired exchange"
  fi
}

swap_pair() {
  sw_b=$(role_record "$1" "$2" builder)
  sw_r=$(role_record "$1" "$2" reviewer)
  sw_builder=${sw_b%% *}
  sw_reviewer=${sw_r%% *}
  case "$sw_b:$sw_r" in *" STARTED "*:*" STARTED "*) ;; *) return 1 ;; esac
  case "$sw_builder:$sw_reviewer" in unknown:*|*:unknown) return 1 ;; esac
  [ "$sw_builder" != "$sw_reviewer" ]
}

# Both refs advance or neither does. A racing READY or ledger write invalidates
# this exchange. Never retry with fresh claims on behalf of an old session.
swap_publish() {
  sw_old=$1; sw_new=$2; sw_reason=$3
  swap_pair "$_snapshot" "$_plan" || order_conflict "two distinct started roles required"
  [ "$(git show -s --format='%P %T' "$sw_new")" = "$sw_old $(git rev-parse "$sw_old^{tree}")" ] ||
    order_conflict "exchange cannot change code"
  sw_tree=$(git rev-parse "$_snapshot^{tree}")
  sw_body=$(printf 'requested_by=%s\nreason=%s\nreview=cross-reviewed\nprevious_head=%s' "$HS_AGENT" "$sw_reason" "$sw_old")
  sw_bc=$(git commit-tree "$sw_tree" -p "$_snapshot" -m "[ORDER:TAKEOVER] $_plan role=builder agent=$sw_reviewer from=$sw_builder prev=${sw_b##* } reason=bilateral-swap boundary=$sw_new" -m "$sw_body")
  sw_rc=$(git commit-tree "$sw_tree" -p "$sw_bc" -m "[ORDER:TAKEOVER] $_plan role=reviewer agent=$sw_builder from=$sw_reviewer prev=${sw_r##* } reason=bilateral-swap boundary=$sw_new" -m "$sw_body")
  git push --atomic --force-with-lease="refs/heads/$BRANCH:$sw_old" --force-with-lease="refs/heads/$ORDER_LEDGER:$_snapshot" origin "$sw_new:refs/heads/$BRANCH" "$sw_rc:refs/heads/$ORDER_LEDGER" ||
    order_conflict "atomic swap failed; check both remote refs before retry"
  printf 'ROLE_SWAP: %s\nBOUNDARY: %s\nBUILDER: %s\nBUILDER_CLAIM: %s\nREVIEWER: %s\nREVIEWER_CLAIM: %s\n' "$_plan" "$sw_new" "$sw_reviewer" "$sw_bc" "$sw_builder" "$sw_rc"
}

# Count separate verdicts, never infer progress from the printed round number.
swap_review_prepare() {
  sw_action=normal
  [ -n "${_plan:-}" ] && [ -n "${_snapshot:-}" ] && open_roles "$_snapshot" "$_plan" || return 0
  swap_context "$_snapshot" "$_plan"
  sw_subject=$(head -n 1 "$TMP_REV")
  case "$sw_subject" in
    "[REVIEW:PASS]"*)
      [ "$sw_count" -gt 0 ] || return 0
      swap_pair "$_snapshot" "$_plan" || order_conflict "cross-review requires two clients"
      sw_ready=$(git rev-parse HEAD)
      swap_validate_ready "$sw_ready" "$sw_boundary" "$sw_b"
      grep -Fxq "READY: $sw_ready" "$TMP_REV" && grep -Fxq "REVIEWER: $sw_reviewer" "$TMP_REV" ||
        order_conflict "PASS must bind the current READY and reviewer"
      if grep -q '^MINOR_FIX_ALLOWED:' "$TMP_REV"; then order_conflict "swapped changes require review"; fi
      if [ "$(order_header_field "$_snapshot" "$_plan" RISK)" = R3 ] ||
         [ "$(order_header_field "$_snapshot" "$_plan" MERGE_POLICY)" = HUMAN_APPROVAL ]; then
        [ "$(grep '^MERGE:' "$TMP_REV")" = 'MERGE: HOLD' ] || order_conflict "swapped high-risk work requires MERGE: HOLD"
      fi
      printf '\nCROSS_REVIEW: %s %s\n' "$sw_boundary" "${sw_r##* }" >> "$TMP_REV" ;;
    "[REVIEW:FIX:"*)
      is_new_merge_policy_id "$_plan" || return 0
      swap_pair "$_snapshot" "$_plan" || return 0
      sw_round=$(printf '%s\n' "$sw_subject" | sed -n 's/^\[REVIEW:FIX:\([0-9][0-9]*\)\].*/\1/p')
      case "$(git log -1 --format=%s)" in "[BUILD:READY:$sw_round]"*) ;; *) return 0 ;; esac
      if [ "$sw_count" -gt 0 ]; then
        swap_validate_ready HEAD "$sw_boundary" "$sw_b"
      fi
      if [ "$sw_count" -ge 2 ]; then
        sw_action=escalate
        printf '[REVIEW:ESCALATE] Two exchanges exhausted; owner decision required\n\n' > "$TMP_REV.cap"
        cat "$TMP_REV" >> "$TMP_REV.cap"
        mv "$TMP_REV.cap" "$TMP_REV"
        return 0
      fi
      sw_range=HEAD
      [ -z "$sw_boundary" ] || sw_range="$sw_boundary..HEAD"
      sw_prev=$(git log --first-parent --format=%s "$sw_range" | awk '/^\[REVIEW:/ {print; exit}')
      case "$sw_prev" in "[REVIEW:FIX:"*) sw_action=swap ;; esac
      if grep -Eq '^SWAP_REQUEST: .+' "$TMP_REV" ||
         git log -1 --format=%B HEAD | grep -Eq '^SWAP_REQUEST: .+'; then sw_action=swap; fi ;;
  esac
}

swap_validate_ready() {
  case "$(git log -1 --format=%s "$1")" in "[BUILD:READY:"*) ;; *) order_conflict "fresh READY required" ;; esac
  git merge-base --is-ancestor "$2" "$1" &&
    [ "$(git rev-parse "$1^{tree}")" != "$(git rev-parse "$2^{tree}")" ] &&
    [ "$(git log -1 --format=%B "$1" | grep '^SWAP_BUILDER:')" = "SWAP_BUILDER: $2 $3" ] ||
      order_conflict "new work by the current builder required after exchange"
}

guard_session() {
  case "$BRANCH" in feat/plan-[0-9]*-*) ;; *) return 0 ;; esac
  _plan=${BRANCH#feat/plan-}
  _plan=${_plan%%-*}
  _snapshot=$(ledger_fetch) || order_conflict "ledger unavailable"
  # Standalone handshake repositories may not have a queue.
  if [ -z "$_snapshot" ]; then
    [ -z "${HS_CLAIM:-}" ] && ! git rev-parse --verify -q "origin/$ORDER_LEDGER" >/dev/null ||
      order_conflict "ledger unavailable"
    return 0
  fi
  if ! git cat-file -e "$_snapshot:orders/$_plan.md" 2>/dev/null; then
    [ -z "${HS_CLAIM:-}" ] || order_conflict "missing order"
    return 0
  fi
  if open_roles "$_snapshot" "$_plan"; then
    [ "$(order_field "$_snapshot" "$_plan" BRANCH)" = "$BRANCH" ] || order_conflict "wrong branch"
    require_started "$_snapshot" "$_plan" "$1"
  fi
}

# order_names_worker <TIP> <ID>: exit 0 and print the word when the Builder brief names a client or model.
# File paths such as .claude/skills or CLAUDE.md do not count. When unsure it reports a match.
order_names_worker() {
  git show "$1:orders/$2.md" | awk '/^## Builder/{f=1; next} /^## /{f=0} f' |
    sed -E 's#[A-Za-z0-9_.*-]*/[A-Za-z0-9_./*-]*##g; s/(CLAUDE|GEMINI|AGENTS)\.md//g' |
    grep -oiE '(^|[^a-z])(claude|codex|antigravity|gemini|gpt|opus|sonnet|haiku|fable|deepseek|qwen|grok|llama|mistral)([^a-z]|$)' | grep -oiE '[a-z]+' | head -n 1 | grep .
}

# scopes_overlap <SCOPE_A> <SCOPE_B>: exit 0 when two WRITE_SCOPE lists may share a file.
# Text before the first wildcard is compared. A missing scope may touch anything.
scopes_overlap() {
  HS_A="$1" HS_B="$2" LC_ALL=C awk '
    function clean(s) { gsub(/^[ \t]+|[ \t\r]+$/, "", s); sub(/\/$/, "", s); return s }
    function fixed(s) { return match(s, /[*?]/) ? substr(s, 1, RSTART-1) : s }
    function open(s) { return s ~ /[*?]/ }
    function hits(a, b,    x, y) {
      x=fixed(a); y=fixed(b)
      if (x==y || (open(a) && x=="") || (open(b) && y=="")) return 1
      # "a/b" also covers "a/b/c" when it names a folder.
      if (index(y, open(a) ? x : x "/")==1) return 1
      if (index(x, open(b) ? y : y "/")==1) return 1
      return 0
    }
    BEGIN {
      n=split(ENVIRON["HS_A"], a, ","); m=split(ENVIRON["HS_B"], b, ",")
      for (i=1; i<=n; i++) if (clean(a[i])!="") na++
      for (j=1; j<=m; j++) if (clean(b[j])!="") nb++
      if (!na || !nb) exit 0
      for (i=1; i<=n; i++) for (j=1; j<=m; j++)
        if (clean(a[i])!="" && clean(b[j])!="" && hits(clean(a[i]), clean(b[j]))) exit 0
      exit 1
    }'
}

# fetch_branch_ref_strict <BRANCH> -> sets FETCHED_BRANCH_REF to origin/<BRANCH> or "" (only when exit code 2).
# Fails closed on network/auth errors ([177-9]).
fetch_branch_ref_strict() {
  _fbr_branch="$1"
  FETCHED_BRANCH_REF=""
  [ -n "$_fbr_branch" ] || return 0
  _fbr_rc=0
  git ls-remote --exit-code --heads origin "$_fbr_branch" >/dev/null 2>&1 || _fbr_rc=$?
  case "$_fbr_rc" in
    0)
      git fetch -q origin "+refs/heads/$_fbr_branch:refs/remotes/origin/$_fbr_branch" || order_conflict "cannot fetch origin/$_fbr_branch"
      FETCHED_BRANCH_REF="origin/$_fbr_branch" ;;
    2) FETCHED_BRANCH_REF="" ;;
    *) order_conflict "git ls-remote failed for $_fbr_branch (rc=$_fbr_rc)" ;;
  esac
}

# factory_verify_stall <LEDGER_TIP> <ID> <builder|reviewer>
# Re-fetches branch/base and refuses takeover/grab unless it is currently ROLE's turn AND past unified deadline ([177-4]).
factory_verify_stall() {
  _fvs_tip="$1"; _fvs_id="$2"; _fvs_role="$3"
  _fvs_branch=$(order_header_field "$_fvs_tip" "$_fvs_id" BRANCH)
  _fvs_base=$(order_header_field "$_fvs_tip" "$_fvs_id" BASE)
  _fvs_bref=""
  if [ -n "$_fvs_base" ]; then
    guard_base "$_fvs_base"
    _fvs_brc=0
    git ls-remote --exit-code --heads origin "$_fvs_base" >/dev/null 2>&1 || _fvs_brc=$?
    case "$_fvs_brc" in
      0)
        git fetch -q origin "+refs/heads/$_fvs_base:refs/remotes/origin/$_fvs_base" || order_conflict "cannot fetch origin/$_fvs_base"
        _fvs_bref="origin/$_fvs_base" ;;
      2) _fvs_bref="" ;;
      *) order_conflict "git ls-remote failed for $_fvs_base (rc=$_fvs_brc)" ;;
    esac
  fi
  fetch_branch_ref_strict "$_fvs_branch"
  _fvs_ref="$FETCHED_BRANCH_REF"
  _fvs_wait=$(resolve_wait_role "$_fvs_ref" "$_fvs_id" "$_fvs_tip" "$_fvs_bref")
  [ "$_fvs_wait" = "$_fvs_role" ] || order_conflict "turn is not $_fvs_role (waiting on $_fvs_wait); refusing factory takeover"
  if order_is_stacked_waiting "$_fvs_tip" "$_fvs_id" "$_fvs_ref"; then
    order_conflict "order $_fvs_id is stacked waiting on upstream; exempt from stall takeover"
  fi
  _fvs_out=$(compute_takeover_deadline "$_fvs_ref" "$_fvs_role" "$_fvs_tip" "$_fvs_id" "$_fvs_bref")
  _fvs_dead=$(printf '%s' "$_fvs_out" | awk '{print $1}')
  _fvs_now=$(now_epoch)
  if [ "${_fvs_dead:-0}" -le 0 ] || [ "$_fvs_now" -lt "$_fvs_dead" ]; then
    order_conflict "order $_fvs_id is not stalled yet (deadline=${_fvs_dead:-0}, now=$_fvs_now); refusing factory takeover"
  fi
}

change_role() {
  ROLE=${2:?missing role}
  ID=${3:?missing ID}
  expected=${4:?missing claim SHA}
  validate_actor
  [ -n "$HS_AGENT" ] || order_conflict "identity required"
  case "$ID" in *[!0-9]*) order_conflict "invalid ID" ;; esac
  TIP=$(ledger_fetch)
  [ -n "$TIP" ] && open_roles "$TIP" "$ID" || order_conflict "not an open assignment"
  state=$(order_state "$TIP" "$ID")
  case "$state:$ROLE" in
    CLAIMED:*|NEW:reviewer) ;;
    *) order_conflict "$state" ;;
  esac
  other=builder; tag=REVIEWER
  if [ "$ROLE" = builder ]; then other=reviewer; tag=CLAIM; fi
  set -- $(role_record "$TIP" "$ID" "$ROLE")
  [ "$#" = 3 ] && [ "$3" = "$expected" ] || order_conflict "stale claim"
  [ "$2" != STARTED ] || order_conflict "already started"
  if [ "$CMD" = order-confirm-unstarted ]; then
    [ "$1:$2" = "$HS_AGENT:LEGACY" ] || order_conflict "legacy holder only"
  else
    [ "$CMD" = order-start ] || [ "$2" = PENDING ] || order_conflict "legacy claim locked"
    if [ "$CMD" = order-grab ]; then
      [ "$1" != "$HS_AGENT" ] || order_conflict "already held"
    else
      [ "$1" = "$HS_AGENT" ] || order_conflict "wrong holder"
    fi
  fi
  peer=$(claimed_agent "$TIP" "$ID" "$other")
  _cr_self_ok=0
  if [ "$CMD" = order-start ] && [ "$ROLE" = reviewer ] && [ "$peer" = "$HS_AGENT" ]; then
    _cr_sr_info=$(self_review_take_info "$expected")
    _cr_is_sr=$(printf '%s' "$_cr_sr_info" | cut -f1)
    _cr_b_claim=$(role_record "$TIP" "$ID" builder | cut -d' ' -f3)
    if [ "$_cr_is_sr" = "1" ] && [ -n "$_cr_b_claim" ] && [ "$_cr_b_claim" != "$expected" ]; then
      _cr_self_ok=1
    fi
  fi
  if [ "$_cr_self_ok" != "1" ]; then
    case "$peer" in unknown|"$HS_AGENT") order_conflict "independent roles required" ;; esac
    if role_ever_engaged "$TIP" "$ID" "$other" "$HS_AGENT"; then
      order_conflict "independent roles required"
    fi
  fi
  if [ "$CMD" = order-grab ] && [ "${HS_FACTORY:-}" = 1 ]; then
    factory_verify_stall "$TIP" "$ID" "$ROLE"
  fi
  case "$CMD" in
    order-start)
      [ "$state" = CLAIMED ] || order_conflict "missing builder"
      subject="[ORDER:START] $ID role=$ROLE agent=$HS_AGENT claim=$expected" ;;
    order-release) subject="[ORDER:RELEASE] $ID role=$ROLE agent=$HS_AGENT claim=$expected" ;;
    *) subject="[ORDER:$tag] $ID agent=$HS_AGENT pending" ;;
  esac
  CLAIM_TIP=$TIP
  _cr_extra=""
  if [ "$ROLE" = builder ] && { [ "$CMD" = order-grab ] || [ "$CMD" = order-confirm-unstarted ]; }; then
    _cr_sm=$(stack_claim_meta "$TIP" "$ID")
    if [ -n "$_cr_sm" ]; then
      _cr_on=$(printf '%s' "$_cr_sm" | cut -f1)
      _cr_sb=$(printf '%s' "$_cr_sm" | cut -f2)
      _cr_extra=$(printf 'stack_on=%s\nstack_base=%s' "$_cr_on" "$_cr_sb")
    fi
  fi
  HS_LEDGER_EXTRA_BODY="$_cr_extra" ledger_commit "$subject"
  order_summary "$_obj" "$ID" "$ROLE"
}


assigned_order() {
  # Legacy orders without a route are available only in explicit legacy mode.
  if open_roles "$1" "$2"; then
    [ -n "$HS_AGENT" ] || return 1
    _owner=$(claimed_agent "$1" "$2" builder)
    if [ "$3" = builder ]; then
      _review=$(claimed_agent "$1" "$2" reviewer)
      [ "$_review" != unknown ] && [ "$_review" != "$HS_AGENT" ] || return 1
      if role_ever_engaged "$1" "$2" reviewer "$HS_AGENT"; then return 1; fi
      [ -z "$_owner" ] || [ "$_owner" = "$HS_AGENT" ]
    else
      [ "$_owner" != unknown ] && [ "$_owner" != "$HS_AGENT" ] || return 1
      if role_ever_engaged "$1" "$2" builder "$HS_AGENT"; then return 1; fi
      _review=$(claimed_agent "$1" "$2" reviewer)
      [ -z "$_review" ] || [ "$_review" = "$HS_AGENT" ]
    fi
    return $?
  fi
  git show "$1:orders/$2.md" | awk -v actor="$HS_AGENT" -v role="$3" '
    /^## / {exit}
    /^BUILDER:/ {b=$2}
    /^REVIEWER:/ {r=$2}
    /^WORKFLOW:/ {mode=$2}
    END {
      if (!b && !r && !mode) exit (actor!="")
      if (actor=="" || (mode=="SWARM" && role=="reviewer")) exit 1
      exit (actor != (role=="builder" ? b : r))
    }'
}

order_summary() {
  if open_roles "$1" "$2"; then
    role_summary "$1" "$2" BUILDER builder
    role_summary "$1" "$2" REVIEWER reviewer
  fi
  git show "$1:orders/$2.md" | awk -v role="$3" '
    /^## / {exit}
    /^(TITLE|BUILDER|REVIEWER|WORKFLOW|COMPLEXITY|RISK|PRIORITY|LANE|BATCH-WO|MERGE_POLICY|DEPLOY|MODEL_WHY|DESIGN_REF|WRITE_SCOPE|MAX_WORKERS|MAX_REVIEW_ROUNDS|AFTER|VERSION|MERGE_CLASS|DECISION_BASIS|REVERSIBLE|DECISION_NEEDED|DECISION_IMPACT|DECISION_RECOMMENDATION):/ {print}
    /^LANE:/ {has_lane=1}
    /^(BUILDER_MODEL|MODEL):/ {b=toupper($2)}
    /^(REVIEWER_MODEL|REVIEW_MODEL):/ {r=toupper($2)}
    END {
      if (!has_lane) print "LANE: M"
      if (!b) b="-"
      if (!r) r=b
      print "BUILDER_MODEL: " b
      print "REVIEWER_MODEL: " r
      print "RECOMMENDED_TIER: " (role=="reviewer" ? r : b)
    }'
  print_order_priority_meta "$1" "$2"
}

# review_carries_over <REVIEW_BASE> <MAIN_SHA> <READY_SHA>
# carryover/factory policy: exit 0 only when the trusted checker finds no common file between main's changes
# since REVIEW_BASE and the reviewed change, and no payment code, configuration, verification script
# or order rule on either side. Any doubt or failure exits 1.
review_carries_over() {
  # Only the local gate re-tests the change on top of the current main.
  [ "${HS_CI_MODE:-local}" = local ] || { echo 'REVIEW_CARRYOVER: refused (needs HS_CI_MODE=local)'; return 1; }
  _rc_root=$(git rev-parse --show-toplevel) && _rc_dir=$(mktemp -d) || return 1
  _rc_out=""
  # Never run the candidate's or the workspace's copy.
  if hs_extract_trusted_file "$2" "$_rc_dir/review-carryover.mjs" scripts/collab/review-carryover.mjs scripts/review-carryover.mjs core/review-carryover.mjs >/dev/null && \
     hs_extract_trusted_file "$2" "$_rc_dir/config-loader.mjs" core/config-loader.mjs scripts/collab/config-loader.mjs .agents/skills/git-handshake/scripts/config-loader.mjs >/dev/null; then
    _rc_out=$(cd "$_rc_root" && env -u NODE_OPTIONS -u NODE_PATH node "$_rc_dir/review-carryover.mjs" \
      --base "$1" --main "$2" --ready "$3" 2>/dev/null) || _rc_out="CARRYOVER_NO ${_rc_out:-checker failed}"
  else
    _rc_out='CARRYOVER_NO checker or config-loader missing on main'
  fi
  rm -rf "$_rc_dir"
  case "$_rc_out" in
    "CARRYOVER_OK base=$1 main=$2 ready=$3 "*) return 0 ;;
  esac
  printf 'REVIEW_CARRYOVER: refused (%s)\n' "$(printf '%s\n' "$_rc_out" | sed -E '1!d; s/^(CARRYOVER_NO )+//')"
  return 1
}

# merge-pr leaves the reused review BASE here so that order-done can record it.
carryover_note_file() {
  printf '%s/hs-review-carryover-%s' "$(cd "$(git rev-parse --git-common-dir)" && pwd)" "$1"
}

# Do not allow the automatic merge command to override a human-only assignment,
# legacy CRITICAL orders (legacy orders), protected paths, missing evidence, or stale PASS.
guard_order_merge() {
  _gom_branch="$1"
  _gom_base="${2:-main}"
  _gom_head="${3:-}"
  _gom_tip="${4:-}"
  MERGED_LEDGER_TIP=""
  MERGED_ORDER_ID=""
  MERGED_CHECK_LEDGER=0
  MERGED_IS_NEW_POLICY=0
  MERGED_AMENDS=""
  MERGED_BUILDER_REC=""
  MERGED_REVIEWER_REC=""
  CARRIED_BASE=""
  CARRIED_MAIN=""
  STACK_SYNC_VERIFIED=0
  BYPASS_VERIFIED=0

  _ledger=$(ledger_fetch)
  [ -n "$_ledger" ] || { echo '=== MERGE_BLOCKED: order ledger unavailable ==='; exit 1; }

  # Enforce protected paths, trust root, symlinks, and gitlinks on ALL branches
  # (including unordered non-feat/plan-* branches and legacy legacy orders) BEFORE early return ([policy-1],[policy-3]).
  [ -n "$_gom_head" ] || { echo '=== MERGE_BLOCKED: missing PR HEAD SHA ==='; exit 1; }
  read_diff_paths_checked "$_gom_base" "$_gom_head"
  if [ "${HS_BY_DELEGATE:-0}" = "1" ]; then
    while IFS= read -r _dg_f; do
      [ -n "$_dg_f" ] || continue
      if is_non_delegable_path "$_dg_f"; then
        echo "=== MERGE_BLOCKED: delegate cannot merge non-delegable/protected path ($_dg_f) ==="
        exit 1
      fi
    done <<EOF
$DIFF_PATHS
EOF
    echo '=== MERGE_BLOCKED: delegate cannot authorize merges ==='
    exit 1
  fi

  _match_count=0
  _matched_id=""
  for _oid in $(order_ids "$_ledger"); do
    [ "$(order_header_field "$_ledger" "$_oid" BRANCH)" = "$_gom_branch" ] || continue
    _match_count=$((_match_count + 1))
    _matched_id="$_oid"
  done
  if [ "$_match_count" -gt 1 ]; then
    echo "=== MERGE_BLOCKED: ambiguous orders for branch $_gom_branch ==="
    exit 1
  fi
  if [ "$_match_count" -eq 0 ]; then
    case "$_gom_branch" in
      feat/plan-*)
        echo "=== MERGE_BLOCKED: missing order record for $_gom_branch ==="
        exit 1 ;;
    esac
    if _un_r3=$(diff_hits_forced_r3 "$DIFF_PATHS"); then
      echo "=== MERGE_BLOCKED: unordered branch touches forced R3 path ($_un_r3); open an R3 CRITICAL order ==="
      exit 1
    fi
    if [ -n "${HS_BYPASS_GRANT:-}" ]; then
      if ! _vbg_err=$(verify_bypass_grant "$_ledger" "$HS_BYPASS_GRANT" "${HS_AGENT:-}" "" "" "$DIFF_PATHS" "${HS_FACTORY:-0}" 1 ""); then
        echo "=== MERGE_BLOCKED: bypass rejected ($_vbg_err) ==="
        exit 1
      fi
      BYPASS_VERIFIED=1
      echo "BYPASS_AUTHORIZED: grant=$HS_BYPASS_GRANT branch=$_gom_branch"
    fi
    return 0
  fi

  _policy=$(order_header_field "$_ledger" "$_matched_id" MERGE_POLICY)
  _workflow=$(order_header_field "$_ledger" "$_matched_id" WORKFLOW)
  _risk=$(order_header_field "$_ledger" "$_matched_id" RISK)
  swap_context "$_ledger" "$_matched_id"
  if [ "$sw_count" -gt 0 ]; then
    [ "$_risk" != R3 ] && [ "$_workflow" = CROSS ] && [ -z "${HS_BYPASS_GRANT:-}" ] ||
      order_conflict "MERGE_BLOCKED: exchanged critical work requires manual approval; no bypass"
    swap_pair "$_ledger" "$_matched_id" || order_conflict "MERGE_BLOCKED: distinct clients required"
    case "$(git log -1 --format=%s "$_gom_head")" in "[REVIEW:PASS]"*) ;; *) order_conflict "fresh PASS required" ;; esac
    [ "$(git log -1 --format=%B "$_gom_head" | grep '^CROSS_REVIEW:')" = "CROSS_REVIEW: $sw_boundary ${sw_r##* }" ] ||
      order_conflict "MERGE_BLOCKED: invalid cross-review receipt"
    swap_validate_ready "$_gom_head^" "$sw_boundary" "$sw_b"
  fi

  # Legacy cutoff: legacy orders (including modern merge policy itself) and non-numeric IDs never auto-convert.
  if ! is_new_merge_policy_id "$_matched_id"; then
    if [ -n "${HS_BYPASS_GRANT:-}" ]; then
      echo "=== MERGE_BLOCKED: bypass grant is not supported for legacy order $_matched_id (<= $LEGACY_MERGE_CUTOFF_ID) ==="
      exit 1
    fi
    _p_clean=$(printf '%s' "$_policy" | tr -d '\r' | sed -E 's/[[:space:]]+$//')
    _w_clean=$(printf '%s' "$_workflow" | tr -d '\r' | sed -E 's/[[:space:]]+$//')
    _r_clean=$(printf '%s' "$_risk" | tr -d '\r' | sed -E 's/[[:space:]]+$//')
    case "$_p_clean:$_w_clean:$_r_clean" in
      HUMAN_APPROVAL:*|*:CRITICAL:*|*:*:R3)
        echo '=== MERGE_BLOCKED: owner approval and manual merge required ==='; exit 1 ;;
    esac
    if [ "$_p_clean" != "$_policy" ] || [ "$_w_clean" != "$_workflow" ] || [ "$_r_clean" != "$_risk" ]; then
      echo "=== MERGE_BLOCKED: CR or trailing whitespace in order $_matched_id policy header ==="
      exit 1
    fi
    if [ "$(order_state "$_ledger" "$_matched_id")" = "CLAIMED" ]; then
      MERGED_LEDGER_TIP="$_ledger"
      MERGED_ORDER_ID="$_matched_id"
      MERGED_CHECK_LEDGER=1
    fi
    return 0
  fi

  # --- modern merge policy policy for new orders (new-policy orders) ---
  order_header_is_strict "$_ledger" "$_matched_id" || {
    echo "=== MERGE_BLOCKED: malformed, CR, trailing-space, or duplicate header field in order $_matched_id ==="
    exit 1
  }
  [ "$(order_state "$_ledger" "$_matched_id")" = "CLAIMED" ] || {
    echo "=== MERGE_BLOCKED: order $_matched_id is not CLAIMED ==="
    exit 1
  }
  # extended policy (rule ⑥ & ⑨): bottom-up merge order + upstream invalidation check.
  for _gom_dep in $(order_header_field "$_ledger" "$_matched_id" AFTER | tr ',' ' '); do
    _gom_dep=$(printf '%s' "$_gom_dep" | sed -E 's/^[[:space:]]+//; s/[[:space:]]+$//')
    [ -n "$_gom_dep" ] || continue
    if [ "$(order_state "$_ledger" "$_gom_dep")" != "DONE" ]; then
      echo "=== MERGE_BLOCKED: upstream order $_gom_dep is not DONE (stacked PR must merge bottom-up) ==="
      exit 1
    fi
  done
  if _gom_sui=$(stack_upstream_invalidated "$_ledger" "$_matched_id" "$_gom_head"); then
    echo "=== MERGE_BLOCKED: STACK_UPSTREAM_INVALIDATED ($_gom_sui); re-review required ==="
    exit 1
  fi
  _ord_base=$(order_header_field "$_ledger" "$_matched_id" BASE)
  _ord_deploy=$(order_header_field "$_ledger" "$_matched_id" DEPLOY)
  _bmodel=$(order_header_field "$_ledger" "$_matched_id" BUILDER_MODEL)
  _rmodel=$(order_header_field "$_ledger" "$_matched_id" REVIEWER_MODEL)
  _mclass=$(order_header_field "$_ledger" "$_matched_id" MERGE_CLASS)
  _basis=$(order_header_field "$_ledger" "$_matched_id" DECISION_BASIS)
  _rev=$(order_header_field "$_ledger" "$_matched_id" REVERSIBLE)
  _needed=$(order_header_field "$_ledger" "$_matched_id" DECISION_NEEDED)
  _scope=$(order_header_field "$_ledger" "$_matched_id" WRITE_SCOPE)

  [ "$_ord_base" = "$HS_DEFAULT_BRANCH" ] && [ "$_ord_deploy" = "NO" ] || {
    echo "=== MERGE_BLOCKED: order $_matched_id requires BASE: $HS_DEFAULT_BRANCH and DEPLOY: NO ==="
    exit 1
  }
  case "$_policy" in
    AUTO_AFTER_PASS) ;;
    HUMAN_APPROVAL)
      echo '=== MERGE_BLOCKED: owner approval and manual merge required ==='; exit 1 ;;
    *)
      echo "=== MERGE_BLOCKED: invalid or missing MERGE_POLICY for order $_matched_id ==="; exit 1 ;;
  esac

  case "$_workflow:$_risk" in
    CRITICAL:R3|CRITICAL:R1|CRITICAL:R2|CROSS:R1|CROSS:R2|SWARM:R1) ;;
    *)
      echo "=== MERGE_BLOCKED: invalid WORKFLOW/RISK combination ($_workflow/$_risk) ==="
      exit 1 ;;
  esac

  if [ "$_workflow" = "CRITICAL" ] || [ "$_risk" = "R3" ]; then
    [ "$_bmodel" = "ADVANCED" ] && [ "$_rmodel" = "ADVANCED" ] || {
      echo '=== MERGE_BLOCKED: R3/CRITICAL requires both BUILDER_MODEL and REVIEWER_MODEL to be ADVANCED ==='
      exit 1
    }
    [ "$_mclass" = "APPROVED_IMPL" ] && [ "$_rev" = "YES" ] && ! is_placeholder_value "$_basis" || {
      echo '=== MERGE_BLOCKED: CRITICAL AUTO_AFTER_PASS requires MERGE_CLASS: APPROVED_IMPL, REVERSIBLE: YES, and concrete DECISION_BASIS ==='
      exit 1
    }
    if ! _bad_ws=$(write_scope_valid_for_auto "$_scope" 1); then
      echo "=== MERGE_BLOCKED: invalid, broad, or protected WRITE_SCOPE requires HOLD (${_bad_ws:-empty}) ==="
      exit 1
    fi
  else
    if { [ -n "$_mclass" ] && [ "$_mclass" != "APPROVED_IMPL" ]; } ||
       { [ -n "$_rev" ] && [ "$_rev" != "YES" ]; }; then
      echo '=== MERGE_BLOCKED: conflicting decision classification for AUTO_AFTER_PASS ==='
      exit 1
    fi
    if ! _bad_ws=$(write_scope_valid_for_auto "$_scope" 0); then
      echo "=== MERGE_BLOCKED: protected or overly broad WRITE_SCOPE requires HUMAN_APPROVAL (${_bad_ws:-empty}) ==="
      exit 1
    fi
  fi
  if [ -n "$_needed" ]; then
    echo '=== MERGE_BLOCKED: order has pending DECISION_NEEDED; owner decision required ==='
    exit 1
  fi

  # Cross-client independent Reviewer verification from ledger.
  # For new-policy orders CROSS/CRITICAL, fixed-role assignments are strictly rejected ([policy-2]).
  _b_rec=""
  _r_rec=""
  _r_agent=""
  _gom_self_review=0
  if [ "$_workflow" != "SWARM" ]; then
    open_roles "$_ledger" "$_matched_id" || {
      echo '=== MERGE_BLOCKED: open_roles required for new-policy orders CROSS/CRITICAL orders ==='
      exit 1
    }
    _b_rec=$(role_record "$_ledger" "$_matched_id" builder)
    _r_rec=$(role_record "$_ledger" "$_matched_id" reviewer)
    set -- $_b_rec
    _b_agent="${1:-}"; _b_status="${2:-}"; _b_claim="${3:-}"
    set -- $_r_rec
    _r_agent="${1:-}"; _r_status="${2:-}"; _r_claim="${3:-}"
    if [ "$_b_status" != "STARTED" ] || ! printf '%s\n' "$_b_agent" | grep -Eq "^(${HS_ALLOWED_AGENTS_RE})$"; then
      echo '=== MERGE_BLOCKED: builder role is not STARTED with a valid client identity ==='; exit 1
    fi
    if [ -n "${HS_BYPASS_GRANT:-}" ]; then
      : # Validated strictly by verify_bypass_grant below; Red Line 1 protected paths are never bypassed.
    else
    if [ "$_r_status" != "STARTED" ] || ! printf '%s\n' "$_r_agent" | grep -Eq "^(${HS_ALLOWED_AGENTS_RE})$"; then
      echo '=== MERGE_BLOCKED: reviewer role is not STARTED with a valid client identity ==='; exit 1
    fi
    if [ "$_b_agent" = "$_r_agent" ]; then
      _sr_info=$(self_review_take_info "$_r_claim")
      _sr_flag=$(printf '%s' "$_sr_info" | cut -f1)
      _sr_alt=$(printf '%s' "$_sr_info" | cut -f2)
      _sr_bm=$(printf '%s' "$_sr_info" | cut -f3)
      _sr_ooc=$(printf '%s' "$_sr_info" | cut -f4)
      if [ "$_sr_flag" != "1" ] || [ -z "$_b_claim" ] || [ -z "$_r_claim" ] || [ "$_b_claim" = "$_r_claim" ]; then
        echo '=== MERGE_BLOCKED: identity conflict (builder equals reviewer) ==='
        exit 1
      fi
      if order_touches_protected "$_scope"; then
        echo '=== MERGE_BLOCKED: self-review is forbidden for Red Line 1 protected paths ==='
        exit 1
      fi
      if [ "$_workflow" = "CRITICAL" ] || [ "$_risk" = "R3" ]; then
        if [ "${HS_SINGLE_VENDOR_R3_PREAUTH:-0}" != "1" ] && \
           ! owner_only_client_active "$_ledger" "$_matched_id" "$_r_agent" && \
           { [ -z "$_sr_ooc" ] || [ "$_sr_ooc" = "none" ] || is_placeholder_value "$_sr_ooc"; }; then
          echo '=== MERGE_BLOCKED: R3 self-review requires explicit preauthorization or owner-only-client authorization ==='
          exit 1
        fi
        _sr_alt_n=$(normalize_model_name "$_sr_alt")
        _sr_bm_n=$(normalize_model_name "$_sr_bm")
        if [ -z "$_sr_alt_n" ] || is_placeholder_value "$_sr_alt" || [ -z "$_sr_bm_n" ] || is_placeholder_value "$_sr_bm" || [ "$_sr_alt_n" = "$_sr_bm_n" ]; then
          echo '=== MERGE_BLOCKED: R3 self-review requires two distinct declared ADVANCED models ==='
          exit 1
        fi
        _sr_r3_cnt=$(unbackfilled_r3_self_review_count "$_ledger" "$_matched_id")
        if [ "${_sr_r3_cnt:-0}" -ge "$HS_MAX_UNBACKFILLED_R3" ]; then
          echo "=== MERGE_BLOCKED: self-review R3 cap reached (${_sr_r3_cnt}/${HS_MAX_UNBACKFILLED_R3} unbackfilled); wait for peer backfill review ==="
          exit 1
        fi
      fi
      _gom_self_review=1
    else
      if [ "$sw_count" = 0 ] && { role_ever_engaged "$_ledger" "$_matched_id" reviewer "$_b_agent" ||
         role_ever_engaged "$_ledger" "$_matched_id" builder "$_r_agent"; }; then
        echo '=== MERGE_BLOCKED: historical cross-role identity conflict ==='
        exit 1
      fi
    fi
    fi
  fi

  # Non-empty diff and WRITE_SCOPE containment for CRITICAL (protected/symlink/gitlink already enforced above).
  git merge-base "origin/$_gom_base" "$_gom_head" >/dev/null || {
    echo '=== MERGE_BLOCKED: unable to compute merge-base against origin/$HS_DEFAULT_BRANCH ==='
    exit 1
  }
  [ "$DIFF_HAS_RAW" = 1 ] && [ -n "$DIFF_PATHS" ] || {
    echo '=== MERGE_BLOCKED: empty diff cannot auto-merge ==='
    exit 1
  }
  if [ "$_risk" != "R3" ]; then
    if _gom_r3_ws=$(write_scope_hits_forced_r3 "$_scope"); then
      echo "=== MERGE_BLOCKED: WRITE_SCOPE intersects forced R3 path ($_gom_r3_ws); RISK: R3 / WORKFLOW: CRITICAL required ==="
      exit 1
    fi
    if _gom_r3_diff=$(diff_hits_forced_r3 "$DIFF_PATHS"); then
      echo "=== MERGE_BLOCKED: diff touches forced R3 path ($_gom_r3_diff); RISK: R3 / WORKFLOW: CRITICAL required ==="
      exit 1
    fi
  fi
  if [ "$_workflow" = "CRITICAL" ] || [ "$_risk" = "R3" ]; then
    while IFS= read -r _cf; do
      [ -n "$_cf" ] || continue
      if ! path_in_write_scope "$_cf" "$_scope"; then
        echo "=== MERGE_BLOCKED: diff outside WRITE_SCOPE requires HOLD ($_cf) ==="
        exit 1
      fi
    done <<EOF
$DIFF_PATHS
EOF
  fi
  _ord_batch=$(order_header_field "$_ledger" "$_matched_id" "BATCH-WO")
  if [ -n "$_ord_batch" ]; then
    if ! _bwo_res=$(batch_wo_validate "$_ledger" "$_ord_batch" "origin/$_gom_base" "$_gom_head" "$_matched_id"); then
      echo "=== MERGE_BLOCKED: $_bwo_res ==="
      exit 1
    fi
    echo "$_bwo_res"
  fi

  # Explicit SHA-bound [REVIEW:PASS] verification for non-SWARM new-policy orders orders.
  # Optional: owner-authorized HS_BYPASS_GRANT skips ONLY review (never protected paths, trust root, or technical gates).
  # Optional: a single [BUILD:MINOR_FIX] commit directly on top of [REVIEW:PASS]
  # is accepted only for non-R3/CRITICAL AUTO_AFTER_PASS orders when all changed
  # files are explicitly listed in MINOR_FIX_ALLOWED (no size limit).
  REVIEW_VERDICT_SHA="$_gom_head"
  MINOR_FIX_PASS_SHA=""
  BYPASS_VERIFIED=0
  if [ -n "${HS_BYPASS_GRANT:-}" ]; then
    if order_touches_protected "$_scope"; then
      echo '=== MERGE_BLOCKED: Red Line 1 protected path cannot be bypassed; owner manual merge required ==='
      exit 1
    fi
    if ! _vbg_err=$(verify_bypass_grant "$_ledger" "$HS_BYPASS_GRANT" "${HS_AGENT:-}" "$_matched_id" "$_risk" "$DIFF_PATHS" "${HS_FACTORY:-0}" 1 ""); then
      echo "=== MERGE_BLOCKED: bypass rejected ($_vbg_err) ==="
      exit 1
    fi
    BYPASS_VERIFIED=1
    echo "BYPASS_AUTHORIZED: grant=$HS_BYPASS_GRANT order=$_matched_id risk=$_risk"
  elif [ "$_workflow" != "SWARM" ]; then
    _pass_sha="$_gom_head"
    _minor_fix_mode=0
    _stack_sync_mode=0
    _ss_p2=""
    case "$_gom_tip" in
      \[REVIEW:PASS\]*) ;;
      \[STACK:SYNC\]*)
        _ss_parents=$(git show -s --format='%P' "$_gom_head")
        set -- $_ss_parents
        if [ "$#" -ne 2 ]; then
          echo '=== MERGE_BLOCKED: [STACK:SYNC] commit must have exactly 2 parents (old_tip main) ==='
          exit 1
        fi
        _ss_p1="$1"; _ss_p2="$2"
        _ss_rec=$(git log --format='%s%x1f%b%x1e' "$_ledger" 2>/dev/null | awk -v RS="$(printf '\036')" -v FS="$(printf '\037')" -v id="$_matched_id" -v head="$_gom_head" '
          {
            subj=$1; body=$2
            sub(/^[ \t\n\r]+/, "", subj)
            split(subj, t, /[[:space:]]+/)
            if (t[1]!="[ORDER:STACK_SYNC]" || t[2]!=id) next
            if (index(subj, "head=" head)==0) next
            if (index(subj, "carryover=true")==0) { print "NOT_CARRYOVER"; exit }
            sb=""; co=""; di=""; ob=""; nb=""; ot=""; uho=""; cm=""
            m=split(body, bl, "\n")
            for (i=1; i<=m; i++) {
              ln=bl[i]; sub(/\r$/, "", ln)
              if (ln ~ /^stack_base=/) sb=substr(ln,12)
              else if (ln ~ /^chain_only=/) co=substr(ln,12)
              else if (ln ~ /^diff_identical=/) di=substr(ln,16)
              else if (ln ~ /^orig_base=/) ob=substr(ln,11)
              else if (ln ~ /^new_base=/) nb=substr(ln,10)
              else if (ln ~ /^old_tip=/) ot=substr(ln,9)
              else if (ln ~ /^upstream_head_ok=/) uho=substr(ln,18)
              else if (ln ~ /^chain_merges=/) cm=substr(ln,14)
            }
            if (co=="1" && di=="1" && uho=="1" && sb!="" && nb!="" && cm!="") print sb " " nb " " ot " " cm
            else print "INVALID"
            exit
          }')
        case "$_ss_rec" in
          ""|NOT_CARRYOVER|INVALID)
            echo "=== MERGE_BLOCKED: [STACK:SYNC] on order $_matched_id does not qualify for PASS carryover (${_ss_rec:-missing}); re-review required ==="
            exit 1 ;;
        esac
        set -- $_ss_rec
        _ss_sb="$1"; _ss_nb="$2"; _ss_ot="$3"; _ss_cm_csv="$4"
        if [ "$_ss_nb" != "$_ss_p2" ] || [ "$_ss_ot" != "$_ss_p1" ]; then
          echo '=== MERGE_BLOCKED: [STACK:SYNC] ledger record parents mismatch HEAD ==='
          exit 1
        fi
        _ss_p1_subj=$(git log -1 --format=%s "$_ss_p1")
        case "$_ss_p1_subj" in
          \[REVIEW:PASS\]*) _pass_sha="$_ss_p1" ;;
          *)
            echo "=== MERGE_BLOCKED: [STACK:SYNC] first parent is not [REVIEW:PASS] ('$_ss_p1_subj') ==="
            exit 1 ;;
        esac
        _ss_ready_chk=$(git show -s --format='%P' "$_pass_sha")
        case "$_ss_ready_chk" in
          [0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]) ;;
          *) echo '=== MERGE_BLOCKED: [STACK:SYNC] PASS commit does not have single READY parent ==='; exit 1 ;;
        esac
        # Re-verify chain-only main increment against REST-verified 40-hex chain_merges ([policy-3]).
        _ss_ob_chk=$(git merge-base "$_ss_sb" "$_ss_p2" 2>/dev/null || true)
        [ -n "$_ss_ob_chk" ] || { echo '=== MERGE_BLOCKED: [STACK:SYNC] missing merge-base ==='; exit 1; }
        _ss_done_chk=$(printf '%s' "$_ss_cm_csv" | tr ',' ' ')
        for _ss_ds in $_ss_done_chk; do
          printf '%s\n' "$_ss_ds" | grep -Eq '^([0-9a-f]{40}|[0-9a-f]{64})$' || {
            echo "=== MERGE_BLOCKED: [STACK:SYNC] invalid non-40-hex chain_merges entry ($_ss_ds) ==="
            exit 1
          }
          git merge-base --is-ancestor "$_ss_ds" "$_ss_p2" 2>/dev/null || {
            echo "=== MERGE_BLOCKED: [STACK:SYNC] chain_merges entry $_ss_ds is not an ancestor of synced main ==="
            exit 1
          }
        done
        for _ss_mc in $(git rev-list --first-parent "${_ss_ob_chk}..${_ss_p2}"); do
          _ss_m=0
          for _ss_ds in $_ss_done_chk; do
            [ "$_ss_mc" = "$_ss_ds" ] && { _ss_m=1; break; }
          done
          if [ "$_ss_m" = 0 ]; then
            echo "=== MERGE_BLOCKED: [STACK:SYNC] main contains non-chain commit $_ss_mc; re-review required ==="
            exit 1
          fi
        done
        _ss_d1=$(mktemp); _ss_d2=$(mktemp)
        git diff --binary --full-index "$_ss_sb" "$_ss_ready_chk" > "$_ss_d1"
        git diff --binary --full-index "$_ss_p2" "$_gom_head" > "$_ss_d2"
        if ! cmp -s "$_ss_d1" "$_ss_d2"; then
          rm -f "$_ss_d1" "$_ss_d2"
          echo '=== MERGE_BLOCKED: [STACK:SYNC] diff changed after sync; re-review required ==='
          exit 1
        fi
        rm -f "$_ss_d1" "$_ss_d2"
        _stack_sync_mode=1
        REVIEW_VERDICT_SHA="$_pass_sha"
        ;;
      \[BUILD:MINOR_FIX\]*)
        if [ "$_workflow" = "CRITICAL" ] || [ "$_risk" = "R3" ]; then
          echo "=== MERGE_BLOCKED: [BUILD:MINOR_FIX] is forbidden for R3/CRITICAL order $_matched_id; re-review required ==="
          exit 1
        fi
        _mf_parents=$(git show -s --format='%P' "$_gom_head")
        case "$_mf_parents" in
          [0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f])
            _pass_sha="$_mf_parents" ;;
          *)
            echo '=== MERGE_BLOCKED: [BUILD:MINOR_FIX] must have exactly one [REVIEW:PASS] parent commit ==='
            exit 1 ;;
        esac
        _pass_subj=$(git log -1 --format=%s "$_pass_sha")
        case "$_pass_subj" in
          \[REVIEW:PASS\]*) ;;
          *)
            echo "=== MERGE_BLOCKED: [BUILD:MINOR_FIX] parent is not [REVIEW:PASS] ('$_pass_subj'); only 1 commit allowed after PASS ==="
            exit 1 ;;
        esac
        _minor_fix_mode=1
        REVIEW_VERDICT_SHA="$_pass_sha"
        MINOR_FIX_PASS_SHA="$_pass_sha"
        ;;
      *) echo "=== MERGE_BLOCKED: explicit [REVIEW:PASS] required for order $_matched_id (got '$_gom_tip') ==="; exit 1 ;;
    esac
    _base_sha_now=$(git rev-parse "origin/$_gom_base")
    _sc_dir=$(mktemp -d "${TMPDIR:-/tmp}/aiwf-signal-codec.XXXXXX") || {
      echo '=== MERGE_BLOCKED: cannot create temp dir for handshake signal codec ==='
      exit 1
    }
    chmod 700 "$_sc_dir" || { rm -rf "$_sc_dir"; echo '=== MERGE_BLOCKED: cannot secure temp dir for handshake signal codec ==='; exit 1; }
    _sc_rc=0
    hs_extract_trusted_signal_codec "$_base_sha_now" "$_sc_dir" || _sc_rc=$?
    if [ "$_sc_rc" -eq 1 ]; then
      rm -rf "$_sc_dir"
      exit 1
    elif [ "$_sc_rc" -eq 2 ]; then
      rm -rf "$_sc_dir"
      echo "=== MERGE_BLOCKED: trusted handshake signal codec unavailable on origin/$_gom_base ==="
      exit 1
    fi
    _pass_meta=$(git log -1 --format=%B "$_pass_sha" | env -u NODE_OPTIONS -u NODE_PATH -u HS_SIGNAL_CODEC node "$_sc_dir/handshake/index.mjs" parse-pass --agents-re "$HS_ALLOWED_AGENTS_RE" --format shell) || {
      rm -rf "$_sc_dir"
      echo '=== MERGE_BLOCKED: [REVIEW:PASS] missing or invalid READY/BASE/REVIEWER binding ==='
      exit 1
    }
    rm -rf "$_sc_dir"
    set -- $_pass_meta
    _ready_sha="$1"; _review_base="$2"; _review_agent="$3"
    [ "$_review_agent" = "$_r_agent" ] || {
      echo "=== MERGE_BLOCKED: REVIEWER mismatch (commit=$_review_agent ledger=$_r_agent) ==="
      exit 1
    }
    if [ "$_gom_self_review" = "1" ] && { [ "$_workflow" = "CRITICAL" ] || [ "$_risk" = "R3" ]; }; then
      _sr_pass_body=$(git log -1 --format=%B "$_pass_sha")
      printf '%s\n' "$_sr_pass_body" | grep -Eq '^SELF_REVIEW:[[:space:]]*true[[:space:]]*$' || {
        echo '=== MERGE_BLOCKED: R3 self-review [REVIEW:PASS] must declare SELF_REVIEW: true ==='
        exit 1
      }
      if ! printf '%s\n' "$_sr_pass_body" | grep -Eq '^LENSES:.*lens-domain-compliance' ||
         ! printf '%s\n' "$_sr_pass_body" | grep -Eq '^LENSES:.*lens-contract-regression'; then
        echo '=== MERGE_BLOCKED: R3 self-review [REVIEW:PASS] must attach both dual lenses (LENSES: lens-domain-compliance,lens-contract-regression) ==='
        exit 1
      fi
    fi
    _ready_tree=$(git rev-parse --verify -q "$_ready_sha^{tree}" 2>/dev/null || true)
    [ -n "$_ready_tree" ] || {
      echo '=== MERGE_BLOCKED: reviewed READY commit not found ==='
      exit 1
    }
    _actual_pt=$(git show -s --format='%P %T' "$_pass_sha")
    [ "$_actual_pt" = "$_ready_sha $_ready_tree" ] || {
      echo '=== MERGE_BLOCKED: code changed or extra commits exist after reviewed READY SHA ==='
      exit 1
    }
    _ready_subj=$(git log -1 --format=%s "$_ready_sha")
    case "$_ready_subj" in
      \[BUILD:READY:[0-9]*\]*) ;;
      *) echo "=== MERGE_BLOCKED: reviewed parent commit is not [BUILD:READY:N] ('$_ready_subj') ==="; exit 1 ;;
    esac
    # An owner amendment voids earlier verdicts: READY must be newer than every amended branch tip,
    # and must carry a change since the latest recorded tip (an empty commit is not a new READY).
    # A later amendment without a branch (head=none) does not lift that check.
    _newest_amend=1
    for _ah in $(amend_heads "$_ledger" "$_matched_id"); do
      if [ "$_ah" != none ]; then
        if [ "$_ah" = "$_ready_sha" ] || ! git merge-base --is-ancestor "$_ah" "$_ready_sha" 2>/dev/null; then
          echo "=== MERGE_BLOCKED: review predates the amendment of order $_matched_id; push a new READY and re-review ==="
          exit 1
        fi
        if [ "$_newest_amend" = 1 ] && [ "$(git rev-parse "$_ah^{tree}")" = "$_ready_tree" ]; then
          echo "=== MERGE_BLOCKED: READY has no change since the amendment of order $_matched_id; push a real READY and re-review ==="
          exit 1
        fi
        _newest_amend=0
      fi
    done
    # Validate MINOR_FIX_ALLOWED and exact diff paths when a post-PASS [BUILD:MINOR_FIX] is present.
    _carry_head="$_ready_sha"
    if [ "$_minor_fix_mode" = 1 ]; then
      _mf_rc=0
      _mf_allowed=$(parse_minor_fix_allowed "$_pass_sha") || _mf_rc=$?
      if [ "$_mf_rc" -eq 2 ]; then
        echo '=== MERGE_BLOCKED: [REVIEW:PASS] has no MINOR_FIX_ALLOWED allowlist; push a new READY and re-review ==='
        exit 1
      fi
      if [ "$_mf_rc" -ne 0 ]; then
        echo "=== MERGE_BLOCKED: invalid MINOR_FIX_ALLOWED in [REVIEW:PASS] ($_mf_allowed) ==="
        exit 1
      fi
      check_minor_fix_diff "range" "$_pass_sha" "$_gom_head" "$_mf_allowed" || exit 1
      _carry_head="$_gom_head"
    fi
    # Everything above holds. A review of an older main is only reused when both sides changed different files.
    if [ "$_stack_sync_mode" = 1 ]; then
      if [ "$_ss_p2" != "$_base_sha_now" ]; then
        echo '=== MERGE_BLOCKED: main moved after stack-sync; re-run stack-sync or re-review required ==='
        exit 1
      fi
      CARRIED_BASE="$_ss_sb"
      CARRIED_MAIN="$_base_sha_now"
      STACK_SYNC_VERIFIED=1
      echo "STACK_SYNC_CARRYOVER: reusing PASS $REVIEW_VERDICT_SHA (stack_base=$_ss_sb) on main $_base_sha_now"
    elif [ "$_review_base" != "$_base_sha_now" ]; then
      review_carries_over "$_review_base" "$_base_sha_now" "$_carry_head" || {
        echo '=== MERGE_BLOCKED: review BASE mismatch (main moved); re-review required ==='
        exit 1
      }
      CARRIED_BASE="$_review_base"
      CARRIED_MAIN="$_base_sha_now"
      echo "REVIEW_CARRYOVER: reusing the review of BASE $CARRIED_BASE on main $CARRIED_MAIN"
    fi
  fi

  MERGED_LEDGER_TIP="$_ledger"
  MERGED_ORDER_ID="$_matched_id"
  MERGED_CHECK_LEDGER=1
  MERGED_IS_NEW_POLICY=1
  MERGED_AMENDS=$(amend_heads "$_ledger" "$_matched_id")
  MERGED_BUILDER_REC="$_b_rec"
  MERGED_REVIEWER_REC="$_r_rec"
}

verify_order_ledger_unchanged() {
  [ "${MERGED_CHECK_LEDGER:-0}" = 1 ] || return 0
  _re_ledger=$(ledger_fetch)
  [ -n "$_re_ledger" ] || { echo '=== MERGE_BLOCKED: order ledger unavailable during pre-merge recheck ==='; exit 1; }
  [ "$(order_state "$_re_ledger" "$MERGED_ORDER_ID")" = "CLAIMED" ] || {
    echo "=== MERGE_BLOCKED: order $MERGED_ORDER_ID state changed during CI ==="
    exit 1
  }
  [ "$(order_header_field "$_re_ledger" "$MERGED_ORDER_ID" MERGE_POLICY)" = "AUTO_AFTER_PASS" ] || {
    echo "=== MERGE_BLOCKED: order $MERGED_ORDER_ID MERGE_POLICY changed during CI ==="
    exit 1
  }
  if [ "$(amend_heads "$_re_ledger" "$MERGED_ORDER_ID")" != "${MERGED_AMENDS:-}" ]; then
    echo "=== MERGE_BLOCKED: order $MERGED_ORDER_ID was amended during CI; re-review required ==="
    exit 1
  fi
  if [ "${MERGED_IS_NEW_POLICY:-0}" = 1 ] && [ -n "$MERGED_BUILDER_REC" ]; then
    [ "$(role_record "$_re_ledger" "$MERGED_ORDER_ID" builder)" = "$MERGED_BUILDER_REC" ] &&
    [ "$(role_record "$_re_ledger" "$MERGED_ORDER_ID" reviewer)" = "$MERGED_REVIEWER_REC" ] || {
      echo "=== MERGE_BLOCKED: order $MERGED_ORDER_ID role claims changed during CI ==="
      exit 1
    }
  fi
}

# Shared trusted local trial-merge full CI gate (used by merge-pr local mode and read-only verify-local-merge).
# Sets MERGED_BASE_SHA on success. Never pushes, edits ledger, or calls gh pr merge.
run_local_ci_verify() {
  _lci_base="$1"
  _lci_branch="$2"
  _lci_head="$3"
  _lci_pr="${4:-}"

  BASE_SHA=$(git rev-parse "origin/$_lci_base")
  [ -n "$BASE_SHA" ] || { echo '=== MERGE_BLOCKED: unable to resolve base SHA ===' >&2; exit 1; }
  MERGED_BASE_SHA="$BASE_SHA"
  REPO_ROOT=$(git rev-parse --show-toplevel)

  VERIFY_SCRIPT=""
  VERIFY_LOADER_DIR=""
  VERIFY_LOADER=""
  TRY_WORKTREE=""
  MERGE_ERR=""
  VERIFY_HOME=""
  cleanup_local_ci() {
    if [ -n "$TRY_WORKTREE" ]; then
      git worktree remove --force "$TRY_WORKTREE" >/dev/null 2>&1 || true
      rm -rf "$TRY_WORKTREE" >/dev/null 2>&1 || true
      TRY_WORKTREE=""
    fi
    if [ -n "$VERIFY_SCRIPT" ]; then
      rm -f "$VERIFY_SCRIPT" >/dev/null 2>&1 || true
      VERIFY_SCRIPT=""
    fi
    if [ -n "$VERIFY_LOADER_DIR" ]; then
      rm -rf "$VERIFY_LOADER_DIR" >/dev/null 2>&1 || true
      VERIFY_LOADER_DIR=""
      VERIFY_LOADER=""
    fi
    if [ -n "$MERGE_ERR" ]; then
      rm -f "$MERGE_ERR" >/dev/null 2>&1 || true
      MERGE_ERR=""
    fi
    if [ -n "$VERIFY_HOME" ]; then
      rm -rf "$VERIFY_HOME" >/dev/null 2>&1 || true
      VERIFY_HOME=""
    fi
  }
  trap 'cleanup_local_ci; hs_cleanup_loader' EXIT
  trap 'cleanup_local_ci; hs_cleanup_loader; trap - INT; exit 130' INT
  trap 'cleanup_local_ci; hs_cleanup_loader; trap - TERM; exit 143' TERM
  trap 'cleanup_local_ci; hs_cleanup_loader; trap - HUP; exit 129' HUP

  # Security invariant: NEVER trust caller-supplied HS_CONFIG_LOADER or candidate config-loader.mjs.
  VERIFY_LOADER_DIR=$(mktemp -d "${TMPDIR:-/tmp}/local-ci-loader.XXXXXX") || {
    echo '=== MERGE_BLOCKED: cannot create temp loader dir ===' >&2
    exit 1
  }
  chmod 700 "$VERIFY_LOADER_DIR"
  VERIFY_LOADER="$VERIFY_LOADER_DIR/config-loader.mjs"
  if ! hs_extract_trusted_file "$BASE_SHA" "$VERIFY_LOADER" \
      core/config-loader.mjs scripts/collab/config-loader.mjs .agents/skills/git-handshake/scripts/config-loader.mjs >/dev/null; then
    echo "=== MERGE_BLOCKED: trusted config-loader.mjs unavailable on origin/$_lci_base ===" >&2
    exit 1
  fi
  chmod 600 "$VERIFY_LOADER"
  command -v node >/dev/null 2>&1 || {
    echo '=== MERGE_BLOCKED: node is required to evaluate policy config ===' >&2
    exit 1
  }

  # Security invariant: NEVER trust caller-supplied HS_VERIFICATION_MODULE or candidate modules.
  # Always extract verification/index.mjs and its sibling contracts/index.mjs from the exact
  # same layout on BASE_SHA (never mixed across vendored and source layouts).
  VERIFY_MOD=""
  _vmod_found=0
  for _vpair in \
    "scripts/collab/verification/index.mjs:scripts/collab/contracts/index.mjs" \
    "packages/verification/index.mjs:packages/contracts/index.mjs"
  do
    _vp_v="${_vpair%%:*}"
    _vp_c="${_vpair#*:}"
    _vp_v_ls=$(GIT_NO_REPLACE_OBJECTS=1 git ls-tree "$BASE_SHA" -- "$_vp_v" 2>/dev/null || true)
    if [ -z "$_vp_v_ls" ]; then
      continue
    fi
    case "$_vp_v_ls" in
      '100644 blob '*|'100755 blob '*) ;;
      *)
        echo "=== MERGE_BLOCKED: refusing non-regular verification module on origin/$_lci_base ($_vp_v) ===" >&2
        exit 1 ;;
    esac
    mkdir -p "$VERIFY_LOADER_DIR/verification" "$VERIFY_LOADER_DIR/contracts"
    chmod 700 "$VERIFY_LOADER_DIR/verification" "$VERIFY_LOADER_DIR/contracts"
    if ! hs_extract_trusted_file "$BASE_SHA" "$VERIFY_LOADER_DIR/verification/index.mjs" "$_vp_v" >/dev/null; then
      echo "=== MERGE_BLOCKED: unable to extract trusted verification module on origin/$_lci_base ($_vp_v) ===" >&2
      exit 1
    fi
    _vp_c_ls=$(GIT_NO_REPLACE_OBJECTS=1 git ls-tree "$BASE_SHA" -- "$_vp_c" 2>/dev/null || true)
    case "$_vp_c_ls" in
      '100644 blob '*|'100755 blob '*)
        if ! hs_extract_trusted_file "$BASE_SHA" "$VERIFY_LOADER_DIR/contracts/index.mjs" "$_vp_c" >/dev/null; then
          echo "=== MERGE_BLOCKED: trusted contracts module unavailable on origin/$_lci_base ($_vp_c) ===" >&2
          exit 1
        fi ;;
      *)
        echo "=== MERGE_BLOCKED: trusted contracts module missing or non-regular on origin/$_lci_base ($_vp_c) ===" >&2
        exit 1 ;;
    esac
    chmod 600 "$VERIFY_LOADER_DIR/verification/index.mjs" "$VERIFY_LOADER_DIR/contracts/index.mjs"
    VERIFY_MOD="$VERIFY_LOADER_DIR/verification/index.mjs"
    _vmod_found=1
    break
  done
  if [ "$_vmod_found" -ne 1 ]; then
    VERIFY_MOD=""
  fi

  VERIFY_SCRIPT=$(mktemp "${TMPDIR:-/tmp}/verify-local-ci.XXXXXX") || {
    echo '=== MERGE_BLOCKED: cannot create temp verify script ===' >&2
    exit 1
  }
  # Security invariant: NEVER execute the candidate branch's copy of verify-local-ci.sh.
  _lci_gate_cmd=""
  _lci_build_cmd=""
  if ! hs_extract_trusted_file "$BASE_SHA" "$VERIFY_SCRIPT" scripts/collab/verify-local-ci.sh scripts/verify-local-ci.sh core/verify-local-ci.sh >/dev/null; then
    if ! _lci_gate_cmd=$(env -u NODE_OPTIONS -u NODE_PATH node "$VERIFY_LOADER" --git-ref "$BASE_SHA" get ci.localGateCommand); then
      echo "=== MERGE_BLOCKED: unable to read ci.localGateCommand from origin/$_lci_base ===" >&2
      exit 1
    fi
    if [ -z "$_lci_gate_cmd" ]; then
      echo "=== MERGE_BLOCKED: trusted verify-local-ci.sh and ci.localGateCommand unavailable on origin/$_lci_base ===" >&2
      exit 1
    fi
    if ! _lci_build_cmd=$(env -u NODE_OPTIONS -u NODE_PATH node "$VERIFY_LOADER" --git-ref "$BASE_SHA" get ci.buildCommand); then
      echo "=== MERGE_BLOCKED: unable to read ci.buildCommand from origin/$_lci_base ===" >&2
      exit 1
    fi
    # Write safe wrapper without interpolating arbitrary command text into sh source.
    # Fallback always runs ci.buildCommand (when configured) with no docs-only skip optimization.
    printf '%s\n' \
      '#!/bin/sh' \
      'set -eu' \
      'umask 077' \
      '_gate="${HS_LOCAL_GATE_CMD:?}"' \
      '_build="${HS_LOCAL_BUILD_CMD:-}"' \
      'unset HS_AGENT HS_ROLE HS_CLAIM HS_CI_MODE HS_CHECK_KIND HS_PHASE HS_CANDIDATE_BRANCH HS_CANDIDATE_COMMIT HS_BASE_COMMIT HS_RUNTIME_COMMIT HS_ISOLATED_ENV HS_EVIDENCE_OUT HS_VERIFICATION_MODULE HS_LOCAL_GATE_CMD HS_LOCAL_BUILD_CMD WORK_ORDER_BRANCH PLAN_ID_BRANCH' \
      'sh -c "$_gate"' \
      'if [ -n "$_build" ]; then sh -c "$_build"; fi' >"$VERIFY_SCRIPT"
  fi
  chmod 700 "$VERIFY_SCRIPT"

  VERIFY_HOME=$(mktemp -d "${TMPDIR:-/tmp}/local-ci-home.XXXXXX") || {
    echo '=== MERGE_BLOCKED: cannot create temp HOME dir ===' >&2
    exit 1
  }
  chmod 700 "$VERIFY_HOME"

  TRY_WORKTREE=$(mktemp -d "${TMPDIR:-/tmp}/local-ci-wt.XXXXXX") || {
    echo '=== MERGE_BLOCKED: cannot create temp worktree dir ===' >&2
    exit 1
  }
  git worktree add --detach "$TRY_WORKTREE" "$BASE_SHA" >/dev/null || {
    echo '=== MERGE_BLOCKED: failed to create trial-merge worktree ===' >&2
    exit 1
  }
  MERGE_ERR=$(mktemp "${TMPDIR:-/tmp}/local-ci-merge-err.XXXXXX") || {
    echo '=== MERGE_BLOCKED: cannot create temp merge error log ===' >&2
    exit 1
  }
  if ! git -C "$TRY_WORKTREE" merge --no-commit --no-ff "$_lci_head" >/dev/null 2>"$MERGE_ERR"; then
    UNMERGED=$(git -C "$TRY_WORKTREE" ls-files -u 2>/dev/null || true)
    git -C "$TRY_WORKTREE" merge --abort >/dev/null 2>&1 || true
    if [ -n "$UNMERGED" ]; then
      echo "=== MERGE_BLOCKED_CONFLICT: trial merge with origin/$_lci_base conflicted ===" >&2
    else
      echo "=== MERGE_BLOCKED: trial merge with origin/$_lci_base failed ===" >&2
      cat "$MERGE_ERR" >&2 || true
    fi
    exit 1
  fi
  _lci_lockfile=$(env -u NODE_OPTIONS -u NODE_PATH node "$VERIFY_LOADER" --git-ref "$BASE_SHA" get ci.lockfilePath 2>/dev/null || true)
  _lci_inst_lock=$(env -u NODE_OPTIONS -u NODE_PATH node "$VERIFY_LOADER" --git-ref "$BASE_SHA" get ci.installedLockfilePath 2>/dev/null || true)
  if [ -n "$_lci_lockfile" ]; then
    _lci_dep_files="$_lci_lockfile"
    if [ "$_lci_lockfile" = "package-lock.json" ]; then
      _lci_dep_files="package.json package-lock.json"
    fi
    for _dep_file in $_lci_dep_files; do
      _host_dep="$REPO_ROOT/$_dep_file"
      _wt_dep="$TRY_WORKTREE/$_dep_file"
      if [ -f "$_host_dep" ] && [ -f "$_wt_dep" ]; then
        if ! cmp -s "$_host_dep" "$_wt_dep"; then
          echo "=== MERGE_BLOCKED: dependency manifest mismatch ($_dep_file differs from host checkout); reinstall dependencies in a clean checkout ===" >&2
          exit 1
        fi
      elif [ -f "$_host_dep" ] || [ -f "$_wt_dep" ]; then
        echo "=== MERGE_BLOCKED: dependency manifest mismatch ($_dep_file presence differs from host checkout); reinstall dependencies in a clean checkout ===" >&2
        exit 1
      fi
      if git cat-file -e "$BASE_SHA:$_dep_file" 2>/dev/null && [ -f "$_wt_dep" ]; then
        if ! git show "$BASE_SHA:$_dep_file" | cmp -s - "$_wt_dep"; then
          echo "=== MERGE_BLOCKED: dependency manifest mismatch ($_dep_file differs from origin/$_lci_base); reinstall dependencies in a clean checkout ===" >&2
          exit 1
        fi
      elif git cat-file -e "$BASE_SHA:$_dep_file" 2>/dev/null || [ -f "$_wt_dep" ]; then
        echo "=== MERGE_BLOCKED: dependency manifest mismatch ($_dep_file presence differs from origin/$_lci_base); reinstall dependencies in a clean checkout ===" >&2
        exit 1
      fi
    done
  fi
  if [ -n "$_lci_inst_lock" ]; then
    if [ -e "$TRY_WORKTREE/node_modules" ] || [ -L "$TRY_WORKTREE/node_modules" ]; then
      echo '=== MERGE_BLOCKED: unexpected node_modules entry in trial worktree ===' >&2
      exit 1
    fi
    HOST_INST_LOCK="$REPO_ROOT/$_lci_inst_lock"
    WT_LOCK="$TRY_WORKTREE/${_lci_lockfile:-package-lock.json}"
    if [ ! -f "$HOST_INST_LOCK" ]; then
      echo "=== MERGE_BLOCKED: dependency manifest mismatch ($_lci_inst_lock missing); run npm ci on host ===" >&2
      exit 1
    fi
    if [ ! -f "$WT_LOCK" ]; then
      echo "=== MERGE_BLOCKED: dependency manifest mismatch (${_lci_lockfile:-package-lock.json} missing in trial worktree); run npm ci on host ===" >&2
      exit 1
    fi
    if ! _lock_diff=$(node -e '
      const fs = require("fs");
      const [lockPath, instPath] = process.argv.slice(1);
      const readPkgs = (p) => {
        const data = JSON.parse(fs.readFileSync(p, "utf8"));
        if (!data || typeof data !== "object" || !data.packages || typeof data.packages !== "object" || Array.isArray(data.packages)) {
          throw new Error(`Invalid lockfile packages object in ${p}`);
        }
        return data.packages;
      };
      const lockPkgs = readPkgs(lockPath);
      const instPkgs = readPkgs(instPath);
      const has = (obj, k) => Object.prototype.hasOwnProperty.call(obj, k);
      const diffs = [];
      for (const key of Object.keys(instPkgs)) {
        if (!key) continue;
        const iv = instPkgs[key];
        if (!has(lockPkgs, key)) { diffs.push(`extra:${key}`); continue; }
        const lv = lockPkgs[key];
        if (!iv || !lv || typeof iv !== "object" || typeof lv !== "object") { diffs.push(`invalid:${key}`); continue; }
        if (lv.version !== iv.version) diffs.push(`version:${key}:${iv.version}!=${lv.version}`);
        if ((lv.integrity || "") !== (iv.integrity || "")) diffs.push(`integrity:${key}`);
        if (Boolean(lv.link) !== Boolean(iv.link)) diffs.push(`link:${key}`);
      }
      for (const key of Object.keys(lockPkgs)) {
        if (!key) continue;
        const lv = lockPkgs[key];
        if (!lv || typeof lv !== "object") { diffs.push(`invalid:${key}`); continue; }
        if (lv.optional === true) continue;
        if (!has(instPkgs, key)) diffs.push(`missing:${key}`);
      }
      if (diffs.length > 0) {
        console.error(diffs.slice(0, 10).join(", ") + (diffs.length > 10 ? ` (+${diffs.length - 10} more)` : ""));
        process.exit(1);
      }
    ' "$WT_LOCK" "$HOST_INST_LOCK" 2>&1); then
      echo "=== MERGE_BLOCKED: dependency manifest mismatch ($_lci_inst_lock out of sync: $_lock_diff); run npm ci on host ===" >&2
      exit 1
    fi
    ln -s "$REPO_ROOT/node_modules" "$TRY_WORKTREE/node_modules"
  fi

  # Allowlisted minimal environment + fresh credential-free HOME.
  if ! (cd "$TRY_WORKTREE" && env -i \
    PATH="$PATH" \
    HOME="$VERIFY_HOME" \
    GIT_CONFIG_NOSYSTEM=1 \
    GIT_TERMINAL_PROMPT=0 \
    TMPDIR="${TMPDIR:-/tmp}" \
    LANG="${LANG:-C.UTF-8}" \
    LC_ALL="${LC_ALL:-}" \
    TERM="${TERM:-dumb}" \
    USER="${USER:-}" \
    LOGNAME="${LOGNAME:-}" \
    HS_TEST_ALL="${HS_TEST_ALL:-0}" \
    HS_CONFIG_LOADER="$VERIFY_LOADER" \
    HS_CONFIG_REF="$BASE_SHA" \
    HS_VERIFICATION_MODULE="$VERIFY_MOD" \
    HS_BASE_COMMIT="$BASE_SHA" \
    HS_CANDIDATE_COMMIT="$_lci_head" \
    HS_RUNTIME_COMMIT="${HS_SELF_HOST_PIN:-}" \
    HS_ISOLATED_ENV=1 \
    HS_EVIDENCE_OUT="${HS_EVIDENCE_OUT:-}" \
    HS_LOCAL_GATE_CMD="$_lci_gate_cmd" \
    HS_LOCAL_BUILD_CMD="$_lci_build_cmd" \
    HS_CANDIDATE_BRANCH="$_lci_branch" \
    sh "$VERIFY_SCRIPT"); then
    echo '=== MERGE_BLOCKED_CI: local full verification failed ===' >&2
    exit 1
  fi

  cleanup_local_ci
  trap 'hs_cleanup_loader' EXIT
  trap - INT TERM HUP

  # TOCTOU protection: abort if origin/$_lci_base, origin/$_lci_branch, or PR head moved during local verify.
  git fetch -q origin "+refs/heads/$_lci_base:refs/remotes/origin/$_lci_base" "+refs/heads/$_lci_branch:refs/remotes/origin/$_lci_branch"
  if [ "$(git rev-parse "origin/$_lci_base")" != "$BASE_SHA" ] ||
     [ "$(git rev-parse "origin/$_lci_branch")" != "$_lci_head" ]; then
    echo '=== MERGE_BLOCKED: base or PR changed during local verify ===' >&2
    exit 1
  fi
  if [ -n "$_lci_pr" ] && [ "$(main_pr_number)" != "$_lci_pr" ]; then
    echo '=== MERGE_BLOCKED: base or PR changed during local verify ===' >&2
    exit 1
  fi
}


ledger_fetch() {
  if git ls-remote --exit-code --heads origin "$ORDER_LEDGER" >/dev/null 2>&1; then
    git fetch -q origin "+refs/heads/$ORDER_LEDGER:refs/remotes/origin/$ORDER_LEDGER" || return 1
    git rev-parse "origin/$ORDER_LEDGER"
  fi
}

norm_id() {
  printf '%s' "$1" | sed 's/^0*\([0-9]\)/\1/'
}

# ledger_state <TIP> <ID> [skip-blocked] -> state from the newest state event, empty if none.
# With skip-blocked, returns the state the order had before it was blocked.
# A malformed AMEND is ignored, so the order stays in its older (blocked) state.
ledger_state() {
  git log --format=%s "$1" | awk -v id="$2" -v skip="${3:-}" '
    ("#" $2)!=("#" id) {next}
    $1=="[ORDER:BLOCKED]" { if (skip!="") next; print "BLOCKED"; exit }
    $1=="[ORDER:DONE]" { print "DONE"; exit }
    $1=="[ORDER:CANCEL]" { print "CANCELLED"; exit }
    $1=="[ORDER:CLAIM]" || $1=="[ORDER:TAKEOVER]" { print "CLAIMED"; exit }
    $1=="[ORDER:RELEASE]" && $3=="role=builder" { print "NEW"; exit }
    $1=="[ORDER:AMEND]" && $4 ~ /^state=(NEW|CLAIMED)$/ { print substr($4, 7); exit }'
}

# order_state <TIP> <ID> -> NEW | CLAIMED | DONE | BLOCKED | CANCELLED | MISSING
order_state() {
  _tip="$1"; _id="$2"
  git cat-file -e "$_tip:orders/$_id.md" 2>/dev/null || { echo MISSING; return; }
  _last=$(ledger_state "$_tip" "$_id")
  echo "${_last:-NEW}"
}

# last_order_event <TIP> <ID> -> SHA of the newest ledger record of any kind for this order
last_order_event() {
  git log --format='%H %s' "$1" | awk -v id="$2" '
    ("#" $3)==("#" id) && $2 ~ /^\[ORDER:[A-Z]+\]$/ {print $1; exit}'
}

# amend_heads <TIP> <ID> -> branch tip recorded by each AMEND, newest first: <SHA>, none or invalid
amend_heads() {
  git log --format=%s "$1" | awk -v id="$2" '
    $1=="[ORDER:AMEND]" && ("#" $2)==("#" id) {
      h=substr($5, 6)
      print ($5 ~ /^head=/ && (h=="none" || ((length(h)==40 || length(h)==64) && h !~ /[^0-9a-f]/)) ? h : "invalid")
    }'
}

order_field() {
  git show "$1:orders/$2.md" | sed -n "s/^$3:[[:space:]]*//p" | head -n 1
}

order_ids() {
  git ls-tree --name-only "$1" orders/ 2>/dev/null | sed -n 's#^orders/\(.*\)\.md$#\1#p' | sort -V
}

# ledger_commit <SUBJECT> [ID FILE [ATTACHMENT...]] -> one ledger commit pushed with a lease; retries on races.
# Attachments are stored as orders/<ID>/<basename>.
ledger_commit() {
  _subj="$1"; _id="${2:-}"; _file="${3:-}"
  [ "$#" -ge 3 ] && shift 3 || shift "$#"
  _try=1
  while [ "$_try" -le 6 ]; do
    _tip=$(ledger_fetch || true)
    # Claims must stay tied to the exact queue snapshot used for eligibility.
    if [ -n "${CLAIM_TIP:-}" ] && [ "$_tip" != "$CLAIM_TIP" ]; then
      echo "ORDER_LEDGER_CHANGED: refresh and recheck eligibility before retrying" >&2
      return 2
    fi
    _idx="/tmp/order_index_$$"
    rm -f "$_idx"
    if [ -n "$_tip" ]; then
      GIT_INDEX_FILE="$_idx" git read-tree "$_tip"
    else
      GIT_INDEX_FILE="$_idx" git read-tree --empty
    fi
    if [ -n "$_file" ]; then
      _blob=$(git hash-object -w "$_file")
      GIT_INDEX_FILE="$_idx" git update-index --add --cacheinfo "100644,$_blob,orders/$_id.md"
      for _att in "$@"; do
        _ab=$(git hash-object -w "$_att")
        GIT_INDEX_FILE="$_idx" git update-index --add --cacheinfo "100644,$_ab,orders/$_id/$(basename "$_att")"
      done
    fi
    _tree=$(GIT_INDEX_FILE="$_idx" git write-tree)
    rm -f "$_idx"
    # Distinguish simultaneous identical requests, even under a shared Git identity.
    _nonce=$(od -An -N16 -tx1 /dev/urandom | tr -d ' \n')
    _body_msg="at $(date -u +%Y-%m-%dT%H:%M:%SZ) request=$_nonce"
    if [ -n "${HS_LEDGER_EXTRA_BODY:-}" ]; then
      _body_msg="${HS_LEDGER_EXTRA_BODY}
${_body_msg}"
    fi
    if [ -n "$_tip" ]; then
      _obj=$(git commit-tree "$_tree" -p "$_tip" -m "$_subj" -m "$_body_msg")
    else
      _obj=$(git commit-tree "$_tree" -m "$_subj" -m "$_body_msg")
    fi
    if git push -q origin "$_obj:refs/heads/$ORDER_LEDGER" --force-with-lease="refs/heads/$ORDER_LEDGER:$_tip" 2>/dev/null; then
      git fetch -q origin "+refs/heads/$ORDER_LEDGER:refs/remotes/origin/$ORDER_LEDGER"
      return 0
    fi
    sleep "$_try"
    _try=$((_try + 1))
  done
  echo "=== ORDER_LEDGER_PUSH_FAILED: $_subj ==="
  return 1
}

# Single-pass, self-contained POSIX snapshot evaluator (zero external files, zero per-order network calls).
# Mirrors core/order-priority.mjs:
#   - policy.fixedP0Ids (exact, no suffix) fixed P0
#   - policy.newPriorityRuleMinId+ declared value (no downgrade); missing/invalid/duplicate -> P2 + warning
#   - earlier legacy IDs P0->P1, P1->P2, P2->P3, P3->P3; missing/invalid/duplicate -> P2 + warning
#   - DONE/CANCELLED historical (no downgrade, no warning, no inheritance/propagation)
#   - Recursive inheritance from active (NEW/CLAIMED) successors; tie-break (rank, rootId, hops, viaId)
#   - Cycle detection (incl. self-loops) and direct/transitive dead-blocked detection for NEW orders
# Emits 30 tab-separated columns sorted globally by (effectivePriority asc, naturalId asc), then DONE/CANCELLED.
# Columns:
#   1:id 2:state 3:branch 4:after 5:workflow 6:b_out 7:b_status 8:r_out 9:r_status
#   10:b_model 11:r_model 12:decl_status 13:decl_val 14:base_eff 15:eff 16:origin 17:warn
#   18:inh_from 19:inh_via 20:block_reason 21:is_dead 22:b_global_elig 23:r_global_elig
#   24:b_role_elig 25:r_role_elig 26:global_rank 27:b_rank 28:r_rank 29:b_assigned 30:r_assigned
queue_snapshot_rows() {
  _qs_tip="$1"
  _qs_agent="${2:-}"
  [ -n "$_qs_tip" ] || return 0
  {
    git ls-tree --name-only "$_qs_tip" orders/ 2>/dev/null \
      | sed -n 's#^orders/\([^/]*\)\.md$#\1#p' \
      | awk '{ print "ID\t" $0 }'
    git grep --threads=1 --no-color --no-line-number -a -E \
      '^(TITLE|BRANCH|BASE|AFTER|PRIORITY|WORKFLOW|BUILDER|REVIEWER|BUILDER_MODEL|MODEL|REVIEWER_MODEL|REVIEW_MODEL|COMPLEXITY|RISK|MERGE_POLICY|DEPLOY):|^## ' \
      "$_qs_tip" -- 'orders/*.md' 2>/dev/null || true
    git log --format='LOG%x09%H %s' "$_qs_tip" 2>/dev/null || true
  } | LC_ALL=C awk -v tip="$_qs_tip" -v agent="$_qs_agent" -v fixed_p0_csv="$HS_FIXED_P0_IDS" -v new_pri_min="$HS_NEW_PRIORITY_RULE_MIN_ID" -v agents_re="$HS_ALLOWED_AGENTS_RE" '
    function trim(s) {
      sub(/\r$/, "", s)
      sub(/^[ \t]+/, "", s)
      sub(/[ \t]+$/, "", s)
      return s
    }
    function sanitize_tab(s) {
      gsub(/\t/, " ", s)
      gsub(/\r/, "", s)
      return s
    }
    function clean_id(s) {
      s = trim(s)
      sub(/^#/, "", s)
      return s
    }
    function pri_rank(p) {
      if (p == "P0") return 0
      if (p == "P1") return 1
      if (p == "P2") return 2
      if (p == "P3") return 3
      return 99
    }
    function cmp_id(a, b,    sa, sb, ha, hb, la, lb, na, nb, sufa, sufb) {
      sa = clean_id(a); sb = clean_id(b)
      ha = match(sa, /^[0-9]+/); la = RLENGTH
      hb = match(sb, /^[0-9]+/); lb = RLENGTH
      if (ha > 0 && hb > 0) {
        na = substr(sa, 1, la) + 0
        nb = substr(sb, 1, lb) + 0
        if (na != nb) return (na < nb ? -1 : 1)
        sufa = substr(sa, la + 1)
        sufb = substr(sb, lb + 1)
        if (("#" sufa) != ("#" sufb)) return (("#" sufa) < ("#" sufb) ? -1 : 1)
        if (("#" sa) != ("#" sb)) return (("#" sa) < ("#" sb) ? -1 : 1)
        return 0
      }
      if (ha > 0) return -1
      if (hb > 0) return 1
      if (("#" sa) < ("#" sb)) return -1
      if (("#" sa) > ("#" sb)) return 1
      return 0
    }
    function dfs_cycle(start_id, cur_id, path,    k, dep, d_st, res_path) {
      if (state[cur_id] == "DONE" || state[cur_id] == "CANCELLED") return ""
      for (k = 1; k <= after_cnt[cur_id]; k++) {
        dep = after_dep[cur_id, k]
        if (("#" dep) == ("#" start_id)) return path " → #" start_id
        if (!(dep in exists)) continue
        d_st = state[dep]
        if (d_st == "DONE" || d_st == "CANCELLED") continue
        if (vis[dep] == visit_gen) continue
        vis[dep] = visit_gen
        res_path = dfs_cycle(start_id, dep, path " → #" dep)
        if (res_path != "") return res_path
      }
      return ""
    }
    function join_list(arr, cnt, prefix,    i, out) {
      out = ""
      for (i = 1; i <= cnt; i++) {
        out = (out == "" ? prefix arr[i] : out ", " prefix arr[i])
      }
      return out
    }
    function sort_ids_by_id(arr, cnt,    i, j, tmp) {
      for (i = 2; i <= cnt; i++) {
        tmp = arr[i]
        j = i - 1
        while (j >= 1 && cmp_id(arr[j], tmp) > 0) {
          arr[j + 1] = arr[j]
          j--
        }
        arr[j + 1] = tmp
      }
    }
    function sort_active_by_pri(arr, cnt,    i, j, tmp, tr, jr) {
      for (i = 2; i <= cnt; i++) {
        tmp = arr[i]
        tr = eff_rank[tmp]
        j = i - 1
        while (j >= 1) {
          jr = eff_rank[arr[j]]
          if (jr > tr || (jr == tr && cmp_id(arr[j], tmp) > 0)) {
            arr[j + 1] = arr[j]
            j--
          } else {
            break
          }
        }
        arr[j + 1] = tmp
      }
    }
    BEGIN {
      prefix = tip ":orders/"
      plen = length(prefix)
      id_cnt = 0
      visit_gen = 0
      fn_p0 = split(fixed_p0_csv, p0_arr, ",")
      for (pi = 1; pi <= fn_p0; pi++) {
        gsub(/^[ 	]+|[ 	]+$/, "", p0_arr[pi])
        if (p0_arr[pi] != "") fixed_p0[p0_arr[pi]] = 1
      }
      if (new_pri_min == "" || new_pri_min + 0 < 1) new_pri_min = 1
    }
    substr($0, 1, 3) == "ID\t" {
      id = substr($0, 4)
      if (id != "" && !(id in exists)) {
        exists[id] = 1
        id_cnt++
        ids[id_cnt] = id
        state[id] = "NEW"
      }
      next
    }
    substr($0, 1, 4) == "LOG\t" {
      msg = substr($0, 5)
      sub(/\r$/, "", msg)
      sub(/[ \t]+$/, "", msg)
      nf = split(msg, tok, /[ \t]+/)
      if (nf < 3) next
      sha = tok[1]; tag = tok[2]; cid = tok[3]
      if (!(cid in exists)) next
      if (!(cid in state_done)) {
        if (tag == "[ORDER:DONE]") { state[cid] = "DONE"; state_done[cid] = 1 }
        else if (tag == "[ORDER:CANCEL]") { state[cid] = "CANCELLED"; state_done[cid] = 1 }
        else if (tag == "[ORDER:BLOCKED]") { state[cid] = "BLOCKED"; state_done[cid] = 1 }
        else if (tag == "[ORDER:CLAIM]" || tag == "[ORDER:TAKEOVER]") { state[cid] = "CLAIMED"; state_done[cid] = 1 }
        else if (tag == "[ORDER:RELEASE]" && tok[4] == "role=builder") { state[cid] = "NEW"; state_done[cid] = 1 }
        else if (tag == "[ORDER:AMEND]" && tok[5] ~ /^state=(NEW|CLAIMED)$/) { state[cid] = substr(tok[5], 7); state_done[cid] = 1 }
      }
      if (!(cid in b_done)) {
        if (tag == "[ORDER:RELEASE]" && tok[4] == "role=builder") { b_done[cid] = 1 }
        else if (tag == "[ORDER:TAKEOVER]" && tok[4] == "role=builder") {
          b_owner[cid] = (tok[5] ~ ("^agent=(" agents_re ")$") ? substr(tok[5], 7) : "unknown")
          b_status[cid] = "STARTED"; b_done[cid] = 1
        } else if (tag == "[ORDER:START]" && tok[4] == "role=builder") {
          b_owner[cid] = substr(tok[5], 7)
          b_status[cid] = "STARTED"; b_done[cid] = 1
        } else if (tag == "[ORDER:CLAIM]") {
          b_owner[cid] = (tok[4] ~ ("^agent=(" agents_re ")$") ? substr(tok[4], 7) : "unknown")
          b_status[cid] = (nf == 5 && tok[5] == "pending" ? "PENDING" : "LEGACY")
          b_done[cid] = 1
        }
      }
      if (!(cid in r_done)) {
        if (tag == "[ORDER:RELEASE]" && tok[4] == "role=reviewer") { r_done[cid] = 1 }
        else if (tag == "[ORDER:TAKEOVER]" && tok[4] == "role=reviewer") {
          r_owner[cid] = (tok[5] ~ ("^agent=(" agents_re ")$") ? substr(tok[5], 7) : "unknown")
          r_status[cid] = "STARTED"; r_done[cid] = 1
        } else if (tag == "[ORDER:START]" && tok[4] == "role=reviewer") {
          r_owner[cid] = substr(tok[5], 7)
          r_status[cid] = "STARTED"; r_done[cid] = 1
        } else if (tag == "[ORDER:REVIEWER]") {
          r_owner[cid] = (tok[4] ~ ("^agent=(" agents_re ")$") ? substr(tok[4], 7) : "unknown")
          r_status[cid] = (nf == 5 && tok[5] == "pending" ? "PENDING" : "LEGACY")
          r_done[cid] = 1
        }
      }
      if (tag == "[ORDER:START]" && tok[4] == "role=builder" && tok[5] ~ /^agent=/) b_eng[cid SUBSEP substr(tok[5], 7)] = 1
      if (tag == "[ORDER:START]" && tok[4] == "role=reviewer" && tok[5] ~ /^agent=/) r_eng[cid SUBSEP substr(tok[5], 7)] = 1
      if (tag == "[ORDER:TAKEOVER]" && tok[4] == "role=builder") {
        if (tok[5] ~ /^agent=/) b_eng[cid SUBSEP substr(tok[5], 7)] = 1
        if (tok[6] ~ /^from=/) b_eng[cid SUBSEP substr(tok[6], 6)] = 1
      }
      if (tag == "[ORDER:TAKEOVER]" && tok[4] == "role=reviewer") {
        if (tok[5] ~ /^agent=/) r_eng[cid SUBSEP substr(tok[5], 7)] = 1
        if (tok[6] ~ /^from=/) r_eng[cid SUBSEP substr(tok[6], 6)] = 1
      }
      if (tag == "[ORDER:CLAIM]" && nf == 4 && tok[4] ~ /^agent=/) b_eng[cid SUBSEP substr(tok[4], 7)] = 1
      if (tag == "[ORDER:REVIEWER]" && nf == 4 && tok[4] ~ /^agent=/) r_eng[cid SUBSEP substr(tok[4], 7)] = 1
      next
    }
    substr($0, 1, plen) == prefix {
      rest = substr($0, plen + 1)
      pos = index(rest, ".md:")
      if (pos <= 0) next
      id = substr(rest, 1, pos - 1)
      if (index(id, "/") > 0 || !(id in exists)) next
      line = substr(rest, pos + 4)
      sub(/\r$/, "", line)
      if (in_body[id]) next
      if (line ~ /^## /) { in_body[id] = 1; next }
      colon = index(line, ":")
      if (colon <= 0) next
      key = substr(line, 1, colon - 1)
      val = sanitize_tab(trim(substr(line, colon + 1)))
      if (key == "PRIORITY") {
        pri_cnt[id]++
        if (pri_cnt[id] == 1) pri_raw[id] = val
        else pri_raw[id] = pri_raw[id] " | " val
      } else if (key == "BRANCH") hdr_branch[id] = val
      else if (key == "AFTER") hdr_after[id] = val
      else if (key == "WORKFLOW") hdr_wf[id] = val
      else if (key == "BUILDER") { hdr_b[id] = val; hdr_fixed[id] = 1 }
      else if (key == "REVIEWER") { hdr_r[id] = val; hdr_fixed[id] = 1 }
      else if (key == "BUILDER_MODEL" || key == "MODEL") hdr_bm[id] = toupper(val)
      else if (key == "REVIEWER_MODEL" || key == "REVIEW_MODEL") hdr_rm[id] = toupper(val)
      next
    }
    END {
      sort_ids_by_id(ids, id_cnt)
      for (i = 1; i <= id_cnt; i++) {
        id = ids[i]
        # Parse AFTER list (deduplicated exact IDs)
        after_cnt[id] = 0
        after_norm[id] = ""
        if (hdr_after[id] != "") {
          raw_n = split(hdr_after[id], raw_parts, ",")
          for (j = 1; j <= raw_n; j++) {
            d = clean_id(raw_parts[j])
            if (d == "" || d == "-" || ((id SUBSEP d) in seen_dep)) continue
            seen_dep[id SUBSEP d] = 1
            after_cnt[id]++
            after_dep[id, after_cnt[id]] = d
            after_norm[id] = (after_norm[id] == "" ? d : after_norm[id] "," d)
          }
        }
        # Parse declared PRIORITY
        if (pri_cnt[id] == 0) {
          d_stat[id] = "missing"; d_val[id] = ""
        } else if (pri_cnt[id] > 1) {
          d_stat[id] = "duplicate"; d_val[id] = ""
        } else if (pri_raw[id] ~ /^P[0-3]$/) {
          d_stat[id] = "valid"; d_val[id] = pri_raw[id]
        } else {
          d_stat[id] = "invalid"; d_val[id] = ""
        }
        # Compute base effective priority
        st = state[id]
        has_num = match(id, /^[0-9]+/)
        id_num = (has_num > 0 ? substr(id, 1, RLENGTH) + 0 : -1)
        id_suf = (has_num > 0 ? substr(id, RLENGTH + 1) : id)
        issue_txt = (d_stat[id] == "missing" ? "missing PRIORITY header, defaulting to P2" : (d_stat[id] == "duplicate" ? "duplicate PRIORITY header (" pri_raw[id] "), defaulting to P2" : "invalid PRIORITY header (" (pri_raw[id] == "" ? "empty" : pri_raw[id]) "), defaulting to P2"))
        p_warn[id] = ""
        if (st == "DONE" || st == "CANCELLED") {
          base_eff[id] = (d_stat[id] == "valid" ? d_val[id] : "")
          p_orig[id] = "historical"
        } else if (id in fixed_p0) {
          base_eff[id] = "P0"
          p_orig[id] = "fixed_p0"
        } else if (has_num > 0 && id_num >= (new_pri_min + 0)) {
          if (d_stat[id] == "valid") {
            base_eff[id] = d_val[id]; p_orig[id] = "declared"
          } else {
            base_eff[id] = "P2"; p_orig[id] = "invalid_fallback"; p_warn[id] = issue_txt
          }
        } else {
          if (d_stat[id] == "valid") {
            if (d_val[id] == "P0") { base_eff[id] = "P1"; p_orig[id] = "legacy_downgraded" }
            else if (d_val[id] == "P1") { base_eff[id] = "P2"; p_orig[id] = "legacy_downgraded" }
            else if (d_val[id] == "P2") { base_eff[id] = "P3"; p_orig[id] = "legacy_downgraded" }
            else { base_eff[id] = "P3"; p_orig[id] = "legacy_kept" }
          } else {
            base_eff[id] = "P2"; p_orig[id] = "legacy_fallback"; p_warn[id] = issue_txt
          }
        }
        eff_p[id] = base_eff[id]
        eff_rank[id] = pri_rank(base_eff[id])
        eff_inh[id] = 0
        eff_root[id] = (base_eff[id] != "" ? id : "")
        eff_via[id] = ""
        eff_hops[id] = 0
      }

      # 1. Cycle detection on unfinished non-cancelled nodes
      max_passes = id_cnt + 1
      for (i = 1; i <= id_cnt; i++) {
        id = ids[i]
        if (state[id] == "DONE" || state[id] == "CANCELLED") continue
        visit_gen++
        cp = dfs_cycle(id, id, "#" id)
        if (cp != "") {
          in_cycle[id] = 1
          cycle_path[id] = cp
        }
      }

      # 2. Direct & transitive dead-blocked detection for NEW orders
      for (i = 1; i <= id_cnt; i++) {
        id = ids[i]
        st = state[id]
        if (st == "BLOCKED" || st == "CANCELLED") is_dead[id] = 1
        else if (st == "DONE" || st == "CLAIMED") is_dead[id] = 0
        else {
          dead = (in_cycle[id] ? 1 : 0)
          for (k = 1; k <= after_cnt[id]; k++) {
            d = after_dep[id, k]
            if (!(d in exists) || state[d] == "BLOCKED" || state[d] == "CANCELLED" || in_cycle[d]) {
              dead = 1; break
            }
          }
          is_dead[id] = dead
        }
      }
      for (pass = 0; pass < max_passes; pass++) {
        changed = 0
        for (i = 1; i <= id_cnt; i++) {
          id = ids[i]
          if (state[id] != "NEW" || is_dead[id]) continue
          for (k = 1; k <= after_cnt[id]; k++) {
            d = after_dep[id, k]
            if ((d in exists) && state[d] == "NEW" && is_dead[d]) {
              is_dead[id] = 1; changed = 1; break
            }
          }
        }
        if (!changed) break
      }

      # 3. Fixed-point recursive priority inheritance (dead-blocked NEW successors propagate only to BLOCKED deps)
      for (pass = 0; pass < max_passes; pass++) {
        changed = 0
        for (i = 1; i <= id_cnt; i++) {
          sid = ids[i]
          if (eff_p[sid] == "" || eff_root[sid] == "") continue
          if (state[sid] != "NEW" && state[sid] != "CLAIMED") continue
          for (k = 1; k <= after_cnt[sid]; k++) {
            did = after_dep[sid, k]
            if (("#" did) == ("#" sid) || !(did in exists)) continue
            if (state[did] == "DONE" || state[did] == "CANCELLED") continue
            if (is_dead[sid] && state[did] != "BLOCKED") continue
            if (("#" eff_root[sid]) == ("#" did)) continue
            nh = eff_hops[sid] + 1
            upd = 0
            if (eff_rank[sid] < eff_rank[did]) {
              upd = 1
            } else if (eff_rank[sid] == eff_rank[did] && eff_inh[did]) {
              rc = cmp_id(eff_root[sid], eff_root[did])
              if (rc < 0) upd = 1
              else if (rc == 0) {
                if (nh < eff_hops[did]) upd = 1
                else if (nh == eff_hops[did] && cmp_id(sid, eff_via[did]) < 0) upd = 1
              }
            }
            if (upd) {
              eff_rank[did] = eff_rank[sid]
              eff_p[did] = eff_p[sid]
              eff_inh[did] = 1
              eff_root[did] = eff_root[sid]
              eff_via[did] = sid
              eff_hops[did] = nh
              changed = 1
            }
          }
        }
        if (!changed) break
      }

      # 4. Evaluate role assignment, eligibility, and block reasons
      act_cnt = 0; hist_cnt = 0
      for (i = 1; i <= id_cnt; i++) {
        id = ids[i]
        st = state[id]
        wf = hdr_wf[id]
        open_r = ((wf == "CROSS" || wf == "CRITICAL") && !hdr_fixed[id])
        b_out[id] = (open_r ? (b_owner[id] != "" ? b_owner[id] : "OPEN") : (hdr_b[id] != "" ? hdr_b[id] : "-"))
        r_out[id] = (open_r ? (r_owner[id] != "" ? r_owner[id] : "OPEN") : (hdr_r[id] != "" ? hdr_r[id] : "-"))
        b_st[id] = (open_r ? (b_status[id] != "" ? b_status[id] : "OPEN") : (hdr_b[id] != "" ? "FIXED" : "OPEN"))
        r_st[id] = (open_r ? (r_status[id] != "" ? r_status[id] : "OPEN") : (hdr_r[id] != "" ? "FIXED" : "OPEN"))
        bm[id] = (hdr_bm[id] != "" ? hdr_bm[id] : "-")
        rm[id] = (hdr_rm[id] != "" ? hdr_rm[id] : bm[id])

        # assigned_order parity
        b_asgn[id] = 0; r_asgn[id] = 0
        if (open_r) {
          if (agent != "") {
            if (r_owner[id] != "unknown" && r_owner[id] != agent && !((id SUBSEP agent) in r_eng) && (b_owner[id] == "" || b_owner[id] == agent)) b_asgn[id] = 1
            if (b_owner[id] != "unknown" && b_owner[id] != agent && !((id SUBSEP agent) in b_eng) && (r_owner[id] == "" || r_owner[id] == agent)) r_asgn[id] = 1
          }
        } else if (hdr_b[id] == "" && hdr_r[id] == "" && wf == "") {
          if (agent == "") { b_asgn[id] = 1; r_asgn[id] = 1 }
        } else if (agent != "") {
          if (agent == hdr_b[id]) b_asgn[id] = 1
          if (wf != "SWARM" && agent == hdr_r[id]) r_asgn[id] = 1
        }

        m_cnt = 0; cyc_cnt = 0; can_cnt = 0; blk_cnt = 0; w_cnt = 0; unmet_cnt = 0
        for (k = 1; k <= after_cnt[id]; k++) {
          d = after_dep[id, k]
          if (!(d in exists)) { m_arr[++m_cnt] = d; unmet_cnt++ }
          else if (state[d] == "DONE") { }
          else if (state[d] == "CANCELLED") { can_arr[++can_cnt] = d; unmet_cnt++ }
          else if (state[d] == "BLOCKED") { blk_arr[++blk_cnt] = d; unmet_cnt++ }
          else {
            unmet_cnt++
            if (in_cycle[d]) cyc_arr[++cyc_cnt] = d
            else w_arr[++w_cnt] = d
          }
        }
        reason = ""
        if (st == "BLOCKED") reason = "blocked"
        else if (st == "CANCELLED") reason = "cancelled"
        else if (st == "NEW") {
          if (m_cnt > 0) reason = (reason == "" ? "" : reason "; ") "missing dep " join_list(m_arr, m_cnt, "#")
          if (in_cycle[id]) reason = (reason == "" ? "" : reason "; ") "dependency cycle " cycle_path[id]
          else if (cyc_cnt > 0) reason = (reason == "" ? "" : reason "; ") "dep in cycle " join_list(cyc_arr, cyc_cnt, "#")
          if (can_cnt > 0) reason = (reason == "" ? "" : reason "; ") "dep cancelled " join_list(can_arr, can_cnt, "#")
          if (blk_cnt > 0) reason = (reason == "" ? "" : reason "; ") "dep blocked " join_list(blk_arr, blk_cnt, "#")
          if (w_cnt > 0) reason = (reason == "" ? "" : reason "; ") "waiting on " join_list(w_arr, w_cnt, "#")
        }
        blk_reason[id] = reason

        b_glob[id] = (st == "NEW" && unmet_cnt == 0 && !in_cycle[id] ? 1 : 0)
        r_glob[id] = (st == "CLAIMED" && r_owner[id] == "" && wf != "SWARM" ? 1 : 0)
        b_elig[id] = (b_glob[id] && b_asgn[id] ? 1 : 0)
        r_elig[id] = (r_glob[id] && r_asgn[id] ? 1 : 0)

        if (st != "DONE" && st != "CANCELLED") act_ids[++act_cnt] = id
        else hist_ids[++hist_cnt] = id
      }

      sort_active_by_pri(act_ids, act_cnt)
      sort_ids_by_id(hist_ids, hist_cnt)
      b_rk = 0; r_rk = 0
      for (i = 1; i <= act_cnt; i++) {
        id = act_ids[i]
        g_rank[id] = i
        if (b_glob[id]) b_rank[id] = ++b_rk
        if (r_glob[id]) r_rank[id] = ++r_rk
        print_row(id)
      }
      for (i = 1; i <= hist_cnt; i++) {
        print_row(hist_ids[i])
      }
    }
    function print_row(id,    ds, dv, be, ep, orig, wn, inf, inv, br, gr, brk, rrk) {
      ds = d_stat[id]
      if (ds == "valid") dv = d_val[id]
      else if (ds == "missing") dv = "MISSING"
      else if (ds == "duplicate") dv = "DUPLICATE:" pri_raw[id]
      else dv = "INVALID:" (pri_raw[id] == "" ? "EMPTY" : pri_raw[id])
      be = (base_eff[id] != "" ? base_eff[id] : "-")
      ep = (eff_p[id] != "" ? eff_p[id] : "-")
      orig = p_orig[id]
      wn = (p_warn[id] != "" ? p_warn[id] : "-")
      inf = (eff_inh[id] ? eff_root[id] : "NONE")
      inv = (eff_inh[id] ? eff_via[id] : "NONE")
      br = (blk_reason[id] != "" ? blk_reason[id] : "NONE")
      gr = (g_rank[id] != "" ? g_rank[id] : "-")
      brk = (b_rank[id] != "" ? b_rank[id] : "-")
      rrk = (r_rank[id] != "" ? r_rank[id] : "-")
      printf "%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\t%d\t%d\t%d\t%d\t%d\t%s\t%s\t%s\t%d\t%d\n", \
        id, state[id], (hdr_branch[id] != "" ? hdr_branch[id] : "-"), (after_norm[id] != "" ? after_norm[id] : ""), \
        (hdr_wf[id] != "" ? hdr_wf[id] : "-"), b_out[id], b_st[id], r_out[id], r_st[id], bm[id], rm[id], \
        ds, dv, be, ep, orig, wn, inf, inv, br, is_dead[id], b_glob[id], r_glob[id], b_elig[id], r_elig[id], \
        gr, brk, rrk, b_asgn[id], r_asgn[id]
    }'
}

# next_order_id <TIP> <builder|reviewer> [TARGET_ID] -> first eligible id sorted by effective priority, then natural ID
next_order_id() {
  _tip="$1"; _role="$2"; _target="${3:-}"
  queue_snapshot_rows "$_tip" "$HS_AGENT" | LC_ALL=C awk -F'\t' -v role="$_role" -v target="$_target" '
    target != "" && ("#" $1) != ("#" target) { next }
    role == "builder" && $24 == 1 { print $1; exit }
    role == "reviewer" && $25 == 1 { print $1; exit }'
}

# queue_has_future_work <TIP> <builder|reviewer> -> exit 0 if non-dead work may still arrive for this role.
queue_has_future_work() {
  _tip="$1"; _role="$2"
  queue_snapshot_rows "$_tip" "$HS_AGENT" | LC_ALL=C awk -F'\t' -v role="$_role" '
    role == "builder" && $2 == "NEW" && $29 == 1 && $21 == 0 { found = 1; exit }
    role == "reviewer" && (($2 == "NEW" && $30 == 1 && $21 == 0) || ($2 == "CLAIMED" && $30 == 1 && $23 == 1)) { found = 1; exit }
    END { exit !found }'
}

# queue_has_active_work <TIP> -> exit 0 while any non-dead NEW or CLAIMED order remains.
queue_has_active_work() {
  _tip="$1"
  queue_snapshot_rows "$_tip" "$HS_AGENT" | LC_ALL=C awk -F'\t' -v agent="$HS_AGENT" -v role="${ROLE:-builder}" '
    agent != "" && ((role == "builder" && $29 != 1) || (role == "reviewer" && $30 != 1)) { next }
    $2 == "CLAIMED" || ($2 == "NEW" && $21 == 0) { found = 1; exit }
    END { exit !found }'
}

# print_order_priority_meta <TIP> <ID> -> prints declared/effective/origin/inheritance/warning/rank/block reason lines
print_order_priority_meta() {
  _pm_tip="$1"; _pm_id="$2"
  queue_snapshot_rows "$_pm_tip" "$HS_AGENT" | LC_ALL=C awk -F'\t' -v id="$_pm_id" '
    ("#" $1) == ("#" id) {
      print "DECLARED_PRIORITY: " $13
      print "EFFECTIVE_PRIORITY: " $15
      print "BASE_PRIORITY: " $14
      print "PRIORITY_ORIGIN: " $16
      if ($18 != "NONE") {
        if ($19 != "NONE" && ("#" $19) != ("#" $18)) print "INHERITED_FROM: " $18 " (via " $19 ")"
        else print "INHERITED_FROM: " $18
      } else {
        print "INHERITED_FROM: NONE"
      }
      if ($17 != "-") print "PRIORITY_WARNING: " $17
      print "GLOBAL_RANK: " $26
      print "BLOCK_REASON: " $20
      exit
    }'
}

# print_unavailable_reason <TIP> <ROLE> <TARGET_ID>
print_unavailable_reason() {
  _ur_tip="$1"; _ur_role="$2"; _ur_id="$3"
  queue_snapshot_rows "$_ur_tip" "$HS_AGENT" | LC_ALL=C awk -F'\t' -v role="$_ur_role" -v id="$_ur_id" '
    ("#" $1) == ("#" id) {
      found = 1
      print "DECLARED_PRIORITY: " $13
      print "EFFECTIVE_PRIORITY: " $15
      if ($18 != "NONE") {
        if ($19 != "NONE" && ("#" $19) != ("#" $18)) print "INHERITED_FROM: " $18 " (via " $19 ")"
        else print "INHERITED_FROM: " $18
      } else {
        print "INHERITED_FROM: NONE"
      }
      if ($17 != "-") print "PRIORITY_WARNING: " $17
      if ($20 != "NONE") {
        print "BLOCK_REASON: " $20
      } else if (role == "builder") {
        if ($2 == "DONE") print "BLOCK_REASON: ORDER_DONE"
        else if ($2 == "CLAIMED") print "BLOCK_REASON: ALREADY_CLAIMED"
        else if ($29 != 1) print "BLOCK_REASON: NOT_ASSIGNED_OR_INDEPENDENCE"
        else print "BLOCK_REASON: UNAVAILABLE"
      } else {
        if ($5 == "SWARM") print "BLOCK_REASON: SWARM_NO_REVIEWER_QUEUE"
        else if ($2 == "DONE") print "BLOCK_REASON: ORDER_DONE"
        else if ($2 != "CLAIMED") print "BLOCK_REASON: NOT_CLAIMED(" $2 ")"
        else if ($23 == 0) print "BLOCK_REASON: REVIEWER_ALREADY_CLAIMED"
        else if ($30 != 1) print "BLOCK_REASON: NOT_ASSIGNED_OR_INDEPENDENCE"
        else print "BLOCK_REASON: UNAVAILABLE"
      }
      exit
    }
    END {
      if (!found) print "BLOCK_REASON: ORDER_NOT_FOUND"
    }'
}

print_order() {
  _tip="$1"; _id="$2"; _role="$3"
  echo "ID: $_id"
  order_summary "$_tip" "$_id" "$_role"
  echo "BRANCH: $(order_field "$_tip" "$_id" BRANCH)"
  echo "BASE: $(order_field "$_tip" "$_id" BASE)"
  _atts=$(git ls-tree --name-only "$_tip" "orders/$_id/" 2>/dev/null || true)
  if [ -n "$_atts" ]; then
    echo "ATTACHMENTS (read with: git show origin/$ORDER_LEDGER:<path>):"
    printf '%s\n' "$_atts" | sed 's/^/  /'
  fi
  echo "--- order ($_role section) ---"
  if [ "$_role" = "builder" ]; then
    git show "$_tip:orders/$_id.md" | sed -n '/^## Builder/,/^## Reviewer/p' | sed '$d'
  else
    git show "$_tip:orders/$_id.md" | sed -n '/^## Reviewer/,$p'
  fi
}

# print_check_schedule -> PHASE and when the caller should look again
print_check_schedule() {
  echo "PHASE: $(schedule_phase)"
  echo "WAIT_KIND: $(reviewer_wait_kind)"
  echo "NEXT_CHECK: $(epoch_to_iso "$(next_reviewer_check_epoch)")"
}

case "$CMD" in
  order-hold-new)
    ID="${2:?missing ID}"
    case "$ID" in *[!0-9a-z]*) exit 1 ;; esac
    TIP=$(ledger_fetch)
    [ -n "$TIP" ] || exit 1
    case "$(order_state "$TIP" "$ID")" in
      BLOCKED) echo "Already blocked: $ID" ;;
      NEW)
        [ -z "$(claimed_agent "$TIP" "$ID" reviewer)" ] || order_conflict "active reviewer"
        CLAIM_TIP="$TIP"; ledger_commit "[ORDER:BLOCKED] $ID ${3:?reason}" ;;
      *) echo "Not NEW: $ID" >&2; exit 1 ;;
    esac
    ;;

  order-post)
    FILE="${2:?Usage: handshake.sh order-post <ORDER_FILE.md> [ATTACHMENT...]}"
    shift 2
    [ -f "$FILE" ] || { echo "=== ORDER_FILE_MISSING: $FILE ==="; exit 1; }
    ID=$(sed -n 's/^ID:[[:space:]]*//p' "$FILE" | head -n 1)
    TITLE=$(sed -n 's/^TITLE:[[:space:]]*//p' "$FILE" | head -n 1)
    BRANCH=$(sed -n 's/^BRANCH:[[:space:]]*//p' "$FILE" | head -n 1)
    guard_topic "$BRANCH"
    BASE=$(sed -n 's/^BASE:[[:space:]]*//p' "$FILE" | head -n 1)
    guard_base "$BASE"
    validate_assignment "$FILE"
    if [ -z "$ID" ] || [ -z "$TITLE" ] || [ -z "$BRANCH" ] || [ -z "$BASE" ] \
       || ! grep -q '^## Builder' "$FILE" || ! grep -q '^## Reviewer' "$FILE"; then
      echo "=== ORDER_INVALID: need ID/TITLE/BRANCH/BASE header lines and '## Builder' + '## Reviewer' sections ==="
      exit 1
    fi
    [ "$ORDER_LEDGER" = "$_CFG_ORDERS_BRANCH" ] && [ "${PLAN_ID_BRANCH:-$_CFG_PLAN_IDS_BRANCH}" = "$_CFG_PLAN_IDS_BRANCH" ] || exit 1
    printf '%s\n' "$ID" | grep -Eq '^[1-9][0-9]*$' || { echo "=== ORDER_INVALID: ID must be a positive integer ===" >&2; exit 1; }
    is_new_merge_policy_id "$ID" || { echo "=== ORDER_INVALID: order ID must exceed legacyMergeCutoffId ($LEGACY_MERGE_CUTOFF_ID) ===" >&2; exit 1; }
    case "$BRANCH" in feat/plan-"$ID"-?*) ;; *) echo "Wrong branch prefix"; exit 1 ;; esac
    git fetch -q origin "+refs/heads/$PLAN_ID_BRANCH:refs/remotes/origin/$PLAN_ID_BRANCH"
    git log "origin/$PLAN_ID_BRANCH" --format=%s | grep -Fxq "plan-id $ID: $TITLE" || { echo "Unreserved ID or wrong title"; exit 1; }
    TIP=$(ledger_fetch)
    [ -n "$TIP" ] || exit 1
    CLAIM_TIP="$TIP"
    if git cat-file -e "$TIP:orders/$ID.md" 2>/dev/null; then
      if [ "$#" -eq 0 ] && ! git cat-file -e "$TIP:orders/$ID" 2>/dev/null && [ "$(git rev-parse "$TIP:orders/$ID.md")" = "$(git hash-object --no-filters "$FILE")" ]; then
        echo "=== ORDER_ALREADY_POSTED: $ID ==="; exit 0
      fi
      echo "=== ORDER_LOCKED: $ID ==="; exit 1
    fi
    if sed '/^## /q' "$FILE" | grep -Eq '^WORKFLOW:[[:space:]]*(CROSS|CRITICAL)$' &&
       sed '/^## /q' "$FILE" | grep -Eq '^(BUILDER|REVIEWER):'; then
      echo "ORDER_INVALID: omit BUILDER and REVIEWER on new orders" >&2
      exit 1
    fi
    _post_batch=$(awk '/^## /{exit} /^BATCH-WO:/{sub(/^BATCH-WO:[[:space:]]*/,""); print; exit}' "$FILE")
    if [ -n "$_post_batch" ]; then
      _pb_existing=$(batch_wo_order_ids "$TIP" "$_post_batch")
      if [ -n "$_pb_existing" ]; then
        echo "=== ORDER_INVALID: BATCH-WO $_post_batch already belongs to order #$(echo $_pb_existing) (1 BATCH-WO order = 1 batch) ==="
        exit 1
      fi
    fi
    for A in "$@"; do [ -f "$A" ] || { echo "=== ATTACHMENT_MISSING: $A ==="; exit 1; }; done
    ledger_commit "[ORDER:NEW] $ID $TITLE" "$ID" "$FILE" "$@"
    echo "=== ORDER_POSTED: $ID ($BRANCH) ==="
    ;;

  order-list)
    TIP=$(ledger_fetch || true)
    [ -n "$TIP" ] || { echo "=== NO_ORDER_LEDGER ==="; exit 0; }
    queue_snapshot_rows "$TIP" "$HS_AGENT" | LC_ALL=C awk -F'\t' -v agent="$HS_AGENT" '
      BEGIN {
        print "=== GLOBAL_ORDER (active sorted by effective priority, then natural ID) ==="
        bg = ""; rg = ""; br = ""; rr = ""
      }
      {
        inh = ($18 != "NONE" ? (($19 != "NONE" && ("#" $19) != ("#" $18)) ? $18 " (via " $19 ")" : $18) : "NONE")
        printf "%-6s %-10s %-45s AFTER=%s\n", $1, $2, $3, $4
        print "BUILDER: " $6
        print "BUILDER_STATUS: " $7
        print "REVIEWER: " $8
        print "REVIEWER_STATUS: " $9
        print "WORKFLOW: " $5
        print "BUILDER_MODEL: " $10
        print "REVIEWER_MODEL: " $11
        print "DECLARED_PRIORITY: " $13
        print "EFFECTIVE_PRIORITY: " $15
        print "PRIORITY_ORIGIN: " $16
        print "INHERITED_FROM: " inh
        if ($17 != "-") print "PRIORITY_WARNING: " $17
        print "BLOCK_REASON: " $20
        if ($22 == 1) bg = (bg == "" ? $1 : bg "," $1)
        if ($23 == 1) rg = (rg == "" ? $1 : rg "," $1)
        if ($24 == 1) br = (br == "" ? $1 : br "," $1)
        if ($25 == 1) rr = (rr == "" ? $1 : rr "," $1)
      }
      END {
        print "BUILDER_CLAIMABLE_ORDER: " (bg != "" ? bg : "NONE")
        print "REVIEWER_CLAIMABLE_ORDER: " (rg != "" ? rg : "NONE")
        if (agent != "") {
          print "BUILDER_ELIGIBLE_FOR_" agent ": " (br != "" ? br : "NONE")
          print "REVIEWER_ELIGIBLE_FOR_" agent ": " (rr != "" ? rr : "NONE")
        }
      }'
    ;;

  order-show|order-status)
    ID="${2:?Usage: handshake.sh order-show <ID> [builder|reviewer]}"
    ROLE="${3:-builder}"
    TIP=$(ledger_fetch || true)
    [ -n "$TIP" ] && git cat-file -e "$TIP:orders/$ID.md" 2>/dev/null || { echo "=== ORDER_NOT_FOUND: $ID ==="; exit 1; }
    echo "STATE: $(order_state "$TIP" "$ID")"
    if [ "$CMD" = order-status ]; then
      role_summary "$TIP" "$ID" BUILDER builder
      role_summary "$TIP" "$ID" REVIEWER reviewer
      swap_context "$TIP" "$ID"
      if [ "$sw_count" -gt 0 ]; then
        echo "CROSS_REVIEW_BOUNDARY: $sw_boundary"
        echo "ROLE_EXCHANGES: $sw_count"
      fi
      echo "OBSERVED_SHA: $(last_order_event "$TIP" "$ID")"
      _amend=$(amend_heads "$TIP" "$ID" | head -n 1)
      [ -z "$_amend" ] || echo "AMEND_HEAD: $_amend"
      _stk_m=$(stack_claim_meta "$TIP" "$ID")
      if [ -n "$_stk_m" ]; then
        _stk_on=$(printf '%s' "$_stk_m" | cut -f1)
        _stk_base=$(printf '%s' "$_stk_m" | cut -f2)
        [ -z "$_stk_on" ] || echo "STACKED_ON: $_stk_on"
        [ -z "$_stk_base" ] || echo "STACK_BASE: $_stk_base"
      fi
    else
      print_order "$TIP" "$ID" "$ROLE"
    fi
    ;;

  order-start|order-grab|order-release|order-confirm-unstarted)
    change_role "$@"
    ;;

  order-swap)
    ID="${2:?Usage: order-swap ID OBSERVED_HEAD REASON}"
    sw_head="${3:?observed topic commit required}"
    sw_reason=$(sanitize_ledger_text "${4:-}" 160)
    [ -n "$sw_reason" ] || order_conflict "reason required"
    case "$ID" in ''|*[!0-9]*) order_conflict "invalid order" ;; esac
    ROLE=${HS_ROLE:-}
    validate_actor
    [ -n "$HS_AGENT" ] && [ -n "${HS_CLAIM:-}" ] || order_conflict "started participant required"
    TIP=$(ledger_fetch)
    is_new_merge_policy_id "$ID" && open_roles "$TIP" "$ID" || order_conflict "open assignment required"
    BRANCH=$(order_header_field "$TIP" "$ID" BRANCH)
    guard_topic "$BRANCH"
    case "$BRANCH" in feat/plan-"$ID"-*) ;; *) order_conflict "branch mismatch" ;; esac
    guard_session "$ROLE"
    [ "$_snapshot" = "$TIP" ] || order_conflict "ledger changed"
    require_started "$TIP" "$ID" "$ROLE"
    swap_context "$_snapshot" "$ID"
    fetch_branch_ref_strict "$BRANCH"
    [ -n "$FETCHED_BRANCH_REF" ] && [ "$(git rev-parse "$FETCHED_BRANCH_REF")" = "$sw_head" ] ||
      order_conflict "stale topic"
    sw_tag=$(git log -1 --format=%s "$sw_head" | cut -d' ' -f1)
    case "$sw_tag" in
      "[REVIEW:FIX:"*"]") ;;
      "[REVIEW:PASS]") sw_tag="[REVIEW:FIX:$(git log -1 --format=%s "$sw_head^" | sed -n 's/^\[BUILD:READY:\([0-9][0-9]*\)\].*/\1/p')]" ;;
      *) order_conflict "finish the pending review before exchanging roles" ;;
    esac
    [ "$sw_tag" != '[REVIEW:FIX:]' ] || order_conflict "missing reviewed round"
    [ "$sw_boundary" != "$sw_head" ] || order_conflict "already exchanged at this verdict"
    sw_new=$(git commit-tree "$sw_head^{tree}" -p "$sw_head" -m "$sw_tag Role exchange: $sw_reason" -m "Previous verdict: $sw_head")
    swap_publish "$sw_head" "$sw_new" "$sw_reason"
    ;;

  order-takeover)
    ROLE="${2:?Usage: handshake.sh order-takeover <builder|reviewer> <ID> <OBSERVED_CLAIM_SHA> <REASON>}"
    ID="${3:?Usage: handshake.sh order-takeover <builder|reviewer> <ID> <OBSERVED_CLAIM_SHA> <REASON>}"
    expected="${4:?Usage: handshake.sh order-takeover <builder|reviewer> <ID> <OBSERVED_CLAIM_SHA> <REASON>}"
    raw_reason="${5:-}"
    validate_actor
    [ -n "$HS_AGENT" ] || order_conflict "identity required"
    case "$ID" in ''|*[!0-9]*) order_conflict "invalid ID" ;; esac
    reason=$(sanitize_ledger_text "$raw_reason" 160)
    [ -n "$reason" ] || order_conflict "reason required"
    TIP=$(ledger_fetch || true)
    [ -n "$TIP" ] && git cat-file -e "$TIP:orders/$ID.md" 2>/dev/null && open_roles "$TIP" "$ID" || order_conflict "not an open assignment"
    state=$(order_state "$TIP" "$ID")
    [ "$state" = CLAIMED ] || order_conflict "$state"
    set -- $(role_record "$TIP" "$ID" "$ROLE")
    [ "$#" = 3 ] || order_conflict "role not started"
    old_agent="$1"
    other=builder
    if [ "$ROLE" = builder ]; then other=reviewer; fi
    peer=$(claimed_agent "$TIP" "$ID" "$other")
    case "$2" in
      STARTED|LEGACY) ;;
      PENDING)
        if ! { [ "$ROLE" = reviewer ] && [ "${HS_SELF_REVIEW:-0}" = 1 ] && [ "$peer" = "$HS_AGENT" ]; }; then
          order_conflict "takeover requires started or legacy"
        fi ;;
      *) order_conflict "takeover requires started or legacy" ;;
    esac
    [ "$3" = "$expected" ] || order_conflict "stale claim"
    _tk_self_review=0
    _tk_sr_extra=""
    if [ "$ROLE" = reviewer ] && [ "${HS_SELF_REVIEW:-0}" = 1 ] && [ "$peer" = "$HS_AGENT" ]; then
      _sr_pol=$(order_header_field "$TIP" "$ID" MERGE_POLICY)
      _sr_scope=$(order_header_field "$TIP" "$ID" WRITE_SCOPE)
      _sr_risk=$(order_header_field "$TIP" "$ID" RISK)
      _sr_wf=$(order_header_field "$TIP" "$ID" WORKFLOW)
      _sr_br=$(order_header_field "$TIP" "$ID" BRANCH)
      _sr_base=$(order_header_field "$TIP" "$ID" BASE)
      [ "$_sr_pol" != "HUMAN_APPROVAL" ] || order_conflict "self-review forbidden for HUMAN_APPROVAL order"
      order_touches_protected "$_sr_scope" && order_conflict "self-review forbidden for Red Line 1 protected paths"
      git fetch -q origin "+refs/heads/$_sr_base:refs/remotes/origin/$_sr_base" 2>/dev/null || true
      fetch_branch_ref_strict "$_sr_br"
      _tk_ref="$FETCHED_BRANCH_REF"
      _sr_ev=$(self_review_eval "$TIP" "$ID" "$_sr_br" "$_sr_base" "$HS_AGENT" "${HS_SELF_REVIEW_OWNER_QUOTE:-}")
      _sr_ok=$(printf '%s\n' "$_sr_ev" | sed -n 's/^SELF_REVIEW_ELIGIBLE: //p' | head -n 1)
      _sr_rsn=$(printf '%s\n' "$_sr_ev" | sed -n 's/^REASON: //p' | head -n 1)
      [ "$_sr_ok" = "YES" ] || order_conflict "self-review takeover not eligible yet ($_sr_rsn)"
      _sr_alt="${HS_SELF_REVIEW_MODEL:-}"
      _sr_bm="${HS_SELF_REVIEW_BUILDER_MODEL:-}"
      if [ "$_sr_risk" = "R3" ] || [ "$_sr_wf" = "CRITICAL" ]; then
        _sr_r3_cnt=$(unbackfilled_r3_self_review_count "$TIP" "$ID")
        if [ "${_sr_r3_cnt:-0}" -ge "$HS_MAX_UNBACKFILLED_R3" ]; then
          order_conflict "self-review R3 unbackfilled cap reached ($_sr_r3_cnt/$HS_MAX_UNBACKFILLED_R3); backfill existing merged self-reviews first"
        fi
        _sr_alt_n=$(normalize_model_name "$_sr_alt")
        _sr_bm_n=$(normalize_model_name "$_sr_bm")
        if [ -z "$_sr_alt_n" ] || is_placeholder_value "$_sr_alt" || [ -z "$_sr_bm_n" ] || is_placeholder_value "$_sr_bm" || [ "$_sr_alt_n" = "$_sr_bm_n" ]; then
          order_conflict "R3 self-review takeover requires two distinct declared ADVANCED models (HS_SELF_REVIEW_BUILDER_MODEL and HS_SELF_REVIEW_MODEL)"
        fi
      fi
      _sr_b_cl=$(role_record "$TIP" "$ID" builder | awk '{print $3}')
      _tk_self_review=1
      _tk_sr_extra=$(printf '\nself_review=true\nbuilder_claim=%s\nself_review_alt_model=%s\nself_review_builder_model=%s\nowner_only_client=%s\nNOTE: script can only verify two distinct claim tokens, not true separate session or model' \
        "$_sr_b_cl" "$_sr_alt" "$_sr_bm" "${HS_SELF_REVIEW_OWNER_QUOTE:-none}")
    else
      case "$peer" in unknown|"$HS_AGENT") order_conflict "independent roles required" ;; esac
      if role_ever_engaged "$TIP" "$ID" "$other" "$HS_AGENT"; then
        order_conflict "independent roles required"
      fi
      if [ "${HS_FACTORY:-}" = 1 ]; then
        factory_verify_stall "$TIP" "$ID" "$ROLE"
        _tk_ref="$FETCHED_BRANCH_REF"
      else
        _tk_branch=$(order_header_field "$TIP" "$ID" BRANCH)
        fetch_branch_ref_strict "$_tk_branch"
        _tk_ref="$FETCHED_BRANCH_REF"
      fi
    fi
    _tk_psig=$(takeover_progress_sig "$_tk_ref" "$ROLE")
    _tk_streak=$(takeover_zero_progress_streak "$TIP" "$ID" "$ROLE" "$_tk_psig")
    if [ "${_tk_streak:-0}" -ge 1 ]; then
      _tk_total=$(( _tk_streak + 1 ))
      CLAIM_TIP="$TIP"
      _cb_body=$(printf 'KIND: stalled\nROLE: %s\nSTREAK: %s\nPROGRESS_SIG: %s\nBY: %s\nREASON: %s' "$ROLE" "$_tk_total" "$_tk_psig" "$HS_AGENT" "$reason")
      HS_LEDGER_EXTRA_BODY="$_cb_body" ledger_commit "[ORDER:BLOCKED] $ID kind=stalled zero-progress takeover circuit break role=$ROLE streak=$_tk_total ($reason)"
      echo "=== STALLED_CIRCUIT_BREAK: $ID (role=$ROLE, streak=$_tk_total, progress_sig=$_tk_psig) ==="
      exit 3
    fi
    subject="[ORDER:TAKEOVER] $ID role=$ROLE agent=$HS_AGENT from=$old_agent prev=$expected reason=$reason"
    CLAIM_TIP="$TIP"
    HS_LEDGER_EXTRA_BODY="progress_sig=${_tk_psig}${_tk_sr_extra}" ledger_commit "$subject"
    [ "$_tk_self_review" = 1 ] && echo "NOTE: self_review=true takeover recorded; script can only verify two distinct claim tokens, not true separate session or model."
    order_summary "$_obj" "$ID" "$ROLE"
    ;;

  order-amend)
    # Only after the owner agreed in the current conversation. The script cannot verify that.
    # Scope is add-only and the restored roles keep their original claims.
    # Exceptions:
    # - --test-scope (carryover/factory policy): current Builder adds existing recognized test files on stated basis.
    # - --auto-scope (self-serve policy): current Builder adds up to 2 existing regular non-protected files
    #   (non-R3 orders cannot add forced R3 paths).
    _usage='Usage: handshake.sh order-amend <ID> <OBSERVED_SHA> "<owner confirmation>" [--add-scope "<path,path>"] [--note "<decision>"] [--decision-sha <40-hex>]
       handshake.sh order-amend <ID> <OBSERVED_SHA> "<basis: decision ID or dated owner decision>" --test-scope "<tests/a.test.ts,...>"
       handshake.sh order-amend <ID> <OBSERVED_SHA> "<reason>" --auto-scope "<src/path/a.ts,...>"'
    [ "$#" -ge 4 ] || { echo "$_usage" >&2; exit 2; }
    ID="$2"; expected="$3"; confirm="$4"
    shift 4
    add_scope=""; note=""; has_scope=0; has_note=0; self_serve=0; auto_scope=0; dec_sha=""
    while [ "$#" -gt 0 ]; do
      case "$1:$#" in
        --add-scope:1|--note:1|--test-scope:1|--auto-scope:1|--decision-sha:1) order_conflict "$1 needs a value" ;;
        --add-scope:*) [ "$has_scope" = 0 ] || order_conflict "duplicate --add-scope"; add_scope="$2"; has_scope=1 ;;
        --test-scope:*) [ "$self_serve" = 0 ] || order_conflict "duplicate --test-scope"; add_scope="$2"; self_serve=1 ;;
        --auto-scope:*) [ "$auto_scope" = 0 ] || order_conflict "duplicate --auto-scope"; add_scope="$2"; auto_scope=1 ;;
        --note:*) [ "$has_note" = 0 ] || order_conflict "duplicate --note"; note="$2"; has_note=1 ;;
        --decision-sha:*) dec_sha="$2" ;;
        *) echo "$_usage" >&2; exit 2 ;;
      esac
      shift 2
    done
    if [ -n "$dec_sha" ]; then
      [ "$self_serve$auto_scope" = 00 ] || order_conflict "--decision-sha cannot be combined with --test-scope/--auto-scope"
      printf '%s\n' "$dec_sha" | grep -Eq '^([0-9a-f]{40}|[0-9a-f]{64})$' || order_conflict "invalid --decision-sha"
    fi
    if [ "$self_serve" = 1 ] && [ "$auto_scope" = 1 ]; then
      order_conflict "--test-scope and --auto-scope cannot be combined"
    fi
    if [ "$self_serve" = 1 ]; then
      [ "$has_scope$has_note" = 00 ] || order_conflict "--test-scope cannot be combined with other options"
      has_scope=1
    fi
    if [ "$auto_scope" = 1 ]; then
      [ "$has_scope$has_note" = 00 ] || order_conflict "--auto-scope cannot be combined with other options"
      has_scope=1
    fi
    [ "$has_scope$has_note" != 00 ] || order_conflict "need --add-scope or --note"
    # automated workers export HS_EXPECT_CLAIMED for every call.
    [ "${HS_EXPECT_CLAIMED:-}" != 1 ] || order_conflict "automated workers must not amend"
    ROLE=builder; validate_actor
    [ -n "$HS_AGENT" ] || order_conflict "identity required"
    require_ledger_line "owner confirmation" "$confirm" 600
    ! is_placeholder_value "$confirm" || order_conflict "owner confirmation is a placeholder"
    [ "$has_note" = 0 ] || require_ledger_line "note" "$note" 2400
    printf '%s\n' "$expected" | grep -Eq '^([0-9a-f]{40}|[0-9a-f]{64})$' || order_conflict "invalid OBSERVED_SHA"
    is_new_merge_policy_id "$ID" || order_conflict "orders up to $LEGACY_MERGE_CUTOFF_ID can only be cancelled"

    TIP=$(ledger_fetch || true)
    [ -n "$TIP" ] && git cat-file -e "$TIP:orders/$ID.md" 2>/dev/null || { echo "=== ORDER_NOT_FOUND: $ID ==="; exit 1; }
    CLAIM_TIP="$TIP"
    open_roles "$TIP" "$ID" || order_conflict "not an open assignment"
    if [ "$self_serve" = 1 ]; then
      [ "${HS_ROLE:-builder}" = builder ] || order_conflict "only the builder can add test files"
      [ -n "${HS_CLAIM:-}" ] && [ "$(role_record "$TIP" "$ID" builder)" = "$HS_AGENT STARTED $HS_CLAIM" ] ||
        order_conflict "not the current builder claim"
    fi
    if [ "$auto_scope" = 1 ]; then
      [ "${HS_ROLE:-builder}" = builder ] || order_conflict "only the builder can use --auto-scope"
      [ -n "${HS_CLAIM:-}" ] && [ "$(role_record "$TIP" "$ID" builder)" = "$HS_AGENT STARTED $HS_CLAIM" ] ||
        order_conflict "not the current builder claim"
    fi
    [ "$(last_order_event "$TIP" "$ID")" = "$expected" ] || order_conflict "stale OBSERVED_SHA, rerun order-status"
    state=$(order_state "$TIP" "$ID")
    _self_any=$(( self_serve + auto_scope ))
    case "$state:$_self_any" in
      CLAIMED:1) state=CLAIMED_SELF ;;
      NEW:1)
        if [ "$auto_scope" = 1 ]; then
          order_conflict "--auto-scope requires CLAIMED (got NEW)"
        fi
        order_conflict "--test-scope requires CLAIMED or non-decision/stalled BLOCKED (got NEW)" ;;
      BLOCKED:1)
        _blk_kind=$(latest_block_kind "$TIP" "$ID")
        if [ "$auto_scope" = 1 ]; then
          order_conflict "--auto-scope requires CLAIMED and cannot lift BLOCKED (got BLOCKED${_blk_kind:+ kind=$_blk_kind})"
        fi
        case "$_blk_kind" in
          decision|stalled)
            order_conflict "--test-scope cannot lift a kind=$_blk_kind block; owner order-amend required" ;;
        esac ;;
    esac
    case "$state" in
      CLAIMED_SELF) restored=CLAIMED ;;
      NEW)
        [ -z "$(claimed_agent "$TIP" "$ID" builder)$(claimed_agent "$TIP" "$ID" reviewer)" ] || order_conflict "active claim"
        restored=NEW ;;
      BLOCKED)
        restored=$(ledger_state "$TIP" "$ID" skip-blocked)
        restored=${restored:-NEW} ;;
      *) order_conflict "amend requires BLOCKED or unclaimed NEW (got $state)" ;;
    esac
    case "$restored" in
      NEW) ;;
      CLAIMED) [ -n "$(claimed_agent "$TIP" "$ID" builder)" ] || order_conflict "missing builder claim" ;;
      *) order_conflict "cannot restore $restored" ;;
    esac
    order_header_is_strict "$TIP" "$ID" || order_conflict "malformed order header"

    new_scope=""
    _auto_add_count=0
    if [ "$has_scope" = 1 ]; then
      cur_scope=$(order_header_field "$TIP" "$ID" WRITE_SCOPE)
      [ -n "$cur_scope" ] || order_conflict "order has no WRITE_SCOPE to extend, use --note"
      if [ "$auto_scope" = 1 ]; then
        _raw_count=$(printf '%s\n' "$add_scope" | tr ',' '\n' | sed '/^[[:space:]]*$/d' | wc -l | tr -d ' ')
        [ "${_raw_count:-0}" -le 2 ] || order_conflict "--auto-scope allows at most 2 files"
      fi
      entries=$(amend_scope_entries "$add_scope" "$cur_scope") || order_conflict "invalid WRITE_SCOPE entry ($entries)"
      new_scope=$(printf '%s' "$entries" | tr '\n' ',')
      [ -n "$new_scope" ] || [ "$has_note" = 1 ] || order_conflict "all paths are already in WRITE_SCOPE"
      if [ "$self_serve" = 1 ]; then
        guard_base "$(order_header_field "$TIP" "$ID" BASE)"
        git fetch -q origin "+refs/heads/$HS_DEFAULT_BRANCH:refs/remotes/origin/$HS_DEFAULT_BRANCH" || order_conflict "cannot fetch origin/$HS_DEFAULT_BRANCH"
        ! _ts_bad=$(test_scope_bad_entry "$entries" origin/$HS_DEFAULT_BRANCH) || order_conflict "test scope needs the owner ($_ts_bad)"
        test_scope_basis_ok "$confirm" "origin/$HS_DEFAULT_BRANCH" || order_conflict "basis must match a decision ID pattern or a dated owner decision with details"
      fi
      if [ "$auto_scope" = 1 ]; then
        guard_base "$(order_header_field "$TIP" "$ID" BASE)"
        git fetch -q origin "+refs/heads/$HS_DEFAULT_BRANCH:refs/remotes/origin/$HS_DEFAULT_BRANCH" || order_conflict "cannot fetch origin/$HS_DEFAULT_BRANCH"
        _auto_add_count=$(printf '%s\n' "$entries" | sed '/^$/d' | wc -l | tr -d ' ')
        _prior_auto=$(prior_auto_scope_count "$TIP" "$ID")
        [ $(( ${_prior_auto:-0} + ${_auto_add_count:-0} )) -le 2 ] || order_conflict "--auto-scope allows at most 2 files total per order (already added $_prior_auto)"
        _as_ord_risk=$(order_header_field "$TIP" "$ID" RISK)
        ! _as_bad=$(auto_scope_bad_entry "$entries" origin/$HS_DEFAULT_BRANCH "$_as_ord_risk") || order_conflict "--auto-scope rejected ($_as_bad)"
      fi
      if [ -n "$new_scope" ] && write_scope_has_trust_root "$new_scope" &&
         [ "$(order_header_field "$TIP" "$ID" RISK)" != R3 ]; then
        order_conflict "trust root requires an R3 order"
      fi
    fi

    BRANCH=$(order_header_field "$TIP" "$ID" BRANCH)
    [ -n "$BRANCH" ] || order_conflict "missing order branch"
    guard_topic "$BRANCH"
    if _remote=$(git ls-remote --exit-code origin "refs/heads/$BRANCH"); then
      head=$(printf '%s\n' "$_remote" | cut -f1)
    else
      # Exit status 2 means the branch does not exist. Anything else is unknown, so stop.
      [ "$?" = 2 ] || order_conflict "cannot read remote branch"
      head=none
    fi

    if [ "${HS_BY_DELEGATE:-0}" = "1" ] && [ -z "$dec_sha" ]; then
      order_conflict "delegate agent must not perform owner order-amend without --decision-sha"
    fi
    if [ -n "$dec_sha" ]; then
      [ "$state" = "BLOCKED" ] || order_conflict "--decision-sha is only valid while order $ID is BLOCKED (got $state)"
      git merge-base --is-ancestor "$dec_sha" "$TIP" 2>/dev/null || \
        order_conflict "--decision-sha $dec_sha is not in work-orders ledger history"
      _da_subj=$(git log -1 --format=%s "$dec_sha" 2>/dev/null || true)
      _da_body=$(git log -1 --format=%b "$dec_sha" 2>/dev/null || true)
      printf '%s\n' "$_da_subj" | grep -Eq "^\[ORDER:DECISION\] ${ID} by=delegate " || \
        order_conflict "--decision-sha must reference a by=delegate [ORDER:DECISION] for order $ID"
      _da_req=$(printf '%s\n' "$_da_body" | sed -n 's/^req=//p' | head -n 1)
      _da_latest_blk=$(git log --format='%H %s' "$TIP" | awk -v id="$ID" '$2=="[ORDER:BLOCKED]" && ("#" $3)==("#" id) { print $1; exit }')
      [ -n "$_da_req" ] && [ "$_da_req" = "$_da_latest_blk" ] || \
        order_conflict "--decision-sha $dec_sha does not answer the current BLOCKED request (${_da_latest_blk:-none})"
      _da_overturned=$(git log --format='%s%x1f%b%x1e' "$TIP" 2>/dev/null | awk -v RS="$(printf '\036')" -v FS="$(printf '\037')" -v ds="$dec_sha" '
        {
          subj=$1; sub(/^[ \t\n\r]+/, "", subj); body=$2
          if (subj !~ /^\[ORDER:DELEGATE_CONTROL\]/) next
          if (index(body, "action=overturn")>0 && index(body, "decision_sha=" ds)>0) { found=1; exit }
        }
        END { print (found ? 1 : 0) }')
      [ "$_da_overturned" = 0 ] || order_conflict "--decision-sha $dec_sha has been overturned in ledger"
      _da_cat=$(printf '%s\n' "$_da_body" | sed -n 's/^category=//p' | head -n 1)
      decision_category_delegable "$_da_cat" || order_conflict "decision category $_da_cat is not delegable"
      _da_lstate=$(delegate_ledger_state "$TIP" "$_da_cat")
      [ "$_da_lstate" = "OK" ] || order_conflict "delegate decision is invalid in ledger (state=$_da_lstate)"
      if _da_nd=$(scope_has_non_delegable_path "$(order_header_field "$TIP" "$ID" WRITE_SCOPE)"); then
        order_conflict "delegate order-amend forbidden on non-delegable WRITE_SCOPE ($_da_nd)"
      fi
      if [ -n "$new_scope" ] && _da_nd2=$(scope_has_non_delegable_path "$new_scope"); then
        order_conflict "delegate order-amend forbidden on non-delegable --add-scope ($_da_nd2)"
      fi
      if printf '%s\n%s\n' "$confirm" "$note" | grep -Eiq 'owner confirm(ed|ation)|approved by owner'; then
        order_conflict "delegate order-amend must not claim owner confirmation"
      fi
    fi

    _amend_date=$(TZ="$HS_TZ" date +%Y-%m-%d)
    _amend_extra="amend_mode=owner"
    record="**Amendment $_amend_date** | Owner confirmation: $confirm | Added paths: ${new_scope:-none} | Decision: ${note:-none}"
    if [ -n "$dec_sha" ]; then
      record="**Amendment $_amend_date** | Delegate decision ($dec_sha, not owner confirmation): $confirm | Added paths: ${new_scope:-none} | Decision: ${note:-none}"
      confirm="delegate:$dec_sha $confirm"
      _amend_extra=$(printf 'amend_mode=delegate\ndecision_sha=%s' "$dec_sha")
    elif [ "$self_serve" = 1 ]; then
      record="**Amendment $_amend_date** | Builder self-serve test scope ($HS_AGENT) | Basis: $confirm | Added paths: $new_scope | Reviewer: verify assertions strictly track basis; FIX any skip, delete, or weakening"
      confirm="test-scope: $confirm"
      _amend_extra="amend_mode=test-scope"
    elif [ "$auto_scope" = 1 ]; then
      record="**Amendment $_amend_date** | Builder self-serve non-sensitive scope ($HS_AGENT) | Reason: $confirm | Added paths: $new_scope | Reviewer: verify added scope (prior PASS voided)"
      confirm="auto-scope: $confirm"
      _amend_extra=$(printf 'amend_mode=auto-scope\nauto_scope_count=%s' "$_auto_add_count")
    fi
    _amend_dir=$(mktemp -d)
    trap 'rm -rf "$_amend_dir"; hs_cleanup_loader' EXIT
    git show "$TIP:orders/$ID.md" > "$_amend_dir/old"
    HS_AMEND_SCOPE="$new_scope" HS_AMEND_RECORD="$record" \
      LC_ALL=C awk -v final_nl="$(tail -c 1 "$_amend_dir/old" | wc -l | tr -d ' ')" '
      function out(line) { if (started) printf "\n"; printf "%s", line; started=1 }
      BEGIN { scope=ENVIRON["HS_AMEND_SCOPE"]; record=ENVIRON["HS_AMEND_RECORD"] }
      /^## / { body=1 }
      !body && scope!="" && /^WRITE_SCOPE:/ { out($0 "," scope); scoped++; next }
      { out($0) }
      /^## Builder/ && !b { b=1; if (r) bad=1; out(""); out(record) }
      /^## Reviewer/ && !r { r=1; out(""); out(record) }
      END {
        if (final_nl==1) printf "\n"
        exit (b && r && !bad && (scope=="" || scoped==1) ? 0 : 1)
      }' "$_amend_dir/old" > "$_amend_dir/new" || order_conflict "order needs one WRITE_SCOPE and Builder before Reviewer"
    validate_assignment "$_amend_dir/new"
    if [ -n "$new_scope" ]; then
      for _other_id in $(order_ids "$TIP"); do
        [ "$(norm_id "$_other_id")" != "$(norm_id "$ID")" ] || continue
        [ "$(order_state "$TIP" "$_other_id")" = CLAIMED ] || continue
        _other_scope=$(order_header_field "$TIP" "$_other_id" WRITE_SCOPE)
        if scopes_overlap "$new_scope" "$_other_scope"; then
          order_conflict "WRITE_SCOPE conflicts with CLAIMED order $_other_id"
        fi
      done
    fi
    HS_LEDGER_EXTRA_BODY="$_amend_extra" ledger_commit "[ORDER:AMEND] $ID agent=$HS_AGENT state=$restored head=$head confirm=$confirm" "$ID" "$_amend_dir/new"
    echo "=== ORDER_AMENDED: $ID ==="
    echo "STATE: $restored"
    role_summary "$_obj" "$ID" BUILDER builder
    role_summary "$_obj" "$ID" REVIEWER reviewer
    echo "OBSERVED_SHA: $_obj"
    echo "AMEND_HEAD: $head"
    echo "ADDED_SCOPE: ${new_scope:-NONE}"
    ;;

  order-reconcile-done)
    ID="${2:?Usage: handshake.sh order-reconcile-done <ID> <MERGE_COMMIT_SHA> <NOTE>}"
    MERGE_SHA="${3:?Usage: handshake.sh order-reconcile-done <ID> <MERGE_COMMIT_SHA> <NOTE>}"
    RAW_NOTE="${4:-}"
    case "$ID" in ''|*[!0-9a-zA-Z_-]*|*/*) order_conflict "invalid ID" ;; esac
    [ -z "${HS_AGENT:-}" ] || printf '%s\n' "$HS_AGENT" | grep -Eq "^(${HS_ALLOWED_AGENTS_RE})$" || { echo '=== INVALID_AGENT ==='; exit 1; }
    printf '%s\n' "$MERGE_SHA" | grep -Eq '^[0-9a-fA-F]{7,64}$' || order_conflict "invalid merge commit sha"
    NOTE=$(sanitize_ledger_text "$RAW_NOTE" 200)
    [ -n "$NOTE" ] || order_conflict "note required"
    TIP=$(ledger_fetch || true)
    [ -n "$TIP" ] && git cat-file -e "$TIP:orders/$ID.md" 2>/dev/null || { echo "=== ORDER_NOT_FOUND: $ID ==="; exit 1; }
    STATE=$(order_state "$TIP" "$ID")
    [ "$STATE" = CLAIMED ] || order_conflict "reconcile requires CLAIMED (got $STATE)"
    BASE=$(order_field "$TIP" "$ID" BASE)
    guard_base "$BASE"
    BRANCH=$(order_field "$TIP" "$ID" BRANCH)
    [ -n "$BRANCH" ] || order_conflict "missing order branch"
    guard_topic "$BRANCH"
    git fetch -q origin "+refs/heads/$BASE:refs/remotes/origin/$BASE" || order_conflict "cannot fetch origin/$BASE"
    RESOLVED_SHA=$(git rev-parse --verify "${MERGE_SHA}^{commit}" 2>/dev/null) || order_conflict "merge commit not found"
    git merge-base --is-ancestor "$RESOLVED_SHA" "origin/$BASE" || order_conflict "commit is not an ancestor of origin/$BASE"
    _need_gh=0
    if [ "${HS_SKIP_GH_VERIFY:-0}" != 1 ]; then
      if [ "${HS_REQUIRE_GH_VERIFY:-0}" = 1 ] || git remote get-url origin 2>/dev/null | grep -Eq 'github\.com[:/]'; then
        _need_gh=1
      fi
    fi
    _run_gh=0
    if [ "$_need_gh" = 1 ]; then
      command -v gh >/dev/null 2>&1 || order_conflict "gh required for PR verification (fail-closed)"
      _run_gh=1
    fi
    if [ "$_run_gh" = 1 ]; then
      _rec_rc=0
      _rec_repo=$(github_repo_slug) || _rec_rc=$?
      [ "$_rec_rc" = 0 ] || order_conflict "HS_GITHUB_REPO does not match origin remote"
      if [ -n "$_rec_repo" ]; then
        _vm_rc=0
        _vm_out=$(verify_merged_pr_rest "$_rec_repo" "$BASE" "$BRANCH" "$RESOLVED_SHA") || _vm_rc=$?
        case "$_vm_rc" in
          0) ;;
          2) order_conflict "gh REST verification failed" ;;
          3) order_conflict "open PR still exists for $BRANCH; refusing reconcile" ;;
          *) order_conflict "merge commit does not match a same-repo merged PR for $BRANCH" ;;
        esac
        _matched=$(printf '%s' "$_vm_out" | awk '{print $1}')
        _matched_head=$(printf '%s' "$_vm_out" | awk '{print $3}')
        _bhu_rc=0
        branch_has_unmerged_commits "$BRANCH" "$_matched_head" || _bhu_rc=$?
        case "$_bhu_rc" in
          0) ;;
          1) order_conflict "remote branch $BRANCH has unmerged commits after merged PR #$_matched" ;;
          *) order_conflict "cannot verify remote branch $BRANCH after merged PR #$_matched" ;;
        esac
      else
        _direct_match=$(gh pr list --state merged --base "$BASE" --head "$BRANCH" --limit 20 \
          --json number,isCrossRepository,baseRefName,headRefName,mergeCommit \
          --jq "map(select(.isCrossRepository == false and .baseRefName == \"$BASE\" and .headRefName == \"$BRANCH\" and .mergeCommit.oid == \"$RESOLVED_SHA\")) | .[0].number // empty") || order_conflict "gh pr verification failed"
        _matched=""
        if [ -n "$_direct_match" ]; then
          _matched="$_direct_match"
        else
          _branch_prs=$(gh pr list --state all --base "$BASE" --head "$BRANCH" --limit 20 \
            --json number,isCrossRepository,baseRefName,headRefName \
            --jq "map(select(.isCrossRepository == false and .baseRefName == \"$BASE\" and .headRefName == \"$BRANCH\")) | .[].number") || order_conflict "gh pr verification failed"
          if [ -n "$_branch_prs" ]; then
            _batch_body=$(gh pr list --state merged --base "$BASE" --limit 50 \
              --json number,isCrossRepository,baseRefName,headRefName,mergeCommit,body \
              --jq "map(select(.isCrossRepository == false and .baseRefName == \"$BASE\" and (.headRefName | startswith(\"integration/\")) and .mergeCommit.oid == \"$RESOLVED_SHA\")) | map(.body // \"\") | join(\"\n\")") || order_conflict "gh pr verification failed"
            if [ -z "$_batch_body" ]; then
              _batch_body=$(gh pr list --state merged --base "$BASE" --search "$RESOLVED_SHA" --limit 10 \
                --json number,isCrossRepository,baseRefName,headRefName,mergeCommit,body \
                --jq "map(select(.isCrossRepository == false and .baseRefName == \"$BASE\" and (.headRefName | startswith(\"integration/\")) and .mergeCommit.oid == \"$RESOLVED_SHA\")) | map(.body // \"\") | join(\"\n\")") || order_conflict "gh pr verification failed"
            fi
            if [ -n "$_batch_body" ]; then
              for _pr_num in $_branch_prs; do
                if printf '%s\n' "$_batch_body" | grep -Eiq "(^|[^A-Za-z0-9_])Closes[[:space:]]+#${_pr_num}([^0-9]|$)"; then
                  _matched="$_pr_num"
                  break
                fi
              done
            fi
          fi
        fi
      fi
      [ -n "$_matched" ] || order_conflict "merge commit does not match a merged PR for $BRANCH"
    fi
    SHORT_SHA=$(git rev-parse --short "$RESOLVED_SHA")
    ACTOR="${HS_AGENT:-owner}"
    CLAIM_TIP="$TIP"
    _carry=$(cat "$(carryover_note_file "$ID")" 2>/dev/null || true)
    ledger_commit "[ORDER:DONE] $ID reconciled merge=$SHORT_SHA by=$ACTOR $NOTE${_carry:+ $_carry}"
    rm -f "$(carryover_note_file "$ID")"
    echo "=== ORDER_DONE: $ID (reconciled merge=$SHORT_SHA by=$ACTOR) ==="
    ;;

  factory-reconcile)
    # REST-only (GraphQL-free), always fail-closed (forces HS_REQUIRE_GH_VERIFY=1, ignores HS_SKIP_GH_VERIFY).
    # [177-11]: strictly locked to origin remote's GitHub slug; rejects mismatched HS_GITHUB_REPO.
    [ "${HS_FACTORY:-}" = 1 ] || order_conflict "only a factory may run factory-reconcile"
    [ "${HS_EXPECT_CLAIMED:-}" != 1 ] || order_conflict "automated workers must not run factory-reconcile"
    ROLE=builder; validate_actor
    [ -n "$HS_AGENT" ] || order_conflict "identity required"
    command -v gh >/dev/null 2>&1 || order_conflict "gh required for factory-reconcile (fail-closed)"
    _fr_repo=$(origin_github_repo_slug)
    [ -n "$_fr_repo" ] || order_conflict "cannot determine GitHub repo slug from origin for factory-reconcile"
    if [ -n "${HS_GITHUB_REPO:-}" ]; then
      _fr_env_lc=$(printf '%s' "$HS_GITHUB_REPO" | tr '[:upper:]' '[:lower:]')
      _fr_orig_lc=$(printf '%s' "$_fr_repo" | tr '[:upper:]' '[:lower:]')
      [ "$_fr_env_lc" = "$_fr_orig_lc" ] || order_conflict "HS_GITHUB_REPO ($HS_GITHUB_REPO) does not match origin ($_fr_repo)"
    fi
    shift
    _fr_only_id=""; _fr_dry=0
    while [ "$#" -gt 0 ]; do
      case "$1" in
        --id)
          [ "$#" -ge 2 ] || order_conflict "--id needs a value"
          _fr_only_id="$2"; shift 2 ;;
        --dry-run) _fr_dry=1; shift ;;
        *) echo 'Usage: HS_FACTORY=1 handshake.sh factory-reconcile [--id <ID>] [--dry-run]' >&2; exit 2 ;;
      esac
    done
    if [ -n "$_fr_only_id" ]; then
      case "$_fr_only_id" in ''|*[!0-9a-zA-Z_-]*|*/*) order_conflict "invalid ID" ;; esac
    fi
    TIP=$(ledger_fetch || true)
    [ -n "$TIP" ] || order_conflict "ledger unavailable"
    _fr_count=0; _fr_failed=0
    if [ -n "$_fr_only_id" ]; then
      _fr_ids="$_fr_only_id"
    else
      _fr_ids=$(order_ids "$TIP")
    fi
    for _fr_id in $_fr_ids; do
      git cat-file -e "$TIP:orders/$_fr_id.md" 2>/dev/null || {
        if [ -n "$_fr_only_id" ]; then echo "=== ORDER_NOT_FOUND: $_fr_id ==="; exit 1; fi
        continue
      }
      _fr_state=$(order_state "$TIP" "$_fr_id")
      if [ "$_fr_state" != CLAIMED ]; then
        if [ -n "$_fr_only_id" ]; then order_conflict "factory-reconcile requires CLAIMED (got $_fr_state)"; fi
        continue
      fi
      _fr_base=$(order_field "$TIP" "$_fr_id" BASE)
      guard_base "$_fr_base"
      _fr_branch=$(order_field "$TIP" "$_fr_id" BRANCH)
      [ -n "$_fr_branch" ] || { echo "RECONCILE_ERROR $_fr_id missing-branch" >&2; _fr_failed=1; continue; }
      guard_topic "$_fr_branch"
      git fetch -q origin "+refs/heads/$_fr_base:refs/remotes/origin/$_fr_base" || order_conflict "cannot fetch origin/$_fr_base"
      _fr_rc=0
      _fr_res=$(verify_merged_pr_rest "$_fr_repo" "$_fr_base" "$_fr_branch" "") || _fr_rc=$?
      case "$_fr_rc" in
        0) ;;
        2)
          echo "RECONCILE_ERROR $_fr_id gh-api-failed" >&2
          _fr_failed=1
          continue ;;
        3)
          echo "RECONCILE_REJECTED $_fr_id open-pr-exists" >&2
          _fr_failed=1
          continue ;;
        1)
          if [ -n "$_fr_only_id" ]; then
            echo "RECONCILE_REJECTED $_fr_id no-matching-same-repo-merged-pr" >&2
            _fr_failed=1
          fi
          continue ;;
      esac
      _fr_pr=$(printf '%s' "$_fr_res" | awk '{print $1}')
      _fr_sha=$(printf '%s' "$_fr_res" | awk '{print $2}')
      _fr_head_sha=$(printf '%s' "$_fr_res" | awk '{print $3}')
      _fr_resolved=$(git rev-parse --verify "${_fr_sha}^{commit}" 2>/dev/null || true)
      if [ -z "$_fr_resolved" ] || ! git merge-base --is-ancestor "$_fr_resolved" "origin/$_fr_base"; then
        echo "RECONCILE_REJECTED $_fr_id pr=#$_fr_pr merge=$_fr_sha not-ancestor-of-origin/$_fr_base" >&2
        _fr_failed=1
        continue
      fi
      _fr_bhu_rc=0
      branch_has_unmerged_commits "$_fr_branch" "$_fr_head_sha" || _fr_bhu_rc=$?
      case "$_fr_bhu_rc" in
        0) ;;
        1)
          echo "RECONCILE_REJECTED $_fr_id pr=#$_fr_pr unmerged-branch-commits" >&2
          _fr_failed=1
          continue ;;
        *)
          echo "RECONCILE_ERROR $_fr_id branch-check-failed" >&2
          _fr_failed=1
          continue ;;
      esac
      _fr_short=$(git rev-parse --short "$_fr_resolved")
      if [ "$_fr_dry" = 1 ]; then
        echo "WOULD_RECONCILE $_fr_id pr=#$_fr_pr merge=$_fr_short"
        _fr_count=$(( _fr_count + 1 ))
        continue
      fi
      CLAIM_TIP="$TIP"
      _fr_carry=$(cat "$(carryover_note_file "$_fr_id")" 2>/dev/null || true)
      ledger_commit "[ORDER:DONE] $_fr_id reconciled merge=$_fr_short by=$HS_AGENT factory-reconcile pr=#$_fr_pr${_fr_carry:+ $_fr_carry}" || {
        echo "RECONCILE_ERROR $_fr_id ledger-conflict" >&2
        _fr_failed=1
        break
      }
      rm -f "$(carryover_note_file "$_fr_id")"
      TIP="$_obj"
      echo "RECONCILED $_fr_id pr=#$_fr_pr merge=$_fr_short"
      _fr_count=$(( _fr_count + 1 ))
    done
    [ "$_fr_failed" = 0 ] || exit 1
    echo "=== FACTORY_RECONCILE_DONE: reconciled=$_fr_count ==="
    ;;

  order-decide)
    # Records an owner answer, shadow judgement, or authorized delegate decision for an active
    # [ORDER:BLOCKED] kind=decision request. Does NOT lift BLOCKED (use order-amend to resume).
    # Limitation: script cannot cryptographically verify that by=owner quote truly came from the owner.
    _dec_usage='Usage: handshake.sh order-decide <ID> <REQUEST_COMMIT_SHA> --choice "<option>" --reason "<reason or unspecified>" [--by owner|shadow|delegate] [--quote "<owner quote>"] [--basis "<rule or precedent ref>"]'
    [ "$#" -ge 3 ] || { echo "$_dec_usage" >&2; exit 2; }
    ID="$2"; REQ_SHA="$3"
    shift 3
    _dec_choice=""; _dec_quote=""; _dec_reason=""; _dec_by="owner"; _dec_basis=""
    while [ "$#" -gt 0 ]; do
      case "$1:$#" in
        --choice:1|--quote:1|--reason:1|--by:1|--basis:1) order_conflict "$1 needs a value" ;;
        --choice:*) _dec_choice="$2" ;;
        --quote:*) _dec_quote="$2" ;;
        --reason:*) _dec_reason="$2" ;;
        --by:*) _dec_by="$2" ;;
        --basis:*) _dec_basis="$2" ;;
        *) echo "$_dec_usage" >&2; exit 2 ;;
      esac
      shift 2
    done
    [ "${HS_EXPECT_CLAIMED:-}" != 1 ] || order_conflict "automated workers must not record decisions"
    ROLE=builder; validate_actor
    [ -n "$HS_AGENT" ] || order_conflict "identity required"
    case "$_dec_by" in
      owner|shadow|delegate) ;;
      *) order_conflict "invalid --by value: $_dec_by (expected owner|shadow|delegate)" ;;
    esac
    printf '%s\n' "$REQ_SHA" | grep -Eq '^([0-9a-f]{40}|[0-9a-f]{64})$' || order_conflict "invalid REQUEST_COMMIT_SHA"
    require_ledger_line "choice" "$_dec_choice" 400
    ! is_placeholder_value "$_dec_choice" || order_conflict "choice is a placeholder"
    require_ledger_line "reason" "$_dec_reason" 800
    if [ "$_dec_by" = "owner" ]; then
      [ "${HS_BY_DELEGATE:-0}" != "1" ] || order_conflict "delegate agent must not record by=owner decisions"
      require_ledger_line "quote" "$_dec_quote" 800
      ! is_placeholder_value "$_dec_quote" || order_conflict "quote is a placeholder"
      _dec_basis="${_dec_basis:-owner-quote}"
    elif [ "$_dec_by" = "delegate" ]; then
      require_ledger_line "basis" "$_dec_basis" 600
      ! is_placeholder_value "$_dec_basis" || order_conflict "delegate decision requires concrete --basis pointing to active rules"
      # Delegate decisions must never masquerade as owner confirmation.
      if printf '%s\n%s\n%s\n' "$_dec_choice" "$_dec_reason" "$_dec_basis" | grep -Eiq 'owner confirm(ed|ation)|approved by owner'; then
        order_conflict "delegate decision must not claim owner confirmation"
      fi
    else
      _dec_basis="${_dec_basis:-shadow-draft}"
    fi

    # Fail-closed: ledger MUST be readable before checking delegate state (PR #186 alignment #2).
    TIP=$(ledger_fetch || true)
    [ -n "$TIP" ] || order_conflict "ledger unavailable (delegate treated as disabled)"
    git cat-file -e "$TIP:orders/$ID.md" 2>/dev/null || { echo "=== ORDER_NOT_FOUND: $ID ==="; exit 1; }
    CLAIM_TIP="$TIP"
    [ "$(order_state "$TIP" "$ID")" = BLOCKED ] || order_conflict "order must be BLOCKED to record decision"
    _latest_blk=$(git log --format='%H %s' "$TIP" | awk -v id="$ID" '$2=="[ORDER:BLOCKED]" && ("#" $3)==("#" id) { print $1; exit }')
    [ "$_latest_blk" = "$REQ_SHA" ] || order_conflict "stale REQUEST_COMMIT_SHA (latest block is ${_latest_blk:-none})"
    _blk_body=$(git show -s --format=%B "$REQ_SHA" 2>/dev/null) || order_conflict "request commit not found"
    _blk_kind=$(printf '%s\n' "$_blk_body" | sed -n 's/^KIND:[[:space:]]*//p' | head -n 1)
    [ "$_blk_kind" = "decision" ] || order_conflict "commit $REQ_SHA is not a kind=decision request"
    _dec_cat=$(printf '%s\n' "$_blk_body" | sed -n 's/^CATEGORY:[[:space:]]*//p' | head -n 1)
    decision_category_valid "$_dec_cat" || order_conflict "invalid decision category in request: $_dec_cat"
    # lane/decision policy (Decision Agent Step 3): asking session's claim MUST NOT write shadow or delegate judgements.
    if [ "$_dec_by" != "owner" ] && [ -n "${HS_CLAIM:-}" ]; then
      _req_by_claim=$(printf '%s\n' "$_blk_body" | sed -n 's/^REQUESTED_BY_CLAIM:[[:space:]]*//p' | head -n 1)
      _ord_b_claim=$(role_record "$TIP" "$ID" builder | awk '{print $3}')
      _ord_r_claim=$(role_record "$TIP" "$ID" reviewer | awk '{print $3}')
      if [ "$HS_CLAIM" = "$_req_by_claim" ] || [ "$HS_CLAIM" = "$_ord_b_claim" ] || [ "$HS_CLAIM" = "$_ord_r_claim" ]; then
        order_conflict "asking session claim must not record by=$_dec_by decision (launch a separate decision-agent session)"
      fi
    fi

    # Shadow records do not block a later owner/delegate answer; owner/delegate block ALL further answers
    # (including late by=shadow backfills so agreement streaks cannot be gamed after seeing the answer).
    _already_dec=$(git log --format='%s%x1f%b%x1e' "$TIP" | awk -v RS="$(printf '\036')" -v FS="$(printf '\037')" -v id="$ID" -v req="$REQ_SHA" -v by="$_dec_by" '
      {
        subj=$1; sub(/^[ \t\n\r]+/, "", subj); body=$2
        ntok=split(subj, tok, /[[:space:]]+/)
        if (tok[1] != "[ORDER:DECISION]") next
        if (("#" tok[2]) != ("#" id)) next
        if (index(subj, "req=" req) == 0 && index(body, "req=" req) == 0) next
        is_sh=0
        for (i=1; i<=ntok; i++) {
          if (tok[i] == "by=shadow") { is_sh=1; break }
        }
        if (!is_sh) {
          nbl=split(body, blines, /\n/)
          for (i=1; i<=nbl; i++) {
            bl=blines[i]; sub(/\r$/, "", bl)
            if (bl == "by=shadow") { is_sh=1; break }
          }
        }
        if (by == "shadow") {
          if (is_sh) { found="shadow"; exit }
          else { found="answered"; exit }
        } else {
          if (!is_sh) { found="answered"; exit }
        }
      }
      END { print (found ? found : "0") }')
    if [ "$_already_dec" = "answered" ] && [ "$_dec_by" = "shadow" ]; then
      order_conflict "decision request $REQ_SHA already answered; cannot backfill by=shadow"
    fi
    [ "$_already_dec" = 0 ] || order_conflict "decision request $REQ_SHA already answered for by=$_dec_by"

    if [ "$_dec_by" = "delegate" ]; then
      # 1. Ledger override check (disable/overturn immediately override rules.md).
      _dlg_state=$(delegate_ledger_state "$TIP" "$_dec_cat")
      case "$_dlg_state" in
        DISABLED) order_conflict "delegate is globally disabled in ledger" ;;
        OVERTURNED) order_conflict "delegate category $_dec_cat was overturned in ledger; reverted to shadow mode" ;;
      esac
      # 2. Active rules.md check strictly from trusted origin/$HS_DEFAULT_BRANCH (missing file or unenabled category => rejected).
      git fetch -q origin "+refs/heads/$HS_DEFAULT_BRANCH:refs/remotes/origin/$HS_DEFAULT_BRANCH" 2>/dev/null || order_conflict "cannot fetch origin/$HS_DEFAULT_BRANCH for delegate rules check"
      delegate_rules_category_enabled "$_dec_cat" || order_conflict "delegate category $_dec_cat is not enabled in origin/$HS_DEFAULT_BRANCH rules.md"
      # 3. Full boundary check (category + REVERSIBLE + WRITE_SCOPE + request text + actual diff).
      _dro_br=$(order_header_field "$TIP" "$ID" BRANCH)
      _dro_base=$(order_header_field "$TIP" "$ID" BASE)
      _dro_diff=""
      if [ -n "$_dro_br" ]; then
        _dro_ls_rc=0
        git ls-remote --exit-code --heads origin "$_dro_br" >/dev/null 2>&1 || _dro_ls_rc=$?
        case "$_dro_ls_rc" in
          2) _dro_diff="" ;;
          0)
            git fetch -q origin "+refs/heads/$_dro_base:refs/remotes/origin/$_dro_base" "+refs/heads/$_dro_br:refs/remotes/origin/$_dro_br" 2>/dev/null || \
              order_conflict "cannot fetch branch diff for delegate check"
            _dro_diff=$(git diff --name-only "origin/$_dro_base...origin/$_dro_br" 2>/dev/null) || \
              order_conflict "cannot read branch diff for delegate check" ;;
          *)
            order_conflict "cannot inspect remote branch $_dro_br for delegate check (rc=$_dro_ls_rc)" ;;
        esac
      fi
      if _dro_why=$(decision_requires_owner "$TIP" "$ID" "$REQ_SHA" "$_dro_diff"); then
        order_conflict "decision requires owner ($_dro_why)"
      fi
    fi

    _dec_opts=$(printf '%s\n' "$_blk_body" | sed -n 's/^OPTIONS:[[:space:]]*//p' | head -n 1)
    _dec_rec=$(printf '%s\n' "$_blk_body" | sed -n 's/^RECOMMENDATION:[[:space:]]*//p' | head -n 1)
    _opt_match=$(HS_OPTS="$_dec_opts" HS_CHOICE="$_dec_choice" awk '
      BEGIN {
        c=ENVIRON["HS_CHOICE"]; gsub(/^[ \t]+|[ \t]+$/, "", c)
        n=split(ENVIRON["HS_OPTS"], a, "|")
        for (i=1; i<=n; i++) {
          o=a[i]; gsub(/^[ \t]+|[ \t]+$/, "", o)
          if (o != "" && o == c) { ok=1; break }
        }
        print (ok ? 1 : 0)
      }')
    [ "$_opt_match" = 1 ] || order_conflict "choice is not in request OPTIONS"
    _rec_trim=$(printf '%s' "$_dec_rec" | sed -E 's/^[[:space:]]+//; s/[[:space:]]+$//')
    _ch_trim=$(printf '%s' "$_dec_choice" | sed -E 's/^[[:space:]]+//; s/[[:space:]]+$//')
    _matched_rec="false"
    if [ "$_ch_trim" = "$_rec_trim" ]; then _matched_rec="true"; fi

    if [ "$_dec_by" = "owner" ]; then
      _dec_body=$(printf 'by=owner\ncategory=%s\nchoice=%s\nmatched_recommendation=%s\nreason=%s\nbasis=%s\nquote=%s\nreq=%s\nrecorded_by=%s\nNOTE: script cannot verify that quote truly came from the owner' \
        "$_dec_cat" "$_ch_trim" "$_matched_rec" "$_dec_reason" "$_dec_basis" "$_dec_quote" "$REQ_SHA" "$HS_AGENT")
    else
      _dec_body=$(printf 'by=%s\ncategory=%s\nchoice=%s\nmatched_recommendation=%s\nreason=%s\nbasis=%s\nreq=%s\nrecorded_by=%s\nNOTE: NOT owner confirmation' \
        "$_dec_by" "$_dec_cat" "$_ch_trim" "$_matched_rec" "$_dec_reason" "$_dec_basis" "$REQ_SHA" "$HS_AGENT")
    fi
    HS_LEDGER_EXTRA_BODY="$_dec_body" ledger_commit "[ORDER:DECISION] $ID by=$_dec_by category=$_dec_cat req=$REQ_SHA matched_recommendation=$_matched_rec"
    echo "=== ORDER_DECISION_RECORDED: $ID ==="
    echo "BY: $_dec_by"
    echo "CATEGORY: $_dec_cat"
    echo "CHOICE: $_ch_trim"
    echo "MATCHED_RECOMMENDATION: $_matched_rec"
    echo "REQ_SHA: $REQ_SHA"
    echo "DECISION_SHA: $_obj"
    echo "OBSERVED_SHA: $_obj"
    echo "NOTE: order remains BLOCKED until order-amend."
    ;;

  order-delegate-control)
    # Owner-only control switch for decision delegate: disable, enable, overturn, resolve-overturn.
    # Records immediately override rules.md (PR #186 alignment #2).
    shift
    _dc_action=""; _dc_cat=""; _dc_quote=""; _dc_order=""; _dc_dsha=""; _dc_fix=""
    while [ "$#" -gt 0 ]; do
      case "$1:$#" in
        --action:1|--category:1|--quote:1|--order:1|--decision-sha:1|--fix-order:1) order_conflict "$1 needs a value" ;;
        --action:*) _dc_action="$2" ;;
        --category:*) _dc_cat="$2" ;;
        --quote:*) _dc_quote="$2" ;;
        --order:*) _dc_order="$2" ;;
        --decision-sha:*) _dc_dsha="$2" ;;
        --fix-order:*) _dc_fix="$2" ;;
        *) echo 'Usage: handshake.sh order-delegate-control --action <disable|enable|overturn|resolve-overturn> [--category <cat|all>] --quote "<owner quote>" [--order <ID>] [--decision-sha <SHA>] [--fix-order <FIX_ID>]' >&2; exit 2 ;;
      esac
      shift 2
    done
    [ "${HS_EXPECT_CLAIMED:-}" != 1 ] || order_conflict "automated workers must not alter delegate control"
    [ "${HS_BY_DELEGATE:-}" != 1 ] || order_conflict "delegate agent must not alter delegate control"
    case "$_dc_action" in disable|enable|overturn|resolve-overturn) ;; *) order_conflict "invalid --action: $_dc_action" ;; esac
    require_ledger_line "quote" "$_dc_quote" 800
    ! is_placeholder_value "$_dc_quote" || order_conflict "quote is a placeholder"
    if [ "$_dc_action" = "overturn" ]; then
      decision_category_delegable "$_dc_cat" || order_conflict "overturn requires delegable --category"
    fi
    if [ "$_dc_action" = "resolve-overturn" ]; then
      printf '%s\n' "$_dc_dsha" | grep -Eq '^([0-9a-f]{40}|[0-9a-f]{64})$' || order_conflict "resolve-overturn requires 40-hex or 64-hex --decision-sha"
    fi
    ROLE=builder; validate_actor
    [ -n "$HS_AGENT" ] || order_conflict "identity required"
    TIP=$(ledger_fetch || true)
    [ -n "$TIP" ] || order_conflict "ledger unavailable"
    CLAIM_TIP="$TIP"
    _dc_body=$(printf 'action=%s\ncategory=%s\norder=%s\ndecision_sha=%s\nfix_order=%s\nquote=%s\nrecorded_by=%s\nNOTE: script cannot verify quote truly came from the owner' \
      "$_dc_action" "${_dc_cat:-all}" "$_dc_order" "$_dc_dsha" "$_dc_fix" "$_dc_quote" "$HS_AGENT")
    HS_LEDGER_EXTRA_BODY="$_dc_body" ledger_commit "[ORDER:DELEGATE_CONTROL] action=$_dc_action category=${_dc_cat:-all}"
    echo "=== DELEGATE_CONTROL_RECORDED: action=$_dc_action category=${_dc_cat:-all} ==="
    ;;

  self-review-status)
    _srs_id="${2:?Usage: handshake.sh self-review-status <ID> <BRANCH_OR_NONE> [BASE] [AGENT]}"
    _srs_br="${3:-none}"
    _srs_base="${4:-main}"
    _srs_agent="${5:-${HS_AGENT:-}}"
    TIP=$(ledger_fetch || true)
    [ -n "$TIP" ] || order_conflict "ledger unavailable"
    git cat-file -e "$TIP:orders/$_srs_id.md" 2>/dev/null || { echo "=== ORDER_NOT_FOUND: $_srs_id ==="; exit 1; }
    self_review_eval "$TIP" "$_srs_id" "$_srs_br" "$_srs_base" "$_srs_agent" "${HS_SELF_REVIEW_OWNER_QUOTE:-}"
    ;;

  order-only-client)
    # Records explicit owner instruction that only one client is currently available.
    # Limitation: script cannot verify the quote truly came from the owner.
    _ooc_scope="${2:?Usage: handshake.sh order-only-client <ID|all> <claude|codex|antigravity> --quote \"<owner quote>\" [--clear]}"
    _ooc_client="${3:?Missing client}"
    shift 3
    _ooc_quote=""; _ooc_action="set"
    while [ "$#" -gt 0 ]; do
      case "$1:$#" in
        --quote:1) order_conflict "--quote needs a value" ;;
        --quote:*) _ooc_quote="$2"; shift 2 ;;
        --clear:*) _ooc_action="clear"; shift 1 ;;
        *) echo 'Usage: handshake.sh order-only-client <ID|all> <claude|codex|antigravity> --quote "<owner quote>" [--clear]' >&2; exit 2 ;;
      esac
    done
    [ "${HS_EXPECT_CLAIMED:-}" != 1 ] || order_conflict "automated workers must not record only-client overrides"
    printf '%s\n' "$_ooc_client" | grep -Eq "^(${HS_ALLOWED_AGENTS_RE})$" || order_conflict "invalid client: $_ooc_client"
    require_ledger_line "quote" "$_ooc_quote" 600
    ! is_placeholder_value "$_ooc_quote" || order_conflict "quote is a placeholder"
    ROLE=builder; validate_actor
    [ -n "$HS_AGENT" ] || order_conflict "identity required"
    TIP=$(ledger_fetch || true)
    [ -n "$TIP" ] || order_conflict "ledger unavailable"
    CLAIM_TIP="$TIP"
    if [ "$_ooc_scope" = "all" ]; then
      _ooc_body=$(printf 'action=%s\nscope=all\nclient=%s\nquote=%s\nrecorded_by=%s\nNOTE: script cannot verify quote truly came from the owner' \
        "$_ooc_action" "$_ooc_client" "$_ooc_quote" "$HS_AGENT")
    else
      _ooc_body=$(printf 'action=%s\norder=%s\nclient=%s\nquote=%s\nrecorded_by=%s\nNOTE: script cannot verify quote truly came from the owner' \
        "$_ooc_action" "$_ooc_scope" "$_ooc_client" "$_ooc_quote" "$HS_AGENT")
    fi
    HS_LEDGER_EXTRA_BODY="$_ooc_body" ledger_commit "[ORDER:ONLY_CLIENT] $_ooc_scope client=$_ooc_client action=$_ooc_action"
    echo "=== ORDER_ONLY_CLIENT_RECORDED: $_ooc_scope client=$_ooc_client action=$_ooc_action ==="
    ;;

  order-backfill-review)
    _bf_id="${2:?Usage: handshake.sh order-backfill-review <ID> --status <pass|blocked> --note \"<summary>\" [--fix-order <FIX_ID>]}"
    shift 2
    _bf_status=""; _bf_note=""; _bf_fix=""
    while [ "$#" -gt 0 ]; do
      case "$1:$#" in
        --status:1|--note:1|--fix-order:1) order_conflict "$1 needs a value" ;;
        --status:*) _bf_status="$2" ;;
        --note:*) _bf_note="$2" ;;
        --fix-order:*) _bf_fix="$2" ;;
        *) echo 'Usage: handshake.sh order-backfill-review <ID> --status <pass|blocked> --note "<summary>" [--fix-order <FIX_ID>]' >&2; exit 2 ;;
      esac
      shift 2
    done
    case "$_bf_status" in pass|blocked) ;; *) order_conflict "invalid --status: $_bf_status (expected pass|blocked)" ;; esac
    require_ledger_line "note" "$_bf_note" 800
    if [ "$_bf_status" = "blocked" ] && [ -z "$_bf_fix" ]; then
      order_conflict "--fix-order is required when --status blocked"
    fi
    if [ -n "$_bf_fix" ]; then
      case "$_bf_fix" in *[!0-9a-zA-Z_-]*) order_conflict "invalid --fix-order" ;; esac
    fi
    ROLE=reviewer; validate_actor
    [ -n "$HS_AGENT" ] || order_conflict "identity required"
    TIP=$(ledger_fetch || true)
    [ -n "$TIP" ] && git cat-file -e "$TIP:orders/$_bf_id.md" 2>/dev/null || { echo "=== ORDER_NOT_FOUND: $_bf_id ==="; exit 1; }
    # Must be DONE, merged via self-review, and backfilled by a client that NEVER engaged as builder ([policy-8]).
    [ "$(order_state "$TIP" "$_bf_id")" = "DONE" ] || order_conflict "backfill review requires order $_bf_id to be DONE (merged first)"
    _bf_rows_now=$(self_review_backfill_rows "$TIP")
    _bf_row=$(printf '%s\n' "$_bf_rows_now" | awk -F'\t' -v id="$_bf_id" '$2==id {print; exit}')
    [ -n "$_bf_row" ] || order_conflict "order $_bf_id has no open merged self-review awaiting backfill"
    _bf_kind=$(printf '%s' "$_bf_row" | cut -f1)
    if role_ever_engaged "$TIP" "$_bf_id" builder "$HS_AGENT"; then
      order_conflict "backfill review must be recorded by a client that never engaged as builder on $_bf_id"
    fi
    if [ "$_bf_status" = "pass" ] && [ "$_bf_kind" = "BLOCKED_BACKFILL" ]; then
      order_conflict "blocked backfill for $_bf_id cannot be cleared by --status pass; fix_order must merge"
    fi
    if [ "$_bf_status" = "blocked" ]; then
      [ "$_bf_fix" != "$_bf_id" ] || order_conflict "--fix-order cannot be the same order ($_bf_id)"
      git cat-file -e "$TIP:orders/$_bf_fix.md" 2>/dev/null || order_conflict "--fix-order $_bf_fix not found in ledger"
      [ "$(order_state "$TIP" "$_bf_fix")" != "DONE" ] || order_conflict "--fix-order $_bf_fix is already DONE; provide a new fix order"
    fi
    _bf_body=$(printf 'status=%s\nfix_order=%s\nnote=%s\nreviewer=%s' "$_bf_status" "$_bf_fix" "$_bf_note" "$HS_AGENT")
    CLAIM_TIP="$TIP"
    HS_LEDGER_EXTRA_BODY="$_bf_body" ledger_commit "[ORDER:BACKFILL_REVIEW] $_bf_id status=$_bf_status by=$HS_AGENT"
    echo "=== BACKFILL_REVIEW_RECORDED: $_bf_id status=$_bf_status ==="
    ;;

  audit-prod-readiness)
    # Read-only gate before releasing to prod.
    # Exits non-zero if ANY unbackfilled merged self-review, unresolved blocked backfill,
    # or unresolved overturned delegate decision exists.
    TIP=$(ledger_fetch || true)
    [ -n "$TIP" ] || order_conflict "ledger unavailable"
    _apr_fail=0
    _apr_rows=$(self_review_backfill_rows "$TIP")
    _apr_unbf=$(printf '%s\n' "$_apr_rows" | awk -F'\t' '$1=="UNBACKFILLED"{print}')
    _apr_blk=$(printf '%s\n' "$_apr_rows" | awk -F'\t' '$1=="BLOCKED_BACKFILL"{print}')
    echo "=== UNBACKFILLED_SELF_REVIEWS ==="
    if [ -n "$_apr_unbf" ]; then
      printf '%s\n' "$_apr_unbf"
      _apr_fail=1
    else
      echo "NONE"
    fi
    echo "=== BLOCKED_BACKFILLS ==="
    if [ -n "$_apr_blk" ]; then
      printf '%s\n' "$_apr_blk"
      _apr_fail=1
    else
      echo "NONE"
    fi
    _apr_bp_all=$(bypass_list_rows "$TIP")
    _apr_bp_grants=$(printf '%s\n' "$_apr_bp_all" | awk -F'\t' 'NF>0 && $2!="used"{print}')
    _apr_bp_merges=$(printf '%s\n' "$_apr_bp_all" | awk -F'\t' '$2=="used"{print}')
    echo "=== BYPASS_GRANTS ==="
    if [ -n "$_apr_bp_grants" ]; then
      printf '%s\n' "$_apr_bp_grants"
    else
      echo "NONE"
    fi
    echo "=== BYPASS_MERGES ==="
    if [ -n "$_apr_bp_merges" ]; then
      printf '%s\n' "$_apr_bp_merges"
    else
      echo "NONE"
    fi
    echo "=== DELEGATE_DECISIONS ==="
    _apr_dlg_rows=$(delegate_audit_rows "$TIP")
    _apr_dlg=$(printf '%s\n' "$_apr_dlg_rows" | awk -F'\t' '$1=="DELEGATE"{print}')
    _apr_ov=$(printf '%s\n' "$_apr_dlg_rows" | awk -F'\t' '$1=="OVERTURNED"{print}')
    if [ -n "$_apr_dlg" ]; then
      printf '%s\n' "$_apr_dlg"
    else
      echo "NONE"
    fi
    echo "=== OVERTURNED_DELEGATES ==="
    if [ -n "$_apr_ov" ]; then
      printf '%s\n' "$_apr_ov"
      _apr_fail=1
    else
      echo "NONE"
    fi
    if [ "$_apr_fail" != 0 ]; then
      echo "AUDIT_PROD_READINESS: FAIL"
      exit 1
    fi
    echo "AUDIT_PROD_READINESS: PASS"
    ;;

  order-bypass-grant)
    # Records an explicit owner authorization for bypass direct merge.
    # Limitation: script cannot verify that quote truly came from the owner; audit trail only.
    # Never bypasses Red Line 1 protected paths, trust root, technical gates, or prod isolation.
    shift
    _bp_client=""; _bp_scope=""; _bp_quote=""; _bp_orders=""; _bp_inc="false"
    while [ "$#" -gt 0 ]; do
      case "$1:$#" in
        --client:1|--scope:1|--quote:1|--orders:1) order_conflict "$1 needs a value" ;;
        --client:*) _bp_client="$2"; shift 2 ;;
        --scope:*) _bp_scope="$2"; shift 2 ;;
        --quote:*) _bp_quote="$2"; shift 2 ;;
        --orders:*) _bp_orders="$2"; shift 2 ;;
        --include-factory:*) _bp_inc="true"; shift 1 ;;
        *) echo 'Usage: handshake.sh order-bypass-grant --client <claude|codex|antigravity> --scope <once|orders|8h> --quote "<owner quote>" [--orders <id,id>] [--include-factory]' >&2; exit 2 ;;
      esac
    done
    [ "${HS_EXPECT_CLAIMED:-}" != 1 ] || order_conflict "automated workers must not grant bypass"
    [ "${HS_BY_DELEGATE:-}" != 1 ] || order_conflict "delegate agent must not grant bypass"
    printf '%s\n' "$_bp_client" | grep -Eq "^(${HS_ALLOWED_AGENTS_RE})$" || order_conflict "invalid --client: $_bp_client"
    case "$_bp_scope" in once|orders|8h) ;; *) order_conflict "invalid --scope: $_bp_scope (expected once|orders|8h)" ;; esac
    require_ledger_line "quote" "$_bp_quote" 800
    ! is_placeholder_value "$_bp_quote" || order_conflict "quote is a placeholder"
    if [ "$_bp_scope" = "orders" ]; then
      [ -n "$_bp_orders" ] || order_conflict "--orders <id,id> required for --scope orders"
      printf '%s' "$_bp_orders" | grep -Eq '^[0-9a-zA-Z]+(,[0-9a-zA-Z]+)*$' || order_conflict "invalid --orders list: $_bp_orders"
    fi
    ROLE=builder; validate_actor
    [ -n "$HS_AGENT" ] || order_conflict "identity required"
    _bp_now=$(real_now_epoch)
    # Hard 8h expiry (no 23:59 truncation). Applies equally to 8h window and unused once/orders grants.
    _bp_exp=$(( _bp_now + 28800 ))
    _bp_granted_iso=$(epoch_to_iso "$_bp_now")
    _bp_exp_iso=$(epoch_to_iso "$_bp_exp")
    _bp_body=$(printf 'action=grant\nclient=%s\nscope=%s\nquote=%s\ngranted_at=%s\nexpires_at=%s\ngranted_at_epoch=%s\nexpires_at_epoch=%s\ninclude_factory=%s\norders=%s\nrecorded_by=%s\nNOTE: script cannot verify quote truly came from the owner; audit trail only' \
      "$_bp_client" "$_bp_scope" "$_bp_quote" "$_bp_granted_iso" "$_bp_exp_iso" "$_bp_now" "$_bp_exp" "$_bp_inc" "$_bp_orders" "$HS_AGENT")
    TIP=$(ledger_fetch || true)
    [ -n "$TIP" ] || order_conflict "ledger unavailable"
    CLAIM_TIP="$TIP"
    HS_LEDGER_EXTRA_BODY="$_bp_body" ledger_commit "[ORDER:BYPASS] action=grant client=$_bp_client scope=$_bp_scope"
    echo "=== ORDER_BYPASS_GRANTED ==="
    echo "GRANT_SHA: $_obj"
    echo "CLIENT: $_bp_client"
    echo "SCOPE: $_bp_scope"
    echo "GRANTED_AT: $_bp_granted_iso"
    echo "EXPIRES_AT: $_bp_exp_iso"
    echo "INCLUDE_FACTORY: $_bp_inc"
    [ -z "$_bp_orders" ] || echo "ORDERS: $_bp_orders"
    echo "NOTE: script cannot verify quote truly came from the owner; Red Line 1 protected paths remain manual."
    ;;

  order-bypass-revoke)
    shift
    _bpr_grant=""; _bpr_quote=""
    while [ "$#" -gt 0 ]; do
      case "$1:$#" in
        --grant:1|--quote:1) order_conflict "$1 needs a value" ;;
        --grant:*) _bpr_grant="$2"; shift 2 ;;
        --quote:*) _bpr_quote="$2"; shift 2 ;;
        --all:*) _bpr_grant="all"; shift 1 ;;
        *) echo 'Usage: handshake.sh order-bypass-revoke (--grant <SHA>|--all) --quote "<owner quote>"' >&2; exit 2 ;;
      esac
    done
    [ "${HS_EXPECT_CLAIMED:-}" != 1 ] || order_conflict "automated workers must not revoke bypass"
    [ "${HS_BY_DELEGATE:-}" != 1 ] || order_conflict "delegate agent must not revoke bypass"
    [ -n "$_bpr_grant" ] || order_conflict "need --grant <SHA> or --all"
    if [ "$_bpr_grant" != "all" ]; then
      printf '%s\n' "$_bpr_grant" | grep -Eq '^([0-9a-f]{40}|[0-9a-f]{64})$' || order_conflict "invalid --grant SHA"
    fi
    require_ledger_line "quote" "$_bpr_quote" 800
    ! is_placeholder_value "$_bpr_quote" || order_conflict "quote is a placeholder"
    ROLE=builder; validate_actor
    [ -n "$HS_AGENT" ] || order_conflict "identity required"
    _bpr_now=$(now_epoch)
    _bpr_iso=$(epoch_to_iso "$_bpr_now")
    _bpr_client="$HS_AGENT"; _bpr_scope="revoke"; _bpr_granted="$_bpr_iso"; _bpr_exp="$_bpr_iso"; _bpr_inc="false"
    TIP=$(ledger_fetch || true)
    [ -n "$TIP" ] || order_conflict "ledger unavailable"
    if [ "$_bpr_grant" != "all" ]; then
      _bpr_row=$(bypass_list_rows "$TIP" | awk -F'\t' -v g="$_bpr_grant" '$1==g && $2=="grant" {print; exit}')
      if [ -n "$_bpr_row" ]; then
        _bpr_client=$(printf '%s' "$_bpr_row" | cut -f3)
        _bpr_scope=$(printf '%s' "$_bpr_row" | cut -f4)
        _bpr_inc=$(printf '%s' "$_bpr_row" | cut -f6)
      fi
    fi
    _bpr_body=$(printf 'action=revoke\nrevoked_grant=%s\nclient=%s\nscope=%s\nquote=%s\ngranted_at=%s\nexpires_at=%s\ninclude_factory=%s\nrecorded_by=%s' \
      "$_bpr_grant" "$_bpr_client" "$_bpr_scope" "$_bpr_quote" "$_bpr_granted" "$_bpr_exp" "$_bpr_inc" "$HS_AGENT")
    CLAIM_TIP="$TIP"
    HS_LEDGER_EXTRA_BODY="$_bpr_body" ledger_commit "[ORDER:BYPASS] action=revoke target=$_bpr_grant client=$_bpr_client"
    echo "=== ORDER_BYPASS_REVOKED: $_bpr_grant ==="
    ;;

  order-bypass-list)
    TIP=$(ledger_fetch || true)
    [ -n "$TIP" ] || order_conflict "ledger unavailable"
    _bpl_rows=$(bypass_list_rows "$TIP")
    if [ -n "$_bpl_rows" ]; then printf '%s\n' "$_bpl_rows"; else echo "NONE"; fi
    ;;

  takeover-deadline)
    _td_role="${2:?Usage: handshake.sh takeover-deadline <builder|reviewer> <BRANCH_OR_NONE> [ORDER_ID] [BASE]}"
    _td_br="${3:-none}"
    _td_oid="${4:-}"
    _td_base="${5:-main}"
    case "$_td_role" in builder|reviewer) ;; *) order_conflict "invalid role" ;; esac
    _td_ref=""
    if [ -n "$_td_br" ] && [ "$_td_br" != "none" ] && [ "$_td_br" != "-" ]; then
      guard_topic "$_td_br"
      if git rev-parse -q --verify "origin/$_td_br" >/dev/null 2>&1; then
        _td_ref="origin/$_td_br"
      fi
    fi
    _td_ltip=""
    if [ -n "$_td_oid" ] && git rev-parse -q --verify "origin/$ORDER_LEDGER" >/dev/null 2>&1; then
      _td_ltip="origin/$ORDER_LEDGER"
    fi
    _td_bref=""
    if [ -n "$_td_base" ] && git rev-parse -q --verify "origin/$_td_base" >/dev/null 2>&1; then
      _td_bref="origin/$_td_base"
    fi
    if [ -n "$_td_oid" ] && [ -n "$_td_ltip" ] && order_is_stacked_waiting "$_td_ltip" "$_td_oid" "$_td_ref"; then
      _td_now=$(now_epoch)
      echo "STALLED: NO"
      echo "NOW_EPOCH: $_td_now"
      echo "DEADLINE_EPOCH: 0"
      echo "DEADLINE_ISO: none"
      echo "RV_STOP_EPOCH: 0"
      echo "SIGNAL_EPOCH: 0"
      echo "PHASE_WINDOW_SEC: 0"
      echo "SIGNAL_SOURCE: stacked-waiting"
      echo "STACKED_WAITING: YES"
      exit 0
    fi
    _td_out=$(compute_takeover_deadline "$_td_ref" "$_td_role" "$_td_ltip" "$_td_oid" "$_td_bref") || {
      echo "ORDER_CONFLICT: unable to resolve takeover deadline for $_td_oid (stack_base unavailable)" >&2
      exit 1
    }
    _td_dead=$(printf '%s' "$_td_out" | awk '{print $1}')
    _td_rv=$(printf '%s' "$_td_out" | awk '{print $2}')
    _td_sig=$(printf '%s' "$_td_out" | awk '{print $3}')
    _td_win=$(printf '%s' "$_td_out" | awk '{print $4}')
    _td_src=$(printf '%s' "$_td_out" | awk '{print $7}')
    _td_now=$(now_epoch)
    _td_stalled="NO"
    if [ "${_td_dead:-0}" -gt 0 ] && [ "$_td_now" -ge "$_td_dead" ]; then _td_stalled="YES"; fi
    echo "STALLED: $_td_stalled"
    echo "NOW_EPOCH: $_td_now"
    echo "DEADLINE_EPOCH: $_td_dead"
    echo "DEADLINE_ISO: $([ "${_td_dead:-0}" -gt 0 ] && epoch_to_iso "$_td_dead" || echo none)"
    echo "RV_STOP_EPOCH: $_td_rv"
    echo "SIGNAL_EPOCH: $_td_sig"
    echo "PHASE_WINDOW_SEC: $_td_win"
    echo "SIGNAL_SOURCE: $_td_src"
    ;;

  wait-role)
    _wr_br="${2:-none}"
    _wr_oid="${3:-}"
    _wr_base="${4:-main}"
    _wr_ref=""
    if [ -n "$_wr_br" ] && [ "$_wr_br" != "none" ] && [ "$_wr_br" != "-" ]; then
      guard_topic "$_wr_br"
      if git rev-parse -q --verify "origin/$_wr_br" >/dev/null 2>&1; then
        _wr_ref="origin/$_wr_br"
      fi
    fi
    _wr_ltip=""
    if [ -n "$_wr_oid" ] && git rev-parse -q --verify "origin/$ORDER_LEDGER" >/dev/null 2>&1; then
      _wr_ltip="origin/$ORDER_LEDGER"
    fi
    _wr_bref=""
    if [ -n "$_wr_base" ] && git rev-parse -q --verify "origin/$_wr_base" >/dev/null 2>&1; then
      _wr_bref="origin/$_wr_base"
    fi
    resolve_wait_role "$_wr_ref" "$_wr_oid" "$_wr_ltip" "$_wr_bref"
    ;;

  signal-base)
    _sb_oid="${2:?Usage: handshake.sh signal-base <ID> [BASE]}"
    _sb_base="${3:-main}"
    _sb_fb="origin/$_sb_base"
    _sb_ltip=""
    if git rev-parse -q --verify "origin/$ORDER_LEDGER" >/dev/null 2>&1; then
      _sb_ltip="origin/$ORDER_LEDGER"
    fi
    stack_effective_signal_base "$_sb_ltip" "$_sb_oid" "$_sb_fb" || {
      echo "ORDER_CONFLICT: unable to resolve stack signal base for $_sb_oid" >&2
      exit 1
    }
    ;;

  signal-excludes)
    _se_oid="${2:?Usage: handshake.sh signal-excludes <ID> [BASE]}"
    _se_base="${3:-main}"
    _se_fb="origin/$_se_base"
    _se_ltip=""
    if git rev-parse -q --verify "origin/$ORDER_LEDGER" >/dev/null 2>&1; then
      _se_ltip="origin/$ORDER_LEDGER"
    fi
    stack_effective_signal_excludes "$_se_ltip" "$_se_oid" "$_se_fb" || {
      echo "ORDER_CONFLICT: unable to resolve stack signal excludes for $_se_oid" >&2
      exit 1
    }
    ;;

  check-takeover-eligible)
    ROLE="${2:?Usage: handshake.sh check-takeover-eligible <builder|reviewer> <AGENT> <ID>}"
    HS_AGENT="${3:?Missing AGENT}"
    ID="${4:?Missing ID}"
    validate_actor
    [ -n "$HS_AGENT" ] || exit 2
    TIP=$(ledger_fetch) || exit 1
    [ -n "$TIP" ] || exit 1
    git cat-file -e "$TIP:orders/$ID.md" 2>/dev/null && open_roles "$TIP" "$ID" || exit 2
    [ "$(order_state "$TIP" "$ID")" = CLAIMED ] || exit 2
    other=builder
    if [ "$ROLE" = builder ]; then other=reviewer; fi
    peer=$(claimed_agent "$TIP" "$ID" "$other")
    case "$peer" in unknown|"$HS_AGENT") exit 2 ;; esac
    if role_ever_engaged "$TIP" "$ID" "$other" "$HS_AGENT"; then exit 2; fi
    echo "ELIGIBLE: YES"
    ;;

  check-ready-delta)
    BASE="${2:?Usage: handshake.sh check-ready-delta <BASE> <BRANCH>}"
    guard_base "$BASE"
    BRANCH="${3:?Missing BRANCH}"
    guard_topic "$BRANCH"
    git fetch -q origin "+refs/heads/$BASE:refs/remotes/origin/$BASE" "+refs/heads/$BRANCH:refs/remotes/origin/$BRANCH" 2>/dev/null || order_conflict "cannot fetch refs"
    _crd_prevs=$(git log --format='%H %s' "origin/$BRANCH" | awk '$2 ~ /^\[BUILD:READY:[0-9]+\]$/ {print $1}' | head -n 2)
    _crd_n=$(printf '%s\n' "$_crd_prevs" | sed '/^$/d' | wc -l | tr -d ' ')
    if [ "${_crd_n:-0}" -lt 2 ]; then
      echo "DELTA: NON_EMPTY"
      exit 0
    fi
    _crd_cur=$(printf '%s\n' "$_crd_prevs" | sed -n '1p')
    _crd_prev=$(printf '%s\n' "$_crd_prevs" | sed -n '2p')
    ready_delta_check "origin/$BASE" "$_crd_prev" "$_crd_cur"
    ;;

  order-peek|order-next|order-take)
    ROLE="${2:?Usage: handshake.sh order-next <builder|reviewer> [agent]}"
    if [ -n "$HS_AGENT" ] && [ "${3:-$HS_AGENT}" != "$HS_AGENT" ]; then
      echo "AGENT_MISMATCH: use your own HS_AGENT" >&2
      exit 1
    fi
    HS_AGENT="${3:-$HS_AGENT}"
    validate_actor
    TARGET_ID=""
    case "$CMD" in
      order-take) TARGET_ID="${4:?order-take requires a specific ID}" ;;
      order-peek) TARGET_ID="${4:-}" ;;
    esac
    TRY=1
    while [ "$TRY" -le 4 ]; do
      TIP=$(ledger_fetch || true)
      if [ -z "$TIP" ] && [ -n "$TARGET_ID" ]; then echo "ORDER_UNAVAILABLE: $TARGET_ID"; exit 2; fi
      [ -n "$TIP" ] || { echo "=== QUEUE_EMPTY: no queued work left; stop polling and report ==="; exit 0; }
      if [ "$CMD" = order-take ] && [ "$ROLE" = reviewer ] && [ "${HS_SELF_REVIEW:-0}" = 1 ]; then
        git cat-file -e "$TIP:orders/$TARGET_ID.md" 2>/dev/null || { echo "=== ORDER_NOT_FOUND: $TARGET_ID ==="; exit 1; }
        open_roles "$TIP" "$TARGET_ID" || order_conflict "self-review requires open-roles assignment"
        [ "$(order_state "$TIP" "$TARGET_ID")" = CLAIMED ] || order_conflict "self-review requires CLAIMED order"
        _sr_b_rec=$(role_record "$TIP" "$TARGET_ID" builder)
        _sr_b_ag=$(printf '%s' "$_sr_b_rec" | awk '{print $1}')
        _sr_b_cl=$(printf '%s' "$_sr_b_rec" | awk '{print $3}')
        [ "$_sr_b_ag" = "$HS_AGENT" ] || order_conflict "HS_SELF_REVIEW=1 is only for builder==reviewer (builder=$_sr_b_ag)"
        _sr_r_rec=$(role_record "$TIP" "$TARGET_ID" reviewer)
        [ -z "$_sr_r_rec" ] || order_conflict "reviewer slot is already claimed; use takeover if stalled"
        _sr_br=$(order_header_field "$TIP" "$TARGET_ID" BRANCH)
        _sr_base=$(order_header_field "$TIP" "$TARGET_ID" BASE)
        _sr_risk=$(order_header_field "$TIP" "$TARGET_ID" RISK)
        _sr_wf=$(order_header_field "$TIP" "$TARGET_ID" WORKFLOW)
        _sr_pol=$(order_header_field "$TIP" "$TARGET_ID" MERGE_POLICY)
        _sr_scope=$(order_header_field "$TIP" "$TARGET_ID" WRITE_SCOPE)
        [ "$_sr_pol" != "HUMAN_APPROVAL" ] || order_conflict "self-review forbidden for HUMAN_APPROVAL order"
        if order_touches_protected "$_sr_scope"; then
          order_conflict "self-review forbidden for Red Line 1 protected paths"
        fi
        git fetch -q origin "+refs/heads/$_sr_base:refs/remotes/origin/$_sr_base" 2>/dev/null || true
        git fetch -q origin "+refs/heads/$_sr_br:refs/remotes/origin/$_sr_br" 2>/dev/null || true
        if [ -n "${HS_SELF_REVIEW_OWNER_QUOTE:-}" ]; then
          ! is_placeholder_value "$HS_SELF_REVIEW_OWNER_QUOTE" || order_conflict "owner-only-client quote is a placeholder"
        fi
        _sr_ev=$(self_review_eval "$TIP" "$TARGET_ID" "$_sr_br" "$_sr_base" "$HS_AGENT" "${HS_SELF_REVIEW_OWNER_QUOTE:-}")
        _sr_ok=$(printf '%s\n' "$_sr_ev" | sed -n 's/^SELF_REVIEW_ELIGIBLE: //p' | head -n 1)
        _sr_rsn=$(printf '%s\n' "$_sr_ev" | sed -n 's/^REASON: //p' | head -n 1)
        [ "$_sr_ok" = "YES" ] || order_conflict "self-review not eligible yet ($_sr_rsn)"
        _sr_alt="${HS_SELF_REVIEW_MODEL:-}"
        _sr_bm="${HS_SELF_REVIEW_BUILDER_MODEL:-}"
        if [ "$_sr_risk" = "R3" ] || [ "$_sr_wf" = "CRITICAL" ]; then
          _sr_alt_n=$(normalize_model_name "$_sr_alt")
          _sr_bm_n=$(normalize_model_name "$_sr_bm")
          if [ -z "$_sr_alt_n" ] || is_placeholder_value "$_sr_alt" || [ -z "$_sr_bm_n" ] || is_placeholder_value "$_sr_bm" || [ "$_sr_alt_n" = "$_sr_bm_n" ]; then
            order_conflict "R3 self-review requires two distinct declared ADVANCED models (HS_SELF_REVIEW_BUILDER_MODEL and HS_SELF_REVIEW_MODEL); queueing this order"
          fi
        fi
        _sr_body=$(printf 'self_review=true\nbuilder_claim=%s\nself_review_alt_model=%s\nself_review_builder_model=%s\nowner_only_client=%s\nNOTE: script can only verify two distinct claim tokens, not true separate session or model' \
          "$_sr_b_cl" "$_sr_alt" "$_sr_bm" "${HS_SELF_REVIEW_OWNER_QUOTE:-none}")
        CLAIM_TIP="$TIP"
        if HS_LEDGER_EXTRA_BODY="$_sr_body" ledger_commit "[ORDER:REVIEWER] $TARGET_ID agent=$HS_AGENT pending"; then
          echo "=== ORDER_CLAIMED: $TARGET_ID (role=reviewer self_review=true) ==="
          echo "NOTE: script can only verify two distinct claim tokens, not true separate session or model."
          print_order "$_obj" "$TARGET_ID" reviewer
          exit 0
        else
          result=$?
          [ "$result" = 2 ] || exit "$result"
          TRY=$((TRY + 1))
          continue
        fi
      fi
      ID=$(next_order_id "$TIP" "$ROLE" "$TARGET_ID")
      _stk_on=""; _stk_base=""; _stk_chain=""
      if [ -z "$ID" ] && [ "$ROLE" = builder ]; then
        if [ -n "$TARGET_ID" ]; then
          _stk_cands="$TARGET_ID"
        else
          _stk_cands=$(queue_snapshot_rows "$TIP" "$HS_AGENT" | LC_ALL=C awk -F'\t' '$2=="NEW" {print $1}')
        fi
        for _sc in $_stk_cands; do
          git cat-file -e "$TIP:orders/$_sc.md" 2>/dev/null || continue
          [ "$(order_state "$TIP" "$_sc")" = "NEW" ] || continue
          # Reject if already fixed/assigned to a different client.
          _sc_b=$(order_header_field "$TIP" "$_sc" BUILDER)
          if [ -n "$_sc_b" ] && [ "$_sc_b" != "$HS_AGENT" ]; then continue; fi
          _sc_ev=$(stack_eval "$TIP" "$_sc" 2>/dev/null) || continue
          _sc_st=$(printf '%s\n' "$_sc_ev" | sed -n 's/^STACKABLE: //p' | head -n 1)
          [ "$_sc_st" = "YES" ] || continue
          _sc_chain=$(printf '%s\n' "$_sc_ev" | sed -n 's/^CHAIN: //p' | head -n 1)
          # In-chain overlap allowed; out-of-chain overlap with any CLAIMED order rejected.
          _sc_scope=$(order_header_field "$TIP" "$_sc" WRITE_SCOPE)
          _sc_clash=""
          for _oid in $(order_ids "$TIP"); do
            [ "$_oid" = "$_sc" ] && continue
            [ "$(order_state "$TIP" "$_oid")" = "CLAIMED" ] || continue
            case ",$_sc_chain," in *",$_oid,"*) continue ;; esac
            if scopes_overlap "$_sc_scope" "$(order_header_field "$TIP" "$_oid" WRITE_SCOPE)"; then
              _sc_clash="$_oid"; break
            fi
          done
          if [ -n "$_sc_clash" ]; then
            if [ -n "$TARGET_ID" ]; then
              echo "ORDER_UNAVAILABLE: $TARGET_ID"
              echo "BLOCK_REASON: STACK_SCOPE_CONFLICT with out-of-chain CLAIMED order $_sc_clash"
              exit 2
            fi
            continue
          fi
          ID="$_sc"
          _stk_on=$(printf '%s\n' "$_sc_ev" | sed -n 's/^STACKED_ON: //p' | head -n 1)
          _stk_base=$(printf '%s\n' "$_sc_ev" | sed -n 's/^STACK_BASE: //p' | head -n 1)
          _stk_chain="$_sc_chain"
          break
        done
      fi
      if [ -n "$TARGET_ID" ] && [ -z "$ID" ]; then
        echo "ORDER_UNAVAILABLE: $TARGET_ID"
        print_unavailable_reason "$TIP" "$ROLE" "$TARGET_ID"
        if [ "$ROLE" = builder ] && [ "$(order_state "$TIP" "$TARGET_ID")" = "NEW" ]; then
          _sc_why=$(stack_eval "$TIP" "$TARGET_ID" 2>/dev/null | sed -n 's/^STACK_REASON: //p' | head -n 1)
          [ -z "$_sc_why" ] || echo "STACK_REASON: $_sc_why"
        fi
        exit 2
      fi
      if [ -z "$ID" ]; then
        if queue_has_future_work "$TIP" "$ROLE"; then echo "=== NO_ORDER ==="; else echo "=== QUEUE_EMPTY: no queued work left; stop polling and report ==="; fi
        exit 0
      fi
      if [ -n "${4:-}" ] && [ "$4" != "$ID" ]; then echo "ORDER_CHANGED"; exit 2; fi
      if [ "$CMD" = order-peek ]; then
        _qr=$(queue_snapshot_rows "$TIP" "$HS_AGENT" | LC_ALL=C awk -F'\t' -v role="$ROLE" -v id="$ID" '
          role == "builder" && $24 == 1 { rk++; if (("#" $1) == ("#" id)) { print rk; exit } }
          role == "reviewer" && $25 == 1 { rk++; if (("#" $1) == ("#" id)) { print rk; exit } }')
        echo "=== ORDER_PEEK: $ID ==="
        echo "QUEUE_ROLE: $ROLE"
        echo "QUEUE_RANK: ${_qr:-1}"
        echo "BRANCH: $(order_field "$TIP" "$ID" BRANCH)"
        if [ -n "$_stk_on" ]; then
          echo "STACKED_ON: $_stk_on"
          echo "STACK_BASE: $_stk_base"
        fi
        order_summary "$TIP" "$ID" "$ROLE"
        exit 0
      fi
      if [ "$ROLE" = "builder" ]; then
        SUBJ="[ORDER:CLAIM] $ID"
      else
        SUBJ="[ORDER:REVIEWER] $ID"
      fi
      CLAIM_TIP="$TIP"
      SUBJ="$SUBJ agent=${HS_AGENT:-legacy}"
      if open_roles "$TIP" "$ID"; then SUBJ="$SUBJ pending"; fi
      _stk_extra=""
      if [ -n "$_stk_on" ] && [ -n "$_stk_base" ]; then
        _stk_extra=$(printf 'stack_on=%s\nstack_base=%s\nstack_chain=%s' "$_stk_on" "$_stk_base" "$_stk_chain")
      fi
      if HS_LEDGER_EXTRA_BODY="$_stk_extra" ledger_commit "$SUBJ"; then
        echo "=== ORDER_CLAIMED: $ID (role=$ROLE) ==="
        if [ -n "$_stk_on" ]; then
          echo "STACKED_ON: $_stk_on"
          echo "STACK_BASE: $_stk_base"
        fi
        print_order "$_obj" "$ID" "$ROLE"
        exit 0
      else
        result=$?
        [ "$result" = 2 ] || exit "$result"
        TRY=$((TRY + 1))
      fi
    done
    echo "=== NO_ORDER ==="
    ;;

  factory-next)
    # Read-only. Picks the next posted order for a Builder factory that the owner started (carryover/factory policy).
    # It never claims. The assigned worker still runs order-take, which rechecks eligibility.
    [ "${HS_FACTORY:-}" = 1 ] || order_conflict "only a factory started by the owner may pick up posted orders"
    [ "${HS_EXPECT_CLAIMED:-}" != 1 ] || order_conflict "automated workers must not pick orders"
    ROLE=builder; validate_actor
    [ -n "$HS_AGENT" ] || order_conflict "identity required"
    shift
    _only=""; _list=""; _busy=""
    while [ "$#" -gt 0 ]; do
      case "$1:$#" in
        --only:1|--list:1|--busy:1) order_conflict "$1 needs a value" ;;
        --only:*) _only=",$2," ;;
        --list:*) _list=",$2," ;;
        --busy:*) _busy=",$2," ;;
        *) echo 'Usage: HS_FACTORY=1 handshake.sh factory-next [--list <IDs>|--only <IDs>] [--busy <IDs>]' >&2; exit 2 ;;
      esac
      shift 2
    done
    printf '%s' "$_only$_list$_busy" | grep -q '[^0-9a-z,]' && order_conflict "IDs must be separated by commas"
    TIP=$(ledger_fetch) && [ -n "$TIP" ] || order_conflict "ledger unavailable"
    _fn_rows=$(queue_snapshot_rows "$TIP" "$HS_AGENT")
    # Orders under way keep their files until they are merged, whoever holds them.
    _fn_running=$(printf '%s\n' "$_fn_rows" | LC_ALL=C awk -F'\t' -v busy="$_busy" '$2=="CLAIMED" || ($2=="NEW" && index(busy, "," $1 ",")) {print $1}')
    _fn_eligible=$(printf '%s\n' "$_fn_rows" | LC_ALL=C awk -F'\t' -v list="$_list$_only" '$2=="NEW" && $24==1 { if (index(list, "," $1 ",")) print $1; else rest=rest $1 "\n" } END { printf "%s", rest }')
    for ID in $_fn_eligible; do
      case "$_only" in ''|*",$ID,"*) ;; *) continue ;; esac
      case "$_busy" in *",$ID,"*) continue ;; esac
      # A person listed these on purpose, so only the file check applies to them.
      case "$_list$_only" in
        *",$ID,"*) ;;
        *)
          if [ "$(order_header_field "$TIP" "$ID" WORKFLOW)" = SWARM ]; then echo "SKIP: $ID needs /swarm"; continue; fi
          if _fn_name=$(order_names_worker "$TIP" "$ID"); then echo "SKIP: $ID names a client or model ($_fn_name)"; continue; fi ;;
      esac
      _fn_clash=""
      for _fn_other in $_fn_running; do
        if scopes_overlap "$(order_header_field "$TIP" "$ID" WRITE_SCOPE)" "$(order_header_field "$TIP" "$_fn_other" WRITE_SCOPE)"; then _fn_clash="$_fn_other"; break; fi
      done
      if [ -n "$_fn_clash" ]; then echo "SKIP: $ID shares files with $_fn_clash"; continue; fi
      echo "=== FACTORY_ORDER: $ID ==="
      echo "BRANCH: $(order_field "$TIP" "$ID" BRANCH)"
      _fn_bp_inh="NO"
      if [ -n "${HS_BYPASS_GRANT:-}" ]; then
        if bypass_list_rows "$TIP" | awk -F'\t' -v g="$HS_BYPASS_GRANT" -v c="$HS_AGENT" '$1==g && $2=="grant" && $3==c && $6=="true" { ok=1; exit } END { exit (ok?0:1) }'; then
          _fn_bp_inh="YES"
        fi
      fi
      echo "BYPASS_INHERITED: $_fn_bp_inh"
      order_summary "$TIP" "$ID" builder
      exit 0
    done
    # extended policy (rule ①): only after no normal order is claimable, consider stackable NEW orders.
    _fn_stack_cands=$(printf '%s\n' "$_fn_rows" | LC_ALL=C awk -F'\t' -v list="$_list$_only" '$2=="NEW" && $24!=1 { if (index(list, "," $1 ",")) print $1; else rest=rest $1 "\n" } END { printf "%s", rest }')
    for ID in $_fn_stack_cands; do
      case "$_only" in ''|*",$ID,"*) ;; *) continue ;; esac
      case "$_busy" in *",$ID,"*) continue ;; esac
      case "$_list$_only" in
        *",$ID,"*) ;;
        *)
          if [ "$(order_header_field "$TIP" "$ID" WORKFLOW)" = SWARM ]; then continue; fi
          if order_names_worker "$TIP" "$ID" >/dev/null 2>&1; then continue; fi ;;
      esac
      _fn_ev=$(stack_eval "$TIP" "$ID" 2>/dev/null) || continue
      [ "$(printf '%s\n' "$_fn_ev" | sed -n 's/^STACKABLE: //p' | head -n 1)" = "YES" ] || continue
      _fn_chain=$(printf '%s\n' "$_fn_ev" | sed -n 's/^CHAIN: //p' | head -n 1)
      _fn_clash=""
      for _fn_other in $_fn_running; do
        case ",$_fn_chain," in *",$_fn_other,"*) continue ;; esac
        if scopes_overlap "$(order_header_field "$TIP" "$ID" WRITE_SCOPE)" "$(order_header_field "$TIP" "$_fn_other" WRITE_SCOPE)"; then _fn_clash="$_fn_other"; break; fi
      done
      if [ -n "$_fn_clash" ]; then echo "SKIP: $ID shares files with out-of-chain $_fn_clash"; continue; fi
      echo "=== FACTORY_ORDER: $ID ==="
      echo "BRANCH: $(order_field "$TIP" "$ID" BRANCH)"
      echo "STACKED_ON: $(printf '%s\n' "$_fn_ev" | sed -n 's/^STACKED_ON: //p' | head -n 1)"
      echo "STACK_BASE: $(printf '%s\n' "$_fn_ev" | sed -n 's/^STACK_BASE: //p' | head -n 1)"
      echo "BYPASS_INHERITED: NO"
      order_summary "$TIP" "$ID" builder
      exit 0
    done
    # Nothing to start. Wait only while some order can still move without a person.
    for ID in $_fn_running; do
      case "$_only" in ''|*",$ID,"*) ;; *) continue ;; esac
      if [ "$(order_header_field "$TIP" "$ID" MERGE_POLICY)" = HUMAN_APPROVAL ]; then
        BRANCH=$(order_header_field "$TIP" "$ID" BRANCH)
        if git fetch -q origin "+refs/heads/$BRANCH:refs/remotes/origin/$BRANCH" 2>/dev/null; then
          case "$(last_meaningful_signal "origin/$BRANCH")" in \[REVIEW:PASS\]*) echo "WAITING_ON_OWNER: $ID"; continue ;; esac
        fi
      fi
      echo "=== FACTORY_WAIT: $ID is still in progress ==="
      exit 0
    done
    echo "=== FACTORY_STOP: nothing left that can start without a person; report and stop ==="
    ;;

  order-wait)
    ROLE="${2:?Usage: handshake.sh order-wait <builder|reviewer> [STOP_AFTER_MIN]}"
    validate_actor
    # STOP_AFTER_MIN: total idle minutes before ORDER_WAIT_STOP (default DAY 60 / NIGHT 480).
    STOP_MIN="${3:-$(by_phase 60 480)}"
    OW_INTERVAL="${ORDER_WAIT_INTERVAL:-$(by_phase 15 60)}"
    STATE_FILE="/tmp/order_wait_${ROLE}_${HS_AGENT:-legacy}"
    NOW0=$(date -u +%s)
    IDLE_SINCE=$(cat "$STATE_FILE" 2>/dev/null || echo "$NOW0")
    case "$IDLE_SINCE" in *[!0-9]*|'') IDLE_SINCE="$NOW0" ;; esac
    [ "$IDLE_SINCE" -gt 1000000000 ] || IDLE_SINCE="$NOW0"
    SEEN=""
    while :; do
      R=$(git ls-remote origin "refs/heads/$ORDER_LEDGER" 2>/dev/null | cut -f1)
      if [ -n "$R" ] && [ "$R" != "$SEEN" ]; then
        SEEN="$R"
        git fetch -q origin "+refs/heads/$ORDER_LEDGER:refs/remotes/origin/$ORDER_LEDGER"
        if [ -n "$(next_order_id "$R" "$ROLE")" ]; then
          rm -f "$STATE_FILE"
          echo "=== ORDER_AVAILABLE: run 'order-next $ROLE' ==="
          exit 0
        fi
        if ! queue_has_future_work "$R" "$ROLE"; then
          rm -f "$STATE_FILE"
          echo "=== QUEUE_EMPTY: no queued work left; stop polling and report ==="
          exit 0
        fi
      elif [ -z "$R" ]; then
        rm -f "$STATE_FILE"
        echo "=== QUEUE_EMPTY: no queued work left; stop polling and report ==="
        exit 0
      fi
      [ $(( $(date -u +%s) - NOW0 + OW_INTERVAL )) -le "$HS_MAX_CALL_SEC" ] || break
      sleep "$OW_INTERVAL"
    done
    IDLE_MIN=$(( ($(date -u +%s) - IDLE_SINCE) / 60 ))
    if [ "$IDLE_MIN" -ge "$STOP_MIN" ]; then
      rm -f "$STATE_FILE"
      echo "=== ORDER_WAIT_STOP (idle=${IDLE_MIN}m/${STOP_MIN}m): no work; report and stop ==="
      exit 0
    fi
    echo "$IDLE_SINCE" > "$STATE_FILE"
    echo "=== ORDER_WAIT_CONTINUE (idle=${IDLE_MIN}m/${STOP_MIN}m, phase=$(schedule_phase)) ==="
    ;;

  order-done|order-block|order-cancel)
    ID="${2:?Usage: handshake.sh $CMD <ID> <NOTE>}"
    NOTE="${3:-}"
    REPLACED_BY=""
    BLK_KIND=""
    BLK_CAT=""; BLK_QUESTION=""; BLK_OPTIONS=""; BLK_REV=""
    BLK_REC=""; BLK_IMPACT=""; BLK_ROLLBACK=""
    if [ "$CMD" = order-cancel ] && [ "$#" -gt 3 ]; then
      [ "$#" = 5 ] && [ "$4" = --replaced-by ] && [ -n "$5" ] ||
        order_conflict 'usage: order-cancel <ID> "<owner confirmation>" --replaced-by <NEW_ID>'
      REPLACED_BY="$5"
    elif [ "$CMD" = order-block ] && [ "$#" -gt 3 ]; then
      shift 3
      while [ "$#" -gt 0 ]; do
        case "$1:$#" in
          --kind:1|--category:1|--question:1|--options:1|--reversible:1|--recommendation:1|--impact:1|--rollback:1)
            order_conflict "$1 needs a value" ;;
          --kind:*) BLK_KIND="$2" ;;
          --category:*) BLK_CAT="$2" ;;
          --question:*) BLK_QUESTION="$2" ;;
          --options:*) BLK_OPTIONS="$2" ;;
          --reversible:*) BLK_REV="$2" ;;
          --recommendation:*) BLK_REC="$2" ;;
          --impact:*) BLK_IMPACT="$2" ;;
          --rollback:*) BLK_ROLLBACK="$2" ;;
          *) order_conflict "unknown order-block option: $1" ;;
        esac
        shift 2
      done
    fi
    BLK_EXTRA=""
    if [ "$CMD" = order-block ] && [ -n "$BLK_KIND" ]; then
      case "$BLK_KIND" in
        decision)
          decision_category_valid "$BLK_CAT" || order_conflict "invalid or missing CATEGORY (got '$BLK_CAT')"
          require_ledger_line "QUESTION" "$BLK_QUESTION" 800
          ! is_placeholder_value "$BLK_QUESTION" || order_conflict "QUESTION is a placeholder"
          require_ledger_line "OPTIONS" "$BLK_OPTIONS" 1200
          _opts_ok=$(HS_OPTS="$BLK_OPTIONS" awk "$PLACEHOLDER_AWK"'
            BEGIN {
              n=split(ENVIRON["HS_OPTS"], a, "|")
              valid=0
              for (i=1; i<=n; i++) {
                o=a[i]; gsub(/^[ \t]+|[ \t]+$/, "", o)
                if (o=="" || is_placeholder(o)) { bad=1; break }
                if (!(o in seen)) { seen[o]=1; valid++ }
                norm=(norm=="" ? o : norm " | " o)
              }
              if (bad || valid < 2) { exit 1 }
              print norm
            }') || order_conflict "OPTIONS must have at least 2 distinct non-placeholder values separated by '|'"
          case "$BLK_REV" in YES|NO) ;; *) order_conflict "REVERSIBLE must be YES or NO" ;; esac
          require_ledger_line "RECOMMENDATION" "$BLK_REC" 600
          ! is_placeholder_value "$BLK_REC" || order_conflict "RECOMMENDATION is a placeholder"
          _rec_match=$(HS_OPTS="$_opts_ok" HS_REC="$BLK_REC" awk '
            BEGIN {
              r=ENVIRON["HS_REC"]; gsub(/^[ \t]+|[ \t]+$/, "", r)
              n=split(ENVIRON["HS_OPTS"], a, "|")
              for (i=1; i<=n; i++) {
                o=a[i]; gsub(/^[ \t]+|[ \t]+$/, "", o)
                if (o != "" && o == r) { ok=1; break }
              }
              print (ok ? 1 : 0)
            }')
          [ "$_rec_match" = 1 ] || order_conflict "RECOMMENDATION must exactly match one of OPTIONS (put rationale in IMPACT)"
          BLK_REC=$(printf '%s' "$BLK_REC" | sed -E 's/^[[:space:]]+//; s/[[:space:]]+$//')
          require_ledger_line "IMPACT" "$BLK_IMPACT" 800
          ! is_placeholder_value "$BLK_IMPACT" || order_conflict "IMPACT is a placeholder"
          require_ledger_line "ROLLBACK" "$BLK_ROLLBACK" 600
          ! is_placeholder_value "$BLK_ROLLBACK" || order_conflict "ROLLBACK is a placeholder"
          BLK_EXTRA=$(printf 'KIND: decision\nCATEGORY: %s\nQUESTION: %s\nOPTIONS: %s\nREVERSIBLE: %s\nRECOMMENDATION: %s\nIMPACT: %s\nROLLBACK: %s\nBY: %s' \
            "$BLK_CAT" "$BLK_QUESTION" "$_opts_ok" "$BLK_REV" "$BLK_REC" "$BLK_IMPACT" "$BLK_ROLLBACK" "${HS_AGENT:-owner}")
          if printf '%s\n' "${HS_CLAIM:-}" | grep -Eq '^([0-9a-f]{40}|[0-9a-f]{64})$'; then
            BLK_EXTRA=$(printf '%s\nREQUESTED_BY_CLAIM: %s' "$BLK_EXTRA" "$HS_CLAIM")
          fi
          _sum_note=$(sanitize_ledger_text "${NOTE:-$BLK_QUESTION}" 160)
          NOTE="kind=decision category=$BLK_CAT reversible=$BLK_REV $_sum_note"
          ;;
        stalled)
          require_ledger_line "stalled reason" "$NOTE" 400
          ! is_placeholder_value "$NOTE" || order_conflict "stalled reason is a placeholder"
          BLK_EXTRA=$(printf 'KIND: stalled\nBY: %s\nREASON: %s' "${HS_AGENT:-owner}" "$NOTE")
          NOTE="kind=stalled $NOTE"
          ;;
        *)
          order_conflict "invalid --kind '$BLK_KIND' (expected decision or stalled)" ;;
      esac
    fi
    TIP=$(ledger_fetch || true)
    [ -n "$TIP" ] && git cat-file -e "$TIP:orders/$ID.md" 2>/dev/null || { echo "=== ORDER_NOT_FOUND: $ID ==="; exit 1; }
    CLAIM_TIP="$TIP"
    state=$(order_state "$TIP" "$ID")
    [ "$state" != CANCELLED ] || order_conflict "already cancelled"
    if [ "$CMD" = order-cancel ]; then
      [ "${HS_BY_DELEGATE:-}" != 1 ] || order_conflict "delegate agent must not cancel orders"
      case "$state:$REPLACED_BY" in
        NEW:*) [ -z "$(claimed_agent "$TIP" "$ID" reviewer)" ] || order_conflict "active claim" ;;
        BLOCKED:?*) ;;
        BLOCKED:) order_conflict "BLOCKED needs --replaced-by <NEW_ID>" ;;
        *) order_conflict "active claim" ;;
      esac
    elif open_roles "$TIP" "$ID"; then
      require_started "$TIP" "$ID" "${HS_ROLE:-builder}"
    fi
    if [ -n "$REPLACED_BY" ]; then
      [ -z "${HS_AGENT:-}" ] || printf '%s\n' "$HS_AGENT" | grep -Eq "^(${HS_ALLOWED_AGENTS_RE})$" || { echo '=== INVALID_AGENT ==='; exit 1; }
      require_ledger_line "owner confirmation" "$NOTE" 600
      ! is_placeholder_value "$NOTE" || order_conflict "owner confirmation is a placeholder"
      case "$REPLACED_BY" in *[!0-9a-z]*) order_conflict "invalid replacement ID" ;; esac
      [ "$(norm_id "$REPLACED_BY")" != "$(norm_id "$ID")" ] || order_conflict "an order cannot replace itself"
      case "$(order_state "$TIP" "$REPLACED_BY")" in
        MISSING) order_conflict "replacement $REPLACED_BY not found" ;;
        CANCELLED) order_conflict "replacement $REPLACED_BY is cancelled" ;;
      esac
      _dependents=$(queue_snapshot_rows "$TIP" "" | LC_ALL=C awk -F'\t' -v id="$ID" '
        $2=="DONE" || $2=="CANCELLED" || ("#" $1)==("#" id) { next }
        {
          n=split($4, dep, ",")
          for (i=1; i<=n; i++) if (("#" dep[i])==("#" id)) { printf "%s#%s(%s)", sep, $1, $2; sep=" "; break }
        }')
      [ -z "$_dependents" ] || order_conflict "unfinished orders still depend on $ID: $_dependents"
      NOTE="replaced-by=$REPLACED_BY by=${HS_AGENT:-owner} confirm=$NOTE"
    fi
    if [ "${HS_EXPECT_CLAIMED:-}" = 1 ]; then
      [ "$(order_state "$TIP" "$ID")" = CLAIMED ] || exit 2
    fi
    _carry=""
    if [ "$CMD" = order-done ]; then
      _carry=$(cat "$(carryover_note_file "$ID")" 2>/dev/null || true)
      [ -z "$_carry" ] || NOTE="$NOTE $_carry"
    fi
    case "$CMD" in
      order-done) TAG=DONE ;;
      order-block) TAG=BLOCKED ;;
      *) TAG=CANCEL ;;
    esac
    HS_LEDGER_EXTRA_BODY="$BLK_EXTRA" ledger_commit "[ORDER:$TAG] $ID $NOTE"
    [ -z "$_carry" ] || { rm -f "$(carryover_note_file "$ID")"; echo "$_carry"; }
    echo "=== ORDER_${TAG}: $ID ==="
    if [ "$CMD" = order-block ] && [ "$BLK_KIND" = decision ]; then
      echo "REQUEST_SHA: $_obj"
      echo "KIND: decision"
      echo "CATEGORY: $BLK_CAT"
    fi
    ;;

  init-builder)
    BASE="${2:?Usage: handshake.sh init-builder <BASE> <BRANCH>}"
    guard_base "$BASE"
    BRANCH="${3:?Usage: handshake.sh init-builder <BASE> <BRANCH>}"
    guard_topic "$BRANCH"
    guard_session builder
    ensure_clean_worktree
    git fetch -q origin "+refs/heads/$BASE:refs/remotes/origin/$BASE"
    if git ls-remote --exit-code --heads origin "$BRANCH" >/dev/null 2>&1; then
      git fetch -q origin "+refs/heads/$BRANCH:refs/remotes/origin/$BRANCH"
      git checkout -B "$BRANCH" "origin/$BRANCH"
      echo "=== EXISTING_BRANCH ==="
      echo "LAST_SIGNAL: $(last_meaningful_signal "origin/$BRANCH")"
      git log -n 6 --oneline
      echo "--- tip body ---"
      git log -1 --format=%B
    else
      _ib_start="origin/$BASE"
      _ib_on=""; _ib_sbase=""
      case "$BRANCH" in
        feat/plan-[0-9]*-*)
          _ib_pid=${BRANCH#feat/plan-}; _ib_pid=${_ib_pid%%-*}
          _ib_tip=$(ledger_fetch) || order_conflict "ledger unavailable; cannot determine stack_base for $BRANCH"
          # Standalone handshake repositories may not have a queue (match guard_session).
          if [ -z "$_ib_tip" ]; then
            [ -z "${HS_CLAIM:-}" ] && ! git rev-parse --verify -q "origin/$ORDER_LEDGER" >/dev/null ||
              order_conflict "ledger unavailable; cannot determine stack_base for $BRANCH"
          elif git cat-file -e "$_ib_tip:orders/$_ib_pid.md" 2>/dev/null; then
            _ib_meta=$(stack_claim_meta "$_ib_tip" "$_ib_pid")
            _ib_on=$(printf '%s' "$_ib_meta" | cut -f1)
            _ib_sbase=$(printf '%s' "$_ib_meta" | cut -f2)
            if [ -n "$_ib_sbase" ]; then
              git cat-file -e "$_ib_sbase^{commit}" 2>/dev/null || {
                _ib_up_br=$(order_header_field "$_ib_tip" "$_ib_on" BRANCH)
                git fetch -q origin "+refs/heads/$_ib_up_br:refs/remotes/origin/$_ib_up_br" 2>/dev/null || true
              }
              git cat-file -e "$_ib_sbase^{commit}" 2>/dev/null || order_conflict "stack_base $_ib_sbase not available"
              _ib_start="$_ib_sbase"
            fi
          fi ;;
      esac
      git checkout -B "$BRANCH" "$_ib_start"
      if [ -n "$_ib_sbase" ]; then
        echo "=== GREENFIELD_START (STACKED_ON=$_ib_on STACK_BASE=$_ib_sbase) ==="
      else
        echo "=== GREENFIELD_START ==="
      fi
    fi
    ;;

  push-ready)
    BRANCH="${2:?Usage: handshake.sh push-ready <BRANCH> <ROUND> <SUMMARY> [BODY_FILE] [--mode LIVE|AWAY] [--eta <ISO>] [--next <ISO>]}"
    guard_topic "$BRANCH"
    guard_session builder
    sw_boundary=
    if [ -n "${_snapshot:-}" ] && [ -n "${_plan:-}" ]; then
      swap_context "$_snapshot" "$_plan"
      if [ -n "$sw_boundary" ]; then
        swap_pair "$_snapshot" "$_plan" || order_conflict "distinct started roles required"
        git merge-base --is-ancestor "$sw_boundary" HEAD || order_conflict "sync exchange boundary first"
      fi
    fi
    ROUND="${3:?Missing ROUND}"
    SUMMARY="${4:?Missing SUMMARY}"
    shift 4
    BODY_FILE=""
    if [ "$#" -gt 0 ]; then
      case "$1" in
        --*) ;;
        *) BODY_FILE="$1"; shift ;;
      esac
    fi
    parse_rendezvous_flags "$@"
    SLUG=$(slugify "$BRANCH")

    if git status --porcelain | grep -E '\.tsbuildinfo$' >/dev/null 2>&1; then
      echo "=== ARTIFACT_BLOCKED: clean .tsbuildinfo before pushing ==="
      git status -s
      exit 1
    fi

    git add -A
    git status -s
    if [ -n "$sw_boundary" ] || { [ -n "$BODY_FILE" ] && [ -f "$BODY_FILE" ]; } || [ -n "$RV_MODE" ] || [ -n "$RV_ETA" ] || [ -n "$RV_NEXT" ]; then
      TMP_COMMIT="/tmp/ready_commit_${SLUG}_$$.txt"
      if [ -n "$BODY_FILE" ] && [ -f "$BODY_FILE" ]; then
        printf '[BUILD:READY:%s] %s\n\n' "$ROUND" "$SUMMARY" > "$TMP_COMMIT"
        cat "$BODY_FILE" >> "$TMP_COMMIT"
      else
        printf '[BUILD:READY:%s] %s\n' "$ROUND" "$SUMMARY" > "$TMP_COMMIT"
      fi
      if [ -n "$sw_boundary" ]; then
        printf '\nSWAP_BUILDER: %s %s\n' "$sw_boundary" "$sw_b" >> "$TMP_COMMIT"
      fi
      append_rendezvous_block "$TMP_COMMIT"
      git commit -F "$TMP_COMMIT"
      rm -f "$TMP_COMMIT"
      case "$BODY_FILE" in /tmp/*) rm -f "$BODY_FILE" ;; esac
    else
      git commit -m "[BUILD:READY:${ROUND}] ${SUMMARY}"
    fi

    git fetch -q origin "+refs/heads/$BRANCH:refs/remotes/origin/$BRANCH" 2>/dev/null || true
    if git rev-parse -q --verify "origin/$BRANCH" >/dev/null 2>&1 &&
       ! git merge-base --is-ancestor "origin/$BRANCH" HEAD 2>/dev/null; then
      git rebase "origin/$BRANCH" || {
        git rebase --abort
        echo "=== REBASE_CONFLICT: stop and report to human ==="
        exit 1
      }
    fi
    # A concurrent exchange while rebasing must not revive an old session.
    if [ -n "${_snapshot:-}" ] && [ -n "${HS_CLAIM:-}" ]; then
      guard_session builder
      if [ -n "$sw_boundary" ]; then swap_validate_ready HEAD "$sw_boundary" "$sw_b"; fi
    fi
    git push -u origin "HEAD:refs/heads/$BRANCH"
    rm -f "/tmp/poll_idle_builder_$SLUG" "/tmp/poll_pinged_builder_$SLUG"
    ;;

  push-minor-fix)
    BRANCH="${2:?Usage: handshake.sh push-minor-fix <BRANCH> <SUMMARY> [BODY_FILE]}"
    guard_topic "$BRANCH"
    guard_session builder
    SUMMARY="${3:?Missing summary}"
    shift 3
    BODY_FILE=""
    if [ $# -gt 0 ]; then
      case "$1" in
        --mode|--eta|--next) ;;
        *) BODY_FILE="$1"; shift ;;
      esac
    fi
    parse_rendezvous_flags "$@"
    SLUG=$(slugify "$BRANCH")

    if git status --porcelain | grep -E '\.tsbuildinfo$' >/dev/null 2>&1; then
      echo "=== ARTIFACT_BLOCKED: clean .tsbuildinfo before pushing ==="
      git status -s
      exit 1
    fi

    git fetch -q origin "+refs/heads/$BRANCH:refs/remotes/origin/$BRANCH" 2>/dev/null || true
    if git rev-parse -q --verify "origin/$BRANCH" >/dev/null 2>&1; then
      git merge -q --ff-only "origin/$BRANCH" || {
        echo "=== NON_FF: remote tip moved; inspect before pushing minor fix ==="
        exit 1
      }
    fi

    _pmf_pass_sha=$(git rev-parse HEAD)
    _pmf_pass_subj=$(git log -1 --format=%s "$_pmf_pass_sha")
    case "$_pmf_pass_subj" in
      \[REVIEW:PASS\]*) ;;
      *)
        echo "=== MINOR_FIX_BLOCKED: HEAD must be [REVIEW:PASS] (got '$_pmf_pass_subj'); only 1 commit allowed after PASS ==="
        exit 1 ;;
    esac
    _pmf_ledger=$(ledger_fetch)
    [ -n "$_pmf_ledger" ] || {
      echo "=== MINOR_FIX_BLOCKED: order ledger unavailable; cannot verify eligibility ==="
      exit 1
    }
    _pmf_match_count=0
    _pmf_oid=""
    for _oid in $(order_ids "$_pmf_ledger"); do
      [ "$(order_header_field "$_pmf_ledger" "$_oid" BRANCH)" = "$BRANCH" ] || continue
      _pmf_match_count=$((_pmf_match_count + 1))
      _pmf_oid="$_oid"
    done
    [ "$_pmf_match_count" -eq 1 ] || {
      echo "=== MINOR_FIX_BLOCKED: branch $BRANCH must match exactly one order (found $_pmf_match_count) ==="
      exit 1
    }
    is_new_merge_policy_id "$_pmf_oid" || {
      echo "=== MINOR_FIX_BLOCKED: order $_pmf_oid is legacy (legacy); push a new READY and re-review ==="
      exit 1
    }
    [ "$(order_state "$_pmf_ledger" "$_pmf_oid")" = "CLAIMED" ] || {
      echo "=== MINOR_FIX_BLOCKED: order $_pmf_oid is not CLAIMED ==="
      exit 1
    }
    _pmf_policy=$(order_header_field "$_pmf_ledger" "$_pmf_oid" MERGE_POLICY)
    _pmf_workflow=$(order_header_field "$_pmf_ledger" "$_pmf_oid" WORKFLOW)
    _pmf_risk=$(order_header_field "$_pmf_ledger" "$_pmf_oid" RISK)
    if [ "$_pmf_policy" != "AUTO_AFTER_PASS" ] || [ "$_pmf_workflow" = "SWARM" ] || [ "$_pmf_workflow" = "CRITICAL" ] || [ "$_pmf_risk" = "R3" ]; then
      echo "=== MINOR_FIX_BLOCKED: order $_pmf_oid ($_pmf_workflow/$_pmf_risk/$_pmf_policy) is not eligible for [BUILD:MINOR_FIX] ==="
      exit 1
    fi
    for _pmf_ah in $(amend_heads "$_pmf_ledger" "$_pmf_oid"); do
      if [ "$_pmf_ah" != none ]; then
        if [ "$_pmf_ah" = "$_pmf_pass_sha" ] || ! git merge-base --is-ancestor "$_pmf_ah" "$_pmf_pass_sha" 2>/dev/null; then
          echo "=== MINOR_FIX_BLOCKED: PASS predates order $_pmf_oid amendment; push a new READY and re-review ==="
          exit 1
        fi
      fi
    done
    _pmf_rc=0
    _pmf_allowed=$(parse_minor_fix_allowed "$_pmf_pass_sha") || _pmf_rc=$?
    if [ "$_pmf_rc" -eq 2 ]; then
      echo "=== MINOR_FIX_BLOCKED: [REVIEW:PASS] has no MINOR_FIX_ALLOWED allowlist; push a new READY and re-review ==="
      exit 1
    fi
    if [ "$_pmf_rc" -ne 0 ]; then
      echo "=== MINOR_FIX_BLOCKED: invalid MINOR_FIX_ALLOWED in [REVIEW:PASS] ($_pmf_allowed) ==="
      exit 1
    fi

    git add -A
    if ! check_minor_fix_diff "cached" "$_pmf_pass_sha" "" "$_pmf_allowed"; then
      git reset -q HEAD >/dev/null 2>&1 || true
      echo "=== MINOR_FIX_BLOCKED: staged changes rejected; working tree left intact for adjustment ==="
      exit 1
    fi
    git status -s
    if { [ -n "$BODY_FILE" ] && [ -f "$BODY_FILE" ]; } || [ -n "$RV_MODE" ] || [ -n "$RV_ETA" ] || [ -n "$RV_NEXT" ]; then
      TMP_COMMIT="/tmp/minor_fix_commit_${SLUG}_$$.txt"
      if [ -n "$BODY_FILE" ] && [ -f "$BODY_FILE" ]; then
        printf '[BUILD:MINOR_FIX] %s\n\n' "$SUMMARY" > "$TMP_COMMIT"
        cat "$BODY_FILE" >> "$TMP_COMMIT"
      else
        printf '[BUILD:MINOR_FIX] %s\n' "$SUMMARY" > "$TMP_COMMIT"
      fi
      append_rendezvous_block "$TMP_COMMIT"
      git commit -F "$TMP_COMMIT"
      rm -f "$TMP_COMMIT"
      case "$BODY_FILE" in /tmp/*) rm -f "$BODY_FILE" ;; esac
    else
      git commit -m "[BUILD:MINOR_FIX] ${SUMMARY}"
    fi

    git push -u origin "HEAD:refs/heads/$BRANCH"
    rm -f "/tmp/poll_idle_builder_$SLUG" "/tmp/poll_pinged_builder_$SLUG"
    ;;

  push-builder-signal)
    BRANCH="${2:?Usage: handshake.sh push-builder-signal <BRANCH> <MSG_FILE_OR_TEXT> [--mode LIVE|AWAY] [--eta <ISO>] [--next <ISO>]}"
    guard_topic "$BRANCH"
    guard_session builder
    ARG="${3:?Missing signal message or /tmp file}"
    shift 3
    parse_rendezvous_flags "$@"
    SLUG=$(slugify "$BRANCH")
    git fetch -q origin "+refs/heads/$BRANCH:refs/remotes/origin/$BRANCH" 2>/dev/null || true
    if git rev-parse -q --verify "origin/$BRANCH" >/dev/null 2>&1; then
      git merge -q --ff-only "origin/$BRANCH" || {
        echo "=== NON_FF: remote tip moved; inspect before signalling ==="
        exit 1
      }
    fi
    if [ -f "$ARG" ]; then
      TMP_SIG="/tmp/builder_sig_${SLUG}_$$.txt"
      cat "$ARG" > "$TMP_SIG"
      append_rendezvous_block "$TMP_SIG"
      git commit -q --allow-empty -F "$TMP_SIG"
      rm -f "$TMP_SIG"
      case "$ARG" in /tmp/*) rm -f "$ARG" ;; esac
    elif [ -n "$RV_MODE" ] || [ -n "$RV_ETA" ] || [ -n "$RV_NEXT" ]; then
      TMP_SIG="/tmp/builder_sig_${SLUG}_$$.txt"
      printf '%s\n' "$ARG" > "$TMP_SIG"
      append_rendezvous_block "$TMP_SIG"
      git commit -q --allow-empty -F "$TMP_SIG"
      rm -f "$TMP_SIG"
    else
      git commit -q --allow-empty -m "$ARG"
    fi
    git push -u origin "HEAD:refs/heads/$BRANCH"
    rm -f "/tmp/poll_idle_builder_$SLUG" "/tmp/poll_pinged_builder_$SLUG"
    ;;

  init-reviewer)
    BASE="${2:?Usage: handshake.sh init-reviewer <BASE> <BRANCH>}"
    guard_base "$BASE"
    BRANCH="${3:?Usage: handshake.sh init-reviewer <BASE> <BRANCH>}"
    guard_topic "$BRANCH"
    # MAX_WAIT_MIN: total minutes to wait for the branch (default DAY 60 / NIGHT 480).
    MAX_WAIT_MIN="${4:-$(by_phase 60 480)}"
    BW_INTERVAL="${BRANCH_WAIT_INTERVAL:-$(by_phase 8 60)}"
    SLUG=$(slugify "$BRANCH")
    WAIT_FILE="/tmp/poll_wait_branch_$SLUG"
    ensure_clean_worktree

    NOW0=$(date -u +%s)
    R=$(git ls-remote origin "refs/heads/$BRANCH" 2>/dev/null | cut -f1)
    while [ -z "$R" ] && [ $(( $(date -u +%s) - NOW0 + BW_INTERVAL )) -le "$HS_MAX_CALL_SEC" ]; do
      sleep "$BW_INTERVAL"
      R=$(git ls-remote origin "refs/heads/$BRANCH" 2>/dev/null | cut -f1)
    done

    if [ -z "$R" ]; then
      SINCE=$(cat "$WAIT_FILE" 2>/dev/null || echo "$NOW0")
      case "$SINCE" in *[!0-9]*|'') SINCE="$NOW0" ;; esac
      [ "$SINCE" -gt 1000000000 ] || SINCE="$NOW0"
      WAITED=$(( ($(date -u +%s) - SINCE) / 60 ))
      if [ "$WAITED" -ge "$MAX_WAIT_MIN" ]; then
        rm -f "$WAIT_FILE"
        echo "=== BRANCH_WAIT_TIMEOUT_STOP (waited ${WAITED}m/${MAX_WAIT_MIN}m) ==="
        exit 0
      fi
      echo "$SINCE" > "$WAIT_FILE"
      echo "=== POLL_WAIT_BRANCH (waited ${WAITED}m/${MAX_WAIT_MIN}m, phase=$(schedule_phase)) ==="
      exit 0
    fi

    rm -f "$WAIT_FILE"
    git fetch -q origin "+refs/heads/$BASE:refs/remotes/origin/$BASE" "+refs/heads/$BRANCH:refs/remotes/origin/$BRANCH"
    git checkout -q -f --detach "origin/$BRANCH"
    echo "=== BRANCH_DETECTED ==="
    echo "LAST_SIGNAL: $(last_meaningful_signal "origin/$BRANCH")"
    git log -n 6 --oneline
    echo "--- tip body ---"
    git log -1 --format=%B
    ;;

  diff-reviewer)
    BASE="${2:?Usage: handshake.sh diff-reviewer <BASE> <BRANCH> [SINCE_SHA]}"
    guard_base "$BASE"
    BRANCH="${3:?Usage: handshake.sh diff-reviewer <BASE> <BRANCH> [SINCE_SHA]}"
    guard_topic "$BRANCH"
    guard_session reviewer
    SINCE_SHA="${4:-}"
    if [ -n "$SINCE_SHA" ]; then
      git diff "${SINCE_SHA}..HEAD"
    else
      _dr_sbase=""
      case "$BRANCH" in
        feat/plan-[0-9]*-*)
          _dr_pid=${BRANCH#feat/plan-}; _dr_pid=${_dr_pid%%-*}
          _dr_tip=$(ledger_fetch || true)
          if [ -n "$_dr_tip" ] && git cat-file -e "$_dr_tip:orders/$_dr_pid.md" 2>/dev/null; then
            _dr_meta=$(stack_claim_meta "$_dr_tip" "$_dr_pid")
            _dr_on=$(printf '%s' "$_dr_meta" | cut -f1)
            _dr_sb=$(printf '%s' "$_dr_meta" | cut -f2)
            if [ -n "$_dr_sb" ] && [ "$(order_state "$_dr_tip" "$_dr_on")" != "DONE" ]; then
              _dr_sbase="$_dr_sb"
            fi
          fi ;;
      esac
      if [ -n "$_dr_sbase" ]; then
        git diff "${_dr_sbase}..HEAD"
      else
        if ! git merge-base "origin/$BASE" HEAD >/dev/null 2>&1; then
          git fetch -q --deepen=50 origin "+refs/heads/$BASE:refs/remotes/origin/$BASE" "+refs/heads/$BRANCH:refs/remotes/origin/$BRANCH"
        fi
        git diff "origin/${BASE}...HEAD"
      fi
    fi
    ;;

  push-review)
    BRANCH="${2:?Usage: handshake.sh push-review <BRANCH> <MSG_FILE> [--mode LIVE|AWAY] [--eta <ISO>] [--next <ISO>]}"
    guard_topic "$BRANCH"
    guard_session reviewer
    MSG_FILE="${3:?Missing /tmp review message file}"
    shift 3
    parse_rendezvous_flags "$@"
    if [ -z "$HS_CHECK_KIND" ] && [ -f "$MSG_FILE" ]; then
      case "$(head -n 1 "$MSG_FILE")" in
        \[REVIEW:FIX*|\[SYNC:*) HS_CHECK_KIND=fix ;;
        *) HS_CHECK_KIND=order ;;
      esac
    fi
    auto_reviewer_rendezvous
    SLUG=$(slugify "$BRANCH")
    ensure_clean_worktree
    git fetch -q origin "+refs/heads/$BRANCH:refs/remotes/origin/$BRANCH"
    if [ "$(git rev-parse HEAD)" != "$(git rev-parse "origin/$BRANCH")" ]; then
      echo "=== TIP_MOVED: re-review $(git log -1 --format=%s "origin/$BRANCH") ==="
      case "$MSG_FILE" in /tmp/*) rm -f "$MSG_FILE" ;; esac
      exit 1
    fi
    TMP_REV="/tmp/review_sig_${SLUG}_$$.txt"
    cat "$MSG_FILE" > "$TMP_REV"
    case "$(head -n 1 "$TMP_REV")" in
      \[REVIEW:PASS\]*)
        if ! grep -Eq '^STACK_BASE:' "$TMP_REV"; then
          case "$BRANCH" in
            feat/plan-[0-9]*-*)
              _pr_pid=${BRANCH#feat/plan-}; _pr_pid=${_pr_pid%%-*}
              _pr_tip=$(ledger_fetch || true)
              if [ -n "$_pr_tip" ] && git cat-file -e "$_pr_tip:orders/$_pr_pid.md" 2>/dev/null; then
                _pr_sb=$(stack_claim_meta "$_pr_tip" "$_pr_pid" | cut -f2)
                if [ -n "$_pr_sb" ]; then
                  printf '\nSTACK_BASE: %s\n' "$_pr_sb" >> "$TMP_REV"
                fi
              fi ;;
          esac
        fi ;;
    esac
    swap_review_prepare
    append_rendezvous_block "$TMP_REV"
    git commit -q --allow-empty -F "$TMP_REV"
    rm -f "$TMP_REV"
    case "$MSG_FILE" in /tmp/*) rm -f "$MSG_FILE" ;; esac
    if [ "$sw_action" = swap ]; then
      swap_publish "$(git rev-parse HEAD^)" "$(git rev-parse HEAD)" "review request or consecutive fixes"
    else
      git push origin "HEAD:refs/heads/$BRANCH"
      if [ "$sw_action" = escalate ]; then echo 'OWNER_REQUIRED: exchange limit'; fi
    fi
    rm -f "/tmp/poll_idle_reviewer_$SLUG" "/tmp/poll_pinged_reviewer_$SLUG"
    ;;

  talk)
    ROLE="${2:?Usage: handshake.sh talk <builder|reviewer> <BRANCH> <MSG_FILE> [--mode LIVE|AWAY] [--eta <ISO>] [--next <ISO>]}"
    BRANCH="${3:?Missing BRANCH}"
    guard_topic "$BRANCH"
    guard_session "$ROLE"
    MSG_FILE="${4:?Missing MSG_FILE}"
    shift 4
    parse_rendezvous_flags "$@"
    case "$ROLE" in
      builder) ROLE_UP=BUILDER ;;
      reviewer) ROLE_UP=REVIEWER ;;
      *) echo "=== INVALID_ROLE: $ROLE (expected builder or reviewer) ==="; exit 1 ;;
    esac
    if [ "$ROLE" = reviewer ]; then HS_CHECK_KIND="${HS_CHECK_KIND:-fix}"; auto_reviewer_rendezvous; fi
    [ -f "$MSG_FILE" ] || { echo "=== MSG_FILE_MISSING: $MSG_FILE ==="; exit 1; }
    SLUG=$(slugify "$BRANCH")
    TMP_TALK="/tmp/talk_msg_${SLUG}_$$.txt"
    FIRST_LINE=$(head -n 1 "$MSG_FILE")
    case "$FIRST_LINE" in
      "\[SYNC:TALK:${ROLE_UP}\]"*|"[SYNC:TALK:${ROLE_UP}]"*)
        cat "$MSG_FILE" > "$TMP_TALK"
        ;;
      *)
        printf '[SYNC:TALK:%s] %s\n' "$ROLE_UP" "$FIRST_LINE" > "$TMP_TALK"
        tail -n +2 "$MSG_FILE" >> "$TMP_TALK"
        ;;
    esac
    append_rendezvous_block "$TMP_TALK"
    case "$MSG_FILE" in /tmp/*) rm -f "$MSG_FILE" ;; esac

    git fetch -q origin "+refs/heads/$BRANCH:refs/remotes/origin/$BRANCH" 2>/dev/null || true
    if [ "$ROLE" = "builder" ]; then
      if git rev-parse -q --verify "origin/$BRANCH" >/dev/null 2>&1; then
        git merge -q --ff-only "origin/$BRANCH" || {
          rm -f "$TMP_TALK"
          echo "=== NON_FF: remote tip moved; inspect before talking ==="
          exit 1
        }
      fi
      git commit -q --allow-empty -F "$TMP_TALK"
      rm -f "$TMP_TALK"
      git push -u origin "HEAD:refs/heads/$BRANCH"
      rm -f "/tmp/poll_idle_builder_$SLUG" "/tmp/poll_pinged_builder_$SLUG"
    else
      ensure_clean_worktree
      if git rev-parse -q --verify "origin/$BRANCH" >/dev/null 2>&1; then
        if [ "$(git rev-parse HEAD)" != "$(git rev-parse "origin/$BRANCH")" ]; then
          rm -f "$TMP_TALK"
          echo "=== TIP_MOVED: re-check $(git log -1 --format=%s "origin/$BRANCH") ==="
          exit 1
        fi
      fi
      git commit -q --allow-empty -F "$TMP_TALK"
      rm -f "$TMP_TALK"
      git push origin "HEAD:refs/heads/$BRANCH"
      rm -f "/tmp/poll_idle_reviewer_$SLUG" "/tmp/poll_pinged_reviewer_$SLUG"
    fi
    ;;

  wake-at)
    # wake-at <BRANCH>: Builder's next useful look for a Reviewer verdict (no polling before it).
    BRANCH="${2:?Usage: handshake.sh wake-at <BRANCH>}"
    guard_topic "$BRANCH"
    git fetch -q origin "+refs/heads/$BRANCH:refs/remotes/origin/$BRANCH" 2>/dev/null || true
    echo "WAKE_AT: $(epoch_to_iso "$(builder_wake_epoch "origin/$BRANCH")")"
    ;;

  sleep-until)
    # sleep-until <ISO>: one quiet blocking call (no output, no git traffic) of at most
    # HS_SLEEP_MAX_SEC (default HS_MAX_CALL_SEC); set HS_SLEEP_MAX_SEC to your tool's real limit.
    _t=$(iso_to_epoch "${2:?Usage: handshake.sh sleep-until <ISO>}" || true)
    [ -n "$_t" ] || { echo "=== BAD_TIME: $2 ==="; exit 1; }
    _cap="${HS_SLEEP_MAX_SEC:-$HS_MAX_CALL_SEC}"
    _rem=$(( _t - $(date -u +%s) ))
    if [ "$_rem" -le 0 ]; then echo "=== WAKE_NOW ==="; exit 0; fi
    if [ "$_rem" -le "$_cap" ]; then sleep "$_rem"; echo "=== WAKE_NOW ==="; exit 0; fi
    sleep "$_cap"
    echo "=== SLEEP_CONTINUE until $2 (re-run silently) ==="
    ;;

  schedule)
    case "${2:-}" in fix|order) HS_CHECK_KIND="$2" ;; esac
    print_check_schedule
    ;;

  rendezvous)
    BRANCH="${2:?Usage: handshake.sh rendezvous <BRANCH>}"
    guard_topic "$BRANCH"
    git fetch -q origin "+refs/heads/$BRANCH:refs/remotes/origin/$BRANCH" 2>/dev/null || true
    if git rev-parse -q --verify "origin/$BRANCH" >/dev/null 2>&1; then
      REF="origin/$BRANCH"
    elif git rev-parse -q --verify "$BRANCH" >/dev/null 2>&1; then
      REF="$BRANCH"
    else
      echo "=== BRANCH_NOT_FOUND: $BRANCH ==="
      exit 1
    fi
    echo "=== RENDEZVOUS: $BRANCH ==="
    print_role_rendezvous "$REF" BUILDER
    print_role_rendezvous "$REF" REVIEWER
    ;;

  watch|check)
    if [ "$CMD" = check ]; then
      ROLE="${2:?Usage: handshake.sh check <builder|reviewer> [fix|order]}"
      case "${3:-}" in fix|order) HS_CHECK_KIND="$3" ;; esac
      MAX_SEC=0
    else
      ROLE="${2:?Usage: handshake.sh watch <builder|reviewer> [max_seconds]}"
      MAX_SEC="${3:-$HS_MAX_CALL_SEC}"
    fi
    case "$ROLE" in
      builder|reviewer) ;;
      *) echo "=== INVALID_ROLE: $ROLE (expected builder or reviewer) ==="; exit 1 ;;
    esac
    INTERVAL="${WATCH_INTERVAL:-$(by_phase 8 60)}"
    START_TS=$(date -u +%s)
    BASE_FILE="/tmp/watch_base_${ROLE}_$$.txt"
    CUR_FILE="/tmp/watch_cur_${ROLE}_$$.txt"
    EVENTS_FILE="/tmp/watch_events_${ROLE}_$$.txt"
    trap 'rm -f "$BASE_FILE" "${BASE_FILE}.tmp" "$CUR_FILE" "$EVENTS_FILE"; hs_cleanup_loader' EXIT INT TERM
    : > "$BASE_FILE"
    git for-each-ref --format='%(objectname) %(refname:strip=3)' refs/remotes/origin/ 2>/dev/null | while read -r _sha _br; do
      if [ -n "$_br" ] && [ "$_br" != "HEAD" ]; then printf '%s %s\n' "$_br" "$_sha"; fi
    done > "$BASE_FILE"

    while :; do
      : > "$EVENTS_FILE"
      git ls-remote --heads origin 2>/dev/null | awk '{ sub(/^refs\/heads\//, "", $2); print $1, $2 }' > "$CUR_FILE" || : > "$CUR_FILE"
      while read -r _rsha _br; do
        [ -n "$_rsha" ] && [ -n "$_br" ] || continue
        [ "$_br" = "${PLAN_ID_BRANCH:-plan-ids}" ] && continue
        _prev=$(awk -v b="$_br" '$1 == b { print $2; exit }' "$BASE_FILE")
        if [ "$_rsha" != "$_prev" ]; then
          git fetch -q origin "+refs/heads/$_br:refs/remotes/origin/$_br" 2>/dev/null || continue
          awk -v b="$_br" '$1 != b { print }' "$BASE_FILE" > "${BASE_FILE}.tmp"
          printf '%s %s\n' "$_br" "$_rsha" >> "${BASE_FILE}.tmp"
          mv "${BASE_FILE}.tmp" "$BASE_FILE"

          _subj=$(git log -1 --format=%s "origin/$_br" 2>/dev/null || true)
          # Do not let a HEARTBEAT / PING on top hide a real signal pushed just before it.
          case "$_subj" in
            \[SYNC:HEARTBEAT*|\[SYNC:PING:*)
              if [ -n "$_prev" ]; then
                _m=$(git log --format=%s "$_prev..origin/$_br" 2>/dev/null | grep -Ev '^\[SYNC:(PING|HEARTBEAT)' | head -n 1 || true)
              else
                _m=$(last_meaningful_signal "origin/$_br")
              fi
              [ -n "$_m" ] && _subj="$_m" ;;
          esac
          if [ "$_br" = "$ORDER_LEDGER" ]; then
            if [ "$ROLE" = "builder" ]; then
              case "$(printf '%s\n' "$_subj" | awk '$1=="[ORDER:AMEND]" {print $1 $4; next} {print}')" in
                # Restored to its holder, so nothing new to claim.
                \[ORDER:AMEND\]state=CLAIMED) ;;
                \[ORDER:CLAIM\]*|\[ORDER:TAKEOVER\]*|\[ORDER:BLOCKED\]*|\[ORDER:REVIEWER\]*) ;;
                *)
                  if [ -n "$(next_order_id "origin/$_br" builder)" ]; then
                    printf 'EVENT %s :: %s\n' "$_br" "$_subj" >> "$EVENTS_FILE"
                  fi
                  ;;
              esac
            else
              case "$_subj" in
                \[ORDER:REVIEWER\]*|\[ORDER:TAKEOVER\]*) ;;
                *)
                  if [ -n "$(next_order_id "origin/$_br" reviewer)" ]; then
                    printf 'EVENT %s :: %s\n' "$_br" "$_subj" >> "$EVENTS_FILE"
                  fi
                  ;;
              esac
            fi
          else
            if is_peer_watch_signal "$ROLE" "$_subj"; then
              printf 'EVENT %s :: %s\n' "$_br" "$_subj" >> "$EVENTS_FILE"
            fi
          fi
        fi
      done < "$CUR_FILE"

      if [ -s "$EVENTS_FILE" ]; then
        echo "=== WATCH_EVENT ==="
        cat "$EVENTS_FILE"
        [ "$CMD" = check ] && print_check_schedule
        exit 0
      fi

      NOW_TS=$(date -u +%s)
      ELAPSED=$((NOW_TS - START_TS))
      if [ "$ELAPSED" -ge "$MAX_SEC" ]; then
        if [ "$CMD" = check ]; then
          _lt=$(ledger_fetch || true)
          if [ -z "$_lt" ] || ! queue_has_active_work "$_lt"; then
            echo "=== QUEUE_EMPTY: no queued or in-progress work; stop checking and report ==="
            exit 0
          fi
          echo "=== CHECK_IDLE ==="
          print_check_schedule
          exit 0
        fi
        echo "=== WATCH_IDLE ==="
        exit 0
      fi
      REM=$((MAX_SEC - ELAPSED))
      if [ "$REM" -lt "$INTERVAL" ]; then
        sleep "$REM"
      else
        sleep "$INTERVAL"
      fi
    done
    ;;

  poll)
    ROLE="${2:?Usage: handshake.sh poll <builder|reviewer> <BRANCH> [PING_AT] [STOP_AT]}"
    BRANCH="${3:?Missing BRANCH}"
    guard_topic "$BRANCH"
    guard_session "$ROLE"
    # PING_AT / STOP_AT: idle MINUTES without any peer Rendezvous block (default DAY 15/60, NIGHT 120/480).
    PING_AT="${4:-$(by_phase 15 120)}"
    STOP_AT="${5:-$(by_phase 60 480)}"
    POLL_INTERVAL="${POLL_INTERVAL:-$(by_phase 8 60)}"
    if [ "$POLL_INTERVAL" -gt 0 ]; then
      POLL_TICKS="${POLL_TICKS:-$(( HS_MAX_CALL_SEC / POLL_INTERVAL ))}"
    else
      POLL_TICKS="${POLL_TICKS:-1}"
    fi
    [ "$POLL_TICKS" -ge 1 ] || POLL_TICKS=1
    SLUG=$(slugify "$BRANCH")
    STATE_FILE="/tmp/poll_idle_${ROLE}_${SLUG}"
    PING_FILE="/tmp/poll_pinged_${ROLE}_${SLUG}"
    CALL_START=$(date -u +%s)
    IDLE_SINCE=$(cat "$STATE_FILE" 2>/dev/null || echo "$CALL_START")
    case "$IDLE_SINCE" in *[!0-9]*|'') IDLE_SINCE="$CALL_START" ;; esac
    [ "$IDLE_SINCE" -gt 1000000000 ] || IDLE_SINCE="$CALL_START"
    SEEN=$(git rev-parse HEAD)

    if [ "$ROLE" = "builder" ] && [ "${HS_NO_SLEEP_HINT:-0}" != 1 ]; then
      git fetch -q origin "+refs/heads/$BRANCH:refs/remotes/origin/$BRANCH" 2>/dev/null || true
      if [ "$(git rev-parse -q --verify "origin/$BRANCH" 2>/dev/null)" = "$SEEN" ]; then
        _wake=$(builder_wake_epoch "origin/$BRANCH")
        if [ -n "$(reviewer_away_next_epoch "origin/$BRANCH")" ] && [ $(( _wake - $(now_epoch) )) -gt "$HS_MAX_CALL_SEC" ]; then
          echo "=== POLL_SLEEP: reviewer is away; do not poll until WAKE_AT ==="
          echo "WAKE_AT: $(epoch_to_iso "$_wake")"
          echo "HINT: work on another claimable order, or end this turn and set ONE reminder/wake-up at WAKE_AT; if you cannot schedule, run: sh \"\$HS\" sleep-until $(epoch_to_iso "$_wake")"
          exit 0
        fi
      fi
    fi

    _tick=0
    while [ "$_tick" -lt "$POLL_TICKS" ]; do
      _tick=$((_tick + 1))
      R=$(git ls-remote origin "refs/heads/$BRANCH" 2>/dev/null | cut -f1)
      if [ -n "$R" ] && [ "$R" != "$SEEN" ]; then
        git fetch -q origin "+refs/heads/$BRANCH:refs/remotes/origin/$BRANCH"
        SUBJ=$(git log -1 --format=%s "origin/$BRANCH")
        # A HEARTBEAT / PING pushed on top of a real signal must not hide it: use the newest
        # meaningful commit among the new ones.
        case "$SUBJ" in
          \[SYNC:HEARTBEAT*|\[SYNC:PING:*)
            _m=$(git log --format=%s "$SEEN..origin/$BRANCH" 2>/dev/null | grep -Ev '^\[SYNC:(PING|HEARTBEAT)' | head -n 1 || true)
            [ -n "$_m" ] && SUBJ="$_m" ;;
        esac
        if [ "$ROLE" = "builder" ]; then
          case "$SUBJ" in
            \[SYNC:HEARTBEAT*)
              git merge -q --ff-only "origin/$BRANCH"; SEEN="$R"; IDLE_SINCE=$(date -u +%s); echo "$IDLE_SINCE" > "$STATE_FILE"; rm -f "$PING_FILE" ;;
            \[SYNC:PING:BUILDER\]*|\[BUILD:*|\[SYNC:PROPOSE:BUILDER\]*|\[SYNC:DECIDE:BUILDER\]*|\[SYNC:TALK:BUILDER\]*)
              SEEN="$R" ;;
            *)
              rm -f "$STATE_FILE" "$PING_FILE"
              git merge -q --ff-only "origin/$BRANCH" || { echo "=== NON_FF: stop and report ==="; exit 1; }
              echo "=== PEER_SIGNAL: $SUBJ ==="
              git log -1 --format=%B
              exit 0 ;;
          esac
        else
          case "$SUBJ" in
            \[SYNC:HEARTBEAT*)
              git checkout -q -f --detach "origin/$BRANCH"; SEEN="$R"; IDLE_SINCE=$(date -u +%s); echo "$IDLE_SINCE" > "$STATE_FILE"; rm -f "$PING_FILE" ;;
            \[SYNC:PING:REVIEWER\]*|\[REVIEW:*|\[SYNC:PROPOSE:REVIEWER\]*|\[SYNC:DECIDE:REVIEWER\]*|\[SYNC:TALK:REVIEWER\]*)
              SEEN="$R" ;;
            *)
              rm -f "$STATE_FILE" "$PING_FILE"
              git checkout -q -f --detach "origin/$BRANCH"
              echo "=== BUILDER_SIGNAL: $SUBJ ==="
              git log -1 --format=%B
              exit 0 ;;
          esac
        fi
      fi
      if [ "$_tick" -lt "$POLL_TICKS" ]; then sleep "$POLL_INTERVAL"; fi
    done

    # Unified takeover/stall deadline check (shared with scan.sh):
    #   deadline = max(peer_ETA_or_NEXT + 2*GRACE, last_relevant_signal + DAY 60m / NIGHT 480m)
    if [ "$ROLE" = "builder" ]; then
      PEER_ROLE=REVIEWER
      _poll_wait_role=reviewer
    else
      PEER_ROLE=BUILDER
      _poll_wait_role=builder
    fi
    _poll_oid=""
    _poll_ltip=""
    case "$BRANCH" in
      feat/plan-[0-9]*-*)
        _p_cand=${BRANCH#feat/plan-}
        _p_cand=${_p_cand%%-*}
        if git rev-parse -q --verify "origin/$ORDER_LEDGER" >/dev/null 2>&1; then
          _poll_oid="$_p_cand"
          _poll_ltip="origin/$ORDER_LEDGER"
        fi ;;
    esac
    _peer_rv=$(find_latest_rv_commit "origin/$BRANCH" "$PEER_ROLE" 2>/dev/null || true)
    _psha=""
    if [ -n "$_peer_rv" ]; then
      _psha=$(printf '%s' "$_peer_rv" | cut -d' ' -f1)
    fi
    _td_out=$(compute_takeover_deadline "origin/$BRANCH" "$_poll_wait_role" "$_poll_ltip" "$_poll_oid" "" "$IDLE_SINCE" "$STOP_AT")
    _dead_stop=$(printf '%s' "$_td_out" | awk '{print $1}')
    _rv_stop=$(printf '%s' "$_td_out" | awk '{print $2}')
    _sig_epoch=$(printf '%s' "$_td_out" | awk '{print $3}')
    _phase_win=$(printf '%s' "$_td_out" | awk '{print $4}')
    _pgrace=$(printf '%s' "$_td_out" | awk '{print $5}')
    _dead_ping=$(printf '%s' "$_td_out" | awk '{print $6}')
    _sig_src=$(printf '%s' "$_td_out" | awk '{print $7}')
    _pnow=$(now_epoch)

    if [ "${_dead_stop:-0}" -gt 0 ] && [ "$_pnow" -ge "$_dead_stop" ]; then
      rm -f "$STATE_FILE" "$PING_FILE"
      echo "=== PEER_STALLED_STOP (role=$ROLE, deadline=$(epoch_to_iso "$_dead_stop"), rv_stop=$_rv_stop, sig=$_sig_epoch, grace=${_pgrace}s, src=$_sig_src) ==="
      exit 0
    fi

    if [ "${_rv_stop:-0}" -gt 0 ]; then
      if [ "${_dead_ping:-0}" -gt 0 ] && [ "$_pnow" -ge "$_dead_ping" ]; then
        _already=$(cat "$PING_FILE" 2>/dev/null || true)
        if [ "$_already" != "$_psha" ]; then
          R=$(git ls-remote origin "refs/heads/$BRANCH" 2>/dev/null | cut -f1)
          if [ "$R" = "$(git rev-parse HEAD)" ]; then
            if [ "$ROLE" = "builder" ]; then
              git commit -q --allow-empty -m "[SYNC:PING:BUILDER] Awaiting reviewer on $(git rev-parse --short HEAD) (past ETA/NEXT+GRACE)"
            else
              git commit -q --allow-empty -m "[SYNC:PING:REVIEWER] Awaiting builder update on $(git rev-parse --short HEAD) (past ETA/NEXT+GRACE)"
            fi
            git push -q origin "HEAD:refs/heads/$BRANCH" && echo "=== WATCHDOG_PING_SENT ==="
            printf '%s' "$_psha" > "$PING_FILE"
          fi
        fi
        echo "=== POLL_CONTINUE (rendezvous=grace_window, stop_at=$(epoch_to_iso "$_dead_stop"), grace=${_pgrace}s, src=$_sig_src) ==="
        exit 0
      fi
      echo "=== POLL_CONTINUE (rendezvous=on_time, ping_at=$(epoch_to_iso "${_dead_ping:-$_dead_stop}"), stop_at=$(epoch_to_iso "$_dead_stop"), src=$_sig_src) ==="
      exit 0
    fi

    echo "$IDLE_SINCE" > "$STATE_FILE"
    _idle_base="$_sig_epoch"
    [ "${_idle_base:-0}" -gt 0 ] || _idle_base="$IDLE_SINCE"
    IDLE=$(( (_pnow - _idle_base) / 60 ))
    [ "$IDLE" -ge 0 ] || IDLE=0
    _win_min=$(( _phase_win / 60 ))
    if [ "$IDLE" -ge "$PING_AT" ] && [ ! -f "$PING_FILE" ]; then
      : > "$PING_FILE"
      R=$(git ls-remote origin "refs/heads/$BRANCH" 2>/dev/null | cut -f1)
      if [ "$R" = "$(git rev-parse HEAD)" ]; then
        if [ "$ROLE" = "builder" ]; then
          git commit -q --allow-empty -m "[SYNC:PING:BUILDER] Awaiting reviewer on $(git rev-parse --short HEAD)"
        else
          git commit -q --allow-empty -m "[SYNC:PING:REVIEWER] Awaiting builder update on $(git rev-parse --short HEAD)"
        fi
        git push -q origin "HEAD:refs/heads/$BRANCH" && echo "=== WATCHDOG_PING_SENT ==="
      fi
    fi
    echo "=== POLL_CONTINUE (idle=${IDLE}m/${_win_min}m, phase=$(schedule_phase), stop_at=$(epoch_to_iso "$_dead_stop"), src=$_sig_src) ==="
    ;;

  open-pr)
    BASE="${2:?Usage: handshake.sh open-pr <BASE> <BRANCH> <TITLE> <BODY>}"
    guard_base "$BASE"
    BRANCH="${3:?Missing BRANCH}"
    guard_topic "$BRANCH"
    guard_session builder
    TITLE="${4:?Missing TITLE}"
    BODY="${5:?Missing BODY}"
    git fetch -q origin "+refs/heads/$BRANCH:refs/remotes/origin/$BRANCH"
    TIP=$(git log -1 --format=%s "origin/$BRANCH")
    case "$TIP" in
      \[REVIEW:PASS\]*) ;;
      \[BUILD:MINOR_FIX\]*)
        _op_parent=$(git show -s --format='%P' "origin/$BRANCH")
        _op_psubj=$(git log -1 --format=%s "$_op_parent" 2>/dev/null || true)
        case "$_op_parent:$_op_psubj" in
          *" "*:*|:\[REVIEW:PASS\]*) echo "=== PASS_NOT_AT_TIP: $TIP (invalid parent) - return to init-builder ==="; exit 1 ;;
          *:\[REVIEW:PASS\]*) ;;
          *) echo "=== PASS_NOT_AT_TIP: $TIP (parent is '$_op_psubj', expected [REVIEW:PASS]) - return to init-builder ==="; exit 1 ;;
        esac
        ;;
      *) echo "=== PASS_NOT_AT_TIP: $TIP (superseded) - return to init-builder ==="; exit 1 ;;
    esac
    _op_base="$BASE"
    _op_title="$TITLE"
    _op_draft=""
    case "$BRANCH" in
      feat/plan-[0-9]*-*)
        _op_pid=${BRANCH#feat/plan-}; _op_pid=${_op_pid%%-*}
        _op_tip=$(ledger_fetch || true)
        if [ -n "$_op_tip" ] && git cat-file -e "$_op_tip:orders/$_op_pid.md" 2>/dev/null; then
          _op_meta=$(stack_claim_meta "$_op_tip" "$_op_pid")
          _op_on=$(printf '%s' "$_op_meta" | cut -f1)
          if [ -n "$_op_on" ] && [ "$(order_state "$_op_tip" "$_op_on")" != "DONE" ]; then
            _op_base=$(order_header_field "$_op_tip" "$_op_on" BRANCH)
            _op_draft="--draft"
            case "$_op_title" in
              "[STACKED:"*) ;;
              *) _op_title="[STACKED: waiting on #$_op_on] $_op_title" ;;
            esac
          fi
        fi ;;
    esac
    if command -v gh >/dev/null 2>&1; then
      PR=$(gh pr list --head "$BRANCH" --base "$_op_base" --json url --jq '.[0].url' 2>/dev/null || true)
      if [ -n "$PR" ]; then
        echo "PR exists: $PR"
      else
        if [ -n "$_op_draft" ]; then
          gh pr create --draft --base "$_op_base" --head "$BRANCH" --title "$_op_title" --body "$BODY"
        else
          gh pr create --base "$_op_base" --head "$BRANCH" --title "$_op_title" --body "$BODY"
        fi
      fi
    else
      echo "Branch $BRANCH passed review and pushed; open PR manually against $_op_base (${_op_title})."
    fi
    ;;

  merge-pr)
    BASE="${2:?Usage: handshake.sh merge-pr <BASE> <BRANCH>}"
    guard_base "$BASE"
    BRANCH="${3:?Missing BRANCH}"
    guard_topic "$BRANCH"
    guard_session builder
    ensure_clean_worktree
    git fetch -q origin "+refs/heads/$BASE:refs/remotes/origin/$BASE" "+refs/heads/$BRANCH:refs/remotes/origin/$BRANCH"
    # Self-check: never execute a modified workspace copy of merge-pr.
    _trusted_hs=$(mktemp) || { echo '=== MERGE_BLOCKED: mktemp failed ==='; exit 1; }
    if ! hs_extract_trusted_file "origin/$BASE" "$_trusted_hs"       .agents/skills/git-handshake/scripts/handshake.sh core/handshake.sh scripts/collab/handshake.sh >/dev/null; then
      rm -f "$_trusted_hs"
      echo "=== MERGE_BLOCKED: unable to read trusted handshake.sh from origin/$BASE ==="
      exit 1
    fi
    if [ ! -f "$0" ] || ! cmp -s "$0" "$_trusted_hs"; then
      rm -f "$_trusted_hs"
      echo "=== MERGE_BLOCKED: running handshake.sh differs from origin/$BASE; extract trusted copy first ==="
      exit 1
    fi
    rm -f "$_trusted_hs"
    TIP=$(git log -1 --format=%s "origin/$BRANCH")
    if [ -n "${HS_BYPASS_GRANT:-}" ]; then
      case "$TIP" in
        \[BUILD:READY:[0-9]*\]*|\[REVIEW:PASS\]*|\[SYNC:DECIDE:REVIEWER\]*|\[BUILD:MINOR_FIX\]*|\[STACK:SYNC\]*) ;;
        *) echo "=== MERGE_BLOCKED: tip is '$TIP'; expected [BUILD:READY:N] or reviewed tip for bypass merge ==="; exit 1 ;;
      esac
    else
      case "$TIP" in
        \[REVIEW:PASS\]*|\[SYNC:DECIDE:REVIEWER\]*|\[BUILD:MINOR_FIX\]*|\[STACK:SYNC\]*) ;;
        *) echo "=== MERGE_BLOCKED: tip is '$TIP', expected [REVIEW:PASS], [BUILD:MINOR_FIX], [STACK:SYNC], or [SYNC:DECIDE:REVIEWER] ==="; exit 1 ;;
      esac
    fi
    HEAD_SHA=$(git rev-parse "origin/$BRANCH")
    REVIEW_VERDICT_SHA="$HEAD_SHA"
    MINOR_FIX_PASS_SHA=""
    BYPASS_VERIFIED=0
    STACK_SYNC_VERIFIED=0
    guard_order_merge "$BRANCH" "$BASE" "$HEAD_SHA" "$TIP"
    case "$TIP" in
      \[BUILD:READY:[0-9]*\]*)
        [ "$BYPASS_VERIFIED" = "1" ] || {
          echo '=== MERGE_BLOCKED: READY tip cannot be merged without a verified bypass grant ==='
          exit 1
        } ;;
      \[BUILD:MINOR_FIX\]*)
        if [ "$BYPASS_VERIFIED" != "1" ]; then
          [ -n "$MINOR_FIX_PASS_SHA" ] || {
            echo '=== MERGE_BLOCKED: [BUILD:MINOR_FIX] is only allowed on eligible non-R3/CRITICAL AUTO_AFTER_PASS new-policy orders with a valid [REVIEW:PASS] parent ==='
            exit 1
          }
        fi
        ;;
      \[STACK:SYNC\]*)
        if [ "$BYPASS_VERIFIED" != "1" ]; then
          [ "$STACK_SYNC_VERIFIED" = "1" ] || {
            echo '=== MERGE_BLOCKED: [STACK:SYNC] tip cannot be merged without verified carryover or valid bypass grant ==='
            exit 1
          }
        fi
        ;;
    esac
    if [ -n "$MINOR_FIX_PASS_SHA" ]; then
      echo "MINOR_FIX_ACCEPTED: pass=$MINOR_FIX_PASS_SHA head=$HEAD_SHA"
    fi
    if [ "$BYPASS_VERIFIED" != "1" ]; then
      _mp_base_sha=$(git rev-parse "origin/$BASE")
      _mp_sc_dir=$(mktemp -d "${TMPDIR:-/tmp}/aiwf-signal-codec.XXXXXX") || {
        echo '=== MERGE_BLOCKED: cannot create temp dir for handshake signal codec ==='
        exit 1
      }
      chmod 700 "$_mp_sc_dir" || { rm -rf "$_mp_sc_dir"; echo '=== MERGE_BLOCKED: cannot secure temp dir for handshake signal codec ==='; exit 1; }
      _mp_sc_rc=0
      hs_extract_trusted_signal_codec "$_mp_base_sha" "$_mp_sc_dir" || _mp_sc_rc=$?
      if [ "$_mp_sc_rc" -eq 1 ]; then
        rm -rf "$_mp_sc_dir"
        exit 1
      elif [ "$_mp_sc_rc" -eq 2 ]; then
        rm -rf "$_mp_sc_dir"
        echo "=== MERGE_BLOCKED: trusted handshake signal codec unavailable on origin/$BASE ==="
        exit 1
      fi
      git log -1 --format=%B "$REVIEW_VERDICT_SHA" | env -u NODE_OPTIONS -u NODE_PATH -u HS_SIGNAL_CODEC node "$_mp_sc_dir/handshake/index.mjs" parse-directives --agents-re "$HS_ALLOWED_AGENTS_RE" --require-squash --require-deploy-no --format shell >/dev/null || {
        rm -rf "$_mp_sc_dir"
        echo '=== MERGE_BLOCKED: require MERGE: squash and DEPLOY: NO ==='
        exit 1
      }
      rm -rf "$_mp_sc_dir"
    fi

    # Pin a single same-repo main PR and check it again after CI.
    main_pr_number() {
      gh pr list --state open --base "$HS_DEFAULT_BRANCH" --head "$BRANCH" \
        --json number,isCrossRepository,headRefOid,baseRefName \
        --jq "map(select(.isCrossRepository == false and .baseRefName == \"$HS_DEFAULT_BRANCH\" and .headRefOid == \"$HEAD_SHA\")) | if length == 1 then .[0].number else empty end"
    }
    PR_NUMBER=$(main_pr_number)
    [ -n "$PR_NUMBER" ] || { echo '=== MERGE_BLOCKED: no unique main PR for this SHA ==='; exit 1; }

    CI_MODE="${HS_CI_MODE:-$HS_CI_MODE_DEFAULT}"
    MERGED_BASE_SHA=""
    case "$CI_MODE" in
      local)
        run_local_ci_verify "$BASE" "$BRANCH" "$HEAD_SHA" "$PR_NUMBER"
        ;;
      github)
        PRE_GH_BASE=$(git rev-parse "origin/$BASE")
        _checks_out=$(gh pr checks "$PR_NUMBER" --watch --interval 15 2>&1) || {
          if printf '%s' "$_checks_out" | grep -qiE 'Resource not accessible|403 Forbidden|checks:read'; then
            _run_ids=""
            for _i in 1 2 3 4 5 6; do
              _run_ids=$(gh run list --branch "$BRANCH" --commit "$HEAD_SHA" --event pull_request --json databaseId --jq '.[].databaseId' 2>/dev/null || true)
              [ -n "$_run_ids" ] && break
              sleep 5
            done
            if [ -z "$_run_ids" ]; then
              echo "=== MERGE_BLOCKED_CI: PR checks not green ==="
              exit 1
            fi
            for _rid in $_run_ids; do
              gh run watch "$_rid" --exit-status --interval 15 || {
                echo "=== MERGE_BLOCKED_CI: PR checks not green ==="
                exit 1
              }
            done
          else
            printf '%s\n' "$_checks_out"
            echo "=== MERGE_BLOCKED_CI: PR checks not green ==="
            exit 1
          fi
        }
        [ "$(main_pr_number)" = "$PR_NUMBER" ] || { echo '=== MERGE_BLOCKED: PR changed ==='; exit 1; }
        _post_gh_base=$(git ls-remote origin "refs/heads/$BASE" | cut -f1)
        [ "$_post_gh_base" = "$PRE_GH_BASE" ] || { echo '=== MERGE_BLOCKED: base changed during GitHub CI check ==='; exit 1; }
        MERGED_BASE_SHA="$PRE_GH_BASE"
        case "$BRANCH" in
          feat/plan-*)
            # Optional host-repo test-scope hook; never execute the candidate's copy.
            if git cat-file -e "origin/$BASE:scripts/test-scope.sh" 2>/dev/null; then
              if ! policy=$(git show "origin/$BASE:scripts/test-scope.sh") ||
                 [ -z "$policy" ] ||
                 ! scope=$(sh -c "$policy" test-scope.sh "$BRANCH" "origin/$BASE" "$HEAD_SHA"); then
                echo '=== MERGE_BLOCKED: trusted test selection unavailable ===' >&2
                exit 1
              fi
              if [ -n "$scope" ]; then
                echo "Batch required: bash scripts/batch-ci.sh prepare $PR_NUMBER"
                exit 1
              fi
            fi ;;
        esac
        ;;
      *)
        echo "=== MERGE_BLOCKED: invalid HS_CI_MODE '$CI_MODE' (expected local or github) ===" >&2
        exit 1
        ;;
    esac
    verify_order_ledger_unchanged
    if [ "${BYPASS_VERIFIED:-0}" = "1" ]; then
      _re_bp_tip=$(ledger_fetch || true)
      [ -n "$_re_bp_tip" ] || { echo '=== MERGE_BLOCKED: ledger unavailable during bypass recheck ==='; exit 1; }
      _re_bp_risk=""
      [ -z "$MERGED_ORDER_ID" ] || _re_bp_risk=$(order_header_field "$_re_bp_tip" "$MERGED_ORDER_ID" RISK)
      if ! _re_bp_err=$(verify_bypass_grant "$_re_bp_tip" "$HS_BYPASS_GRANT" "${HS_AGENT:-}" "$MERGED_ORDER_ID" "$_re_bp_risk" "$DIFF_PATHS" "${HS_FACTORY:-0}" 1 ""); then
        echo "=== MERGE_BLOCKED: bypass expired, reserved, or revoked before merge ($_re_bp_err) ==="
        exit 1
      fi
      # Atomically reserve grant BEFORE calling gh pr merge so concurrent merges cannot both use a once grant ([policy-10]).
      CLAIM_TIP="$_re_bp_tip"
      _bp_res_body=$(printf 'action=reserved\ngrant=%s\nclient=%s\norder=%s\nbranch=%s\nhead=%s\npr=%s\nreserved_at=%s' \
        "$HS_BYPASS_GRANT" "${HS_AGENT:-}" "${MERGED_ORDER_ID:-none}" "$BRANCH" "$HEAD_SHA" "$PR_NUMBER" "$(epoch_to_iso "$(real_now_epoch)")")
      if ! HS_LEDGER_EXTRA_BODY="$_bp_res_body" ledger_commit "[ORDER:BYPASS] action=reserved grant=$HS_BYPASS_GRANT order=${MERGED_ORDER_ID:-none} client=${HS_AGENT:-} head=$HEAD_SHA"; then
        echo '=== MERGE_BLOCKED: failed to atomically reserve bypass grant (ledger changed concurrently); aborting merge ==='
        exit 1
      fi
    fi
    if [ -n "$MERGED_ORDER_ID" ]; then rm -f "$(carryover_note_file "$MERGED_ORDER_ID")"; fi
    if [ -n "$CARRIED_BASE" ]; then
      # The gate must have run on the main that was compared, and main must still be there.
      if [ "$MERGED_BASE_SHA" != "$CARRIED_MAIN" ] ||
         [ "$(git ls-remote origin "refs/heads/$BASE" | cut -f1)" != "$CARRIED_MAIN" ]; then
        echo '=== MERGE_BLOCKED: base moved after the review carry-over check ==='
        exit 1
      fi
      printf 'review-base=%s carried-to=%s\n' "$CARRIED_BASE" "$CARRIED_MAIN" > "$(carryover_note_file "$MERGED_ORDER_ID")"
    fi
    if ! gh pr merge "$PR_NUMBER" --match-head-commit "$HEAD_SHA" --squash --delete-branch; then
      if [ "${BYPASS_VERIFIED:-0}" = "1" ]; then
        _bp_pr_st="UNKNOWN"
        _bp_repo=""
        _bp_repo=$(github_repo_slug 2>/dev/null || true)
        if [ -n "$_bp_repo" ]; then
          _bp_pr_st=$(gh api "repos/${_bp_repo}/pulls/${PR_NUMBER}" --jq '.state | ascii_upcase' 2>/dev/null || echo UNKNOWN)
        fi
        case "$_bp_pr_st" in OPEN|CLOSED) ;; *) _bp_pr_st="UNKNOWN" ;; esac
        if [ "$_bp_pr_st" = "OPEN" ]; then
          CLAIM_TIP=$(ledger_fetch || true)
          if [ -n "$CLAIM_TIP" ]; then
            _bp_rel_body=$(printf 'action=released\ngrant=%s\nclient=%s\norder=%s\nhead=%s\npr=%s\nreleased_at=%s' \
              "$HS_BYPASS_GRANT" "${HS_AGENT:-}" "${MERGED_ORDER_ID:-none}" "$HEAD_SHA" "$PR_NUMBER" "$(epoch_to_iso "$(real_now_epoch)")")
            HS_LEDGER_EXTRA_BODY="$_bp_rel_body" ledger_commit "[ORDER:BYPASS] action=released grant=$HS_BYPASS_GRANT order=${MERGED_ORDER_ID:-none} head=$HEAD_SHA" || \
              echo "=== WARNING: failed to release bypass reservation for grant $HS_BYPASS_GRANT ===" >&2
          fi
        else
          echo "=== ERROR: gh pr merge failed and PR #$PR_NUMBER state is $_bp_pr_st; keeping bypass reservation intact ===" >&2
        fi
      fi
      exit 1
    fi
    if [ "${BYPASS_VERIFIED:-0}" = "1" ]; then
      CLAIM_TIP=$(ledger_fetch || true)
      if [ -z "$CLAIM_TIP" ]; then
        echo "=== ERROR: PR #$PR_NUMBER merged under bypass grant $HS_BYPASS_GRANT, but ledger is unavailable to record action=used! ===" >&2
        exit 1
      fi
      _bp_use_body=$(printf 'action=used\ngrant=%s\nclient=%s\norder=%s\nbranch=%s\nhead=%s\npr=%s\nused_at=%s' \
        "$HS_BYPASS_GRANT" "${HS_AGENT:-}" "${MERGED_ORDER_ID:-none}" "$BRANCH" "$HEAD_SHA" "$PR_NUMBER" "$(epoch_to_iso "$(real_now_epoch)")")
      if ! HS_LEDGER_EXTRA_BODY="$_bp_use_body" ledger_commit "[ORDER:BYPASS] action=used grant=$HS_BYPASS_GRANT order=${MERGED_ORDER_ID:-none} client=${HS_AGENT:-} head=$HEAD_SHA"; then
        echo "=== ERROR: PR #$PR_NUMBER merged under bypass grant $HS_BYPASS_GRANT, but failed to write action=used audit record! ===" >&2
        exit 1
      fi
    fi
    git fetch -q origin "+refs/heads/$BASE:refs/remotes/origin/$BASE"
    if [ -n "$MERGED_BASE_SHA" ]; then
      _new_parent=$(git rev-parse --verify -q "origin/$BASE^1" 2>/dev/null || true)
      if [ -n "$_new_parent" ] && [ "$_new_parent" != "$MERGED_BASE_SHA" ]; then
        echo "=== WARNING: origin/$BASE moved between pre-merge check ($MERGED_BASE_SHA) and merge parent ($_new_parent); re-run full verification on origin/$BASE ===" >&2
      fi
    fi
    git checkout "$BASE"
    git merge --ff-only "origin/$BASE"
    if [ -n "$CARRIED_BASE" ]; then
      echo "REVIEW_CARRYOVER: merged with the review of BASE $CARRIED_BASE (main was $CARRIED_MAIN); order-done records it"
    fi
    ;;

  verify-local-merge)
    # Read-only trial-merge full gate for owner manual verification (e.g. CRITICAL / HUMAN_APPROVAL).
    # Requires no HS_CLAIM and no open PR. Never merges, pushes, or modifies work-orders.
    BASE="${2:?Usage: handshake.sh verify-local-merge <BASE> <BRANCH>}"
    guard_base "$BASE"
    BRANCH="${3:?Missing BRANCH}"
    guard_topic "$BRANCH"
    ensure_clean_worktree
    git fetch -q origin "+refs/heads/$BASE:refs/remotes/origin/$BASE" "+refs/heads/$BRANCH:refs/remotes/origin/$BRANCH"
    HEAD_SHA=$(git rev-parse "origin/$BRANCH")
    [ -n "$HEAD_SHA" ] || { echo "=== MERGE_BLOCKED: unable to resolve origin/$BRANCH ===" >&2; exit 1; }
    MERGED_BASE_SHA=""
    _vlm_unmerged=""
    case "$BRANCH" in
      feat/plan-[0-9]*-*)
        _vlm_pid=${BRANCH#feat/plan-}; _vlm_pid=${_vlm_pid%%-*}
        _vlm_tip=$(ledger_fetch || true)
        if [ -n "$_vlm_tip" ] && git cat-file -e "$_vlm_tip:orders/$_vlm_pid.md" 2>/dev/null; then
          for _vlm_dep in $(order_header_field "$_vlm_tip" "$_vlm_pid" AFTER | tr ',' ' '); do
            _vlm_dep=$(printf '%s' "$_vlm_dep" | sed -E 's/^[[:space:]]+//; s/[[:space:]]+$//')
            [ -n "$_vlm_dep" ] || continue
            [ "$(order_state "$_vlm_tip" "$_vlm_dep")" = "DONE" ] || _vlm_unmerged="${_vlm_unmerged:+$_vlm_unmerged,}$_vlm_dep"
          done
        fi ;;
    esac
    run_local_ci_verify "$BASE" "$BRANCH" "$HEAD_SHA" ""
    printf 'BASE_SHA: %s\nHEAD_SHA: %s\nRESULT: PASS (verification only; does NOT approve or merge)\n' "$MERGED_BASE_SHA" "$HEAD_SHA"
    if [ -n "$_vlm_unmerged" ]; then
      printf 'NOTE: upstream order %s is NOT merged yet; NOT mergeable yet (stacked PR must merge bottom-up).\n' "$_vlm_unmerged"
    fi
    ;;

  stack-sync)
    # extended policy (rules ⑦-⑨): sync a stacked branch onto latest origin/$HS_DEFAULT_BRANCH (after upstream DONE)
    # OR rebase onto upstream's newer [REVIEW:PASS] (while upstream is still CLAIMED).
    # Requires valid builder session; always creates a normal 2-parent merge commit (never force pushes).
    # Post-merge carryover holds ONLY when ALL THREE hold:
    #   (1) origin/$HS_DEFAULT_BRANCH relative to merge-base(stack_base, origin/$HS_DEFAULT_BRANCH) only contains REST-verified chain merges;
    #   (2) upstream's merged PR head has identical content to stack_base (no post-base upstream edits);
    #   (3) git diff --binary --full-index origin/$HS_DEFAULT_BRANCH..new_tip == git diff --binary --full-index stack_base..reviewed_ready.
    _ss_id="${2:?Usage: handshake.sh stack-sync <ID> <BRANCH>}"
    _ss_br="${3:?Missing BRANCH}"
    BRANCH="$_ss_br"
    guard_topic "$_ss_br"
    guard_session builder
    ensure_clean_worktree
    TIP=$(ledger_fetch || true)
    [ -n "$TIP" ] && git cat-file -e "$TIP:orders/$_ss_id.md" 2>/dev/null || { echo "=== ORDER_NOT_FOUND: $_ss_id ==="; exit 1; }
    _ss_ord_br=$(order_header_field "$TIP" "$_ss_id" BRANCH)
    [ "$_ss_ord_br" = "$_ss_br" ] || order_conflict "branch $_ss_br does not match order $_ss_id BRANCH ($_ss_ord_br)"
    if open_roles "$TIP" "$_ss_id"; then
      require_started "$TIP" "$_ss_id" builder
    fi
    _ss_meta=$(stack_claim_meta "$TIP" "$_ss_id")
    [ -n "$_ss_meta" ] || order_conflict "order $_ss_id is not a stacked order"
    _ss_on=$(printf '%s' "$_ss_meta" | cut -f1)
    _ss_base=$(printf '%s' "$_ss_meta" | cut -f2)
    [ -n "$_ss_on" ] && [ -n "$_ss_base" ] || order_conflict "missing stack_on/stack_base metadata"
    _ss_base_br=$(order_header_field "$TIP" "$_ss_id" BASE)
    guard_base "$_ss_base_br"
    git fetch -q origin "+refs/heads/$_ss_base_br:refs/remotes/origin/$_ss_base_br" "+refs/heads/$_ss_br:refs/remotes/origin/$_ss_br"
    _ss_old_tip=$(git rev-parse "origin/$_ss_br")
    _ss_up_st=$(order_state "$TIP" "$_ss_on")

    # Mode A: upstream is still CLAIMED (re-PASSed after FIX) -> rebase onto new PASS & update stack_base ([policy-2]).
    if [ "$_ss_up_st" = "CLAIMED" ]; then
      _ss_new_up_pass=$(order_branch_valid_pass_sha "$TIP" "$_ss_on") || order_conflict "upstream $_ss_on not ready to rebase ($_ss_new_up_pass)"
      if [ "$_ss_new_up_pass" = "$_ss_base" ]; then
        echo "=== STACK_SYNCED: $_ss_id (already at upstream $_ss_on PASS $_ss_base) ==="
        exit 0
      fi
      _ss_mt_rc=0
      _ss_tree=$(git merge-tree --write-tree --merge-base="$_ss_base" "$_ss_old_tip" "$_ss_new_up_pass" 2>"/tmp/ss_mt_$$.err") || _ss_mt_rc=$?
      if [ "$_ss_mt_rc" -ne 0 ]; then
        cat "/tmp/ss_mt_$$.err" >&2 || true
        rm -f "/tmp/ss_mt_$$.err"
        echo "=== STACK_SYNC_CONFLICT: resolve conflicts against upstream $_ss_on PASS $_ss_new_up_pass and push a new [BUILD:READY:N] ===" >&2
        exit 1
      fi
      rm -f "/tmp/ss_mt_$$.err"
      _ss_tree=$(printf '%s\n' "$_ss_tree" | head -n 1)
      _ss_new_tip=$(git commit-tree "$_ss_tree" -p "$_ss_old_tip" -p "$_ss_new_up_pass" -m "[STACK:SYNC] $_ss_id rebase onto upstream $_ss_on PASS")
      git push origin "${_ss_new_tip}:refs/heads/$_ss_br"
      CLAIM_TIP="$TIP"
      _ss_rb_body=$(printf 'order=%s\nstack_on=%s\nstack_base=%s\nold_stack_base=%s\nold_tip=%s\nnew_tip=%s\ncarryover=false' \
        "$_ss_id" "$_ss_on" "$_ss_new_up_pass" "$_ss_base" "$_ss_old_tip" "$_ss_new_tip")
      if ! HS_LEDGER_EXTRA_BODY="$_ss_rb_body" ledger_commit "[ORDER:STACK_REBASE] $_ss_id stack_on=$_ss_on stack_base=$_ss_new_up_pass head=$_ss_new_tip"; then
        echo "=== ERROR: branch $_ss_br pushed at $_ss_new_tip, but [ORDER:STACK_REBASE] ledger write failed; re-running stack-sync will lose carryover eligibility and require re-review ===" >&2
        exit 1
      fi
      echo "=== STACK_REBASED: $_ss_id ==="
      echo "OLD_STACK_BASE: $_ss_base"
      echo "NEW_STACK_BASE: $_ss_new_up_pass"
      echo "NEW_TIP: $_ss_new_tip"
      echo "CARRYOVER: false"
      echo "RESULT: RE_REVIEW_REQUIRED (upstream rebased; push a new [BUILD:READY:N] and re-review)"
      exit 0
    fi

    [ "$_ss_up_st" = "DONE" ] || order_conflict "upstream order $_ss_on is neither CLAIMED-with-PASS nor DONE (state=$_ss_up_st)"
    _ss_main=$(git rev-parse "origin/$_ss_base_br")

    # Mode B: REST-verify EVERY chain ancestor via verify_merged_pr_rest + ancestor check (no free-text merge=!) ([policy-3]).
    command -v gh >/dev/null 2>&1 || order_conflict "gh CLI required for REST verification of merged upstream PRs"
    command -v jq >/dev/null 2>&1 || order_conflict "jq required for REST verification of merged upstream PRs"
    _ss_repo=$(github_repo_slug) || order_conflict "HS_GITHUB_REPO mismatches origin remote URL"
    [ -n "$_ss_repo" ] || order_conflict "cannot determine GitHub repo slug for REST verification"
    _ss_anc=$(order_chain_ancestors "$TIP" "$_ss_id")
    _ss_chain_merges=""
    _ss_up_head=""
    _ss_up_head_ok=0
    for _ss_aid in $_ss_anc; do
      [ "$(order_state "$TIP" "$_ss_aid")" = "DONE" ] || order_conflict "chain ancestor $_ss_aid is not DONE"
      _ss_abr=$(order_header_field "$TIP" "$_ss_aid" BRANCH)
      _ss_vrc=0
      _ss_vout=$(verify_merged_pr_rest "$_ss_repo" "$_ss_base_br" "$_ss_abr" "") || _ss_vrc=$?
      [ "$_ss_vrc" -eq 0 ] || order_conflict "REST verification failed for ancestor $_ss_aid ($_ss_abr, rc=$_ss_vrc)"
      _ss_amsha=$(printf '%s' "$_ss_vout" | awk '{print $2}')
      _ss_ahsha=$(printf '%s' "$_ss_vout" | awk '{print $3}')
      printf '%s\n' "$_ss_amsha" | grep -Eq '^([0-9a-f]{40}|[0-9a-f]{64})$' || order_conflict "invalid verified merge SHA for ancestor $_ss_aid: $_ss_amsha"
      git merge-base --is-ancestor "$_ss_amsha" "$_ss_main" 2>/dev/null || order_conflict "verified merge SHA $_ss_amsha for $_ss_aid is not an ancestor of origin/$_ss_base_br"
      _ss_chain_merges="${_ss_chain_merges:+$_ss_chain_merges,}$_ss_amsha"
      if [ "$_ss_aid" = "$_ss_on" ]; then
        _ss_up_head="$_ss_ahsha"
        if [ -n "$_ss_up_head" ]; then
          if [ "$_ss_up_head" = "$_ss_base" ]; then
            _ss_up_head_ok=1
          elif git cat-file -e "$_ss_up_head^{commit}" 2>/dev/null && commits_same_content "$_ss_base" "$_ss_up_head"; then
            _ss_up_head_ok=1
          else
            git fetch -q origin "$_ss_up_head" >/dev/null 2>&1 || true
            if commits_same_content "$_ss_base" "$_ss_up_head"; then
              _ss_up_head_ok=1
            fi
          fi
        fi
      fi
    done

    # Identify reviewed READY commit (only a [REVIEW:PASS] tip may carry over after Mode B sync) ([policy-36]).
    _ss_old_subj=$(git log -1 --format=%s "$_ss_old_tip")
    _ss_old_is_pass=0
    _ss_reviewed_ready="$_ss_old_tip"
    case "$_ss_old_subj" in
      \[REVIEW:PASS\]*)
        _ss_old_is_pass=1
        _ss_rp=$(git show -s --format='%P' "$_ss_old_tip")
        case "$_ss_rp" in *" "*) ;; *) _ss_reviewed_ready="$_ss_rp" ;; esac ;;
    esac
    # Three-way merge using stack_base as explicit common ancestor (works cleanly with squash-merged upstream!).
    _ss_mt_rc=0
    _ss_tree=$(git merge-tree --write-tree --merge-base="$_ss_base" "$_ss_old_tip" "$_ss_main" 2>"/tmp/ss_mt_$$.err") || _ss_mt_rc=$?
    if [ "$_ss_mt_rc" -ne 0 ]; then
      cat "/tmp/ss_mt_$$.err" >&2 || true
      rm -f "/tmp/ss_mt_$$.err"
      echo "=== STACK_SYNC_CONFLICT: resolve conflicts against origin/$_ss_base_br and push a new [BUILD:READY:N] ===" >&2
      exit 1
    fi
    rm -f "/tmp/ss_mt_$$.err"
    _ss_tree=$(printf '%s\n' "$_ss_tree" | head -n 1)
    # Check carryover condition (1): origin/$HS_DEFAULT_BRANCH increment contains ONLY REST-verified chain merges.
    _ss_orig_base=$(git merge-base "$_ss_base" "$_ss_main" 2>/dev/null || true)
    _ss_done_list=$(printf '%s' "$_ss_chain_merges" | tr ',' ' ')
    _ss_chain_only=1
    if [ -z "$_ss_orig_base" ] || [ -z "$_ss_chain_merges" ]; then
      _ss_chain_only=0
    else
      for _ss_mc in $(git rev-list --first-parent "${_ss_orig_base}..${_ss_main}"); do
        _ss_matched=0
        for _ss_ds in $_ss_done_list; do
          [ "$_ss_mc" = "$_ss_ds" ] && { _ss_matched=1; break; }
        done
        if [ "$_ss_matched" = 0 ]; then
          _ss_chain_only=0
          break
        fi
      done
    fi
    # Check carryover condition (2): binary full-index diff matches reviewed diff byte-for-byte.
    _ss_new_tip=$(git commit-tree "$_ss_tree" -p "$_ss_old_tip" -p "$_ss_main" -m "[STACK:SYNC] $_ss_id onto origin/$_ss_base_br")
    _ss_d1=$(mktemp); _ss_d2=$(mktemp)
    git diff --binary --full-index "$_ss_base" "$_ss_reviewed_ready" > "$_ss_d1"
    git diff --binary --full-index "$_ss_main" "$_ss_new_tip" > "$_ss_d2"
    _ss_diff_same=0
    cmp -s "$_ss_d1" "$_ss_d2" && _ss_diff_same=1
    rm -f "$_ss_d1" "$_ss_d2"
    _ss_carry="false"
    if [ "$_ss_old_is_pass" = 1 ] && [ "$_ss_chain_only" = 1 ] && [ "$_ss_diff_same" = 1 ] && [ "$_ss_up_head_ok" = 1 ]; then
      _ss_carry="true"
    fi
    git push origin "${_ss_new_tip}:refs/heads/$_ss_br"
    CLAIM_TIP="$TIP"
    _ss_body=$(printf 'order=%s\nstack_on=%s\nstack_base=%s\norig_base=%s\nnew_base=%s\nold_tip=%s\nnew_tip=%s\nchain_merges=%s\nupstream_head=%s\nupstream_head_ok=%s\nchain_only=%s\ndiff_identical=%s\ncarryover=%s' \
      "$_ss_id" "$_ss_on" "$_ss_base" "${_ss_orig_base:-none}" "$_ss_main" "$_ss_old_tip" "$_ss_new_tip" "$_ss_chain_merges" "${_ss_up_head:-none}" "$_ss_up_head_ok" "$_ss_chain_only" "$_ss_diff_same" "$_ss_carry")
    if ! HS_LEDGER_EXTRA_BODY="$_ss_body" ledger_commit "[ORDER:STACK_SYNC] $_ss_id carryover=$_ss_carry head=$_ss_new_tip"; then
      echo "=== ERROR: branch $_ss_br pushed at $_ss_new_tip, but [ORDER:STACK_SYNC] ledger write failed; re-running stack-sync will lose carryover eligibility and require re-review ===" >&2
      exit 1
    fi
    # Retarget PR base & clear Draft; never swallow errors silently ([policy-16]).
    _ss_pr=$(gh pr list --state open --head "$_ss_br" --json number --jq '.[0].number // empty' 2>/dev/null || true)
    if [ -n "$_ss_pr" ]; then
      if ! gh pr edit "$_ss_pr" --base "$_ss_base_br" >/dev/null 2>&1; then
        if ! gh api -X PATCH "repos/${_ss_repo}/pulls/${_ss_pr}" -f base="$_ss_base_br" >/dev/null 2>&1; then
          echo "=== WARNING: failed to retarget PR #$_ss_pr base to $_ss_base_br (both gh pr edit and REST PATCH failed) ===" >&2
        fi
      fi
      if ! gh pr ready "$_ss_pr" >/dev/null 2>&1; then
        echo "=== WARNING: failed to mark PR #$_ss_pr ready (not draft) — please clear Draft manually ===" >&2
      fi
    fi
    echo "=== STACK_SYNCED: $_ss_id ==="
    echo "OLD_TIP: $_ss_old_tip"
    echo "NEW_TIP: $_ss_new_tip"
    echo "CHAIN_ONLY: $_ss_chain_only"
    echo "UPSTREAM_HEAD_OK: $_ss_up_head_ok"
    echo "DIFF_IDENTICAL: $_ss_diff_same"
    echo "CARRYOVER: $_ss_carry"
    if [ "$_ss_carry" = "true" ]; then
      echo "RESULT: PASS carried over (full gate still required on NEW_TIP)"
    elif [ "$_ss_old_is_pass" = 0 ]; then
      echo "RESULT: RE_REVIEW_REQUIRED (previous tip was not [REVIEW:PASS]; push a new [BUILD:READY:N] and get reviewed)"
    elif [ "$_ss_up_head_ok" = 0 ]; then
      echo "RESULT: RE_REVIEW_REQUIRED (upstream content changed after stack_base; push a new [BUILD:READY:N] and re-review)"
    else
      echo "RESULT: RE_REVIEW_REQUIRED (push a new [BUILD:READY:N] and re-review)"
    fi
    ;;

  claim-id)
    # Repo-wide unique plan ids. The ledger is a branch of empty commits, one per id;
    # a push is accepted only if the ledger tip is still what we read, so racing
    # dispatchers in different chats/models can never receive the same id.
    TITLE="${2:?Usage: handshake.sh claim-id <TITLE>}"
    LEDGER="${PLAN_ID_BRANCH:-$_CFG_PLAN_IDS_BRANCH}"
    [ "$LEDGER" = "$_CFG_PLAN_IDS_BRANCH" ] || exit 1
    [ "$(printf '%s' "$TITLE" | tr -d '\r\n')" = "$TITLE" ] || exit 1
    EMPTY_TREE=$(git mktree </dev/null)
    TRY=1
    while [ "$TRY" -le 6 ]; do
      if git ls-remote --exit-code --heads origin "$LEDGER" >/dev/null 2>&1; then
        git fetch -q origin "+refs/heads/$LEDGER:refs/remotes/origin/$LEDGER"
        TIP=$(git rev-parse "origin/$LEDGER")
        EXISTING=$(git log --format=%s "$TIP" | WO_TITLE="$TITLE" awk -v cutoff="$LEGACY_MERGE_CUTOFF_ID" '/^plan-id [0-9]+: / {id=$2; sub(/:$/, "", id); sub(/^plan-id [0-9]+: /, ""); if ($0==ENVIRON["WO_TITLE"] && id+0>cutoff) {print id; exit}}')
        if [ -n "$EXISTING" ]; then
          echo "=== PLAN_ID: $EXISTING ==="
          echo "BRANCH_PREFIX: feat/plan-$EXISTING-"
          exit 0
        fi
        LAST=$(git log -1 --format=%s "$TIP" | sed -n 's/^plan-id 0*\([0-9][0-9]*\):.*/\1/p')
        [ -n "$LAST" ] || { echo "=== PLAN_ID_LEDGER_CORRUPT: tip of $LEDGER is not a plan-id commit ==="; exit 1; }
        N=$((LAST + 1))
        ID="$N"
        OBJ=$(git commit-tree "$EMPTY_TREE" -p "$TIP" -m "plan-id $ID: $TITLE" -m "claimed $(date -u +%Y-%m-%dT%H:%M:%SZ)")
      else
        echo "PLAN_ID_LEDGER_UNAVAILABLE" >&2; exit 1
      fi
      if git push -q origin "$OBJ:refs/heads/$LEDGER" --force-with-lease="refs/heads/$LEDGER:$TIP" 2>/dev/null; then
        echo "=== PLAN_ID: $ID ==="
        echo "BRANCH_PREFIX: feat/plan-$ID-"
        exit 0
      fi
      sleep "$TRY"
      TRY=$((TRY + 1))
    done
    echo "=== PLAN_ID_CLAIM_FAILED: ledger kept moving or push denied; stop and report ==="
    exit 1
    ;;

  lookup-id)
    RAW="${2:?Usage: handshake.sh lookup-id <ID>}"
    LEDGER="${PLAN_ID_BRANCH:-$_CFG_PLAN_IDS_BRANCH}"
    N=$(printf '%s' "$RAW" | sed 's/^0*//')
    git fetch -q origin "+refs/heads/$LEDGER:refs/remotes/origin/$LEDGER" 2>/dev/null || { echo "=== PLAN_ID_LEDGER_MISSING ==="; exit 1; }
    OUT=$(git log "origin/$LEDGER" --format='%s%n%b' --grep="^plan-id 0*$N:")
    [ -n "$OUT" ] && printf '%s\n' "$OUT" || { echo "=== PLAN_ID_NOT_FOUND: $RAW ==="; exit 1; }
    ;;

  batch-wo-check)
    _bwc_batch="${2:?Usage: handshake.sh batch-wo-check <BATCH_ID> [BASE] [HEAD]}"
    _bwc_base="${3:-origin/$HS_DEFAULT_BRANCH}"
    _bwc_head="${4:-HEAD}"
    TIP=$(ledger_fetch || true)
    [ -n "$TIP" ] || { echo "=== BATCH_WO_REJECTED: ledger unavailable ==="; exit 1; }
    if _bwc_res=$(batch_wo_validate "$TIP" "$_bwc_batch" "$_bwc_base" "$_bwc_head"); then
      echo "$_bwc_res"
      exit 0
    fi
    echo "=== BATCH_WO_REJECTED: $_bwc_res ==="
    exit 1
    ;;

  *)
    echo "Usage: handshake.sh {claim-id|lookup-id|order-hold-new|order-post|order-list|order-show|order-status|order-peek|order-next|order-take|order-start|order-grab|order-release|order-confirm-unstarted|order-takeover|order-swap|order-amend|order-reconcile-done|factory-reconcile|order-decide|order-delegate-control|batch-wo-check|self-review-status|order-only-client|order-backfill-review|audit-prod-readiness|order-bypass-grant|order-bypass-revoke|order-bypass-list|takeover-deadline|wait-role|signal-base|signal-excludes|check-takeover-eligible|check-ready-delta|order-wait|order-done|order-block|order-cancel|init-builder|push-ready|push-minor-fix|push-builder-signal|init-reviewer|diff-reviewer|push-review|talk|rendezvous|watch|poll|open-pr|merge-pr|verify-local-merge|stack-sync} ..."
    exit 1
    ;;
esac
