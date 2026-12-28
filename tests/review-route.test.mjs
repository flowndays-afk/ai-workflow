import assert from 'node:assert/strict';
import test from 'node:test';
import {
  DEFAULT_ALLOWED_AGENTS,
  VALID_INDEPENDENCE_TOPOLOGIES,
  isCommitSha,
  next,
} from '../core/review-route.mjs';

const SHA1_BASE = '1'.repeat(40);
const SHA1_READY = '2'.repeat(40);
const SHA256_BASE = 'a'.repeat(64);
const SHA256_READY = 'b'.repeat(64);

function baseOrder(overrides = {}) {
  return {
    orderId: 10,
    builder: 'claude',
    reviewer: 'codex',
    base: 'main',
    deploy: 'NO',
    risk: 'R2',
    workflow: 'CROSS',
    round: 1,
    baseSha: SHA1_BASE,
    scopeVerified: true,
    dependenciesDone: true,
    state: 'NEW',
    ...overrides,
  };
}

test('isCommitSha accepts SHA-1 (40-hex) and SHA-256 (64-hex) only', () => {
  assert.equal(isCommitSha(SHA1_BASE), true);
  assert.equal(isCommitSha(SHA256_BASE), true);
  assert.equal(isCommitSha('a'.repeat(39)), false);
  assert.equal(isCommitSha('a'.repeat(50)), false);
  assert.equal(isCommitSha('A'.repeat(40)), false);
  assert.equal(isCommitSha('z'.repeat(64)), false);
  assert.deepEqual([...DEFAULT_ALLOWED_AGENTS], ['claude', 'codex', 'antigravity']);
  assert.deepEqual([...VALID_INDEPENDENCE_TOPOLOGIES], [
    'cross-vendor',
    'same-vendor-cross-model',
    'same-vendor-isolated-session',
  ]);
});

test('basic state transitions work with both SHA-1 and SHA-256 OIDs', () => {
  assert.equal(next(baseOrder({ baseSha: SHA256_BASE })), 'BUILD');
  assert.equal(next(baseOrder({ dependenciesDone: false })), 'WAIT');
  assert.equal(next(baseOrder({
    state: 'READY',
    baseSha: SHA256_BASE,
    ready: SHA256_READY,
    head: SHA256_READY,
    author: 'claude',
    preflight: 'green',
  })), 'REVIEW');

  assert.equal(next(baseOrder({
    state: 'FIX',
    ready: SHA1_READY,
    head: SHA1_READY,
    author: 'codex',
    authenticated: true,
    reviewed: SHA1_READY,
    reviewBase: SHA1_BASE,
    onlySignalSinceReady: true,
    signalSha: SHA1_READY,
    round: 1,
  })), 'REPAIR');

  assert.equal(next(baseOrder({
    state: 'FIX',
    ready: SHA1_READY,
    head: SHA1_READY,
    author: 'codex',
    authenticated: true,
    reviewed: SHA1_READY,
    reviewBase: SHA1_BASE,
    onlySignalSinceReady: true,
    signalSha: SHA1_READY,
    round: 3,
  })), 'BLOCK');

  // Failed CI on PASS returns to REPAIR (or BLOCK at maxRounds).
  const passBase = baseOrder({
    state: 'PASS',
    baseSha: SHA256_BASE,
    ready: SHA256_READY,
    head: SHA256_READY,
    author: 'codex',
    authenticated: true,
    reviewed: SHA256_READY,
    reviewBase: SHA256_BASE,
    onlySignalSinceReady: true,
    signalSha: SHA256_READY,
    policy: 'AUTO_AFTER_PASS',
    merge: 'squash',
    reviewDeploy: 'NO',
    touchesProtectedPath: false,
    hasPendingDecision: false,
    mergeClass: 'APPROVED_IMPL',
    reversible: true,
    ciMode: 'local',
    localGateTrusted: true,
    requiredChecksVerified: true,
    currentBase: SHA256_BASE,
  });
  assert.equal(next({ ...passBase, ci: 'failed', ciSha: SHA256_READY, round: 2 }), 'REPAIR');
  assert.equal(next({ ...passBase, ci: 'failed', ciSha: SHA256_READY, round: 3 }), 'BLOCK');
  assert.equal(next({ ...passBase, ci: 'green', ciSha: SHA256_READY }), 'MERGE_MAIN');
  assert.equal(next({ ...passBase, ci: 'green', ciSha: SHA256_READY, localGateTrusted: false }), 'HOLD');
  assert.equal(next({ ...passBase, ci: 'green', ciSha: SHA256_READY, currentBase: SHA1_BASE }), 'WAIT');
});

test('supports custom allowedAgents, defaultBranch, legacyMergeCutoffId, and maxRounds', () => {
  const opts = {
    allowedAgents: ['alpha', 'beta'],
    defaultBranch: 'trunk',
    legacyMergeCutoffId: 50,
    maxRounds: 2,
  };
  assert.equal(next(baseOrder({ builder: 'alpha', reviewer: 'beta', base: 'trunk' }), opts), 'BUILD');
  assert.equal(next(baseOrder({ builder: 'claude', reviewer: 'codex', base: 'trunk' }), opts), 'HOLD');
  assert.equal(next(baseOrder({ builder: 'alpha', reviewer: 'beta', base: 'main' }), opts), 'HOLD');

  const critPass = {
    orderId: 50,
    builder: 'alpha',
    reviewer: 'beta',
    base: 'trunk',
    deploy: 'NO',
    risk: 'R3',
    workflow: 'CRITICAL',
    builderModel: 'ADVANCED',
    reviewerModel: 'ADVANCED',
    round: 1,
    baseSha: SHA256_BASE,
    ready: SHA256_READY,
    head: SHA256_READY,
    author: 'beta',
    scopeVerified: true,
    authenticated: true,
    reviewed: SHA256_READY,
    reviewBase: SHA256_BASE,
    onlySignalSinceReady: true,
    signalSha: SHA256_READY,
    state: 'PASS',
    policy: 'AUTO_AFTER_PASS',
    merge: 'squash',
    reviewDeploy: 'NO',
    touchesProtectedPath: false,
    hasPendingDecision: false,
    mergeClass: 'APPROVED_IMPL',
    decisionBasisVerified: true,
    reversible: true,
    ci: 'green',
    ciSha: SHA256_READY,
    requiredChecksVerified: true,
    currentBase: SHA256_BASE,
  };
  assert.equal(next(critPass, opts), 'HOLD');
  assert.equal(next({ ...critPass, orderId: 51 }, opts), 'MERGE_MAIN');
  assert.equal(next({ ...critPass, orderId: 51, state: 'FIX', round: 2 }, opts), 'BLOCK');
});

