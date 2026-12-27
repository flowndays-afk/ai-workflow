// Synthetic valid and invalid fixtures for v1 contracts across SHA-1 (40-hex) and SHA-256 (64-hex).

import {
  CONTRACT_VERSION,
  HANDSHAKE_SIGNAL_SCHEMA,
  ORDER_SNAPSHOT_SCHEMA,
  VERIFICATION_EVIDENCE_SCHEMA,
} from '../index.mjs';

export const SAMPLE_OIDS = Object.freeze({
  sha1: Object.freeze({
    base: '1111111111111111111111111111111111111111',
    runtime: '2222222222222222222222222222222222222222',
    ready: '3333333333333333333333333333333333333333',
    pass: '4444444444444444444444444444444444444444',
    ledger: '5555555555555555555555555555555555555555',
    builderClaim: '6666666666666666666666666666666666666666',
    reviewerClaim: '7777777777777777777777777777777777777777',
    other: '8888888888888888888888888888888888888888',
  }),
  sha256: Object.freeze({
    base: '1'.repeat(64),
    runtime: '2'.repeat(64),
    ready: '3'.repeat(64),
    pass: '4'.repeat(64),
    ledger: '5'.repeat(64),
    builderClaim: '6'.repeat(64),
    reviewerClaim: '7'.repeat(64),
    other: '8'.repeat(64),
  }),
});

export function makeValidFixtures(objectFormat = 'sha256') {
  const oids = SAMPLE_OIDS[objectFormat];
  const ts = '2026-12-27T18:00:00Z';
  return {
    readySignal: {
      schema: HANDSHAKE_SIGNAL_SCHEMA,
      version: CONTRACT_VERSION,
      kind: 'READY',
      round: 1,
      branch: 'feat/plan-7-contracts',
      commitSha: oids.ready,
      readySha: null,
      baseSha: oids.base,
      reviewerAgent: null,
      mergeDirective: null,
      deployDirective: null,
      summary: 'Define v1 contracts (#7)',
      source: 'commit',
      createdAt: ts,
    },
    passSignalHold: {
      schema: HANDSHAKE_SIGNAL_SCHEMA,
      version: CONTRACT_VERSION,
      kind: 'PASS',
      round: null,
      branch: 'feat/plan-7-contracts',
      commitSha: oids.pass,
      readySha: oids.ready,
      baseSha: oids.base,
      reviewerAgent: 'claude',
      mergeDirective: 'HOLD',
      deployDirective: 'NO',
      summary: 'Contracts verified; owner hold retained (#7)',
      source: 'commit',
      createdAt: ts,
    },
    passSignalSquash: {
      schema: HANDSHAKE_SIGNAL_SCHEMA,
      version: CONTRACT_VERSION,
      kind: 'PASS',
      round: null,
      branch: 'feat/plan-12-docs',
      commitSha: oids.pass,
      readySha: oids.ready,
      baseSha: oids.base,
      reviewerAgent: 'claude',
      mergeDirective: 'squash',
      deployDirective: 'NO',
      summary: 'Docs verified (#12)',
      source: 'commit',
      createdAt: ts,
    },
    orderSnapshotHeld: {
      schema: ORDER_SNAPSHOT_SCHEMA,
      version: CONTRACT_VERSION,
      ledgerTipSha: oids.ledger,
      id: '7',
      title: 'Define versioned contracts and module boundaries',
      base: 'main',
      branch: 'feat/plan-7-contracts',
      state: 'CLAIMED',
      priority: 'P2',
      risk: 'R2',
      workflow: 'CROSS',
      mergePolicy: 'HUMAN_APPROVAL',
      builderAgent: 'antigravity',
      builderStatus: 'STARTED',
      builderClaim: oids.builderClaim,
      reviewerAgent: 'claude',
      reviewerStatus: 'STARTED',
      reviewerClaim: oids.reviewerClaim,
      after: ['6'],
      writeScope: ['packages/contracts/**', 'tests/contracts.test.mjs'],
      capturedAt: ts,
    },
    orderSnapshotAuto: {
      schema: ORDER_SNAPSHOT_SCHEMA,
      version: CONTRACT_VERSION,
      ledgerTipSha: oids.ledger,
      id: '12',
      title: 'Update docs',
      base: 'main',
      branch: 'feat/plan-12-docs',
      state: 'CLAIMED',
      priority: 'P3',
      risk: 'R1',
      workflow: 'CROSS',
      mergePolicy: 'AUTO_AFTER_PASS',
      builderAgent: 'antigravity',
      builderStatus: 'STARTED',
      builderClaim: oids.builderClaim,
      reviewerAgent: 'claude',
      reviewerStatus: 'STARTED',
      reviewerClaim: oids.reviewerClaim,
      after: [],
      writeScope: ['docs/guide.md'],
      capturedAt: ts,
    },
    verificationPass: {
      schema: VERIFICATION_EVIDENCE_SCHEMA,
      version: CONTRACT_VERSION,
      runtimeCommit: oids.runtime,
      baseCommit: oids.base,
      candidateCommit: oids.pass,
      command: 'env -u HS_CONFIG_LOADER -u HS_CONFIG_REF npm run verify',
      status: 'pass',
      exitCode: 0,
      verdict: 'tests-only',
      authorizesMerge: false,
      isolatedEnv: true,
      recordedAt: ts,
      expiresAt: '2026-12-27T19:00:00Z',
    },
  };
}

export function makeInvalidFixtures(objectFormat = 'sha256') {
  const valid = makeValidFixtures(objectFormat);
  const oids = SAMPLE_OIDS[objectFormat];
  return {
    unknownMajorSignal: { ...valid.readySignal, version: '2.0.0' },
    missingBaseOrder: (() => {
      const copy = { ...valid.orderSnapshotHeld };
      delete copy.ledgerTipSha;
      return copy;
    })(),
    missingReadyShaOnPass: (() => {
      const copy = { ...valid.passSignalHold };
      delete copy.readySha;
      return copy;
    })(),
    malformedOrderState: { ...valid.orderSnapshotHeld, state: 'APPROVED' },
    malformedEvidenceStatus: { ...valid.verificationPass, status: 'green' },
    malformedOidShort: { ...valid.readySignal, commitSha: 'abcdef1234' },
    malformedOidUppercase: { ...valid.readySignal, commitSha: 'A'.repeat(objectFormat === 'sha256' ? 64 : 40) },
    selfAuthorizedEvidence: { ...valid.verificationPass, authorizesMerge: true },
    mismatchedPassExitCode: { ...valid.verificationPass, status: 'pass', exitCode: 1 },
    staleCandidateEvidence: { ...valid.verificationPass, candidateCommit: oids.other },
    staleBaseEvidence: { ...valid.verificationPass, baseCommit: oids.other },
    expiredEvidence: { ...valid.verificationPass, recordedAt: '2026-12-27T10:00:00Z', expiresAt: '2026-12-27T10:05:00Z' },
  };
}
