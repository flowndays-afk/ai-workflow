import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { parseBranchSignal, parseLedgerCommits } from '../core/order-dashboard.mjs';
import * as contracts from '../packages/contracts/index.mjs';
import {
  SAMPLE_OIDS,
  makeInvalidFixtures,
  makeValidFixtures,
} from '../packages/contracts/fixtures/index.mjs';
import { runPinnedGate } from '../scripts/self-host.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function expectContractError(fn, expectedCode, label = '') {
  assert.throws(fn, (err) => {
    assert.ok(
      err instanceof contracts.ContractValidationError,
      `${label}: expected ContractValidationError(${expectedCode}), got ${err}`,
    );
    assert.equal(err.code, expectedCode, `${label}: expected ${expectedCode}, got ${err.code}: ${err.message}`);
    return true;
  });
}

test('packages/contracts exposes explicit public API with zero internal/external dependencies', () => {
  const expectedExports = [
    'CONTRACT_KINDS',
    'CONTRACT_MAJOR_VERSION',
    'CONTRACT_VERSION',
    'ContractValidationError',
    'EVIDENCE_STATUSES',
    'HANDSHAKE_SIGNAL_SCHEMA',
    'MERGE_DIRECTIVES',
    'MERGE_POLICIES',
    'OBJECT_FORMATS',
    'ORDER_SNAPSHOT_SCHEMA',
    'ORDER_STATES',
    'PRIORITY_LEVELS',
    'RISK_LEVELS',
    'ROLE_STATUSES',
    'SIGNAL_KINDS',
    'SYNC_ACTIONS',
    'VERIFICATION_EVIDENCE_SCHEMA',
    'VERIFICATION_VERDICTS',
    'WORKFLOW_TIERS',
    'adaptLegacyOrderSnapshot',
    'adaptLegacySignal',
    'adaptLegacyVerificationResult',
    'assertEvidenceNotStale',
    'assertSupportedMajor',
    'canAuthorizeMerge',
    'formatSignalSubject',
    'isCommitOid',
    'parseSemver',
    'validateHandshakeSignal',
    'validateOrderSnapshot',
    'validateVerificationEvidence',
  ].sort();
  assert.deepEqual(Object.keys(contracts).sort(), expectedExports);

  // Verify dependency direction: packages/contracts must not import core/, bin/, scripts/, or external deps.
  const contractFiles = [
    path.join(REPO_ROOT, 'packages', 'contracts', 'index.mjs'),
    path.join(REPO_ROOT, 'packages', 'contracts', 'fixtures', 'index.mjs'),
  ];
  for (const filePath of contractFiles) {
    const source = fs.readFileSync(filePath, 'utf8');
    const imports = [...source.matchAll(/from\s+['"]([^'"]+)['"]/g)].map((m) => m[1]);
    for (const spec of imports) {
      assert.ok(spec.startsWith('./') || spec.startsWith('../'), `unexpected non-relative import "${spec}" in ${filePath}`);
      assert.equal(/(core|bin|scripts)\//.test(spec), false, `forbidden upward import "${spec}" in ${filePath}`);
    }
  }
});

for (const objectFormat of ['sha1', 'sha256']) {
  test(`v1 contracts validate valid fixtures and reject invalid payloads (${objectFormat})`, () => {
    const valid = makeValidFixtures(objectFormat);
    const invalid = makeInvalidFixtures(objectFormat);
    const oids = SAMPLE_OIDS[objectFormat];

    const ready = contracts.validateHandshakeSignal(valid.readySignal);
    assert.equal(ready.objectFormat, objectFormat);
    assert.equal(Object.isFrozen(ready), true);

    const passHold = contracts.validateHandshakeSignal(valid.passSignalHold);
    assert.equal(passHold.mergeDirective, 'HOLD');

    const orderHeld = contracts.validateOrderSnapshot(valid.orderSnapshotHeld);
    assert.equal(orderHeld.objectFormat, objectFormat);
    assert.equal(orderHeld.id, '7');

    // SWARM workflow is valid and allows same-agent builder/reviewer metadata.
    const swarmOrder = contracts.validateOrderSnapshot({
      ...valid.orderSnapshotAuto,
      workflow: 'SWARM',
      reviewerAgent: 'antigravity',
    });
    assert.equal(swarmOrder.workflow, 'SWARM');

    const evidence = contracts.validateVerificationEvidence(valid.verificationPass);
    assert.equal(evidence.verdict, 'tests-only');
    assert.equal(evidence.authorizesMerge, false);

    const fresh = contracts.assertEvidenceNotStale(valid.verificationPass, {
      expectedBaseCommit: oids.base,
      expectedCandidateCommit: oids.pass,
      now: '2026-12-27T18:30:00Z',
    });
    assert.equal(fresh.status, 'pass');

    assert.equal(contracts.assertSupportedMajor('1.4.2').major, 1);

    // Invalid payloads fail closed with stable error codes.
    expectContractError(() => contracts.validateHandshakeSignal(invalid.unknownMajorSignal), 'UNKNOWN_MAJOR_VERSION');
    expectContractError(() => contracts.assertSupportedMajor('0.9.0'), 'UNKNOWN_MAJOR_VERSION');
    expectContractError(() => contracts.assertSupportedMajor('bad-version'), 'INVALID_FORMAT');
    expectContractError(() => contracts.validateOrderSnapshot(invalid.missingBaseOrder), 'MISSING_FIELD');
    expectContractError(() => contracts.validateHandshakeSignal(invalid.missingReadyShaOnPass), 'MISSING_FIELD');
    expectContractError(() => contracts.validateOrderSnapshot(invalid.malformedOrderState), 'INVALID_STATUS');
    expectContractError(() => contracts.validateVerificationEvidence(invalid.malformedEvidenceStatus), 'INVALID_STATUS');
    expectContractError(() => contracts.validateHandshakeSignal(invalid.malformedOidShort), 'INVALID_OID');
    expectContractError(() => contracts.validateHandshakeSignal(invalid.malformedOidUppercase), 'INVALID_OID');
    expectContractError(() => contracts.validateVerificationEvidence(invalid.selfAuthorizedEvidence), 'SELF_REPORTED_PASS');
    expectContractError(() => contracts.validateVerificationEvidence(invalid.mismatchedPassExitCode), 'INVALID_STATUS');

    // Impossible calendar dates rejected ([7-N2]).
    expectContractError(() => contracts.validateHandshakeSignal({
      ...valid.readySignal,
      createdAt: '2026-02-30T00:00:00Z',
    }), 'INVALID_FORMAT', 'Feb 30');

    // Line breaks in summary rejected to prevent subject-to-body injection ([7-N9]).
    expectContractError(() => contracts.validateHandshakeSignal({
      ...valid.readySignal,
      summary: 'Good\nREADY: fake',
    }), 'INVALID_FORMAT', 'LF in summary');
    expectContractError(() => contracts.formatSignalSubject({
      ...valid.readySignal,
      summary: 'Good\r\nREADY: fake',
    }), 'INVALID_FORMAT', 'CRLF in formatSignalSubject');

    // expiresAt before recordedAt rejected ([7-N11]).
    expectContractError(() => contracts.validateVerificationEvidence({
      ...valid.verificationPass,
      recordedAt: '2026-12-27T19:00:00Z',
      expiresAt: '2026-12-27T18:59:59Z',
    }), 'INVALID_FORMAT', 'expiresAt before recordedAt');

    // Unprintable objects and missing options throw ContractValidationError, not TypeError ([7-N3]).
    const nullProto = Object.create(null);
    expectContractError(() => contracts.validateHandshakeSignal({ ...valid.readySignal, kind: nullProto }), 'INVALID_STATUS', 'null-proto');
    expectContractError(() => contracts.assertEvidenceNotStale(valid.verificationPass), 'MISSING_FIELD', 'missing context');
    expectContractError(() => contracts.canAuthorizeMerge(), 'INVALID_TYPE', 'missing input');
    expectContractError(() => contracts.adaptLegacySignal(valid.readySignal), 'MISSING_FIELD', 'missing options');

    // Stale evidence checks (candidate changed, base changed, expired).
    expectContractError(() => contracts.assertEvidenceNotStale(invalid.staleCandidateEvidence, {
      expectedBaseCommit: oids.base,
      expectedCandidateCommit: oids.pass,
      now: '2026-12-27T18:30:00Z',
    }), 'STALE_EVIDENCE', 'stale candidate');
    expectContractError(() => contracts.assertEvidenceNotStale(invalid.staleBaseEvidence, {
      expectedBaseCommit: oids.base,
      expectedCandidateCommit: oids.pass,
      now: '2026-12-27T18:30:00Z',
    }), 'STALE_EVIDENCE', 'stale base');
    expectContractError(() => contracts.assertEvidenceNotStale(invalid.expiredEvidence, {
      expectedBaseCommit: oids.base,
      expectedCandidateCommit: oids.pass,
      now: '2026-12-27T18:30:00Z',
    }), 'STALE_EVIDENCE', 'expired');

    // Mixed SHA-1 / SHA-256 OIDs inside a single record are rejected.
    const otherFmt = objectFormat === 'sha256' ? 'sha1' : 'sha256';
    expectContractError(() => contracts.validateHandshakeSignal({
      ...valid.passSignalHold,
      baseSha: SAMPLE_OIDS[otherFmt].base,
    }), 'INVALID_BINDING', 'mixed format');

    // Same-actor builder and reviewer in non-SWARM order snapshot are rejected.
    expectContractError(() => contracts.validateOrderSnapshot({
      ...valid.orderSnapshotHeld,
      reviewerAgent: 'antigravity',
    }), 'INVALID_BINDING', 'same actor');

    // Removed legacy AUTO/SOLO workflow tiers rejected ([7-F3]).
    expectContractError(() => contracts.validateOrderSnapshot({
      ...valid.orderSnapshotAuto,
      workflow: 'AUTO',
    }), 'INVALID_STATUS', 'AUTO workflow');
    expectContractError(() => contracts.validateOrderSnapshot({
      ...valid.orderSnapshotAuto,
      workflow: 'SOLO',
    }), 'INVALID_STATUS', 'SOLO workflow');
  });

  test(`canAuthorizeMerge enforces strict STARTED reviewer binding and policy (${objectFormat})`, () => {
    const valid = makeValidFixtures(objectFormat);
    const invalid = makeInvalidFixtures(objectFormat);
    const oids = SAMPLE_OIDS[objectFormat];
    const otherFmt = objectFormat === 'sha256' ? 'sha1' : 'sha256';
    const otherValid = makeValidFixtures(otherFmt);
    const now = '2026-12-27T18:30:00Z';

    const call = (overrides = {}) => contracts.canAuthorizeMerge({
      order: valid.orderSnapshotAuto,
      signal: valid.passSignalSquash,
      evidence: valid.verificationPass,
      expectedBaseCommit: oids.base,
      expectedCandidateCommit: oids.pass,
      expectedRuntimeCommit: oids.runtime,
      now,
      ...overrides,
    });

    // Baseline eligible case succeeds.
    assert.deepEqual(call(), { authorized: true, reason: 'auto-after-pass-preconditions-met' });

    // [7-F8] Trusted runtime pin and isolated execution environment are mandatory.
    assert.deepEqual(call({
      evidence: { ...valid.verificationPass, runtimeCommit: oids.pass },
    }), { authorized: false, reason: 'untrusted-runtime-commit' });
    assert.deepEqual(call({
      expectedRuntimeCommit: undefined,
    }), { authorized: false, reason: 'missing-expected-runtime' });
    assert.deepEqual(call({
      expectedRuntimeCommit: null,
    }), { authorized: false, reason: 'missing-expected-runtime' });
    assert.deepEqual(call({
      expectedRuntimeCommit: '',
    }), { authorized: false, reason: 'missing-expected-runtime' });
    assert.deepEqual(call({
      expectedRuntimeCommit: 'not-an-oid',
    }), { authorized: false, reason: 'invalid-expected-runtime' });
    assert.deepEqual(call({
      expectedRuntimeCommit: SAMPLE_OIDS[otherFmt].runtime,
    }), { authorized: false, reason: 'object-format-mismatch' });
    assert.deepEqual(call({
      evidence: { ...valid.verificationPass, isolatedEnv: false },
    }), { authorized: false, reason: 'unisolated-verification-env' });

    // [7-F1] & [7-F11] Strict order/signal/evidence bindings, each condition isolated so mutations fail.
    assert.deepEqual(call({
      order: { ...valid.orderSnapshotAuto, reviewerAgent: null, reviewerStatus: 'OPEN', reviewerClaim: null },
      signal: { ...valid.passSignalSquash, reviewerAgent: 'nobody' },
    }), { authorized: false, reason: 'reviewer-not-started' });

    assert.deepEqual(call({
      order: { ...valid.orderSnapshotAuto, reviewerStatus: 'PENDING', reviewerClaim: oids.reviewerClaim },
    }), { authorized: false, reason: 'reviewer-not-started' });
    assert.deepEqual(call({
      order: { ...valid.orderSnapshotAuto, reviewerStatus: 'STARTED', reviewerClaim: null },
    }), { authorized: false, reason: 'reviewer-not-started' });

    assert.deepEqual(call({
      order: { ...valid.orderSnapshotAuto, builderAgent: null, builderStatus: 'OPEN', builderClaim: null },
    }), { authorized: false, reason: 'builder-not-started' });
    assert.deepEqual(call({
      order: { ...valid.orderSnapshotAuto, builderStatus: 'PENDING', builderClaim: oids.builderClaim },
    }), { authorized: false, reason: 'builder-not-started' });
    assert.deepEqual(call({
      order: { ...valid.orderSnapshotAuto, builderStatus: 'STARTED', builderClaim: null },
    }), { authorized: false, reason: 'builder-not-started' });

    assert.deepEqual(call({
      signal: { ...valid.passSignalSquash, reviewerAgent: 'codex' },
    }), { authorized: false, reason: 'reviewer-mismatch' });

    assert.deepEqual(call({
      signal: { ...valid.passSignalSquash, reviewerAgent: 'antigravity' },
    }), { authorized: false, reason: 'same-actor-review' });

    assert.deepEqual(call({
      signal: { ...valid.passSignalSquash, branch: 'feat/plan-99-other' },
    }), { authorized: false, reason: 'branch-mismatch' });

    assert.deepEqual(call({
      order: otherValid.orderSnapshotAuto,
    }), { authorized: false, reason: 'object-format-mismatch' });
    // [7-N11] Signal/evidence format mismatch covered independently.
    assert.deepEqual(call({
      evidence: otherValid.verificationPass,
    }), { authorized: false, reason: 'object-format-mismatch' });
    assert.deepEqual(call({
      signal: otherValid.passSignalSquash,
    }), { authorized: false, reason: 'object-format-mismatch' });

    // Policy, base, workflow/risk, dependency, and state guards ([7-N8]).
    assert.deepEqual(call({ order: { ...valid.orderSnapshotAuto, base: 'develop' } }), { authorized: false, reason: 'non-main-base' });
    assert.deepEqual(call({ order: valid.orderSnapshotHeld }), { authorized: false, reason: 'owner-approval-required' });
    assert.deepEqual(call({ order: { ...valid.orderSnapshotAuto, workflow: 'SWARM' } }), { authorized: false, reason: 'swarm-requires-owner' });
    assert.deepEqual(call({ order: { ...valid.orderSnapshotAuto, risk: 'R3' } }), { authorized: false, reason: 'critical-or-r3-requires-owner' });
    assert.deepEqual(call({ order: { ...valid.orderSnapshotAuto, workflow: 'CRITICAL' } }), { authorized: false, reason: 'critical-or-r3-requires-owner' });
    assert.deepEqual(call({ order: { ...valid.orderSnapshotAuto, workflow: 'CROSS', risk: 'R0' } }), { authorized: false, reason: 'invalid-workflow-risk' });
    assert.deepEqual(call({ order: { ...valid.orderSnapshotAuto, state: 'DONE' } }), { authorized: false, reason: 'order-state-done' });
    assert.deepEqual(call({ order: { ...valid.orderSnapshotAuto, after: ['6'] } }), { authorized: false, reason: 'unfinished-dependency' });
    assert.deepEqual(call({ order: { ...valid.orderSnapshotAuto, after: ['6'] }, completedOrderIds: ['5'] }), { authorized: false, reason: 'unfinished-dependency' });
    assert.deepEqual(call({ order: { ...valid.orderSnapshotAuto, after: ['6'] }, completedOrderIds: new Set(['6']) }), { authorized: true, reason: 'auto-after-pass-preconditions-met' });
    expectContractError(() => call({ completedOrderIds: '6' }), 'INVALID_TYPE', 'completedOrderIds type');

    // Signal guards ([7-N8] commit-only PASS source).
    assert.deepEqual(call({ signal: { ...valid.passSignalSquash, source: 'pr_comment' } }), { authorized: false, reason: 'non-commit-pass-signal' });
    assert.deepEqual(call({ signal: { ...valid.passSignalHold, branch: valid.orderSnapshotAuto.branch } }), { authorized: false, reason: 'review-merge-hold' });
    assert.deepEqual(call({ signal: { ...valid.passSignalSquash, deployDirective: 'YES' } }), { authorized: false, reason: 'deploy-not-disabled' });
    assert.deepEqual(call({ signal: { ...valid.passSignalSquash, baseSha: oids.other } }), { authorized: false, reason: 'stale-review-base' });
    assert.deepEqual(call({ signal: { ...valid.passSignalSquash, commitSha: oids.other, readySha: oids.other } }), { authorized: false, reason: 'stale-review-head' });
    assert.deepEqual(call({
      signal: { ...valid.readySignal, branch: valid.orderSnapshotAuto.branch },
      evidence: { ...valid.verificationPass, candidateCommit: oids.ready },
      expectedCandidateCommit: oids.ready,
    }), { authorized: false, reason: 'missing-independent-review-pass' });

    // Evidence guards ([7-N4] expiry and future recordedAt).
    assert.deepEqual(call({ evidence: invalid.staleCandidateEvidence }), { authorized: false, reason: 'stale-verification-evidence' });
    assert.deepEqual(call({ evidence: { ...valid.verificationPass, status: 'fail', exitCode: 1 } }), { authorized: false, reason: 'verification-fail' });
    assert.deepEqual(call({ evidence: { ...valid.verificationPass, expiresAt: null } }), { authorized: false, reason: 'missing-evidence-expiry' });
    assert.deepEqual(call({
      evidence: { ...valid.verificationPass, recordedAt: '2026-12-27T19:00:00Z', expiresAt: '2026-12-27T20:00:00Z' },
    }), { authorized: false, reason: 'evidence-from-future' });

    expectContractError(() => call({ evidence: invalid.selfAuthorizedEvidence }), 'SELF_REPORTED_PASS');
  });
}

test('legacy adapters preserve real parseBranchSignal tags, bindings, and offset timestamps ([7-F2], [7-F4], [7-F5])', () => {
  const oids = SAMPLE_OIDS.sha256;

  // Offset timestamps (+00:00, +01:00) normalize to UTC; missing timestamp fails closed ([7-F4]).
  const passPlusOne = parseBranchSignal([
    {
      sha: oids.pass,
      committedAt: '2026-12-27T21:14:53+01:00',
      subject: '[REVIEW:PASS] Contracts verified (#7)',
      body: [
        `READY: ${oids.ready}`,
        `BASE: ${oids.base}`,
        'REVIEWER: claude',
        'MERGE: HOLD',
        'DEPLOY: NO',
      ].join('\n'),
    },
  ]);
  const adaptedPass = contracts.adaptLegacySignal(passPlusOne, {
    branch: 'feat/plan-7-contracts',
    commitSha: oids.pass,
  });
  assert.equal(adaptedPass.createdAt, '2026-12-27T20:14:53Z');
  assert.equal(contracts.formatSignalSubject(adaptedPass), '[REVIEW:PASS] Contracts verified (#7)');

  const passPlusZero = parseBranchSignal([
    {
      sha: oids.pass,
      committedAt: '2026-12-27T20:14:53+00:00',
      subject: '[REVIEW:PASS] UTC offset (#7)',
      body: `READY: ${oids.ready}\nBASE: ${oids.base}\nREVIEWER: claude\nMERGE: squash\nDEPLOY: NO`,
    },
  ]);
  assert.equal(
    contracts.adaptLegacySignal(passPlusZero, { branch: 'feat/plan-7-contracts', commitSha: oids.pass }).createdAt,
    '2026-12-27T20:14:53Z',
  );

  // Negative offset timestamp (-05:00) also normalizes cleanly to UTC ([7-N10]).
  const passMinusFive = parseBranchSignal([
    {
      sha: oids.pass,
      committedAt: '2026-12-27T15:14:53-05:00',
      subject: '[REVIEW:PASS] Negative offset (#7)',
      body: `READY: ${oids.ready}\nBASE: ${oids.base}\nREVIEWER: claude\nMERGE: squash\nDEPLOY: NO`,
    },
  ]);
  assert.equal(
    contracts.adaptLegacySignal(passMinusFive, { branch: 'feat/plan-7-contracts', commitSha: oids.pass }).createdAt,
    '2026-12-27T20:14:53Z',
  );

  // Truncated 7-char display sha without full commitSha fails closed.
  expectContractError(() => contracts.adaptLegacySignal(passPlusOne, {
    branch: 'feat/plan-7-contracts',
  }), 'INVALID_OID', 'truncated sha');

  // Missing committedAt and missing createdAt fails closed ([7-F4]).
  const noTs = { ...passPlusOne, committedAt: '' };
  expectContractError(() => contracts.adaptLegacySignal(noTs, {
    branch: 'feat/plan-7-contracts',
    commitSha: oids.pass,
  }), 'MISSING_FIELD', 'missing signal timestamp');

  // Unknown legacy tag fails closed ([7-N11]).
  expectContractError(() => contracts.adaptLegacySignal({ ...passPlusOne, tag: 'REVIEW:APPROVED' }, {
    branch: 'feat/plan-7-contracts',
    commitSha: oids.pass,
  }), 'INVALID_STATUS', 'unknown legacy tag');

  // [7-F2] Duplicate/contradictory bindings (passBindingValid: false) fail closed.
  for (const [label, body] of [
    ['duplicate REVIEWER', `REVIEWER: antigravity\nREADY: ${oids.ready}\nBASE: ${oids.base}\nREVIEWER: claude\nMERGE: squash\nDEPLOY: NO`],
    ['duplicate READY', `READY: ${oids.other}\nREADY: ${oids.ready}\nBASE: ${oids.base}\nREVIEWER: claude\nMERGE: squash\nDEPLOY: NO`],
    ['malformed extra READY', `READY: see above\nREADY: ${oids.ready}\nBASE: ${oids.base}\nREVIEWER: claude\nMERGE: squash\nDEPLOY: NO`],
    ['duplicate BASE', `BASE: ${oids.other}\nREADY: ${oids.ready}\nBASE: ${oids.base}\nREVIEWER: claude\nMERGE: squash\nDEPLOY: NO`],
  ]) {
    const parsedBad = parseBranchSignal([{ sha: oids.pass, committedAt: '2026-12-27T20:00:00Z', subject: '[REVIEW:PASS] Bad (#7)', body }]);
    assert.equal(parsedBad.passBindingValid, false, `${label}: expected passBindingValid=false`);
    expectContractError(() => contracts.adaptLegacySignal(parsedBad, {
      branch: 'feat/plan-7-contracts',
      commitSha: oids.pass,
    }), 'INVALID_BINDING', label);
  }

  // [7-F5] Preserve exact tag and syncAction for every signal type.
  const subjects = [
    ['[BUILD:READY:2] Second ready', `Base: ${oids.base}`, '[BUILD:READY:2] Second ready'],
    ['[REVIEW:FIX:1] Fix bindings', `READY: ${oids.ready}\nBASE: ${oids.base}\nREVIEWER: claude\nMERGE: HOLD\nDEPLOY: NO`, '[REVIEW:FIX:1] Fix bindings'],
    ['[SYNC:TALK:BUILDER] Option A', '', '[SYNC:TALK:BUILDER] Option A'],
    ['[SYNC:PROPOSE:BUILDER] Plan B', '', '[SYNC:PROPOSE:BUILDER] Plan B'],
    ['[SYNC:DECIDE:REVIEWER] Accept', '', '[SYNC:DECIDE:REVIEWER] Accept'],
    ['[BUILD:ABORT] Blocked on spec', '', '[BUILD:ABORT] Blocked on spec'],
    ['[REVIEW:ESCALATE] Needs owner', '', '[REVIEW:ESCALATE] Needs owner'],
  ];
  for (const [subject, body, expected] of subjects) {
    const parsed = parseBranchSignal([{ sha: oids.ready, committedAt: '2026-12-27T20:00:00Z', subject, body }]);
    assert.ok(parsed, `failed to parse ${subject}`);
    const adapted = contracts.adaptLegacySignal(parsed, { branch: 'feat/plan-7-contracts', commitSha: oids.ready });
    assert.equal(contracts.formatSignalSubject(adapted), expected);
  }

  // BUILD:MINOR_FIX stacked directly above [REVIEW:PASS] MUST adapt as MINOR_FIX, never PASS ([7-F5]).
  const minorFixParsed = parseBranchSignal([
    { sha: oids.other, committedAt: '2026-12-27T20:05:00Z', subject: '[BUILD:MINOR_FIX] Fix typo', body: 'MINOR_FIX_OF: abc' },
    { sha: oids.pass, committedAt: '2026-12-27T20:00:00Z', subject: '[REVIEW:PASS] OK', body: `READY: ${oids.ready}\nBASE: ${oids.base}\nREVIEWER: claude\nMERGE: squash\nDEPLOY: NO` },
  ]);
  const adaptedMinor = contracts.adaptLegacySignal(minorFixParsed, {
    branch: 'feat/plan-12-docs',
    commitSha: oids.other,
  });
  assert.equal(adaptedMinor.kind, 'MINOR_FIX');
  assert.equal(contracts.formatSignalSubject(adaptedMinor), '[BUILD:MINOR_FIX] Fix typo');
  const valid = makeValidFixtures('sha256');
  assert.deepEqual(contracts.canAuthorizeMerge({
    order: valid.orderSnapshotAuto,
    signal: adaptedMinor,
    evidence: { ...valid.verificationPass, candidateCommit: oids.other },
    expectedBaseCommit: oids.base,
    expectedCandidateCommit: oids.other,
    expectedRuntimeCommit: oids.runtime,
    now: '2026-12-27T20:10:00Z',
  }), { authorized: false, reason: 'missing-independent-review-pass' });
});

test('adaptLegacyOrderSnapshot handles real parseLedgerCommits() records across states and SWARM ([7-F3])', () => {
  const oids = SAMPLE_OIDS.sha256;
  const headersById = {
    1: { ID: '1', TITLE: 'Open order', BASE: 'main', BRANCH: 'feat/plan-1-open', PRIORITY: 'P2', RISK: 'R2', WORKFLOW: 'CROSS', MERGE_POLICY: 'HUMAN_APPROVAL', AFTER: '', WRITE_SCOPE: 'docs/a.md' },
    2: { ID: '2', TITLE: 'Claimed started', BASE: 'main', BRANCH: 'feat/plan-2-claimed', PRIORITY: 'P1', RISK: 'R3', WORKFLOW: 'CRITICAL', MERGE_POLICY: 'HUMAN_APPROVAL', AFTER: '1', WRITE_SCOPE: 'core/x.mjs' },
    3: { ID: '3', TITLE: 'Blocked order', BASE: 'main', BRANCH: 'feat/plan-3-blocked', PRIORITY: 'P1', RISK: 'R2', WORKFLOW: 'CROSS', MERGE_POLICY: 'HUMAN_APPROVAL', AFTER: '', WRITE_SCOPE: 'docs/b.md' },
    4: { ID: '4', TITLE: 'Done order', BASE: 'main', BRANCH: 'feat/plan-4-done', PRIORITY: 'P2', RISK: 'R1', WORKFLOW: 'SWARM', MERGE_POLICY: 'HUMAN_APPROVAL', AFTER: '', WRITE_SCOPE: 'docs/c.md' },
  };
  const commits = [
    { sha: oids.ledger, committedAt: '2026-12-27T18:05:00Z', subject: '[ORDER:DONE] 4 merged' },
    { sha: oids.other, committedAt: '2026-12-27T18:04:00Z', subject: '[ORDER:BLOCKED] 3 waiting on owner' },
    { sha: oids.reviewerClaim, committedAt: '2026-12-27T18:03:00Z', subject: `[ORDER:START] 2 role=reviewer agent=claude claim=${oids.reviewerClaim}` },
    { sha: oids.builderClaim, committedAt: '2026-12-27T18:02:00Z', subject: `[ORDER:START] 2 role=builder agent=antigravity claim=${oids.builderClaim}` },
    { sha: oids.builderClaim, committedAt: '2026-12-27T18:01:00Z', subject: '[ORDER:CLAIM] 2 agent=antigravity pending' },
  ];
  const parsed = parseLedgerCommits(commits, headersById);
  const byId = Object.fromEntries(parsed.map((o) => [o.id, o]));

  // Bare parseLedgerCommits() record without options.writeScope fails closed ([7-F9]).
  expectContractError(() => contracts.adaptLegacyOrderSnapshot(byId['1'], {
    ledgerTipSha: oids.ledger,
    capturedAt: '2026-12-27T19:00:00+01:00',
  }), 'MISSING_FIELD', 'bare parseLedgerCommits without writeScope');

  // Bare parseLedgerCommits() record with explicit options.writeScope succeeds.
  const openSnap = contracts.adaptLegacyOrderSnapshot(byId['1'], {
    ledgerTipSha: oids.ledger,
    capturedAt: '2026-12-27T19:00:00+01:00',
    writeScope: headersById[1].WRITE_SCOPE,
  });
  assert.equal(openSnap.state, 'NEW');
  assert.equal(openSnap.builderAgent, null);
  assert.equal(openSnap.builderStatus, 'OPEN');
  assert.equal(openSnap.reviewerAgent, null);
  assert.equal(openSnap.reviewerStatus, 'OPEN');
  assert.deepEqual(openSnap.writeScope, ['docs/a.md']);
  assert.equal(openSnap.capturedAt, '2026-12-27T18:00:00Z');

  const claimedSnap = contracts.adaptLegacyOrderSnapshot({ ...headersById[2], ...byId['2'] }, {
    ledgerTipSha: oids.ledger,
    capturedAt: '2026-12-27T18:00:00Z',
  });
  assert.equal(claimedSnap.state, 'CLAIMED');
  assert.equal(claimedSnap.builderAgent, 'antigravity');
  assert.equal(claimedSnap.builderStatus, 'STARTED');
  assert.equal(claimedSnap.reviewerAgent, 'claude');
  assert.equal(claimedSnap.reviewerStatus, 'STARTED');

  assert.equal(
    contracts.adaptLegacyOrderSnapshot({ ...headersById[3], ...byId['3'] }, { ledgerTipSha: oids.ledger, capturedAt: '2026-12-27T18:00:00Z' }).state,
    'BLOCKED',
  );
  const doneSnap = contracts.adaptLegacyOrderSnapshot({ ...headersById[4], ...byId['4'] }, { ledgerTipSha: oids.ledger, capturedAt: '2026-12-27T18:00:00Z' });
  assert.equal(doneSnap.state, 'DONE');
  assert.equal(doneSnap.workflow, 'SWARM');

  // Missing safety fields or capturedAt fail closed instead of guessing defaults ([7-F3], [7-F4], [7-F9]).
  const completeLegacy = { ...headersById[1], ...byId['1'] };
  for (const field of ['state', 'base', 'priority', 'risk', 'workflow', 'mergePolicy', 'writeScope']) {
    const upper = field === 'mergePolicy' ? 'MERGE_POLICY' : field === 'writeScope' ? 'WRITE_SCOPE' : field.toUpperCase();
    const copy = { ...completeLegacy };
    delete copy[field];
    delete copy[upper];
    expectContractError(() => contracts.adaptLegacyOrderSnapshot(copy, {
      ledgerTipSha: oids.ledger,
      capturedAt: '2026-12-27T18:00:00Z',
    }), 'MISSING_FIELD', `missing ${field}`);
  }
  // Placeholder '-' emitted by parseLedgerCommits() for missing RISK/PRIORITY also fails with MISSING_FIELD.
  expectContractError(() => contracts.adaptLegacyOrderSnapshot({ ...completeLegacy, risk: '-', RISK: undefined }, {
    ledgerTipSha: oids.ledger,
    capturedAt: '2026-12-27T18:00:00Z',
  }), 'MISSING_FIELD', 'placeholder risk -');
  expectContractError(() => contracts.adaptLegacyOrderSnapshot({ ...completeLegacy, priority: '-', PRIORITY: undefined }, {
    ledgerTipSha: oids.ledger,
    capturedAt: '2026-12-27T18:00:00Z',
  }), 'MISSING_FIELD', 'placeholder priority -');
  // Blank/invalid writeScope rejected.
  expectContractError(() => contracts.adaptLegacyOrderSnapshot({ ...byId['1'], WRITE_SCOPE: ' , ' }, {
    ledgerTipSha: oids.ledger,
    capturedAt: '2026-12-27T18:00:00Z',
  }), 'MISSING_FIELD', 'blank writeScope');
  expectContractError(() => contracts.adaptLegacyOrderSnapshot(byId['1'], {
    ledgerTipSha: oids.ledger,
    capturedAt: '2026-12-27T18:00:00Z',
    writeScope: 123,
  }), 'INVALID_TYPE', 'non-string writeScope');
  // Raw AUTO_AFTER_PASS header missing RISK and WORKFLOW must never default to R2 / CROSS ([7-F9]).
  const rawAutoNoRiskWorkflow = {
    ID: '12',
    TITLE: 'Auto order',
    BASE: 'main',
    BRANCH: 'feat/plan-12-auto',
    PRIORITY: 'P2',
    MERGE_POLICY: 'AUTO_AFTER_PASS',
    WRITE_SCOPE: 'docs/guide.md',
    state: 'CLAIMED',
    builder: 'antigravity',
    builderStatus: 'STARTED',
    builderClaim: oids.builderClaim,
    reviewer: 'claude',
    reviewerStatus: 'STARTED',
    reviewerClaim: oids.reviewerClaim,
  };
  expectContractError(() => contracts.adaptLegacyOrderSnapshot(rawAutoNoRiskWorkflow, {
    ledgerTipSha: oids.ledger,
    capturedAt: '2026-12-27T18:00:00Z',
  }), 'MISSING_FIELD', 'missing RISK and WORKFLOW on AUTO_AFTER_PASS');

  expectContractError(() => contracts.adaptLegacyOrderSnapshot(completeLegacy, {
    ledgerTipSha: oids.ledger,
  }), 'MISSING_FIELD', 'missing capturedAt');
});

test('adaptLegacyVerificationResult accepts real runPinnedGate() results and rejects contradictions ([7-F6], [7-F10])', (t) => {
  const tmpBase = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'aiwf-contracts-gate-')));
  t.after(() => fs.rmSync(tmpBase, { recursive: true, force: true }));

  const seed = path.join(tmpBase, 'seed');
  const bare = path.join(tmpBase, 'origin.git');
  execFileSync('git', ['init', '--bare', '-b', 'main', '--object-format=sha256', bare], { stdio: 'ignore' });
  fs.cpSync(REPO_ROOT, seed, { recursive: true, filter: (p) => path.basename(p) !== '.git' });
  execFileSync('git', ['init', '-b', 'main', '--object-format=sha256', seed], { stdio: 'ignore' });
  execFileSync('git', ['-C', seed, 'config', 'user.name', 'Seed']);
  execFileSync('git', ['-C', seed, 'config', 'user.email', 'seed@example.test']);
  const cfgPath = path.join(seed, 'workflow.config.json');
  const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
  cfg.ci.localGateCommand = 'node -e "process.exit(require(\'fs\').existsSync(\'FAIL_NOW\') ? 3 : 0)"';
  fs.writeFileSync(cfgPath, `${JSON.stringify(cfg, null, 2)}\n`);
  execFileSync('git', ['-C', seed, 'add', '.']);
  execFileSync('git', ['-C', seed, 'commit', '-m', 'seed'], { stdio: 'ignore' });
  const pin = execFileSync('git', ['-C', seed, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  execFileSync('git', ['-C', seed, 'remote', 'add', 'origin', bare]);
  execFileSync('git', ['-C', seed, 'push', '-q', '-u', 'origin', 'main']);
  execFileSync('git', ['-C', seed, 'checkout', '-q', '-b', 'feat/fail']);
  fs.writeFileSync(path.join(seed, 'FAIL_NOW'), 'x\n');
  execFileSync('git', ['-C', seed, 'add', 'FAIL_NOW']);
  execFileSync('git', ['-C', seed, 'commit', '-m', 'fail'], { stdio: 'ignore' });
  const failSha = execFileSync('git', ['-C', seed, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  execFileSync('git', ['-C', seed, 'checkout', '-q', 'main']);
  execFileSync('git', ['-C', seed, 'fetch', '-q', 'origin']);

  const passRes = runPinnedGate({ cwd: seed, pin, base: 'origin/main', candidate: pin });
  const passEv = contracts.adaptLegacyVerificationResult(passRes, { recordedAt: '2026-12-27T18:00:00Z', isolatedEnv: true });
  assert.equal(passEv.status, 'pass');
  assert.equal(passEv.exitCode, 0);
  assert.equal(passEv.authorizesMerge, false);

  const failRes = runPinnedGate({ cwd: seed, pin, base: 'origin/main', candidate: failSha });
  const failEv = contracts.adaptLegacyVerificationResult(failRes, { recordedAt: '2026-12-27T18:00:00Z', isolatedEnv: true });
  assert.equal(failEv.status, 'fail');
  assert.equal(failEv.exitCode, 3);

  // Contradictions and missing isolation fail closed ([7-F6], [7-F10], [7-N11]).
  expectContractError(() => contracts.adaptLegacyVerificationResult(
    { ...passRes, status: 'fail', exitCode: 0 },
    { recordedAt: '2026-12-27T18:00:00Z', isolatedEnv: true },
  ), 'INVALID_FORMAT', 'non-integer status');
  expectContractError(() => contracts.adaptLegacyVerificationResult(
    { ...passRes, status: 0, exitCode: 1 },
    { recordedAt: '2026-12-27T18:00:00Z', isolatedEnv: true },
  ), 'INVALID_STATUS', 'status=0 exitCode=1');
  expectContractError(() => contracts.adaptLegacyVerificationResult(
    { ...passRes, ok: true, status: 0, exitCode: 7 },
    { recordedAt: '2026-12-27T18:00:00Z', isolatedEnv: true },
  ), 'INVALID_STATUS', 'ok=true status=0 exitCode=7');
  expectContractError(() => contracts.adaptLegacyVerificationResult(
    { ...passRes, status: 0, exitCode: 'bad' },
    { recordedAt: '2026-12-27T18:00:00Z', isolatedEnv: true },
  ), 'INVALID_FORMAT', 'status=0 exitCode=bad');
  expectContractError(() => contracts.adaptLegacyVerificationResult(
    { ...passRes, ok: true, status: 1 },
    { recordedAt: '2026-12-27T18:00:00Z', isolatedEnv: true },
  ), 'INVALID_STATUS', 'ok=true status=1');
  expectContractError(() => contracts.adaptLegacyVerificationResult(
    { ...passRes, ok: false, status: 0 },
    { recordedAt: '2026-12-27T18:00:00Z', isolatedEnv: true },
  ), 'INVALID_STATUS', 'ok=false status=0');
  expectContractError(() => contracts.adaptLegacyVerificationResult(
    { ...passRes, resultStatus: 'fail', status: 0 },
    { recordedAt: '2026-12-27T18:00:00Z', isolatedEnv: true },
  ), 'INVALID_STATUS', 'resultStatus=fail status=0');
  expectContractError(() => contracts.adaptLegacyVerificationResult(
    { ...passRes, resultStatus: 'pass', status: 1, exitCode: 1 },
    { recordedAt: '2026-12-27T18:00:00Z', isolatedEnv: true },
  ), 'INVALID_STATUS', 'resultStatus=pass exitCode=1');
  expectContractError(() => contracts.adaptLegacyVerificationResult(
    passRes,
    { recordedAt: '2026-12-27T18:00:00Z' },
  ), 'MISSING_FIELD', 'missing isolatedEnv');
  expectContractError(() => contracts.adaptLegacyVerificationResult(
    passRes,
    { isolatedEnv: true },
  ), 'MISSING_FIELD', 'missing recordedAt');
});

test('syntax-check checks every .mjs file under packages/ ([7-F7])', (t) => {
  const pkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8'));
  const tmpBase = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'aiwf-syntax-check-')));
  t.after(() => fs.rmSync(tmpBase, { recursive: true, force: true }));

  for (const rel of ['packages/contracts/index.mjs', 'packages/contracts/fixtures/index.mjs']) {
    const copyDir = path.join(tmpBase, rel.replace(/\//g, '_'));
    fs.cpSync(REPO_ROOT, copyDir, { recursive: true, filter: (p) => path.basename(p) !== '.git' });
    fs.appendFileSync(path.join(copyDir, rel), '\nconst = 1;\n');
    const res = spawnSync('sh', ['-c', pkg.scripts['syntax-check']], { cwd: copyDir, encoding: 'utf8' });
    assert.notEqual(res.status, 0, `syntax-check must fail when ${rel} is broken`);
  }
});

for (const objectFormat of ['sha1', 'sha256']) {
  test(`Option B [7-N1]: minimal FIX and standalone MINOR_FIX accept 0 or 5 bindings; PASS keeps all 5 mandatory (${objectFormat})`, () => {
    const valid = makeValidFixtures(objectFormat);
    const oids = SAMPLE_OIDS[objectFormat];
    const otherFmt = objectFormat === 'sha256' ? 'sha1' : 'sha256';
    const ts = '2026-12-27T18:00:00Z';
    const fullBindings = {
      readySha: oids.ready,
      baseSha: oids.base,
      reviewerAgent: 'claude',
      mergeDirective: 'HOLD',
      deployDirective: 'NO',
    };
    const bindingKeys = Object.keys(fullBindings);

    // 1. Minimal FIX (0 of 5 bindings) accepted and normalized to nulls.
    const minimalFix = contracts.validateHandshakeSignal({
      schema: contracts.HANDSHAKE_SIGNAL_SCHEMA,
      version: contracts.CONTRACT_VERSION,
      kind: 'FIX',
      round: 1,
      branch: 'feat/plan-10-signal-codec',
      commitSha: oids.pass,
      summary: 'Minimal legacy FIX (#10)',
      source: 'commit',
      createdAt: ts,
    });
    for (const key of bindingKeys) {
      assert.equal(minimalFix[key], null, `minimal FIX ${key}`);
    }
    assert.equal(contracts.formatSignalSubject(minimalFix), '[REVIEW:FIX:1] Minimal legacy FIX (#10)');

    // 2. Full FIX (5 of 5 bindings) accepted.
    const fullFix = contracts.validateHandshakeSignal({
      ...minimalFix,
      ...fullBindings,
    });
    assert.equal(fullFix.readySha, oids.ready);
    assert.equal(fullFix.reviewerAgent, 'claude');

    // 3. Standalone MINOR_FIX (0 of 5 bindings) accepted and normalized to nulls.
    const standaloneMinor = contracts.validateHandshakeSignal({
      schema: contracts.HANDSHAKE_SIGNAL_SCHEMA,
      version: contracts.CONTRACT_VERSION,
      kind: 'MINOR_FIX',
      round: null,
      branch: 'feat/plan-12-docs',
      commitSha: oids.other,
      summary: 'Standalone typo fix (#12)',
      source: 'commit',
      createdAt: ts,
    });
    for (const key of bindingKeys) {
      assert.equal(standaloneMinor[key], null, `standalone MINOR_FIX ${key}`);
    }
    assert.equal(contracts.formatSignalSubject(standaloneMinor), '[BUILD:MINOR_FIX] Standalone typo fix (#12)');

    // 4. Full MINOR_FIX (5 of 5 bindings) accepted.
    const fullMinor = contracts.validateHandshakeSignal({
      ...standaloneMinor,
      ...fullBindings,
      mergeDirective: 'squash',
    });
    assert.equal(fullMinor.readySha, oids.ready);
    assert.equal(fullMinor.mergeDirective, 'squash');

    // 5. Partial bindings (1 of 5 and 4 of 5) fail closed with INVALID_BINDING on both FIX and MINOR_FIX.
    for (const [label, base] of [['FIX', minimalFix], ['MINOR_FIX', standaloneMinor]]) {
      for (const key of bindingKeys) {
        expectContractError(
          () => contracts.validateHandshakeSignal({ ...base, [key]: fullBindings[key] }),
          'INVALID_BINDING',
          `${label} with only ${key}`,
        );
        const fourOfFive = { ...base, ...fullBindings };
        delete fourOfFive[key];
        expectContractError(
          () => contracts.validateHandshakeSignal(fourOfFive),
          'INVALID_BINDING',
          `${label} missing only ${key}`,
        );
      }

      // 6. Malformed single present binding fails closed with its specific error code.
      expectContractError(
        () => contracts.validateHandshakeSignal({ ...base, readySha: 'A'.repeat(objectFormat === 'sha256' ? 64 : 40) }),
        'INVALID_OID',
        `${label} uppercase readySha`,
      );
      expectContractError(
        () => contracts.validateHandshakeSignal({ ...base, baseSha: SAMPLE_OIDS[otherFmt].base }),
        'INVALID_BINDING',
        `${label} mismatched object format baseSha`,
      );
      expectContractError(
        () => contracts.validateHandshakeSignal({ ...base, reviewerAgent: 'Bad Actor' }),
        'INVALID_FORMAT',
        `${label} malformed reviewerAgent`,
      );
      expectContractError(
        () => contracts.validateHandshakeSignal({ ...base, mergeDirective: 'rebase' }),
        'INVALID_STATUS',
        `${label} invalid mergeDirective`,
      );
      expectContractError(
        () => contracts.validateHandshakeSignal({ ...base, deployDirective: '   ' }),
        'MISSING_FIELD',
        `${label} blank deployDirective`,
      );
    }

    // 7. PASS strictly requires ALL 5 binding fields.
    for (const key of bindingKeys) {
      const incompletePass = { ...valid.passSignalSquash };
      delete incompletePass[key];
      const expectedErr = key === 'reviewerAgent' || key === 'deployDirective' || key === 'readySha' || key === 'baseSha'
        ? 'MISSING_FIELD'
        : 'INVALID_STATUS';
      expectContractError(
        () => contracts.validateHandshakeSignal(incompletePass),
        expectedErr,
        `PASS missing ${key}`,
      );
      expectContractError(
        () => contracts.canAuthorizeMerge({
          order: valid.orderSnapshotAuto,
          signal: incompletePass,
          evidence: valid.verificationPass,
          expectedBaseCommit: oids.base,
          expectedCandidateCommit: oids.pass,
          expectedRuntimeCommit: oids.runtime,
          now: '2026-12-27T18:30:00Z',
        }),
        expectedErr,
        `canAuthorizeMerge PASS missing ${key}`,
      );
    }

    // 8. Missing bindings on FIX/MINOR_FIX can never authorize a merge.
    for (const [label, sig] of [['minimal FIX', minimalFix], ['standalone MINOR_FIX', standaloneMinor]]) {
      assert.deepEqual(
        contracts.canAuthorizeMerge({
          order: valid.orderSnapshotAuto,
          signal: { ...sig, branch: valid.orderSnapshotAuto.branch },
          evidence: { ...valid.verificationPass, candidateCommit: sig.commitSha },
          expectedBaseCommit: oids.base,
          expectedCandidateCommit: sig.commitSha,
          expectedRuntimeCommit: oids.runtime,
          now: '2026-12-27T18:30:00Z',
        }),
        { authorized: false, reason: 'missing-independent-review-pass' },
        label,
      );
    }

    // 9. adaptLegacySignal accepts minimal FIX and standalone MINOR_FIX per Option B.
    const adaptedMinFix = contracts.adaptLegacySignal(
      { tag: 'REVIEW:FIX:1', summary: 'Fix race', committedAt: ts },
      { branch: 'feat/plan-10-signal-codec', commitSha: oids.pass },
    );
    assert.equal(adaptedMinFix.kind, 'FIX');
    assert.equal(adaptedMinFix.readySha, null);

    const adaptedStandaloneMinor = contracts.adaptLegacySignal(
      { tag: 'BUILD:MINOR_FIX', summary: 'Fix typo', committedAt: ts },
      { branch: 'feat/plan-12-docs', commitSha: oids.other },
    );
    assert.equal(adaptedStandaloneMinor.kind, 'MINOR_FIX');
    assert.equal(adaptedStandaloneMinor.readySha, null);

    // Partial legacy FIX still fails closed.
    expectContractError(
      () => contracts.adaptLegacySignal(
        { tag: 'REVIEW:FIX:1', summary: 'Partial', committedAt: ts, readySha: oids.ready },
        { branch: 'feat/plan-10-signal-codec', commitSha: oids.pass },
      ),
      'INVALID_BINDING',
      'partial legacy FIX',
    );
  });
}
