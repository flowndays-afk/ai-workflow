// Verification gate planner, policy/check binder, and evidence normalizer for ai-workflow.
// Pure, read-only layer: zero external runtime dependencies, zero network/subprocess/write calls,
// zero imports from core/, bin/, scripts/, or packages/registry/. Depends only on packages/contracts.

import crypto from 'node:crypto';
import fs from 'node:fs';
import { pathToFileURL } from 'node:url';
import {
  CONTRACT_MAJOR_VERSION,
  CONTRACT_VERSION,
  VERIFICATION_EVIDENCE_SCHEMA,
  assertEvidenceNotStale,
  assertSupportedMajor,
  isCommitOid,
  validateVerificationEvidence,
} from '../contracts/index.mjs';

export const VERIFICATION_MODULE_VERSION = '1.0.0';
export const VERIFICATION_PLAN_SCHEMA = 'ai-workflow.verification-plan';
export const VERIFICATION_CONTRACT_VERSION = CONTRACT_VERSION;

export const VERIFICATION_SUITES = Object.freeze(['standard', 'full']);
export const VERIFICATION_STEP_KINDS = Object.freeze(['local_gate', 'build']);
export const VERIFICATION_CHECK_STATUSES = Object.freeze(['pass', 'fail', 'skipped', 'error']);

export const BUILD_REASONS = Object.freeze([
  'no-build-configured',
  'full-suite',
  'protected-or-invalid-branch',
  'candidate-branch-mismatch',
  'missing-or-protected-candidate',
  'candidate-oid-mismatch',
  'detached-head-unverified',
  'untracked-files',
  'dirty-worktree',
  'empty-or-unavailable-diff',
  'non-additive-change',
  'non-docs-change',
  'docs-only',
]);

