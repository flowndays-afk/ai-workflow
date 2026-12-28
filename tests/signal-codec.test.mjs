import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { parseBranchSignal } from '../core/order-dashboard.mjs';
import * as contracts from '../packages/contracts/index.mjs';
import { SAMPLE_OIDS, makeValidFixtures } from '../packages/contracts/fixtures/index.mjs';
import * as codec from '../packages/handshake/index.mjs';
import {
  compareModuleInventories,
  listModules,
  resolveTrustedModuleFile,
} from '../packages/registry/index.mjs';
import {
  bindGitHubOrigin,
  createFakeGh,
  createFixtureRepo,
  git,
  makeOrderText,
  parseClaimToken,
  runHs,
  writeTmp,
} from './helpers/mock-repo.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CODEC_PATH = path.join(REPO_ROOT, 'packages/handshake/index.mjs');
const CLI_PATH = path.join(REPO_ROOT, 'bin/cli.mjs');

function expectCodecError(fn, expectedCode, label = '') {
  assert.throws(fn, (err) => {
    assert.ok(
      err instanceof codec.SignalCodecError,
      `${label}: expected SignalCodecError(${expectedCode}), got ${err}`,
    );
    assert.equal(err.code, expectedCode, `${label}: expected ${expectedCode}, got ${err.code}: ${err.message}`);
    return true;
  });
}

function runCodecCli(args, input = undefined) {
  return spawnSync(process.execPath, [CODEC_PATH, ...args], {
    input,
    encoding: 'utf8',
    env: { ...process.env, NODE_OPTIONS: '', NODE_PATH: '' },
  });
}

