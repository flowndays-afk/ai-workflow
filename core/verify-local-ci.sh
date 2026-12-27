#!/bin/sh
# Generic trusted local trial-merge CI gate wrapper.
# Zero external dependencies; reads ci.localGateCommand, ci.buildCommand, and
# docsOnly policy strictly from the trusted base Git ref via core/config-loader.mjs.
# Compact terminal output; detailed logs stay private and local (umask 077).
set -eu
umask 077

# Never let caller handshake/ledger env vars contaminate isolated test runs.
candidate_branch="${HS_CANDIDATE_BRANCH:-}"
unset HS_AGENT HS_ROLE HS_CLAIM HS_CI_MODE HS_CHECK_KIND HS_PHASE HS_CANDIDATE_BRANCH WORK_ORDER_BRANCH PLAN_ID_BRANCH

logs=$(mktemp -d)
loader_tmp=""
cleanup() {
  if [ -n "$loader_tmp" ]; then
    rm -rf "$loader_tmp" >/dev/null 2>&1 || true
    loader_tmp=""
  fi
}
trap 'cleanup' EXIT
echo "Logs $logs"

verify_step() {
  name=$1
  shift
  log="$logs/$name.log"
  if "$@" >"$log" 2>&1; then
    echo "$name OK"
  else
    status=$?
    echo "$name failed ($status)" >&2
    grep -m1 -A12 -E 'FAIL |not ok |error TS|AssertionError|Failed to compile|^Error:' "$log" >&2 || tail -n 12 "$log" >&2
    exit "$status"
  fi
}

default_branch="${HS_DEFAULT_BRANCH:-main}"
if [ -n "${HS_CONFIG_REF:-}" ]; then
  rule_ref="$HS_CONFIG_REF"
elif git rev-parse -q --verify MERGE_HEAD >/dev/null 2>&1; then
  # During a trial merge, HEAD is the trusted base commit.
  rule_ref=HEAD
else
  rule_ref="origin/$default_branch"
fi

if ! git rev-parse -q --verify "${rule_ref}^{tree}" >/dev/null 2>&1; then
  echo "verify-local-ci failed: trusted ref unavailable ($rule_ref)" >&2
  exit 1
fi

loader=""
if [ -n "${HS_CONFIG_LOADER:-}" ] && [ -f "$HS_CONFIG_LOADER" ] && [ ! -L "$HS_CONFIG_LOADER" ]; then
  loader="$HS_CONFIG_LOADER"
else
  loader_tmp=$(mktemp -d)
  for cand in core/config-loader.mjs scripts/collab/config-loader.mjs .agents/skills/git-handshake/scripts/config-loader.mjs; do
    ls_entry=$(git ls-tree "$rule_ref" -- "$cand" 2>/dev/null || true)
    case "$ls_entry" in
      '100644 blob '*|'100755 blob '*)
        if git show "$rule_ref:$cand" >"$loader_tmp/config-loader.mjs" 2>/dev/null && [ -s "$loader_tmp/config-loader.mjs" ]; then
          loader="$loader_tmp/config-loader.mjs"
          break
        fi ;;
    esac
  done
fi

if [ -z "$loader" ]; then
  echo "verify-local-ci failed: trusted config-loader.mjs unavailable on $rule_ref" >&2
  exit 1
fi

command -v node >/dev/null 2>&1 || {
  echo "verify-local-ci failed: node is required" >&2
  exit 1
}

cfg_get() {
  env -u NODE_OPTIONS -u NODE_PATH node "$loader" --git-ref "$rule_ref" get "$1" 2>/dev/null || true
}

local_gate_cmd=$(cfg_get ci.localGateCommand)
build_cmd=$(cfg_get ci.buildCommand)
release_branch=$(cfg_get branches.release)
cfg_default=$(cfg_get branches.default)
[ -n "$cfg_default" ] && default_branch="$cfg_default"

if [ -z "$local_gate_cmd" ]; then
  echo "verify-local-ci failed: ci.localGateCommand is not configured on $rule_ref" >&2
  exit 1
fi

if [ "${HS_TEST_ALL:-0}" = "1" ]; then
  TEST_ALL=1
  echo "Suite full"
else
  TEST_ALL=0
  echo "Suite standard"