const SHA256_HEX_RE = /^[0-9a-f]{64}$/;
const SHA1_OID_RE = /^[0-9a-f]{40}$/;
const ISO_TS_RE = /^([0-9]{4})-([0-9]{2})-([0-9]{2})T([0-9]{2}):([0-9]{2}):([0-9]{2})(?:\.([0-9]{1,3}))?(Z|[+-]([0-9]{2}):([0-9]{2}))$/;
const INVALID_BRANCH_CHAR_RE = /[\s\0~^:?*[\\]/;
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;

export class VerificationError extends Error {
  /**
   * @param {string} code
   * @param {string} message
   * @param {string | null} [field]
   */
  constructor(code, message, field = null) {
    super(`${code}: ${message}`);
    this.name = 'VerificationError';
    this.code = code;
    this.field = field;
  }
}

function fail(code, message, field = null) {
  throw new VerificationError(code, message, field);
}

function safeDisplay(value) {
  try {
    return String(value);
  } catch {
    return Object.prototype.toString.call(value);
  }
}

function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function requirePlainObject(value, label) {
  if (!isPlainObject(value)) {
    fail('INVALID_TYPE', `${label} must be a plain object`, label);
  }
  return value;
}

function codeUnitCompare(a, b) {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

function canonicalizeValue(value) {
  if (value === null || typeof value === 'boolean' || typeof value === 'number' || typeof value === 'string') {
    if (typeof value === 'number' && !Number.isFinite(value)) {
      fail('INVALID_FORMAT', 'Canonical JSON cannot encode non-finite numbers');
    }
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => canonicalizeValue(item));
  }
  if (isPlainObject(value)) {
    const out = {};
    const keys = Object.keys(value).sort(codeUnitCompare);
    for (const key of keys) {
      if (value[key] === undefined) {
        fail('INVALID_TYPE', `Canonical JSON cannot encode undefined property "${key}"`, key);
      }
      out[key] = canonicalizeValue(value[key]);
    }
    return out;
  }
  fail('INVALID_TYPE', `Canonical JSON cannot encode value of type ${typeof value}`);
}

function canonicalJson(value) {
  return JSON.stringify(canonicalizeValue(value));
}

function sha256Hex(text) {
  return crypto.createHash('sha256').update(text, 'utf8').digest('hex');
}

function detectObjectFormat(oid) {
  if (typeof oid !== 'string') return null;
  if (SHA256_HEX_RE.test(oid)) return 'sha256';
  if (SHA1_OID_RE.test(oid)) return 'sha1';
  return null;
}

function requireOid(value, field, expectedFormat = null) {
  if (value === undefined || value === null || value === '') {
    fail('MISSING_FIELD', `${field} is required`, field);
  }
  if (!isCommitOid(value)) {
    fail('INVALID_OID', `${field} must be a lowercase 64-hex (SHA-256) or 40-hex (SHA-1) commit OID`, field);
  }
  const actualFormat = detectObjectFormat(value);
  if (expectedFormat && actualFormat !== expectedFormat) {
    fail('INVALID_BINDING', `${field} uses ${actualFormat} but expected ${expectedFormat}`, field);
  }
  return value;
}

function requireSha256(value, field) {
  if (value === undefined || value === null || value === '') {
    fail('MISSING_FIELD', `${field} is required`, field);
  }
  if (typeof value !== 'string' || !SHA256_HEX_RE.test(value)) {
    fail('INVALID_FORMAT', `${field} must be a lowercase 64-hex SHA-256 digest`, field);
  }
  return value;
}

function normalizeIsoUtc(value, field) {
  if (value === undefined || value === null || value === '') {
    fail('MISSING_FIELD', `${field} is required`, field);
  }
  if (typeof value !== 'string') {
    fail('INVALID_FORMAT', `${field} must be an ISO-8601 timestamp string`, field);
  }
  const m = value.match(ISO_TS_RE);
  if (!m) {
    fail('INVALID_FORMAT', `${field} must be a valid ISO-8601 timestamp (got ${safeDisplay(value)})`, field);
  }
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  const hour = Number(m[4]);
  const minute = Number(m[5]);
  const second = Number(m[6]);
  const offHour = m[9] !== undefined ? Number(m[9]) : 0;
  const offMin = m[10] !== undefined ? Number(m[10]) : 0;
  if (month < 1 || month > 12 || day < 1 || day > 31 || hour > 23 || minute > 59 || second > 59) {
    fail('INVALID_FORMAT', `${field} contains an out-of-range date or time component`, field);
  }
  if (offHour > 23 || offMin > 59) {
    fail('INVALID_FORMAT', `${field} contains an invalid timezone offset`, field);
  }
  const checkDate = new Date(Date.UTC(year, month - 1, day, hour, minute, second));
  if (
    checkDate.getUTCFullYear() !== year
    || checkDate.getUTCMonth() !== month - 1
    || checkDate.getUTCDate() !== day
  ) {
    fail('INVALID_FORMAT', `${field} is not a real calendar date (${safeDisplay(value)})`, field);
  }
  const parsedMs = Date.parse(value);
  if (Number.isNaN(parsedMs)) {
    fail('INVALID_FORMAT', `${field} could not be parsed as a valid timestamp`, field);
  }
  return new Date(parsedMs).toISOString().replace(/\.000Z$/, 'Z');
}

function normalizeNonEmptyCommand(value, field, { nullable = false } = {}) {
  if (value === undefined || value === null) {
    if (nullable) return null;
    fail('MISSING_FIELD', `${field} is required`, field);
  }
  if (typeof value !== 'string') {
    fail('INVALID_TYPE', `${field} must be a string${nullable ? ' or null' : ''}`, field);
  }
  if (value.includes('\0')) {
    fail('INVALID_FORMAT', `${field} must not contain NUL bytes`, field);
  }
  const trimmed = value.trim();
  if (trimmed.length === 0) {
    if (nullable) return null;
    fail('MISSING_FIELD', `${field} must be a non-empty command string`, field);
  }
  return value;
}

function normalizePolicy(rawPolicy) {
  requirePlainObject(rawPolicy, 'policy');

  let defaultBranch = 'main';
  if (rawPolicy.defaultBranch !== undefined && rawPolicy.defaultBranch !== null) {
    if (typeof rawPolicy.defaultBranch !== 'string' || rawPolicy.defaultBranch.trim().length === 0) {
      fail('INVALID_FORMAT', 'policy.defaultBranch must be a non-empty string', 'policy.defaultBranch');
    }
    if (CONTROL_CHAR_RE.test(rawPolicy.defaultBranch) || /\s/.test(rawPolicy.defaultBranch)) {
      fail('INVALID_FORMAT', 'policy.defaultBranch must not contain whitespace or control characters', 'policy.defaultBranch');
    }
    defaultBranch = rawPolicy.defaultBranch;
  }

  let releaseBranch = null;
  if (rawPolicy.releaseBranch !== undefined && rawPolicy.releaseBranch !== null && rawPolicy.releaseBranch !== '') {
    if (typeof rawPolicy.releaseBranch !== 'string') {
      fail('INVALID_TYPE', 'policy.releaseBranch must be a string or null', 'policy.releaseBranch');
    }
    if (CONTROL_CHAR_RE.test(rawPolicy.releaseBranch) || /\s/.test(rawPolicy.releaseBranch)) {
      fail('INVALID_FORMAT', 'policy.releaseBranch must not contain whitespace or control characters', 'policy.releaseBranch');
    }
    releaseBranch = rawPolicy.releaseBranch;
  }

  const localGateCommand = normalizeNonEmptyCommand(rawPolicy.localGateCommand, 'policy.localGateCommand');
  const buildCommand = normalizeNonEmptyCommand(rawPolicy.buildCommand, 'policy.buildCommand', { nullable: true });

  let docsOnly = [];
  if (rawPolicy.docsOnly !== undefined && rawPolicy.docsOnly !== null) {
    if (!Array.isArray(rawPolicy.docsOnly)) {
      fail('INVALID_TYPE', 'policy.docsOnly must be an array of glob strings', 'policy.docsOnly');
    }
    const seen = new Set();
    for (let i = 0; i < rawPolicy.docsOnly.length; i += 1) {
      const entry = rawPolicy.docsOnly[i];
      if (typeof entry !== 'string' || entry.trim().length === 0 || entry.includes('\0')) {
        fail('INVALID_FORMAT', `policy.docsOnly[${i}] must be a non-empty string without NUL bytes`, `policy.docsOnly[${i}]`);
      }
      if (!seen.has(entry)) {
        seen.add(entry);
        docsOnly.push(entry);
      }
    }
    docsOnly.sort(codeUnitCompare);
  }

  return Object.freeze({
    defaultBranch,
    releaseBranch,
    localGateCommand,
    buildCommand,
    docsOnly: Object.freeze(docsOnly),
  });
}

/**
 * Validate branch names against Git ref naming constraints and forbid `refs/*` or option-like names.
 * @param {unknown} branchName
 * @returns {boolean}
 */
export function isValidBranchName(branchName) {
  if (typeof branchName !== 'string' || branchName.length === 0) return false;
  if (branchName.startsWith('-') || branchName.startsWith('refs/')) return false;
  if (branchName.startsWith('/') || branchName.endsWith('/') || branchName.endsWith('.')) return false;
  if (branchName.includes('//') || branchName.includes('..') || branchName.includes('@{')) return false;
  if (branchName === '@' || CONTROL_CHAR_RE.test(branchName) || INVALID_BRANCH_CHAR_RE.test(branchName)) return false;
  const parts = branchName.split('/');
  for (const part of parts) {
    if (part.length === 0 || part.startsWith('.') || part.endsWith('.lock')) return false;
  }
  return true;
}

/**
 * Return true when the given branch identity forbids skipping the build step (hotfix/* or release branch).
 * Matches `core/verify-local-ci.sh` semantics across short, `refs/heads/*`, `origin/*`, and `refs/remotes/origin/*`.
 * @param {unknown} branchName
 * @param {string | null} [releaseBranch]
 * @returns {boolean}
 */
export function branchForbidsBuildSkip(branchName, releaseBranch = null) {
  if (typeof branchName !== 'string' || branchName.length === 0) return true;
  if (branchName.startsWith('-')) return true;
  if (
    branchName.startsWith('hotfix/')
    || branchName.startsWith('refs/heads/hotfix/')
    || branchName.startsWith('origin/hotfix/')
    || branchName.startsWith('refs/remotes/origin/hotfix/')
  ) {
    return true;
  }
  if (typeof releaseBranch === 'string' && releaseBranch.length > 0) {
    if (
      branchName === releaseBranch
      || branchName === `refs/heads/${releaseBranch}`
      || branchName === `origin/${releaseBranch}`
      || branchName === `refs/remotes/origin/${releaseBranch}`
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Compute deterministic SHA-256 digest of the trusted verification policy slice.
 * @param {Record<string, any>} policy
 * @returns {string}
 */
export function computePolicyDigest(policy) {
  const norm = normalizePolicy(policy);
  return sha256Hex(canonicalJson({
    defaultBranch: norm.defaultBranch,
    releaseBranch: norm.releaseBranch,
    localGateCommand: norm.localGateCommand,
    buildCommand: norm.buildCommand,
    docsOnly: [...norm.docsOnly],
  }));
}

function buildPlanDigestPayload(plan) {
  return {
    schema: plan.schema,
    version: plan.version,
    objectFormat: plan.objectFormat,
    baseCommit: plan.baseCommit,
    candidateCommit: plan.candidateCommit,
    defaultBranch: plan.defaultBranch,
    releaseBranch: plan.releaseBranch,
    localGateCommand: plan.localGateCommand,
    buildCommand: plan.buildCommand,
    policyDigest: plan.policyDigest,
    suite: plan.suite,
    runBuild: plan.runBuild,
    buildReason: plan.buildReason,
    steps: plan.steps.map((s) => ({
      name: s.name,
      kind: s.kind,
      command: s.command,
      required: s.required,
      run: s.run,
      skipReason: s.skipReason,
    })),
  };
}

/**
 * Compute deterministic SHA-256 digest of a verification plan body (excluding `planDigest`).
 * @param {Record<string, any>} planBody
 * @returns {string}
 */
export function computePlanDigest(planBody) {
  requirePlainObject(planBody, 'planBody');
  return sha256Hex(canonicalJson(buildPlanDigestPayload(planBody)));
}

/**
 * Compute deterministic SHA-256 digest of normalized verification checks.
 * @param {Array<Record<string, any>>} checks
 * @returns {string}
 */
export function computeChecksDigest(checks) {
  if (!Array.isArray(checks)) {
    fail('INVALID_TYPE', 'checks must be an array', 'checks');
  }
  return sha256Hex(canonicalJson(checks.map((c) => ({
    name: c.name,
    kind: c.kind,
    command: c.command,
    required: c.required,
    status: c.status,
    exitCode: c.exitCode,
    skipReason: c.skipReason ?? null,
  }))));
}

function buildEvidenceDigestPayload(ev) {
  return {
    schema: ev.schema,
    version: ev.version,
    objectFormat: ev.objectFormat,
    runtimeCommit: ev.runtimeCommit,
    baseCommit: ev.baseCommit,
    candidateCommit: ev.candidateCommit,
    command: ev.command,
    status: ev.status,
    exitCode: ev.exitCode,
    verdict: ev.verdict,
    authorizesMerge: ev.authorizesMerge,
    isolatedEnv: ev.isolatedEnv,
    recordedAt: ev.recordedAt,
    expiresAt: ev.expiresAt,
    policyDigest: ev.policyDigest,
    planDigest: ev.planDigest,
    suite: ev.suite,
    buildDecision: ev.buildDecision,
    buildReason: ev.buildReason,
    checks: ev.checks.map((c) => ({
      name: c.name,
      kind: c.kind,
      command: c.command,
      required: c.required,
      status: c.status,
      exitCode: c.exitCode,
      skipReason: c.skipReason ?? null,
    })),
    checksDigest: ev.checksDigest,
  };
}

/**
 * Compute deterministic SHA-256 digest of a normalized verification evidence payload.
 * @param {Record<string, any>} payload
 * @returns {string}
 */
export function computeEvidenceDigest(payload) {
  requirePlainObject(payload, 'evidence');
  return sha256Hex(canonicalJson(buildEvidenceDigestPayload(payload)));
}

function normalizeOptionalBranch(value, field) {
  if (value === undefined || value === null || value === '') return '';
  if (typeof value !== 'string') {
    fail('INVALID_TYPE', `${field} must be a string or null`, field);
  }
  return value;
}

function evaluateBuildDecision({
  buildCommand,
  suite,
  releaseBranch,
  currentBranch,
  currentBranchValid,
  candidateBranch,
  candidateBranchValid,
  mergeHeadCommit,
  originCandidateCommit,
  hasUntrackedFiles,
  hasUncommittedChanges,
  diffAvailable,
  changedFiles,
}) {
  if (buildCommand === null) {
    return { runBuild: false, buildReason: 'no-build-configured' };
  }
  if (suite === 'full') {
    return { runBuild: true, buildReason: 'full-suite' };
  }

  const curValid = isValidBranchName(currentBranch) && (currentBranchValid === undefined || currentBranchValid === true);
  const candValid = isValidBranchName(candidateBranch) && (candidateBranchValid === undefined || candidateBranchValid === true);

  if (currentBranch) {
    if (branchForbidsBuildSkip(currentBranch, releaseBranch) || !curValid) {
      return { runBuild: true, buildReason: 'protected-or-invalid-branch' };
    }
    if (candidateBranch) {
      if (candidateBranch !== currentBranch || branchForbidsBuildSkip(candidateBranch, releaseBranch) || !candValid) {
        return { runBuild: true, buildReason: 'candidate-branch-mismatch' };
      }
    }
  } else if (mergeHeadCommit) {
    // Detached trial merge: require explicit valid non-hotfix/non-release candidate matching MERGE_HEAD.
    if (!candidateBranch || branchForbidsBuildSkip(candidateBranch, releaseBranch) || !candValid) {
      return { runBuild: true, buildReason: 'missing-or-protected-candidate' };
    }
  } else {
    // Detached HEAD without verified candidate identity: fail closed and run build.
    return { runBuild: true, buildReason: 'detached-head-unverified' };
  }

  // Whenever candidate identity is supplied during a trial merge (named or detached HEAD),
  // require origin/<candidate> to match MERGE_HEAD.
  if (mergeHeadCommit && candidateBranch) {
    if (!originCandidateCommit || originCandidateCommit !== mergeHeadCommit) {
      return { runBuild: true, buildReason: 'candidate-oid-mismatch' };
    }
  }

  if (hasUntrackedFiles) {
    return { runBuild: true, buildReason: 'untracked-files' };
  }
  if (!mergeHeadCommit && hasUncommittedChanges) {
    return { runBuild: true, buildReason: 'dirty-worktree' };
  }
  if (!diffAvailable || changedFiles.length === 0) {
    return { runBuild: true, buildReason: 'empty-or-unavailable-diff' };
  }

  for (const entry of changedFiles) {
    if (entry.status !== 'A' && entry.status !== 'M') {
      return { runBuild: true, buildReason: 'non-additive-change' };
    }
  }
  for (const entry of changedFiles) {
    if (entry.docsOnly !== true) {
      return { runBuild: true, buildReason: 'non-docs-change' };
    }
  }

  return { runBuild: false, buildReason: 'docs-only' };
}

/**
 * Plan verification gate execution from trusted policy, Git commit bindings, branch identity,
 * worktree cleanliness, and changed-file classification. Pure and fail-closed.
 *
 * @param {Record<string, any>} input
 */
export function planVerification(input) {
  requirePlainObject(input, 'input');

  const baseCommit = requireOid(input.baseCommit, 'baseCommit');
  const objectFormat = detectObjectFormat(baseCommit);
  const candidateCommit = requireOid(input.candidateCommit, 'candidateCommit', objectFormat);

  const policy = normalizePolicy(input.policy);
  const policyDigest = computePolicyDigest(policy);

  if (input.testAll !== undefined && typeof input.testAll !== 'boolean') {
    fail('INVALID_TYPE', 'testAll must be a boolean when provided', 'testAll');
  }
  const suite = input.testAll === true ? 'full' : 'standard';

  const currentBranch = normalizeOptionalBranch(input.currentBranch, 'currentBranch');
  const candidateBranch = normalizeOptionalBranch(input.candidateBranch, 'candidateBranch');

  if (input.currentBranchValid !== undefined && typeof input.currentBranchValid !== 'boolean') {
    fail('INVALID_TYPE', 'currentBranchValid must be a boolean when provided', 'currentBranchValid');
  }
  if (input.candidateBranchValid !== undefined && typeof input.candidateBranchValid !== 'boolean') {
    fail('INVALID_TYPE', 'candidateBranchValid must be a boolean when provided', 'candidateBranchValid');
  }

  const mergeHeadCommit = input.mergeHeadCommit === undefined || input.mergeHeadCommit === null || input.mergeHeadCommit === ''
    ? null
    : requireOid(input.mergeHeadCommit, 'mergeHeadCommit', objectFormat);

  const originCandidateCommit = input.originCandidateCommit === undefined || input.originCandidateCommit === null || input.originCandidateCommit === ''
    ? null
    : requireOid(input.originCandidateCommit, 'originCandidateCommit', objectFormat);

  if (mergeHeadCommit !== null && mergeHeadCommit !== candidateCommit) {
    fail(
      'INVALID_BINDING',
      `mergeHeadCommit ${mergeHeadCommit} does not match candidateCommit ${candidateCommit}`,
      'mergeHeadCommit',
    );
  }

  // Fail closed when cleanliness flags are omitted.
  if (input.hasUntrackedFiles !== undefined && typeof input.hasUntrackedFiles !== 'boolean') {
    fail('INVALID_TYPE', 'hasUntrackedFiles must be a boolean when provided', 'hasUntrackedFiles');
  }
  if (input.hasUncommittedChanges !== undefined && typeof input.hasUncommittedChanges !== 'boolean') {
    fail('INVALID_TYPE', 'hasUncommittedChanges must be a boolean when provided', 'hasUncommittedChanges');
  }
  const hasUntrackedFiles = input.hasUntrackedFiles === undefined ? true : input.hasUntrackedFiles;
  const hasUncommittedChanges = input.hasUncommittedChanges === undefined ? true : input.hasUncommittedChanges;

  let changedFiles = [];
  let diffAvailable = false;
  if (input.diffAvailable !== undefined && typeof input.diffAvailable !== 'boolean') {
    fail('INVALID_TYPE', 'diffAvailable must be a boolean when provided', 'diffAvailable');
  }
  if (input.changedFiles !== undefined && input.changedFiles !== null) {
    if (!Array.isArray(input.changedFiles)) {
      fail('INVALID_TYPE', 'changedFiles must be an array', 'changedFiles');
    }
    changedFiles = input.changedFiles.map((entry, idx) => {
      requirePlainObject(entry, `changedFiles[${idx}]`);
      if (typeof entry.status !== 'string' || entry.status.trim().length === 0) {
        fail('INVALID_FORMAT', `changedFiles[${idx}].status must be a non-empty string`, `changedFiles[${idx}].status`);
      }
      if (typeof entry.path !== 'string' || entry.path.length === 0 || entry.path.includes('\0')) {
        fail('INVALID_FORMAT', `changedFiles[${idx}].path must be a non-empty string without NUL bytes`, `changedFiles[${idx}].path`);
      }
      if (entry.docsOnly !== undefined && typeof entry.docsOnly !== 'boolean') {
        fail('INVALID_TYPE', `changedFiles[${idx}].docsOnly must be a boolean when provided`, `changedFiles[${idx}].docsOnly`);
      }
      return Object.freeze({
        status: entry.status,
        path: entry.path,
        docsOnly: entry.docsOnly === true,
      });
    });
    diffAvailable = input.diffAvailable === undefined ? changedFiles.length > 0 : input.diffAvailable;
  } else {
    diffAvailable = false;
  }

  const { runBuild, buildReason } = evaluateBuildDecision({
    buildCommand: policy.buildCommand,
    suite,
    releaseBranch: policy.releaseBranch,
    currentBranch,
    currentBranchValid: input.currentBranchValid,
    candidateBranch,
    candidateBranchValid: input.candidateBranchValid,
    mergeHeadCommit,
    originCandidateCommit,
    hasUntrackedFiles,
    hasUncommittedChanges,
    diffAvailable,
    changedFiles,
  });

  const steps = [
    Object.freeze({
      name: 'local_gate',
      kind: 'local_gate',
      command: policy.localGateCommand,
      required: true,
      run: true,
      skipReason: null,
    }),
  ];
  if (policy.buildCommand !== null) {
    steps.push(Object.freeze({
      name: 'build',
      kind: 'build',
      command: policy.buildCommand,
      required: runBuild,
      run: runBuild,
      skipReason: runBuild ? null : 'docs-only',
    }));
  }

  const body = {
    schema: VERIFICATION_PLAN_SCHEMA,
    version: VERIFICATION_CONTRACT_VERSION,
    objectFormat,
    baseCommit,
    candidateCommit,
    defaultBranch: policy.defaultBranch,
    releaseBranch: policy.releaseBranch,
    localGateCommand: policy.localGateCommand,
    buildCommand: policy.buildCommand,
    policyDigest,
    suite,
    runBuild,
    buildReason,
    steps: Object.freeze(steps),
  };

  const planDigest = computePlanDigest(body);
  return Object.freeze({
    ...body,
    planDigest,
  });
}

/**
 * Validate a serialized verification plan and verify its `planDigest` has not been tampered with.
 * @param {Record<string, any>} plan
 */
export function validateVerificationPlan(plan) {
  requirePlainObject(plan, 'plan');
  if (plan.schema !== VERIFICATION_PLAN_SCHEMA) {
    fail('INVALID_FORMAT', `plan.schema must be "${VERIFICATION_PLAN_SCHEMA}" (got ${safeDisplay(plan.schema)})`, 'plan.schema');
  }
  if (typeof plan.version !== 'string') {
    fail('MISSING_FIELD', 'plan.version is required', 'plan.version');
  }
  try {
    assertSupportedMajor(plan.version, CONTRACT_MAJOR_VERSION);
  } catch (err) {
    const code = err?.code === 'UNKNOWN_MAJOR_VERSION' ? 'UNKNOWN_MAJOR_VERSION' : 'INVALID_FORMAT';
    fail(code, err instanceof Error ? err.message : String(err), 'plan.version');
  }

  const baseCommit = requireOid(plan.baseCommit, 'plan.baseCommit');
  const objectFormat = detectObjectFormat(baseCommit);
  if (plan.objectFormat !== objectFormat) {
    fail('INVALID_BINDING', `plan.objectFormat "${safeDisplay(plan.objectFormat)}" does not match baseCommit format "${objectFormat}"`, 'plan.objectFormat');
  }
  const candidateCommit = requireOid(plan.candidateCommit, 'plan.candidateCommit', objectFormat);

  if (!VERIFICATION_SUITES.includes(plan.suite)) {
    fail('INVALID_STATUS', `plan.suite must be one of [${VERIFICATION_SUITES.join(', ')}]`, 'plan.suite');
  }
  if (typeof plan.runBuild !== 'boolean') {
    fail('INVALID_TYPE', 'plan.runBuild must be a boolean', 'plan.runBuild');
  }
  if (!BUILD_REASONS.includes(plan.buildReason)) {
    fail('INVALID_STATUS', `plan.buildReason "${safeDisplay(plan.buildReason)}" is not a supported build reason`, 'plan.buildReason');
  }
  if (!plan.runBuild && plan.buildReason !== 'docs-only' && plan.buildReason !== 'no-build-configured') {
    fail('INVALID_STATUS', `plan.runBuild=false is incompatible with buildReason "${plan.buildReason}"`, 'plan.buildReason');
  }
  if (plan.runBuild && (plan.buildReason === 'docs-only' || plan.buildReason === 'no-build-configured')) {
    fail('INVALID_STATUS', `plan.runBuild=true is incompatible with buildReason "${plan.buildReason}"`, 'plan.buildReason');
  }

  const localGateCommand = normalizeNonEmptyCommand(plan.localGateCommand, 'plan.localGateCommand');
  const buildCommand = normalizeNonEmptyCommand(plan.buildCommand, 'plan.buildCommand', { nullable: true });
  if (buildCommand === null && plan.runBuild) {
    fail('INVALID_STATUS', 'plan.runBuild cannot be true when plan.buildCommand is null', 'plan.runBuild');
  }
  if (buildCommand === null && plan.buildReason !== 'no-build-configured') {
    fail('INVALID_STATUS', 'plan.buildReason must be "no-build-configured" when plan.buildCommand is null', 'plan.buildReason');
  }

  if (typeof plan.defaultBranch !== 'string' || plan.defaultBranch.trim().length === 0 || /\s/.test(plan.defaultBranch) || CONTROL_CHAR_RE.test(plan.defaultBranch)) {
    fail('INVALID_FORMAT', 'plan.defaultBranch must be a non-empty string without whitespace or control chars', 'plan.defaultBranch');
  }
  const releaseBranch = plan.releaseBranch === null || plan.releaseBranch === undefined ? null : plan.releaseBranch;
  if (releaseBranch !== null && (typeof releaseBranch !== 'string' || releaseBranch.trim().length === 0 || /\s/.test(releaseBranch) || CONTROL_CHAR_RE.test(releaseBranch))) {
    fail('INVALID_FORMAT', 'plan.releaseBranch must be null or a non-empty string', 'plan.releaseBranch');
  }

  const policyDigest = requireSha256(plan.policyDigest, 'plan.policyDigest');
  const planDigest = requireSha256(plan.planDigest, 'plan.planDigest');

  if (!Array.isArray(plan.steps) || plan.steps.length === 0) {
    fail('MISSING_FIELD', 'plan.steps must be a non-empty array', 'plan.steps');
  }

  const seenNames = new Set();
  const normalizedSteps = plan.steps.map((rawStep, idx) => {
    requirePlainObject(rawStep, `plan.steps[${idx}]`);
    if (typeof rawStep.name !== 'string' || rawStep.name.trim().length === 0) {
      fail('INVALID_FORMAT', `plan.steps[${idx}].name must be a non-empty string`, `plan.steps[${idx}].name`);
    }
    if (seenNames.has(rawStep.name)) {
      fail('INVALID_FORMAT', `Duplicate step "${rawStep.name}" in plan.steps`, `plan.steps[${idx}].name`);
    }
    seenNames.add(rawStep.name);
    if (!VERIFICATION_STEP_KINDS.includes(rawStep.kind)) {
      fail('INVALID_STATUS', `plan.steps[${idx}].kind must be one of [${VERIFICATION_STEP_KINDS.join(', ')}]`, `plan.steps[${idx}].kind`);
    }
    const command = normalizeNonEmptyCommand(rawStep.command, `plan.steps[${idx}].command`);
    if (typeof rawStep.required !== 'boolean' || typeof rawStep.run !== 'boolean') {
      fail('INVALID_TYPE', `plan.steps[${idx}].required and .run must be booleans`, `plan.steps[${idx}]`);
    }
    if (rawStep.required !== rawStep.run) {
      fail('INVALID_STATUS', `plan.steps[${idx}].required must match .run`, `plan.steps[${idx}].required`);
    }
    const skipReason = rawStep.skipReason === undefined || rawStep.skipReason === null ? null : rawStep.skipReason;
    if (rawStep.run && skipReason !== null) {
      fail('INVALID_STATUS', `Executable step "${rawStep.name}" cannot carry a skipReason`, `plan.steps[${idx}].skipReason`);
    }
    if (!rawStep.run && (typeof skipReason !== 'string' || skipReason.trim().length === 0)) {
      fail('INVALID_STATUS', `Skipped step "${rawStep.name}" requires a non-empty skipReason`, `plan.steps[${idx}].skipReason`);
    }
    return Object.freeze({
      name: rawStep.name,
      kind: rawStep.kind,
      command,
      required: rawStep.required,
      run: rawStep.run,
      skipReason,
    });
  });

  const gateStep = normalizedSteps.find((s) => s.name === 'local_gate');
  if (!gateStep || gateStep.kind !== 'local_gate' || gateStep.command !== localGateCommand || !gateStep.run) {
    fail('INVALID_BINDING', 'plan.steps must include runnable local_gate matching plan.localGateCommand', 'plan.steps');
  }
  const buildStep = normalizedSteps.find((s) => s.name === 'build');
  if (buildCommand === null && buildStep) {
    fail('INVALID_BINDING', 'plan.steps must not include build when plan.buildCommand is null', 'plan.steps');
  }
  if (buildCommand !== null) {
    if (!buildStep || buildStep.kind !== 'build' || buildStep.command !== buildCommand || buildStep.run !== plan.runBuild) {
      fail('INVALID_BINDING', 'plan.steps build entry does not match plan.buildCommand and plan.runBuild', 'plan.steps');
    }
  }
  const expectedStepCount = buildCommand === null ? 1 : 2;
  if (normalizedSteps.length !== expectedStepCount) {
    fail('INVALID_BINDING', `Unexpected step count in plan.steps (expected ${expectedStepCount}, got ${normalizedSteps.length})`, 'plan.steps');
  }

  const normalized = Object.freeze({
    schema: VERIFICATION_PLAN_SCHEMA,
    version: plan.version,
    objectFormat,
    baseCommit,
    candidateCommit,
    defaultBranch: plan.defaultBranch,
    releaseBranch,
    localGateCommand,
    buildCommand,
    policyDigest,
    suite: plan.suite,
    runBuild: plan.runBuild,
    buildReason: plan.buildReason,
    steps: Object.freeze(normalizedSteps),
    planDigest,
  });

  const recomputedDigest = computePlanDigest(normalized);
  if (recomputedDigest !== planDigest) {
    fail('INVALID_BINDING', `planDigest mismatch (expected ${recomputedDigest}, got ${planDigest})`, 'plan.planDigest');
  }
  return normalized;
}

/**
 * Normalize check execution results against a validated verification plan into a contract-compatible
 * `ai-workflow.verification-evidence` v1 record bound to base, candidate, runtime, policy, plan, and checks.
 * Always emits `verdict: 'tests-only'` and `authorizesMerge: false`.
 *
 * @param {{ plan: Record<string, any>; checks: Array<Record<string, any>>; runtimeCommit: string; isolatedEnv: boolean; recordedAt: string; expiresAt?: string | null }} input
 */
export function normalizeVerificationEvidence(input) {
  requirePlainObject(input, 'input');
  const plan = validateVerificationPlan(input.plan);
  const runtimeCommit = requireOid(input.runtimeCommit, 'runtimeCommit', plan.objectFormat);

  if (typeof input.isolatedEnv !== 'boolean') {
    fail('MISSING_FIELD', 'isolatedEnv must be explicitly supplied as a boolean', 'isolatedEnv');
  }
  if (!Array.isArray(input.checks)) {
    fail('INVALID_TYPE', 'checks must be an array', 'checks');
  }

  const recordedAt = normalizeIsoUtc(input.recordedAt, 'recordedAt');
  const expiresAt = input.expiresAt === undefined || input.expiresAt === null
    ? null
    : normalizeIsoUtc(input.expiresAt, 'expiresAt');
  if (expiresAt && Date.parse(expiresAt) < Date.parse(recordedAt)) {
    fail('INVALID_FORMAT', 'expiresAt cannot precede recordedAt', 'expiresAt');
  }

  const stepByName = new Map(plan.steps.map((s) => [s.name, s]));
  const rawCheckByName = new Map();
  for (let i = 0; i < input.checks.length; i += 1) {
    const raw = input.checks[i];
    requirePlainObject(raw, `checks[${i}]`);
    if (typeof raw.name !== 'string' || raw.name.trim().length === 0) {
      fail('INVALID_FORMAT', `checks[${i}].name must be a non-empty string`, `checks[${i}].name`);
    }
    if (!stepByName.has(raw.name)) {
      fail('INVALID_BINDING', `Unexpected check "${raw.name}" not declared in verification plan`, `checks[${i}].name`);
    }
    if (rawCheckByName.has(raw.name)) {
      fail('INVALID_FORMAT', `Duplicate check result for "${raw.name}"`, `checks[${i}].name`);
    }
    rawCheckByName.set(raw.name, raw);
  }

  const normalizedChecks = [];
  let priorFailed = false;
  let overallStatus = 'pass';
  let overallExitCode = 0;

  for (const step of plan.steps) {
    const raw = rawCheckByName.get(step.name);
    if (!raw) {
      fail('MISSING_CHECK', `Missing check result for planned step "${step.name}"`, `checks.${step.name}`);
    }
    if (raw.command !== undefined && raw.command !== step.command) {
      fail('INVALID_BINDING', `Check "${step.name}" command does not match planned command`, `checks.${step.name}.command`);
    }
    if (typeof raw.status !== 'string' || !VERIFICATION_CHECK_STATUSES.includes(raw.status)) {
      fail('INVALID_STATUS', `Check "${step.name}" status must be one of [${VERIFICATION_CHECK_STATUSES.join(', ')}]`, `checks.${step.name}.status`);
    }

    const exitCode = raw.exitCode === undefined ? null : raw.exitCode;
    const rawSkipReason = raw.skipReason === undefined || raw.skipReason === null ? null : raw.skipReason;
    let skipReason = rawSkipReason;

    if (raw.status === 'skipped') {
      if (exitCode !== null) {
        fail('INVALID_STATUS', `Skipped check "${step.name}" must have exitCode null`, `checks.${step.name}.exitCode`);
      }
      if (step.run) {
        if (!priorFailed || rawSkipReason !== 'prior-step-failed') {
          fail('INVALID_STATUS', `Required check "${step.name}" cannot be skipped`, `checks.${step.name}.status`);
        }
        skipReason = 'prior-step-failed';
      } else {
        if (rawSkipReason !== null && rawSkipReason !== step.skipReason) {
          fail('INVALID_STATUS', `Skipped check "${step.name}" skipReason "${rawSkipReason}" does not match planned "${step.skipReason}"`, `checks.${step.name}.skipReason`);
        }
        skipReason = step.skipReason;
      }
    } else {
      if (!step.run) {
        fail('INVALID_STATUS', `Planned skipped step "${step.name}" must report status "skipped"`, `checks.${step.name}.status`);
      }
      if (!Number.isInteger(exitCode) || exitCode < 0 || exitCode > 255) {
        fail('INVALID_FORMAT', `Check "${step.name}" exitCode must be an integer between 0 and 255`, `checks.${step.name}.exitCode`);
      }
      if (raw.status === 'pass' && exitCode !== 0) {
        fail('INVALID_STATUS', `Check "${step.name}" status "pass" requires exitCode 0`, `checks.${step.name}.exitCode`);
      }
      if ((raw.status === 'fail' || raw.status === 'error') && exitCode === 0) {
        fail('INVALID_STATUS', `Check "${step.name}" status "${raw.status}" requires nonzero exitCode`, `checks.${step.name}.exitCode`);
      }
      if (rawSkipReason !== null) {
        fail('INVALID_STATUS', `Executed check "${step.name}" cannot carry a skipReason`, `checks.${step.name}.skipReason`);
      }
      skipReason = null;
    }

    if (raw.status === 'error') {
      priorFailed = true;
      if (overallStatus !== 'error') {
        overallStatus = 'error';
        overallExitCode = exitCode;
      }
    } else if (raw.status === 'fail') {
      priorFailed = true;
      if (overallStatus === 'pass') {
        overallStatus = 'fail';
        overallExitCode = exitCode;
      }
    }

    normalizedChecks.push(Object.freeze({
      name: step.name,
      kind: step.kind,
      command: step.command,
      required: step.required,
      status: raw.status,
      exitCode,
      skipReason,
    }));
  }

  const baseEvidence = validateVerificationEvidence({
    schema: VERIFICATION_EVIDENCE_SCHEMA,
    version: VERIFICATION_CONTRACT_VERSION,
    runtimeCommit,
    baseCommit: plan.baseCommit,
    candidateCommit: plan.candidateCommit,
    command: plan.localGateCommand,
    status: overallStatus,
    exitCode: overallExitCode,
    verdict: 'tests-only',
    authorizesMerge: false,
    isolatedEnv: input.isolatedEnv,
    recordedAt,
    expiresAt,
  });

  const frozenChecks = Object.freeze(normalizedChecks);
  const checksDigest = computeChecksDigest(frozenChecks);
  const payload = {
    ...baseEvidence,
    policyDigest: plan.policyDigest,
    planDigest: plan.planDigest,
    suite: plan.suite,
    buildDecision: plan.runBuild ? 'run' : 'skip',
    buildReason: plan.buildReason,
    checks: frozenChecks,
    checksDigest,
  };
  const evidenceDigest = computeEvidenceDigest(payload);
  return Object.freeze({
    ...payload,
    evidenceDigest,
  });
}

/**
 * Verify that an emitted verification evidence object is contract-valid, untampered, fresh,
 * isolated, and bound to the exact expected base commit, candidate commit, runtime commit,
 * policy digest, plan digest, gate command, and checks. Rejects replay across commits or policies.
 *
 * Callers requiring full policy, plan, command, or check-set binding MUST supply
 * `expectedPolicyDigest`, `expectedPlanDigest`, `expectedLocalGateCommand`, and `expectedChecks`
 * (omitting any of those skips that specific assertion). `requireExpiry` defaults to `true`;
 * callers verifying evidence emitted directly by `core/verify-local-ci.sh` (which emits
 * `expiresAt: null` when no explicit TTL is configured) must pass `requireExpiry: false`
 * unless an expiry is populated separately.
 *
 * @param {Record<string, any>} evidence
 * @param {Record<string, any>} [expectations]
 */
export function verifyEvidenceBinding(evidence, expectations = {}) {
  requirePlainObject(evidence, 'evidence');
  requirePlainObject(expectations, 'expectations');

  const {
    expectedBaseCommit,
    expectedCandidateCommit,
    expectedRuntimeCommit,
    expectedPolicyDigest,
    expectedPlanDigest,
    expectedLocalGateCommand,
    expectedChecks = null,
    now = new Date().toISOString().replace(/\.\d{3}Z$/, 'Z'),
    requireIsolated = true,
    requirePass = true,
    requireExpiry = true,
  } = expectations;

  let contractEvidence;
  try {
    contractEvidence = validateVerificationEvidence(evidence);
  } catch (err) {
    fail(err?.code || 'INVALID_FORMAT', err instanceof Error ? err.message : String(err), err?.field || 'evidence');
  }

  const fmt = contractEvidence.objectFormat;
  const expBase = requireOid(expectedBaseCommit, 'expectedBaseCommit', fmt);
  const expCand = requireOid(expectedCandidateCommit, 'expectedCandidateCommit', fmt);
  const expRuntime = requireOid(expectedRuntimeCommit, 'expectedRuntimeCommit', fmt);
  const nowIso = normalizeIsoUtc(now, 'now');

  if (contractEvidence.runtimeCommit !== expRuntime) {
    fail('INVALID_BINDING', `Evidence runtimeCommit ${contractEvidence.runtimeCommit} does not match expected ${expRuntime}`, 'runtimeCommit');
  }

  try {
    assertEvidenceNotStale(contractEvidence, {
      expectedBaseCommit: expBase,
      expectedCandidateCommit: expCand,
      now: nowIso,
    });
  } catch (err) {
    fail(err?.code || 'STALE_EVIDENCE', err instanceof Error ? err.message : String(err), err?.field || 'evidence');
  }

  if (Date.parse(contractEvidence.recordedAt) > Date.parse(nowIso)) {
    fail('STALE_EVIDENCE', `Evidence recordedAt ${contractEvidence.recordedAt} is in the future relative to ${nowIso}`, 'recordedAt');
  }
  if (requireExpiry && !contractEvidence.expiresAt) {
    fail('MISSING_FIELD', 'Evidence expiresAt is required', 'expiresAt');
  }

  if (expectedLocalGateCommand !== undefined) {
    const expCmd = normalizeNonEmptyCommand(expectedLocalGateCommand, 'expectedLocalGateCommand');
    if (contractEvidence.command !== expCmd) {
      fail('INVALID_BINDING', `Evidence command does not match trusted gate command`, 'command');
    }
  }

  const policyDigest = requireSha256(evidence.policyDigest, 'policyDigest');
  const planDigest = requireSha256(evidence.planDigest, 'planDigest');
  const checksDigest = requireSha256(evidence.checksDigest, 'checksDigest');
  const evidenceDigest = requireSha256(evidence.evidenceDigest, 'evidenceDigest');

  if (expectedPolicyDigest !== undefined) {
    const expPolicy = requireSha256(expectedPolicyDigest, 'expectedPolicyDigest');
    if (policyDigest !== expPolicy) {
      fail('INVALID_BINDING', `Evidence policyDigest ${policyDigest} does not match expected ${expPolicy}`, 'policyDigest');
    }
  }
  if (expectedPlanDigest !== undefined) {
    const expPlan = requireSha256(expectedPlanDigest, 'expectedPlanDigest');
    if (planDigest !== expPlan) {
      fail('INVALID_BINDING', `Evidence planDigest ${planDigest} does not match expected ${expPlan}`, 'planDigest');
    }
  }

  if (!VERIFICATION_SUITES.includes(evidence.suite)) {
    fail('INVALID_STATUS', `Evidence suite must be one of [${VERIFICATION_SUITES.join(', ')}]`, 'suite');
  }
  if (evidence.buildDecision !== 'run' && evidence.buildDecision !== 'skip') {
    fail('INVALID_STATUS', 'Evidence buildDecision must be "run" or "skip"', 'buildDecision');
  }
  if (!BUILD_REASONS.includes(evidence.buildReason)) {
    fail('INVALID_STATUS', `Evidence buildReason "${safeDisplay(evidence.buildReason)}" is unsupported`, 'buildReason');
  }
  if (evidence.buildDecision === 'skip' && evidence.buildReason !== 'docs-only' && evidence.buildReason !== 'no-build-configured') {
    fail('INVALID_STATUS', `Evidence buildDecision "skip" is incompatible with buildReason "${evidence.buildReason}"`, 'buildReason');
  }
  if (!Array.isArray(evidence.checks) || evidence.checks.length === 0) {
    fail('MISSING_CHECK', 'Evidence checks must be a non-empty array', 'checks');
  }

  const normalizedChecks = evidence.checks.map((c, idx) => {
    requirePlainObject(c, `checks[${idx}]`);
    if (typeof c.name !== 'string' || c.name.trim().length === 0) {
      fail('INVALID_FORMAT', `checks[${idx}].name must be a non-empty string`, `checks[${idx}].name`);
    }
    if (!VERIFICATION_STEP_KINDS.includes(c.kind)) {
      fail('INVALID_STATUS', `checks[${idx}].kind is unsupported`, `checks[${idx}].kind`);
    }
    const command = normalizeNonEmptyCommand(c.command, `checks[${idx}].command`);
    if (typeof c.required !== 'boolean') {
      fail('INVALID_TYPE', `checks[${idx}].required must be a boolean`, `checks[${idx}].required`);
    }
    if (!VERIFICATION_CHECK_STATUSES.includes(c.status)) {
      fail('INVALID_STATUS', `checks[${idx}].status is unsupported`, `checks[${idx}].status`);
    }
    const exitCode = c.exitCode === undefined ? null : c.exitCode;
    const skipReason = c.skipReason === undefined || c.skipReason === null ? null : c.skipReason;
    if (c.status === 'skipped' && exitCode !== null) {
      fail('INVALID_STATUS', `Skipped check "${c.name}" must have exitCode null`, `checks[${idx}].exitCode`);
    }
    if (c.status === 'pass' && exitCode !== 0) {
      fail('INVALID_STATUS', `Check "${c.name}" status "pass" requires exitCode 0`, `checks[${idx}].exitCode`);
    }
    if ((c.status === 'fail' || c.status === 'error') && (!Number.isInteger(exitCode) || exitCode <= 0 || exitCode > 255)) {
      fail('INVALID_STATUS', `Check "${c.name}" status "${c.status}" requires nonzero exitCode`, `checks[${idx}].exitCode`);
    }
    return Object.freeze({
      name: c.name,
      kind: c.kind,
      command,
      required: c.required,
      status: c.status,
      exitCode,
      skipReason,
    });
  });

  if (computeChecksDigest(normalizedChecks) !== checksDigest) {
    fail('INVALID_BINDING', 'Evidence checksDigest does not match checks payload', 'checksDigest');
  }

  const candidateForDigest = {
    ...contractEvidence,
    policyDigest,
    planDigest,
    suite: evidence.suite,
    buildDecision: evidence.buildDecision,
    buildReason: evidence.buildReason,
    checks: Object.freeze(normalizedChecks),
    checksDigest,
  };
  if (computeEvidenceDigest(candidateForDigest) !== evidenceDigest) {
    fail('INVALID_BINDING', 'Evidence evidenceDigest does not match evidence payload', 'evidenceDigest');
  }

  const checkNames = normalizedChecks.map((c) => c.name);
  if (new Set(checkNames).size !== checkNames.length) {
    fail('INVALID_FORMAT', 'Evidence checks contain duplicate check names', 'checks');
  }
  const gateCheck = normalizedChecks.find((c) => c.name === 'local_gate');
  if (!gateCheck || !gateCheck.required || gateCheck.command !== contractEvidence.command) {
    fail('INVALID_BINDING', 'Evidence checks must include required local_gate matching evidence.command', 'checks');
  }
  const buildCheck = normalizedChecks.find((c) => c.name === 'build');
  if (evidence.buildDecision === 'skip' && buildCheck && buildCheck.status !== 'skipped') {
    fail('INVALID_STATUS', 'Evidence buildDecision "skip" conflicts with executed build check', 'checks');
  }
  if (evidence.buildDecision === 'run' && (!buildCheck || (buildCheck.status === 'skipped' && buildCheck.skipReason !== 'prior-step-failed'))) {
    fail('INVALID_STATUS', 'Evidence buildDecision "run" requires an executed build check (unless prior step failed)', 'checks');
  }
  if (expectedChecks !== null) {
    if (!Array.isArray(expectedChecks) || expectedChecks.length === 0) {
      fail('INVALID_TYPE', 'expectedChecks must be a non-empty array of check names', 'expectedChecks');
    }
    const actualSet = new Set(checkNames);
    for (const reqName of expectedChecks) {
      if (!actualSet.has(reqName)) {
        fail('MISSING_CHECK', `Evidence is missing expected check "${reqName}"`, 'checks');
      }
    }
    if (actualSet.size !== new Set(expectedChecks).size) {
      fail('INVALID_BINDING', 'Evidence checks do not match expectedChecks set', 'checks');
    }
  }

  if (requireIsolated && contractEvidence.isolatedEnv !== true) {
    fail('INVALID_BINDING', 'Evidence must come from an isolated environment', 'isolatedEnv');
  }
  if (requirePass && (contractEvidence.status !== 'pass' || contractEvidence.exitCode !== 0)) {
    fail('INVALID_STATUS', `Evidence status "${contractEvidence.status}" (exitCode ${contractEvidence.exitCode}) is not passing`, 'status');
  }
  if (requirePass) {
    for (const c of normalizedChecks) {
      if (c.required && c.status !== 'pass') {
        fail('INVALID_STATUS', `Required check "${c.name}" did not pass (status "${c.status}")`, 'checks');
      }
    }
  }

  return Object.freeze({
    ok: true,
    evidence: Object.freeze({
      ...candidateForDigest,
      evidenceDigest,
    }),
  });
}

function shellSingleQuote(value) {
  const s = String(value);
  if (CONTROL_CHAR_RE.test(s)) {
    fail('INVALID_FORMAT', 'Shell output field must not contain control characters');
  }
  return `'${s.replaceAll("'", "'\\''")}'`;
}

function formatPlanShell(plan) {
  const hasBuild = plan.buildCommand !== null ? '1' : '0';
  return [
    `PLAN_SUITE=${shellSingleQuote(plan.suite)}`,
    `PLAN_RUN_BUILD=${plan.runBuild ? '1' : '0'}`,
    `PLAN_HAS_BUILD=${hasBuild}`,
    `PLAN_BUILD_REASON=${shellSingleQuote(plan.buildReason)}`,
    `PLAN_OBJECT_FORMAT=${shellSingleQuote(plan.objectFormat)}`,
    `PLAN_BASE_COMMIT=${shellSingleQuote(plan.baseCommit)}`,
    `PLAN_CANDIDATE_COMMIT=${shellSingleQuote(plan.candidateCommit)}`,
    `PLAN_POLICY_DIGEST=${shellSingleQuote(plan.policyDigest)}`,
    `PLAN_DIGEST=${shellSingleQuote(plan.planDigest)}`,
  ].join('\n');
}

function readJsonInput(inputPath) {
  const rawText = inputPath
    ? fs.readFileSync(inputPath, 'utf8')
    : fs.readFileSync(0, 'utf8');
  let parsed;
  try {
    parsed = JSON.parse(rawText);
  } catch (err) {
    fail('INVALID_FORMAT', `Invalid JSON input: ${err instanceof Error ? err.message : String(err)}`);
  }
  return parsed;
}

function parseCliArgs(argv) {
  const args = [...argv];
  if (args.length === 0 || args[0] === '--help' || args[0] === '-h' || args[0] === 'help') {
    return { command: 'help', inputPath: null, format: 'json' };
  }
  const command = args.shift();
  if (!['plan', 'evidence', 'verify-evidence'].includes(command)) {
    fail('INVALID_FORMAT', `Unknown command "${command}". Expected plan, evidence, or verify-evidence.`);
  }
  let inputPath = null;
  let format = 'json';
  for (let i = 0; i < args.length; i += 1) {
    const a = args[i];
    if (a === '--input' && args[i + 1]) {
      inputPath = args[i + 1];
      i += 1;
    } else if (a === '--format' && args[i + 1]) {
      format = args[i + 1];
      i += 1;
    } else {
      fail('INVALID_FORMAT', `Unknown or incomplete option: ${a}`);
    }
  }
  if (format !== 'json' && format !== 'shell') {
    fail('INVALID_FORMAT', `Unsupported --format "${format}". Expected json or shell.`);
  }
  if (command !== 'plan' && format !== 'json') {
    fail('INVALID_FORMAT', `--format shell is only supported for the plan command`);
  }
  return { command, inputPath, format };
}

function formatHelp() {
  return `packages/verification — verification planning and evidence normalization

Usage:
  node packages/verification/index.mjs plan [--input <file>] [--format json|shell]
  node packages/verification/index.mjs evidence [--input <file>]
  node packages/verification/index.mjs verify-evidence [--input <file>]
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
    const { command, inputPath, format } = parseCliArgs(process.argv.slice(2));
    if (command === 'help') {
      process.stdout.write(formatHelp());
    } else if (command === 'plan') {
      const plan = planVerification(readJsonInput(inputPath));
      if (format === 'shell') {
        process.stdout.write(`${formatPlanShell(plan)}\n`);
      } else {
        process.stdout.write(`${JSON.stringify(plan, null, 2)}\n`);
      }
    } else if (command === 'evidence') {
      const evidence = normalizeVerificationEvidence(readJsonInput(inputPath));
      process.stdout.write(`${JSON.stringify(evidence, null, 2)}\n`);
    } else if (command === 'verify-evidence') {
      const payload = requirePlainObject(readJsonInput(inputPath), 'input');
      const verified = verifyEvidenceBinding(payload.evidence, payload);
      process.stdout.write(`${JSON.stringify(verified, null, 2)}\n`);
    }
  } catch (err) {
    const code = err instanceof VerificationError ? err.code : 'VERIFICATION_ERROR';
    const msg = err instanceof Error ? err.message : String(err);
    process.stderr.write(`VERIFICATION_ERROR: ${msg.startsWith(`${code}:`) ? msg : `${code}: ${msg}`}\n`);
    process.exitCode = 1;
  }
}
