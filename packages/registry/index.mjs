// Module manifest validator, pinned distribution inventory inspector, compatibility checker,
// and deterministic trusted file resolver for ai-workflow.
// Read-only layer: zero external runtime dependencies, zero network/subprocess/write calls,
// zero dynamic imports or execution of module files. Depends only on packages/contracts.

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  CONTRACT_MAJOR_VERSION,
  assertSupportedMajor,
  isCommitOid,
  parseSemver,
} from '../contracts/index.mjs';

export const MODULE_MANIFEST_SCHEMA = 'ai-workflow.module-manifest';
export const MODULE_MANIFEST_MAJOR_VERSION = 1;
export const MODULE_MANIFEST_VERSION = '1.0.0';

export const LOCAL_MANIFEST_RELPATH = 'packages/registry/manifest.json';
export const VENDORED_MANIFEST_RELPATH = '.collab/modules.manifest.json';
export const LEGACY_LOCKFILE_RELPATH = '.collab/ai-workflow.lock.json';

export const SUPPORTED_LAYOUTS = Object.freeze(['local', 'vendored']);

const SHA256_HEX_RE = /^[0-9a-f]{64}$/;
const SHA1_OID_RE = /^[0-9a-f]{40}$/;
const MODULE_NAME_RE = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/;
const DIST_NAME_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;

const MANIFEST_ALLOWED_KEYS = new Set([
  'schema',
  'version',
  'distribution',
  'distributionVersion',
  'contractVersion',
  'sourceCommit',
  'pin',
  'modules',
]);

const MODULE_ALLOWED_KEYS = new Set([
  'name',
  'version',
  'contractVersion',
  'description',
  'entrypoint',
  'vendoredEntrypoint',
  'dependencies',
  'files',
]);

const DEP_ALLOWED_KEYS = new Set([
  'name',
  'contractMajor',
  'minVersion',
]);

const FILE_ALLOWED_KEYS = new Set([
  'path',
  'vendoredPath',
  'sha256',
  'executable',
]);

