// Pure review & merge state-machine router.
// Input is verified repository and worker state, never raw model text.
// Supports both SHA-1 (40-hex) and SHA-256 (64-hex) commit OIDs and three independence topologies.

export const DEFAULT_ALLOWED_AGENTS = Object.freeze(['claude', 'codex', 'antigravity']);

export const VALID_INDEPENDENCE_TOPOLOGIES = Object.freeze([
  'cross-vendor',
  'same-vendor-cross-model',
  'same-vendor-isolated-session',
]);

const SHA_RE = /^(?:[0-9a-f]{64}|[0-9a-f]{40})$/;
const TOPOLOGY_SET = new Set(VALID_INDEPENDENCE_TOPOLOGIES);

/**
 * Return true if value is a full lowercase SHA-1 (40-hex) or SHA-256 (64-hex) commit OID.
 * @param {unknown} value
 * @returns {boolean}
 */
export function isCommitSha(value) {
  return typeof value === 'string' && SHA_RE.test(value);
}

function resolveOptions(options = {}) {
  const cfg = options?.config ?? null;
  const allowedList = options?.allowedAgents ?? cfg?.agents?.allowed ?? DEFAULT_ALLOWED_AGENTS;
  const allowedAgents = allowedList instanceof Set ? allowedList : new Set(allowedList);
  const defaultBranch = options?.defaultBranch ?? cfg?.branches?.default ?? 'main';
  const legacyMergeCutoffId = Number.isInteger(options?.legacyMergeCutoffId)
    ? options.legacyMergeCutoffId
    : Number.isInteger(cfg?.policy?.legacyMergeCutoffId)
      ? cfg.policy.legacyMergeCutoffId
      : 0;
  const maxRounds = Number.isInteger(options?.maxRounds) && options.maxRounds >= 1
    ? options.maxRounds
    : Number.isInteger(cfg?.policy?.maxRounds) && cfg.policy.maxRounds >= 1
      ? cfg.policy.maxRounds
      : 3;
  const maxUnbackfilledR3 = Number.isInteger(options?.maxUnbackfilledR3) && options.maxUnbackfilledR3 >= 0
    ? options.maxUnbackfilledR3
    : Number.isInteger(cfg?.policy?.maxUnbackfilledSelfReviewR3) && cfg.policy.maxUnbackfilledSelfReviewR3 >= 0
      ? cfg.policy.maxUnbackfilledSelfReviewR3
      : 5;
  const requireDeployNo = options?.requireDeployNo ?? cfg?.policy?.requireDeployNo ?? true;
  const singleVendorR3Preauthorized = options?.singleVendorR3Preauthorized
    ?? cfg?.features?.singleVendorR3Preauthorized
    ?? false;
  return {
    allowedAgents,
    defaultBranch,
    legacyMergeCutoffId,
    maxRounds,
    maxUnbackfilledR3,
    requireDeployNo,
    singleVendorR3Preauthorized,
  };
}

/**
 * Determine the next workflow action for an order state snapshot.
 * @param {Record<string, any>} s
 * @param {Record<string, any>} [options]
 * @returns {'BUILD' | 'REVIEW' | 'REPAIR' | 'MERGE_MAIN' | 'WAIT' | 'BLOCK' | 'HOLD'}
 */
