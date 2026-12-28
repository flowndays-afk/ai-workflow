#!/bin/sh
# Generic trusted local trial-merge CI gate wrapper.
# Zero external dependencies; reads policy strictly from the trusted base Git ref via
# core/config-loader.mjs and delegates gate planning and evidence normalization to the
# trusted packages/verification/index.mjs module (+ sibling packages/contracts/index.mjs).
# Compact terminal output; detailed logs stay private and local (umask 077).
set -eu
umask 077

# Never let caller handshake/ledger/evidence env vars contaminate isolated test runs.
# Note: keep HS_TEST_ALL exported so host gates/builds honor full-suite selection ([9-F2]).
candidate_branch="${HS_CANDIDATE_BRANCH:-}"
expected_base_commit="${HS_BASE_COMMIT:-}"
expected_candidate_commit="${HS_CANDIDATE_COMMIT:-}"
runtime_commit_env="${HS_RUNTIME_COMMIT:-}"
isolated_env_flag="${HS_ISOLATED_ENV:-0}"
evidence_out="${HS_EVIDENCE_OUT:-}"
verifier_mod_env="${HS_VERIFICATION_MODULE:-}"
test_all_flag="${HS_TEST_ALL:-0}"
config_loader_env="${HS_CONFIG_LOADER:-}"
config_ref_env="${HS_CONFIG_REF:-}"
default_branch="${HS_DEFAULT_BRANCH:-main}"
unset HS_AGENT HS_ROLE HS_CLAIM HS_CI_MODE HS_CHECK_KIND HS_PHASE \
  HS_CANDIDATE_BRANCH HS_CANDIDATE_COMMIT HS_BASE_COMMIT HS_RUNTIME_COMMIT \
  HS_ISOLATED_ENV HS_EVIDENCE_OUT HS_VERIFICATION_MODULE \
  HS_CONFIG_LOADER HS_CONFIG_REF HS_LOCAL_GATE_CMD HS_LOCAL_BUILD_CMD \
  HS_DEFAULT_BRANCH WORK_ORDER_BRANCH PLAN_ID_BRANCH

logs=$(mktemp -d)
loader_tmp=""
verifier_tmp=""
work_tmp=""
ev_tmp_dir=""
cleanup() {
  for _d in "$loader_tmp" "$verifier_tmp" "$work_tmp" "$ev_tmp_dir"; do
    if [ -n "$_d" ]; then
      rm -rf "$_d" >/dev/null 2>&1 || true
    fi
  done
  loader_tmp=""
  verifier_tmp=""
  work_tmp=""
  ev_tmp_dir=""
}
trap 'cleanup' EXIT
echo "Logs $logs"

# Remove any stale pre-existing file at HS_EVIDENCE_OUT before any check can fail.
if [ -n "$evidence_out" ]; then
  if [ -L "$evidence_out" ] || [ -d "$evidence_out" ]; then
    echo "verify-local-ci failed: refusing to write evidence to symlink or directory ($evidence_out)" >&2
    exit 1
  fi
  rm -f "$evidence_out"
fi

command -v node >/dev/null 2>&1 || {
  echo "verify-local-ci failed: node is required" >&2
  exit 1
}

if [ -n "$config_ref_env" ]; then
  rule_ref="$config_ref_env"
elif GIT_NO_REPLACE_OBJECTS=1 git rev-parse -q --verify MERGE_HEAD >/dev/null 2>&1; then
  # During a trial merge, HEAD is the trusted base commit.
  rule_ref=HEAD
else
  rule_ref="origin/$default_branch"
fi

if ! GIT_NO_REPLACE_OBJECTS=1 git rev-parse -q --verify "${rule_ref}^{tree}" >/dev/null 2>&1; then
  echo "verify-local-ci failed: trusted ref unavailable ($rule_ref)" >&2
  exit 1
fi