test('enforces independence topologies, permanent builderHistory exclusion, and R3 preauth gate', () => {
  // Permanent builder history exclusion blocks former builder from reviewing.
  assert.equal(next(baseOrder({
    builder: 'codex',
    reviewer: 'claude',
    builderHistory: ['claude', 'codex'],
  })), 'HOLD');
  assert.equal(next(baseOrder({ independence: 'bogus-topology' })), 'HOLD');

  // R1/R2 single-vendor isolated session works with distinct claims on non-protected paths.
  assert.equal(next(baseOrder({
    builder: 'claude',
    reviewer: 'claude',
    selfReview: true,
    distinctClaims: true,
    touchesProtectedPath: false,
  })), 'BUILD');
  assert.equal(next(baseOrder({
    builder: 'claude',
    reviewer: 'claude',
    selfReview: true,
    distinctClaims: false,
  })), 'HOLD');
  assert.equal(next(baseOrder({
    builder: 'claude',
    reviewer: 'claude',
    independence: 'same-vendor-isolated-session',
    distinctClaims: true,
    touchesProtectedPath: true,
  })), 'HOLD');

  // R3 single-vendor requires explicit preauthorization or ownerOnlyClient AND same-vendor-cross-model.
  const r3Self = baseOrder({
    builder: 'claude',
    reviewer: 'claude',
    risk: 'R3',
    workflow: 'CRITICAL',
    builderModel: 'ADVANCED',
    reviewerModel: 'ADVANCED',
    selfReview: true,
    independence: 'same-vendor-cross-model',
    distinctClaims: true,
    touchesProtectedPath: false,
    altAdvancedModel: true,
    dualLensesAttached: true,
    unbackfilledR3Count: 0,
  });
  assert.equal(next(r3Self), 'HOLD');
  assert.equal(next({ ...r3Self, singleVendorR3Preauthorized: true }), 'BUILD');
  assert.equal(next(r3Self, { singleVendorR3Preauthorized: true }), 'BUILD');
  assert.equal(next({ ...r3Self, ownerOnlyClient: true }), 'BUILD');
  assert.equal(next({ ...r3Self, singleVendorR3Preauthorized: true, independence: 'same-vendor-isolated-session' }), 'HOLD');
  assert.equal(next({ ...r3Self, singleVendorR3Preauthorized: true, unbackfilledR3Count: 5 }), 'WAIT');
  assert.equal(next({ ...r3Self, singleVendorR3Preauthorized: true, unbackfilledR3Count: 2 }, { maxUnbackfilledR3: 2 }), 'WAIT');
});

test('only verified paired exchanges can route a fresh cross-review', () => {
  const pass = baseOrder({ currentBase: SHA1_BASE, ready: SHA1_READY, head: '3'.repeat(40),
    signalSha: '3'.repeat(40), author: 'codex', authenticated: true, reviewed: SHA1_READY,
    reviewBase: SHA1_BASE, onlySignalSinceReady: true, policy: 'AUTO_AFTER_PASS', merge: 'squash',
    reviewDeploy: 'NO', ci: 'green', ciSha: '3'.repeat(40), requiredChecksVerified: true, state: 'PASS' });
  const exchange = {
    count: 2, pairVerified: true, previousBuilder: 'codex', previousReviewer: 'claude',
    builderClaim: 'd'.repeat(40), reviewerClaim: 'e'.repeat(40), boundary: 'f'.repeat(40),
    changedReady: pass.ready, crossReviewedHead: pass.head,
  };
  const active = { ...pass, round: 5, orderId: 301, builderHistory: ['codex', 'claude'],
    builderClaim: exchange.builderClaim, reviewerClaim: exchange.reviewerClaim, exchange };
  assert.equal(next(active), 'MERGE_MAIN');
  assert.equal(next({ ...active, state: 'FIX', author: 'claude', head: exchange.boundary,
    signalSha: exchange.boundary }), 'REPAIR');
  assert.equal(next({ ...active, state: 'FIX' }), 'BLOCK');
  assert.equal(next({ ...active, reviewerClaim: pass.head }), 'HOLD');
  for (const invalid of [{ pairVerified: false }, { changedReady: pass.head },
    { crossReviewedHead: pass.ready }, { previousReviewer: 'codex' }, { count: 3 }]) {
    assert.equal(next({ ...active, exchange: { ...exchange, ...invalid } }), 'HOLD');
  }
  assert.equal(next({ ...active, workflow: 'CRITICAL', risk: 'R3', builderModel: 'ADVANCED',
    reviewerModel: 'ADVANCED', touchesProtectedPath: false, mergeClass: 'APPROVED_IMPL',
    decisionBasisVerified: true, reversible: true, hasPendingDecision: false }), 'HOLD');
});
