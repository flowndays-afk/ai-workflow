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

export const SYNC_ACTIONS = Object.freeze(['PROPOSE', 'DECIDE', 'TALK']);
export const MERGE_DIRECTIVES = Object.freeze(['HOLD', 'squash']);
export const ORDER_STATES = Object.freeze(['NEW', 'CLAIMED', 'BLOCKED', 'DONE', 'CANCELLED']);
export const ROLE_STATUSES = Object.freeze(['OPEN', 'PENDING', 'STARTED', 'LEGACY']);
export const PRIORITY_LEVELS = Object.freeze(['P0', 'P1', 'P2', 'P3']);
export const RISK_LEVELS = Object.freeze(['R0', 'R1', 'R2', 'R3']);
export const WORKFLOW_TIERS = Object.freeze(['CROSS', 'SWARM', 'CRITICAL']);
export const MERGE_POLICIES = Object.freeze(['AUTO_AFTER_PASS', 'HUMAN_APPROVAL']);
export const EVIDENCE_STATUSES = Object.freeze(['pass', 'fail', 'skipped', 'error']);
export const VERIFICATION_VERDICTS = Object.freeze(['tests-only']);
export const OBJECT_FORMATS = Object.freeze(['sha1', 'sha256']);

const SHA256_OID_RE = /^[0-9a-f]{64}$/;
const SHA1_OID_RE = /^[0-9a-f]{40}$/;
const SEMVER_RE = /^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$/;
const ISO_TS_RE = /^([0-9]{4})-([0-9]{2})-([0-9]{2})T([0-9]{2}):([0-9]{2}):([0-9]{2})(?:\.([0-9]{1,3}))?(Z|[+-]([0-9]{2}):([0-9]{2}))$/;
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
    fail('INVALID_STATUS', `${field} must be one of [${allowed.join(', ')}] (got ${safeDisplay(value)})`, field);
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

/**
 * Parse a strict ISO-8601 timestamp (Z or ±HH:MM offset), reject impossible calendar
 * dates (e.g., 2026-02-30), and normalize to UTC (`YYYY-MM-DDTHH:MM:SSZ` or with `.sss`).
 * @param {unknown} value
 * @param {string} field
 * @param {{ allowOffset?: boolean }} [options]
 * @returns {string}
 */
function normalizeIsoUtc(value, field, { allowOffset = false } = {}) {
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
  const tz = m[8];
  const offHour = m[9] !== undefined ? Number(m[9]) : 0;
  const offMin = m[10] !== undefined ? Number(m[10]) : 0;

  if (!allowOffset && tz !== 'Z') {
    fail('INVALID_FORMAT', `${field} must use UTC Z suffix (got ${safeDisplay(value)})`, field);
  }
  if (month < 1 || month > 12 || day < 1 || day > 31 || hour > 23 || minute > 59 || second > 59) {
    fail('INVALID_FORMAT', `${field} contains an out-of-range date or time component`, field);
  }
  if (offHour > 23 || offMin > 59) {
    fail('INVALID_FORMAT', `${field} contains an invalid timezone offset`, field);
  }
  // Reject impossible calendar dates like 2026-02-30 by round-tripping UTC fields.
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

function requireIsoUtc(value, field) {
  return normalizeIsoUtc(value, field, { allowOffset: false });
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
    fail('INVALID_FORMAT', `version must be strict semver X.Y.Z (got ${safeDisplay(value)})`, 'version');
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
    fail('INVALID_FORMAT', `schema must be "${expectedSchema}" (got "${safeDisplay(obj.schema)}")`, 'schema');
  }
  if (!('version' in obj) || obj.version === undefined || obj.version === null) {
    fail('MISSING_FIELD', 'version is required', 'version');
  }
  assertSupportedMajor(obj.version, CONTRACT_MAJOR_VERSION);
}