base_commit=$(GIT_NO_REPLACE_OBJECTS=1 git rev-parse -q --verify "${rule_ref}^{commit}" 2>/dev/null || true)
if [ -z "$base_commit" ]; then
  echo "verify-local-ci failed: unable to resolve trusted base commit ($rule_ref)" >&2
  exit 1
fi
if [ -n "$expected_base_commit" ] && [ "$expected_base_commit" != "$base_commit" ]; then
  echo "verify-local-ci failed: trusted base commit mismatch" >&2
  exit 1
fi

extract_git_blob() {
  _egb_ref="$1"
  _egb_path="$2"
  _egb_dst="$3"
  _egb_ls=$(GIT_NO_REPLACE_OBJECTS=1 git ls-tree "$_egb_ref" -- "$_egb_path" 2>/dev/null || true)
  case "$_egb_ls" in
    '100644 blob '*|'100755 blob '*)
      if GIT_NO_REPLACE_OBJECTS=1 git show "$_egb_ref:$_egb_path" >"$_egb_dst" 2>/dev/null && [ -s "$_egb_dst" ]; then
        return 0
      fi
      return 1 ;;
    '') return 2 ;;
    *) return 3 ;;
  esac
}

extract_verification_pair() {
  _evp_ref="$1"
  _evp_dest_dir="$2"
  mkdir -p "$_evp_dest_dir/verification" "$_evp_dest_dir/contracts"
  chmod 700 "$_evp_dest_dir/verification" "$_evp_dest_dir/contracts"
  for _pair in \
    "scripts/collab/verification/index.mjs:scripts/collab/contracts/index.mjs" \
    "packages/verification/index.mjs:packages/contracts/index.mjs"
  do
    _v_rel="${_pair%%:*}"
    _c_rel="${_pair#*:}"
    _v_rc=0
    extract_git_blob "$_evp_ref" "$_v_rel" "$_evp_dest_dir/verification/index.mjs" || _v_rc=$?
    if [ "$_v_rc" -eq 2 ]; then
      continue
    fi
    if [ "$_v_rc" -ne 0 ]; then
      echo "verify-local-ci failed: refusing non-regular verification module on $_evp_ref ($_v_rel)" >&2
      return 1
    fi
    _c_rc=0
    extract_git_blob "$_evp_ref" "$_c_rel" "$_evp_dest_dir/contracts/index.mjs" || _c_rc=$?
    if [ "$_c_rc" -ne 0 ]; then
      echo "verify-local-ci failed: trusted contracts dependency unavailable on $_evp_ref ($_c_rel)" >&2
      return 1
    fi
    chmod 600 "$_evp_dest_dir/verification/index.mjs" "$_evp_dest_dir/contracts/index.mjs"
    return 0
  done
  echo "verify-local-ci failed: trusted verification module unavailable on $_evp_ref" >&2
  return 1
}

file_sha256() {
  env -u NODE_OPTIONS -u NODE_PATH node -e '
    const crypto = require("node:crypto");
    const fs = require("node:fs");
    const p = process.argv[1];
    const st = fs.lstatSync(p);
    if (st.isSymbolicLink() || !st.isFile()) process.exit(2);
    process.stdout.write(crypto.createHash("sha256").update(fs.readFileSync(p)).digest("hex"));
  ' "$1"
}

is_commit_oid() {
  case "$1" in
    ''|*[!0-9a-f]*) return 1 ;;
  esac
  _len=${#1}
  [ "$_len" -eq 64 ] || [ "$_len" -eq 40 ]
}

loader=""
if [ -n "$config_loader_env" ]; then
  if [ -f "$config_loader_env" ] && [ ! -L "$config_loader_env" ]; then
    loader="$config_loader_env"
  else
    echo "verify-local-ci failed: supplied config-loader.mjs is missing or a symlink" >&2
    exit 1
  fi
