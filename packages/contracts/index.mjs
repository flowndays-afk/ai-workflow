// Versioned v1 contracts, validators, merge-authorization guard, and legacy adapters
// for ai-workflow. Zero external runtime dependencies; zero imports from core/, bin/, or scripts/.

export const CONTRACT_MAJOR_VERSION = 1;
export const CONTRACT_VERSION = '1.0.0';

export const HANDSHAKE_SIGNAL_SCHEMA = 'ai-workflow.handshake-signal';
export const ORDER_SNAPSHOT_SCHEMA = 'ai-workflow.order-snapshot';
export const VERIFICATION_EVIDENCE_SCHEMA = 'ai-workflow.verification-evidence';

export const CONTRACT_KINDS = Object.freeze([
  HANDSHAKE_SIGNAL_SCHEMA,
  ORDER_SNAPSHOT_SCHEMA,
  VERIFICATION_EVIDENCE_SCHEMA,
]);

export const SIGNAL_KINDS = Object.freeze([
  'READY',
  'FIX',
  'PASS',
  'MINOR_FIX',
  'ABORT',
  'ESCALATE',
  'SYNC_BUILDER',
  'SYNC_REVIEWER',
]);

export const MERGE_DIRECTIVES = Object.freeze(['HOLD', 'squash']);
export const ORDER_STATES = Object.freeze(['NEW', 'CLAIMED', 'BLOCKED', 'DONE', 'CANCELLED']);
export const ROLE_STATUSES = Object.freeze(['OPEN', 'PENDING', 'STARTED', 'LEGACY']);
export const PRIORITY_LEVELS = Object.freeze(['P0', 'P1', 'P2', 'P3']);
export const RISK_LEVELS = Object.freeze(['R0', 'R1', 'R2', 'R3']);
export const WORKFLOW_TIERS = Object.freeze(['AUTO', 'SOLO', 'CROSS', 'CRITICAL']);
export const MERGE_POLICIES = Object.freeze(['AUTO_AFTER_PASS', 'HUMAN_APPROVAL']);
export const EVIDENCE_STATUSES = Object.freeze(['pass', 'fail', 'skipped', 'error']);
export const VERIFICATION_VERDICTS = Object.freeze(['tests-only']);
export const OBJECT_FORMATS = Object.freeze(['sha1', 'sha256']);

const SHA256_OID_RE = /^[0-9a-f]{64}$/;
const SHA1_OID_RE = /^[0-9a-f]{40}$/;
const SEMVER_RE = /^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$/;
const ISO_UTC_RE = /^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(?:\.[0-9]{1,3})?Z$/;
const ORDER_ID_RE = /^[1-9][0-9]*[a-z]?$/;
const ACTOR_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;

export class ContractValidationError extends Error {
  /**
   * @param {string} code
   * @param {string} message
   * @param {string | null} [field]
   */
  constructor(code, message, field = null) {
    super(`${code}: ${message}`);
    this.name = 'ContractValidationError';
    this.code = code;
    this.field = field;
  }
}

function fail(code, message, field = null) {
  throw new ContractValidationError(code, message, field);
}

function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function requireObject(value, label) {
  if (!isPlainObject(value)) {
    fail('INVALID_TYPE', `${label} must be a plain object`, label);
  }
}

function requireNonEmptyString(value, field) {
  if (typeof value !== 'string' || value.trim().length === 0) {
    fail('MISSING_FIELD', `${field} must be a non-empty string`, field);
  }
  return value.trim();
}

function requireEnum(value, allowed, field) {
  if (typeof value !== 'string' || !allowed.includes(value)) {
    fail('INVALID_STATUS', `${field} must be one of [${allowed.join(', ')}] (got ${String(value)})`, field);
  }
  return value;
}

/**
 * Return true for lowercase full Git commit OIDs (64-hex SHA-256 or 40-hex SHA-1).
 * @param {unknown} value
 * @returns {boolean}
 */
