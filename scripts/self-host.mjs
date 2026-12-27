#!/usr/bin/env node
// Pinned trusted self-host launcher for ai-workflow.
// Zero external dependencies.
//
// Security invariants:
//   1. Governance runtime (scripts/self-host.mjs, core/handshake.sh,
//      core/config-loader.mjs, core/verify-local-ci.sh, and companion modules)
//      is ALWAYS extracted from an explicit owner-approved full Git commit OID
//      (--pin <64-hex|40-hex>), never from a mutable branch, tag, HEAD, or
//      candidate working tree.
//   2. Host policy (workflow.config.json) is ALWAYS read from the trusted base
//      Git ref (--base, default origin/main -> refs/remotes/origin/main) using
//      the pinned config-loader.mjs.
//   3. No files are copied or vendored into the host repository; extraction uses
//      a private 0700 temporary directory deleted on exit (including SIGINT/SIGTERM).
//   4. Gate execution ALWAYS runs inside a disposable clone with `origin` removed,
//      write credentials/tokens/Git/NPM configs/NODE_OPTIONS/NODE_PATH stripped,
//      and a fresh empty HOME. (Not an OS sandbox: see docs/self-host.md.)
//   5. Zero automatic pin promotion: mismatches fail closed.

import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const GIT_OID_RE = /^(?:[0-9a-f]{64}|[0-9a-f]{40})$/;
const GIT_REPO_ENV_VARS = Object.freeze([
  'GIT_DIR',
  'GIT_WORK_TREE',
  'GIT_COMMON_DIR',
  'GIT_INDEX_FILE',
  'GIT_OBJECT_DIRECTORY',
  'GIT_ALTERNATE_OBJECT_DIRECTORIES',
  'GIT_PREFIX',
]);

const RUNTIME_REQUIRED_FILES = Object.freeze([
  'package.json',
  'bin/cli.mjs',
  'scripts/self-host.mjs',
  'core/handshake.sh',
  'core/config-loader.mjs',
  'core/verify-local-ci.sh',
]);

const RUNTIME_COMPANION_FILES = Object.freeze([
  'core/review-route.mjs',
  'core/review-carryover.mjs',
  'core/order-priority.mjs',
  'core/decision-lookup.mjs',
  'core/delivery-skills.mjs',
  'core/sync-agent-skills.mjs',
  'core/setup-labels.mjs',
  'core/order-dashboard.mjs',
]);

const SELF_VENDOR_MARKERS = Object.freeze([
  '.collab/ai-workflow.lock.json',
  'scripts/collab/handshake.sh',
  'ops/agent-skills/registry.json',
]);

const SECRET_ENV_NAME_RE = /(?:TOKEN|SECRET|PASSWORD|PASSWD|PRIVATE_KEY|API_KEY|ACCESS_KEY|CREDENTIAL|SUBSCRIPTION_KEY|AUTH_SOCK)/i;
const CREDENTIAL_ENV_PREFIXES = Object.freeze([
  'GH_',
  'GITHUB_',
  'GIT_CONFIG_',
  'NPM_CONFIG_',
  'AZURE_',
  'AWS_',
  'GOOGLE_',
  'CLOUDSDK_',
  'DOCKER_',
  'HS_',
]);
const CREDENTIAL_EXACT_VARS = new Set([
  'GIT_ASKPASS',
  'SSH_ASKPASS',
  'SSH_AUTH_SOCK',
  'NPM_TOKEN',
  'NODE_AUTH_TOKEN',
  'NODE_OPTIONS',
  'NODE_PATH',
  'BASH_ENV',
  'ENV',
  'SHELLOPTS',
]);

export function cleanGitEnv(baseEnv = process.env) {
  const env = { ...baseEnv };
  for (const key of GIT_REPO_ENV_VARS) delete env[key];
  delete env.NODE_OPTIONS;
  delete env.NODE_PATH;
  return env;
}