export function next(s, options = {}) {
  if (!s || typeof s !== 'object') return 'HOLD';
  const opts = resolveOptions(options);
  const isSelfReview = s.selfReview === true;
  const topology = s.independence !== undefined
    ? s.independence
    : isSelfReview
      ? 'same-vendor-isolated-session'
      : 'cross-vendor';

  if (!TOPOLOGY_SET.has(topology)) return 'HOLD';

  const isSingleVendor = isSelfReview || topology !== 'cross-vendor';
  const sameAgentOk = isSingleVendor && s.distinctClaims === true;

  // The caller verifies both linked ledger claims and the topic boundary.
  // Never infer a valid exchange from a change of names or a model message.
  const exchange = s.exchange;
  const exchanged = exchange !== undefined;
  if (exchanged && (!exchange || exchange.pairVerified !== true ||
      !Number.isInteger(s.orderId) || s.orderId <= opts.legacyMergeCutoffId ||
      !Number.isInteger(exchange.count) || exchange.count < 1 || exchange.count > 2 ||
      isSingleVendor || exchange.previousBuilder !== s.reviewer || exchange.previousReviewer !== s.builder ||
      !isCommitSha(exchange.boundary) || !isCommitSha(exchange.builderClaim) || !isCommitSha(exchange.reviewerClaim) ||
      exchange.builderClaim === exchange.reviewerClaim ||
      exchange.builderClaim !== s.builderClaim || exchange.reviewerClaim !== s.reviewerClaim ||
      s.state === 'NEW')) return 'HOLD';
  const limit = exchanged ? 5 : opts.maxRounds;
  if (!opts.allowedAgents.has(s.builder) || !opts.allowedAgents.has(s.reviewer)) return 'HOLD';
  if (s.builder === s.reviewer && !sameAgentOk) return 'HOLD';
  if (s.base !== opts.defaultBranch) return 'HOLD';
  if (opts.requireDeployNo && s.deploy !== 'NO') return 'HOLD';
  if (!['R1', 'R2', 'R3'].includes(s.risk) || !['CROSS', 'CRITICAL'].includes(s.workflow)) return 'HOLD';
  if (!Number.isInteger(s.round) || s.round < 1 || s.round > limit) return 'HOLD';
  if (!isCommitSha(s.baseSha) || s.scopeVerified !== true) return 'HOLD';

  // Ordinary takeovers retain their permanent builder exclusion.
  if (!exchanged && !isSingleVendor && Array.isArray(s.builderHistory) && s.builderHistory.includes(s.reviewer)) {
    return 'HOLD';
  }

  if (isSingleVendor) {
    if (s.distinctClaims !== true) return 'HOLD';
    if (s.touchesProtectedPath === true) return 'HOLD';
    if (s.risk === 'R3' || s.workflow === 'CRITICAL') {
      const preauthorized = (s.singleVendorR3Preauthorized ?? opts.singleVendorR3Preauthorized) === true
        || s.ownerOnlyClient === true;
      if (!preauthorized) return 'HOLD';
      if (s.independence === 'same-vendor-isolated-session') return 'HOLD';
      if (s.altAdvancedModel !== true || s.dualLensesAttached !== true) return 'HOLD';
      if (Number.isInteger(s.unbackfilledR3Count) && s.unbackfilledR3Count >= opts.maxUnbackfilledR3) {
        return 'WAIT';
      }
    }
  }

  if (s.risk === 'R3' && s.workflow !== 'CRITICAL') return 'HOLD';
  if ((s.risk === 'R3' || s.workflow === 'CRITICAL')
      && (s.builderModel !== undefined || s.reviewerModel !== undefined)
      && (s.builderModel !== 'ADVANCED' || s.reviewerModel !== 'ADVANCED')) {
    return 'HOLD';
  }

  if (s.state === 'NEW') return s.dependenciesDone === true && s.round === 1 ? 'BUILD' : 'WAIT';
  if (!isCommitSha(s.ready) || !isCommitSha(s.head)) return 'HOLD';
  if (exchanged) {
    if (s.head === exchange.boundary) {
      return s.state === 'FIX' && s.author === s.builder && s.authenticated === true &&
        s.signalSha === s.head && s.onlySignalSinceReady === true && s.reviewed === s.ready &&
        s.reviewBase === s.baseSha ? 'REPAIR' : 'HOLD';
    }
    if (exchange.changedReady !== s.ready || s.ready === exchange.boundary) return 'HOLD';
    if (exchanged && s.state === 'FIX' && exchange.count >= 2) return 'BLOCK';
  if (s.state === 'PASS' && (s.risk === 'R3' || s.workflow === 'CRITICAL' ||
        exchange.crossReviewedHead !== s.head)) return 'HOLD';
  }
  if (s.state === 'READY') {
    return s.ready === s.head && s.author === s.builder && s.preflight === 'green' ? 'REVIEW' : 'WAIT';
  }
  if (!['FIX', 'PASS'].includes(s.state)
      || s.author !== s.reviewer
      || s.authenticated !== true
      || s.reviewed !== s.ready
      || s.reviewBase !== s.baseSha
      || s.onlySignalSinceReady !== true
      || s.signalSha !== s.head) {
    return 'HOLD';
  }
  if (s.state === 'FIX') return s.round < limit ? 'REPAIR' : 'BLOCK';
  // Technical gate failure returns to repair/re-review instead of asking the owner to merge.
  if (s.ci === 'failed' && s.ciSha === s.head) return s.round < limit ? 'REPAIR' : 'BLOCK';
  if (s.policy !== 'AUTO_AFTER_PASS' || s.merge !== 'squash') return 'HOLD';
  if (opts.requireDeployNo && s.reviewDeploy !== 'NO') return 'HOLD';
  if (s.touchesProtectedPath === true
      || s.hasPendingDecision === true
      || (s.mergeClass !== undefined && s.mergeClass !== 'APPROVED_IMPL')
      || s.reversible === false) {
    return 'HOLD';
  }

  if (s.risk === 'R3' || s.workflow === 'CRITICAL') {
    const eligibleNewCritical =
      Number.isInteger(s.orderId) && s.orderId > opts.legacyMergeCutoffId
      && s.builderModel === 'ADVANCED'
      && s.reviewerModel === 'ADVANCED'
      && s.touchesProtectedPath === false
      && s.mergeClass === 'APPROVED_IMPL'
      && s.decisionBasisVerified === true
      && s.reversible === true
      && s.hasPendingDecision === false;
    if (!eligibleNewCritical) return 'HOLD';
  }

  if (s.ciMode !== undefined && s.ciMode !== 'local' && s.ciMode !== 'github') return 'HOLD';
  if (s.ciMode === 'local' && s.localGateTrusted === false) return 'HOLD';
  const gateTrusted = s.ciMode !== 'local' || s.localGateTrusted === true;
  return s.ci === 'green'
    && s.ciSha === s.head
    && s.requiredChecksVerified === true
    && gateTrusted
    && s.currentBase === s.baseSha
    ? 'MERGE_MAIN'
    : 'WAIT';
}