function makeTempDir(t, prefix = 'aiwf-signal-codec-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('packages/handshake exposes explicit public API, respects dependency boundaries, and registers local/vendored layouts', () => {
  const expectedExports = [
    'HANDSHAKE_CODEC_SCHEMA',
    'HANDSHAKE_CONTRACT_VERSION',
    'HANDSHAKE_MODULE_VERSION',
    'PROTOCOL_TAGS',
    'SignalCodecError',
    'decodeBranchSignal',
    'decodeSignalCommit',
    'encodeSignalCommit',
    'encodeSignalSubject',
    'isNoiseSignalSubject',
    'parsePassBindingBody',
    'parseSignalHeaders',
    'parseSignalSubject',
    'parseVerdictDirectives',
    'validateSignalSequence',
  ].sort();
  assert.deepEqual(Object.keys(codec).sort(), expectedExports);

  // Dependency boundary: only ../contracts/index.mjs plus node:fs / node:url for read-only CLI mode.
  const src = fs.readFileSync(CODEC_PATH, 'utf8');
  const imports = [...src.matchAll(/from\s+['"]([^'"]+)['"]/g)].map((m) => m[1]).sort();
  assert.deepEqual(imports, ['../contracts/index.mjs', 'node:fs', 'node:url']);
  assert.doesNotMatch(src, /node:child_process|node:http|node:https|\bfetch\s*\(/);
  assert.doesNotMatch(src, /writeFile|unlinkSync|mkdirSync|rmSync|renameSync|chmodSync|appendFile/);
  assert.doesNotMatch(src, /\bimport\s*\(|\beval\s*\(|new Function\b/);

  // Manifest registration & compatible diff vs origin/main.
  const listed = listModules({ cwd: REPO_ROOT, layout: 'local', verifyFiles: true });
  assert.equal(listed.ok, true, listed.problems.map((p) => `${p.code}: ${p.message}`).join('\n'));
  assert.deepEqual(listed.loadOrder, ['contracts', 'handshake', 'registry', 'verification']);
  const hsMod = listed.modules.find((m) => m.name === 'handshake');
  assert.ok(hsMod);
  assert.equal(hsMod.version, '1.0.0');
  assert.equal(hsMod.entrypoint, 'packages/handshake/index.mjs');
  const hsManifestEntry = listed.manifest.modules.find((m) => m.name === 'handshake');
  assert.equal(hsManifestEntry.vendoredEntrypoint, 'scripts/collab/handshake/index.mjs');
  const resolved = resolveTrustedModuleFile({
    rootDir: REPO_ROOT,
    manifest: listed.manifest,
    moduleName: 'handshake',
    layout: 'local',
  });
  assert.equal(resolved.relativePath, 'packages/handshake/index.mjs');
  assert.equal(resolved.verified, true);

  // Compare shipped manifest against baseline origin/main (if available).
  const baseRaw = spawnSync('git', ['show', 'origin/main:packages/registry/manifest.json'], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
  });
  if (baseRaw.status === 0) {
    const baseline = JSON.parse(baseRaw.stdout);
    const diff = compareModuleInventories(baseline, listed.manifest);
    assert.equal(diff.ok, true, diff.problems.map((p) => `${p.code}: ${p.message}`).join('\n'));
    assert.equal(diff.compatible, true);
    assert.deepEqual(diff.patched, ['contracts']);
    assert.deepEqual(diff.unchanged, ['registry', 'verification']);
    assert.deepEqual(diff.added, ['handshake']);
    assert.deepEqual(diff.majorChanged, []);
    assert.deepEqual(diff.downgraded, []);
    assert.deepEqual(diff.removed, []);
  }
});

test('round-trips recorded legacy signals (and live branch refs when present) without losing tag or directive fidelity', () => {
  const recordedFixtures = [
    {
      branch: 'feat/plan-7-contracts',
      sha: 'd8cfb927d1e8c9ed3d7b7933254a342ff7275a0f7ec5c893002968237d29111e',
      committedAt: '2026-12-27T22:30:43+01:00',
      subject: '[REVIEW:PASS] All four READY:2 blockers are fixed and covered by tests; merge stays on hold for Planner and Owner (#7)',
      body: [
        'READY: 3730974be335f16cf261b54adcc39ef7f11dad93e14ce2136f0ae02c8eb8c5f5',
        'BASE: 2ed7e69b604e7064a577e7868e5f28599951b7664552be298ea5973160a7c6ef',
        'REVIEWER: claude',
        'MERGE: HOLD',
        'DEPLOY: NO',
        '',
        '## Rendezvous',
        'MODE: AWAY',
        'NEXT: 2026-12-27T22:30:42Z',
      ].join('\n'),
    },
    {
      branch: 'feat/plan-7-contracts',
      sha: '8ff6bb685de335ec7f86b37dd1e17f39a9eb2c6ee19dc2938a10fbd550d87a81',
      committedAt: '2026-12-27T21:46:09+01:00',
      subject: '[REVIEW:FIX:1] Envelope, version and OID validation hold, but the merge guard authorizes unclaimed reviewers and invalid bindings, legacy adapters reject or misread real data, and the new syntax check skips the main contracts file (#7)',
      body: [
        'READY: 402168fec0aefc7b2dd980f4c984a253448e798bd98c9cbc4b486a4ac21d9401',
        'BASE: 2ed7e69b604e7064a577e7868e5f28599951b7664552be298ea5973160a7c6ef',
        'REVIEWER: claude',
        'MERGE: HOLD',
        'DEPLOY: NO',
      ].join('\n'),
    },
    {
      branch: 'feat/plan-7-contracts',
      sha: '402168fec0aefc7b2dd980f4c984a253448e798bd98c9cbc4b486a4ac21d9401',
      committedAt: '2026-12-27T20:31:36Z',
      subject: '[BUILD:READY:1] Define v1 contracts, validators, adapters, and module boundaries (#7)',
      body: '## Manifest\n- Initial contracts module.',
    },
    {
      branch: 'feat/plan-8-module-manifest',
      sha: 'efe80da16cd1553d82e53a4e90e747098689eb187a32e756cc8c150b0c69d9b1',
      committedAt: '2026-12-27T23:41:53+01:00',
      subject: '[REVIEW:PASS] Module manifest round 2: F1-F3 fixed and verified; merge stays on hold (#8)',
      body: [
        'READY: b08dc6fe3c972a0a8bc123cfbfa75d077dad3ec534de7f57ea95c41155156628',
        'BASE: 9aabd198a162cabbab9dbe9205de2b9cb36e5d8216c1dac55a34ba7956552c13',
        'REVIEWER: claude',
        'MERGE: HOLD',
        'DEPLOY: NO',
      ].join('\n'),
    },
    {
      branch: 'feat/plan-8-module-manifest',
      sha: 'b08dc6fe3c972a0a8bc123cfbfa75d077dad3ec534de7f57ea95c41155156628',
      committedAt: '2026-12-27T22:30:07Z',
      subject: '[BUILD:READY:2] Fix host layout precedence, prefix collisions, resolver tests, and N1-N6 (#8)',
      body: [
        'BASE: 9aabd198a162cabbab9dbe9205de2b9cb36e5d8216c1dac55a34ba7956552c13',
        'MERGE: HOLD',
        'DEPLOY: NO',
      ].join('\n'),
    },
    {
      branch: 'feat/plan-9-verification',
      sha: 'c87e09b97a1d6a93d12504b3044a2cd52b6437b2a713b20a9e81ed04f5fa53aa',
      committedAt: '2026-12-28T01:44:49+01:00',
      subject: '[REVIEW:ESCALATE] Round cap reached: gate reports PASS when requested evidence cannot be written (#9)',
      body: [
        'READY: 99fd22d089d551e827fb4ce8156a8dab9e5a4ea294e5d0b9c688201603e1f194',
        'BASE: 84e30f15c3bcab38a2bc05ed269cf276668c8fcd3640ea8a460cd5ff4758aeee',
        'REVIEWER: claude',
        'MERGE: HOLD',
        'DEPLOY: NO',
      ].join('\n'),
    },
  ];

  const checkOne = ({ branch, sha, committedAt, subject, body }) => {
    const decoded = codec.decodeSignalCommit(
      { sha, subject, body, committedAt },
      { branch, allowedAgents: ['claude', 'codex', 'antigravity'] },
    );
    const reencoded = codec.encodeSignalCommit(decoded.signal, {
      minorFixAllowed: decoded.meta.minorFixAllowed,
      stackBase: decoded.meta.stackBase,
      selfReview: decoded.meta.selfReview,
      lenses: decoded.meta.lenses,
    });
    assert.equal(reencoded.subject, subject);
    // Old reader parseBranchSignal() must parse our newly encoded message identically.
    const legacyParsed = parseBranchSignal([
      { sha, committedAt, subject: reencoded.subject, body: reencoded.body },
    ]);
    assert.ok(legacyParsed, `legacy reader failed to parse reencoded ${subject}`);
    const adapted = contracts.adaptLegacySignal(legacyParsed, {
      branch,
      commitSha: sha,
    });
    assert.equal(adapted.kind, decoded.signal.kind);
    assert.equal(adapted.round, decoded.signal.round);
    assert.equal(adapted.syncAction, decoded.signal.syncAction);
    assert.equal(adapted.readySha, decoded.signal.readySha);
    assert.equal(adapted.baseSha, decoded.signal.baseSha);
    assert.equal(adapted.reviewerAgent, decoded.signal.reviewerAgent);
    assert.equal(adapted.mergeDirective, decoded.signal.mergeDirective);
    assert.equal(adapted.deployDirective, decoded.signal.deployDirective);
  };

  let checked = 0;
  for (const fixture of recordedFixtures) {
    checkOne(fixture);
    checked += 1;
  }

  // Also cross-check live fetched branch refs when available (full local clones).
  for (const br of ['origin/feat/plan-7-contracts', 'origin/feat/plan-8-module-manifest', 'origin/feat/plan-9-verification']) {
    const exists = spawnSync('git', ['rev-parse', '--verify', '-q', br], { cwd: REPO_ROOT, encoding: 'utf8' });
    if (exists.status !== 0) continue;
    const branch = br.replace(/^origin\//, '');
    const raw = execFileSync('git', ['log', '-n', '6', '--format=%H%x1f%cI%x1f%s%x1f%B%x1e', br], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
    });
    for (const rec of raw.split('\x1e')) {
      const trimmed = rec.replace(/^\s+/, '');
      if (!trimmed) continue;
      const [sha, committedAt, subject, fullMessage] = trimmed.split('\x1f');
      if (!subject || !subject.startsWith('[') || codec.isNoiseSignalSubject(subject)) continue;
      const body = fullMessage.slice(fullMessage.indexOf('\n') + 1);
      checkOne({ branch, sha, committedAt, subject, body });
      checked += 1;
    }
  }
  assert.ok(checked >= 6, `expected to round-trip at least 6 recorded signals, got ${checked}`);
});

for (const objectFormat of ['sha1', 'sha256']) {
  test(`encodes, decodes, and interoperates with legacy reader across all signal kinds and multiple rounds (${objectFormat})`, () => {
    const oids = SAMPLE_OIDS[objectFormat];
    const valid = makeValidFixtures(objectFormat);
    const ts = '2026-12-28T09:00:00Z';
    const branch = 'feat/plan-10-signal-codec';

    const signals = [
      valid.readySignal,
      { ...valid.readySignal, round: 2, commitSha: oids.other, summary: 'Round 2 ready (#10)' },
      // Option B minimal FIX
      {
        schema: contracts.HANDSHAKE_SIGNAL_SCHEMA,
        version: contracts.CONTRACT_VERSION,
        kind: 'FIX',
        round: 1,
        branch,
        commitSha: oids.pass,
        summary: 'Minimal fix (#10)',
        source: 'commit',
        createdAt: ts,
      },
      // Full FIX
      {
        schema: contracts.HANDSHAKE_SIGNAL_SCHEMA,
        version: contracts.CONTRACT_VERSION,
        kind: 'FIX',
        round: 2,
        branch,
        commitSha: oids.pass,
        readySha: oids.ready,
        baseSha: oids.base,
        reviewerAgent: 'claude',
        mergeDirective: 'HOLD',
        deployDirective: 'NO',
        summary: 'Full fix (#10)',
        source: 'commit',
        createdAt: ts,
      },
      // Standalone MINOR_FIX (Option B)
      {
        schema: contracts.HANDSHAKE_SIGNAL_SCHEMA,
        version: contracts.CONTRACT_VERSION,
        kind: 'MINOR_FIX',
        round: null,
        branch,
        commitSha: oids.other,
        summary: 'Standalone minor fix (#10)',
        source: 'commit',
        createdAt: ts,
      },
      valid.passSignalHold,
      valid.passSignalSquash,
      {
        schema: contracts.HANDSHAKE_SIGNAL_SCHEMA,
        version: contracts.CONTRACT_VERSION,
        kind: 'ABORT',
        round: null,
        branch,
        commitSha: oids.other,
        summary: 'Upstream blocker (#10)',
        source: 'commit',
        createdAt: ts,
      },
      {
        schema: contracts.HANDSHAKE_SIGNAL_SCHEMA,
        version: contracts.CONTRACT_VERSION,
        kind: 'ESCALATE',
        round: null,
        branch,
        commitSha: oids.other,
        readySha: oids.ready,
        baseSha: oids.base,
        reviewerAgent: 'claude',
        mergeDirective: 'HOLD',
        deployDirective: 'NO',
        summary: 'Round cap reached (#10)',
        source: 'commit',
        createdAt: ts,
      },
      {
        schema: contracts.HANDSHAKE_SIGNAL_SCHEMA,
        version: contracts.CONTRACT_VERSION,
        kind: 'SYNC_BUILDER',
        syncAction: 'PROPOSE',
        round: null,
        branch,
        commitSha: oids.other,
        summary: 'Propose Option B',
        source: 'commit',
        createdAt: ts,
      },
      {
        schema: contracts.HANDSHAKE_SIGNAL_SCHEMA,
        version: contracts.CONTRACT_VERSION,
        kind: 'SYNC_REVIEWER',
        syncAction: 'DECIDE',
        round: null,
        branch,
        commitSha: oids.other,
        summary: 'Accept Option B',
        source: 'commit',
        createdAt: ts,
      },
      {
        schema: contracts.HANDSHAKE_SIGNAL_SCHEMA,
        version: contracts.CONTRACT_VERSION,
        kind: 'SYNC_BUILDER',
        syncAction: 'TALK',
        round: null,
        branch,
        commitSha: oids.other,
        summary: 'Clarify edge case',
        source: 'commit',
        createdAt: ts,
      },
    ];

    for (const sig of signals) {
      const encoded = codec.encodeSignalCommit(sig, {
        body: sig.kind === 'PASS' ? '## Independently verified\n- All tests pass.' : undefined,
        minorFixAllowed: sig.kind === 'PASS' && sig.mergeDirective === 'squash' ? ['docs/guide.md'] : undefined,
      });
      const decoded = codec.decodeSignalCommit(
        { sha: sig.commitSha, subject: encoded.subject, body: encoded.body, committedAt: sig.createdAt },
        { branch: sig.branch, allowedAgents: ['claude', 'codex', 'antigravity'] },
      );
      assert.equal(decoded.signal.kind, sig.kind);
      assert.equal(decoded.signal.round, sig.round ?? null);
      assert.equal(decoded.signal.syncAction, sig.syncAction ?? null);
      assert.equal(decoded.signal.objectFormat, objectFormat);
      assert.equal(decoded.signal.readySha, sig.readySha ?? null);
      assert.equal(decoded.signal.baseSha, sig.baseSha ?? null);
      assert.equal(decoded.signal.reviewerAgent, sig.reviewerAgent ?? null);
      assert.equal(decoded.signal.mergeDirective, sig.mergeDirective ?? null);
      assert.equal(decoded.signal.deployDirective, sig.deployDirective ?? null);

      // Legacy parseBranchSignal interop (skip standalone MINOR_FIX since legacy reader requires a PASS parent).
      if (!(sig.kind === 'MINOR_FIX' && !sig.readySha)) {
        const commits = [{ sha: sig.commitSha, subject: encoded.subject, body: encoded.body, committedAt: sig.createdAt }];
        if (sig.kind === 'MINOR_FIX') {
          const passEnc = codec.encodeSignalCommit(valid.passSignalSquash);
          commits.push({ sha: valid.passSignalSquash.commitSha, subject: passEnc.subject, body: passEnc.body, committedAt: ts });
        }
        const legacy = parseBranchSignal(commits);
        assert.ok(legacy, `legacy parseBranchSignal failed for ${encoded.subject}`);
      }
    }

    // Offset timestamp normalization (+02:00 -> UTC).
    const decodedOffset = codec.decodeSignalCommit(
      {
        sha: oids.ready,
        subject: '[BUILD:READY:1] Offset test',
        body: '',
        committedAt: '2026-12-28T11:30:00+02:00',
      },
      { branch },
    );
    assert.equal(decodedOffset.signal.createdAt, '2026-12-28T09:30:00Z');
  });

  test(`rejects forged body markers, [7-N5] lax directives, mismatched bindings, and stale/contradictory sequences (${objectFormat})`, () => {
    const oids = SAMPLE_OIDS[objectFormat];
    const otherFmt = objectFormat === 'sha256' ? 'sha1' : 'sha256';
    const ts = '2026-12-28T09:00:00Z';
    const branch = 'feat/plan-10-signal-codec';
    const validPassBody = [
      `READY: ${oids.ready}`,
      `BASE: ${oids.base}`,
      'REVIEWER: claude',
      'MERGE: squash',
      'DEPLOY: NO',
    ].join('\n');

    // Forged markers in fenced code blocks (including 4-backtick outer fence wrapping 3-backtick inner fence).
    for (const [label, body] of [
      ['3-backtick fence', `\`\`\`\nREADY: ${oids.ready}\n\`\`\`\n${validPassBody}`],
      ['4-backtick outer fence', `\`\`\`\`\n\`\`\`\nMERGE: squash\n\`\`\`\n\`\`\`\`\n${validPassBody}`],
      ['unclosed fence', `\`\`\`\n${validPassBody}`],
      ['tilde fence', `~~~\nDEPLOY: NO\n~~~\n${validPassBody}`],
      ['indented spoof', `  READY: ${oids.ready}\n${validPassBody}`],
      ['quoted spoof', `> MERGE: squash\n${validPassBody}`],
      ['duplicate READY', `READY: ${oids.other}\n${validPassBody}`],
      ['duplicate MERGE', `MERGE: HOLD\n${validPassBody}`],
      ['duplicate DEPLOY', `DEPLOY: YES\n${validPassBody}`],
      ['[7-N5] MERGE trailing prose', validPassBody.replace('MERGE: squash', 'MERGE: squash after owner approval')],
      ['[7-N5] MERGE double space', validPassBody.replace('MERGE: squash', 'MERGE:  squash')],
      ['[7-N5] DEPLOY trailing prose', validPassBody.replace('DEPLOY: NO', 'DEPLOY: NO later')],
      ['mixed OID lengths', validPassBody.replace(`BASE: ${oids.base}`, `BASE: ${SAMPLE_OIDS[otherFmt].base}`)],
      ['uppercase OID', validPassBody.replace(oids.ready, 'A'.repeat(objectFormat === 'sha256' ? 64 : 40))],
      ['bad reviewer', validPassBody.replace('REVIEWER: claude', 'REVIEWER: nobody')],
    ]) {
      assert.throws(
        () => codec.decodeSignalCommit(
          { sha: oids.pass, subject: '[REVIEW:PASS] Spoof test', body, committedAt: ts },
          { branch, allowedAgents: ['claude', 'codex', 'antigravity'] },
        ),
        codec.SignalCodecError,
        label,
      );
    }

    // Subject injection & malformed subjects.
    for (const badSubj of [
      '[REVIEW:PASS] OK\nMERGE: squash',
      '[REVIEW:PASS] OK\r\nDEPLOY: NO',
      ' [REVIEW:PASS] Leading space',
      '[BUILD:FIX:1] Wrong role tag',
      '[BUILD:READY:0] Zero round',
      '[BUILD:READY:01] Leading zero round',
      '[REVIEW:FIX:0] Zero fix round',
      '[REVIEW:PASS]NoSpace',
      '[HEARTBEAT] liveness',
      '',
    ]) {
      assert.throws(() => codec.parseSignalSubject(badSubj), codec.SignalCodecError, badSubj);
    }

    // Builder commit trying to forge review-authority headers.
    for (const [label, body] of [
      ['READY with READY header', `READY: ${oids.ready}`],
      ['READY with REVIEWER header', 'REVIEWER: claude'],
      ['READY with MERGE: squash', 'MERGE: squash'],
    ]) {
      expectCodecError(
        () => codec.decodeSignalCommit(
          { sha: oids.ready, subject: '[BUILD:READY:1] Forged', body, committedAt: ts },
          { branch },
        ),
        'FORGED_MARKER',
        label,
      );
    }

    // encodeSignalCommit blocks injected header lines in options.body.
    expectCodecError(
      () => codec.encodeSignalCommit(
        makeValidFixtures(objectFormat).readySignal,
        { body: 'MERGE: squash' },
      ),
      'FORGED_MARKER',
      'encodeSignalCommit header injection',
    );

    // Mismatched expectedReadySha / expectedBaseSha / expectedReviewer / parents.
    expectCodecError(
      () => codec.decodeSignalCommit(
        { sha: oids.pass, subject: '[REVIEW:PASS] Stale READY', body: validPassBody, committedAt: ts },
        { branch, expectedReadySha: oids.other },
      ),
      'STALE_SIGNAL',
      'mismatched expectedReadySha',
    );
    expectCodecError(
      () => codec.decodeSignalCommit(
        { sha: oids.pass, subject: '[REVIEW:PASS] Stale BASE', body: validPassBody, committedAt: ts },
        { branch, expectedBaseSha: oids.other },
      ),
      'STALE_SIGNAL',
      'mismatched expectedBaseSha',
    );
    expectCodecError(
      () => codec.decodeSignalCommit(
        { sha: oids.pass, subject: '[REVIEW:PASS] Wrong reviewer', body: validPassBody, committedAt: ts },
        { branch, expectedReviewer: 'codex' },
      ),
      'INVALID_BINDING',
      'mismatched expectedReviewer',
    );
    expectCodecError(
      () => codec.decodeSignalCommit(
        { sha: oids.pass, subject: '[REVIEW:PASS] Wrong parent', body: validPassBody, committedAt: ts, parents: [oids.other] },
        { branch },
      ),
      'INVALID_BINDING',
      'mismatched parent commit',
    );

    // Multi-round sequence validation (newest-first).
    const r1 = { sha: oids.builderClaim, subject: '[BUILD:READY:1] Round 1', body: '', committedAt: '2026-12-28T08:00:00Z' };
    const f1 = { sha: oids.reviewerClaim, subject: '[REVIEW:FIX:1] Fix 1', body: '', committedAt: '2026-12-28T08:05:00Z' };
    const hb = { sha: oids.other, subject: '[HEARTBEAT] alive', body: '', committedAt: '2026-12-28T08:06:00Z' };
    const r2 = { sha: oids.ready, subject: '[BUILD:READY:2] Round 2', body: '', committedAt: '2026-12-28T08:10:00Z' };
    const p2 = { sha: oids.pass, subject: '[REVIEW:PASS] Round 2 pass', body: validPassBody, committedAt: '2026-12-28T08:15:00Z' };

    const okSeq = codec.validateSignalSequence([p2, r2, hb, f1, r1], {
      branch,
      allowedAgents: ['claude', 'codex', 'antigravity'],
      expectedBaseSha: oids.base,
    });
    assert.equal(okSeq.ok, true);
    assert.equal(okSeq.latestRound, 2);
    assert.equal(okSeq.latestReadySha, oids.ready);

    // Branch signal decoder skips [HEARTBEAT]/[PING] and preserves MINOR_FIX vs PASS separation.
    const minorCommit = { sha: oids.other, subject: '[BUILD:MINOR_FIX] Doc tweak', body: '', committedAt: '2026-12-28T08:20:00Z' };
    const decodedStacked = codec.decodeBranchSignal([hb, minorCommit, p2, r2], { branch });
    assert.equal(decodedStacked.signal.kind, 'MINOR_FIX');
    assert.equal(decodedStacked.signal.readySha, oids.ready);
    assert.equal(decodedStacked.meta.inheritedFromPass, true);

    const decodedStandalone = codec.decodeBranchSignal([minorCommit, r2], { branch });
    assert.equal(decodedStandalone.signal.kind, 'MINOR_FIX');
    assert.equal(decodedStandalone.signal.readySha, null);
    assert.equal(decodedStandalone.meta.minimal, true);

    expectCodecError(
      () => codec.decodeBranchSignal([minorCommit, r2], { branch, allowStandaloneMinorFix: false }),
      'INVALID_BINDING',
      'disallow standalone MINOR_FIX',
    );

    // Contradictory / stale sequences fail closed.
    expectCodecError(
      () => codec.validateSignalSequence([{ ...r1, round: 1, sha: oids.other }, r1], { branch }),
      'CONTRADICTORY_SIGNAL',
      'duplicate READY round',
    );
    expectCodecError(
      () => codec.validateSignalSequence([{ sha: oids.ready, subject: '[BUILD:READY:3] Skip', body: '', committedAt: ts }, r1], { branch }),
      'INVALID_FORMAT',
      'skipped round',
    );
    expectCodecError(
      () => codec.validateSignalSequence([{ sha: oids.pass, subject: '[REVIEW:FIX:2] Wrong round', body: '', committedAt: ts }, r1], { branch }),
      'CONTRADICTORY_SIGNAL',
      'FIX round mismatch',
    );
    expectCodecError(
      () => codec.validateSignalSequence([p2, r2, r1], { branch, amendHeadSha: oids.pass }),
      'STALE_SIGNAL',
      'PASS predating amendHeadSha',
    );

    // CLI parse-pass and parse-directives agree with library API and fail closed on invalid input.
    const passCli = runCodecCli(['parse-pass', '--agents', 'claude|codex|antigravity', '--format', 'shell'], validPassBody);
    assert.equal(passCli.status, 0, passCli.stderr);
    assert.equal(passCli.stdout.trim(), `${oids.ready} ${oids.base} claude`);

    const dirCli = runCodecCli(['parse-directives', '--require-squash', '--require-deploy-no', '--format', 'shell'], validPassBody);
    assert.equal(dirCli.status, 0, dirCli.stderr);
    assert.match(dirCli.stdout, /MERGE=squash/);
    assert.match(dirCli.stdout, /DEPLOY=NO/);

    const badDirCli = runCodecCli(
      ['parse-directives', '--require-squash', '--require-deploy-no'],
      validPassBody.replace('MERGE: squash', 'MERGE: squash extra'),
    );
    assert.equal(badDirCli.status, 1);
  });

  test(`two-client disposable repo end-to-end exercises trusted base-ref handshake codec, forged marker rejection, and tamper isolation (${objectFormat})`, (t) => {
    const f = createFixtureRepo(t, { objectFormat });
    const fakeGh = createFakeGh(t, `
      case "$1:$2" in
        pr:list) echo "7" ;;
        *) exit 1 ;;
      esac
    `);
    bindGitHubOrigin(f.work, f.remote);
    bindGitHubOrigin(f.reviewer, f.remote);

    const branch = 'feat/plan-1-codec-drill';
    const cid = runHs(f.work, ['claim-id', 'Codec drill'], { HS_AGENT: 'codex' });
    assert.equal(cid.status, 0, cid.stderr || cid.stdout);
    const orderFile = writeTmp(f.root, 'order-1.md', makeOrderText({
      id: '1',
      title: 'Codec drill',
      branch,
      writeScope: 'src/server/content/item.mjs',
      mergePolicy: 'AUTO_AFTER_PASS',
      risk: 'R1',
      workflow: 'CROSS',
    }));

    const postRes = runHs(f.work, ['order-post', orderFile], { HS_AGENT: 'codex' });
    assert.equal(postRes.status, 0, postRes.stderr || postRes.stdout);
    const bTake = runHs(f.work, ['order-take', 'builder', 'antigravity', '1'], { HS_AGENT: 'antigravity', HS_ROLE: 'builder' });
    assert.equal(bTake.status, 0, bTake.stderr || bTake.stdout);
    const bClaim = parseClaimToken(bTake.stdout, 'builder');
    assert.equal(runHs(f.work, ['order-start', 'builder', '1', bClaim], { HS_AGENT: 'antigravity', HS_ROLE: 'builder' }).status, 0);

    const rTake = runHs(f.reviewer, ['order-take', 'reviewer', 'claude', '1'], { HS_AGENT: 'claude', HS_ROLE: 'reviewer' });
    assert.equal(rTake.status, 0, rTake.stderr || rTake.stdout);
    const rClaim = parseClaimToken(rTake.stdout, 'reviewer');
    assert.equal(runHs(f.reviewer, ['order-start', 'reviewer', '1', rClaim], { HS_AGENT: 'claude', HS_ROLE: 'reviewer' }).status, 0);

    // Round 1: Builder pushes READY:1, Reviewer pushes minimal FIX:1 (Option B).
    assert.equal(runHs(f.work, ['init-builder', 'main', branch], { HS_AGENT: 'antigravity', HS_CLAIM: bClaim }).status, 0);
    fs.appendFileSync(path.join(f.work, 'src/server/content/item.mjs'), '// r1\n');
    const r1Res = runHs(f.work, ['push-ready', branch, '1', 'Round 1 impl'], { HS_AGENT: 'antigravity', HS_CLAIM: bClaim });
    assert.equal(r1Res.status, 0, r1Res.stderr || r1Res.stdout);
    const r1Sha = git(f.work, 'rev-parse', 'HEAD');

    assert.equal(runHs(f.reviewer, ['init-reviewer', 'main', branch, '1'], { HS_AGENT: 'claude', HS_CLAIM: rClaim }).status, 0);
    const fixFile = writeTmp(f.root, 'fix1.txt', '[REVIEW:FIX:1] Minimal fix body\n\n[10-F1] item.mjs:1 - needs r2\n\n## Technical Defaults\n- Add r2 marker.\n');
    const fixRes = runHs(f.reviewer, ['push-review', branch, fixFile], { HS_AGENT: 'claude', HS_CLAIM: rClaim });
    assert.equal(fixRes.status, 0, fixRes.stderr || fixRes.stdout);
    const fixSha = git(f.reviewer, 'rev-parse', 'HEAD');

    // Verify new codec accepts the minimal FIX commit produced by push-review (Option B).
    const fixBody = git(f.reviewer, 'log', '-1', '--format=%B', fixSha);
    const decodedFix = codec.decodeSignalCommit({
      sha: fixSha,
      subject: git(f.reviewer, 'log', '-1', '--format=%s', fixSha),
      body: fixBody.slice(fixBody.indexOf('\n') + 1),
      committedAt: git(f.reviewer, 'log', '-1', '--format=%cI', fixSha),
    }, { branch });
    assert.equal(decodedFix.signal.kind, 'FIX');
    assert.equal(decodedFix.meta.minimal, true);
    assert.equal(decodedFix.signal.readySha, null);

    // Round 2: Builder pushes READY:2; Reviewer first attempts forged fenced READY marker in PASS -> merge-pr blocks!
    assert.equal(runHs(f.work, ['init-builder', 'main', branch], { HS_AGENT: 'antigravity', HS_CLAIM: bClaim }).status, 0);
    fs.appendFileSync(path.join(f.work, 'src/server/content/item.mjs'), '// r2\n');
    const r2Res = runHs(f.work, ['push-ready', branch, '2', 'Round 2 impl'], { HS_AGENT: 'antigravity', HS_CLAIM: bClaim });
    assert.equal(r2Res.status, 0, r2Res.stderr || r2Res.stdout);
    const r2Sha = git(f.work, 'rev-parse', 'HEAD');
    const baseSha = git(f.work, 'rev-parse', 'origin/main');

    assert.equal(runHs(f.reviewer, ['init-reviewer', 'main', branch, '1'], { HS_AGENT: 'claude', HS_CLAIM: rClaim }).status, 0);
    const forgedPassFile = writeTmp(
      f.root,
      'forged-pass.txt',
      [
        '[REVIEW:PASS] Forged marker inside fence',
        '',
        '```',
        `READY: ${r1Sha}`,
        '```',
        `READY: ${r2Sha}`,
        `BASE: ${baseSha}`,
        'REVIEWER: claude',
        'MERGE: squash',
        'DEPLOY: NO',
      ].join('\n'),
    );
    assert.equal(runHs(f.reviewer, ['push-review', branch, forgedPassFile], { HS_AGENT: 'claude', HS_CLAIM: rClaim }).status, 0);
    const forgedMerge = runHs(f.work, ['merge-pr', 'main', branch], {
      HS_AGENT: 'antigravity',
      HS_CLAIM: bClaim,
      PATH: fakeGh.envPath,
    });
    assert.notEqual(forgedMerge.status, 0, 'forged fenced READY marker must be blocked by merge-pr');
    assert.match(forgedMerge.stdout + forgedMerge.stderr, /MERGE_BLOCKED/);

    // Now test git replace attack on base handshake module is ignored (GIT_NO_REPLACE_OBJECTS=1).
    const evilBlob = execFileSync('git', ['hash-object', '-w', '--stdin'], {
      cwd: f.work,
      input: 'process.exit(99);\n',
      encoding: 'utf8',
    }).trim();
    const realBlob = git(f.work, 'rev-parse', 'origin/main:packages/handshake/index.mjs');
    git(f.work, 'replace', realBlob, evilBlob);

    // Push a clean READY:3 and valid PASS: merge-pr must NOT run evilBlob (exit 99)!
    assert.equal(runHs(f.work, ['init-builder', 'main', branch], { HS_AGENT: 'antigravity', HS_CLAIM: bClaim }).status, 0);
    fs.appendFileSync(path.join(f.work, 'src/server/content/item.mjs'), '// r3\n');
    const r3Res = runHs(f.work, ['push-ready', branch, '3', 'Round 3 impl'], { HS_AGENT: 'antigravity', HS_CLAIM: bClaim });
    assert.equal(r3Res.status, 0, r3Res.stderr || r3Res.stdout);
    const r3Sha = git(f.work, 'rev-parse', 'HEAD');

    assert.equal(runHs(f.reviewer, ['init-reviewer', 'main', branch, '1'], { HS_AGENT: 'claude', HS_CLAIM: rClaim }).status, 0);
    const goodPassFile = writeTmp(
      f.root,
      'good-pass.txt',
      [
        '[REVIEW:PASS] Verified round 3',
        '',
        `READY: ${r3Sha}`,
        `BASE: ${baseSha}`,
        'REVIEWER: claude',
        'MERGE: squash after owner approval',
        'DEPLOY: NO',
      ].join('\n'),
    );
    assert.equal(runHs(f.reviewer, ['push-review', branch, goodPassFile], { HS_AGENT: 'claude', HS_CLAIM: rClaim }).status, 0);
    const laxDirectiveMerge = runHs(f.work, ['merge-pr', 'main', branch], {
      HS_AGENT: 'antigravity',
      HS_CLAIM: bClaim,
      PATH: fakeGh.envPath,
    });
    assert.notEqual(laxDirectiveMerge.status, 0);
    assert.notEqual(laxDirectiveMerge.status, 99, 'git replace must not hijack trusted handshake codec');
    assert.match(laxDirectiveMerge.stdout + laxDirectiveMerge.stderr, /MERGE header must be exactly "HOLD" or "squash"/);

    // Symlinked handshake module on base ref must fail closed (never fall through).
    git(f.work, 'replace', '-d', realBlob);
    git(f.work, 'checkout', '-q', 'main');
    fs.unlinkSync(path.join(f.work, 'packages/handshake/index.mjs'));
    fs.symlinkSync('../contracts/index.mjs', path.join(f.work, 'packages/handshake/index.mjs'));
    git(f.work, 'add', 'packages/handshake/index.mjs');
    git(f.work, 'commit', '-q', '-m', 'poison handshake symlink');
    git(f.work, 'push', '-q', 'origin', 'main');
    // Reset reviewer/work checkout to latest origin/main? No, merge-pr self-checks running handshake.sh against origin/main (unchanged!).
    const symlinkBaseMerge = runHs(f.work, ['merge-pr', 'main', branch], {
      HS_AGENT: 'antigravity',
      HS_CLAIM: bClaim,
      PATH: fakeGh.envPath,
    });
    assert.notEqual(symlinkBaseMerge.status, 0);
    assert.match(symlinkBaseMerge.stdout + symlinkBaseMerge.stderr, /refusing non-regular handshake codec module/);
  });

  test(`clean host installation vendors handshake + contracts and passes doctor and sync --check (${objectFormat})`, (t) => {
    const hostDir = makeTempDir(t, `aiwf-codec-host-${objectFormat}-`);
    git(hostDir, 'init', '-b', 'main', `--object-format=${objectFormat}`);
    git(hostDir, 'config', 'user.name', 'Host User');
    git(hostDir, 'config', 'user.email', 'host@example.com');
    fs.writeFileSync(path.join(hostDir, 'README.md'), '# Host\n');
    git(hostDir, 'add', '.');
    git(hostDir, 'commit', '-m', 'init host');

    const initRes = spawnSync(process.execPath, [CLI_PATH, 'init', '--cwd', hostDir, '--source', REPO_ROOT], { encoding: 'utf8' });
    assert.equal(initRes.status, 0, initRes.stderr || initRes.stdout);
    for (const rel of ['scripts/collab/contracts/index.mjs', 'scripts/collab/handshake/index.mjs', 'scripts/collab/verification/index.mjs']) {
      const st = fs.lstatSync(path.join(hostDir, rel));
      assert.equal(st.isSymbolicLink(), false, rel);
      assert.equal(st.isFile(), true, rel);
    }
    const docRes = spawnSync(process.execPath, [CLI_PATH, 'doctor', '--cwd', hostDir], { encoding: 'utf8' });
    assert.equal(docRes.status, 0, docRes.stderr || docRes.stdout);
    const checkRes = spawnSync(process.execPath, [CLI_PATH, 'sync', '--cwd', hostDir, '--source', REPO_ROOT, '--check'], { encoding: 'utf8' });
    assert.equal(checkRes.status, 0, checkRes.stderr || checkRes.stdout);
  });
}