else
  loader_tmp=$(mktemp -d)
  chmod 700 "$loader_tmp"
  for cand in core/config-loader.mjs scripts/collab/config-loader.mjs .agents/skills/git-handshake/scripts/config-loader.mjs; do
    _rc=0
    extract_git_blob "$rule_ref" "$cand" "$loader_tmp/config-loader.mjs" || _rc=$?
    if [ "$_rc" -eq 0 ]; then
      chmod 600 "$loader_tmp/config-loader.mjs"
      loader="$loader_tmp/config-loader.mjs"
      break
    elif [ "$_rc" -eq 3 ]; then
      echo "verify-local-ci failed: refusing non-regular config-loader.mjs on $rule_ref ($cand)" >&2
      exit 1
    fi
  done
fi

if [ -z "$loader" ]; then
  echo "verify-local-ci failed: trusted config-loader.mjs unavailable on $rule_ref" >&2
  exit 1
fi

# Extract or validate verification/index.mjs together with its sibling contracts/index.mjs
# from the exact same layout (never mixed, never from the candidate working tree).
verifier_mod=""
contracts_mod=""
if [ -n "$verifier_mod_env" ]; then
  _vm_dir=$(dirname "$verifier_mod_env")
  _vm_root=$(dirname "$_vm_dir")
  _vm_base=$(basename "$verifier_mod_env")
  _vm_parent=$(basename "$_vm_dir")
  _contracts_dir="$_vm_root/contracts"
  _contracts_mod="$_contracts_dir/index.mjs"
  if [ "$_vm_base" != "index.mjs" ] || [ "$_vm_parent" != "verification" ] || \
     [ -L "$_vm_dir" ] || [ -L "$verifier_mod_env" ] || [ ! -f "$verifier_mod_env" ] || \
     [ -L "$_contracts_dir" ] || [ -L "$_contracts_mod" ] || [ ! -f "$_contracts_mod" ]; then
    echo "verify-local-ci failed: supplied verification module or sibling contracts module is invalid" >&2
    exit 1
  fi
  verifier_mod="$verifier_mod_env"
  contracts_mod="$_contracts_mod"
else
  verifier_tmp=$(mktemp -d)
  chmod 700 "$verifier_tmp"
  if ! extract_verification_pair "$rule_ref" "$verifier_tmp"; then
    exit 1
  fi
  verifier_mod="$verifier_tmp/verification/index.mjs"
  contracts_mod="$verifier_tmp/contracts/index.mjs"
fi

# Pin trusted module digests in shell variables before any candidate code executes ([9-F6]).
verifier_mod_sha256=$(file_sha256 "$verifier_mod") || {
  echo "verify-local-ci failed: unable to hash trusted verification module" >&2
  exit 1
}
contracts_mod_sha256=$(file_sha256 "$contracts_mod") || {
  echo "verify-local-ci failed: unable to hash trusted contracts dependency" >&2
  exit 1
}

work_tmp=$(mktemp -d)
chmod 700 "$work_tmp"

policy_json="$work_tmp/policy.json"
if ! env -u NODE_OPTIONS -u NODE_PATH GIT_NO_REPLACE_OBJECTS=1 node "$loader" --git-ref "$rule_ref" json >"$policy_json" 2>"$work_tmp/policy.err"; then
  cat "$work_tmp/policy.err" >&2 || true
  echo "verify-local-ci failed: unable to load trusted policy from $rule_ref" >&2
  exit 1
fi