fi

is_docs_only_diff() {
  _diff_base="$1"
  _diff_head="$2"
  _start=$(git merge-base "$_diff_base" "$_diff_head" 2>/dev/null) || return 1
  _raw=$(git -c core.quotePath=false diff --no-renames --name-status "$_start" "$_diff_head" 2>/dev/null) || return 1
  [ -n "$_raw" ] || return 1
  _tab=$(printf '\t')
  _count=0
  while IFS="$_tab" read -r _st _path; do
    [ -n "$_st" ] || continue
    case "$_st" in
      A|M) ;;
      *) return 1 ;;
    esac
    [ -n "$_path" ] || return 1
    env -u NODE_OPTIONS -u NODE_PATH node "$loader" --git-ref "$rule_ref" check-path docs-only "$_path" >/dev/null 2>&1 || return 1
    _count=$(( _count + 1 ))
  done <<EOF
$_raw
EOF
  [ "$_count" -gt 0 ]
}

branch_forbids_build_skip() {
  _bf_name="$1"
  case "$_bf_name" in
    ''|-*|hotfix/*|refs/heads/hotfix/*|origin/hotfix/*|refs/remotes/origin/hotfix/*) return 0 ;;
  esac
  if [ -n "$release_branch" ]; then
    case "$_bf_name" in
      "$release_branch"|"refs/heads/$release_branch"|"origin/$release_branch"|"refs/remotes/origin/$release_branch") return 0 ;;
    esac
  fi
  return 1
}

is_valid_branch_name() {
  _vb_name="$1"
  case "$_vb_name" in
    ''|-*|refs/*) return 1 ;;
  esac
  git check-ref-format --branch "$_vb_name" >/dev/null 2>&1
}

run_build=true
if [ -n "$build_cmd" ] && [ "$TEST_ALL" != "1" ]; then
  cur_branch=$(git branch --show-current 2>/dev/null || true)
  mh=$(git rev-parse -q --verify MERGE_HEAD 2>/dev/null || true)
  skip_eligible=true

  if [ -n "$cur_branch" ]; then
    if branch_forbids_build_skip "$cur_branch" || ! is_valid_branch_name "$cur_branch"; then
      skip_eligible=false
    fi
    if [ -n "$candidate_branch" ]; then
      if [ "$candidate_branch" != "$cur_branch" ] || branch_forbids_build_skip "$candidate_branch" || ! is_valid_branch_name "$candidate_branch"; then
        skip_eligible=false
      fi
    fi
  elif [ -n "$mh" ]; then
    # Detached trial merge: require explicit valid non-hotfix/non-release candidate identity matching MERGE_HEAD.
    if [ -z "$candidate_branch" ] || branch_forbids_build_skip "$candidate_branch" || ! is_valid_branch_name "$candidate_branch"; then
      skip_eligible=false
    fi
  else
    # Detached HEAD without verified candidate identity: fail closed and run build.
    skip_eligible=false
  fi

  # When candidate identity is supplied during a trial merge, require origin/<candidate> to match MERGE_HEAD.
  if [ "$skip_eligible" = true ] && [ -n "$mh" ] && [ -n "$candidate_branch" ]; then
    _cand_oid=$(git rev-parse -q --verify "refs/remotes/origin/${candidate_branch}^{commit}" 2>/dev/null || true)
    if [ "$_cand_oid" != "$mh" ]; then
      skip_eligible=false
    fi
  fi

  if [ "$skip_eligible" = true ] && [ -z "$(git ls-files --others --exclude-standard)" ]; then
    if [ -n "$mh" ]; then
      if is_docs_only_diff HEAD "$mh"; then
        run_build=false
      fi
    elif git diff --quiet HEAD && git diff --cached --quiet HEAD; then
      if git rev-parse -q --verify "origin/$default_branch^{commit}" >/dev/null 2>&1; then
        if is_docs_only_diff "origin/$default_branch" HEAD; then
          run_build=false
        fi
      fi
    fi
  fi
fi

verify_step local_gate sh -c "$local_gate_cmd"

if [ -n "$build_cmd" ]; then
  if [ "$run_build" = false ]; then
    echo "Skipped (docs-only): build"
  else
    verify_step build sh -c "$build_cmd"
  fi
fi