/**
 * Validate a v1 HandshakeSignal contract object.
 * Extra unknown fields on 1.x.y are intentionally dropped from the frozen output
 * to allow additive minor evolution; unknown majors and invalid known fields fail closed.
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

  let syncAction = null;
  if (kind === 'SYNC_BUILDER' || kind === 'SYNC_REVIEWER') {
    syncAction = requireEnum(signal.syncAction, SYNC_ACTIONS, 'syncAction');
  } else if (signal.syncAction !== null && signal.syncAction !== undefined) {
    fail('INVALID_FORMAT', `syncAction must be null for kind ${kind}`, 'syncAction');
  }

  let readySha = null;
  let baseSha = null;
  let reviewerAgent = null;
  let mergeDirective = null;
  let deployDirective = null;

  const isPresent = (value) => value !== null && value !== undefined;

  if (kind === 'PASS') {
    readySha = requireOid(signal.readySha, 'readySha', fmt);
    baseSha = requireOid(signal.baseSha, 'baseSha', fmt);
    reviewerAgent = requireActor(signal.reviewerAgent, 'reviewerAgent');
    mergeDirective = requireEnum(signal.mergeDirective, MERGE_DIRECTIVES, 'mergeDirective');
    deployDirective = requireNonEmptyString(signal.deployDirective, 'deployDirective');
  } else if (kind === 'FIX' || kind === 'MINOR_FIX') {
    const bindingFields = [
      ['readySha', signal.readySha],
      ['baseSha', signal.baseSha],
      ['reviewerAgent', signal.reviewerAgent],
      ['mergeDirective', signal.mergeDirective],
      ['deployDirective', signal.deployDirective],
    ];
    const presentFields = bindingFields.filter(([, value]) => isPresent(value));
    if (presentFields.length > 0) {
      // Validate every present field first so malformed values keep their specific error code.
      if (isPresent(signal.readySha)) {
        readySha = requireOid(signal.readySha, 'readySha', fmt);
      }
      if (isPresent(signal.baseSha)) {
        baseSha = requireOid(signal.baseSha, 'baseSha', fmt);
      }
      if (isPresent(signal.reviewerAgent)) {
        reviewerAgent = requireActor(signal.reviewerAgent, 'reviewerAgent');
      }
      if (isPresent(signal.mergeDirective)) {
        mergeDirective = requireEnum(signal.mergeDirective, MERGE_DIRECTIVES, 'mergeDirective');
      }
      if (isPresent(signal.deployDirective)) {
        deployDirective = requireNonEmptyString(signal.deployDirective, 'deployDirective');
      }
      const missingFields = bindingFields
        .filter(([, value]) => !isPresent(value))
        .map(([name]) => name);
      if (missingFields.length > 0) {
        fail(
          'INVALID_BINDING',
          `${kind} signal bindings must be either all present or all absent (missing: ${missingFields.join(', ')})`,
          missingFields[0],
        );
      }
    }
  } else {
    if (isPresent(signal.readySha)) {
      readySha = requireOid(signal.readySha, 'readySha', fmt);
    }
    if (isPresent(signal.baseSha)) {
      baseSha = requireOid(signal.baseSha, 'baseSha', fmt);
    }
    reviewerAgent = requireActor(signal.reviewerAgent, 'reviewerAgent', { nullable: true });
    if (isPresent(signal.mergeDirective)) {
      mergeDirective = requireEnum(signal.mergeDirective, MERGE_DIRECTIVES, 'mergeDirective');
    }
    if (isPresent(signal.deployDirective)) {
      deployDirective = requireNonEmptyString(signal.deployDirective, 'deployDirective');
    }
  }

  const branch = requireNonEmptyString(signal.branch, 'branch');
  if (!branch.startsWith('feat/') && !branch.startsWith('fix/') && !branch.startsWith('chore/') && !branch.startsWith('docs/')) {
    fail('INVALID_FORMAT', `branch "${branch}" must use an allowed topic prefix`, 'branch');
  }
  const summary = requireNonEmptyString(signal.summary, 'summary');
  if (/[\r\n]/.test(summary)) {
    fail('INVALID_FORMAT', 'summary must be a single line without CR or LF characters', 'summary');
  }
  const source = requireEnum(signal.source ?? 'commit', ['commit', 'pr_comment'], 'source');
  const createdAt = requireIsoUtc(signal.createdAt, 'createdAt');

  return Object.freeze({
    schema: HANDSHAKE_SIGNAL_SCHEMA,
    version: signal.version,
    objectFormat: fmt,
    kind,
    syncAction,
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

  if (workflow !== 'SWARM' && builderAgent && reviewerAgent && builderAgent === reviewerAgent) {
    fail('INVALID_BINDING', `builderAgent and reviewerAgent must be distinct for ${workflow} (both "${builderAgent}")`, 'reviewerAgent');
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
 * @param {{ expectedBaseCommit: string; expectedCandidateCommit: string; now?: string }} [context]
 */
