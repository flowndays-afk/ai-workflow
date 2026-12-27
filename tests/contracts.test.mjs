import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { parseBranchSignal } from '../core/order-dashboard.mjs';
import * as contracts from '../packages/contracts/index.mjs';
import {
  SAMPLE_OIDS,
  makeInvalidFixtures,
  makeValidFixtures,
} from '../packages/contracts/fixtures/index.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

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
    'ORDER_SNAPSHOT_SCHEMA',
    'ORDER_STATES',
    'OBJECT_FORMATS',
    'PRIORITY_LEVELS',
    'RISK_LEVELS',
    'ROLE_STATUSES',
    'SIGNAL_KINDS',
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

    // Valid payloads succeed and freeze their normalized output.
    const ready = contracts.validateHandshakeSignal(valid.readySignal);
    assert.equal(ready.objectFormat, objectFormat);
    assert.equal(Object.isFrozen(ready), true);

    const passHold = contracts.validateHandshakeSignal(valid.passSignalHold);
    assert.equal(passHold.mergeDirective, 'HOLD');

    const orderHeld = contracts.validateOrderSnapshot(valid.orderSnapshotHeld);
    assert.equal(orderHeld.objectFormat, objectFormat);
    assert.equal(orderHeld.id, '7');

    const evidence = contracts.validateVerificationEvidence(valid.verificationPass);
    assert.equal(evidence.verdict, 'tests-only');
    assert.equal(evidence.authorizesMerge, false);

    // Freshness check passes for matching base/candidate within expiry.
    const fresh = contracts.assertEvidenceNotStale(valid.verificationPass, {
      expectedBaseCommit: oids.base,
      expectedCandidateCommit: oids.pass,
      now: '2026-12-27T18:30:00Z',
    });
    assert.equal(fresh.status, 'pass');

    // Additive minor version within major 1 is accepted.
    assert.equal(contracts.assertSupportedMajor('1.4.2').major, 1);

    // Invalid payloads fail closed with stable error codes.
    const expectCode = (fn, expectedCode) => {
      assert.throws(fn, (err) => {
        assert.ok(err instanceof contracts.ContractValidationError);
        assert.equal(err.code, expectedCode, `expected ${expectedCode}, got ${err.code}: ${err.message}`);
        return true;
      });
    };

    expectCode(() => contracts.validateHandshakeSignal(invalid.unknownMajorSignal), 'UNKNOWN_MAJOR_VERSION');
    expectCode(() => contracts.assertSupportedMajor('0.9.0'), 'UNKNOWN_MAJOR_VERSION');
    expectCode(() => contracts.assertSupportedMajor('bad-version'), 'INVALID_FORMAT');
    expectCode(() => contracts.validateOrderSnapshot(invalid.missingBaseOrder), 'MISSING_FIELD');
    expectCode(() => contracts.validateHandshakeSignal(invalid.missingReadyShaOnPass), 'MISSING_FIELD');
    expectCode(() => contracts.validateOrderSnapshot(invalid.malformedOrderState), 'INVALID_STATUS');
    expectCode(() => contracts.validateVerificationEvidence(invalid.malformedEvidenceStatus), 'INVALID_STATUS');
    expectCode(() => contracts.validateHandshakeSignal(invalid.malformedOidShort), 'INVALID_OID');
    expectCode(() => contracts.validateHandshakeSignal(invalid.malformedOidUppercase), 'INVALID_OID');
    expectCode(() => contracts.validateVerificationEvidence(invalid.selfAuthorizedEvidence), 'SELF_REPORTED_PASS');
    expectCode(() => contracts.validateVerificationEvidence(invalid.mismatchedPassExitCode), 'INVALID_STATUS');

    // Stale evidence checks (candidate changed, base changed, expired).
    expectCode(() => contracts.assertEvidenceNotStale(invalid.staleCandidateEvidence, {
      expectedBaseCommit: oids.base,
      expectedCandidateCommit: oids.pass,
      now: '2026-12-27T18:30:00Z',
    }), 'STALE_EVIDENCE');
    expectCode(() => contracts.assertEvidenceNotStale(invalid.staleBaseEvidence, {
      expectedBaseCommit: oids.base,
      expectedCandidateCommit: oids.pass,
      now: '2026-12-27T18:30:00Z',
    }), 'STALE_EVIDENCE');
    expectCode(() => contracts.assertEvidenceNotStale(invalid.expiredEvidence, {
      expectedBaseCommit: oids.base,
      expectedCandidateCommit: oids.pass,
      now: '2026-12-27T18:30:00Z',
    }), 'STALE_EVIDENCE');

    // Mixed SHA-1 / SHA-256 OIDs inside a single record are rejected.
    const otherFmt = objectFormat === 'sha256' ? 'sha1' : 'sha256';
    expectCode(() => contracts.validateHandshakeSignal({
      ...valid.passSignalHold,
      baseSha: SAMPLE_OIDS[otherFmt].base,
    }), 'INVALID_BINDING');

    // Same-actor builder and reviewer in an order snapshot are rejected.
    expectCode(() => contracts.validateOrderSnapshot({
      ...valid.orderSnapshotHeld,
      reviewerAgent: 'antigravity',
    }), 'INVALID_BINDING');
  });

  test(`canAuthorizeMerge prevents self-reported PASS and enforces policy (${objectFormat})`, () => {
    const valid = makeValidFixtures(objectFormat);
    const invalid = makeInvalidFixtures(objectFormat);
    const oids = SAMPLE_OIDS[objectFormat];
    const now = '2026-12-27T18:30:00Z';

    // HUMAN_APPROVAL order stays blocked even with PASS + green evidence.
    assert.deepEqual(
      contracts.canAuthorizeMerge({
        order: valid.orderSnapshotHeld,
        signal: valid.passSignalSquash,
        evidence: valid.verificationPass,
        expectedBaseCommit: oids.base,
        expectedCandidateCommit: oids.pass,
        now,
      }),
      { authorized: false, reason: 'owner-approval-required' },
    );

    // MERGE: HOLD blocks even AUTO_AFTER_PASS.
    assert.deepEqual(
      contracts.canAuthorizeMerge({
        order: valid.orderSnapshotAuto,
        signal: valid.passSignalHold,
        evidence: valid.verificationPass,
        expectedBaseCommit: oids.base,
        expectedCandidateCommit: oids.pass,
        now,
      }),
      { authorized: false, reason: 'review-merge-hold' },
    );

    // Self-reported READY + green evidence cannot authorize merge.
    assert.deepEqual(
      contracts.canAuthorizeMerge({
        order: valid.orderSnapshotAuto,
        signal: valid.readySignal,
        evidence: { ...valid.verificationPass, candidateCommit: oids.ready },
        expectedBaseCommit: oids.base,
        expectedCandidateCommit: oids.ready,
        now,
      }),
      { authorized: false, reason: 'missing-independent-review-pass' },
    );

    // R3/CRITICAL cannot auto-merge even if marked AUTO_AFTER_PASS.
    assert.deepEqual(
      contracts.canAuthorizeMerge({
        order: { ...valid.orderSnapshotAuto, risk: 'R3' },
        signal: valid.passSignalSquash,
        evidence: valid.verificationPass,
        expectedBaseCommit: oids.base,
        expectedCandidateCommit: oids.pass,
        now,
      }),
      { authorized: false, reason: 'critical-or-r3-requires-owner' },
    );

    // Stale evidence blocks auto-merge.
    assert.deepEqual(
      contracts.canAuthorizeMerge({
        order: valid.orderSnapshotAuto,
        signal: valid.passSignalSquash,
        evidence: invalid.staleCandidateEvidence,
        expectedBaseCommit: oids.base,
        expectedCandidateCommit: oids.pass,
        now,
      }),
      { authorized: false, reason: 'stale-verification-evidence' },
    );

    // Failed verification blocks auto-merge.
    assert.deepEqual(
      contracts.canAuthorizeMerge({
        order: valid.orderSnapshotAuto,
        signal: valid.passSignalSquash,
        evidence: { ...valid.verificationPass, status: 'fail', exitCode: 1 },
        expectedBaseCommit: oids.base,
        expectedCandidateCommit: oids.pass,
        now,
      }),
      { authorized: false, reason: 'verification-fail' },
    );

    // Self-reported authorizesMerge: true throws fail-closed before decision logic.
    assert.throws(() => contracts.canAuthorizeMerge({
      order: valid.orderSnapshotAuto,
      signal: valid.passSignalSquash,
      evidence: invalid.selfAuthorizedEvidence,
      expectedBaseCommit: oids.base,
      expectedCandidateCommit: oids.pass,
      now,
    }), (err) => err instanceof contracts.ContractValidationError && err.code === 'SELF_REPORTED_PASS');

    // Only eligible AUTO_AFTER_PASS + independent PASS (squash, NO deploy) + fresh green evidence passes.
    assert.deepEqual(
      contracts.canAuthorizeMerge({
        order: valid.orderSnapshotAuto,
        signal: valid.passSignalSquash,
        evidence: valid.verificationPass,
        expectedBaseCommit: oids.base,
        expectedCandidateCommit: oids.pass,
        now,
      }),
      { authorized: true, reason: 'auto-after-pass-preconditions-met' },
    );
  });
}