export function buildIsolatedCandidateEnv(baseEnv = process.env, isolatedHome, isolatedTmp) {
  const out = {};
  const allowExact = new Set(['PATH', 'LANG', 'LC_ALL', 'LC_CTYPE', 'TERM', 'SHELL', 'USER', 'LOGNAME', 'TZ']);
  for (const [key, val] of Object.entries(baseEnv)) {
    if (val === undefined) continue;
    if (!allowExact.has(key)) continue;
    if (CREDENTIAL_EXACT_VARS.has(key)) continue;
    if (SECRET_ENV_NAME_RE.test(key)) continue;
    if (CREDENTIAL_ENV_PREFIXES.some((p) => key.startsWith(p))) continue;
    out[key] = val;
  }
  out.HOME = isolatedHome;
  out.TMPDIR = isolatedTmp;
  out.GIT_CONFIG_NOSYSTEM = '1';
  out.GIT_TERMINAL_PROMPT = '0';
  out.LANG = out.LANG || 'C.UTF-8';
  return out;
}

export function validatePinOid(pin, label = '--pin') {
  if (typeof pin !== 'string' || !pin.trim()) {
    throw new Error(`${label} requires an explicit owner-approved full commit SHA (40-hex or 64-hex)`);
  }
  if (!GIT_OID_RE.test(pin)) {
    throw new Error(
      `Invalid ${label} "${pin}": must be an exact full commit OID (64-hex SHA-256 or 40-hex SHA-1), not a mutable branch, tag, or HEAD`,
    );
  }
  return pin;
}

function validateRefName(ref, label = '--base') {
  if (typeof ref !== 'string' || !ref.trim() || ref.startsWith('-') || /[\s\0]/.test(ref)) {
    throw new Error(`Invalid ${label} ref: ${String(ref)}`);
  }
  return ref;
}

