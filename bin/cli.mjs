#!/usr/bin/env node
// Zero-dependency vendoring CLI for ai-workflow.
// Commands:
//   ai-workflow init   [options]   Scaffold config, templates, vendored files, and optional ledgers
//   ai-workflow sync   [options]   Vendor or verify ordinary-file scripts, skills, and lockfile
//   ai-workflow doctor       [options]   Read-only health check on a host repository
//   ai-workflow modules list [options]   Read-only module manifest & compatibility check
//
// Security invariant: vendored files are always ordinary files (never symlinks or git submodules)
// so trusted `git show origin/<default>:<path>` extraction always succeeds.

import { execFileSync, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  BASE_PROTECTED_PATHS,
  CONFIG_CANDIDATE_RELPATHS,
  CONFIG_DEFAULT_RELPATH,
  loadConfig,
  mergeConfig,
  validateConfigObject,
} from '../core/config-loader.mjs';
import { pointerContent, readFrontmatter, syncAgentSkills } from '../core/sync-agent-skills.mjs';
import { listModules } from '../packages/registry/index.mjs';

const PACKAGE_ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const LOCKFILE_RELPATH = '.collab/ai-workflow.lock.json';
const SCHEMA_RELPATH = '.collab/config.schema.json';
const SCRIPTS_DIR_RELPATH = 'scripts/collab';
const VALID_PRESETS = new Set(['minimal', 'node-ts', 'python', 'go']);
const SHA256_HEX_RE = /^[0-9a-f]{64}$/;
const GIT_OID_RE = /^(?:[0-9a-f]{64}|[0-9a-f]{40})$/;
const LOCKFILE_ALLOWED_KEY_SET = new Set([
  'schemaVersion',
  'packageVersion',
  'sourceCommit',
  'pin',
  'includeFactories',
  'sourceRoot',
  'scriptsDir',
  'userOwned',
  'managedFiles',
]);
const LOCKFILE_ENTRY_ALLOWED_KEY_SET = new Set(['sha256', 'executable']);

const COMPANION_SHELL_SCRIPTS = Object.freeze([
  'handshake.sh',
  'verify-local-ci.sh',
]);

const COMPANION_MJS_SCRIPTS = Object.freeze([
  'config-loader.mjs',
  'review-carryover.mjs',
  'review-route.mjs',
  'order-priority.mjs',
  'decision-lookup.mjs',
  'delivery-skills.mjs',
  'sync-agent-skills.mjs',
  'setup-labels.mjs',
  'order-dashboard.mjs',
]);

const CONTRACTS_PACKAGE_FILE = Object.freeze(['packages/contracts/index.mjs', 'contracts/index.mjs']);
const VERIFICATION_PACKAGE_FILE = Object.freeze(['packages/verification/index.mjs', 'verification/index.mjs']);
const HANDSHAKE_PACKAGE_FILE = Object.freeze(['packages/handshake/index.mjs', 'handshake/index.mjs']);
const ORDERS_PACKAGE_FILE = Object.freeze(['packages/orders/index.mjs', 'orders/index.mjs']);

const TEMPLATE_FILES = Object.freeze([
  ['templates/AGENTS.md', 'AGENTS.md'],
  ['templates/CLAUDE.md', 'CLAUDE.md'],
  ['templates/GEMINI.md', 'GEMINI.md'],
  ['templates/work-order.md', 'docs/work-order-template.md'],
]);

function isPlainObject(val) {
  return val !== null && typeof val === 'object' && !Array.isArray(val);
}

function readPackageVersion(sourceDir = PACKAGE_ROOT) {
  const pkgPath = path.join(sourceDir, 'package.json');
  if (fs.existsSync(pkgPath)) {
    const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
    if (typeof pkg.version === 'string' && pkg.version) return pkg.version;
  }
  return '0.0.0';
}

function sha256Buffer(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function toPosix(rel) {
  return rel.split(path.sep).join('/');
}

function isSafeRelativePath(rel) {
  if (typeof rel !== 'string' || !rel || rel.includes('\0')) return false;
  if (path.isAbsolute(rel) || /^[A-Za-z]:/.test(rel)) return false;
  const norm = path.posix.normalize(rel.replaceAll('\\', '/'));
  if (norm === '.' || norm === '..' || norm.startsWith('../') || norm.startsWith('/')) return false;
  return true;
}

function isNormalizedSafeRelativePath(rel) {
  if (!isSafeRelativePath(rel)) return false;
  if (rel.includes('\\') || rel.startsWith('./') || rel.endsWith('/') || rel.includes('//')) return false;
  return path.posix.normalize(rel) === rel;
}

function assertSafeRelativePath(rel, label = 'path') {
  if (!isSafeRelativePath(rel)) {
    throw new Error(`Unsafe ${label}: ${String(rel)}`);
  }
  return path.posix.normalize(rel.replaceAll('\\', '/'));
}

function lstatNoSymlinkAncestors(rootDir, relPath) {
  const parts = relPath.split('/');
  let cur = path.resolve(rootDir);
  for (let i = 0; i < parts.length; i += 1) {
    cur = path.join(cur, parts[i]);
    let lst;
    try {
      lst = fs.lstatSync(cur);
    } catch (err) {
      if (err && (err.code === 'ENOENT' || err.code === 'ENOTDIR')) {
        return { state: 'missing', path: parts.slice(0, i + 1).join('/') };
      }
      return { state: 'error', path: parts.slice(0, i + 1).join('/'), error: err?.message || String(err) };
    }
    if (lst.isSymbolicLink()) {
      return { state: 'symlink', path: parts.slice(0, i + 1).join('/') };
    }
    if (i < parts.length - 1 && !lst.isDirectory()) {
      return { state: 'not-directory', path: parts.slice(0, i + 1).join('/') };
    }
    if (i === parts.length - 1) {
      return { state: 'exists', lst, abs: cur };
    }
  }
  return { state: 'missing', path: relPath };
}

function assertNoSymlinkAncestors(rootDir, relPath) {
  const parts = relPath.split('/');
  let cur = path.resolve(rootDir);
  for (let i = 0; i < parts.length; i += 1) {
    cur = path.join(cur, parts[i]);
    let lst;
    try {
      lst = fs.lstatSync(cur);
    } catch {
      return;
    }
    if (lst.isSymbolicLink()) {
      const partial = parts.slice(0, i + 1).join('/');
      throw new Error(`Refusing to traverse or overwrite symlink: ${partial}`);
    }
  }
}

function findSymlinksInTree(rootDir, relDir) {
  const abs = path.join(rootDir, relDir);
  const found = [];
  let lst;
  try {
    lst = fs.lstatSync(abs);
  } catch {
    return found;
  }
  if (lst.isSymbolicLink()) {
    found.push(toPosix(relDir));
    return found;
  }
  if (!lst.isDirectory()) return found;
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir)) {
      if (entry === '.git' || entry === '__pycache__') continue;
      const p = path.join(dir, entry);
      const st = fs.lstatSync(p);
      if (st.isSymbolicLink()) {
        found.push(toPosix(path.relative(rootDir, p)));
      } else if (st.isDirectory()) {
        walk(p);
      }
    }
  };
  walk(abs);
  return found.sort();
}

function collectSourceFiles(sourceDir, relSubdir) {
  const absSub = path.join(sourceDir, relSubdir);
  const files = [];
  if (!fs.existsSync(absSub)) return files;
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir)) {
      if (entry === '__pycache__' || entry === '.DS_Store') continue;
      const full = path.join(dir, entry);
      const lst = fs.lstatSync(full);
      if (lst.isSymbolicLink()) {
        throw new Error(`Source contains forbidden symlink: ${toPosix(path.relative(sourceDir, full))}`);
      }
      if (lst.isDirectory()) walk(full);
      else if (lst.isFile()) {
        files.push({
          rel: toPosix(path.relative(absSub, full)),
          abs: full,
          executable: (lst.mode & 0o111) !== 0,
        });
      }
    }
  };
  walk(absSub);
  return files.sort((a, b) => a.rel.localeCompare(b.rel));
}

function validatePinRef(pin) {
  if (typeof pin !== 'string' || !pin.trim()) {
    throw new Error('--pin requires a non-empty Git ref or commit SHA');
  }
  if (pin.startsWith('-') || /[\s\0]/.test(pin)) {
    throw new Error(`Invalid --pin ref: ${pin}`);
  }
  return pin;
}

const GIT_REPO_ENV_VARS = Object.freeze([
  'GIT_DIR',
  'GIT_WORK_TREE',
  'GIT_COMMON_DIR',
  'GIT_INDEX_FILE',
  'GIT_OBJECT_DIRECTORY',
  'GIT_ALTERNATE_OBJECT_DIRECTORIES',
  'GIT_PREFIX',
]);

function cleanGitEnv(baseEnv = process.env) {
  const env = { ...baseEnv };
  for (const key of GIT_REPO_ENV_VARS) delete env[key];
  return env;
}

function resolveOwnGitTopLevel(dir, gitEnv = cleanGitEnv()) {
  const res = spawnSync('git', ['-C', dir, 'rev-parse', '--show-toplevel'], {
    encoding: 'utf8',
    env: gitEnv,
    stdio: ['ignore', 'pipe', 'ignore'],
  });
  if (res.status !== 0) return null;
  const top = (res.stdout || '').trim();
  if (!top) return null;
  try {
    return fs.realpathSync(top) === fs.realpathSync(dir) ? top : null;
  } catch {
    return path.resolve(top) === path.resolve(dir) ? top : null;
  }
}

function resolveSource({ source = null, pin = null } = {}) {
  const rawSource = path.resolve(source ?? PACKAGE_ROOT);
  if (!fs.existsSync(rawSource)) {
    throw new Error(`Source directory does not exist: ${rawSource}`);
  }
  const gitEnv = cleanGitEnv();

  if (pin !== null) {
    const validPin = validatePinRef(pin);
    let sourceCommit;
    try {
      sourceCommit = execFileSync('git', ['-C', rawSource, 'rev-parse', '--verify', `${validPin}^{commit}`], {
        encoding: 'utf8',
        env: gitEnv,
        stdio: ['ignore', 'pipe', 'pipe'],
      }).trim();
    } catch (err) {
      throw new Error(`Unable to resolve --pin "${validPin}" in ${rawSource}: ${err.stderr?.toString().trim() || err.message}`);
    }

    let showPrefix = '';
    try {
      showPrefix = execFileSync('git', ['-C', rawSource, 'rev-parse', '--show-prefix'], {
        encoding: 'utf8',
        env: gitEnv,
        stdio: ['ignore', 'pipe', 'pipe'],
      }).replace(/\r?\n$/, '');
    } catch (err) {
      throw new Error(`Unable to resolve source path prefix for --pin "${validPin}" in ${rawSource}: ${err.stderr?.toString().trim() || err.message}`);
    }

    const pkgTreePath = `${sourceCommit}:${showPrefix}package.json`;
    const pkgCheck = spawnSync('git', ['-C', rawSource, 'cat-file', '-e', pkgTreePath], {
      env: gitEnv,
      stdio: ['ignore', 'ignore', 'pipe'],
    });
    if (pkgCheck.status !== 0) {
      throw new Error(`Unable to resolve --pin "${validPin}" in ${rawSource}: ${showPrefix}package.json not found in commit ${sourceCommit}`);
    }

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-workflow-pin-'));
    try {
      const archive = spawnSync('git', ['-C', rawSource, 'archive', '--format=tar', sourceCommit], {
        env: gitEnv,
        maxBuffer: 128 * 1024 * 1024,
      });
      if (archive.status !== 0) {
        throw new Error(`git archive failed for ${sourceCommit}: ${(archive.stderr || '').toString().trim()}`);
      }
      const extract = spawnSync('tar', ['-xf', '-', '-C', tmpDir], {
        input: archive.stdout,
        maxBuffer: 16 * 1024 * 1024,
      });
      if (extract.status !== 0) {
        throw new Error(`tar extract failed: ${(extract.stderr || '').toString().trim()}`);
      }
      const symlinks = findSymlinksInTree(tmpDir, '.');
      if (symlinks.length > 0) {
        throw new Error(`Pinned snapshot contains forbidden symlinks: ${symlinks.join(', ')}`);
      }
      return {
        sourceDir: tmpDir,
        sourceCommit,
        pin: validPin,
        cleanup: () => fs.rmSync(tmpDir, { recursive: true, force: true }),
      };
    } catch (err) {
      fs.rmSync(tmpDir, { recursive: true, force: true });
      throw err;
    }
  }

  let sourceCommit = null;
  const ownGitTop = resolveOwnGitTopLevel(rawSource, gitEnv);
  if (ownGitTop) {
    try {
      sourceCommit = execFileSync('git', ['-C', ownGitTop, 'rev-parse', '--verify', 'HEAD'], {
        encoding: 'utf8',
        env: gitEnv,
        stdio: ['ignore', 'pipe', 'ignore'],
      }).trim() || null;
    } catch {
      sourceCommit = null;
    }
  }
  return {
    sourceDir: rawSource,
    sourceCommit,
    pin: null,
    cleanup: () => {},
  };
}

function readLockfileState(cwd) {
  const stat = lstatNoSymlinkAncestors(cwd, LOCKFILE_RELPATH);
  if (stat.state === 'missing') {
    return { state: 'missing', detail: `Missing lockfile: ${LOCKFILE_RELPATH}` };
  }
  if (stat.state === 'symlink') {
    return {
      state: 'symlink',
      detail: `Lockfile path or parent directory is a symlink (forbidden): ${LOCKFILE_RELPATH} (symlink: ${stat.path})`,
    };
  }
  if (stat.state === 'not-directory') {
    return { state: 'not-file', detail: `Lockfile parent path is not a directory: ${stat.path}` };
  }
  if (stat.state === 'error') {
    return { state: 'error', detail: `Unable to inspect lockfile ${LOCKFILE_RELPATH}: ${stat.error}` };
  }
  if (!stat.lst.isFile()) {
    return { state: 'not-file', detail: `Lockfile path is not a regular file: ${LOCKFILE_RELPATH}` };
  }
  let rawText;
  try {
    rawText = fs.readFileSync(stat.abs, 'utf8');
  } catch (err) {
    return { state: 'error', detail: `Unable to read lockfile ${LOCKFILE_RELPATH}: ${err?.message || String(err)}` };
  }
  let parsed;
  try {
    parsed = JSON.parse(rawText);
  } catch (err) {
    return { state: 'invalid-json', detail: `Invalid JSON in lockfile ${LOCKFILE_RELPATH}: ${err?.message || String(err)}` };
  }
  if (!isPlainObject(parsed)) {
    return { state: 'not-object', detail: `Invalid lockfile root in ${LOCKFILE_RELPATH} (expected JSON object)` };
  }
  return { state: 'ok', lock: parsed };
}