test('legacy adapters interoperate with parseBranchSignal(), order headers, and self-host gate summaries', () => {
  const oids = SAMPLE_OIDS.sha256;
  const legacyParsed = parseBranchSignal([
    {
      sha: oids.pass,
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
  assert.ok(legacyParsed, 'parseBranchSignal must parse canonical PASS commit');

  // parseBranchSignal() truncates sha to 7 chars for display, so omitting full commitSha fails closed.
  assert.throws(
    () => contracts.adaptLegacySignal(legacyParsed, {
      branch: 'feat/plan-7-contracts',
      createdAt: '2026-12-27T18:00:00Z',
    }),
    (err) => err instanceof contracts.ContractValidationError && err.code === 'INVALID_OID',
  );

  const adaptedSignal = contracts.adaptLegacySignal(legacyParsed, {
    branch: 'feat/plan-7-contracts',
    commitSha: oids.pass,
    createdAt: '2026-12-27T18:00:00Z',
  });
  assert.equal(adaptedSignal.kind, 'PASS');
  assert.equal(adaptedSignal.commitSha, oids.pass);
  assert.equal(adaptedSignal.readySha, oids.ready);
  assert.equal(adaptedSignal.baseSha, oids.base);
  assert.equal(adaptedSignal.mergeDirective, 'HOLD');
  assert.equal(contracts.formatSignalSubject(adaptedSignal), '[REVIEW:PASS] Contracts verified (#7)');

  const adaptedOrder = contracts.adaptLegacyOrderSnapshot({
    ID: '7',
    TITLE: 'Define versioned contracts and module boundaries',
    BASE: 'main',
    BRANCH: 'feat/plan-7-contracts',
    PRIORITY: 'P2',
    RISK: 'R2',
    WORKFLOW: 'CROSS',
    MERGE_POLICY: 'HUMAN_APPROVAL',
    AFTER: '6',
    WRITE_SCOPE: 'packages/contracts/**,tests/contracts.test.mjs,docs/architecture/modules.md,package.json',
    state: 'NEW',
  }, {
    ledgerTipSha: oids.ledger,
    capturedAt: '2026-12-27T18:00:00Z',
  });
  assert.deepEqual(adaptedOrder.after, ['6']);
  assert.equal(adaptedOrder.writeScope.length, 4);

  const adaptedEvidence = contracts.adaptLegacyVerificationResult({
    runtimeCommit: oids.runtime,
    baseCommit: oids.base,
    candidateCommit: oids.pass,
    localGateCommand: 'env -u HS_CONFIG_LOADER -u HS_CONFIG_REF npm run verify',
    status: 0,
  }, { recordedAt: '2026-12-27T18:00:00Z' });
  assert.equal(adaptedEvidence.verdict, 'tests-only');
  assert.equal(adaptedEvidence.authorizesMerge, false);
  assert.equal(adaptedEvidence.status, 'pass');
});