cfg_get() {
  env -u NODE_OPTIONS -u NODE_PATH GIT_NO_REPLACE_OBJECTS=1 node "$loader" --git-ref "$rule_ref" get "$1" 2>/dev/null || true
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

head_commit=$(GIT_NO_REPLACE_OBJECTS=1 git rev-parse -q --verify "HEAD^{commit}" 2>/dev/null || true)
if [ -z "$head_commit" ]; then
  echo "verify-local-ci failed: unable to resolve HEAD commit" >&2
  exit 1
fi
mh=$(GIT_NO_REPLACE_OBJECTS=1 git rev-parse -q --verify "MERGE_HEAD^{commit}" 2>/dev/null || true)
if [ -n "$mh" ]; then
  candidate_commit="$mh"
  if [ -n "$expected_candidate_commit" ] && [ "$expected_candidate_commit" != "$mh" ]; then
    echo "verify-local-ci failed: candidate commit mismatch" >&2
    exit 1
  fi
elif [ -n "$expected_candidate_commit" ]; then
  if ! is_commit_oid "$expected_candidate_commit"; then
    echo "verify-local-ci failed: candidate commit mismatch" >&2
    exit 1
  fi
  if [ "$expected_candidate_commit" = "$head_commit" ]; then
    candidate_commit="$head_commit"
  elif [ "$head_commit" = "$base_commit" ] && GIT_NO_REPLACE_OBJECTS=1 git merge-base --is-ancestor "$expected_candidate_commit" "$head_commit" 2>/dev/null; then
    # Trial merge reported "Already up to date" (candidate is already contained in trusted base).
    candidate_commit="$expected_candidate_commit"
  else
    echo "verify-local-ci failed: candidate commit mismatch" >&2
    exit 1
  fi
else
  candidate_commit="$head_commit"
fi

if [ -n "$runtime_commit_env" ]; then
  runtime_commit="$runtime_commit_env"
else
  runtime_commit="$base_commit"
fi

plan_input_json="$work_tmp/plan-input.json"
plan_json="$work_tmp/plan.json"

if ! env -u NODE_OPTIONS -u NODE_PATH node -e '
  const { spawnSync } = require("node:child_process");
  const fs = require("node:fs");
  const [
    outPath, policyPath, loaderPath, ruleRef, baseCommit, candidateCommit,
    defaultBranch, releaseBranch, localGateCmd, buildCmd, testAllFlag,
    candidateBranch, mh,
  ] = process.argv.slice(1);

  const policyRaw = JSON.parse(fs.readFileSync(policyPath, "utf8"));
  const docsOnly = Array.isArray(policyRaw?.paths?.docsOnly) ? policyRaw.paths.docsOnly : [];
  const cleanNodeEnv = { ...process.env, GIT_NO_REPLACE_OBJECTS: "1" };
  delete cleanNodeEnv.NODE_OPTIONS;
  delete cleanNodeEnv.NODE_PATH;

  const gitRun = (args, opts = {}) => spawnSync("git", args, {
    env: cleanNodeEnv,
    encoding: opts.buffer ? undefined : "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });

  const curRes = gitRun(["branch", "--show-current"]);
  const currentBranch = curRes.status === 0 ? (curRes.stdout || "").replace(/\r?\n$/, "") : "";
  const isValidRef = (name) => (
    Boolean(name)
    && !name.startsWith("-")
    && !name.startsWith("refs/")
    && gitRun(["check-ref-format", "--branch", name]).status === 0
  );
  const branchForbidsSkip = (name) => {
    if (!name || name.startsWith("-")) return true;
    if (
      name.startsWith("hotfix/")
      || name.startsWith("refs/heads/hotfix/")
      || name.startsWith("origin/hotfix/")
      || name.startsWith("refs/remotes/origin/hotfix/")
    ) {
      return true;
    }
    if (releaseBranch) {
      if (
        name === releaseBranch
        || name === `refs/heads/${releaseBranch}`
        || name === `origin/${releaseBranch}`
        || name === `refs/remotes/origin/${releaseBranch}`
      ) {
        return true;
      }
    }
    return false;
  };

  const currentBranchValid = isValidRef(currentBranch);
  const candidateBranchValid = isValidRef(candidateBranch);

  let originCandidateCommit = null;
  if (mh && candidateBranch) {
    const oc = gitRun(["rev-parse", "-q", "--verify", `refs/remotes/origin/${candidateBranch}^{commit}`]);
    if (oc.status === 0) originCandidateCommit = (oc.stdout || "").trim() || null;
  }

  const untrackedRes = gitRun(["ls-files", "--others", "--exclude-standard"]);
  const hasUntrackedFiles = untrackedRes.status !== 0 || Boolean((untrackedRes.stdout || "").length);
  const diffUnstaged = gitRun(["diff", "--quiet", "HEAD"]).status !== 0;
  const diffStaged = gitRun(["diff", "--cached", "--quiet", "HEAD"]).status !== 0;
  const hasUncommittedChanges = diffUnstaged || diffStaged;

  // Only inspect and classify diff paths when a docs-only build skip is still possible ([9-F5]).
  let skipStillPossible = Boolean(buildCmd) && testAllFlag !== "1";
  if (skipStillPossible) {
    if (currentBranch) {
      if (branchForbidsSkip(currentBranch) || !currentBranchValid) skipStillPossible = false;
      if (candidateBranch && (candidateBranch !== currentBranch || branchForbidsSkip(candidateBranch) || !candidateBranchValid)) {
        skipStillPossible = false;
      }
    } else if (mh) {
      if (!candidateBranch || branchForbidsSkip(candidateBranch) || !candidateBranchValid) skipStillPossible = false;
    } else {
      skipStillPossible = false;
    }
    if (skipStillPossible && mh && candidateBranch) {
      if (!originCandidateCommit || originCandidateCommit !== mh) skipStillPossible = false;
    }
    if (skipStillPossible && (hasUntrackedFiles || (!mh && hasUncommittedChanges))) {
      skipStillPossible = false;
    }
  }

  let diffAvailable = false;
  const changedFiles = [];
  if (skipStillPossible) {
    let diffBase = "";
    let diffHead = "";
    if (mh) {
      diffBase = "HEAD";
      diffHead = mh;
    } else {
      const defRef = gitRun(["rev-parse", "-q", "--verify", `origin/${defaultBranch}^{commit}`]);
      if (defRef.status === 0) {
        diffBase = `origin/${defaultBranch}`;
        diffHead = "HEAD";
      }
    }

    if (diffBase && diffHead) {
      const mb = gitRun(["merge-base", diffBase, diffHead]);
      if (mb.status === 0 && (mb.stdout || "").trim()) {
        const start = mb.stdout.trim();
        const raw = gitRun(["-c", "core.quotePath=false", "diff", "-z", "--no-renames", "--name-status", start, diffHead], { buffer: true });
        if (raw.status === 0 && raw.stdout) {
          const text = raw.stdout.toString("utf8");
          if (text.length > 0) {
            const parts = text.split("\0");
            if (parts[parts.length - 1] === "") parts.pop();
            if (parts.length > 0 && parts.length % 2 === 0) {
              diffAvailable = true;
              let nonAdditive = false;
              const pairs = [];
              for (let i = 0; i < parts.length; i += 2) {
                const status = parts[i];
                const filePath = parts[i + 1];
                if (status !== "A" && status !== "M") {
                  changedFiles.push({ status, path: filePath, docsOnly: false });
                  nonAdditive = true;
                  break;
                }
                pairs.push([status, filePath]);
              }
              if (!nonAdditive) {
                // Stop classifying at the first non-docs path ([9-F5]).
                for (const [status, filePath] of pairs) {
                  const chk = spawnSync(process.execPath, [loaderPath, "--git-ref", ruleRef, "check-path", "docs-only", filePath], {
                    env: cleanNodeEnv,
                    stdio: ["ignore", "ignore", "ignore"],
                  });
                  const docsMatch = chk.status === 0;
                  changedFiles.push({ status, path: filePath, docsOnly: docsMatch });
                  if (!docsMatch) break;
                }
              }
            }
          }
        }
      }
    }
  }

  const input = {
    baseCommit,
    candidateCommit,
    policy: {
      defaultBranch,
      releaseBranch: releaseBranch || null,
      localGateCommand: localGateCmd,
      buildCommand: buildCmd || null,
      docsOnly,
    },
    testAll: testAllFlag === "1",
    currentBranch,
    currentBranchValid,
    candidateBranch,
    candidateBranchValid,
    mergeHeadCommit: mh || null,
    originCandidateCommit,
    hasUntrackedFiles,
    hasUncommittedChanges,
    diffAvailable,
    changedFiles,
  };
  fs.writeFileSync(outPath, JSON.stringify(input), { mode: 0o600 });
' "$plan_input_json" "$policy_json" "$loader" "$rule_ref" "$base_commit" "$candidate_commit" \
  "$default_branch" "$release_branch" "$local_gate_cmd" "$build_cmd" "$test_all_flag" \
  "$candidate_branch" "$mh"; then
  echo "verify-local-ci failed: unable to collect verification plan input" >&2
  exit 1
fi

if ! env -u NODE_OPTIONS -u NODE_PATH node "$verifier_mod" plan --input "$plan_input_json" --format json >"$plan_json" 2>"$work_tmp/plan.err"; then
  cat "$work_tmp/plan.err" >&2 || true
  exit 1
fi

plan_file_sha256=$(file_sha256 "$plan_json") || {
  echo "verify-local-ci failed: unable to hash frozen verification plan" >&2
  exit 1
}

if ! env -u NODE_OPTIONS -u NODE_PATH node "$verifier_mod" plan --input "$plan_input_json" --format shell >"$work_tmp/plan.sh" 2>"$work_tmp/plan-sh.err"; then
  cat "$work_tmp/plan-sh.err" >&2 || true
  exit 1
fi
. "$work_tmp/plan.sh"

if [ "$PLAN_SUITE" = "full" ]; then
  echo "Suite full"
else
  echo "Suite standard"
fi

gate_status="skipped"
gate_exit="null"
build_status="skipped"
build_exit="null"
build_skip_reason="null"

_ev_cleanup_on_fail() {
  if [ -n "${_ev_stage:-}" ] && [ -f "$_ev_stage" ] && [ ! -L "$_ev_stage" ]; then
    rm -f "$_ev_stage" >/dev/null 2>&1 || true
  fi
  if [ -n "$evidence_out" ] && [ -f "$evidence_out" ] && [ ! -L "$evidence_out" ]; then
    rm -f "$evidence_out" >/dev/null 2>&1 || true
  fi
  if [ -n "$ev_tmp_dir" ]; then
    rm -rf "$ev_tmp_dir" >/dev/null 2>&1 || true
    ev_tmp_dir=""
  fi
}

emit_evidence_if_requested() {
  [ -n "$evidence_out" ] || return 0
  _ev_stage=""
  if [ -L "$evidence_out" ] || [ -d "$evidence_out" ]; then
    echo "verify-local-ci failed: refusing to write evidence to symlink or directory ($evidence_out)" >&2
    return 1
  fi
  if [ ! -f "$plan_json" ] || [ -L "$plan_json" ]; then
    echo "verify-local-ci failed: verification plan missing or symlinked before evidence emission" >&2
    _ev_cleanup_on_fail
    return 1
  fi
  _cur_plan_sha=$(file_sha256 "$plan_json" 2>/dev/null || true)
  if [ "$_cur_plan_sha" != "$plan_file_sha256" ]; then
    echo "verify-local-ci failed: verification plan was modified during execution" >&2
    _ev_cleanup_on_fail
    return 1
  fi

  # Re-extract both verification/index.mjs and contracts/index.mjs strictly from the
  # immutable base commit OID (with GIT_NO_REPLACE_OBJECTS=1) into a fresh private directory
  # after candidate code exits, and verify both match their pre-gate SHA-256 digests ([9-F6]).
  # Note: same-user OS sandboxing limits still apply (see docs/self-host.md).
  ev_tmp_dir=$(mktemp -d) || {
    echo "verify-local-ci failed: unable to create private evidence temp dir" >&2
    _ev_cleanup_on_fail
    return 1
  }
  chmod 700 "$ev_tmp_dir" || {
    echo "verify-local-ci failed: unable to secure private evidence temp dir" >&2
    _ev_cleanup_on_fail
    return 1
  }
  if ! extract_verification_pair "$base_commit" "$ev_tmp_dir"; then
    _ev_cleanup_on_fail
    return 1
  fi
  _recheck_ver_sha=$(file_sha256 "$ev_tmp_dir/verification/index.mjs" 2>/dev/null || true)
  if [ "$_recheck_ver_sha" != "$verifier_mod_sha256" ]; then
    echo "verify-local-ci failed: verification module integrity mismatch before evidence emission" >&2
    _ev_cleanup_on_fail
    return 1
  fi
  _recheck_con_sha=$(file_sha256 "$ev_tmp_dir/contracts/index.mjs" 2>/dev/null || true)
  if [ "$_recheck_con_sha" != "$contracts_mod_sha256" ]; then
    echo "verify-local-ci failed: contracts dependency integrity mismatch before evidence emission" >&2
    _ev_cleanup_on_fail
    return 1
  fi
  cp "$plan_json" "$ev_tmp_dir/plan.json" || {
    echo "verify-local-ci failed: unable to copy verification plan for evidence emission" >&2
    _ev_cleanup_on_fail
    return 1
  }
  chmod 600 "$ev_tmp_dir/plan.json" || {
    echo "verify-local-ci failed: unable to secure verification plan copy" >&2
    _ev_cleanup_on_fail
    return 1
  }
  _recheck_sha=$(file_sha256 "$ev_tmp_dir/plan.json" 2>/dev/null || true)
  if [ "$_recheck_sha" != "$plan_file_sha256" ]; then
    echo "verify-local-ci failed: verification plan copy mismatch before evidence emission" >&2
    _ev_cleanup_on_fail
    return 1
  fi

  _ev_in="$ev_tmp_dir/evidence-input.json"
  _ev_tmp="$ev_tmp_dir/evidence.json"
  _iso_bool=false
  [ "$isolated_env_flag" = "1" ] && _iso_bool=true
  if ! env -u NODE_OPTIONS -u NODE_PATH node -e '
    const fs = require("node:fs");
    const [outPath, planPath, runtimeCommit, isoStr, gateSt, gateExit, buildSt, buildExit, buildSkipReason, hasBuild] = process.argv.slice(1);
    const plan = JSON.parse(fs.readFileSync(planPath, "utf8"));
    const checks = [{
      name: "local_gate",
      kind: "local_gate",
      command: plan.localGateCommand,
      status: gateSt,
      exitCode: gateExit === "null" ? null : Number(gateExit),
      skipReason: null,
    }];
    if (hasBuild === "1") {
      checks.push({
        name: "build",
        kind: "build",
        command: plan.buildCommand,
        status: buildSt,
        exitCode: buildExit === "null" ? null : Number(buildExit),
        skipReason: buildSkipReason === "null" ? null : buildSkipReason,
      });
    }
    const recordedAt = new Date().toISOString().replace(/\.\d{3}Z$/, "Z");
    const payload = {
      plan,
      checks,
      runtimeCommit,
      isolatedEnv: isoStr === "true",
      recordedAt,
      expiresAt: null,
    };
    fs.writeFileSync(outPath, JSON.stringify(payload), { mode: 0o600 });
  ' "$_ev_in" "$ev_tmp_dir/plan.json" "$runtime_commit" "$_iso_bool" \
    "$gate_status" "$gate_exit" "$build_status" "$build_exit" "$build_skip_reason" "$PLAN_HAS_BUILD"; then
    _ev_cleanup_on_fail
    return 1
  fi
  if ! env -u NODE_OPTIONS -u NODE_PATH node "$ev_tmp_dir/verification/index.mjs" evidence --input "$_ev_in" >"$_ev_tmp"; then
    _ev_cleanup_on_fail
    return 1
  fi
  _ev_parent=$(dirname "$evidence_out")
  if ! mkdir -p "$_ev_parent"; then
    echo "verify-local-ci failed: unable to create evidence parent directory ($_ev_parent)" >&2
    _ev_cleanup_on_fail
    return 1
  fi
  _ev_stage="${evidence_out}.tmp.$$"
  if [ -L "$_ev_stage" ] || [ -d "$_ev_stage" ]; then
    echo "verify-local-ci failed: refusing symlink or directory staging path ($_ev_stage)" >&2
    _ev_cleanup_on_fail
    return 1
  fi
  if ! cp "$_ev_tmp" "$_ev_stage"; then
    echo "verify-local-ci failed: unable to stage evidence file ($_ev_stage)" >&2
    _ev_cleanup_on_fail
    return 1
  fi
  if ! chmod 600 "$_ev_stage"; then
    echo "verify-local-ci failed: unable to set permissions on staged evidence file ($_ev_stage)" >&2
    _ev_cleanup_on_fail
    return 1
  fi
  if ! mv -f "$_ev_stage" "$evidence_out"; then
    echo "verify-local-ci failed: unable to write evidence file ($evidence_out)" >&2
    _ev_cleanup_on_fail
    return 1
  fi
  rm -rf "$ev_tmp_dir" >/dev/null 2>&1 || true
  ev_tmp_dir=""
}

run_step() {
  _rs_name="$1"
  _rs_cmd="$2"
  _rs_log="$logs/${_rs_name}.log"
  if sh -c "$_rs_cmd" >"$_rs_log" 2>&1; then
    echo "$_rs_name OK"
    return 0
  else
    _rs_st=$?
    echo "$_rs_name failed ($_rs_st)" >&2
    grep -m1 -A12 -E 'FAIL |not ok |error TS|AssertionError|Failed to compile|^Error:' "$_rs_log" >&2 || tail -n 12 "$_rs_log" >&2
    return "$_rs_st"
  fi
}

# Parse all post-gate handling and explicit exits before any candidate code runs ([9-F7]).
{
  gate_rc=0
  run_step local_gate "$local_gate_cmd" || gate_rc=$?
  if [ "$gate_rc" -eq 0 ]; then
    gate_status="pass"
    gate_exit="0"
  else
    gate_status="fail"
    gate_exit="$gate_rc"
    if [ "$PLAN_HAS_BUILD" = "1" ]; then
      build_status="skipped"
      build_exit="null"
      if [ "$PLAN_RUN_BUILD" = "1" ]; then
        build_skip_reason="prior-step-failed"
      else
        build_skip_reason="docs-only"
      fi
    fi
    emit_evidence_if_requested || true
    exit "$gate_rc"
  fi

  if [ "$PLAN_HAS_BUILD" = "1" ]; then
    if [ "$PLAN_RUN_BUILD" = "0" ]; then
      echo "Skipped (docs-only): build"
      build_status="skipped"
      build_exit="null"
      build_skip_reason="docs-only"
    else
      build_rc=0
      run_step build "$build_cmd" || build_rc=$?
      if [ "$build_rc" -eq 0 ]; then
        build_status="pass"
        build_exit="0"
        build_skip_reason="null"
      else
        build_status="fail"
        build_exit="$build_rc"
        build_skip_reason="null"
        emit_evidence_if_requested || true
        exit "$build_rc"
      fi
    fi
  fi

  # Call plainly so set -e remains active inside emit_evidence_if_requested ([9-F8]).
  emit_evidence_if_requested
  exit 0
}