function readExistingLock(cwd) {
  const state = readLockfileState(cwd);
  return state.state === 'ok' ? state.lock : null;
}

function sourceUsesVerificationModules(sourceDir) {
  try {
    fs.lstatSync(path.join(sourceDir, 'packages/verification/index.mjs'));
    return true;
  } catch {
    // Check manifest and verify-local-ci.sh markers below.
  }
  const manifestPath = path.join(sourceDir, 'packages/registry/manifest.json');
  try {
    const lst = fs.lstatSync(manifestPath);
    if (lst.isFile() && !lst.isSymbolicLink()) {
      const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
      if (Array.isArray(manifest?.modules) && manifest.modules.some((m) => m && m.name === 'verification')) {
        return true;
      }
    }
  } catch {
    // Missing or unreadable manifest handled by modules list / doctor.
  }
  const verifyScript = path.join(sourceDir, 'core/verify-local-ci.sh');
  try {
    const lst = fs.lstatSync(verifyScript);
    if (lst.isFile() && !lst.isSymbolicLink()) {
      if (fs.readFileSync(verifyScript, 'utf8').includes('verification/index.mjs')) {
        return true;
      }
    }
  } catch {
    // Missing core/verify-local-ci.sh handled by buildManagedEntries.
  }
  return false;
}

function sourceUsesHandshakeModule(sourceDir) {
  try {
    fs.lstatSync(path.join(sourceDir, 'packages/handshake/index.mjs'));
    return true;
  } catch {
    // Check manifest and handshake.sh markers below.
  }
  const manifestPath = path.join(sourceDir, 'packages/registry/manifest.json');
  try {
    const lst = fs.lstatSync(manifestPath);
    if (lst.isFile() && !lst.isSymbolicLink()) {
      const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
      if (Array.isArray(manifest?.modules) && manifest.modules.some((m) => m && m.name === 'handshake')) {
        return true;
      }
    }
  } catch {
    // Missing or unreadable manifest handled by modules list / doctor.
  }
  const hsScript = path.join(sourceDir, 'core/handshake.sh');
  try {
    const lst = fs.lstatSync(hsScript);
    if (lst.isFile() && !lst.isSymbolicLink()) {
      if (fs.readFileSync(hsScript, 'utf8').includes('handshake/index.mjs')) {
        return true;
      }
    }
  } catch {
    // Missing core/handshake.sh handled by buildManagedEntries.
  }
  return false;
}

function sourceUsesOrdersModule(sourceDir) {
  try {
    fs.lstatSync(path.join(sourceDir, 'packages/orders/index.mjs'));
    return true;
  } catch {
    // Check manifest and handshake/order-priority markers below.
  }
  const manifestPath = path.join(sourceDir, 'packages/registry/manifest.json');
  try {
    const lst = fs.lstatSync(manifestPath);
    if (lst.isFile() && !lst.isSymbolicLink()) {
      const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
      if (Array.isArray(manifest?.modules) && manifest.modules.some((m) => m && m.name === 'orders')) {
        return true;
      }
    }
  } catch {
    // Missing or unreadable manifest handled by modules list / doctor.
  }
  for (const rel of ['core/handshake.sh', 'core/order-priority.mjs']) {
    const target = path.join(sourceDir, rel);
    try {
      const lst = fs.lstatSync(target);
      if (lst.isFile() && !lst.isSymbolicLink()) {
        if (fs.readFileSync(target, 'utf8').includes('orders/index.mjs')) {
          return true;
        }
      }
    } catch {
      // Missing core file handled by buildManagedEntries.
    }
  }
  return false;
}

function hostRequiresVerificationModules(rootDir, lockedFiles) {
  if (isPlainObject(lockedFiles)) {
    if (Object.prototype.hasOwnProperty.call(lockedFiles, `${SCRIPTS_DIR_RELPATH}/${VERIFICATION_PACKAGE_FILE[1]}`)) {
      return true;
    }
  }
  const verifyStat = lstatNoSymlinkAncestors(rootDir, `${SCRIPTS_DIR_RELPATH}/verify-local-ci.sh`);
  if (verifyStat.state === 'exists' && verifyStat.lst.isFile()) {
    try {
      if (fs.readFileSync(verifyStat.abs, 'utf8').includes('verification/index.mjs')) {
        return true;
      }
    } catch {
      // Unreadable script reported by integrity check.
    }
  }
  return false;
}

function hostRequiresHandshakeModule(rootDir, lockedFiles) {
  if (isPlainObject(lockedFiles)) {
    if (Object.prototype.hasOwnProperty.call(lockedFiles, `${SCRIPTS_DIR_RELPATH}/${HANDSHAKE_PACKAGE_FILE[1]}`)) {
      return true;
    }
  }
  const hsStat = lstatNoSymlinkAncestors(rootDir, `${SCRIPTS_DIR_RELPATH}/handshake.sh`);
  if (hsStat.state === 'exists' && hsStat.lst.isFile()) {
    try {
      if (fs.readFileSync(hsStat.abs, 'utf8').includes('handshake/index.mjs')) {
        return true;
      }
    } catch {
      // Unreadable script reported by integrity check.
    }
  }
  return false;
}

function hostRequiresOrdersModule(rootDir, lockedFiles) {
  if (isPlainObject(lockedFiles)) {
    if (Object.prototype.hasOwnProperty.call(lockedFiles, `${SCRIPTS_DIR_RELPATH}/${ORDERS_PACKAGE_FILE[1]}`)) {
      return true;
    }
  }
  for (const rel of ['handshake.sh', 'order-priority.mjs']) {
    const stat = lstatNoSymlinkAncestors(rootDir, `${SCRIPTS_DIR_RELPATH}/${rel}`);
    if (stat.state === 'exists' && stat.lst.isFile()) {
      try {
        if (fs.readFileSync(stat.abs, 'utf8').includes('orders/index.mjs')) {
          return true;
        }
      } catch {
        // Unreadable script reported by integrity check.
      }
    }
  }
  return false;
}

function getMandatoryManagedPaths({
  sourceRoot,
  includeFactories,
  includeVerificationModules = false,
  includeHandshakeModule = false,
  includeOrdersModule = false,
}) {
  const paths = [
    SCHEMA_RELPATH,
    ...COMPANION_SHELL_SCRIPTS.map((name) => `${SCRIPTS_DIR_RELPATH}/${name}`),
    ...COMPANION_MJS_SCRIPTS.map((name) => `${SCRIPTS_DIR_RELPATH}/${name}`),
    `${sourceRoot}/core/git-handshake/scripts/handshake.sh`,
    `${sourceRoot}/core/git-handshake/scripts/config-loader.mjs`,
  ];
  if (includeVerificationModules || includeHandshakeModule || includeOrdersModule) {
    paths.push(`${SCRIPTS_DIR_RELPATH}/${CONTRACTS_PACKAGE_FILE[1]}`);
  }
  if (includeVerificationModules) {
    paths.push(`${SCRIPTS_DIR_RELPATH}/${VERIFICATION_PACKAGE_FILE[1]}`);
  }
  if (includeHandshakeModule) {
    paths.push(`${SCRIPTS_DIR_RELPATH}/${HANDSHAKE_PACKAGE_FILE[1]}`);
  }
  if (includeOrdersModule) {
    paths.push(`${SCRIPTS_DIR_RELPATH}/${ORDERS_PACKAGE_FILE[1]}`);
  }
  if (includeFactories) {
    paths.push(
      `${sourceRoot}/factories/review-factory/scripts/scan.sh`,
      `${sourceRoot}/factories/review-factory/scripts/watch.sh`,
    );
  }
  return Array.from(new Set(paths)).sort();
}

const MANAGED_FACTORY_SKILL_NAMES = Object.freeze(['builder-factory', 'review-factory']);
const MANAGED_FACTORY_SKILL_NAME_SET = new Set(MANAGED_FACTORY_SKILL_NAMES);

function detectHostFactoryState(rootDir, sourceRoot) {
  const managedPaths = new Set(MANAGED_FACTORY_SKILL_NAMES.map((name) => `${sourceRoot}/factories/${name}`));
  let hasRegistryFactories = false;
  const regRel = `${sourceRoot}/registry.json`;
  const regStat = lstatNoSymlinkAncestors(rootDir, regRel);
  if (regStat.state === 'exists' && regStat.lst.isFile()) {
    try {
      const reg = JSON.parse(fs.readFileSync(regStat.abs, 'utf8'));
      const factorySkills = Array.isArray(reg?.skills)
        ? reg.skills.filter((s) => {
          if (!s || typeof s !== 'object') return false;
          if (typeof s.name === 'string' && MANAGED_FACTORY_SKILL_NAME_SET.has(s.name)) return true;
          if (typeof s.source === 'string') {
            for (const managedPath of managedPaths) {
              if (s.source === managedPath || s.source.startsWith(`${managedPath}/`)) return true;
            }
          }
          return false;
        })
        : [];
      const skeletonFactories = Array.isArray(reg?.skeletonRules?.factories)
        ? reg.skeletonRules.factories.filter((p) => {
          if (typeof p !== 'string') return false;
          for (const managedPath of managedPaths) {
            if (p === managedPath || p.startsWith(`${managedPath}/`)) return true;
          }
          return false;
        })
        : [];
      hasRegistryFactories = factorySkills.length > 0 || skeletonFactories.length > 0;
    } catch {
      // Malformed registry is reported by skills.sync.
    }
  }

  let hasFactoriesDir = false;
  for (const name of MANAGED_FACTORY_SKILL_NAMES) {
    const dirStat = lstatNoSymlinkAncestors(rootDir, `${sourceRoot}/factories/${name}`);
    if (dirStat.state === 'symlink') {
      hasFactoriesDir = true;
      break;
    }
    if (dirStat.state === 'exists') {
      if (dirStat.lst.isDirectory()) {
        try {
          if (fs.readdirSync(dirStat.abs).length > 0) {
            hasFactoriesDir = true;
            break;
          }
        } catch {
          hasFactoriesDir = true;
          break;
        }
      } else {
        hasFactoriesDir = true;
        break;
      }
    }
  }

  return { hasRegistryFactories, hasFactoriesDir, present: hasRegistryFactories || hasFactoriesDir };
}