export function assertEvidenceNotStale(evidence, context = {}) {
  requireObject(context, 'context');
  const {
    expectedBaseCommit,
    expectedCandidateCommit,
    now = new Date().toISOString().replace(/\.\d{3}Z$/, 'Z'),
  } = context;
  const valid = validateVerificationEvidence(evidence);
  const expBase = requireOid(expectedBaseCommit, 'expectedBaseCommit', valid.objectFormat);
  const expCand = requireOid(expectedCandidateCommit, 'expectedCandidateCommit', valid.objectFormat);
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
 * Evaluate whether an OrderSnapshot, HandshakeSignal, and VerificationEvidence satisfy
 * automated merge preconditions.
 *
 * IMPORTANT:
 * - `{ authorized: true }` is a necessary precondition only and NEVER replaces
 *   the trusted `core/handshake.sh merge-pr` gate. A self-reported test PASS alone can
 *   NEVER authorize a merge.
 * - Callers MUST obtain `expectedRuntimeCommit` from the owner-approved `SELF_HOST_PIN`,
 *   NEVER from `evidence.runtimeCommit`.
 * @param {{ order: Record<string, any>; signal: Record<string, any>; evidence: Record<string, any>; expectedBaseCommit: string; expectedCandidateCommit: string; expectedRuntimeCommit: string; completedOrderIds?: Iterable<string>; now?: string }} [input]
 * @returns {{ authorized: boolean; reason: string }}
 */
export function canAuthorizeMerge(input = {}) {
  requireObject(input, 'input');
  const {
    order,
    signal,
    evidence,
    expectedBaseCommit,
    expectedCandidateCommit,
    expectedRuntimeCommit,
    completedOrderIds,
    now = new Date().toISOString().replace(/\.\d{3}Z$/, 'Z'),
  } = input;

  const validOrder = validateOrderSnapshot(order);
  const validSignal = validateHandshakeSignal(signal);
  const validEvidence = validateVerificationEvidence(evidence);
  const nowIso = requireIsoUtc(now, 'now');

  if (completedOrderIds !== undefined && !Array.isArray(completedOrderIds) && !(completedOrderIds instanceof Set)) {
    fail('INVALID_TYPE', 'completedOrderIds must be an array or Set of order IDs', 'completedOrderIds');
  }

  if (
    validOrder.objectFormat !== validSignal.objectFormat
    || validSignal.objectFormat !== validEvidence.objectFormat
  ) {
    return { authorized: false, reason: 'object-format-mismatch' };
  }
  if (validOrder.base !== 'main') {
    return { authorized: false, reason: 'non-main-base' };
  }
  if (validOrder.mergePolicy !== 'AUTO_AFTER_PASS') {
    return { authorized: false, reason: 'owner-approval-required' };
  }
  if (validOrder.workflow === 'SWARM') {
    return { authorized: false, reason: 'swarm-requires-owner' };
  }
  if (validOrder.risk === 'R3' || validOrder.workflow === 'CRITICAL') {
    return { authorized: false, reason: 'critical-or-r3-requires-owner' };
  }
  if (validOrder.workflow === 'CROSS' && validOrder.risk !== 'R1' && validOrder.risk !== 'R2') {
    return { authorized: false, reason: 'invalid-workflow-risk' };
  }
  if (validOrder.state !== 'CLAIMED') {
    return { authorized: false, reason: `order-state-${validOrder.state.toLowerCase()}` };
  }
  if (validOrder.after.length > 0) {
    const completed = completedOrderIds === undefined ? null : new Set(completedOrderIds);
    if (!completed || validOrder.after.some((dep) => !completed.has(dep))) {
      return { authorized: false, reason: 'unfinished-dependency' };
    }
  }
  if (!validOrder.builderAgent || validOrder.builderStatus !== 'STARTED' || !validOrder.builderClaim) {
    return { authorized: false, reason: 'builder-not-started' };
  }
  if (!validOrder.reviewerAgent || validOrder.reviewerStatus !== 'STARTED' || !validOrder.reviewerClaim) {
    return { authorized: false, reason: 'reviewer-not-started' };
  }
  if (validSignal.branch !== validOrder.branch) {
    return { authorized: false, reason: 'branch-mismatch' };
  }
  if (validSignal.kind !== 'PASS') {
    return { authorized: false, reason: 'missing-independent-review-pass' };
  }
  if (validSignal.source !== 'commit') {
    return { authorized: false, reason: 'non-commit-pass-signal' };
  }
  if (validSignal.mergeDirective !== 'squash') {
    return { authorized: false, reason: 'review-merge-hold' };
  }
  if (validSignal.deployDirective !== 'NO') {
    return { authorized: false, reason: 'deploy-not-disabled' };
  }
  if (validSignal.reviewerAgent === validOrder.builderAgent) {
    return { authorized: false, reason: 'same-actor-review' };
  }
  if (validSignal.reviewerAgent !== validOrder.reviewerAgent) {
    return { authorized: false, reason: 'reviewer-mismatch' };
  }
  if (validSignal.baseSha !== expectedBaseCommit) {
    return { authorized: false, reason: 'stale-review-base' };
  }
  if (validSignal.commitSha !== expectedCandidateCommit && validSignal.readySha !== expectedCandidateCommit) {
    return { authorized: false, reason: 'stale-review-head' };
  }
  if (expectedRuntimeCommit === undefined || expectedRuntimeCommit === null || expectedRuntimeCommit === '') {
    return { authorized: false, reason: 'missing-expected-runtime' };
  }
  if (!isCommitOid(expectedRuntimeCommit)) {
    return { authorized: false, reason: 'invalid-expected-runtime' };
  }
  if (detectObjectFormat(expectedRuntimeCommit) !== validEvidence.objectFormat) {
    return { authorized: false, reason: 'object-format-mismatch' };
  }
  if (validEvidence.runtimeCommit !== expectedRuntimeCommit) {
    return { authorized: false, reason: 'untrusted-runtime-commit' };
  }
  if (validEvidence.isolatedEnv !== true) {
    return { authorized: false, reason: 'unisolated-verification-env' };
  }
  if (validEvidence.status !== 'pass' || validEvidence.exitCode !== 0) {
    return { authorized: false, reason: `verification-${validEvidence.status}` };
  }
  if (!validEvidence.expiresAt) {
    return { authorized: false, reason: 'missing-evidence-expiry' };
  }
  if (Date.parse(validEvidence.recordedAt) > Date.parse(nowIso)) {
    return { authorized: false, reason: 'evidence-from-future' };
  }
  try {
    assertEvidenceNotStale(validEvidence, { expectedBaseCommit, expectedCandidateCommit, now: nowIso });
  } catch {
    return { authorized: false, reason: 'stale-verification-evidence' };
  }
  return { authorized: true, reason: 'auto-after-pass-preconditions-met' };
}

function parseLegacyTag(tag) {
  if (typeof tag !== 'string' || !tag.trim()) return null;
  const clean = tag.trim();
  const readyMatch = clean.match(/^BUILD:READY:([1-9][0-9]*)$/);
  if (readyMatch) return { kind: 'READY', round: Number(readyMatch[1]), syncAction: null };
  const fixMatch = clean.match(/^REVIEW:FIX:([1-9][0-9]*)$/);
  if (fixMatch) return { kind: 'FIX', round: Number(fixMatch[1]), syncAction: null };
  if (clean === 'REVIEW:PASS') return { kind: 'PASS', round: null, syncAction: null };
  if (clean === 'BUILD:MINOR_FIX') return { kind: 'MINOR_FIX', round: null, syncAction: null };
  if (clean === 'BUILD:ABORT') return { kind: 'ABORT', round: null, syncAction: null };
  if (clean === 'REVIEW:ESCALATE') return { kind: 'ESCALATE', round: null, syncAction: null };
  const syncMatch = clean.match(/^SYNC:(PROPOSE|DECIDE|TALK):(BUILDER|REVIEWER)$/);
  if (syncMatch) {
    return {
      kind: syncMatch[2] === 'BUILDER' ? 'SYNC_BUILDER' : 'SYNC_REVIEWER',
      round: null,
      syncAction: syncMatch[1],
    };
  }
  fail('INVALID_STATUS', `Unsupported legacy signal tag "${safeDisplay(clean)}"`, 'tag');
}

/**
 * Adapt legacy parseBranchSignal() output (core/order-dashboard.mjs) into a validated v1 HandshakeSignal.
 * - Requires full 40-hex or 64-hex `commitSha` (parseBranchSignal() truncates `sha` to 7 chars).
 * - Converts ISO timestamps with timezone offsets (e.g., `+01:00`) to UTC; throws MISSING_FIELD if absent.
 * - Enforces `passBindingValid === true` for `[REVIEW:PASS]` commits ([7-F2]).
 * - Preserves `BUILD:MINOR_FIX` and exact `SYNC:(PROPOSE|DECIDE|TALK):(BUILDER|REVIEWER)` tags ([7-F5]).
 * @param {Record<string, any>} legacy
 * @param {{ branch: string; commitSha?: string; createdAt?: string }} [options]
 */
export function adaptLegacySignal(legacy, options = {}) {
  requireObject(legacy, 'legacySignal');
  requireObject(options, 'options');
  const { branch, commitSha, createdAt } = options;

  let kind = legacy.kind;
  let round = legacy.round ?? null;
  let syncAction = legacy.syncAction ?? null;

  if (legacy.tag !== undefined && legacy.tag !== null && legacy.tag !== '') {
    const parsedTag = parseLegacyTag(legacy.tag);
    kind = parsedTag.kind;
    round = parsedTag.round;
    syncAction = parsedTag.syncAction;
  }

  if (kind === 'PASS' && legacy.passBindingValid !== true) {
    fail('INVALID_BINDING', 'Legacy PASS signal must have passBindingValid === true', 'passBindingValid');
  }

  const rawTimestamp = createdAt ?? legacy.committedAt;
  const normalizedCreatedAt = normalizeIsoUtc(rawTimestamp, 'createdAt', { allowOffset: true });

  return validateHandshakeSignal({
    schema: HANDSHAKE_SIGNAL_SCHEMA,
    version: CONTRACT_VERSION,
    kind,
    syncAction,
    round,
    branch,
    commitSha: commitSha ?? legacy.commitSha ?? legacy.sha,
    readySha: legacy.readySha ?? null,
    baseSha: legacy.baseSha ?? null,
    reviewerAgent: legacy.reviewerAgent ?? null,
    mergeDirective: legacy.mergeDirective ?? null,
    deployDirective: legacy.deployDirective ?? null,
    summary: legacy.summary || kind,
    source: legacy.source ?? 'commit',
    createdAt: normalizedCreatedAt,
  });
}

function normalizeLegacyRole(rawAgent, rawStatus) {
  if (rawAgent === undefined || rawAgent === null || rawAgent === '' || rawAgent === 'OPEN') {
    const status = (rawStatus === undefined || rawStatus === null || rawStatus === '') ? 'OPEN' : rawStatus;
    return { agent: null, status };
  }
  const status = (rawStatus === undefined || rawStatus === null || rawStatus === '') ? 'LEGACY' : rawStatus;
  return { agent: rawAgent, status };
}

/**
 * Adapt a legacy order record (e.g., `parseLedgerCommits()` output) into a validated v1 OrderSnapshot.
 * - Maps unclaimed `'OPEN'` roles to `null` with status `'OPEN'` ([7-F3]).
 * - Requires explicit `state`, `base`, `priority`, `risk`, `workflow`, `mergePolicy`, `writeScope`
 *   (from the record or `options.writeScope`), and `capturedAt` — never guesses safety defaults ([7-F3], [7-F4], [7-F9]).
 * - Note: `parseLedgerCommits()` does not emit `writeScope`; callers adapting a bare producer record
 *   must pass `options.writeScope`.
 * @param {Record<string, any>} legacy
 * @param {{ ledgerTipSha: string; capturedAt: string; writeScope?: string | string[] }} [options]
 */
export function adaptLegacyOrderSnapshot(legacy, options = {}) {
  requireObject(legacy, 'legacyOrder');
  requireObject(options, 'options');
  const { ledgerTipSha, capturedAt, writeScope: optWriteScope } = options;

  const requireLegacyField = (value, field, { rejectDash = false } = {}) => {
    if (value === undefined || value === null || (typeof value === 'string' && value.trim() === '')) {
      fail('MISSING_FIELD', `${field} is required when adapting a legacy order snapshot`, field);
    }
    if (rejectDash && value === '-') {
      fail('MISSING_FIELD', `${field} is required when adapting a legacy order snapshot (got placeholder "-")`, field);
    }
    return value;
  };

  const state = requireLegacyField(legacy.state, 'state');
  const base = requireLegacyField(legacy.base ?? legacy.BASE, 'base');
  const priority = requireLegacyField(legacy.priority ?? legacy.PRIORITY, 'priority', { rejectDash: true });
  const risk = requireLegacyField(legacy.risk ?? legacy.RISK, 'risk', { rejectDash: true });
  const workflow = requireLegacyField(legacy.workflow ?? legacy.WORKFLOW, 'workflow', { rejectDash: true });
  const mergePolicy = requireLegacyField(legacy.mergePolicy ?? legacy.MERGE_POLICY, 'mergePolicy', { rejectDash: true });

  const hasWriteScopeValue = (v) => v !== undefined && v !== null && !(typeof v === 'string' && v.trim() === '');
  const rawWriteScope = hasWriteScopeValue(legacy.writeScope)
    ? legacy.writeScope
    : hasWriteScopeValue(legacy.WRITE_SCOPE)
      ? legacy.WRITE_SCOPE
      : optWriteScope;
  if (!hasWriteScopeValue(rawWriteScope)) {
    fail(
      'MISSING_FIELD',
      'writeScope is required when adapting a legacy order snapshot (pass via record or options.writeScope)',
      'writeScope',
    );
  }
  let writeScope;
  if (Array.isArray(rawWriteScope)) {
    writeScope = rawWriteScope.map((v) => String(v).trim()).filter(Boolean);
    if (writeScope.length === 0) {
      fail('MISSING_FIELD', 'writeScope must contain at least one path pattern', 'writeScope');
    }
  } else if (typeof rawWriteScope === 'string') {
    writeScope = rawWriteScope.split(',').map((v) => v.trim()).filter(Boolean);
    if (writeScope.length === 0) {
      fail('MISSING_FIELD', 'writeScope must not be blank when adapting a legacy order snapshot', 'writeScope');
    }
  } else {
    fail('INVALID_TYPE', 'writeScope must be an array or comma-separated string', 'writeScope');
  }

  const normalizedCapturedAt = normalizeIsoUtc(capturedAt, 'capturedAt', { allowOffset: true });

  const parseCsv = (val) => {
    if (Array.isArray(val)) return val.map((v) => String(v).trim()).filter(Boolean);
    if (typeof val !== 'string' || !val.trim()) return [];
    return val.split(',').map((v) => v.trim()).filter(Boolean);
  };

  const builder = normalizeLegacyRole(legacy.builder ?? legacy.BUILDER, legacy.builderStatus ?? legacy.BUILDER_STATUS);
  const reviewer = normalizeLegacyRole(legacy.reviewer ?? legacy.REVIEWER, legacy.reviewerStatus ?? legacy.REVIEWER_STATUS);

  return validateOrderSnapshot({
    schema: ORDER_SNAPSHOT_SCHEMA,
    version: CONTRACT_VERSION,
    ledgerTipSha,
    id: String(legacy.id ?? legacy.ID ?? '').trim().replace(/^#/, ''),
    title: legacy.title ?? legacy.TITLE,
    base,
    branch: legacy.branch ?? legacy.BRANCH,
    state,
    priority,
    risk,
    workflow,
    mergePolicy,
    builderAgent: builder.agent,
    builderStatus: builder.status,
    builderClaim: legacy.builderClaim ?? legacy.BUILDER_CLAIM ?? null,
    reviewerAgent: reviewer.agent,
    reviewerStatus: reviewer.status,
    reviewerClaim: legacy.reviewerClaim ?? legacy.REVIEWER_CLAIM ?? null,
    after: parseCsv(legacy.after ?? legacy.AFTER),
    writeScope,
    capturedAt: normalizedCapturedAt,
  });
}

/**
 * Adapt a legacy `scripts/self-host.mjs` `runPinnedGate()` result object into a validated v1
 * VerificationEvidence.
 * - Validates both `status` and `exitCode` when both are present and rejects mismatches ([7-F10]).
 * - Rejects non-integer `status`/`exitCode` and contradictory `ok` / `resultStatus` / `exitCode` values ([7-F6]).
 * - Requires explicit boolean `isolatedEnv` (via `raw.isolatedEnv` or `options.isolatedEnv`).
 * - Requires explicit `recordedAt` timestamp (no silent `'2026-01-01'` default).
 * - Always forces `verdict: 'tests-only'` and `authorizesMerge: false`.
 * @param {Record<string, any>} raw
 * @param {{ recordedAt: string; expiresAt?: string | null; isolatedEnv?: boolean }} [options]
 */
export function adaptLegacyVerificationResult(raw, options = {}) {
  requireObject(raw, 'legacyVerification');
  requireObject(options, 'options');
  const { recordedAt, expiresAt = null, isolatedEnv } = options;

  const hasStatus = 'status' in raw && raw.status !== undefined && raw.status !== null;
  const hasExitCode = 'exitCode' in raw && raw.exitCode !== undefined && raw.exitCode !== null;

  if (!hasStatus && !hasExitCode) {
    fail('MISSING_FIELD', 'status or exitCode is required', 'exitCode');
  }
  if (hasStatus && (!Number.isInteger(raw.status) || raw.status < 0 || raw.status > 255)) {
    fail('INVALID_FORMAT', `status must be an integer exit code between 0 and 255 (got ${safeDisplay(raw.status)})`, 'status');
  }
  if (hasExitCode && (!Number.isInteger(raw.exitCode) || raw.exitCode < 0 || raw.exitCode > 255)) {
    fail('INVALID_FORMAT', `exitCode must be an integer between 0 and 255 (got ${safeDisplay(raw.exitCode)})`, 'exitCode');
  }
  if (hasStatus && hasExitCode && raw.status !== raw.exitCode) {
    fail('INVALID_STATUS', `Contradictory status=${raw.status} and exitCode=${raw.exitCode}`, 'exitCode');
  }
  const exitCode = hasStatus ? raw.status : raw.exitCode;

  if (raw.ok !== undefined && raw.ok !== null) {
    if (typeof raw.ok !== 'boolean') {
      fail('INVALID_TYPE', 'ok must be a boolean when provided', 'ok');
    }
    if (raw.ok === true && exitCode !== 0) {
      fail('INVALID_STATUS', `Contradictory ok=true with nonzero exitCode ${exitCode}`, 'ok');
    }
    if (raw.ok === false && exitCode === 0) {
      fail('INVALID_STATUS', 'Contradictory ok=false with exitCode 0', 'ok');
    }
  }

  const derivedStatus = raw.resultStatus ?? (exitCode === 0 ? 'pass' : 'fail');
  if (derivedStatus === 'fail' && exitCode === 0) {
    fail('INVALID_STATUS', 'Contradictory resultStatus="fail" with exitCode 0', 'status');
  }
  if (derivedStatus === 'pass' && exitCode !== 0) {
    fail('INVALID_STATUS', `Contradictory resultStatus="pass" with nonzero exitCode ${exitCode}`, 'status');
  }

  const resolvedIsolated = raw.isolatedEnv !== undefined ? raw.isolatedEnv : isolatedEnv;
  if (typeof resolvedIsolated !== 'boolean') {
    fail('MISSING_FIELD', 'isolatedEnv must be explicitly supplied as a boolean', 'isolatedEnv');
  }

  const normalizedRecordedAt = normalizeIsoUtc(recordedAt, 'recordedAt', { allowOffset: true });
  const normalizedExpiresAt = expiresAt === null || expiresAt === undefined
    ? null
    : normalizeIsoUtc(expiresAt, 'expiresAt', { allowOffset: true });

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
    isolatedEnv: resolvedIsolated,
    recordedAt: normalizedRecordedAt,
    expiresAt: normalizedExpiresAt,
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
      return `[SYNC:${valid.syncAction}:BUILDER] ${valid.summary}`;
    case 'SYNC_REVIEWER':
      return `[SYNC:${valid.syncAction}:REVIEWER] ${valid.summary}`;
    default:
      fail('INVALID_STATUS', `Unsupported signal kind: ${valid.kind}`, 'kind');
  }
}