function resolveCommit(repoDir, ref, label = 'ref') {
  const env = cleanGitEnv();
  // Prefer refs/remotes/<name> for remote-tracking refs like origin/main so a local tag cannot shadow them ([5-N4]).
  const candidates = (label === '--base' && ref.startsWith('origin/'))
    ? [`refs/remotes/${ref}^{commit}`, `${ref}^{commit}`]
    : [`${ref}^{commit}`];
  let lastErr = 'ref not found';
  for (const expr of candidates) {
    const res = spawnSync('git', ['-C', repoDir, 'rev-parse', '--verify', expr], {
      encoding: 'utf8',
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    if (res.status === 0) {
      const sha = (res.stdout || '').trim();
      if (!GIT_OID_RE.test(sha)) {
        throw new Error(`Resolved ${label} "${ref}" is not a valid Git OID: ${sha}`);
      }
      return sha;
    }
    lastErr = (res.stderr || '').trim() || lastErr;
  }
  throw new Error(`Unable to resolve ${label} "${ref}" in ${repoDir}: ${lastErr}`);
}

function assertRegularBlob(repoDir, commit, relPath, label = 'file') {
  const env = cleanGitEnv();
  const res = spawnSync('git', ['-C', repoDir, 'ls-tree', commit, '--', relPath], {
    encoding: 'utf8',
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  if (res.status !== 0) {
    throw new Error(`Failed to inspect ${label} "${relPath}" at ${commit}`);
  }
  const line = (res.stdout || '').trim();
  if (!line) {
    throw new Error(`Missing required ${label} "${relPath}" at ${commit}`);
  }
  if (!line.startsWith('100644 blob ') && !line.startsWith('100755 blob ')) {
    throw new Error(`Refusing non-regular ${label} "${relPath}" at ${commit} (symlinks/submodules forbidden): ${line}`);
  }
  return line.startsWith('100755 blob ');
}

function extractBlobToFile(repoDir, commit, relPath, dstAbs) {
  const isExec = assertRegularBlob(repoDir, commit, relPath, 'runtime file');
  const env = cleanGitEnv();
  const buf = execFileSync('git', ['-C', repoDir, 'show', `${commit}:${relPath}`], {
    env,
    maxBuffer: 32 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  fs.mkdirSync(path.dirname(dstAbs), { recursive: true });
  fs.writeFileSync(dstAbs, buf);
  fs.chmodSync(dstAbs, isExec || relPath.endsWith('.sh') ? 0o755 : 0o644);
}

function withSignalCleanup(dirs, fn) {
  const cleanup = () => {
    for (const d of dirs) {
      try { fs.rmSync(d, { recursive: true, force: true }); } catch { /* ignore */ }
    }
  };
  const onSig = (sig) => {
    cleanup();
    process.exit(sig === 'SIGINT' ? 130 : 143);
  };
  process.on('SIGINT', onSig);
  process.on('SIGTERM', onSig);
  try {
    return fn();
  } finally {
    process.off('SIGINT', onSig);
    process.off('SIGTERM', onSig);
    cleanup();
  }
}

export function extractPinnedRuntime(runtimeRepo, pinOid) {
  const validPin = validatePinOid(pinOid);
  const resolved = resolveCommit(runtimeRepo, validPin, '--pin');
  if (resolved !== validPin) {
    throw new Error(`Pin mismatch: expected ${validPin}, resolved ${resolved}`);
  }

  const tmpDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ai-workflow-self-host-')));
  fs.chmodSync(tmpDir, 0o700);
  try {
    for (const rel of RUNTIME_REQUIRED_FILES) {
      extractBlobToFile(runtimeRepo, validPin, rel, path.join(tmpDir, path.basename(rel)));
    }
    for (const rel of RUNTIME_COMPANION_FILES) {
      const check = spawnSync('git', ['-C', runtimeRepo, 'ls-tree', validPin, '--', rel], {
        encoding: 'utf8',
        env: cleanGitEnv(),
        stdio: ['ignore', 'pipe', 'ignore'],
      });
      if (check.status === 0 && (check.stdout || '').trim()) {
        extractBlobToFile(runtimeRepo, validPin, rel, path.join(tmpDir, path.basename(rel)));
      }
    }
    return {
      runtimeDir: tmpDir,
      runtimeCommit: validPin,
      loaderPath: path.join(tmpDir, 'config-loader.mjs'),
      handshakePath: path.join(tmpDir, 'handshake.sh'),
      verifyScriptPath: path.join(tmpDir, 'verify-local-ci.sh'),
      cleanup: () => fs.rmSync(tmpDir, { recursive: true, force: true }),
    };
  } catch (err) {
    fs.rmSync(tmpDir, { recursive: true, force: true });
    throw err;
  }
}

function readPolicyFromBase(cwd, baseCommit, loaderPath) {
  assertRegularBlob(cwd, baseCommit, 'workflow.config.json', 'host policy');
  const env = cleanGitEnv();
  const res = spawnSync(process.execPath, [loaderPath, '--git-ref', baseCommit, '--require-exists', 'json'], {
    cwd,
    encoding: 'utf8',
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  if (res.status !== 0) {
    const detail = (res.stderr || res.stdout || '').trim() || 'config validation failed';
    throw new Error(`Invalid host policy workflow.config.json at ${baseCommit}: ${detail}`);
  }
  const policy = JSON.parse(res.stdout);
  if (!policy || typeof policy !== 'object' || policy.schemaVersion !== 1) {
    throw new Error(`Unsupported host policy schemaVersion at ${baseCommit}`);
  }
  return policy;
}

function checkNoSelfVendoring(cwd) {
  const found = [];
  for (const rel of SELF_VENDOR_MARKERS) {
    if (fs.existsSync(path.join(cwd, rel))) found.push(rel);
  }
  if (found.length > 0) {
    throw new Error(`Self-vendoring artifacts detected in ${cwd}: ${found.join(', ')}`);
  }
}

export function verifySelfHostPin({
  cwd = process.cwd(),
  runtimeRepo = null,
  pin = null,
  expectPin = null,
  base = 'origin/main',
} = {}) {
  const hostDir = path.resolve(cwd);
  const rtRepo = path.resolve(runtimeRepo ?? hostDir);
  const validPin = validatePinOid(pin);
  if (expectPin !== null) {
    const validExpect = validatePinOid(expectPin, '--expect-pin');
    if (validPin !== validExpect) {
      throw new Error(`Pin mismatch: --pin "${validPin}" does not match --expect-pin "${validExpect}"`);
    }
  }
  const validBase = validateRefName(base);
  const baseCommit = resolveCommit(hostDir, validBase, '--base');
  checkNoSelfVendoring(hostDir);

  const rt = extractPinnedRuntime(rtRepo, validPin);
  return withSignalCleanup([rt.runtimeDir], () => {
    const policy = readPolicyFromBase(hostDir, baseCommit, rt.loaderPath);
    const localGateCommand = policy.ci?.localGateCommand || null;
    if (!localGateCommand) {
      throw new Error(`Host policy at ${baseCommit} is missing ci.localGateCommand`);
    }
    return {
      ok: true,
      mode: 'verify-pin',
      runtimeRepo: rtRepo,
      runtimeCommit: rt.runtimeCommit,
      baseRef: validBase,
      baseCommit,
      defaultBranch: policy.branches?.default || 'main',
      localGateCommand,
      protectedPathsCount: Array.isArray(policy.paths?.protected) ? policy.paths.protected.length : 0,
      trustRootCount: Array.isArray(policy.paths?.trustRoot) ? policy.paths.trustRoot.length : 0,
    };
  });
}

export function runPinnedHandshake({
  cwd = process.cwd(),
  runtimeRepo = null,
  pin = null,
  expectPin = null,
  base = 'origin/main',
  args = [],
} = {}) {
  if (!Array.isArray(args) || args.length === 0) {
    throw new Error('run requires handshake arguments after `--`');
  }
  const hostDir = path.resolve(cwd);
  const rtRepo = path.resolve(runtimeRepo ?? hostDir);
  const validPin = validatePinOid(pin);
  if (expectPin !== null) {
    const validExpect = validatePinOid(expectPin, '--expect-pin');
    if (validPin !== validExpect) {
      throw new Error(`Pin mismatch: --pin "${validPin}" does not match --expect-pin "${validExpect}"`);
    }
  }
  const validBase = validateRefName(base);
  const baseCommit = resolveCommit(hostDir, validBase, '--base');
  checkNoSelfVendoring(hostDir);

  const rt = extractPinnedRuntime(rtRepo, validPin);
  return withSignalCleanup([rt.runtimeDir], () => {
    const policy = readPolicyFromBase(hostDir, baseCommit, rt.loaderPath);
    const env = cleanGitEnv(process.env);
    delete env.BASH_ENV;
    delete env.ENV;
    delete env.SHELLOPTS;
    // Unconditionally pin loader and policy ref to trusted commits; caller env cannot override.
    env.HS_CONFIG_LOADER = rt.loaderPath;
    env.HS_CONFIG_REF = baseCommit;
    env.HS_DEFAULT_BRANCH = policy.branches?.default || 'main';
    env.HS_SELF_HOST_PIN = rt.runtimeCommit;

    const res = spawnSync('sh', [rt.handshakePath, ...args], {
      cwd: hostDir,
      env,
      stdio: 'inherit',
    });
    return {
      ok: res.status === 0,
      status: res.status ?? 1,
      runtimeCommit: rt.runtimeCommit,
      baseCommit,
    };
  });
}

export function runPinnedGate({
  cwd = process.cwd(),
  runtimeRepo = null,
  pin = null,
  expectPin = null,
  base = 'origin/main',
  candidate = null,
} = {}) {
  const hostDir = path.resolve(cwd);
  const rtRepo = path.resolve(runtimeRepo ?? hostDir);
  const validPin = validatePinOid(pin);
  if (expectPin !== null) {
    const validExpect = validatePinOid(expectPin, '--expect-pin');
    if (validPin !== validExpect) {
      throw new Error(`Pin mismatch: --pin "${validPin}" does not match --expect-pin "${validExpect}"`);
    }
  }
  const validBase = validateRefName(base);
  const baseCommit = resolveCommit(hostDir, validBase, '--base');
  const checkoutCommit = candidate
    ? resolveCommit(hostDir, validateRefName(candidate, '--candidate'), '--candidate')
    : resolveCommit(hostDir, 'HEAD', 'HEAD');
  checkNoSelfVendoring(hostDir);

  const rt = extractPinnedRuntime(rtRepo, validPin);
  const isolatedRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ai-workflow-gate-env-')));
  const isolatedHome = path.join(isolatedRoot, 'home');
  const isolatedTmp = path.join(isolatedRoot, 'tmp');
  fs.mkdirSync(isolatedHome, { recursive: true, mode: 0o700 });
  fs.mkdirSync(isolatedTmp, { recursive: true, mode: 0o700 });
  fs.chmodSync(isolatedRoot, 0o700);

  return withSignalCleanup([rt.runtimeDir, isolatedRoot], () => {
    const policy = readPolicyFromBase(hostDir, baseCommit, rt.loaderPath);
    const localGateCommand = policy.ci?.localGateCommand;
    if (!localGateCommand || typeof localGateCommand !== 'string') {
      throw new Error(`Host policy at ${baseCommit} is missing ci.localGateCommand`);
    }

    // Always run candidate code inside a disposable clone with `origin` removed ([5-F1]).
    const tmpCloneDir = path.join(isolatedRoot, 'checkout');
    const cloneEnv = cleanGitEnv();
    const clone = spawnSync('git', ['clone', '--no-hardlinks', '--quiet', hostDir, tmpCloneDir], {
      env: cloneEnv,
      encoding: 'utf8',
    });
    if (clone.status !== 0) {
      throw new Error(`Failed to clone isolated gate checkout: ${(clone.stderr || '').trim()}`);
    }
    if (candidate) {
      execFileSync('git', ['-C', tmpCloneDir, 'checkout', '--detach', '--quiet', baseCommit], { env: cloneEnv });
      const merge = spawnSync('git', ['-C', tmpCloneDir, 'merge', '--no-commit', '--no-ff', checkoutCommit], {
        env: {
          ...cloneEnv,
          GIT_AUTHOR_NAME: 'ai-workflow-gate',
          GIT_AUTHOR_EMAIL: 'gate@local',
          GIT_COMMITTER_NAME: 'ai-workflow-gate',
          GIT_COMMITTER_EMAIL: 'gate@local',
        },
        encoding: 'utf8',
      });
      if (merge.status !== 0) {
        throw new Error(`Trial merge failed between base ${baseCommit} and candidate ${checkoutCommit}: ${(merge.stderr || merge.stdout || '').trim()}`);
      }
    } else {
      execFileSync('git', ['-C', tmpCloneDir, 'checkout', '--detach', '--quiet', checkoutCommit], { env: cloneEnv });
    }
    // Remove origin and reflogs so candidate code has no configured remote or clone-from path to push to.
    const rmRemote = spawnSync('git', ['-C', tmpCloneDir, 'remote', 'remove', 'origin'], { env: cloneEnv, encoding: 'utf8' });
    if (rmRemote.status !== 0) {
      throw new Error(`Failed to remove origin from disposable gate clone: ${(rmRemote.stderr || '').trim()}`);
    }
    fs.rmSync(path.join(tmpCloneDir, '.git', 'logs'), { recursive: true, force: true });

    const isolatedEnv = buildIsolatedCandidateEnv(process.env, isolatedHome, isolatedTmp);
    const res = spawnSync('sh', ['-c', localGateCommand], {
      cwd: tmpCloneDir,
      env: isolatedEnv,
      stdio: 'inherit',
    });
    return {
      ok: res.status === 0,
      status: res.status ?? 1,
      runtimeCommit: rt.runtimeCommit,
      baseCommit,
      candidateCommit: candidate ? checkoutCommit : null,
      localGateCommand,
    };
  });
}

function parseCliArgs(argv) {
  const args = [...argv];
  if (args.length === 0 || args[0] === '--help' || args[0] === '-h' || args[0] === 'help') {
    return { command: 'help', opts: {}, passthrough: [] };
  }
  const command = args.shift();
  if (!['verify-pin', 'run', 'gate'].includes(command)) {
    throw new Error(`Unknown command: ${command}. Expected verify-pin, run, or gate.`);
  }
  const opts = {
    cwd: process.cwd(),
    runtimeRepo: null,
    pin: process.env.SELF_HOST_PIN || null,
    expectPin: null,
    base: 'origin/main',
    candidate: null,
    json: false,
  };
  let passthrough = [];
  for (let i = 0; i < args.length; i += 1) {
    const a = args[i];
    if (a === '--') {
      passthrough = args.slice(i + 1);
      break;
    }
    if (a === '--help' || a === '-h') return { command: 'help', opts: {}, passthrough: [] };
    if (a === '--json') opts.json = true;
    else if (a === '--cwd' && args[i + 1]) { opts.cwd = args[i + 1]; i += 1; }
    else if (a === '--runtime-repo' && args[i + 1]) { opts.runtimeRepo = args[i + 1]; i += 1; }
    else if (a === '--pin' && args[i + 1]) { opts.pin = args[i + 1]; i += 1; }
    else if (a === '--expect-pin' && args[i + 1]) { opts.expectPin = args[i + 1]; i += 1; }
    else if (a === '--base' && args[i + 1]) { opts.base = args[i + 1]; i += 1; }
    else if (a === '--candidate' && args[i + 1]) { opts.candidate = args[i + 1]; i += 1; }
    else throw new Error(`Unknown or incomplete option: ${a}`);
  }
  return { command, opts, passthrough };
}

function formatHelp() {
  return `scripts/self-host.mjs — pinned trusted runtime launcher for ai-workflow

Usage:
  node scripts/self-host.mjs verify-pin --pin <full-oid> [options]
  node scripts/self-host.mjs run        --pin <full-oid> [options] -- <handshake args...>
  node scripts/self-host.mjs gate       --pin <full-oid> [options]

Options:
  --cwd <dir>            Target repository directory (default: cwd)
  --runtime-repo <dir>   Git repository containing the owner-approved runtime commit (default: --cwd)
  --pin <full-oid>       Owner-approved full commit OID (40-hex SHA-1 or 64-hex SHA-256; or $SELF_HOST_PIN)
  --expect-pin <oid>     Optional expected pin; fails closed if --pin differs
  --base <ref>           Trusted base ref for workflow.config.json (default: origin/main)
  --candidate <ref>      For gate: trial-merge candidate ref onto --base in a disposable clone
  --json                 Emit JSON output (verify-pin)
`;
}

const isEntrypoint = (() => {
  if (!process.argv[1]) return false;
  try {
    return import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href;
  } catch {
    return false;
  }
})();
if (isEntrypoint) {
  try {
    const { command, opts, passthrough } = parseCliArgs(process.argv.slice(2));
    if (command === 'help') {
      console.log(formatHelp().trimEnd());
    } else if (command === 'verify-pin') {
      const res = verifySelfHostPin(opts);
      if (opts.json) {
        console.log(JSON.stringify(res, null, 2));
      } else {
        console.log(`SELF_HOST_PIN_OK runtime=${res.runtimeCommit} base=${res.baseCommit} gate="${res.localGateCommand}" protected=${res.protectedPathsCount}`);
      }
    } else if (command === 'run') {
      const res = runPinnedHandshake({ ...opts, args: passthrough });
      process.exitCode = res.status;
    } else if (command === 'gate') {
      const res = runPinnedGate(opts);
      console.log(`TRUST_BOUNDARY: runtime=${res.runtimeCommit} policy_base=${res.baseCommit} candidate=${res.candidateCommit ?? 'HEAD'} gate="${res.localGateCommand}" candidate_env=isolated verdict=tests-only status=${res.status}`);
      process.exitCode = res.status;
    }
  } catch (err) {
    console.error(`SELF_HOST_ERROR: ${err instanceof Error ? err.message : String(err)}`);
    process.exitCode = 1;
  }
}