function validateLockfileIntegrity({
  rootDir,
  lock,
  expectedEntries = null,
  expectedUserOwned = null,
  expectedPackageVersion = null,
  expectedSourceCommit = null,
  expectedPin = null,
  hasExplicitPin = false,
  pinResolveError = null,
  expectedSourceRoot = null,
  requestedWithFactories = undefined,
  enforceExpectedSet = false,
}) {
  const schemaProblems = [];
  const integrityProblems = [];
  const versionMismatches = [];

  for (const key of Object.keys(lock)) {
    if (!LOCKFILE_ALLOWED_KEY_SET.has(key)) {
      schemaProblems.push(`Unexpected lockfile field: ${key}`);
    }
  }

  if (lock.schemaVersion !== 1) {
    schemaProblems.push(`Unsupported lockfile schemaVersion: ${String(lock.schemaVersion)}`);
  }

  const validPackageVersion = typeof lock.packageVersion === 'string' && lock.packageVersion.trim().length > 0;
  if (!validPackageVersion) {
    schemaProblems.push(`Invalid or missing lockfile packageVersion: ${String(lock.packageVersion)}`);
  }

  const validSourceCommit = lock.sourceCommit === null
    || (typeof lock.sourceCommit === 'string' && GIT_OID_RE.test(lock.sourceCommit));
  if (!validSourceCommit) {
    schemaProblems.push(`Invalid lockfile sourceCommit: ${String(lock.sourceCommit)}`);
  }

  const validPin = lock.pin === null
    || (typeof lock.pin === 'string' && lock.pin.trim().length > 0 && !lock.pin.startsWith('-') && !/[\s\0]/.test(lock.pin));
  if (!validPin) {
    schemaProblems.push(`Invalid lockfile pin: ${String(lock.pin)}`);
  }

  const validIncludeFactories = typeof lock.includeFactories === 'boolean';
  if (!validIncludeFactories) {
    schemaProblems.push(`Invalid or missing lockfile includeFactories (expected boolean)`);
  }

  const validSourceRoot = typeof lock.sourceRoot === 'string' && isNormalizedSafeRelativePath(lock.sourceRoot);
  if (!validSourceRoot) {
    schemaProblems.push(`Invalid or missing lockfile sourceRoot: ${String(lock.sourceRoot)}`);
  }

  if (lock.scriptsDir !== SCRIPTS_DIR_RELPATH) {
    schemaProblems.push(`Invalid lockfile scriptsDir: ${String(lock.scriptsDir)} (expected "${SCRIPTS_DIR_RELPATH}")`);
  }

  const lockedUserOwnedSet = new Set();
  const validUserOwned = Array.isArray(lock.userOwned);
  if (!validUserOwned) {
    schemaProblems.push(`Invalid or missing lockfile userOwned array`);
  } else {
    for (const item of lock.userOwned) {
      if (typeof item !== 'string' || !isNormalizedSafeRelativePath(item)) {
        schemaProblems.push(`Unsafe path in lockfile userOwned: ${String(item)}`);
      } else if (lockedUserOwnedSet.has(item)) {
        schemaProblems.push(`Duplicate path in lockfile userOwned: ${item}`);
      } else {
        lockedUserOwnedSet.add(item);
      }
    }
  }

  let hasVersionMismatch = false;
  let hasSourceCommitMismatch = false;
  if (enforceExpectedSet) {
    if (expectedPackageVersion !== null && validPackageVersion && lock.packageVersion !== expectedPackageVersion) {
      hasVersionMismatch = true;
      versionMismatches.push(
        `Version mismatch: lockfile packageVersion "${lock.packageVersion}" does not match selected source "${expectedPackageVersion}"`,
      );
    }
    if (validSourceCommit) {
      const bothCommitsKnown = lock.sourceCommit !== null && expectedSourceCommit !== null;
      const pinnedMissingCommit = validPin && lock.pin !== null && expectedSourceCommit !== null && lock.sourceCommit === null;
      const shouldCompareCommit = bothCommitsKnown || pinnedMissingCommit || hasExplicitPin;
      if (shouldCompareCommit && lock.sourceCommit !== expectedSourceCommit) {
        hasSourceCommitMismatch = true;
        versionMismatches.push(
          `Source commit mismatch: lockfile sourceCommit "${String(lock.sourceCommit)}" does not match selected source "${String(expectedSourceCommit)}"`,
        );
      }
    }
    if (pinResolveError) {
      versionMismatches.push(`Pin mismatch: ${pinResolveError}`);
    } else if (validPin && hasExplicitPin && lock.pin !== expectedPin) {
      versionMismatches.push(
        `Pin mismatch: lockfile pin "${String(lock.pin)}" does not match requested --pin "${String(expectedPin)}"`,
      );
    }
  }
  const hasContentVersionDiff = hasVersionMismatch || hasSourceCommitMismatch || Boolean(pinResolveError);

  const hasSourceRootMismatch = expectedSourceRoot !== null && validSourceRoot && lock.sourceRoot !== expectedSourceRoot;
  if (hasSourceRootMismatch) {
    integrityProblems.push(
      `Source root mismatch: lockfile sourceRoot "${lock.sourceRoot}" does not match config "${expectedSourceRoot}"`,
    );
  }
  const hasFactoryMismatch = typeof requestedWithFactories === 'boolean'
    && validIncludeFactories
    && lock.includeFactories !== requestedWithFactories;
  if (hasFactoryMismatch) {
    integrityProblems.push(
      `Factory selection mismatch: lockfile includeFactories=${lock.includeFactories} does not match requested includeFactories=${requestedWithFactories}`,
    );
  }

  if (validIncludeFactories && validSourceRoot) {
    const factoryState = detectHostFactoryState(rootDir, lock.sourceRoot);
    if (!lock.includeFactories && factoryState.present) {
      const reasons = [];
      if (factoryState.hasRegistryFactories) reasons.push('registry entries');
      if (factoryState.hasFactoriesDir) reasons.push(`${lock.sourceRoot}/factories`);
      integrityProblems.push(
        `Factory inventory mismatch: lockfile has includeFactories=false but host still contains factory skills (${reasons.join(', ')})`,
      );
    } else if (lock.includeFactories && !factoryState.present) {
      integrityProblems.push(
        `Factory inventory mismatch: lockfile has includeFactories=true but host has no registered factory skills or ${lock.sourceRoot}/factories directory`,
      );
    }
  }

  const hasConfigMismatch = hasSourceRootMismatch || hasFactoryMismatch;

  const userOwnedSet = new Set(lockedUserOwnedSet);
  if (Array.isArray(expectedUserOwned)) {
    for (const rel of expectedUserOwned) {
      if (isNormalizedSafeRelativePath(rel)) userOwnedSet.add(rel);
    }
    if (validUserOwned && !hasContentVersionDiff && !hasSourceRootMismatch) {
      const expectedUserOwnedSet = new Set(expectedUserOwned);
      for (const rel of expectedUserOwnedSet) {
        if (!lockedUserOwnedSet.has(rel)) {
          schemaProblems.push(`Missing userOwned entry in lockfile: ${rel}`);
        }
      }
      for (const rel of lockedUserOwnedSet) {
        if (!expectedUserOwnedSet.has(rel)) {
          schemaProblems.push(`Unexpected userOwned entry in lockfile: ${rel}`);
        }
      }
    }
  }

  const lockedFiles = lock.managedFiles;
  if (!isPlainObject(lockedFiles)) {
    schemaProblems.push(`Lockfile ${LOCKFILE_RELPATH} missing managedFiles map`);
  } else {
    const lockedEntries = Object.entries(lockedFiles);
    if (lockedEntries.length === 0) {
      schemaProblems.push(`Lockfile ${LOCKFILE_RELPATH} managedFiles map is empty`);
    } else {
      const lockedMap = new Map();
      for (const [relPath, meta] of lockedEntries) {
        if (!isNormalizedSafeRelativePath(relPath)) {
          integrityProblems.push(`Unsafe path in lockfile: ${relPath}`);
          continue;
        }
        if (userOwnedSet.has(relPath)) {
          integrityProblems.push(`User-owned file must not appear in lockfile managedFiles: ${relPath}`);
          continue;
        }

        let shaValid = false;
        let execValid = false;
        if (!isPlainObject(meta)) {
          integrityProblems.push(`Invalid lockfile entry for ${relPath} (expected object)`);
        } else {
          for (const key of Object.keys(meta)) {
            if (!LOCKFILE_ENTRY_ALLOWED_KEY_SET.has(key)) {
              integrityProblems.push(`Unexpected field "${key}" in lockfile entry for ${relPath}`);
            }
          }
          if (typeof meta.sha256 === 'string' && SHA256_HEX_RE.test(meta.sha256)) {
            shaValid = true;
          } else {
            integrityProblems.push(`Missing or invalid sha256 digest in lockfile for ${relPath}`);
          }
          if (typeof meta.executable === 'boolean') {
            execValid = true;
          } else {
            integrityProblems.push(`Missing or malformed executable flag in lockfile for ${relPath} (expected boolean)`);
          }
        }
        lockedMap.set(relPath, { meta, shaValid, execValid });

        const stat = lstatNoSymlinkAncestors(rootDir, relPath);
        if (stat.state === 'symlink') {
          integrityProblems.push(`Vendored path or parent directory is a symlink (forbidden): ${relPath} (symlink: ${stat.path})`);
          continue;
        }
        if (stat.state === 'missing') {
          integrityProblems.push(`Missing vendored file: ${relPath}`);
          continue;
        }
        if (stat.state === 'not-directory') {
          integrityProblems.push(`Vendored path parent is not a directory: ${stat.path}`);
          continue;
        }
        if (stat.state === 'error') {
          integrityProblems.push(`Unable to inspect vendored file: ${relPath} (${stat.error})`);
          continue;
        }
        if (!stat.lst.isFile()) {
          integrityProblems.push(`Vendored path is not a regular file: ${relPath}`);
          continue;
        }
        if (shaValid) {
          const actualHash = sha256Buffer(fs.readFileSync(stat.abs));
          if (actualHash !== meta.sha256) {
            integrityProblems.push(`Content drift detected: ${relPath}`);
          }
        }
        if (execValid) {
          const actualExec = (stat.lst.mode & 0o111) !== 0;
          if (actualExec !== meta.executable) {
            integrityProblems.push(
              `Mode drift detected (${actualExec ? '0755' : '0644'} != ${meta.executable ? '0755' : '0644'}): ${relPath}`,
            );
          }
        }
      }

      const reportedMissing = new Set();
      const mandatoryRoot = validSourceRoot ? lock.sourceRoot : (expectedSourceRoot || 'ops/agent-skills');
      const mandatoryFactories = validIncludeFactories ? lock.includeFactories : false;
      const expectedRequireVer = Array.isArray(expectedEntries) && expectedEntries.some(
        (e) => e.destRel === `${SCRIPTS_DIR_RELPATH}/${VERIFICATION_PACKAGE_FILE[1]}`,
      );
      const expectedRequireHs = Array.isArray(expectedEntries) && expectedEntries.some(
        (e) => e.destRel === `${SCRIPTS_DIR_RELPATH}/${HANDSHAKE_PACKAGE_FILE[1]}`,
      );
      const expectedRequireOrders = Array.isArray(expectedEntries) && expectedEntries.some(
        (e) => e.destRel === `${SCRIPTS_DIR_RELPATH}/${ORDERS_PACKAGE_FILE[1]}`,
      );
      const includeVerificationModules = enforceExpectedSet && !hasContentVersionDiff && Array.isArray(expectedEntries)
        ? expectedRequireVer
        : hostRequiresVerificationModules(rootDir, lockedFiles);
      const includeHandshakeModule = enforceExpectedSet && !hasContentVersionDiff && Array.isArray(expectedEntries)
        ? expectedRequireHs
        : hostRequiresHandshakeModule(rootDir, lockedFiles);
      const includeOrdersModule = enforceExpectedSet && !hasContentVersionDiff && Array.isArray(expectedEntries)
        ? expectedRequireOrders
        : hostRequiresOrdersModule(rootDir, lockedFiles);
      for (const mandPath of getMandatoryManagedPaths({
        sourceRoot: mandatoryRoot,
        includeFactories: mandatoryFactories,
        includeVerificationModules,
        includeHandshakeModule,
        includeOrdersModule,
      })) {
        if (!lockedMap.has(mandPath)) {
          const mandStat = lstatNoSymlinkAncestors(rootDir, mandPath);
          const diskNote = mandStat.state === 'missing' ? ' (also missing on disk)' : '';
          integrityProblems.push(`Missing mandatory managed file entry in lockfile: ${mandPath}${diskNote}`);
          reportedMissing.add(mandPath);
        }
      }

      if (enforceExpectedSet && Array.isArray(expectedEntries)) {
        const expectedMap = new Map(expectedEntries.map((e) => [e.destRel, e]));
        if (!hasContentVersionDiff && !hasConfigMismatch) {
          for (const entry of expectedEntries) {
            const rec = lockedMap.get(entry.destRel);
            if (!rec) {
              if (!reportedMissing.has(entry.destRel)) {
                integrityProblems.push(`Missing expected managed file entry in lockfile: ${entry.destRel}`);
              }
              continue;
            }
            if (rec.shaValid && rec.meta.sha256 !== entry.sha256) {
              integrityProblems.push(`Lockfile digest mismatch against selected source: ${entry.destRel}`);
            }
            if (rec.execValid && rec.meta.executable !== entry.executable) {
              integrityProblems.push(`Lockfile executable flag mismatch against selected source: ${entry.destRel}`);
            }
          }
          for (const relPath of lockedMap.keys()) {
            if (!expectedMap.has(relPath)) {
              integrityProblems.push(`Unexpected managed file entry in lockfile: ${relPath}`);
            }
          }
        } else if (hasContentVersionDiff && !hasConfigMismatch) {
          let added = 0;
          let removed = 0;
          let changed = 0;
          for (const entry of expectedEntries) {
            const rec = lockedMap.get(entry.destRel);
            if (!rec) {
              added += 1;
            } else if (
              (rec.shaValid && rec.meta.sha256 !== entry.sha256)
              || (rec.execValid && rec.meta.executable !== entry.executable)
            ) {
              changed += 1;
            }
          }
          for (const relPath of lockedMap.keys()) {
            if (!expectedMap.has(relPath)) removed += 1;
          }
          if (added > 0 || removed > 0 || changed > 0) {
            versionMismatches.push(
              `Selected source differs from lockfile (${added} added, ${removed} removed, ${changed} changed managed file(s)); re-run \`ai-workflow sync\` to update`,
            );
          }
        } else if (!hasContentVersionDiff && hasConfigMismatch) {
          for (const entry of expectedEntries) {
            if (!lockedMap.has(entry.destRel) && !reportedMissing.has(entry.destRel)) {
              integrityProblems.push(`Missing expected managed file entry in lockfile: ${entry.destRel}`);
            }
          }
          for (const relPath of lockedMap.keys()) {
            if (!expectedMap.has(relPath)) {
              integrityProblems.push(`Unexpected managed file entry in lockfile: ${relPath}`);
            }
          }
        }
      }
    }
  }

  return {
    schemaProblems,
    integrityProblems,
    versionMismatches,
    problems: [...schemaProblems, ...integrityProblems, ...versionMismatches],
  };
}

function detectExistingHostConfig(cwd, explicitConfigPath = null) {
  if (explicitConfigPath) {
    const abs = path.resolve(cwd, explicitConfigPath);
    return fs.existsSync(abs) ? { exists: true, relPath: toPosix(path.relative(cwd, abs)) } : { exists: false, relPath: null };
  }
  const found = [];
  for (const rel of CONFIG_CANDIDATE_RELPATHS) {
    const abs = path.join(cwd, rel);
    try {
      const lst = fs.lstatSync(abs);
      if (lst.isFile() || lst.isSymbolicLink()) found.push(rel);
    } catch {
      // Not present.
    }
  }
  if (found.length > 1) {
    throw new Error(`Multiple config files found (${found.join(', ')}); pass --config to disambiguate`);
  }
  return found.length === 1 ? { exists: true, relPath: found[0] } : { exists: false, relPath: null };
}

function tryLoadHostConfig(cwd, configPath = null) {
  if (configPath) {
    return { config: loadConfig({ cwd, configPath, requireExists: true }), found: true };
  }
  const detected = detectExistingHostConfig(cwd);
  if (!detected.exists) return { config: mergeConfig({}), found: false };
  return { config: loadConfig({ cwd, configPath: detected.relPath, requireExists: true }), found: true };
}

function remapSourcePrefix(p, sourceRoot) {
  if (typeof p !== 'string') return p;
  if (p === 'skills') return sourceRoot;
  if (p.startsWith('skills/')) return `${sourceRoot}/${p.slice('skills/'.length)}`;
  return p;
}

function transformRegistry({ sourceRegistry, existingRegistry, sourceRoot, includeFactories }) {
  const allManagedSkillNames = new Set((sourceRegistry.skills ?? []).map((s) => s.name));
  const allManagedLensNames = new Set((sourceRegistry.lenses ?? []).map((l) => l.name));

  const managedSkills = (sourceRegistry.skills ?? [])
    .filter((s) => includeFactories || s.group !== 'factories')
    .map((s) => ({
      ...s,
      source: remapSourcePrefix(s.source, sourceRoot),
    }));

  const managedLenses = (sourceRegistry.lenses ?? []).map((l) => ({
    ...l,
    source: remapSourcePrefix(l.source, sourceRoot),
  }));

  const customSkills = existingRegistry && Array.isArray(existingRegistry.skills)
    ? existingRegistry.skills.filter((s) => s && !allManagedSkillNames.has(s.name))
    : [];
  const customLenses = existingRegistry && Array.isArray(existingRegistry.lenses)
    ? existingRegistry.lenses.filter((l) => l && !allManagedLensNames.has(l.name))
    : [];

  const managedExec = new Set(
    (sourceRegistry.requiredExecutableSources ?? [])
      .filter((p) => includeFactories || !p.startsWith('skills/factories/'))
      .map((p) => remapSourcePrefix(p, sourceRoot)),
  );
  managedExec.add(`${sourceRoot}/core/git-handshake/scripts/handshake.sh`);

  if (existingRegistry && Array.isArray(existingRegistry.requiredExecutableSources)) {
    for (const p of existingRegistry.requiredExecutableSources) {
      if (typeof p === 'string' && !p.startsWith(`${sourceRoot}/factories/`) && !p.startsWith('skills/')) {
        managedExec.add(p);
      }
    }
  }

  const skeletonFactories = includeFactories
    ? (sourceRegistry.skeletonRules?.factories ?? []).map((p) => remapSourcePrefix(p, sourceRoot))
    : [];

  const deprecatedSkills = Array.from(new Set([
    ...(Array.isArray(sourceRegistry.deprecatedSkills) ? sourceRegistry.deprecatedSkills : []),
    ...(Array.isArray(existingRegistry?.deprecatedSkills) ? existingRegistry.deprecatedSkills : []),
  ]));

  return {
    schemaVersion: sourceRegistry.schemaVersion ?? 1,
    singleSourceRoot: sourceRoot,
    generatedTargets: Array.isArray(sourceRegistry.generatedTargets)
      ? [...sourceRegistry.generatedTargets]
      : ['.agents/skills', '.claude/skills'],
    globalLinkTargets: existingRegistry?.globalLinkTargets ?? sourceRegistry.globalLinkTargets ?? {
      agents: '~/.agents/skills',
      claude: '~/.claude/skills',
    },
    forbidRepoSymlinks: true,
    deprecatedSkills,
    requiredExecutableSources: Array.from(managedExec),
    skeletonRules: {
      requiredSections: Array.isArray(sourceRegistry.skeletonRules?.requiredSections)
        ? [...sourceRegistry.skeletonRules.requiredSections]
        : [],
      factories: skeletonFactories,
    },
    lenses: [...managedLenses, ...customLenses],
    skills: [...managedSkills, ...customSkills],
  };
}