export function isCommitOid(value) {
  if (typeof value !== 'string') return false;
  return SHA256_OID_RE.test(value) || SHA1_OID_RE.test(value);
}

function detectObjectFormat(oid) {
  if (SHA256_OID_RE.test(oid)) return 'sha256';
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

function requireIsoUtc(value, field) {
  if (value === undefined || value === null || value === '') {
    fail('MISSING_FIELD', `${field} is required`, field);
  }
  if (typeof value !== 'string' || !ISO_UTC_RE.test(value) || Number.isNaN(Date.parse(value))) {
    fail('INVALID_FORMAT', `${field} must be a valid ISO-8601 UTC timestamp (YYYY-MM-DDTHH:MM:SSZ)`, field);
  }
  return value;
}

function requireActor(value, field, { nullable = false } = {}) {
  if (value === null || value === undefined) {
    if (nullable) return null;
    fail('MISSING_FIELD', `${field} is required`, field);
  }
  if (typeof value !== 'string' || !ACTOR_RE.test(value)) {
    fail('INVALID_FORMAT', `${field} must be a lowercase actor identifier`, field);
  }
  return value;
}

/**
 * Parse a strict X.Y.Z contract version string.
 * @param {unknown} value
 * @returns {{ major: number; minor: number; patch: number; raw: string }}
 */
export function parseSemver(value) {
  if (typeof value !== 'string' || !SEMVER_RE.test(value)) {
    fail('INVALID_FORMAT', `version must be strict semver X.Y.Z (got ${String(value)})`, 'version');
  }
  const [major, minor, patch] = value.split('.').map(Number);
  return { major, minor, patch, raw: value };
}

/**
 * Reject unknown major versions fail-closed. Minor/patch additions within the
 * supported major remain accepted.
 * @param {unknown} version
 * @param {number} [supportedMajor]
 */
export function assertSupportedMajor(version, supportedMajor = CONTRACT_MAJOR_VERSION) {
  const parsed = parseSemver(version);
  if (parsed.major !== supportedMajor) {
    fail(
      'UNKNOWN_MAJOR_VERSION',
      `Unsupported contract major version ${parsed.major} in "${parsed.raw}" (supported: ${supportedMajor}.x.y)`,
      'version',
    );
  }
  return parsed;
}

function validateEnvelope(obj, expectedSchema, label) {
  requireObject(obj, label);
  if (!('schema' in obj) || obj.schema === undefined || obj.schema === null) {
    fail('MISSING_FIELD', 'schema is required', 'schema');
  }
  if (obj.schema !== expectedSchema) {
    fail('INVALID_FORMAT', `schema must be "${expectedSchema}" (got "${String(obj.schema)}")`, 'schema');
  }
  if (!('version' in obj) || obj.version === undefined || obj.version === null) {
    fail('MISSING_FIELD', 'version is required', 'version');
  }
  assertSupportedMajor(obj.version, CONTRACT_MAJOR_VERSION);
}

/**
 * Validate a v1 HandshakeSignal contract object.
 * @param {Record<string, any>} signal
 */
export function validateHandshakeSignal(signal) {
  validateEnvelope(signal, HANDSHAKE_SIGNAL_SCHEMA, 'handshakeSignal');
  const kind = requireEnum(signal.kind, SIGNAL_KINDS, 'kind');
  const commitSha = requireOid(signal.commitSha, 'commitSha');
  const fmt = detectObjectFormat(commitSha);

  let round = null;
  if (kind === 'READY' || kind === 'FIX') {
    if (!Number.isInteger(signal.round) || signal.round < 1) {
      fail('INVALID_FORMAT', `${kind} signal requires positive integer round`, 'round');
    }
    round = signal.round;
  } else if (signal.round !== null && signal.round !== undefined) {
    if (!Number.isInteger(signal.round) || signal.round < 1) {
      fail('INVALID_FORMAT', 'round must be a positive integer or null', 'round');
    }
    round = signal.round;
  }

  let readySha = null;
  let baseSha = null;
  let reviewerAgent = null;
  let mergeDirective = null;
  let deployDirective = null;

  if (kind === 'FIX' || kind === 'PASS' || kind === 'MINOR_FIX') {
    readySha = requireOid(signal.readySha, 'readySha', fmt);
    baseSha = requireOid(signal.baseSha, 'baseSha', fmt);
    reviewerAgent = requireActor(signal.reviewerAgent, 'reviewerAgent');
    mergeDirective = requireEnum(signal.mergeDirective, MERGE_DIRECTIVES, 'mergeDirective');
    deployDirective = requireNonEmptyString(signal.deployDirective, 'deployDirective');
    if (kind === 'PASS' && signal.mergeDirective !== 'HOLD' && signal.mergeDirective !== 'squash') {
      fail('INVALID_STATUS', 'PASS signal requires mergeDirective HOLD or squash', 'mergeDirective');
    }
  } else {
    if (signal.readySha !== null && signal.readySha !== undefined) {
      readySha = requireOid(signal.readySha, 'readySha', fmt);
    }
    if (signal.baseSha !== null && signal.baseSha !== undefined) {
      baseSha = requireOid(signal.baseSha, 'baseSha', fmt);
    }
    reviewerAgent = requireActor(signal.reviewerAgent, 'reviewerAgent', { nullable: true });
    if (signal.mergeDirective !== null && signal.mergeDirective !== undefined) {
      mergeDirective = requireEnum(signal.mergeDirective, MERGE_DIRECTIVES, 'mergeDirective');
    }
    if (signal.deployDirective !== null && signal.deployDirective !== undefined) {
      deployDirective = requireNonEmptyString(signal.deployDirective, 'deployDirective');
    }
  }

  const branch = requireNonEmptyString(signal.branch, 'branch');
  if (!branch.startsWith('feat/') && !branch.startsWith('fix/') && !branch.startsWith('chore/') && !branch.startsWith('docs/')) {
    fail('INVALID_FORMAT', `branch "${branch}" must use an allowed topic prefix`, 'branch');
  }
  const summary = requireNonEmptyString(signal.summary, 'summary');
  const source = requireEnum(signal.source ?? 'commit', ['commit', 'pr_comment'], 'source');
  const createdAt = requireIsoUtc(signal.createdAt, 'createdAt');

  return Object.freeze({
    schema: HANDSHAKE_SIGNAL_SCHEMA,
    version: signal.version,
    objectFormat: fmt,
    kind,
    round,
    branch,
    commitSha,
    readySha,
    baseSha,
    reviewerAgent,
    mergeDirective,
    deployDirective,
    summary,
    source,
    createdAt,
  });
}

/**
 * Validate a v1 OrderSnapshot contract object derived from the single Git ledger.
 * @param {Record<string, any>} snapshot
 */
export function validateOrderSnapshot(snapshot) {
  validateEnvelope(snapshot, ORDER_SNAPSHOT_SCHEMA, 'orderSnapshot');
  const ledgerTipSha = requireOid(snapshot.ledgerTipSha, 'ledgerTipSha');
  const fmt = detectObjectFormat(ledgerTipSha);
  const id = requireNonEmptyString(snapshot.id, 'id');
  if (!ORDER_ID_RE.test(id)) {
    fail('INVALID_FORMAT', `id "${id}" must match positive integer with optional lowercase suffix`, 'id');
  }
  const title = requireNonEmptyString(snapshot.title, 'title');
  const base = requireNonEmptyString(snapshot.base, 'base');
  const branch = requireNonEmptyString(snapshot.branch, 'branch');
  const state = requireEnum(snapshot.state, ORDER_STATES, 'state');
  const priority = requireEnum(snapshot.priority, PRIORITY_LEVELS, 'priority');
  const risk = requireEnum(snapshot.risk, RISK_LEVELS, 'risk');
  const workflow = requireEnum(snapshot.workflow, WORKFLOW_TIERS, 'workflow');
  const mergePolicy = requireEnum(snapshot.mergePolicy, MERGE_POLICIES, 'mergePolicy');

  const builderAgent = requireActor(snapshot.builderAgent, 'builderAgent', { nullable: true });
  const builderStatus = requireEnum(snapshot.builderStatus, ROLE_STATUSES, 'builderStatus');
  const builderClaim = snapshot.builderClaim === null || snapshot.builderClaim === undefined
    ? null
    : requireOid(snapshot.builderClaim, 'builderClaim', fmt);
  const reviewerAgent = requireActor(snapshot.reviewerAgent, 'reviewerAgent', { nullable: true });
  const reviewerStatus = requireEnum(snapshot.reviewerStatus, ROLE_STATUSES, 'reviewerStatus');
  const reviewerClaim = snapshot.reviewerClaim === null || snapshot.reviewerClaim === undefined
    ? null
    : requireOid(snapshot.reviewerClaim, 'reviewerClaim', fmt);

  if (builderAgent && reviewerAgent && builderAgent === reviewerAgent) {
    fail('INVALID_BINDING', `builderAgent and reviewerAgent must be distinct (both "${builderAgent}")`, 'reviewerAgent');
  }
  if (!Array.isArray(snapshot.after)) {
    fail('INVALID_TYPE', 'after must be an array of order IDs', 'after');
  }
  const after = snapshot.after.map((dep, i) => {
    const depId = requireNonEmptyString(dep, `after[${i}]`);
    if (!ORDER_ID_RE.test(depId)) {
      fail('INVALID_FORMAT', `after[${i}] "${depId}" is not a valid order ID`, `after[${i}]`);
    }
    return depId;
  });
  if (!Array.isArray(snapshot.writeScope)) {
    fail('INVALID_TYPE', 'writeScope must be an array of path patterns', 'writeScope');
  }
  const writeScope = snapshot.writeScope.map((entry, i) => requireNonEmptyString(entry, `writeScope[${i}]`));
  const capturedAt = requireIsoUtc(snapshot.capturedAt, 'capturedAt');

  return Object.freeze({
    schema: ORDER_SNAPSHOT_SCHEMA,
    version: snapshot.version,
    objectFormat: fmt,
    ledgerTipSha,
    id,
    title,
    base,
    branch,
    state,
    priority,
    risk,
    workflow,
    mergePolicy,
    builderAgent,
    builderStatus,
    builderClaim,
    reviewerAgent,
    reviewerStatus,
    reviewerClaim,
    after: Object.freeze(after),
    writeScope: Object.freeze(writeScope),
    capturedAt,
  });
}

/**
 * Validate a v1 VerificationEvidence contract object.
 * Evidence strictly represents test execution (`verdict: 'tests-only'`) and
 * can NEVER carry `authorizesMerge: true`.
 * @param {Record<string, any>} evidence
 */
export function validateVerificationEvidence(evidence) {
  validateEnvelope(evidence, VERIFICATION_EVIDENCE_SCHEMA, 'verificationEvidence');
  const runtimeCommit = requireOid(evidence.runtimeCommit, 'runtimeCommit');
  const fmt = detectObjectFormat(runtimeCommit);
  const baseCommit = requireOid(evidence.baseCommit, 'baseCommit', fmt);
  const candidateCommit = requireOid(evidence.candidateCommit, 'candidateCommit', fmt);
  const command = requireNonEmptyString(evidence.command, 'command');
  const status = requireEnum(evidence.status, EVIDENCE_STATUSES, 'status');
  const verdict = requireEnum(evidence.verdict, VERIFICATION_VERDICTS, 'verdict');

  if (!Number.isInteger(evidence.exitCode) || evidence.exitCode < 0 || evidence.exitCode > 255) {
    fail('INVALID_FORMAT', 'exitCode must be an integer between 0 and 255', 'exitCode');
  }
  if (status === 'pass' && evidence.exitCode !== 0) {
    fail('INVALID_STATUS', 'status "pass" requires exitCode 0', 'exitCode');
  }
  if (status === 'fail' && evidence.exitCode === 0) {
    fail('INVALID_STATUS', 'status "fail" requires nonzero exitCode', 'exitCode');
  }
  if (evidence.authorizesMerge !== false) {
    fail('SELF_REPORTED_PASS', 'Verification evidence can never authorize a merge (authorizesMerge must be false)', 'authorizesMerge');
  }
  if (typeof evidence.isolatedEnv !== 'boolean') {
    fail('INVALID_TYPE', 'isolatedEnv must be a boolean', 'isolatedEnv');
  }
  const recordedAt = requireIsoUtc(evidence.recordedAt, 'recordedAt');
  const expiresAt = evidence.expiresAt === null || evidence.expiresAt === undefined
    ? null
    : requireIsoUtc(evidence.expiresAt, 'expiresAt');
  if (expiresAt && Date.parse(expiresAt) < Date.parse(recordedAt)) {
    fail('INVALID_FORMAT', 'expiresAt cannot precede recordedAt', 'expiresAt');
  }

  return Object.freeze({
    schema: VERIFICATION_EVIDENCE_SCHEMA,
    version: evidence.version,
    objectFormat: fmt,
    runtimeCommit,
    baseCommit,
    candidateCommit,
    command,
    status,
    exitCode: evidence.exitCode,
    verdict,
    authorizesMerge: false,
    isolatedEnv: evidence.isolatedEnv,
    recordedAt,
    expiresAt,
  });
}

/**
 * Reject stale verification evidence when base, candidate, or expiry no longer matches.
 * @param {Record<string, any>} evidence
 * @param {{ expectedBaseCommit: string; expectedCandidateCommit: string; now?: string }} context
 */
export function assertEvidenceNotStale(evidence, {
  expectedBaseCommit,
  expectedCandidateCommit,
  now = new Date().toISOString().replace(/\.\d{3}Z$/, 'Z'),
}) {
  const valid = validateVerificationEvidence(evidence);
  const expBase = requireOid(expectedBaseCommit, 'expectedBaseCommit');
  const expCand = requireOid(expectedCandidateCommit, 'expectedCandidateCommit');
  const nowIso = requireIsoUtc(now, 'now');

  if (valid.baseCommit !== expBase) {
    fail('STALE_EVIDENCE', `Evidence baseCommit ${valid.baseCommit} does not match expected ${expBase}`, 'baseCommit');
  }
  if (valid.candidateCommit !== expCand) {
    fail('STALE_EVIDENCE', `Evidence candidateCommit ${valid.candidateCommit} does not match expected ${expCand}`, 'candidateCommit');
  }
  if (valid.expiresAt && Date.parse(nowIso) > Date.parse(valid.expiresAt)) {
    fail('STALE_EVIDENCE', `Evidence expired at ${valid.expiresAt} (now ${nowIso})`, 'expiresAt');
  }
  return valid;
}

/**
 * Evaluate whether a combination of OrderSnapshot, HandshakeSignal, and
 * VerificationEvidence satisfies automated merge preconditions.
 * A self-reported test PASS alone can NEVER authorize a merge.
 * @param {{ order: Record<string, any>; signal: Record<string, any>; evidence: Record<string, any>; expectedBaseCommit: string; expectedCandidateCommit: string; now?: string }} input
 * @returns {{ authorized: boolean; reason: string }}
 */
export function canAuthorizeMerge({
  order,
  signal,
  evidence,
  expectedBaseCommit,
  expectedCandidateCommit,
  now = new Date().toISOString().replace(/\.\d{3}Z$/, 'Z'),
}) {
  const validOrder = validateOrderSnapshot(order);
  const validSignal = validateHandshakeSignal(signal);
  const validEvidence = validateVerificationEvidence(evidence);

  if (validOrder.mergePolicy !== 'AUTO_AFTER_PASS') {
    return { authorized: false, reason: 'owner-approval-required' };
  }
  if (validOrder.risk === 'R3' || validOrder.workflow === 'CRITICAL') {
    return { authorized: false, reason: 'critical-or-r3-requires-owner' };
  }
  if (validOrder.state !== 'CLAIMED') {
    return { authorized: false, reason: `order-state-${validOrder.state.toLowerCase()}` };
  }
  if (validSignal.kind !== 'PASS') {
    return { authorized: false, reason: 'missing-independent-review-pass' };
  }
  if (validSignal.mergeDirective !== 'squash') {
    return { authorized: false, reason: 'review-merge-hold' };
  }
  if (validSignal.deployDirective !== 'NO') {
    return { authorized: false, reason: 'deploy-not-disabled' };
  }
  if (!validOrder.builderAgent || validSignal.reviewerAgent === validOrder.builderAgent) {
    return { authorized: false, reason: 'same-actor-review' };
  }
  if (validSignal.baseSha !== expectedBaseCommit) {
    return { authorized: false, reason: 'stale-review-base' };
  }
  if (validSignal.commitSha !== expectedCandidateCommit && validSignal.readySha !== expectedCandidateCommit) {
    return { authorized: false, reason: 'stale-review-head' };
  }
  if (validEvidence.status !== 'pass' || validEvidence.exitCode !== 0) {
    return { authorized: false, reason: `verification-${validEvidence.status}` };
  }
  try {
    assertEvidenceNotStale(validEvidence, { expectedBaseCommit, expectedCandidateCommit, now });
  } catch {
    return { authorized: false, reason: 'stale-verification-evidence' };
  }
  return { authorized: true, reason: 'auto-after-pass-preconditions-met' };
}

/**
 * Adapt legacy parseBranchSignal() output (core/order-dashboard.mjs) into a validated v1 HandshakeSignal.
 * Note: parseBranchSignal() truncates `sha` to 7 chars for display; callers must supply the full
 * 40-hex or 64-hex `commitSha` option (short SHAs fail closed with INVALID_OID).
 * @param {Record<string, any>} legacy
 * @param {{ branch: string; commitSha?: string; createdAt?: string }} options
 */
export function adaptLegacySignal(legacy, { branch, commitSha, createdAt }) {
  requireObject(legacy, 'legacySignal');
  return validateHandshakeSignal({
    schema: HANDSHAKE_SIGNAL_SCHEMA,
    version: CONTRACT_VERSION,
    kind: legacy.kind,
    round: legacy.round ?? null,
    branch,
    commitSha: commitSha ?? legacy.commitSha ?? legacy.sha,
    readySha: legacy.readySha ?? null,
    baseSha: legacy.baseSha ?? null,
    reviewerAgent: legacy.reviewerAgent ?? null,
    mergeDirective: legacy.mergeDirective ?? null,
    deployDirective: legacy.deployDirective ?? null,
    summary: legacy.summary || legacy.kind,
    source: legacy.source ?? 'commit',
    createdAt: createdAt ?? (legacy.committedAt || '2026-01-01T00:00:00Z'),
  });
}

/**
 * Adapt a legacy order header/ledger record into a validated v1 OrderSnapshot.
 * @param {Record<string, any>} legacy
 * @param {{ ledgerTipSha: string; capturedAt?: string }} options
 */
export function adaptLegacyOrderSnapshot(legacy, { ledgerTipSha, capturedAt = '2026-01-01T00:00:00Z' }) {
  requireObject(legacy, 'legacyOrder');
  const parseCsv = (val) => {
    if (Array.isArray(val)) return val.map((v) => String(v).trim()).filter(Boolean);
    if (typeof val !== 'string' || !val.trim()) return [];
    return val.split(',').map((v) => v.trim()).filter(Boolean);
  };
  return validateOrderSnapshot({
    schema: ORDER_SNAPSHOT_SCHEMA,
    version: CONTRACT_VERSION,
    ledgerTipSha,
    id: String(legacy.id ?? legacy.ID ?? '').trim().replace(/^#/, ''),
    title: legacy.title ?? legacy.TITLE,
    base: legacy.base ?? legacy.BASE ?? 'main',
    branch: legacy.branch ?? legacy.BRANCH,
    state: legacy.state ?? 'NEW',
    priority: legacy.priority ?? legacy.PRIORITY ?? 'P2',
    risk: legacy.risk ?? legacy.RISK ?? 'R2',
    workflow: legacy.workflow ?? legacy.WORKFLOW ?? 'CROSS',
    mergePolicy: legacy.mergePolicy ?? legacy.MERGE_POLICY ?? 'HUMAN_APPROVAL',
    builderAgent: legacy.builder ?? legacy.BUILDER ?? null,
    builderStatus: legacy.builderStatus ?? legacy.BUILDER_STATUS ?? 'OPEN',
    builderClaim: legacy.builderClaim ?? legacy.BUILDER_CLAIM ?? null,
    reviewerAgent: legacy.reviewer ?? legacy.REVIEWER ?? null,
    reviewerStatus: legacy.reviewerStatus ?? legacy.REVIEWER_STATUS ?? 'OPEN',
    reviewerClaim: legacy.reviewerClaim ?? legacy.REVIEWER_CLAIM ?? null,
    after: parseCsv(legacy.after ?? legacy.AFTER),
    writeScope: parseCsv(legacy.writeScope ?? legacy.WRITE_SCOPE),
    capturedAt,
  });
}

/**
 * Adapt a legacy self-host gate or verify-local-merge summary into a validated v1 VerificationEvidence.
 * Always forces verdict='tests-only' and authorizesMerge=false.
 * @param {Record<string, any>} raw
 * @param {{ recordedAt?: string; expiresAt?: string | null }} [options]
 */
export function adaptLegacyVerificationResult(raw, {
  recordedAt = '2026-01-01T00:00:00Z',
  expiresAt = null,
} = {}) {
  requireObject(raw, 'legacyVerification');
  const exitCode = Number.isInteger(raw.status) ? raw.status : (raw.exitCode ?? 1);
  const derivedStatus = raw.resultStatus ?? (exitCode === 0 ? 'pass' : 'fail');
  return validateVerificationEvidence({
    schema: VERIFICATION_EVIDENCE_SCHEMA,
    version: CONTRACT_VERSION,
    runtimeCommit: raw.runtimeCommit,
    baseCommit: raw.baseCommit,
    candidateCommit: raw.candidateCommit,
    command: raw.localGateCommand ?? raw.command,
    status: derivedStatus,
    exitCode,
    verdict: 'tests-only',
    authorizesMerge: false,
    isolatedEnv: raw.isolatedEnv ?? true,
    recordedAt,
    expiresAt,
  });
}

/**
 * Render a validated v1 HandshakeSignal back into the canonical Git commit subject line.
 * Preserves compatibility with core/handshake.sh and core/order-dashboard.mjs parsers.
 * @param {Record<string, any>} signal
 * @returns {string}
 */
export function formatSignalSubject(signal) {
  const valid = validateHandshakeSignal(signal);
  switch (valid.kind) {
    case 'READY':
      return `[BUILD:READY:${valid.round}] ${valid.summary}`;
    case 'FIX':
      return `[REVIEW:FIX:${valid.round}] ${valid.summary}`;
    case 'PASS':
      return `[REVIEW:PASS] ${valid.summary}`;
    case 'MINOR_FIX':
      return `[BUILD:MINOR_FIX] ${valid.summary}`;
    case 'ABORT':
      return `[BUILD:ABORT] ${valid.summary}`;
    case 'ESCALATE':
      return `[REVIEW:ESCALATE] ${valid.summary}`;
    case 'SYNC_BUILDER':
      return `[SYNC:DECIDE:BUILDER] ${valid.summary}`;
    case 'SYNC_REVIEWER':
      return `[SYNC:DECIDE:REVIEWER] ${valid.summary}`;
    default:
      fail('INVALID_STATUS', `Unsupported signal kind: ${valid.kind}`, 'kind');
  }
}