const LEGACY_LOCKFILE_ALLOWED_KEYS = new Set([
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

const LEGACY_ENTRY_ALLOWED_KEYS = new Set(['sha256', 'executable']);

export class RegistryValidationError extends Error {
  /**
   * @param {string} code
   * @param {string} message
   * @param {string | null} [field]
   * @param {string | null} [moduleName]
   */
  constructor(code, message, field = null, moduleName = null) {
    super(`${code}: ${message}`);
    this.name = 'RegistryValidationError';
    this.code = code;
    this.field = field;
    this.moduleName = moduleName;
  }
}

function makeProblem(code, message, field = null, moduleName = null) {
  return Object.freeze({ code, message, field, moduleName });
}

function fail(code, message, field = null, moduleName = null) {
  throw new RegistryValidationError(code, message, field, moduleName);
}

function codeUnitCompare(a, b) {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function safeDisplay(value) {
  try {
    return String(value);
  } catch {
    return Object.prototype.toString.call(value);
  }
}

function detectObjectFormat(oid) {
  if (typeof oid !== 'string') return null;
  if (SHA256_HEX_RE.test(oid)) return 'sha256';
  if (SHA1_OID_RE.test(oid)) return 'sha1';
  return null;
}

/**
 * Validate a strict normalized POSIX relative path with no traversal, backslashes,
 * drive prefixes, NUL bytes, leading `./`, trailing `/`, or duplicate slashes.
 * @param {unknown} rel
 * @returns {boolean}
 */
export function isNormalizedSafeRelativePath(rel) {
  if (typeof rel !== 'string' || rel.length === 0 || rel.includes('\0')) return false;
  if (rel.includes('\\') || path.isAbsolute(rel) || /^[A-Za-z]:/.test(rel)) return false;
  if (rel.startsWith('./') || rel.endsWith('/') || rel.includes('//')) return false;
  const norm = path.posix.normalize(rel);
  if (norm !== rel || norm === '.' || norm === '..' || norm.startsWith('../') || norm.startsWith('/')) {
    return false;
  }
  return true;
}

function compareSemver(a, b) {
  if (a.major !== b.major) return a.major - b.major;
  if (a.minor !== b.minor) return a.minor - b.minor;
  return a.patch - b.patch;
}

function tryParseSemver(value) {
  try {
    return { ok: true, parsed: parseSemver(value) };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

function isValidPin(pin) {
  if (pin === null) return true;
  if (typeof pin !== 'string' || pin.trim().length === 0) return false;
  return !pin.startsWith('-') && !/[\s\0]/.test(pin);
}

function checkUnknownKeys(obj, allowed, label, problems, moduleName = null) {
  for (const key of Object.keys(obj)) {
    if (!allowed.has(key)) {
      problems.push(makeProblem(
        'UNKNOWN_FIELD',
        `Unexpected field "${key}" in ${label}`,
        `${label}.${key}`,
        moduleName,
      ));
    }
  }
}

function lstatNoSymlinkAncestors(realRoot, relPath) {
  const parts = relPath.split('/');
  let cur = realRoot;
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

function isStrictlyInsideRoot(realRoot, candidateAbs) {
  const prefix = realRoot.endsWith(path.sep) ? realRoot : `${realRoot}${path.sep}`;
  return candidateAbs.startsWith(prefix);
}

function sha256Buffer(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function resolveRealRoot(rootDir) {
  if (typeof rootDir !== 'string' || rootDir.trim().length === 0) {
    fail('MISSING_FIELD', 'rootDir must be a non-empty string', 'rootDir');
  }
  const abs = path.resolve(rootDir);
  let lst;
  try {
    lst = fs.statSync(abs);
  } catch (err) {
    fail('MISSING_FILE', `Selected root directory does not exist or cannot be read: ${abs} (${err?.message || String(err)})`, 'rootDir');
  }
  if (!lst.isDirectory()) {
    fail('NOT_REGULAR_FILE', `Selected root path is not a directory: ${abs}`, 'rootDir');
  }
  return fs.realpathSync(abs);
}

function readRegularFileNoEscape(realRoot, relPath, label, moduleName = null) {
  if (!isNormalizedSafeRelativePath(relPath)) {
    return {
      ok: false,
      problem: makeProblem('PATH_TRAVERSAL', `Unsafe relative ${label} path: ${safeDisplay(relPath)}`, label, moduleName),
    };
  }
  const stat = lstatNoSymlinkAncestors(realRoot, relPath);
  if (stat.state === 'missing') {
    return {
      ok: false,
      problem: makeProblem('MISSING_FILE', `Missing ${label}: ${relPath}`, label, moduleName),
    };
  }
  if (stat.state === 'symlink') {
    return {
      ok: false,
      problem: makeProblem('SYMLINK_FORBIDDEN', `Refusing to traverse or read symlink (${stat.path}) for ${label}: ${relPath}`, label, moduleName),
    };
  }
  if (stat.state === 'not-directory') {
    return {
      ok: false,
      problem: makeProblem('NOT_REGULAR_FILE', `Parent path is not a directory (${stat.path}) for ${label}: ${relPath}`, label, moduleName),
    };
  }
  if (stat.state === 'error') {
    return {
      ok: false,
      problem: makeProblem('MISSING_FILE', `Unable to inspect ${label} "${relPath}": ${stat.error}`, label, moduleName),
    };
  }
  if (!stat.lst.isFile()) {
    return {
      ok: false,
      problem: makeProblem('NOT_REGULAR_FILE', `${label} is not a regular file: ${relPath}`, label, moduleName),
    };
  }
  let realAbs;
  try {
    realAbs = fs.realpathSync(stat.abs);
  } catch (err) {
    return {
      ok: false,
      problem: makeProblem('MISSING_FILE', `Unable to resolve realpath for ${label} "${relPath}": ${err?.message || String(err)}`, label, moduleName),
    };
  }
  if (!isStrictlyInsideRoot(realRoot, realAbs)) {
    return {
      ok: false,
      problem: makeProblem('PATH_TRAVERSAL', `Resolved ${label} escapes selected root: ${relPath}`, label, moduleName),
    };
  }
  let buf;
  try {
    buf = fs.readFileSync(realAbs);
  } catch (err) {
    return {
      ok: false,
      problem: makeProblem('MISSING_FILE', `Unable to read ${label} "${relPath}": ${err?.message || String(err)}`, label, moduleName),
    };
  }
  return {
    ok: true,
    realAbs,
    lst: stat.lst,
    buf,
  };
}

function findPrefixCollisions(paths) {
  const pathSet = paths instanceof Set ? paths : new Set(paths);
  const sorted = Array.from(pathSet).sort(codeUnitCompare);
  const collisions = [];
  for (const p of sorted) {
    let idx = p.indexOf('/');
    while (idx !== -1) {
      const ancestor = p.slice(0, idx);
      if (pathSet.has(ancestor)) {
        collisions.push([ancestor, p]);
      }
      idx = p.indexOf('/', idx + 1);
    }
  }
  return collisions;
}

function findDependencyCycle(moduleMap) {
  const names = Array.from(moduleMap.keys()).sort(codeUnitCompare);
  const WHITE = 0;
  const GRAY = 1;
  const BLACK = 2;
  const color = new Map(names.map((n) => [n, WHITE]));
  const stack = [];
  const stackIndex = new Map();

  for (const rootName of names) {
    if (color.get(rootName) !== WHITE) continue;
    const rootDeps = [...moduleMap.get(rootName).dependencies]
      .sort((a, b) => codeUnitCompare(a.name, b.name));
    color.set(rootName, GRAY);
    stackIndex.set(rootName, stack.length);
    stack.push(rootName);
    const frames = [{ name: rootName, deps: rootDeps, nextDep: 0 }];

    while (frames.length > 0) {
      const frame = frames[frames.length - 1];
      if (frame.nextDep >= frame.deps.length) {
        frames.pop();
        stack.pop();
        stackIndex.delete(frame.name);
        color.set(frame.name, BLACK);
        continue;
      }
      const dep = frame.deps[frame.nextDep];
      frame.nextDep += 1;
      if (!moduleMap.has(dep.name)) continue;
      const depColor = color.get(dep.name);
      if (depColor === GRAY) {
        const idx = stackIndex.get(dep.name);
        return [...stack.slice(idx), dep.name];
      }
      if (depColor === WHITE) {
        const nextDeps = [...moduleMap.get(dep.name).dependencies]
          .sort((a, b) => codeUnitCompare(a.name, b.name));
        color.set(dep.name, GRAY);
        stackIndex.set(dep.name, stack.length);
        stack.push(dep.name);
        frames.push({ name: dep.name, deps: nextDeps, nextDep: 0 });
      }
    }
  }
  return null;
}

function computeLoadOrder(moduleMap) {
  const names = Array.from(moduleMap.keys()).sort(codeUnitCompare);
  const inDegree = new Map(names.map((n) => [n, 0]));
  const dependents = new Map(names.map((n) => [n, []]));

  for (const name of names) {
    const mod = moduleMap.get(name);
    const uniqueDeps = new Set(mod.dependencies.map((d) => d.name));
    for (const depName of uniqueDeps) {
      if (!moduleMap.has(depName)) continue;
      inDegree.set(name, inDegree.get(name) + 1);
      dependents.get(depName).push(name);
    }
  }

  const ready = names.filter((n) => inDegree.get(n) === 0).sort(codeUnitCompare);
  const order = [];
  while (ready.length > 0) {
    const current = ready.shift();
    order.push(current);
    const children = dependents.get(current).sort(codeUnitCompare);
    for (const child of children) {
      const nextDeg = inDegree.get(child) - 1;
      inDegree.set(child, nextDeg);
      if (nextDeg === 0) {
        ready.push(child);
        ready.sort(codeUnitCompare);
      }
    }
  }
  return order;
}

/**
 * Validate a module manifest object strictly (schema, versions, contract majors,
 * duplicate names/files, dependency existence, cycles, compatibility, and path safety).
 * Does not touch the filesystem.
 *
 * @param {unknown} rawManifest
 * @param {{ supportedContractMajor?: number }} [options]
 */
export function inspectModuleManifest(rawManifest, { supportedContractMajor = CONTRACT_MAJOR_VERSION } = {}) {
  const problems = [];
  if (!Number.isInteger(supportedContractMajor) || supportedContractMajor < 1) {
    problems.push(makeProblem('INVALID_FORMAT', `supportedContractMajor must be a positive integer (got ${safeDisplay(supportedContractMajor)})`, 'supportedContractMajor'));
    return Object.freeze({ ok: false, manifest: null, loadOrder: Object.freeze([]), problems: Object.freeze(problems) });
  }
  if (!isPlainObject(rawManifest)) {
    problems.push(makeProblem('INVALID_TYPE', 'Module manifest must be a plain JSON object', 'manifest'));
    return Object.freeze({ ok: false, manifest: null, loadOrder: Object.freeze([]), problems: Object.freeze(problems) });
  }

  checkUnknownKeys(rawManifest, MANIFEST_ALLOWED_KEYS, 'manifest', problems);

  if (rawManifest.schema !== MODULE_MANIFEST_SCHEMA) {
    problems.push(makeProblem(
      'INVALID_FORMAT',
      `Manifest schema must be "${MODULE_MANIFEST_SCHEMA}" (got ${safeDisplay(rawManifest.schema)})`,
      'manifest.schema',
    ));
  }

  if (typeof rawManifest.version !== 'string') {
    problems.push(makeProblem('MISSING_FIELD', 'Manifest version is required', 'manifest.version'));
  } else {
    try {
      assertSupportedMajor(rawManifest.version, MODULE_MANIFEST_MAJOR_VERSION);
    } catch (err) {
      const code = err?.code === 'UNKNOWN_MAJOR_VERSION' ? 'UNKNOWN_MAJOR_VERSION' : 'INVALID_FORMAT';
      problems.push(makeProblem(code, err instanceof Error ? err.message : String(err), 'manifest.version'));
    }
  }

  if (typeof rawManifest.distribution !== 'string' || !DIST_NAME_RE.test(rawManifest.distribution)) {
    problems.push(makeProblem(
      'INVALID_FORMAT',
      `Manifest distribution must match lowercase distribution identifier (got ${safeDisplay(rawManifest.distribution)})`,
      'manifest.distribution',
    ));
  }

  const distVer = typeof rawManifest.distributionVersion === 'string'
    ? tryParseSemver(rawManifest.distributionVersion)
    : { ok: false, error: 'distributionVersion must be a semver string' };
  if (!distVer.ok) {
    problems.push(makeProblem('INVALID_FORMAT', `Invalid manifest distributionVersion: ${distVer.error}`, 'manifest.distributionVersion'));
  }

  let manifestContractMajor = null;
  if (typeof rawManifest.contractVersion !== 'string') {
    problems.push(makeProblem('MISSING_FIELD', 'Manifest contractVersion is required', 'manifest.contractVersion'));
  } else {
    try {
      const parsed = assertSupportedMajor(rawManifest.contractVersion, supportedContractMajor);
      manifestContractMajor = parsed.major;
    } catch (err) {
      const code = err?.code === 'UNKNOWN_MAJOR_VERSION' ? 'UNKNOWN_MAJOR_VERSION' : 'INVALID_FORMAT';
      problems.push(makeProblem(code, err instanceof Error ? err.message : String(err), 'manifest.contractVersion'));
    }
  }

  const sourceCommit = rawManifest.sourceCommit === undefined ? null : rawManifest.sourceCommit;
  if (sourceCommit !== null && !isCommitOid(sourceCommit)) {
    problems.push(makeProblem(
      'INVALID_OID',
      'Manifest sourceCommit must be null or a lowercase 64-hex (SHA-256) or 40-hex (SHA-1) commit OID',
      'manifest.sourceCommit',
    ));
  }

  const pin = rawManifest.pin === undefined ? null : rawManifest.pin;
  if (!isValidPin(pin)) {
    problems.push(makeProblem(
      'INVALID_FORMAT',
      `Invalid manifest pin: ${safeDisplay(pin)}`,
      'manifest.pin',
    ));
  }

  if (!Array.isArray(rawManifest.modules)) {
    problems.push(makeProblem('INVALID_TYPE', 'Manifest modules must be an array', 'manifest.modules'));
    return Object.freeze({ ok: false, manifest: null, loadOrder: Object.freeze([]), problems: Object.freeze(problems) });
  }
  if (rawManifest.modules.length === 0) {
    problems.push(makeProblem('MISSING_FIELD', 'Manifest modules array must contain at least one module', 'manifest.modules'));
  }

  const moduleMap = new Map();
  const globalLocalFiles = new Map();
  const globalVendoredFiles = new Map();

  for (let i = 0; i < rawManifest.modules.length; i += 1) {
    const rawMod = rawManifest.modules[i];
    const modLabel = `modules[${i}]`;
    if (!isPlainObject(rawMod)) {
      problems.push(makeProblem('INVALID_TYPE', `${modLabel} must be a plain object`, modLabel));
      continue;
    }
    const name = rawMod.name;
    const modNameForProblem = typeof name === 'string' && name ? name : null;
    checkUnknownKeys(rawMod, MODULE_ALLOWED_KEYS, modLabel, problems, modNameForProblem);

    let validName = false;
    if (typeof name !== 'string' || !MODULE_NAME_RE.test(name)) {
      problems.push(makeProblem(
        'INVALID_FORMAT',
        `${modLabel}.name must be a lowercase kebab-case module name (got ${safeDisplay(name)})`,
        `${modLabel}.name`,
        modNameForProblem,
      ));
    } else if (moduleMap.has(name)) {
      problems.push(makeProblem(
        'DUPLICATE_MODULE',
        `Duplicate module name "${name}" in manifest`,
        `${modLabel}.name`,
        name,
      ));
    } else {
      validName = true;
    }

    const modVer = typeof rawMod.version === 'string'
      ? tryParseSemver(rawMod.version)
      : { ok: false, error: 'version must be a strict X.Y.Z semver string' };
    if (!modVer.ok) {
      problems.push(makeProblem('INVALID_FORMAT', `Invalid version for module "${modNameForProblem || i}": ${modVer.error}`, `${modLabel}.version`, modNameForProblem));
    }

    const modContract = typeof rawMod.contractVersion === 'string'
      ? tryParseSemver(rawMod.contractVersion)
      : { ok: false, error: 'contractVersion must be a strict X.Y.Z semver string' };
    if (!modContract.ok) {
      problems.push(makeProblem('INVALID_FORMAT', `Invalid contractVersion for module "${modNameForProblem || i}": ${modContract.error}`, `${modLabel}.contractVersion`, modNameForProblem));
    } else if (modContract.parsed.major !== supportedContractMajor) {
      problems.push(makeProblem(
        'UNKNOWN_MAJOR_VERSION',
        `Module "${modNameForProblem || i}" declares unsupported contract major ${modContract.parsed.major} in "${rawMod.contractVersion}" (supported: ${supportedContractMajor}.x.y)`,
        `${modLabel}.contractVersion`,
        modNameForProblem,
      ));
    } else if (manifestContractMajor !== null && modContract.parsed.major !== manifestContractMajor) {
      problems.push(makeProblem(
        'INCOMPATIBLE_CONTRACT',
        `Module "${modNameForProblem || i}" contract major ${modContract.parsed.major} does not match manifest contract major ${manifestContractMajor}`,
        `${modLabel}.contractVersion`,
        modNameForProblem,
      ));
    }

    let description = '';
    if (typeof rawMod.description !== 'string' || rawMod.description.trim().length === 0 || /[\r\n\0]/.test(rawMod.description)) {
      problems.push(makeProblem(
        'MISSING_FIELD',
        `Module "${modNameForProblem || i}" description must be a non-empty single-line string`,
        `${modLabel}.description`,
        modNameForProblem,
      ));
    } else {
      description = rawMod.description.trim();
    }

    const entrypoint = rawMod.entrypoint;
    const validEntrypoint = isNormalizedSafeRelativePath(entrypoint);
    if (!validEntrypoint) {
      problems.push(makeProblem(
        'PATH_TRAVERSAL',
        `Module "${modNameForProblem || i}" entrypoint must be a normalized safe relative path (got ${safeDisplay(entrypoint)})`,
        `${modLabel}.entrypoint`,
        modNameForProblem,
      ));
    }

    const hasVendoredEntrypoint = rawMod.vendoredEntrypoint !== undefined;
    let vendoredEntrypoint = null;
    if (hasVendoredEntrypoint) {
      if (!isNormalizedSafeRelativePath(rawMod.vendoredEntrypoint)) {
        problems.push(makeProblem(
          'PATH_TRAVERSAL',
          `Module "${modNameForProblem || i}" vendoredEntrypoint must be a normalized safe relative path (got ${safeDisplay(rawMod.vendoredEntrypoint)})`,
          `${modLabel}.vendoredEntrypoint`,
          modNameForProblem,
        ));
      } else {
        vendoredEntrypoint = rawMod.vendoredEntrypoint;
      }
    }

    const normalizedDeps = [];
    const seenDeps = new Set();
    if (!Array.isArray(rawMod.dependencies)) {
      problems.push(makeProblem('INVALID_TYPE', `Module "${modNameForProblem || i}" dependencies must be an array`, `${modLabel}.dependencies`, modNameForProblem));
    } else {
      for (let d = 0; d < rawMod.dependencies.length; d += 1) {
        const rawDep = rawMod.dependencies[d];
        const depLabel = `${modLabel}.dependencies[${d}]`;
        if (!isPlainObject(rawDep)) {
          problems.push(makeProblem('INVALID_TYPE', `${depLabel} must be a plain object`, depLabel, modNameForProblem));
          continue;
        }
        checkUnknownKeys(rawDep, DEP_ALLOWED_KEYS, depLabel, problems, modNameForProblem);
        if (typeof rawDep.name !== 'string' || !MODULE_NAME_RE.test(rawDep.name)) {
          problems.push(makeProblem('INVALID_FORMAT', `${depLabel}.name must be a valid module name (got ${safeDisplay(rawDep.name)})`, `${depLabel}.name`, modNameForProblem));
          continue;
        }
        if (seenDeps.has(rawDep.name)) {
          problems.push(makeProblem('DUPLICATE_MODULE', `Duplicate dependency "${rawDep.name}" in module "${modNameForProblem || i}"`, `${depLabel}.name`, modNameForProblem));
          continue;
        }
        seenDeps.add(rawDep.name);
        if (!Number.isInteger(rawDep.contractMajor) || rawDep.contractMajor < 1) {
          problems.push(makeProblem('INVALID_FORMAT', `${depLabel}.contractMajor must be a positive integer (got ${safeDisplay(rawDep.contractMajor)})`, `${depLabel}.contractMajor`, modNameForProblem));
        }
        const minVer = typeof rawDep.minVersion === 'string'
          ? tryParseSemver(rawDep.minVersion)
          : { ok: false, error: 'minVersion must be a strict X.Y.Z semver string' };
        if (!minVer.ok) {
          problems.push(makeProblem('INVALID_FORMAT', `Invalid ${depLabel}.minVersion: ${minVer.error}`, `${depLabel}.minVersion`, modNameForProblem));
        }
        normalizedDeps.push(Object.freeze({
          name: rawDep.name,
          contractMajor: rawDep.contractMajor,
          minVersion: rawDep.minVersion,
          parsedMinVersion: minVer.ok ? minVer.parsed : null,
        }));
      }
    }

    const normalizedFiles = [];
    const localFilesByPath = new Map();
    const vendoredFilesByPath = new Map();
    if (!Array.isArray(rawMod.files)) {
      problems.push(makeProblem('INVALID_TYPE', `Module "${modNameForProblem || i}" files must be an array`, `${modLabel}.files`, modNameForProblem));
    } else if (rawMod.files.length === 0) {
      problems.push(makeProblem('MISSING_FIELD', `Module "${modNameForProblem || i}" files must contain at least one file`, `${modLabel}.files`, modNameForProblem));
    } else {
      for (let f = 0; f < rawMod.files.length; f += 1) {
        const rawFile = rawMod.files[f];
        const fileLabel = `${modLabel}.files[${f}]`;
        if (!isPlainObject(rawFile)) {
          problems.push(makeProblem('INVALID_TYPE', `${fileLabel} must be a plain object`, fileLabel, modNameForProblem));
          continue;
        }
        checkUnknownKeys(rawFile, FILE_ALLOWED_KEYS, fileLabel, problems, modNameForProblem);
        const localPath = rawFile.path;
        const vendoredPath = rawFile.vendoredPath === undefined ? localPath : rawFile.vendoredPath;
        const validLocalPath = isNormalizedSafeRelativePath(localPath);
        const validVendoredPath = isNormalizedSafeRelativePath(vendoredPath);
        if (!validLocalPath) {
          problems.push(makeProblem('PATH_TRAVERSAL', `Unsafe ${fileLabel}.path: ${safeDisplay(localPath)}`, `${fileLabel}.path`, modNameForProblem));
        }
        if (!validVendoredPath) {
          problems.push(makeProblem('PATH_TRAVERSAL', `Unsafe ${fileLabel}.vendoredPath: ${safeDisplay(vendoredPath)}`, `${fileLabel}.vendoredPath`, modNameForProblem));
        }
        if (typeof rawFile.sha256 !== 'string' || !SHA256_HEX_RE.test(rawFile.sha256)) {
          problems.push(makeProblem('INVALID_FORMAT', `Invalid ${fileLabel}.sha256 (expected lowercase 64-hex SHA-256)`, `${fileLabel}.sha256`, modNameForProblem));
        }
        const executable = rawFile.executable === undefined ? false : rawFile.executable;
        if (typeof executable !== 'boolean') {
          problems.push(makeProblem('INVALID_TYPE', `${fileLabel}.executable must be a boolean`, `${fileLabel}.executable`, modNameForProblem));
        }
        if (validLocalPath) {
          if (localFilesByPath.has(localPath)) {
            problems.push(makeProblem('DUPLICATE_FILE', `Duplicate local file "${localPath}" in module "${modNameForProblem || i}"`, `${fileLabel}.path`, modNameForProblem));
          } else if (globalLocalFiles.has(localPath)) {
            problems.push(makeProblem('DUPLICATE_FILE', `Local file "${localPath}" claimed by both "${globalLocalFiles.get(localPath)}" and "${modNameForProblem || i}"`, `${fileLabel}.path`, modNameForProblem));
          } else {
            globalLocalFiles.set(localPath, modNameForProblem || String(i));
          }
        }
        if (validVendoredPath) {
          if (vendoredFilesByPath.has(vendoredPath)) {
            problems.push(makeProblem('DUPLICATE_FILE', `Duplicate vendored file "${vendoredPath}" in module "${modNameForProblem || i}"`, `${fileLabel}.vendoredPath`, modNameForProblem));
          } else if (globalVendoredFiles.has(vendoredPath)) {
            problems.push(makeProblem('DUPLICATE_FILE', `Vendored file "${vendoredPath}" claimed by both "${globalVendoredFiles.get(vendoredPath)}" and "${modNameForProblem || i}"`, `${fileLabel}.vendoredPath`, modNameForProblem));
          } else {
            globalVendoredFiles.set(vendoredPath, modNameForProblem || String(i));
          }
        }
        const entry = Object.freeze({
          path: localPath,
          vendoredPath,
          sha256: rawFile.sha256,
          executable: executable === true,
        });
        normalizedFiles.push(entry);
        if (validLocalPath) localFilesByPath.set(localPath, entry);
        if (validVendoredPath) vendoredFilesByPath.set(vendoredPath, entry);
      }
    }

    let resolvedVendoredEntrypoint = vendoredEntrypoint;
    if (validEntrypoint && Array.isArray(rawMod.files) && rawMod.files.length > 0) {
      const entryFile = localFilesByPath.get(entrypoint);
      if (!entryFile) {
        problems.push(makeProblem(
          'MISSING_FILE',
          `Module "${modNameForProblem || i}" entrypoint "${entrypoint}" is not listed in files`,
          `${modLabel}.entrypoint`,
          modNameForProblem,
        ));
      } else if (resolvedVendoredEntrypoint === null) {
        resolvedVendoredEntrypoint = entryFile.vendoredPath;
      } else if (entryFile.vendoredPath !== resolvedVendoredEntrypoint) {
        problems.push(makeProblem(
          'INVALID_FORMAT',
          `Module "${modNameForProblem || i}" vendoredEntrypoint "${resolvedVendoredEntrypoint}" must match entrypoint file vendoredPath "${entryFile.vendoredPath}"`,
          `${modLabel}.vendoredEntrypoint`,
          modNameForProblem,
        ));
      }
    }

    normalizedDeps.sort((a, b) => codeUnitCompare(a.name, b.name));
    normalizedFiles.sort((a, b) => codeUnitCompare(a.path, b.path));

    if (validName) {
      moduleMap.set(name, Object.freeze({
        name,
        version: rawMod.version,
        parsedVersion: modVer.ok ? modVer.parsed : null,
        contractVersion: rawMod.contractVersion,
        parsedContractVersion: modContract.ok ? modContract.parsed : null,
        description,
        entrypoint,
        vendoredEntrypoint: resolvedVendoredEntrypoint ?? entrypoint,
        dependencies: Object.freeze(normalizedDeps),
        files: Object.freeze(normalizedFiles),
      }));
    }
  }

  for (const [a, b] of findPrefixCollisions(globalLocalFiles.keys())) {
    problems.push(makeProblem('DUPLICATE_FILE', `Local path prefix collision between file "${a}" and "${b}"`, 'modules.files'));
  }
  for (const [a, b] of findPrefixCollisions(globalVendoredFiles.keys())) {
    problems.push(makeProblem('DUPLICATE_FILE', `Vendored path prefix collision between file "${a}" and "${b}"`, 'modules.files'));
  }

  // Dependency existence and contract/version compatibility checks.
  const sortedNames = Array.from(moduleMap.keys()).sort(codeUnitCompare);
  for (const modName of sortedNames) {
    const mod = moduleMap.get(modName);
    for (const dep of mod.dependencies) {
      const peer = moduleMap.get(dep.name);
      if (!peer) {
        problems.push(makeProblem(
          'MISSING_DEPENDENCY',
          `Module "${modName}" depends on missing module "${dep.name}"`,
          `modules.${modName}.dependencies`,
          modName,
        ));
        continue;
      }
      if (Number.isInteger(dep.contractMajor) && peer.parsedContractVersion) {
        if (dep.contractMajor !== supportedContractMajor) {
          problems.push(makeProblem(
            'INCOMPATIBLE_CONTRACT',
            `Module "${modName}" requires unsupported contract major ${dep.contractMajor} from "${dep.name}" (supported: ${supportedContractMajor})`,
            `modules.${modName}.dependencies.${dep.name}.contractMajor`,
            modName,
          ));
        } else if (peer.parsedContractVersion.major !== dep.contractMajor) {
          problems.push(makeProblem(
            'INCOMPATIBLE_CONTRACT',
            `Module "${modName}" requires "${dep.name}" contract major ${dep.contractMajor}, but "${dep.name}" provides contract "${peer.contractVersion}"`,
            `modules.${modName}.dependencies.${dep.name}.contractMajor`,
            modName,
          ));
        }
      }
      if (dep.parsedMinVersion && peer.parsedVersion) {
        if (peer.parsedVersion.major !== dep.parsedMinVersion.major) {
          problems.push(makeProblem(
            'INCOMPATIBLE_CONTRACT',
            `Module "${modName}" requires "${dep.name}" major ${dep.parsedMinVersion.major} (>=${dep.minVersion}), but "${dep.name}" is "${peer.version}"`,
            `modules.${modName}.dependencies.${dep.name}.minVersion`,
            modName,
          ));
        } else if (compareSemver(peer.parsedVersion, dep.parsedMinVersion) < 0) {
          problems.push(makeProblem(
            'INCOMPATIBLE_CONTRACT',
            `Module "${modName}" requires "${dep.name}" >=${dep.minVersion}, but "${dep.name}" is "${peer.version}"`,
            `modules.${modName}.dependencies.${dep.name}.minVersion`,
            modName,
          ));
        }
      }
    }
  }

  const cycle = findDependencyCycle(moduleMap);
  if (cycle) {
    problems.push(makeProblem(
      'DEPENDENCY_CYCLE',
      `Dependency cycle detected: ${cycle.join(' -> ')}`,
      'modules.dependencies',
      cycle[0],
    ));
  }

  const objectFormat = detectObjectFormat(sourceCommit);
  const loadOrder = cycle ? [] : computeLoadOrder(moduleMap);
  const ok = problems.length === 0;
  const manifest = ok
    ? Object.freeze({
      schema: MODULE_MANIFEST_SCHEMA,
      version: rawManifest.version,
      distribution: rawManifest.distribution,
      distributionVersion: rawManifest.distributionVersion,
      contractVersion: rawManifest.contractVersion,
      sourceCommit,
      pin,
      modules: Object.freeze(sortedNames.map((n) => {
        const mod = moduleMap.get(n);
        return Object.freeze({
          name: mod.name,
          version: mod.version,
          contractVersion: mod.contractVersion,
          description: mod.description,
          entrypoint: mod.entrypoint,
          vendoredEntrypoint: mod.vendoredEntrypoint,
          dependencies: Object.freeze(mod.dependencies.map((d) => Object.freeze({
            name: d.name,
            contractMajor: d.contractMajor,
            minVersion: d.minVersion,
          }))),
          files: mod.files,
        });
      })),
    })
    : null;

  return Object.freeze({
    ok,
    manifest,
    contractMajor: ok ? manifestContractMajor : null,
    objectFormat: ok ? objectFormat : null,
    loadOrder: Object.freeze(loadOrder),
    problems: Object.freeze(problems),
  });
}

/**
 * Validate a module manifest object, throwing RegistryValidationError on the first failure.
 * @param {unknown} rawManifest
 * @param {{ supportedContractMajor?: number }} [options]
 */
export function validateModuleManifest(rawManifest, options = {}) {
  const res = inspectModuleManifest(rawManifest, options);
  if (!res.ok) {
    const first = res.problems[0];
    fail(first.code, first.message, first.field, first.moduleName);
  }
  return res.manifest;
}

/**
 * Validate a module manifest and verify every declared file against the selected root directory
 * for the chosen layout (`local` or `vendored`). Read-only; never executes or imports module files.
 */
export function verifyDistributionInventory({
  rootDir,
  manifest: rawManifest,
  layout = 'local',
  supportedContractMajor = CONTRACT_MAJOR_VERSION,
}) {
  const problems = [];
  if (!SUPPORTED_LAYOUTS.includes(layout)) {
    problems.push(makeProblem('UNKNOWN_LAYOUT', `Unsupported layout "${safeDisplay(layout)}" (expected local or vendored)`, 'layout'));
    return Object.freeze({
      ok: false,
      compatible: false,
      layout,
      legacy: false,
      present: true,
      manifest: null,
      loadOrder: Object.freeze([]),
      modules: Object.freeze([]),
      problems: Object.freeze(problems),
      warnings: Object.freeze([]),
    });
  }

  let realRoot;
  try {
    realRoot = resolveRealRoot(rootDir);
  } catch (err) {
    problems.push(makeProblem(err?.code || 'MISSING_FILE', err instanceof Error ? err.message : String(err), 'rootDir'));
    return Object.freeze({
      ok: false,
      compatible: false,
      layout,
      legacy: false,
      present: true,
      manifest: null,
      loadOrder: Object.freeze([]),
      modules: Object.freeze([]),
      problems: Object.freeze(problems),
      warnings: Object.freeze([]),
    });
  }

  const parsed = inspectModuleManifest(rawManifest, { supportedContractMajor });
  if (!parsed.ok) {
    return Object.freeze({
      ok: false,
      compatible: false,
      layout,
      legacy: false,
      present: true,
      manifest: null,
      loadOrder: Object.freeze([]),
      modules: Object.freeze([]),
      problems: parsed.problems,
      warnings: Object.freeze([]),
    });
  }

  const verifiedModules = [];
  for (const mod of parsed.manifest.modules) {
    const modProblems = [];
    const verifiedFiles = [];
    for (const entry of mod.files) {
      const relPath = layout === 'vendored' ? entry.vendoredPath : entry.path;
      const readRes = readRegularFileNoEscape(realRoot, relPath, `module file "${relPath}"`, mod.name);
      if (!readRes.ok) {
        modProblems.push(readRes.problem);
        continue;
      }
      const actualExec = (readRes.lst.mode & 0o111) !== 0;
      if (actualExec !== entry.executable) {
        modProblems.push(makeProblem(
          'MODE_MISMATCH',
          `Module "${mod.name}" file "${relPath}" mode mismatch (${actualExec ? '0755' : '0644'} != ${entry.executable ? '0755' : '0644'})`,
          relPath,
          mod.name,
        ));
      }
      const actualHash = sha256Buffer(readRes.buf);
      if (actualHash !== entry.sha256) {
        modProblems.push(makeProblem(
          'HASH_MISMATCH',
          `Module "${mod.name}" file "${relPath}" SHA-256 mismatch (expected ${entry.sha256}, got ${actualHash})`,
          relPath,
          mod.name,
        ));
      } else {
        verifiedFiles.push(Object.freeze({
          path: relPath,
          sha256: actualHash,
          executable: entry.executable,
        }));
      }
    }
    problems.push(...modProblems);
    verifiedModules.push(Object.freeze({
      name: mod.name,
      version: mod.version,
      contractVersion: mod.contractVersion,
      description: mod.description,
      entrypoint: layout === 'vendored' ? mod.vendoredEntrypoint : mod.entrypoint,
      dependencies: mod.dependencies,
      fileCount: mod.files.length,
      files: Object.freeze(verifiedFiles),
      verified: modProblems.length === 0,
    }));
  }

  return Object.freeze({
    ok: problems.length === 0,
    compatible: problems.length === 0,
    layout,
    legacy: false,
    present: true,
    manifest: parsed.manifest,
    loadOrder: parsed.loadOrder,
    modules: Object.freeze(verifiedModules),
    problems: Object.freeze(problems),
    warnings: Object.freeze([]),
  });
}

/**
 * Resolve and verify a single trusted file belonging to a validated module inside rootDir
 * for the selected layout (`local` or `vendored`). Fails closed on incompatible manifests,
 * unknown modules, undeclared files, symlinks, root escapes, missing files, or hash mismatches.
 * Never imports or executes the resolved file.
 */
export function resolveTrustedModuleFile({
  rootDir,
  manifest: rawManifest,
  moduleName,
  filePath = null,
  layout = 'local',
  verifyHash = true,
  supportedContractMajor = CONTRACT_MAJOR_VERSION,
}) {
  if (!SUPPORTED_LAYOUTS.includes(layout)) {
    fail('UNKNOWN_LAYOUT', `Unsupported layout "${safeDisplay(layout)}" (expected local or vendored)`, 'layout');
  }
  const realRoot = resolveRealRoot(rootDir);
  // Always validate the full manifest and compatibility graph before resolving any path.
  const manifest = validateModuleManifest(rawManifest, { supportedContractMajor });
  const mod = manifest.modules.find((m) => m.name === moduleName);
  if (!mod) {
    fail('UNKNOWN_MODULE', `Module "${safeDisplay(moduleName)}" is not declared in manifest`, 'moduleName');
  }

  const targetRel = filePath === null || filePath === undefined
    ? (layout === 'vendored' ? mod.vendoredEntrypoint : mod.entrypoint)
    : filePath;

  if (!isNormalizedSafeRelativePath(targetRel)) {
    fail('PATH_TRAVERSAL', `Unsafe module file path: ${safeDisplay(targetRel)}`, 'filePath', mod.name);
  }

  const entry = mod.files.find((f) => (layout === 'vendored' ? f.vendoredPath : f.path) === targetRel);
  if (!entry) {
    fail(
      'MISSING_FILE',
      `File "${targetRel}" is not declared in module "${mod.name}" for layout "${layout}"`,
      'filePath',
      mod.name,
    );
  }

  const readRes = readRegularFileNoEscape(realRoot, targetRel, `module file "${targetRel}"`, mod.name);
  if (!readRes.ok) {
    fail(readRes.problem.code, readRes.problem.message, readRes.problem.field, mod.name);
  }

  const actualExec = (readRes.lst.mode & 0o111) !== 0;
  if (actualExec !== entry.executable) {
    fail(
      'MODE_MISMATCH',
      `Module "${mod.name}" file "${targetRel}" mode mismatch (${actualExec ? '0755' : '0644'} != ${entry.executable ? '0755' : '0644'})`,
      targetRel,
      mod.name,
    );
  }

  const actualHash = sha256Buffer(readRes.buf);
  if (verifyHash && actualHash !== entry.sha256) {
    fail(
      'HASH_MISMATCH',
      `Module "${mod.name}" file "${targetRel}" SHA-256 mismatch (expected ${entry.sha256}, got ${actualHash})`,
      targetRel,
      mod.name,
    );
  }

  return Object.freeze({
    module: mod.name,
    version: mod.version,
    contractVersion: mod.contractVersion,
    layout,
    relativePath: targetRel,
    absolutePath: readRes.realAbs,
    sha256: actualHash,
    executable: entry.executable,
    verified: verifyHash ? actualHash === entry.sha256 : false,
  });
}

/**
 * Inspect a legacy v0.1 lockfile (`.collab/ai-workflow.lock.json`) read-only so existing v0.1
 * host installs remain readable without requiring a v0.2 module manifest.
 */
function inspectLegacyV01Lockfile(realRoot, relPath = LEGACY_LOCKFILE_RELPATH) {
  const readRes = readRegularFileNoEscape(realRoot, relPath, 'legacy lockfile');
  if (!readRes.ok) {
    return Object.freeze({
      ok: false,
      compatible: false,
      layout: 'legacy-v0.1',
      legacy: true,
      present: true,
      manifestPath: relPath,
      manifest: null,
      loadOrder: Object.freeze([]),
      modules: Object.freeze([]),
      problems: Object.freeze([readRes.problem]),
      warnings: Object.freeze([]),
    });
  }

  let lock;
  try {
    lock = JSON.parse(readRes.buf.toString('utf8'));
  } catch (err) {
    return Object.freeze({
      ok: false,
      compatible: false,
      layout: 'legacy-v0.1',
      legacy: true,
      present: true,
      manifestPath: relPath,
      manifest: null,
      loadOrder: Object.freeze([]),
      modules: Object.freeze([]),
      problems: Object.freeze([
        makeProblem('LEGACY_LOCKFILE_INVALID', `Invalid JSON in legacy lockfile ${relPath}: ${err?.message || String(err)}`, relPath),
      ]),
      warnings: Object.freeze([]),
    });
  }

  const problems = [];
  if (!isPlainObject(lock)) {
    problems.push(makeProblem('LEGACY_LOCKFILE_INVALID', `Legacy lockfile root must be a JSON object: ${relPath}`, relPath));
  } else {
    checkUnknownKeys(lock, LEGACY_LOCKFILE_ALLOWED_KEYS, 'lockfile', problems);
    if (lock.schemaVersion !== 1) {
      problems.push(makeProblem(
        'UNKNOWN_MAJOR_VERSION',
        `Unsupported legacy lockfile schemaVersion: ${safeDisplay(lock.schemaVersion)} (expected 1)`,
        'lockfile.schemaVersion',
      ));
    }
    if (typeof lock.packageVersion !== 'string' || lock.packageVersion.trim().length === 0) {
      problems.push(makeProblem('LEGACY_LOCKFILE_INVALID', `Invalid or missing legacy lockfile packageVersion: ${safeDisplay(lock.packageVersion)}`, 'lockfile.packageVersion'));
    }
    if (lock.sourceCommit !== null && !isCommitOid(lock.sourceCommit)) {
      problems.push(makeProblem(
        'INVALID_OID',
        'Legacy lockfile sourceCommit must be null or a lowercase 64-hex (SHA-256) or 40-hex (SHA-1) commit OID',
        'lockfile.sourceCommit',
      ));
    }
    if (!isValidPin(lock.pin)) {
      problems.push(makeProblem('LEGACY_LOCKFILE_INVALID', `Invalid legacy lockfile pin: ${safeDisplay(lock.pin)}`, 'lockfile.pin'));
    }
    if (typeof lock.includeFactories !== 'boolean') {
      problems.push(makeProblem('LEGACY_LOCKFILE_INVALID', 'Legacy lockfile includeFactories must be a boolean', 'lockfile.includeFactories'));
    }
    if (!isNormalizedSafeRelativePath(lock.sourceRoot)) {
      problems.push(makeProblem('PATH_TRAVERSAL', `Invalid legacy lockfile sourceRoot: ${safeDisplay(lock.sourceRoot)}`, 'lockfile.sourceRoot'));
    }
    if (!isNormalizedSafeRelativePath(lock.scriptsDir)) {
      problems.push(makeProblem('PATH_TRAVERSAL', `Invalid legacy lockfile scriptsDir: ${safeDisplay(lock.scriptsDir)}`, 'lockfile.scriptsDir'));
    }
    if (!Array.isArray(lock.userOwned)) {
      problems.push(makeProblem('LEGACY_LOCKFILE_INVALID', 'Legacy lockfile userOwned must be an array', 'lockfile.userOwned'));
    } else {
      const seenUser = new Set();
      for (const item of lock.userOwned) {
        if (!isNormalizedSafeRelativePath(item)) {
          problems.push(makeProblem('PATH_TRAVERSAL', `Unsafe path in legacy lockfile userOwned: ${safeDisplay(item)}`, 'lockfile.userOwned'));
        } else if (seenUser.has(item)) {
          problems.push(makeProblem('DUPLICATE_FILE', `Duplicate path in legacy lockfile userOwned: ${item}`, 'lockfile.userOwned'));
        } else {
          seenUser.add(item);
        }
      }
    }
    if (!isPlainObject(lock.managedFiles)) {
      problems.push(makeProblem('LEGACY_LOCKFILE_INVALID', 'Legacy lockfile managedFiles must be a JSON object', 'lockfile.managedFiles'));
    } else {
      for (const [rel, meta] of Object.entries(lock.managedFiles)) {
        if (!isNormalizedSafeRelativePath(rel)) {
          problems.push(makeProblem('PATH_TRAVERSAL', `Unsafe path in legacy lockfile managedFiles: ${rel}`, 'lockfile.managedFiles'));
          continue;
        }
        if (!isPlainObject(meta)) {
          problems.push(makeProblem('LEGACY_LOCKFILE_INVALID', `Legacy lockfile entry for "${rel}" must be an object`, 'lockfile.managedFiles'));
          continue;
        }
        checkUnknownKeys(meta, LEGACY_ENTRY_ALLOWED_KEYS, `lockfile.managedFiles["${rel}"]`, problems);
        if (typeof meta.sha256 !== 'string' || !SHA256_HEX_RE.test(meta.sha256)) {
          problems.push(makeProblem('INVALID_FORMAT', `Invalid sha256 in legacy lockfile entry "${rel}"`, 'lockfile.managedFiles'));
        }
        if (typeof meta.executable !== 'boolean') {
          problems.push(makeProblem('INVALID_TYPE', `Invalid executable flag in legacy lockfile entry "${rel}"`, 'lockfile.managedFiles'));
        }
      }
    }
  }

  if (problems.length > 0) {
    return Object.freeze({
      ok: false,
      compatible: false,
      layout: 'legacy-v0.1',
      legacy: true,
      present: true,
      manifestPath: relPath,
      manifest: null,
      loadOrder: Object.freeze([]),
      modules: Object.freeze([]),
      problems: Object.freeze(problems),
      warnings: Object.freeze([]),
    });
  }

  const managedPaths = Object.keys(lock.managedFiles).sort(codeUnitCompare);
  const files = managedPaths.map((p) => Object.freeze({
    path: p,
    sha256: lock.managedFiles[p].sha256,
    executable: lock.managedFiles[p].executable,
  }));

  return Object.freeze({
    ok: true,
    compatible: true,
    layout: 'legacy-v0.1',
    legacy: true,
    present: true,
    manifestPath: relPath,
    manifest: null,
    loadOrder: Object.freeze(['legacy-v0.1-host']),
    legacyInfo: Object.freeze({
      schemaVersion: lock.schemaVersion,
      packageVersion: lock.packageVersion,
      sourceCommit: lock.sourceCommit,
      objectFormat: detectObjectFormat(lock.sourceCommit),
      pin: lock.pin,
      includeFactories: lock.includeFactories,
      sourceRoot: lock.sourceRoot,
      scriptsDir: lock.scriptsDir,
      managedFileCount: files.length,
    }),
    modules: Object.freeze([
      Object.freeze({
        name: 'legacy-v0.1-host',
        version: lock.packageVersion,
        contractVersion: null,
        description: `Legacy v0.1 vendored host install (${files.length} lockfile-tracked file(s))`,
        entrypoint: `${lock.scriptsDir}/handshake.sh`,
        dependencies: Object.freeze([]),
        fileCount: files.length,
        files: Object.freeze(files),
        verified: true,
      }),
    ]),
    problems: Object.freeze([]),
    warnings: Object.freeze([
      `Legacy v0.1 host layout detected (${relPath}); no v0.2 module manifest present`,
    ]),
  });
}

function readAndVerifyManifestAtPath(realRoot, relPath, layout, verifyFiles, supportedContractMajor) {
  const readRes = readRegularFileNoEscape(realRoot, relPath, 'module manifest');
  if (!readRes.ok) {
    return Object.freeze({
      ok: false,
      compatible: false,
      layout,
      legacy: false,
      present: readRes.problem.code !== 'MISSING_FILE',
      manifestPath: relPath,
      manifest: null,
      loadOrder: Object.freeze([]),
      modules: Object.freeze([]),
      problems: Object.freeze([readRes.problem]),
      warnings: Object.freeze([]),
    });
  }

  let parsedJson;
  try {
    parsedJson = JSON.parse(readRes.buf.toString('utf8'));
  } catch (err) {
    return Object.freeze({
      ok: false,
      compatible: false,
      layout,
      legacy: false,
      present: true,
      manifestPath: relPath,
      manifest: null,
      loadOrder: Object.freeze([]),
      modules: Object.freeze([]),
      problems: Object.freeze([
        makeProblem('INVALID_MANIFEST_JSON', `Invalid JSON in module manifest ${relPath}: ${err?.message || String(err)}`, relPath),
      ]),
      warnings: Object.freeze([]),
    });
  }

  if (!verifyFiles) {
    const inspected = inspectModuleManifest(parsedJson, { supportedContractMajor });
    return Object.freeze({
      ok: inspected.ok,
      compatible: inspected.ok,
      layout,
      legacy: false,
      present: true,
      manifestPath: relPath,
      manifest: inspected.manifest,
      loadOrder: inspected.loadOrder,
      modules: inspected.ok
        ? Object.freeze(inspected.manifest.modules.map((m) => Object.freeze({
          name: m.name,
          version: m.version,
          contractVersion: m.contractVersion,
          description: m.description,
          entrypoint: layout === 'vendored' ? m.vendoredEntrypoint : m.entrypoint,
          dependencies: m.dependencies,
          fileCount: m.files.length,
          files: Object.freeze(m.files.map((f) => Object.freeze({
            path: layout === 'vendored' ? f.vendoredPath : f.path,
            sha256: f.sha256,
            executable: f.executable,
          }))),
          verified: false,
        })))
        : Object.freeze([]),
      problems: inspected.problems,
      warnings: Object.freeze([]),
    });
  }

  const verified = verifyDistributionInventory({
    rootDir: realRoot,
    manifest: parsedJson,
    layout,
    supportedContractMajor,
  });
  return Object.freeze({
    ...verified,
    manifestPath: relPath,
  });
}

/**
 * Deterministically inspect the module inventory in a repository root (read-only).
 * Supports `vendored` (`.collab/modules.manifest.json`), `local` (`packages/registry/manifest.json`),
 * and legacy v0.1 host installs (`.collab/ai-workflow.lock.json`).
 *
 * When auto-detecting, a poisoned (e.g., symlinked or non-regular) manifest path fails closed
 * rather than falling through to a lower-precedence layout.
 */
export function listModules({
  cwd = process.cwd(),
  layout = null,
  manifestPath = null,
  verifyFiles = true,
  supportedContractMajor = CONTRACT_MAJOR_VERSION,
} = {}) {
  if (layout !== null && !SUPPORTED_LAYOUTS.includes(layout)) {
    return Object.freeze({
      ok: false,
      compatible: false,
      layout: safeDisplay(layout),
      legacy: false,
      present: false,
      manifestPath: null,
      manifest: null,
      loadOrder: Object.freeze([]),
      modules: Object.freeze([]),
      problems: Object.freeze([
        makeProblem('UNKNOWN_LAYOUT', `Unsupported layout "${safeDisplay(layout)}" (expected local or vendored)`, 'layout'),
      ]),
      warnings: Object.freeze([]),
    });
  }

  let realRoot;
  try {
    realRoot = resolveRealRoot(cwd);
  } catch (err) {
    return Object.freeze({
      ok: false,
      compatible: false,
      layout: layout ?? 'unknown',
      legacy: false,
      present: false,
      manifestPath: null,
      manifest: null,
      loadOrder: Object.freeze([]),
      modules: Object.freeze([]),
      problems: Object.freeze([
        makeProblem(err?.code || 'MISSING_FILE', err instanceof Error ? err.message : String(err), 'cwd'),
      ]),
      warnings: Object.freeze([]),
    });
  }

  if (manifestPath !== null) {
    if (!isNormalizedSafeRelativePath(manifestPath)) {
      return Object.freeze({
        ok: false,
        compatible: false,
        layout: layout ?? 'local',
        legacy: false,
        present: false,
        manifestPath,
        manifest: null,
        loadOrder: Object.freeze([]),
        modules: Object.freeze([]),
        problems: Object.freeze([
          makeProblem('PATH_TRAVERSAL', `Unsafe --manifest path: ${safeDisplay(manifestPath)}`, 'manifestPath'),
        ]),
        warnings: Object.freeze([]),
      });
    }
    const effectiveLayout = layout ?? (manifestPath === VENDORED_MANIFEST_RELPATH ? 'vendored' : 'local');
    return readAndVerifyManifestAtPath(realRoot, manifestPath, effectiveLayout, verifyFiles, supportedContractMajor);
  }

  if (layout === 'local') {
    return readAndVerifyManifestAtPath(realRoot, LOCAL_MANIFEST_RELPATH, 'local', verifyFiles, supportedContractMajor);
  }
  if (layout === 'vendored') {
    return readAndVerifyManifestAtPath(realRoot, VENDORED_MANIFEST_RELPATH, 'vendored', verifyFiles, supportedContractMajor);
  }

  // Deterministic auto-detect precedence: vendored -> legacy-v0.1 -> local -> none.
  // Checking the v0.1 lockfile before packages/registry/manifest.json ensures a host's
  // own packages/ directory never breaks legacy v0.1 installs (ai-workflow refuses self-vendoring).
  const vendoredProbe = lstatNoSymlinkAncestors(realRoot, VENDORED_MANIFEST_RELPATH);
  if (vendoredProbe.state !== 'missing') {
    return readAndVerifyManifestAtPath(realRoot, VENDORED_MANIFEST_RELPATH, 'vendored', verifyFiles, supportedContractMajor);
  }

  const legacyProbe = lstatNoSymlinkAncestors(realRoot, LEGACY_LOCKFILE_RELPATH);
  if (legacyProbe.state !== 'missing') {
    return inspectLegacyV01Lockfile(realRoot, LEGACY_LOCKFILE_RELPATH);
  }

  const localProbe = lstatNoSymlinkAncestors(realRoot, LOCAL_MANIFEST_RELPATH);
  if (localProbe.state !== 'missing') {
    return readAndVerifyManifestAtPath(realRoot, LOCAL_MANIFEST_RELPATH, 'local', verifyFiles, supportedContractMajor);
  }

  return Object.freeze({
    ok: true,
    compatible: true,
    layout: 'none',
    legacy: false,
    present: false,
    manifestPath: null,
    manifest: null,
    loadOrder: Object.freeze([]),
    modules: Object.freeze([]),
    problems: Object.freeze([]),
    warnings: Object.freeze(['No module manifest or v0.1 lockfile found']),
  });
}

function moduleFingerprint(mod) {
  return JSON.stringify({
    name: mod.name,
    version: mod.version,
    contractVersion: mod.contractVersion,
    description: mod.description,
    entrypoint: mod.entrypoint,
    vendoredEntrypoint: mod.vendoredEntrypoint,
    dependencies: mod.dependencies,
    files: mod.files,
  });
}

/**
 * Compare a candidate module inventory against a known-good baseline inventory to verify
 * compatible single-module patches and confirm unchanged peers remain byte-for-byte identical.
 */
export function compareModuleInventories(rawBaseline, rawCandidate, { supportedContractMajor = CONTRACT_MAJOR_VERSION } = {}) {
  const baseCheck = inspectModuleManifest(rawBaseline, { supportedContractMajor });
  if (!baseCheck.ok) {
    return Object.freeze({
      ok: false,
      compatible: false,
      unchanged: Object.freeze([]),
      patched: Object.freeze([]),
      added: Object.freeze([]),
      removed: Object.freeze([]),
      majorChanged: Object.freeze([]),
      downgraded: Object.freeze([]),
      problems: baseCheck.problems,
    });
  }
  const candCheck = inspectModuleManifest(rawCandidate, { supportedContractMajor });
  if (!candCheck.ok) {
    return Object.freeze({
      ok: false,
      compatible: false,
      unchanged: Object.freeze([]),
      patched: Object.freeze([]),
      added: Object.freeze([]),
      removed: Object.freeze([]),
      majorChanged: Object.freeze([]),
      downgraded: Object.freeze([]),
      problems: candCheck.problems,
    });
  }

  const baseMap = new Map(baseCheck.manifest.modules.map((m) => [m.name, m]));
  const candMap = new Map(candCheck.manifest.modules.map((m) => [m.name, m]));
  const allNames = Array.from(new Set([...baseMap.keys(), ...candMap.keys()])).sort(codeUnitCompare);

  const unchanged = [];
  const patched = [];
  const added = [];
  const removed = [];
  const majorChanged = [];
  const downgraded = [];
  const problems = [];

  for (const name of allNames) {
    const b = baseMap.get(name);
    const c = candMap.get(name);
    if (!b && c) {
      added.push(name);
      continue;
    }
    if (b && !c) {
      removed.push(name);
      problems.push(makeProblem('MISSING_DEPENDENCY', `Module "${name}" was removed relative to baseline`, 'modules', name));
      continue;
    }
    const bVer = parseSemver(b.version);
    const cVer = parseSemver(c.version);
    if (bVer.major !== cVer.major) {
      majorChanged.push(name);
      problems.push(makeProblem('INCOMPATIBLE_CONTRACT', `Module "${name}" changed major version from ${b.version} to ${c.version}`, `modules.${name}.version`, name));
    } else if (compareSemver(cVer, bVer) < 0) {
      downgraded.push(name);
      problems.push(makeProblem('INCOMPATIBLE_CONTRACT', `Module "${name}" downgraded from ${b.version} to ${c.version}`, `modules.${name}.version`, name));
    } else if (moduleFingerprint(b) === moduleFingerprint(c)) {
      unchanged.push(name);
    } else if (compareSemver(cVer, bVer) > 0) {
      patched.push(name);
    } else {
      // Same version string but different content/hashes/dependencies.
      problems.push(makeProblem('HASH_MISMATCH', `Module "${name}" changed content without bumping version ${c.version}`, `modules.${name}.version`, name));
    }
  }

  return Object.freeze({
    ok: problems.length === 0,
    compatible: problems.length === 0,
    unchanged: Object.freeze(unchanged),
    patched: Object.freeze(patched),
    added: Object.freeze(added),
    removed: Object.freeze(removed),
    majorChanged: Object.freeze(majorChanged),
    downgraded: Object.freeze(downgraded),
    problems: Object.freeze(problems),
  });
}