function buildManagedPlan({ sourceDir, sourceRoot, includeFactories }) {
  const entries = [];
  const add = (destRel, srcAbs, executable = false) => {
    const buf = fs.readFileSync(srcAbs);
    entries.push({
      destRel: toPosix(destRel),
      buf,
      executable: Boolean(executable),
      sha256: sha256Buffer(buf),
    });
  };

  // Config JSON schema
  const schemaSrc = path.join(sourceDir, 'config', 'config.schema.json');
  if (!fs.existsSync(schemaSrc)) {
    throw new Error(`Missing config schema in source: ${schemaSrc}`);
  }
  add(SCHEMA_RELPATH, schemaSrc, false);

  // Core scripts -> scripts/collab/
  for (const name of COMPANION_SHELL_SCRIPTS) {
    const src = path.join(sourceDir, 'core', name);
    if (!fs.existsSync(src)) throw new Error(`Missing core script in source: core/${name}`);
    add(`${SCRIPTS_DIR_RELPATH}/${name}`, src, true);
  }
  for (const name of COMPANION_MJS_SCRIPTS) {
    const src = path.join(sourceDir, 'core', name);
    if (!fs.existsSync(src)) throw new Error(`Missing core module in source: core/${name}`);
    add(`${SCRIPTS_DIR_RELPATH}/${name}`, src, false);
  }
  const needsVerification = sourceUsesVerificationModules(sourceDir);
  const needsHandshake = sourceUsesHandshakeModule(sourceDir);
  const needsOrders = sourceUsesOrdersModule(sourceDir);
  const packageFilesToVendor = [];
  if (needsVerification || needsHandshake || needsOrders) {
    packageFilesToVendor.push(CONTRACTS_PACKAGE_FILE);
  }
  if (needsVerification) {
    packageFilesToVendor.push(VERIFICATION_PACKAGE_FILE);
  }
  if (needsHandshake) {
    packageFilesToVendor.push(HANDSHAKE_PACKAGE_FILE);
  }
  if (needsOrders) {
    packageFilesToVendor.push(ORDERS_PACKAGE_FILE);
  }
  for (const [srcRel, destRel] of packageFilesToVendor) {
    const src = path.join(sourceDir, srcRel);
    if (!fs.existsSync(src)) throw new Error(`Missing package module in source: ${srcRel}`);
    add(`${SCRIPTS_DIR_RELPATH}/${destRel}`, src, false);
  }

  // Canonical handshake + loader inside git-handshake skill mirror so both
  // .agents/skills/git-handshake/scripts/ and .claude/skills/git-handshake/scripts/ work standalone.
  add(`${sourceRoot}/core/git-handshake/scripts/handshake.sh`, path.join(sourceDir, 'core', 'handshake.sh'), true);
  add(`${sourceRoot}/core/git-handshake/scripts/config-loader.mjs`, path.join(sourceDir, 'core', 'config-loader.mjs'), false);

  // Skills: core + lenses + optional factories
  const rulesRelPath = `${sourceRoot}/core/decision-agent/references/rules.md`;
  let rulesEntry = null;
  for (const file of collectSourceFiles(sourceDir, 'skills/core')) {
    const destRel = `${sourceRoot}/core/${file.rel}`;
    if (destRel === rulesRelPath) {
      const buf = fs.readFileSync(file.abs);
      rulesEntry = { destRel, buf, executable: file.executable, sha256: sha256Buffer(buf) };
      continue;
    }
    add(destRel, file.abs, file.executable);
  }

  for (const file of collectSourceFiles(sourceDir, 'skills/lenses')) {
    add(`${sourceRoot}/lenses/${file.rel}`, file.abs, file.executable);
  }

  if (includeFactories) {
    for (const file of collectSourceFiles(sourceDir, 'skills/factories')) {
      add(`${sourceRoot}/factories/${file.rel}`, file.abs, file.executable);
    }
  }

  entries.sort((a, b) => a.destRel.localeCompare(b.destRel));
  return { entries, rulesEntry };
}

function writeOrdinaryFile(rootDir, relPath, buf, executable = false) {
  assertNoSymlinkAncestors(rootDir, relPath);
  const abs = path.join(rootDir, relPath);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  const wantMode = executable ? 0o755 : 0o644;
  if (fs.existsSync(abs)) {
    const lst = fs.lstatSync(abs);
    if (lst.isSymbolicLink()) {
      throw new Error(`Refusing to overwrite symlink: ${relPath}`);
    }
    const cur = fs.readFileSync(abs);
    const curExec = (lst.mode & 0o111) !== 0;
    if (cur.equals(buf) && curExec === executable) {
      return false;
    }
  }
  fs.writeFileSync(abs, buf);
  fs.chmodSync(abs, wantMode);
  return true;
}

function writeAtomicOrdinaryFile(rootDir, relPath, buf, executable = false) {
  assertNoSymlinkAncestors(rootDir, relPath);
  const abs = path.join(rootDir, relPath);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  const wantMode = executable ? 0o755 : 0o644;
  if (fs.existsSync(abs)) {
    const lst = fs.lstatSync(abs);
    if (lst.isSymbolicLink()) {
      throw new Error(`Refusing to overwrite symlink: ${relPath}`);
    }
    if (!lst.isFile()) {
      throw new Error(`Refusing to overwrite non-regular file: ${relPath}`);
    }
    const cur = fs.readFileSync(abs);
    const curExec = (lst.mode & 0o111) !== 0;
    if (cur.equals(buf) && curExec === executable) {
      return false;
    }
  }
  const tmpPath = path.join(
    path.dirname(abs),
    `.${path.basename(abs)}.tmp-${process.pid}-${crypto.randomBytes(6).toString('hex')}`,
  );
  try {
    fs.writeFileSync(tmpPath, buf);
    fs.chmodSync(tmpPath, wantMode);
    fs.renameSync(tmpPath, abs);
  } catch (err) {
    try { fs.unlinkSync(tmpPath); } catch { /* ignore cleanup error */ }
    throw err;
  }
  return true;
}

function captureFileBackup(rootDir, relPath, backupMap, createdDirs) {
  if (backupMap.has(relPath)) return;
  const stat = lstatNoSymlinkAncestors(rootDir, relPath);
  if (stat.state === 'exists' && stat.lst.isFile()) {
    backupMap.set(relPath, {
      relPath,
      existed: true,
      buf: fs.readFileSync(stat.abs),
      mode: stat.lst.mode & 0o777,
    });
  } else if (stat.state === 'missing') {
    backupMap.set(relPath, {
      relPath,
      existed: false,
      buf: null,
      mode: 0o644,
    });
    const parts = relPath.split('/').slice(0, -1);
    let cur = '';
    for (const part of parts) {
      cur = cur ? `${cur}/${part}` : part;
      if (!fs.existsSync(path.join(rootDir, cur))) {
        createdDirs.add(cur);
      }
    }
  }
}

function restoreFileBackups(rootDir, backupMap, createdDirs) {
  const failed = [];
  const entries = Array.from(backupMap.values()).reverse();
  for (const item of entries) {
    const abs = path.join(rootDir, item.relPath);
    try {
      if (item.existed) {
        fs.mkdirSync(path.dirname(abs), { recursive: true });
        fs.writeFileSync(abs, item.buf);
        fs.chmodSync(abs, item.mode);
      } else if (fs.existsSync(abs)) {
        const lst = fs.lstatSync(abs);
        if (!lst.isDirectory()) fs.unlinkSync(abs);
      }
    } catch (err) {
      failed.push({ relPath: item.relPath, error: err instanceof Error ? err.message : String(err) });
    }
  }
  const dirsDeepFirst = Array.from(createdDirs).sort((a, b) => b.split('/').length - a.split('/').length || b.localeCompare(a));
  for (const relDir of dirsDeepFirst) {
    try {
      fs.rmdirSync(path.join(rootDir, relDir));
    } catch {
      // Never delete non-empty directories during rollback.
    }
  }
  return { ok: failed.length === 0, failed };
}

function planRetiredSkillCleanup({
  rootDir,
  existingLock,
  sourceRegistry,
  mergedRegistry,
  sourceRoot,
  newManagedSet,
  newUserOwnedSet,
}) {
  const removeFileSet = new Set();
  const pruneDirSet = new Set();
  const expectedChecksByPath = new Map();
  const conflicts = [];

  if (!existingLock || !isPlainObject(existingLock.managedFiles)) {
    return { removeFiles: [], pruneDirs: [], expectedChecksByPath, conflicts };
  }

  const prevManaged = existingLock.managedFiles;
  const keptSkillNames = new Set((mergedRegistry.skills ?? []).map((s) => s.name));

  // Derive retired factory skills strictly from the bundled source registry and validated sourceRoot.
  // Never trust editable host registry paths or arbitrary lock entries as proof of ownership ([4-F1], [4-F2]).
  const retiredSkills = new Map();
  for (const srcSkill of sourceRegistry.skills ?? []) {
    if (!srcSkill || srcSkill.group !== 'factories' || !srcSkill.name || keptSkillNames.has(srcSkill.name)) {
      continue;
    }
    const remappedSource = remapSourcePrefix(srcSkill.source, sourceRoot);
    if (!isNormalizedSafeRelativePath(remappedSource)) {
      conflicts.push(`Unsafe bundled factory source path for ${srcSkill.name}: ${String(remappedSource)}`);
      continue;
    }
    const mirrorDirs = (Array.isArray(srcSkill.mirrorTargets) ? srcSkill.mirrorTargets : [])
      .filter((d) => typeof d === 'string' && d.trim());
    const pointerTargets = (Array.isArray(srcSkill.pointerTargets) ? srcSkill.pointerTargets : [])
      .filter((p) => typeof p === 'string' && p.trim());
    const pointerSource = srcSkill.pointerSource
      ? remapSourcePrefix(srcSkill.pointerSource, sourceRoot)
      : remappedSource;
    retiredSkills.set(srcSkill.name, {
      sourceDir: remappedSource,
      mirrorDirs,
      pointerTargets,
      pointerSource,
    });
  }

  if (retiredSkills.size === 0) {
    return { removeFiles: [], pruneDirs: [], expectedChecksByPath, conflicts };
  }

  const repairHint = ' (if left over from an earlier sync --no-factories, run `ai-workflow sync --with-factories` then `ai-workflow sync --no-factories`)';

  // Match only previous lock entries located strictly inside a canonical retired factory source directory.
  const expectedBySkill = new Map();
  for (const [skillName, info] of retiredSkills.entries()) {
    const innerMap = new Map();
    const prefix = `${info.sourceDir}/`;
    for (const [relPath, meta] of Object.entries(prevManaged)) {
      if (newManagedSet.has(relPath) || newUserOwnedSet.has(relPath)) continue;
      if (!isNormalizedSafeRelativePath(relPath) || !relPath.startsWith(prefix)) continue;
      const validMeta = isPlainObject(meta)
        && typeof meta.sha256 === 'string'
        && SHA256_HEX_RE.test(meta.sha256)
        && typeof meta.executable === 'boolean';
      if (!validMeta) {
        conflicts.push(`Cannot safely remove retired factory file without valid previous digest/mode: ${relPath}`);
        continue;
      }
      const innerRel = relPath.slice(prefix.length);
      innerMap.set(innerRel, { relPath, meta });
    }
    expectedBySkill.set(skillName, innerMap);
  }

  // Inspect canonical retired factory source and mirror directories without following symlinks or deleting unowned files.
  const inspectRetiredDir = (dirRel, expectedInnerMap, skillName) => {
    if (!isNormalizedSafeRelativePath(dirRel)) {
      conflicts.push(`Unsafe retired factory directory path for ${skillName}: ${String(dirRel)}`);
      return;
    }
    const stat = lstatNoSymlinkAncestors(rootDir, dirRel);
    if (stat.state === 'missing') return;
    if (stat.state === 'symlink') {
      conflicts.push(`Refusing to remove symlinked retired skill directory: ${dirRel} (symlink: ${stat.path})`);
      return;
    }
    if (stat.state === 'not-directory') {
      conflicts.push(`Retired skill parent path is not a directory: ${stat.path}`);
      return;
    }
    if (stat.state === 'error') {
      conflicts.push(`Unable to inspect retired skill directory: ${dirRel} (${stat.error})`);
      return;
    }
    if (!stat.lst.isDirectory()) {
      conflicts.push(`Retired skill path is not a directory: ${dirRel}`);
      return;
    }

    const walk = (absDir) => {
      for (const entry of fs.readdirSync(absDir)) {
        const full = path.join(absDir, entry);
        const rel = toPosix(path.relative(rootDir, full));
        const lst = fs.lstatSync(full);
        if (lst.isSymbolicLink()) {
          conflicts.push(`Refusing to remove symlink in retired skill directory: ${rel}`);
          continue;
        }
        if (lst.isDirectory()) {
          pruneDirSet.add(rel);
          walk(full);
          continue;
        }
        if (!lst.isFile()) {
          conflicts.push(`Refusing to remove non-regular entry in retired skill directory: ${rel}`);
          continue;
        }
        const innerRel = rel.slice(dirRel.length + 1);
        const expected = expectedInnerMap.get(innerRel);
        if (!expected) {
          const hint = expectedInnerMap.size === 0 ? repairHint : '';
          conflicts.push(`Refusing to remove unowned file in retired skill directory: ${rel}${hint}`);
          continue;
        }
        const actualHash = sha256Buffer(fs.readFileSync(full));
        const actualExec = (lst.mode & 0o111) !== 0;
        if (actualHash !== expected.meta.sha256 || actualExec !== expected.meta.executable) {
          conflicts.push(`Refusing to remove modified retired skill file: ${rel}`);
          continue;
        }
        removeFileSet.add(rel);
        expectedChecksByPath.set(rel, {
          kind: 'digest',
          sha256: expected.meta.sha256,
          executable: expected.meta.executable,
        });
      }
    };
    walk(stat.abs);
    pruneDirSet.add(dirRel);
    if (dirRel === `${sourceRoot}/factories/${skillName}`) {
      pruneDirSet.add(`${sourceRoot}/factories`);
    }
  };

  const inspectRetiredPointer = (ptrRel, expectedInnerMap, info, skillName) => {
    if (!isNormalizedSafeRelativePath(ptrRel)) {
      conflicts.push(`Unsafe retired pointer path for ${skillName}: ${String(ptrRel)}`);
      return;
    }
    const folderRel = path.posix.dirname(ptrRel);
    const expectedBase = path.posix.basename(ptrRel);
    const folderStat = lstatNoSymlinkAncestors(rootDir, folderRel);
    if (folderStat.state === 'missing') return;
    if (folderStat.state === 'symlink') {
      conflicts.push(`Refusing to remove symlinked retired pointer directory: ${folderRel} (symlink: ${folderStat.path})`);
      return;
    }
    if (folderStat.state === 'not-directory') {
      conflicts.push(`Retired pointer parent path is not a directory: ${folderStat.path}`);
      return;
    }
    if (folderStat.state === 'error') {
      conflicts.push(`Unable to inspect retired pointer directory: ${folderRel} (${folderStat.error})`);
      return;
    }
    if (!folderStat.lst.isDirectory()) {
      conflicts.push(`Retired pointer folder is not a directory: ${folderRel}`);
      return;
    }

    // Build expected pointer bytes from the proven-unchanged SKILL.md frontmatter.
    let expectedPtrBuf = null;
    const skillMdRec = expectedInnerMap.get('SKILL.md');
    if (skillMdRec) {
      const skillMdStat = lstatNoSymlinkAncestors(rootDir, skillMdRec.relPath);
      if (skillMdStat.state === 'exists' && skillMdStat.lst.isFile()) {
        const srcBuf = fs.readFileSync(skillMdStat.abs);
        if (sha256Buffer(srcBuf) === skillMdRec.meta.sha256) {
          try {
            const fm = readFrontmatter(skillMdStat.abs);
            expectedPtrBuf = Buffer.from(pointerContent(info.pointerSource, fm), 'utf8');
          } catch {
            expectedPtrBuf = null;
          }
        }
      }
    }

    const walkPtrDir = (absDir) => {
      for (const entry of fs.readdirSync(absDir)) {
        const full = path.join(absDir, entry);
        const rel = toPosix(path.relative(rootDir, full));
        const lst = fs.lstatSync(full);
        if (lst.isSymbolicLink()) {
          conflicts.push(`Refusing to remove symlink in retired skill directory: ${rel}`);
          continue;
        }
        if (lst.isDirectory()) {
          pruneDirSet.add(rel);
          walkPtrDir(full);
          continue;
        }
        if (!lst.isFile()) {
          conflicts.push(`Refusing to remove non-regular entry in retired skill directory: ${rel}`);
          continue;
        }
        if (rel !== ptrRel || path.posix.basename(rel) !== expectedBase) {
          conflicts.push(`Refusing to remove unowned file in retired skill directory: ${rel}`);
          continue;
        }
        if (!expectedPtrBuf) {
          const hint = expectedInnerMap.size === 0 ? repairHint : '';
          conflicts.push(`Cannot safely prove retired pointer file is unchanged: ${rel}${hint}`);
          continue;
        }
        const actualBuf = fs.readFileSync(full);
        const actualExec = (lst.mode & 0o111) !== 0;
        if (actualExec || !actualBuf.equals(expectedPtrBuf)) {
          conflicts.push(`Refusing to remove modified retired pointer file: ${rel}`);
          continue;
        }
        removeFileSet.add(rel);
        expectedChecksByPath.set(rel, {
          kind: 'pointer',
          buf: expectedPtrBuf,
          executable: false,
        });
      }
    };
    walkPtrDir(folderStat.abs);
    pruneDirSet.add(folderRel);
  };

  for (const [skillName, info] of retiredSkills.entries()) {
    const expectedInnerMap = expectedBySkill.get(skillName) ?? new Map();
    inspectRetiredDir(info.sourceDir, expectedInnerMap, skillName);
    for (const mirrorDir of info.mirrorDirs) {
      inspectRetiredDir(mirrorDir, expectedInnerMap, skillName);
    }
    for (const ptrRel of info.pointerTargets) {
      inspectRetiredPointer(ptrRel, expectedInnerMap, info, skillName);
    }
  }

  return {
    removeFiles: Array.from(removeFileSet).sort(),
    pruneDirs: Array.from(pruneDirSet).sort((a, b) => b.split('/').length - a.split('/').length || b.localeCompare(a)),
    expectedChecksByPath,
    conflicts: Array.from(new Set(conflicts)),
  };
}

/**
 * Vendor ordinary-file scripts, skills, mirrors, and lockfile into a host repository (or verify in check mode).
 */
function isSelfHostRepo(rootDir) {
  let cur = path.resolve(rootDir);
  while (true) {
    const pkgPath = path.join(cur, 'package.json');
    if (fs.existsSync(pkgPath)) {
      try {
        const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
        if (pkg?.name === 'ai-workflow'
          && fs.existsSync(path.join(cur, 'bin', 'cli.mjs'))
          && fs.existsSync(path.join(cur, 'core', 'handshake.sh'))
          && fs.existsSync(path.join(cur, 'core', 'config-loader.mjs'))
          && fs.existsSync(path.join(cur, 'skills', 'registry.json'))) {
          return true;
        }
      } catch {
        // Continue checking parent directories.
      }
    }
    const parent = path.dirname(cur);
    if (parent === cur) return false;
    cur = parent;
  }
}

export function syncRepo({
  cwd = process.cwd(),
  source = null,
  pin = null,
  configPath = null,
  withFactories = undefined,
  check = false,
  force = false,
} = {}) {
  const rootDir = path.resolve(cwd);
  if (!fs.existsSync(rootDir)) {
    throw new Error(`Target directory does not exist: ${rootDir}`);
  }
  if (!check && isSelfHostRepo(rootDir)) {
    throw new Error(
      `Refusing to vendor ai-workflow into itself (${rootDir}). Use the pinned self-host launcher (\`node scripts/self-host.mjs\`) instead; see docs/self-host.md.`,
    );
  }

  const lockState = readLockfileState(rootDir);
  const existingLock = lockState.state === 'ok' ? lockState.lock : null;

  let resolvedSource;
  let pinResolveError = null;
  if (check && pin === null && existingLock && typeof existingLock.pin === 'string' && existingLock.pin.trim()
    && !existingLock.pin.startsWith('-') && !/[\s\0]/.test(existingLock.pin)) {
    try {
      resolvedSource = resolveSource({ source, pin: existingLock.pin });
    } catch (err) {
      pinResolveError = err instanceof Error ? err.message : String(err);
      resolvedSource = resolveSource({ source, pin: null });
    }
  } else {
    resolvedSource = resolveSource({ source, pin });
  }

  try {
    const { sourceDir, sourceCommit, pin: resolvedPin } = resolvedSource;
    const { config } = tryLoadHostConfig(rootDir, configPath);
    const sourceRoot = assertSafeRelativePath(config.skills.sourceRoot || 'ops/agent-skills', 'skills.sourceRoot');

    const includeFactories = typeof withFactories === 'boolean'
      ? withFactories
      : (typeof existingLock?.includeFactories === 'boolean'
        ? existingLock.includeFactories
        : Boolean(config.features?.factories));

    const { entries, rulesEntry } = buildManagedPlan({ sourceDir, sourceRoot, includeFactories });
    const userOwned = [];
    if (rulesEntry) userOwned.push(rulesEntry.destRel);

    const problems = [];
    const wrote = [];
    const preserved = [];

    if (check) {
      let schemaProblems = [];
      let integrityProblems = [];
      let versionMismatches = [];

      if (lockState.state !== 'ok') {
        schemaProblems.push(lockState.detail);
      } else {
        const checkRes = validateLockfileIntegrity({
          rootDir,
          lock: existingLock,
          expectedEntries: entries,
          expectedUserOwned: userOwned,
          expectedPackageVersion: readPackageVersion(sourceDir),
          expectedSourceCommit: sourceCommit,
          expectedPin: resolvedPin,
          hasExplicitPin: pin !== null,
          pinResolveError,
          expectedSourceRoot: sourceRoot,
          requestedWithFactories: withFactories,
          enforceExpectedSet: true,
        });
        schemaProblems = checkRes.schemaProblems;
        integrityProblems = checkRes.integrityProblems;
        versionMismatches = checkRes.versionMismatches;
      }

      const skillCheck = syncAgentSkills({ rootDir, configPath, check: true });
      if (!skillCheck.ok) {
        integrityProblems.push(...skillCheck.problems);
      }

      problems.push(...schemaProblems, ...integrityProblems, ...versionMismatches);

      return {
        ok: problems.length === 0,
        mode: 'check',
        sourceRoot,
        includeFactories,
        sourceCommit,
        pin: resolvedPin,
        wrote,
        preserved,
        schemaProblems,
        integrityProblems,
        versionMismatches,
        problems,
      };
    }

    // Preflight lockfile & registry before modifying any files.
    const removed = [];
    const conflicts = [];
    if (lockState.state === 'symlink' || lockState.state === 'not-file' || lockState.state === 'error') {
      conflicts.push(lockState.detail);
    }

    const sourceRegPath = path.join(sourceDir, 'skills', 'registry.json');
    const sourceRegistry = JSON.parse(fs.readFileSync(sourceRegPath, 'utf8'));
    const hostRegRel = `${sourceRoot}/registry.json`;
    let existingRegistry = null;
    const hostRegStat = lstatNoSymlinkAncestors(rootDir, hostRegRel);
    if (hostRegStat.state === 'symlink') {
      conflicts.push(`Refusing to overwrite symlink: ${hostRegRel} (symlink: ${hostRegStat.path})`);
    } else if (hostRegStat.state === 'not-directory') {
      conflicts.push(`Registry parent path is not a directory: ${hostRegStat.path}`);
    } else if (hostRegStat.state === 'error') {
      conflicts.push(`Unable to inspect registry ${hostRegRel}: ${hostRegStat.error}`);
    } else if (hostRegStat.state === 'exists') {
      if (!hostRegStat.lst.isFile()) {
        conflicts.push(`Registry path is not a regular file: ${hostRegRel}`);
      } else {
        try {
          existingRegistry = JSON.parse(fs.readFileSync(hostRegStat.abs, 'utf8'));
        } catch (err) {
          conflicts.push(`Invalid JSON in host registry ${hostRegRel}: ${err?.message || String(err)}`);
        }
      }
    }

    for (const entry of entries) {
      const st = lstatNoSymlinkAncestors(rootDir, entry.destRel);
      if (st.state === 'symlink') {
        conflicts.push(`Refusing to traverse or overwrite symlink: ${st.path}`);
      } else if (st.state === 'not-directory') {
        conflicts.push(`Target parent path is not a directory: ${st.path}`);
      } else if (st.state === 'exists' && !st.lst.isFile()) {
        conflicts.push(`Target path is not a regular file: ${entry.destRel}`);
      }
    }
    if (rulesEntry) {
      const st = lstatNoSymlinkAncestors(rootDir, rulesEntry.destRel);
      if (st.state === 'symlink') {
        conflicts.push(`Refusing to traverse or overwrite symlink: ${st.path}`);
      }
    }

    const generatedTargets = Array.isArray(existingRegistry?.generatedTargets) && existingRegistry.generatedTargets.length > 0
      ? existingRegistry.generatedTargets
      : (Array.isArray(config.skills.generatedTargets) && config.skills.generatedTargets.length > 0
        ? config.skills.generatedTargets
        : ['.agents/skills', '.claude/skills']);
    for (const targetDir of generatedTargets) {
      const st = lstatNoSymlinkAncestors(rootDir, targetDir);
      if (st.state === 'symlink') {
        conflicts.push(`Refusing to traverse symlinked generated target: ${st.path}`);
      }
    }

    const mergedRegistry = transformRegistry({
      sourceRegistry,
      existingRegistry,
      sourceRoot,
      includeFactories,
    });

    const newManagedSet = new Set(entries.map((e) => e.destRel));
    const newUserOwnedSet = new Set(userOwned);
    const cleanupPlan = planRetiredSkillCleanup({
      rootDir,
      existingLock,
      sourceRegistry,
      mergedRegistry,
      sourceRoot,
      newManagedSet,
      newUserOwnedSet,
    });
    conflicts.push(...cleanupPlan.conflicts);

    if (conflicts.length > 0) {
      const uniqueConflicts = Array.from(new Set(conflicts));
      return {
        ok: false,
        mode: 'sync',
        sourceRoot,
        includeFactories,
        sourceCommit,
        pin: resolvedPin,
        lockfile: LOCKFILE_RELPATH,
        wrote: [],
        removed: [],
        preserved,
        conflicts: uniqueConflicts,
        problems: uniqueConflicts,
      };
    }

    const isFirstInstall = lockState.state === 'missing' && hostRegStat.state === 'missing';
    const backupMap = new Map();
    const createdDirs = new Set();
    try {
      // Write managed ordinary files.
      for (const entry of entries) {
        const st = lstatNoSymlinkAncestors(rootDir, entry.destRel);
        let needsWrite = st.state !== 'exists';
        if (st.state === 'exists' && st.lst.isFile()) {
          const cur = fs.readFileSync(st.abs);
          const curExec = (st.lst.mode & 0o111) !== 0;
          needsWrite = !cur.equals(entry.buf) || curExec !== entry.executable;
        }
        if (needsWrite) {
          captureFileBackup(rootDir, entry.destRel, backupMap, createdDirs);
          if (writeOrdinaryFile(rootDir, entry.destRel, entry.buf, entry.executable)) {
            wrote.push(entry.destRel);
          }
        }
      }

      // Write user-owned starter decision-agent rules only if missing or --force.
      if (rulesEntry) {
        const rulesAbs = path.join(rootDir, rulesEntry.destRel);
        assertNoSymlinkAncestors(rootDir, rulesEntry.destRel);
        if (!fs.existsSync(rulesAbs) || force) {
          captureFileBackup(rootDir, rulesEntry.destRel, backupMap, createdDirs);
          if (writeOrdinaryFile(rootDir, rulesEntry.destRel, rulesEntry.buf, rulesEntry.executable)) {
            wrote.push(rulesEntry.destRel);
          }
        } else {
          preserved.push(rulesEntry.destRel);
        }
      }

      // Remove only proven unchanged retired factory files (never recursive deletion).
      // Re-verify backup against expected digest/pointer right before unlinking ([4-N4]).
      for (const relPath of cleanupPlan.removeFiles) {
        const st = lstatNoSymlinkAncestors(rootDir, relPath);
        if (st.state === 'exists' && st.lst.isFile()) {
          captureFileBackup(rootDir, relPath, backupMap, createdDirs);
          const snap = backupMap.get(relPath);
          const expected = cleanupPlan.expectedChecksByPath.get(relPath);
          if (expected && snap && snap.existed) {
            const snapExec = (snap.mode & 0o111) !== 0;
            const unchanged = expected.kind === 'pointer'
              ? !snapExec && snap.buf.equals(expected.buf)
              : sha256Buffer(snap.buf) === expected.sha256 && snapExec === expected.executable;
            if (!unchanged) {
              throw new Error(`File changed between preflight and removal: ${relPath}`);
            }
          }
          fs.unlinkSync(st.abs);
          removed.push(relPath);
        }
      }
      for (const relDir of cleanupPlan.pruneDirs) {
        try {
          fs.rmdirSync(path.join(rootDir, relDir));
        } catch {
          // Keep any directory that is already gone or not strictly empty.
        }
      }

      // Write updated host registry.json atomically preserving custom host entries ([4-N3]).
      const regBuf = Buffer.from(`${JSON.stringify(mergedRegistry, null, 2)}\n`, 'utf8');
      const regNeedsWrite = hostRegStat.state !== 'exists'
        || !fs.readFileSync(hostRegStat.abs).equals(regBuf)
        || ((hostRegStat.lst.mode & 0o111) !== 0);
      if (regNeedsWrite) {
        captureFileBackup(rootDir, hostRegRel, backupMap, createdDirs);
        if (writeAtomicOrdinaryFile(rootDir, hostRegRel, regBuf, false)) {
          wrote.push(hostRegRel);
        }
      }

      // Sync ordinary-file skill mirrors (.agents/skills, .claude/skills).
      const skillRes = syncAgentSkills({
        rootDir,
        configPath,
        check: false,
        onBeforeWrite: (relPath) => captureFileBackup(rootDir, relPath, backupMap, createdDirs),
      });
      if (!skillRes.ok) {
        problems.push(...skillRes.problems);
        const onlyUnregisteredGenerated = skillRes.problems.length > 0
          && skillRes.problems.every((p) => /^Unregistered [^\n]+$/.test(p));
        if (isFirstInstall && onlyUnregisteredGenerated) {
          wrote.push(...skillRes.wrote);
          problems.push(
            `Register existing host skill(s) in ${hostRegRel} (for example under domains/) and re-run \`ai-workflow sync\`.`,
          );
          return {
            ok: false,
            mode: 'sync',
            sourceRoot,
            includeFactories,
            sourceCommit,
            pin: resolvedPin,
            lockfile: LOCKFILE_RELPATH,
            wrote,
            removed,
            preserved,
            conflicts: [],
            rolledBack: false,
            needsRegistration: true,
            problems,
          };
        }
        const restoreRes = restoreFileBackups(rootDir, backupMap, createdDirs);
        if (!restoreRes.ok) {
          for (const f of restoreRes.failed) {
            problems.push(`Rollback failed to restore ${f.relPath}: ${f.error}`);
          }
        }
        return {
          ok: false,
          mode: 'sync',
          sourceRoot,
          includeFactories,
          sourceCommit,
          pin: resolvedPin,
          lockfile: LOCKFILE_RELPATH,
          wrote: [],
          removed: [],
          preserved,
          conflicts: [],
          rolledBack: restoreRes.ok,
          rollbackFailures: restoreRes.failed,
          problems,
        };
      }
      wrote.push(...skillRes.wrote);

      // Publish lockfile atomically ONLY after sync succeeds.
      const managedFiles = {};
      for (const entry of entries) {
        managedFiles[entry.destRel] = {
          sha256: entry.sha256,
          executable: entry.executable,
        };
      }
      const lockData = {
        schemaVersion: 1,
        packageVersion: readPackageVersion(sourceDir),
        sourceCommit,
        pin: resolvedPin,
        includeFactories,
        sourceRoot,
        scriptsDir: SCRIPTS_DIR_RELPATH,
        userOwned,
        managedFiles,
      };
      const lockBuf = Buffer.from(`${JSON.stringify(lockData, null, 2)}\n`, 'utf8');
      if (writeAtomicOrdinaryFile(rootDir, LOCKFILE_RELPATH, lockBuf, false)) {
        wrote.push(LOCKFILE_RELPATH);
      }
    } catch (err) {
      const restoreRes = restoreFileBackups(rootDir, backupMap, createdDirs);
      if (!restoreRes.ok) {
        const failedList = restoreRes.failed.map((f) => `${f.relPath} (${f.error})`).join(', ');
        throw new Error(`${err instanceof Error ? err.message : String(err)}; rollback failed to restore: ${failedList}`);
      }
      throw err;
    }

    return {
      ok: problems.length === 0,
      mode: 'sync',
      sourceRoot,
      includeFactories,
      sourceCommit,
      pin: resolvedPin,
      lockfile: LOCKFILE_RELPATH,
      wrote,
      removed,
      preserved,
      conflicts: [],
      problems,
    };
  } finally {
    resolvedSource.cleanup();
  }
}

function detectGitHubOrigin(cwd) {
  try {
    const url = execFileSync('git', ['-C', cwd, 'remote', 'get-url', 'origin'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    const m = url.match(/github\.com[:/]([^/\s]+)\/([^/\s]+?)(?:\.git)?\/?$/);
    if (!m) return null;
    return { owner: m[1], repo: `${m[1]}/${m[2]}` };
  } catch {
    return null;
  }
}

function sanitizeProjectName(rawName) {
  const cleaned = String(rawName || '')
    .trim()
    .replace(/[^A-Za-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return cleaned || 'my-project';
}

function gitEnvWithFallbackIdentity(cwd) {
  const env = { ...process.env };
  const get = (key) => {
    try {
      return execFileSync('git', ['-C', cwd, 'config', '--get', key], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
      }).trim();
    } catch {
      return '';
    }
  };
  if (!env.GIT_AUTHOR_NAME && !get('user.name')) env.GIT_AUTHOR_NAME = 'ai-workflow';
  if (!env.GIT_AUTHOR_EMAIL && !get('user.email')) env.GIT_AUTHOR_EMAIL = 'ai-workflow@local';
  if (!env.GIT_COMMITTER_NAME && !get('user.name')) env.GIT_COMMITTER_NAME = env.GIT_AUTHOR_NAME || 'ai-workflow';
  if (!env.GIT_COMMITTER_EMAIL && !get('user.email')) env.GIT_COMMITTER_EMAIL = env.GIT_AUTHOR_EMAIL || 'ai-workflow@local';
  return env;
}

function probeRef(cwd, fullRef) {
  const res = spawnSync('git', ['-C', cwd, 'show-ref', '--verify', '--quiet', fullRef], {
    encoding: 'utf8',
  });
  if (res.status === 0) return { state: 'exists', detail: null };
  if (res.status === 1) return { state: 'missing', detail: null };
  const detail = (res.stderr || res.error?.message || `git show-ref exited ${String(res.status)}`).trim();
  return { state: 'error', detail };
}

function branchExists(cwd, branchName) {
  return probeRef(cwd, `refs/heads/${branchName}`).state === 'exists';
}

const PLAN_ID_BOOTSTRAP_SUBJECT = 'plan-id 0: bootstrap';
const WORK_ORDERS_BOOTSTRAP_SUBJECT = '[ORDER:INIT] bootstrap';
const PLAN_ID_SUBJECT_RE = /^plan-id 0*[0-9]+:/;
const WORK_ORDER_SUBJECT_RE = /^\[ORDER:[A-Z_]+\](?:\s|$)/;

function isGitWorkTree(cwd) {
  return spawnSync('git', ['-C', cwd, 'rev-parse', '--is-inside-work-tree'], { encoding: 'utf8' }).status === 0;
}

function zeroOidForRepo(cwd) {
  const fmt = execFileSync('git', ['-C', cwd, 'rev-parse', '--show-object-format'], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
  if (fmt === 'sha256') return '0'.repeat(64);
  if (fmt === 'sha1') return '0'.repeat(40);
  throw new Error(`Unsupported Git object format: ${fmt || 'unknown'}`);
}

function readRefTipSubject(cwd, fullRef) {
  const res = spawnSync('git', ['-C', cwd, 'log', '-1', '--format=%s', fullRef], {
    encoding: 'utf8',
  });
  if (res.status !== 0) {
    return { ok: false, error: (res.stderr || '').trim() || 'unable to read tip commit subject' };
  }
  return { ok: true, subject: (res.stdout || '').replace(/\r?\n$/, '') };
}

function inspectLedgerRef(cwd, fullRef, displayName, kind) {
  const probe = probeRef(cwd, fullRef);
  if (probe.state === 'missing') {
    return { exists: false, valid: true, ref: fullRef, displayName, subject: null, problem: null };
  }
  if (probe.state === 'error') {
    return {
      exists: true,
      valid: false,
      ref: fullRef,
      displayName,
      subject: null,
      problem: `Malformed ${kind} ledger ref "${displayName}": ${probe.detail} (existing ref preserved; inspect with \`git show-ref ${fullRef}\` and \`git log -n 5 --oneline ${displayName}\`)`,
    };
  }
  const tip = readRefTipSubject(cwd, fullRef);
  if (!tip.ok) {
    return {
      exists: true,
      valid: false,
      ref: fullRef,
      displayName,
      subject: null,
      problem: `Malformed ${kind} ledger ref "${displayName}": ${tip.error} (existing ref preserved; inspect with \`git log -n 5 --oneline ${displayName}\`)`,
    };
  }
  const re = kind === 'plan-ids' ? PLAN_ID_SUBJECT_RE : WORK_ORDER_SUBJECT_RE;
  const expected = kind === 'plan-ids' ? 'plan-id <N>: <title>' : '[ORDER:<TAG>] ...';
  if (!re.test(tip.subject)) {
    return {
      exists: true,
      valid: false,
      ref: fullRef,
      displayName,
      subject: tip.subject,
      problem: `Malformed ${kind} ledger ref "${displayName}": tip subject "${tip.subject}" does not match "${expected}" (existing ref preserved; inspect with \`git log -n 5 --oneline ${displayName}\`)`,
    };
  }
  return { exists: true, valid: true, ref: fullRef, displayName, subject: tip.subject, problem: null };
}

function inspectSingleLedger(cwd, branchName, kind) {
  const local = inspectLedgerRef(cwd, `refs/heads/${branchName}`, branchName, kind);
  const remote = inspectLedgerRef(cwd, `refs/remotes/origin/${branchName}`, `origin/${branchName}`, kind);
  const problems = [];
  if (local.problem) problems.push(local.problem);
  if (remote.problem) problems.push(remote.problem);
  const exists = local.exists || remote.exists;
  const existingLabel = local.exists ? branchName : (remote.exists ? `origin/${branchName}` : null);
  return {
    branchName,
    exists,
    valid: problems.length === 0,
    existingLabel,
    local,
    remote,
    problems,
  };
}

function inspectLocalLedgers(cwd, config) {
  const planIdsBranch = config?.branches?.planIds || 'plan-ids';
  const ordersBranch = config?.branches?.orders || 'work-orders';
  const planIds = inspectSingleLedger(cwd, planIdsBranch, 'plan-ids');
  const orders = inspectSingleLedger(cwd, ordersBranch, 'work-orders');
  const existing = [];
  if (planIds.existingLabel) existing.push(planIds.existingLabel);
  if (orders.existingLabel) existing.push(orders.existingLabel);
  const problems = [...planIds.problems, ...orders.problems];
  return { planIdsBranch, ordersBranch, planIds, orders, existing, problems };
}

function createOrphanBranch(cwd, branchName, files, message) {
  const env = gitEnvWithFallbackIdentity(cwd);
  // Build nested trees using a temporary index file so HEAD and working tree are untouched.
  const tmpIdx = path.join(os.tmpdir(), `ai-workflow-idx-${process.pid}-${crypto.randomBytes(6).toString('hex')}`);
  const idxEnv = { ...env, GIT_INDEX_FILE: tmpIdx };
  try {
    const fileEntries = Object.entries(files);
    let treeHash;
    if (fileEntries.length === 0) {
      treeHash = execFileSync('git', ['-C', cwd, 'mktree'], {
        input: '',
        encoding: 'utf8',
        env: idxEnv,
      }).trim();
    } else {
      for (const [relPath, content] of fileEntries) {
        const hashRes = execFileSync('git', ['-C', cwd, 'hash-object', '-w', '--stdin'], {
          input: content,
          encoding: 'utf8',
          env: idxEnv,
        }).trim();
        execFileSync('git', ['-C', cwd, 'update-index', '--add', '--cacheinfo', `100644,${hashRes},${relPath}`], {
          env: idxEnv,
        });
      }
      treeHash = execFileSync('git', ['-C', cwd, 'write-tree'], {
        encoding: 'utf8',
        env: idxEnv,
      }).trim();
    }
    const commitHash = execFileSync('git', ['-C', cwd, 'commit-tree', treeHash, '-m', message], {
      encoding: 'utf8',
      env: idxEnv,
    }).trim();
    const zeroOid = zeroOidForRepo(cwd);
    // Create-only update refuses to overwrite any existing or dangling ref.
    execFileSync('git', ['-C', cwd, 'update-ref', `refs/heads/${branchName}`, commitHash, zeroOid], {
      env: idxEnv,
    });
    return commitHash;
  } finally {
    try { fs.unlinkSync(tmpIdx); } catch { /* ignore */ }
  }
}

function initLedgers(cwd, config) {
  if (!isGitWorkTree(cwd)) {
    return { skipped: true, reason: 'Not a Git repository', created: [], existing: [], problems: [], pushHint: null };
  }
  const check = inspectLocalLedgers(cwd, config);
  if (check.problems.length > 0) {
    return { skipped: false, created: [], existing: check.existing, problems: check.problems, pushHint: null };
  }

  const created = [];
  if (!check.planIds.exists) {
    createOrphanBranch(cwd, check.planIdsBranch, {}, PLAN_ID_BOOTSTRAP_SUBJECT);
    created.push(check.planIdsBranch);
  }
  if (!check.orders.exists) {
    createOrphanBranch(cwd, check.ordersBranch, {}, WORK_ORDERS_BOOTSTRAP_SUBJECT);
    created.push(check.ordersBranch);
  }

  const pushHint = created.length > 0 ? `git push origin ${created.join(' ')}` : null;
  return { skipped: false, created, existing: check.existing, problems: [], pushHint };
}

/**
 * Initialize a host repository with config, templates, vendored files, and optional ledger branches.
 */
export function initRepo({
  cwd = process.cwd(),
  preset = 'minimal',
  configPath = CONFIG_DEFAULT_RELPATH,
  source = null,
  pin = null,
  withFactories = false,
  withTemplates = true,
  initLedgersFlag = false,
  force = false,
} = {}) {
  const rootDir = path.resolve(cwd);
  if (!VALID_PRESETS.has(preset)) {
    throw new Error(`Invalid --preset "${preset}". Expected one of: ${Array.from(VALID_PRESETS).join(', ')}`);
  }
  if (isSelfHostRepo(rootDir)) {
    throw new Error(
      `Refusing to vendor ai-workflow into itself (${rootDir}). Use the pinned self-host launcher (\`node scripts/self-host.mjs\`) instead; see docs/self-host.md.`,
    );
  }
  const normConfigPath = assertSafeRelativePath(configPath, '--config-path');
  fs.mkdirSync(rootDir, { recursive: true });

  if (initLedgersFlag && isGitWorkTree(rootDir)) {
    const targetConfigAbs = path.join(rootDir, normConfigPath);
    const { config: preConfig } = tryLoadHostConfig(rootDir, fs.existsSync(targetConfigAbs) ? normConfigPath : null);
    const preCheck = inspectLocalLedgers(rootDir, preConfig);
    if (preCheck.problems.length > 0) {
      return {
        ok: false,
        configPath: normConfigPath,
        sourceRoot: preConfig.skills.sourceRoot || 'ops/agent-skills',
        includeFactories: Boolean(withFactories),
        sourceCommit: null,
        pin,
        wrote: [],
        preserved: [],
        problems: preCheck.problems,
        ledgers: {
          skipped: false,
          created: [],
          existing: preCheck.existing,
          problems: preCheck.problems,
          pushHint: null,
        },
      };
    }
  }

  const resolvedSource = resolveSource({ source, pin });
  const wrote = [];
  const preserved = [];
  let effectiveConfigPath = normConfigPath;

  try {
    const { sourceDir } = resolvedSource;
    const targetConfigAbs = path.join(rootDir, normConfigPath);

    // Avoid creating a second ambiguous config file when another candidate already exists.
    let existingCandidate = null;
    if (!fs.existsSync(targetConfigAbs) && !force) {
      for (const cand of CONFIG_CANDIDATE_RELPATHS) {
        if (cand !== normConfigPath && fs.existsSync(path.join(rootDir, cand))) {
          existingCandidate = cand;
          break;
        }
      }
    }

    if (existingCandidate) {
      effectiveConfigPath = existingCandidate;
      preserved.push(existingCandidate);
    } else if (fs.existsSync(targetConfigAbs) && !force) {
      preserved.push(normConfigPath);
    } else {
      assertNoSymlinkAncestors(rootDir, normConfigPath);
      const presetPath = path.join(sourceDir, 'config', 'examples', `${preset}.json`);
      if (!fs.existsSync(presetPath)) {
        throw new Error(`Preset file not found: ${presetPath}`);
      }
      const raw = JSON.parse(fs.readFileSync(presetPath, 'utf8'));
      const configDirPosix = path.posix.dirname(normConfigPath);
      let schemaRel = path.posix.relative(configDirPosix === '.' ? '' : configDirPosix, SCHEMA_RELPATH);
      if (!schemaRel.startsWith('./') && !schemaRel.startsWith('../')) schemaRel = `./${schemaRel}`;
      raw.$schema = schemaRel;

      raw.project = raw.project && typeof raw.project === 'object' ? { ...raw.project } : {};
      raw.project.name = sanitizeProjectName(path.basename(rootDir));

      const ghOrigin = detectGitHubOrigin(rootDir);
      if (ghOrigin) {
        raw.project.owner = ghOrigin.owner;
        raw.project.repo = ghOrigin.repo;
      } else {
        if (typeof raw.project.owner === 'string' && raw.project.owner === 'example-org') {
          delete raw.project.owner;
        }
        if (typeof raw.project.repo === 'string' && raw.project.repo.startsWith('example-org/')) {
          delete raw.project.repo;
        }
      }

      if (raw.skills && Array.isArray(raw.skills.domains)) {
        raw.skills = {
          ...raw.skills,
          domains: raw.skills.domains.filter((d) => d && typeof d.path === 'string' && fs.existsSync(path.join(rootDir, d.path))),
        };
      }

      if (raw.features || withFactories) {
        raw.features = { ...(raw.features || {}), factories: Boolean(withFactories) };
      }

      const validation = validateConfigObject(raw);
      if (!validation.ok) {
        throw new Error(`Generated config failed validation: ${validation.errors.join('; ')}`);
      }
      const cfgBuf = Buffer.from(`${JSON.stringify(raw, null, 2)}\n`, 'utf8');
      if (writeOrdinaryFile(rootDir, normConfigPath, cfgBuf, false)) {
        wrote.push(normConfigPath);
      }
    }

    if (withTemplates) {
      for (const [srcRel, dstRel] of TEMPLATE_FILES) {
        const srcAbs = path.join(sourceDir, srcRel);
        if (!fs.existsSync(srcAbs)) continue;
        const dstAbs = path.join(rootDir, dstRel);
        assertNoSymlinkAncestors(rootDir, dstRel);
        if (fs.existsSync(dstAbs) && !force) {
          preserved.push(dstRel);
          continue;
        }
        if (writeOrdinaryFile(rootDir, dstRel, fs.readFileSync(srcAbs), false)) {
          wrote.push(dstRel);
        }
      }
    }
  } finally {
    resolvedSource.cleanup();
  }

  const syncRes = syncRepo({
    cwd: rootDir,
    source,
    pin,
    configPath: effectiveConfigPath,
    withFactories: withFactories ? true : undefined,
    check: false,
    force,
  });

  const ledgers = initLedgersFlag
    ? initLedgers(rootDir, loadConfig({ cwd: rootDir, configPath: effectiveConfigPath, requireExists: true }))
    : null;
  const ledgerProblems = ledgers?.problems ?? [];

  return {
    ok: syncRes.ok && ledgerProblems.length === 0,
    configPath: effectiveConfigPath,
    sourceRoot: syncRes.sourceRoot,
    includeFactories: syncRes.includeFactories,
    sourceCommit: syncRes.sourceCommit,
    pin: syncRes.pin,
    wrote: [...wrote, ...syncRes.wrote],
    preserved: [...preserved, ...syncRes.preserved],
    problems: [...syncRes.problems, ...ledgerProblems],
    ledgers,
  };
}

/**
 * Run read-only health checks against a host repository.
 */
export function doctorRepo({ cwd = process.cwd(), configPath = null } = {}) {
  const rootDir = path.resolve(cwd);
  const checks = [];
  const push = (id, status, message, details = undefined) => {
    checks.push(details !== undefined ? { id, status, message, details } : { id, status, message });
  };

  // 1. Node runtime
  const major = Number.parseInt(process.versions.node.split('.')[0], 10);
  if (Number.isFinite(major) && major >= 20) {
    push('runtime.node', 'pass', `Node.js ${process.versions.node} (>=20)`);
  } else {
    push('runtime.node', 'fail', `Node.js ${process.versions.node} is below required >=20`);
  }

  // 2. git availability
  const gitVer = spawnSync('git', ['--version'], { encoding: 'utf8' });
  if (gitVer.status === 0) {
    push('runtime.git', 'pass', gitVer.stdout.trim());
  } else {
    push('runtime.git', 'fail', 'git binary is unavailable');
  }

  // 3. gh availability (optional)
  const ghVer = spawnSync('gh', ['--version'], { encoding: 'utf8' });
  if (ghVer.status === 0) {
    push('runtime.gh', 'pass', ghVer.stdout.split('\n')[0].trim());
  } else {
    push('runtime.gh', 'warn', 'gh CLI not installed (optional for local-only checks, required for GitHub PR/Issue operations)');
  }

  // 4. Config validation & protected floor
  let config = null;
  let configValid = false;
  try {
    const loaded = loadConfig({ cwd: rootDir, configPath, requireExists: true });
    const protectedSet = new Set(loaded.paths?.protected ?? []);
    const missingFloor = BASE_PROTECTED_PATHS.filter((p) => !protectedSet.has(p));
    if (missingFloor.length > 0) {
      push('config.valid', 'fail', 'Config is missing BASE_PROTECTED_PATHS entries', missingFloor);
    } else {
      config = loaded;
      configValid = true;
      push('config.valid', 'pass', `Config valid (default branch: ${loaded.branches.default})`);
    }
  } catch (err) {
    push('config.valid', 'fail', err instanceof Error ? err.message : String(err));
  }

  const lockState = readLockfileState(rootDir);
  const lock = lockState.state === 'ok' ? lockState.lock : null;
  const rawConfigSourceRoot = configValid ? (config.skills.sourceRoot || 'ops/agent-skills') : null;
  const configSourceRootUnsafe = rawConfigSourceRoot !== null && !isSafeRelativePath(rawConfigSourceRoot);
  const normalizedConfigSourceRoot = rawConfigSourceRoot !== null && !configSourceRootUnsafe
    ? assertSafeRelativePath(rawConfigSourceRoot, 'skills.sourceRoot')
    : null;
  const rawFallbackSourceRoot = normalizedConfigSourceRoot || lock?.sourceRoot || 'ops/agent-skills';
  const sourceRoot = isSafeRelativePath(rawFallbackSourceRoot)
    ? assertSafeRelativePath(rawFallbackSourceRoot, 'skills.sourceRoot')
    : 'ops/agent-skills';
  const generatedTargets = config?.skills?.generatedTargets || ['.agents/skills', '.claude/skills'];
  const includeFactories = typeof lock?.includeFactories === 'boolean'
    ? lock.includeFactories
    : Boolean(config?.features?.factories);

  // 5. Symlink check
  const symlinkDirs = Array.from(new Set([SCRIPTS_DIR_RELPATH, '.collab', sourceRoot, ...generatedTargets]));
  const symlinks = [];
  for (const dir of symlinkDirs) {
    symlinks.push(...findSymlinksInTree(rootDir, dir));
  }
  if (symlinks.length === 0) {
    push('symlinks.none', 'pass', 'No symlinks found in managed workflow directories');
  } else {
    push('symlinks.none', 'fail', `Forbidden symlinks detected (${symlinks.length})`, symlinks);
  }

  // 6. Executable bits
  const requiredExecs = [
    `${SCRIPTS_DIR_RELPATH}/handshake.sh`,
    `${SCRIPTS_DIR_RELPATH}/verify-local-ci.sh`,
    `${sourceRoot}/core/git-handshake/scripts/handshake.sh`,
    `${generatedTargets[0]}/git-handshake/scripts/handshake.sh`,
  ];
  if (includeFactories) {
    requiredExecs.push(
      `${sourceRoot}/factories/review-factory/scripts/scan.sh`,
      `${sourceRoot}/factories/review-factory/scripts/watch.sh`,
    );
  }
  const execProblems = [];
  for (const rel of requiredExecs) {
    const abs = path.join(rootDir, rel);
    let lst;
    try {
      lst = fs.lstatSync(abs);
    } catch {
      execProblems.push(`missing: ${rel}`);
      continue;
    }
    if (lst.isSymbolicLink()) {
      execProblems.push(`symlink: ${rel}`);
    } else if (!lst.isFile()) {
      execProblems.push(`not a file: ${rel}`);
    } else if ((lst.mode & 0o111) === 0) {
      execProblems.push(`not executable: ${rel}`);
    }
  }
  if (execProblems.length === 0) {
    push('executables.bits', 'pass', `All ${requiredExecs.length} required scripts are present and executable`);
  } else {
    push('executables.bits', 'fail', `Executable script check failed (${execProblems.length})`, execProblems);
  }

  // 7. Skills sync parity
  try {
    const regAbs = path.join(rootDir, sourceRoot, 'registry.json');
    if (!fs.existsSync(regAbs)) {
      push('skills.sync', 'fail', `Missing skill registry: ${sourceRoot}/registry.json`);
    } else {
      const skillRes = syncAgentSkills({ rootDir, configPath: configValid ? configPath : null, check: true });
      if (skillRes.ok) {
        push('skills.sync', 'pass', 'Skill registry and generated mirrors are in sync');
      } else {
        push('skills.sync', 'fail', `Skill sync issues detected (${skillRes.problems.length})`, skillRes.problems);
      }
    }
  } catch (err) {
    push('skills.sync', 'fail', err instanceof Error ? err.message : String(err));
  }

  // 8. Lockfile integrity
  if (configSourceRootUnsafe) {
    push('lockfile.integrity', 'fail', `Unsafe skills.sourceRoot in config: ${String(rawConfigSourceRoot)}`);
  } else if (lockState.state === 'missing') {
    push('lockfile.integrity', 'warn', `Lockfile not found (${LOCKFILE_RELPATH}); run \`ai-workflow sync\` to generate`);
  } else if (lockState.state !== 'ok') {
    push('lockfile.integrity', 'fail', lockState.detail);
  } else {
    const lockRes = validateLockfileIntegrity({
      rootDir,
      lock,
      expectedSourceRoot: normalizedConfigSourceRoot,
      enforceExpectedSet: false,
    });
    if (lockRes.problems.length === 0) {
      const count = Object.keys(lock.managedFiles).length;
      push('lockfile.integrity', 'pass', `All ${count} lockfile-tracked files match SHA-256 and mode`);
    } else {
      push('lockfile.integrity', 'fail', `Lockfile integrity failed (${lockRes.problems.length})`, lockRes.problems);
    }
  }

  // 9. Git repository & ledger branches
  if (!isGitWorkTree(rootDir)) {
    push('git.repo', 'warn', 'Directory is not a Git repository');
  } else {
    const defaultBranch = config?.branches?.default || 'main';
    const ledgerCheck = inspectLocalLedgers(rootDir, config);
    const hasDefault = branchExists(rootDir, defaultBranch);
    const hasOrders = ledgerCheck.orders.exists;
    const hasPlanIds = ledgerCheck.planIds.exists;
    const hasOriginDefault = spawnSync(
      'git',
      ['-C', rootDir, 'show-ref', '--verify', '--quiet', `refs/remotes/origin/${defaultBranch}`],
    ).status === 0;
    if (ledgerCheck.problems.length > 0) {
      push('git.repo', 'fail', `Malformed ledger ref(s) (${ledgerCheck.problems.length})`, ledgerCheck.problems);
    } else {
      const missingNotes = [];
      if (!hasDefault) missingNotes.push(`local branch ${defaultBranch}`);
      if (!hasOriginDefault) missingNotes.push(`remote origin/${defaultBranch}`);
      if (!hasOrders) missingNotes.push(`ledger ${ledgerCheck.ordersBranch}`);
      if (!hasPlanIds) missingNotes.push(`ledger ${ledgerCheck.planIdsBranch}`);
      if (missingNotes.length === 0) {
        push('git.repo', 'pass', `Git repository ready (${defaultBranch}, origin/${defaultBranch}, ${ledgerCheck.orders.existingLabel}, ${ledgerCheck.planIds.existingLabel})`);
      } else {
        push('git.repo', 'warn', `Missing optional/uninitialized refs: ${missingNotes.join(', ')}`);
      }
    }
  }

  // 10. Module manifest and version compatibility (read-only)
  const modRes = listModules({ cwd: rootDir, verifyFiles: true });
  if (!modRes.ok) {
    push(
      'modules.compat',
      'fail',
      `Module compatibility check failed (${modRes.problems.length})`,
      modRes.problems.map((p) => `${p.code}: ${p.message}`),
    );
  } else if (modRes.legacy) {
    push(
      'modules.compat',
      'pass',
      `Legacy v0.1 host install readable (lockfile schemaVersion ${modRes.legacyInfo.schemaVersion}, packageVersion ${modRes.legacyInfo.packageVersion}, ${modRes.legacyInfo.managedFileCount} managed file(s))`,
    );
  } else if (!modRes.present) {
    push('modules.compat', 'warn', 'No module manifest or v0.1 lockfile found');
  } else {
    push(
      'modules.compat',
      'pass',
      `All ${modRes.modules.length} module(s) compatible and verified (${modRes.layout} layout, contract v${modRes.manifest.contractVersion})`,
    );
  }

  const fails = checks.filter((c) => c.status === 'fail').length;
  const warns = checks.filter((c) => c.status === 'warn').length;
  return { ok: fails === 0, fails, warns, checks };
}

function formatHelp() {
  return `ai-workflow — cross-model Git-native AI collaboration CLI

Usage:
  ai-workflow init         [options]
  ai-workflow sync         [options]
  ai-workflow doctor       [options]
  ai-workflow modules list [options]
  ai-workflow --help | --version

init options:
  --cwd <dir>            Target repository directory (default: cwd)
  --preset <name>        minimal | node-ts | python | go (default: minimal)
  --config-path <path>   Relative config path (default: .collab/config.json)
  --source <path>        Source ai-workflow directory (default: installed package)
  --pin <ref>            Pin vendoring snapshot to a Git tag or commit SHA in --source
  --with-factories       Include optional polling-mode builder/review factory skills
  --no-templates         Skip scaffolding AGENTS.md, CLAUDE.md, GEMINI.md, docs/work-order-template.md
  --init-ledgers         Create local orphan plan-ids and work-orders branches if missing
  --force                Overwrite existing config, templates, and starter rules.md
  --json                 Emit JSON output

sync options:
  --cwd <dir>            Target repository directory (default: cwd)
  --source <path>        Source ai-workflow directory (default: installed package)
  --pin <ref>            Pin vendoring snapshot to a Git tag or commit SHA in --source
  --config <path>        Explicit config file path
  --with-factories       Include optional factory skills
  --no-factories         Exclude optional factory skills
  --check                Verify lockfile & skill mirrors without writing files
  --force                Overwrite user-owned starter decision-agent rules.md
  --json                 Emit JSON output

doctor options:
  --cwd <dir>            Target repository directory (default: cwd)
  --config <path>        Explicit config file path
  --json                 Emit JSON output

modules list options:
  --cwd <dir>            Target repository directory (default: cwd)
  --layout <name>        local | vendored (default: auto-detect with legacy v0.1 fallback)
  --manifest <path>      Explicit repository-relative manifest path
  --json                 Emit JSON output
`;
}

export function parseArgs(argv) {
  const args = [...argv];
  if (args.length === 0 || args[0] === '--help' || args[0] === '-h' || args[0] === 'help') {
    return { command: 'help', opts: {} };
  }
  if (args[0] === '--version' || args[0] === '-v') {
    return { command: 'version', opts: {} };
  }
  const command = args.shift();
  if (!['init', 'sync', 'doctor', 'modules'].includes(command)) {
    throw new Error(`Unknown command: ${command}. Expected init, sync, doctor, or modules.`);
  }
  if (command === 'modules') {
    const subcommand = args.shift();
    if (!subcommand) {
      throw new Error('Missing modules subcommand. Expected list.');
    }
    if (subcommand === '--help' || subcommand === '-h') {
      return { command: 'help', opts: {} };
    }
    if (subcommand !== 'list') {
      throw new Error(`Unknown modules subcommand: ${subcommand}. Expected list.`);
    }
    const opts = { subcommand: 'list', cwd: process.cwd(), json: false };
    for (let i = 0; i < args.length; i += 1) {
      const arg = args[i];
      if (arg === '--help' || arg === '-h') return { command: 'help', opts: {} };
      if (arg === '--json') opts.json = true;
      else if (arg === '--cwd' && args[i + 1]) { opts.cwd = args[i + 1]; i += 1; }
      else if (arg === '--layout' && args[i + 1]) { opts.layout = args[i + 1]; i += 1; }
      else if (arg === '--manifest' && args[i + 1]) { opts.manifestPath = args[i + 1]; i += 1; }
      else throw new Error(`Unknown or incomplete option: ${arg}`);
    }
    return { command, opts };
  }
  const opts = { cwd: process.cwd(), json: false };
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === '--help' || arg === '-h') return { command: 'help', opts: {} };
    if (arg === '--json') opts.json = true;
    else if (arg === '--force') opts.force = true;
    else if (arg === '--check') opts.check = true;
    else if (arg === '--with-factories') opts.withFactories = true;
    else if (arg === '--no-factories') opts.withFactories = false;
    else if (arg === '--no-templates') opts.withTemplates = false;
    else if (arg === '--init-ledgers') opts.initLedgersFlag = true;
    else if (arg === '--cwd' && args[i + 1]) { opts.cwd = args[i + 1]; i += 1; }
    else if (arg === '--preset' && args[i + 1]) { opts.preset = args[i + 1]; i += 1; }
    else if (arg === '--config-path' && args[i + 1]) { opts.configPath = args[i + 1]; i += 1; }
    else if (arg === '--config' && args[i + 1]) { opts.configPath = args[i + 1]; i += 1; }
    else if (arg === '--source' && args[i + 1]) { opts.source = args[i + 1]; i += 1; }
    else if (arg === '--pin' && args[i + 1]) { opts.pin = args[i + 1]; i += 1; }
    else throw new Error(`Unknown or incomplete option: ${arg}`);
  }
  return { command, opts };
}

export function runCli(argv, io = { out: (s) => console.log(s), err: (s) => console.error(s) }) {
  const { command, opts } = parseArgs(argv);
  if (command === 'help') {
    io.out(formatHelp().trimEnd());
    return 0;
  }
  if (command === 'version') {
    io.out(readPackageVersion());
    return 0;
  }
  if (command === 'init') {
    const res = initRepo({
      cwd: opts.cwd,
      preset: opts.preset ?? 'minimal',
      configPath: opts.configPath ?? CONFIG_DEFAULT_RELPATH,
      source: opts.source ?? null,
      pin: opts.pin ?? null,
      withFactories: Boolean(opts.withFactories),
      withTemplates: opts.withTemplates !== false,
      initLedgersFlag: Boolean(opts.initLedgersFlag),
      force: Boolean(opts.force),
    });
    if (opts.json) {
      io.out(JSON.stringify(res, null, 2));
    } else if (!res.ok && res.wrote.length === 0) {
      io.err(`Initialization rejected (${res.problems.length} problem(s)); no files or ledger refs were modified.`);
      for (const p of res.problems) io.err(`ERROR: ${p}`);
    } else if (!res.ok) {
      io.err(`Initialization incomplete (${res.problems.length} problem(s)); wrote ${res.wrote.length} file(s), preserved ${res.preserved.length} existing file(s).`);
      if (res.ledgers?.pushHint) {
        io.err(`Created local ledger branch(es): ${res.ledgers.created.join(', ')}`);
      }
      for (const p of res.problems) io.err(`ERROR: ${p}`);
    } else {
      io.out(`Initialized ai-workflow (config: ${res.configPath}, sourceRoot: ${res.sourceRoot}, factories: ${res.includeFactories ? 'on' : 'off'})`);
      io.out(`Wrote ${res.wrote.length} file(s); preserved ${res.preserved.length} existing file(s).`);
      if (res.ledgers?.pushHint) {
        io.out(`Created local ledger branch(es): ${res.ledgers.created.join(', ')}`);
        io.out(`To publish them: ${res.ledgers.pushHint}`);
      }
    }
    return res.ok ? 0 : 1;
  }
  if (command === 'sync') {
    const res = syncRepo({
      cwd: opts.cwd,
      source: opts.source ?? null,
      pin: opts.pin ?? null,
      configPath: opts.configPath ?? null,
      withFactories: opts.withFactories,
      check: Boolean(opts.check),
      force: Boolean(opts.force),
    });
    if (opts.json) {
      io.out(JSON.stringify(res, null, 2));
    } else if (res.mode === 'check') {
      if (res.ok) io.out('SYNC_OK');
      else {
        const schema = res.schemaProblems ?? [];
        const integrity = res.integrityProblems ?? [];
        const version = res.versionMismatches ?? [];
        for (const p of schema) io.err(`DRIFT: ${p}`);
        for (const p of integrity) io.err(`DRIFT: ${p}`);
        for (const p of version) io.err(`VERSION_MISMATCH: ${p}`);
        if (!res.schemaProblems && !res.integrityProblems && !res.versionMismatches) {
          for (const p of res.problems) io.err(`DRIFT: ${p}`);
        }
      }
    } else if (!res.ok) {
      const removedCount = Array.isArray(res.removed) ? res.removed.length : 0;
      const statusLabel = res.conflicts?.length
        ? 'Sync rejected (conflicts)'
        : (res.rolledBack ? 'Sync failed (rolled back)' : 'Sync failed');
      io.err(`${statusLabel} (sourceRoot: ${res.sourceRoot}, factories: ${res.includeFactories ? 'on' : 'off'}, wrote: ${res.wrote.length}, removed: ${removedCount}, preserved: ${res.preserved.length})`);
      for (const p of res.problems) io.err(`ERROR: ${p}`);
    } else {
      const removedList = Array.isArray(res.removed) ? res.removed : [];
      io.out(`Synced ai-workflow (sourceRoot: ${res.sourceRoot}, factories: ${res.includeFactories ? 'on' : 'off'}, wrote: ${res.wrote.length}, removed: ${removedList.length}, preserved: ${res.preserved.length})`);
      for (const r of removedList) io.out(`removed ${r}`);
    }
    return res.ok ? 0 : 1;
  }
  if (command === 'doctor') {
    const res = doctorRepo({ cwd: opts.cwd, configPath: opts.configPath ?? null });
    if (opts.json) {
      io.out(JSON.stringify(res, null, 2));
    } else {
      for (const c of res.checks) {
        const tag = c.status === 'pass' ? 'PASS' : c.status === 'warn' ? 'WARN' : 'FAIL';
        io.out(`[${tag}] ${c.id}: ${c.message}`);
        if (Array.isArray(c.details)) {
          for (const d of c.details) io.out(`       - ${d}`);
        }
      }
      io.out(res.ok ? `DOCTOR_OK (${res.warns} warning(s))` : `DOCTOR_FAIL (${res.fails} failure(s), ${res.warns} warning(s))`);
    }
    return res.ok ? 0 : 1;
  }
  if (command === 'modules' && opts.subcommand === 'list') {
    const res = listModules({
      cwd: opts.cwd,
      layout: opts.layout ?? null,
      manifestPath: opts.manifestPath ?? null,
      verifyFiles: true,
    });
    if (opts.json) {
      io.out(JSON.stringify(res, null, 2));
    } else if (!res.ok) {
      io.err(`MODULES_FAIL (${res.problems.length} problem(s))`);
      for (const p of res.problems) io.err(`ERROR: ${p.code}: ${p.message}`);
    } else if (!res.present) {
      io.out('MODULES_NONE (no module manifest or v0.1 lockfile found)');
    } else if (res.legacy) {
      io.out(`Layout: ${res.layout} (${res.manifestPath})`);
      io.out(`- legacy-v0.1-host@${res.legacyInfo.packageVersion} schemaVersion=${res.legacyInfo.schemaVersion} files=${res.legacyInfo.managedFileCount} verified=yes`);
      io.out('MODULES_OK (legacy-v0.1, read-only)');
    } else {
      io.out(`Layout: ${res.layout} (${res.manifestPath})`);
      io.out(`Distribution: ${res.manifest.distribution}@${res.manifest.distributionVersion} contract=${res.manifest.contractVersion}`);
      io.out(`Load order: ${res.loadOrder.join(' -> ')}`);
      for (const mod of res.modules) {
        const deps = mod.dependencies.length > 0
          ? mod.dependencies.map((d) => `${d.name}(contract:${d.contractMajor},>=${d.minVersion})`).join(', ')
          : 'none';
        io.out(`- ${mod.name}@${mod.version} contract=${mod.contractVersion} files=${mod.fileCount} verified=${mod.verified ? 'yes' : 'no'} deps=[${deps}]`);
      }
      io.out(`MODULES_OK (${res.modules.length} module(s), ${res.layout} layout)`);
    }
    return res.ok ? 0 : 1;
  }
  return 1;
}

const isEntrypoint = process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isEntrypoint) {
  try {
    process.exitCode = runCli(process.argv.slice(2));
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    process.exitCode = 1;
  }
}
