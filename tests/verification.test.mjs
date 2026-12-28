import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  assertEvidenceNotStale,
  canAuthorizeMerge,
  validateVerificationEvidence,
} from '../packages/contracts/index.mjs';
import {
  LOCAL_MANIFEST_RELPATH,
  listModules,
  resolveTrustedModuleFile,
} from '../packages/registry/index.mjs';
import {
  VERIFICATION_MODULE_VERSION,
  VERIFICATION_PLAN_SCHEMA,
  VerificationError,
  branchForbidsBuildSkip,
  computePolicyDigest,
  isValidBranchName,
  normalizeVerificationEvidence,
  planVerification,
  validateVerificationPlan,
  verifyEvidenceBinding,
} from '../packages/verification/index.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CLI_PATH = path.join(REPO_ROOT, 'bin/cli.mjs');
const VER_MODULE_PATH = path.join(REPO_ROOT, 'packages/verification/index.mjs');

const SHA1_BASE = '1'.repeat(40);
const SHA1_CAND = '2'.repeat(40);
const SHA1_ALT = '3'.repeat(40);
const SHA1_RT = '4'.repeat(40);

const SHA256_BASE = 'a'.repeat(64);
const SHA256_CAND = 'b'.repeat(64);
const SHA256_ALT = 'c'.repeat(64);
const SHA256_RT = 'd'.repeat(64);

const BASE_POLICY = Object.freeze({
  defaultBranch: 'main',
  releaseBranch: 'prod',
  localGateCommand: 'npm run verify',
  buildCommand: 'npm run build',
  docsOnly: ['README.md', 'docs/**/*.md'],
});

const RECORDED_AT = '2026-12-27T12:00:00Z';
const EXPIRES_AT = '2026-12-27T13:00:00Z';
const NOW_OK = '2026-12-27T12:30:00Z';
const NOW_EXPIRED = '2026-12-27T14:00:00Z';

function makeTempDir(t, prefix = 'ai-wf-ver-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function git(cwd, ...args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
}

function assertVerErr(fn, expectedCode) {
  assert.throws(fn, (err) => {
    assert.ok(err instanceof VerificationError, `Expected VerificationError, got ${err}`);
    assert.equal(err.code, expectedCode, `Expected code ${expectedCode}, got ${err.code}: ${err.message}`);
    return true;
  });
}

function makePlanInput(fmt, overrides = {}) {
  const baseCommit = fmt === 'sha256' ? SHA256_BASE : SHA1_BASE;
  const candidateCommit = fmt === 'sha256' ? SHA256_CAND : SHA1_CAND;
  return {
    baseCommit,
    candidateCommit,
    policy: BASE_POLICY,
    testAll: false,
    currentBranch: 'feat/docs-update',
    candidateBranch: 'feat/docs-update',
    mergeHeadCommit: null,
    originCandidateCommit: null,
    hasUntrackedFiles: false,
    hasUncommittedChanges: false,
    diffAvailable: true,
    changedFiles: [{ status: 'M', path: 'README.md', docsOnly: true }],
    ...overrides,
  };
}

function runVerifierCli(args, inputObj = null) {
  return spawnSync(process.execPath, [VER_MODULE_PATH, ...args], {
    input: inputObj === null ? undefined : JSON.stringify(inputObj),
    encoding: 'utf8',
  });
}

test('verification module keeps strict dependency boundary and is registered in manifest.json', () => {
  const src = fs.readFileSync(VER_MODULE_PATH, 'utf8');
  const imports = [...src.matchAll(/^\s*import\s+(?:[^'"]+\s+from\s+)?['"]([^'"]+)['"]/gm)].map((m) => m[1]);
  assert.deepEqual(
    [...imports].sort(),
    ['../contracts/index.mjs', 'node:crypto', 'node:fs', 'node:url'],
  );
  assert.doesNotMatch(src, /node:child_process|child_process|\beval\s*\(|new\s+Function|import\s*\(/);
  assert.equal(VERIFICATION_MODULE_VERSION, '1.0.0');

  const listed = listModules({ cwd: REPO_ROOT, layout: 'local', verifyFiles: true });
  assert.equal(listed.ok, true, listed.problems.map((p) => `${p.code}: ${p.message}`).join('\n'));
  assert.equal(listed.manifestPath, LOCAL_MANIFEST_RELPATH);
  assert.ok(listed.loadOrder.includes('verification'));
  const verMod = listed.modules.find((m) => m.name === 'verification');
  assert.ok(verMod);
  assert.equal(verMod.verified, true);
  assert.equal(verMod.entrypoint, 'packages/verification/index.mjs');
  const resolved = resolveTrustedModuleFile({
    rootDir: REPO_ROOT,
    manifest: listed.manifest,
    moduleName: 'verification',
    layout: 'local',
  });
  assert.equal(resolved.verified, true);
  assert.equal(resolved.relativePath, 'packages/verification/index.mjs');
});

for (const fmt of ['sha1', 'sha256']) {
  const baseCommit = fmt === 'sha256' ? SHA256_BASE : SHA1_BASE;
  const candidateCommit = fmt === 'sha256' ? SHA256_CAND : SHA1_CAND;
  const altCommit = fmt === 'sha256' ? SHA256_ALT : SHA1_ALT;
  const runtimeCommit = fmt === 'sha256' ? SHA256_RT : SHA1_RT;

  test(`planVerification evaluates docs-only, hotfix, full suite, and fail-closed branches (${fmt})`, () => {
    // Ordinary docs-only skips build.
    const docsPlan = planVerification(makePlanInput(fmt));
    assert.equal(docsPlan.schema, VERIFICATION_PLAN_SCHEMA);
    assert.equal(docsPlan.objectFormat, fmt);
    assert.equal(docsPlan.suite, 'standard');
    assert.equal(docsPlan.runBuild, false);
    assert.equal(docsPlan.buildReason, 'docs-only');
    assert.equal(docsPlan.steps.length, 2);
    assert.equal(docsPlan.steps[0].name, 'local_gate');
    assert.equal(docsPlan.steps[0].run, true);
    assert.equal(docsPlan.steps[1].name, 'build');
    assert.equal(docsPlan.steps[1].run, false);
    assert.equal(docsPlan.steps[1].skipReason, 'docs-only');
    assert.deepEqual(validateVerificationPlan(docsPlan), docsPlan);

    // Policy digest is order-insensitive for docsOnly globs and key order.
    const reorderedPolicy = {
      docsOnly: ['docs/**/*.md', 'README.md'],
      buildCommand: BASE_POLICY.buildCommand,
      localGateCommand: BASE_POLICY.localGateCommand,
      releaseBranch: BASE_POLICY.releaseBranch,
      defaultBranch: BASE_POLICY.defaultBranch,
    };
    assert.equal(computePolicyDigest(reorderedPolicy), docsPlan.policyDigest);

    // Full suite always runs build.
    const fullPlan = planVerification(makePlanInput(fmt, { testAll: true }));
    assert.equal(fullPlan.suite, 'full');
    assert.equal(fullPlan.runBuild, true);
    assert.equal(fullPlan.buildReason, 'full-suite');
    assert.equal(fullPlan.steps[1].required, true);

    // Hotfix and release branches always run build.
    for (const br of ['hotfix/docs-fix', 'refs/heads/hotfix/x', 'origin/hotfix/y', 'prod', 'refs/heads/prod']) {
      assert.equal(branchForbidsBuildSkip(br, 'prod'), true, br);
    }
    assert.equal(branchForbidsBuildSkip('feat/docs-update', 'prod'), false);
    assert.equal(isValidBranchName('feat/docs-update'), true);
    assert.equal(isValidBranchName('refs/heads/feat/x'), false);
    assert.equal(isValidBranchName('-bad'), false);

    const hotfixPlan = planVerification(makePlanInput(fmt, {
      currentBranch: 'hotfix/urgent-doc',
      candidateBranch: 'hotfix/urgent-doc',
    }));
    assert.equal(hotfixPlan.runBuild, true);
    assert.equal(hotfixPlan.buildReason, 'protected-or-invalid-branch');

    const releasePlan = planVerification(makePlanInput(fmt, {
      currentBranch: 'prod',
      candidateBranch: 'prod',
    }));
    assert.equal(releasePlan.runBuild, true);
    assert.equal(releasePlan.buildReason, 'protected-or-invalid-branch');

    // Detached trial merge: valid matching candidate skips build; missing/spoofed/hotfix runs build.
    const trialOk = planVerification(makePlanInput(fmt, {
      currentBranch: '',
      candidateBranch: 'feat/docs-only',
      mergeHeadCommit: candidateCommit,
      originCandidateCommit: candidateCommit,
    }));
    assert.equal(trialOk.runBuild, false);
    assert.equal(trialOk.buildReason, 'docs-only');

    const trialHotfix = planVerification(makePlanInput(fmt, {
      currentBranch: '',
      candidateBranch: 'hotfix/docs-fix',
      mergeHeadCommit: candidateCommit,
      originCandidateCommit: candidateCommit,
    }));
    assert.equal(trialHotfix.runBuild, true);
    assert.equal(trialHotfix.buildReason, 'missing-or-protected-candidate');

    const trialMismatchOid = planVerification(makePlanInput(fmt, {
      currentBranch: '',
      candidateBranch: 'feat/docs-only',
      mergeHeadCommit: candidateCommit,
      originCandidateCommit: altCommit,
    }));
    assert.equal(trialMismatchOid.runBuild, true);
    assert.equal(trialMismatchOid.buildReason, 'candidate-oid-mismatch');

    // Detached HEAD without mergeHead fails closed.
    const detachedPlan = planVerification(makePlanInput(fmt, { currentBranch: '', candidateBranch: '' }));
    assert.equal(detachedPlan.runBuild, true);
    assert.equal(detachedPlan.buildReason, 'detached-head-unverified');

    // Dirty/untracked worktree, empty diff, non-additive change, and non-docs change all run build.
    assert.equal(planVerification(makePlanInput(fmt, { hasUntrackedFiles: true })).buildReason, 'untracked-files');
    assert.equal(planVerification(makePlanInput(fmt, { hasUncommittedChanges: true })).buildReason, 'dirty-worktree');
    assert.equal(planVerification(makePlanInput(fmt, { hasUntrackedFiles: undefined })).buildReason, 'untracked-files');
    assert.equal(planVerification(makePlanInput(fmt, { changedFiles: [], diffAvailable: false })).buildReason, 'empty-or-unavailable-diff');
    assert.equal(planVerification(makePlanInput(fmt, {
      changedFiles: [{ status: 'D', path: 'README.md', docsOnly: true }],
    })).buildReason, 'non-additive-change');
    assert.equal(planVerification(makePlanInput(fmt, {
      changedFiles: [{ status: 'M', path: 'src/app.mjs', docsOnly: false }],
    })).buildReason, 'non-docs-change');

    // No build configured.
    const noBuild = planVerification(makePlanInput(fmt, {
      policy: { ...BASE_POLICY, buildCommand: null },
    }));
    assert.equal(noBuild.runBuild, false);
    assert.equal(noBuild.buildReason, 'no-build-configured');
    assert.equal(noBuild.steps.length, 1);

    // Tampered plan fields and planDigest fail closed.
    assertVerErr(() => validateVerificationPlan({ ...docsPlan, runBuild: true }), 'INVALID_STATUS');
    assertVerErr(() => validateVerificationPlan({ ...docsPlan, planDigest: '0'.repeat(64) }), 'INVALID_BINDING');
    assertVerErr(() => validateVerificationPlan({ ...docsPlan, version: '2.0.0' }), 'UNKNOWN_MAJOR_VERSION');

    // Mixed SHA-1 / SHA-256 fails closed.
    const wrongFmt = fmt === 'sha256' ? SHA1_CAND : SHA256_CAND;
    assertVerErr(() => planVerification(makePlanInput(fmt, { candidateCommit: wrongFmt })), 'INVALID_BINDING');
  });

  test(`normalizeVerificationEvidence and verifyEvidenceBinding enforce bindings and reject replay (${fmt})`, () => {
    const docsPlan = planVerification(makePlanInput(fmt));
    const ev = normalizeVerificationEvidence({
      plan: docsPlan,
      checks: [
        { name: 'local_gate', command: BASE_POLICY.localGateCommand, status: 'pass', exitCode: 0 },
        { name: 'build', command: BASE_POLICY.buildCommand, status: 'skipped', exitCode: null, skipReason: 'docs-only' },
      ],
      runtimeCommit,
      isolatedEnv: true,
      recordedAt: RECORDED_AT,
      expiresAt: EXPIRES_AT,
    });

    // Compatible directly with packages/contracts v1 validators.
    const contractEv = validateVerificationEvidence(ev);
    assert.equal(contractEv.verdict, 'tests-only');
    assert.equal(contractEv.authorizesMerge, false);
    assertEvidenceNotStale(ev, { expectedBaseCommit: baseCommit, expectedCandidateCommit: candidateCommit, now: NOW_OK });

    // Verified against exact bindings.
    const verified = verifyEvidenceBinding(ev, {
      expectedBaseCommit: baseCommit,
      expectedCandidateCommit: candidateCommit,
      expectedRuntimeCommit: runtimeCommit,
      expectedPolicyDigest: docsPlan.policyDigest,
      expectedPlanDigest: docsPlan.planDigest,
      expectedLocalGateCommand: BASE_POLICY.localGateCommand,
      expectedChecks: ['local_gate', 'build'],
      now: NOW_OK,
    });
    assert.equal(verified.ok, true);

    // Works with canAuthorizeMerge() preconditions (still refuses R3/HUMAN_APPROVAL/self-reported).
    const orderBase = {
      schema: 'ai-workflow.order-snapshot',
      version: '1.0.0',
      ledgerTipSha: baseCommit,
      id: '10',
      title: 'Docs update',
      base: 'main',
      branch: 'feat/docs-update',
      state: 'CLAIMED',
      priority: 'P2',
      risk: 'R1',
      workflow: 'CROSS',
      mergePolicy: 'AUTO_AFTER_PASS',
      builderAgent: 'antigravity',
      builderStatus: 'STARTED',
      builderClaim: baseCommit,
      reviewerAgent: 'claude',
      reviewerStatus: 'STARTED',
      reviewerClaim: altCommit,
      after: [],
      writeScope: ['README.md'],
      capturedAt: RECORDED_AT,
    };
    const passSignal = {
      schema: 'ai-workflow.handshake-signal',
      version: '1.0.0',
      kind: 'PASS',
      syncAction: null,
      round: null,
      branch: 'feat/docs-update',
      commitSha: candidateCommit,
      readySha: candidateCommit,
      baseSha: baseCommit,
      reviewerAgent: 'claude',
      mergeDirective: 'squash',
      deployDirective: 'NO',
      summary: 'Looks good',
      source: 'commit',
      createdAt: RECORDED_AT,
    };
    assert.equal(
      canAuthorizeMerge({
        order: orderBase,
        signal: passSignal,
        evidence: ev,
        expectedBaseCommit: baseCommit,
        expectedCandidateCommit: candidateCommit,
        expectedRuntimeCommit: runtimeCommit,
        now: NOW_OK,
      }).authorized,
      true,
    );

    // Reject replay against changed base, candidate, runtime, policy, plan, command, or expired timestamp.
    const expBase = {
      expectedBaseCommit: baseCommit,
      expectedCandidateCommit: candidateCommit,
      expectedRuntimeCommit: runtimeCommit,
      expectedPolicyDigest: docsPlan.policyDigest,
      expectedPlanDigest: docsPlan.planDigest,
      expectedLocalGateCommand: BASE_POLICY.localGateCommand,
      expectedChecks: ['local_gate', 'build'],
      now: NOW_OK,
    };
    assertVerErr(() => verifyEvidenceBinding(ev, { ...expBase, expectedBaseCommit: altCommit }), 'STALE_EVIDENCE');
    assertVerErr(() => verifyEvidenceBinding(ev, { ...expBase, expectedCandidateCommit: altCommit }), 'STALE_EVIDENCE');
    assertVerErr(() => verifyEvidenceBinding(ev, { ...expBase, expectedRuntimeCommit: altCommit }), 'INVALID_BINDING');
    assertVerErr(() => verifyEvidenceBinding(ev, { ...expBase, expectedPolicyDigest: 'f'.repeat(64) }), 'INVALID_BINDING');
    assertVerErr(() => verifyEvidenceBinding(ev, { ...expBase, expectedPlanDigest: 'e'.repeat(64) }), 'INVALID_BINDING');
    assertVerErr(() => verifyEvidenceBinding(ev, { ...expBase, expectedLocalGateCommand: 'echo ok' }), 'INVALID_BINDING');
    assertVerErr(() => verifyEvidenceBinding(ev, { ...expBase, expectedChecks: ['local_gate'] }), 'INVALID_BINDING');
    assertVerErr(() => verifyEvidenceBinding(ev, { ...expBase, now: NOW_EXPIRED }), 'STALE_EVIDENCE');
    assertVerErr(() => verifyEvidenceBinding(ev, { ...expBase, now: '2026-12-27T11:00:00Z' }), 'STALE_EVIDENCE');

    // Tampered payload fails digest check.
    assertVerErr(() => verifyEvidenceBinding({ ...ev, buildReason: 'no-build-configured' }, expBase), 'INVALID_BINDING');

    // Unisolated evidence fails closed.
    const unisoEv = normalizeVerificationEvidence({
      plan: docsPlan,
      checks: [
        { name: 'local_gate', command: BASE_POLICY.localGateCommand, status: 'pass', exitCode: 0 },
        { name: 'build', command: BASE_POLICY.buildCommand, status: 'skipped', exitCode: null, skipReason: 'docs-only' },
      ],
      runtimeCommit,
      isolatedEnv: false,
      recordedAt: RECORDED_AT,
      expiresAt: EXPIRES_AT,
    });
    assertVerErr(() => verifyEvidenceBinding(unisoEv, expBase), 'INVALID_BINDING');

    // Missing, duplicate, extra, wrong-command, and illegally-skipped required checks all fail closed.
    const fullPlan = planVerification(makePlanInput(fmt, { testAll: true }));
    assertVerErr(() => normalizeVerificationEvidence({
      plan: fullPlan,
      checks: [{ name: 'local_gate', command: BASE_POLICY.localGateCommand, status: 'pass', exitCode: 0 }],
      runtimeCommit,
      isolatedEnv: true,
      recordedAt: RECORDED_AT,
    }), 'MISSING_CHECK');
    assertVerErr(() => normalizeVerificationEvidence({
      plan: fullPlan,
      checks: [
        { name: 'local_gate', command: BASE_POLICY.localGateCommand, status: 'pass', exitCode: 0 },
        { name: 'build', command: BASE_POLICY.buildCommand, status: 'skipped', exitCode: null, skipReason: 'docs-only' },
      ],
      runtimeCommit,
      isolatedEnv: true,
      recordedAt: RECORDED_AT,
    }), 'INVALID_STATUS');
    assertVerErr(() => normalizeVerificationEvidence({
      plan: fullPlan,
      checks: [
        { name: 'local_gate', command: 'echo tampered', status: 'pass', exitCode: 0 },
        { name: 'build', command: BASE_POLICY.buildCommand, status: 'pass', exitCode: 0 },
      ],
      runtimeCommit,
      isolatedEnv: true,
      recordedAt: RECORDED_AT,
    }), 'INVALID_BINDING');
    assertVerErr(() => normalizeVerificationEvidence({
      plan: fullPlan,
      checks: [
        { name: 'local_gate', command: BASE_POLICY.localGateCommand, status: 'pass', exitCode: 0 },
        { name: 'build', command: BASE_POLICY.buildCommand, status: 'pass', exitCode: 0 },
        { name: 'extra', command: 'echo x', status: 'pass', exitCode: 0 },
      ],
      runtimeCommit,
      isolatedEnv: true,
      recordedAt: RECORDED_AT,
    }), 'INVALID_BINDING');

    // Failed local_gate permits build to be skipped with skipReason prior-step-failed.
    const gateFailEv = normalizeVerificationEvidence({
      plan: fullPlan,
      checks: [
        { name: 'local_gate', command: BASE_POLICY.localGateCommand, status: 'fail', exitCode: 1 },
        { name: 'build', command: BASE_POLICY.buildCommand, status: 'skipped', exitCode: null, skipReason: 'prior-step-failed' },
      ],
      runtimeCommit,
      isolatedEnv: true,
      recordedAt: RECORDED_AT,
      expiresAt: EXPIRES_AT,
    });
    assert.equal(gateFailEv.status, 'fail');
    assert.equal(gateFailEv.exitCode, 1);
    assert.equal(gateFailEv.authorizesMerge, false);
    assertVerErr(() => verifyEvidenceBinding(gateFailEv, {
      expectedBaseCommit: baseCommit,
      expectedCandidateCommit: candidateCommit,
      expectedRuntimeCommit: runtimeCommit,
      expectedPolicyDigest: fullPlan.policyDigest,
      expectedPlanDigest: fullPlan.planDigest,
      now: NOW_OK,
    }), 'INVALID_STATUS');

    // Contradictory exitCode/status fails closed.
    assertVerErr(() => normalizeVerificationEvidence({
      plan: fullPlan,
      checks: [
        { name: 'local_gate', command: BASE_POLICY.localGateCommand, status: 'pass', exitCode: 2 },
        { name: 'build', command: BASE_POLICY.buildCommand, status: 'pass', exitCode: 0 },
      ],
      runtimeCommit,
      isolatedEnv: true,
      recordedAt: RECORDED_AT,
    }), 'INVALID_STATUS');
  });
}

test('verification CLI supports plan, evidence, and verify-evidence and rejects invalid invocations', () => {
  const planRes = runVerifierCli(['plan', '--format', 'json'], makePlanInput('sha256'));
  assert.equal(planRes.status, 0, planRes.stderr);
  const plan = JSON.parse(planRes.stdout);
  assert.equal(plan.runBuild, false);

  const shellRes = runVerifierCli(['plan', '--format', 'shell'], makePlanInput('sha256'));
  assert.equal(shellRes.status, 0, shellRes.stderr);
  assert.match(shellRes.stdout, /^PLAN_SUITE='standard'$/m);
  assert.match(shellRes.stdout, /^PLAN_RUN_BUILD=0$/m);
  assert.match(shellRes.stdout, /^PLAN_BUILD_REASON='docs-only'$/m);

  const evRes = runVerifierCli(['evidence'], {
    plan,
    checks: [
      { name: 'local_gate', command: BASE_POLICY.localGateCommand, status: 'pass', exitCode: 0 },
      { name: 'build', command: BASE_POLICY.buildCommand, status: 'skipped', exitCode: null, skipReason: 'docs-only' },
    ],
    runtimeCommit: SHA256_RT,
    isolatedEnv: true,
    recordedAt: RECORDED_AT,
    expiresAt: EXPIRES_AT,
  });
  assert.equal(evRes.status, 0, evRes.stderr);
  const evidence = JSON.parse(evRes.stdout);

  const verifyRes = runVerifierCli(['verify-evidence'], {
    evidence,
    expectedBaseCommit: SHA256_BASE,
    expectedCandidateCommit: SHA256_CAND,
    expectedRuntimeCommit: SHA256_RT,
    expectedPolicyDigest: plan.policyDigest,
    expectedPlanDigest: plan.planDigest,
    expectedLocalGateCommand: BASE_POLICY.localGateCommand,
    expectedChecks: ['local_gate', 'build'],
    now: NOW_OK,
  });
  assert.equal(verifyRes.status, 0, verifyRes.stderr);
  assert.equal(JSON.parse(verifyRes.stdout).ok, true);

  // Unknown subcommand, unknown flag, shell format on evidence, and malformed JSON fail closed.
  assert.equal(runVerifierCli(['bogus']).status, 1);
  assert.equal(runVerifierCli(['plan', '--nope']).status, 1);
  assert.equal(runVerifierCli(['evidence', '--format', 'shell'], {}).status, 1);
  assert.equal(spawnSync(process.execPath, [VER_MODULE_PATH, 'plan'], { input: '{bad', encoding: 'utf8' }).status, 1);
});

for (const objectFormat of ['sha1', 'sha256']) {
  test(`installed (vendored) and source layouts produce identical verification plans and evidence (${objectFormat})`, (t) => {
    const tmp = makeTempDir(t, `ai-wf-layout-${objectFormat}-`);
    const remote = path.join(tmp, 'remote.git');
    const sourceRepo = path.join(tmp, 'source-host');
    const installedRepo = path.join(tmp, 'installed-host');

    git(tmp, 'init', '--bare', `--object-format=${objectFormat}`, '-b', 'main', remote);

    // 1. Seed source-layout host repository directly with core/* + packages/*.
    fs.mkdirSync(sourceRepo, { recursive: true });
    git(sourceRepo, 'init', `--object-format=${objectFormat}`, '-b', 'main');
    git(sourceRepo, 'config', 'user.email', 'test@example.com');
    git(sourceRepo, 'config', 'user.name', 'Test User');
    git(sourceRepo, 'remote', 'add', 'origin', remote);

    const cfg = {
      schemaVersion: 1,
      project: { name: 'parity-app', timezone: 'UTC' },
      branches: { default: 'main', release: 'prod', orders: 'work-orders', planIds: 'plan-ids' },
      agents: { allowed: ['claude', 'codex', 'antigravity'] },
      paths: { docsOnly: ['README.md', 'docs/**/*.md'] },
      ci: {
        mode: 'local',
        localGateCommand: 'node -e "const fs=require(\'fs\'); if (!fs.existsSync(\'ok.flag\')) process.exit(1);"',
        buildCommand: 'node -e "console.error(\'BUILD_RAN\'); process.exit(7);"',
        lockfilePath: null,
        installedLockfilePath: null,
      },
    };
    const copyInto = (repo, srcRel, dstRel, exec = false) => {
      const dst = path.join(repo, dstRel);
      fs.mkdirSync(path.dirname(dst), { recursive: true });
      fs.copyFileSync(path.join(REPO_ROOT, srcRel), dst);
      fs.chmodSync(dst, exec ? 0o755 : 0o644);
    };

    copyInto(sourceRepo, 'core/handshake.sh', 'core/handshake.sh', true);
    copyInto(sourceRepo, 'core/verify-local-ci.sh', 'core/verify-local-ci.sh', true);
    copyInto(sourceRepo, 'core/config-loader.mjs', 'core/config-loader.mjs', false);
    copyInto(sourceRepo, 'core/review-carryover.mjs', 'core/review-carryover.mjs', false);
    copyInto(sourceRepo, 'packages/contracts/index.mjs', 'packages/contracts/index.mjs', false);
    copyInto(sourceRepo, 'packages/verification/index.mjs', 'packages/verification/index.mjs', false);
    fs.mkdirSync(path.join(sourceRepo, '.collab'), { recursive: true });
    fs.writeFileSync(path.join(sourceRepo, '.collab/config.json'), JSON.stringify(cfg, null, 2));
    fs.writeFileSync(path.join(sourceRepo, 'README.md'), '# Parity\n');
    fs.writeFileSync(path.join(sourceRepo, 'ok.flag'), 'ok\n');
    git(sourceRepo, 'add', '.');
    git(sourceRepo, 'commit', '-m', 'init source layout');
    git(sourceRepo, 'push', '-u', 'origin', 'main');

    // 2. Seed installed (vendored) layout repository via real `ai-workflow init`.
    const installedRemote = path.join(tmp, 'installed-remote.git');
    git(tmp, 'init', '--bare', `--object-format=${objectFormat}`, '-b', 'main', installedRemote);
    fs.mkdirSync(installedRepo, { recursive: true });
    git(installedRepo, 'init', `--object-format=${objectFormat}`, '-b', 'main');
    git(installedRepo, 'config', 'user.email', 'test@example.com');
    git(installedRepo, 'config', 'user.name', 'Test User');
    git(installedRepo, 'remote', 'add', 'origin', installedRemote);
    fs.writeFileSync(path.join(installedRepo, 'README.md'), '# Parity\n');
    fs.writeFileSync(path.join(installedRepo, 'ok.flag'), 'ok\n');
    const initRes = spawnSync(process.execPath, [CLI_PATH, 'init', '--cwd', installedRepo, '--source', REPO_ROOT], {
      encoding: 'utf8',
    });
    assert.equal(initRes.status, 0, initRes.stderr || initRes.stdout);
    // Use identical policy config across both layouts so policyDigest and planDigest match exactly.
    fs.writeFileSync(path.join(installedRepo, '.collab/config.json'), JSON.stringify(cfg, null, 2));
    git(installedRepo, 'add', '.');
    git(installedRepo, 'commit', '-m', 'init vendored layout');
    git(installedRepo, 'push', '-u', 'origin', 'main');

    const runDirectCi = (repo, branch, extraEnv, evName) => {
      const evPath = path.join(tmp, evName);
      const script = fs.existsSync(path.join(repo, 'scripts/collab/verify-local-ci.sh'))
        ? path.join(repo, 'scripts/collab/verify-local-ci.sh')
        : path.join(repo, 'core/verify-local-ci.sh');
      const env = { ...process.env, HS_EVIDENCE_OUT: evPath, ...extraEnv };
      delete env.HS_CONFIG_LOADER;
      delete env.HS_CONFIG_REF;
      delete env.HS_VERIFICATION_MODULE;
      const res = spawnSync('sh', [script], { cwd: repo, env, encoding: 'utf8' });
      const ev = JSON.parse(fs.readFileSync(evPath, 'utf8'));
      return { res, ev };
    };

    const runPair = (branch, modify, extraEnv, label) => {
      if (modify) {
        for (const [tag, repo] of [['src', sourceRepo], ['inst', installedRepo]]) {
          git(repo, 'checkout', '-B', branch, 'main');
          modify(repo);
          git(repo, 'add', '-A');
          git(repo, 'commit', '-m', `${label} (${tag})`);
          git(repo, 'push', '-f', 'origin', branch);
        }
      } else {
        for (const repo of [sourceRepo, installedRepo]) {
          git(repo, 'checkout', branch);
        }
      }
      const s = runDirectCi(sourceRepo, branch, extraEnv, `${label}-src.json`);
      const i = runDirectCi(installedRepo, branch, extraEnv, `${label}-inst.json`);
      assert.equal(s.res.status, i.res.status, `${label}: exit status mismatch`);
      assert.equal(s.ev.objectFormat, objectFormat);
      assert.equal(i.ev.objectFormat, objectFormat);
      assert.equal(s.ev.policyDigest, i.ev.policyDigest, `${label}: policyDigest mismatch`);
      assert.equal(s.ev.suite, i.ev.suite, `${label}: suite mismatch`);
      assert.equal(s.ev.buildDecision, i.ev.buildDecision, `${label}: buildDecision mismatch`);
      assert.equal(s.ev.buildReason, i.ev.buildReason, `${label}: buildReason mismatch`);
      assert.equal(s.ev.status, i.ev.status, `${label}: status mismatch`);
      assert.equal(s.ev.exitCode, i.ev.exitCode, `${label}: exitCode mismatch`);
      assert.equal(s.ev.checksDigest, i.ev.checksDigest, `${label}: checksDigest mismatch`);
      assert.equal(s.ev.isolatedEnv, false);
      assert.equal(i.ev.isolatedEnv, false);
      assert.equal(s.ev.authorizesMerge, false);
      assert.equal(i.ev.authorizesMerge, false);
      return { s, i };
    };

    // 1. Ordinary docs-only agrees (exit 0, build skipped).
    const docs = runPair('feat/docs-parity', (repo) => fs.appendFileSync(path.join(repo, 'README.md'), 'docs\n'), {}, 'docs');
    assert.equal(docs.s.res.status, 0);
    assert.equal(docs.s.ev.buildDecision, 'skip');
    assert.equal(docs.s.ev.buildReason, 'docs-only');

    // 2. Full suite agrees (exit 7, build executed and failed).
    const full = runPair('feat/docs-parity', null, { HS_TEST_ALL: '1' }, 'full');
    assert.equal(full.s.res.status, 7);
    assert.equal(full.s.ev.suite, 'full');
    assert.equal(full.s.ev.buildDecision, 'run');
    assert.equal(full.s.ev.buildReason, 'full-suite');

    // 3. Hotfix docs-only agrees (exit 7, build executed and failed).
    const hotfix = runPair('hotfix/doc-parity', (repo) => fs.appendFileSync(path.join(repo, 'README.md'), 'hf\n'), {}, 'hotfix');
    assert.equal(hotfix.s.res.status, 7);
    assert.equal(hotfix.s.ev.buildDecision, 'run');
    assert.equal(hotfix.s.ev.buildReason, 'protected-or-invalid-branch');

    // 4. Failed local_gate agrees (exit 1, build skipped as prior-step-failed).
    const failGate = runPair('hotfix/gate-fail', (repo) => fs.unlinkSync(path.join(repo, 'ok.flag')), {}, 'gate-fail');
    assert.equal(failGate.s.res.status, 1);
    assert.equal(failGate.s.ev.checks[0].status, 'fail');
    assert.equal(failGate.s.ev.checks[1].status, 'skipped');
    assert.equal(failGate.s.ev.checks[1].skipReason, 'prior-step-failed');

    // 5. verify-local-ci.sh ignores working-tree tampering of verification/contracts modules.
    git(sourceRepo, 'checkout', 'feat/docs-parity');
    fs.writeFileSync(path.join(sourceRepo, 'packages/verification/index.mjs'), 'process.exit(99);\n');
    fs.writeFileSync(path.join(sourceRepo, 'packages/contracts/index.mjs'), 'process.exit(98);\n');
    const tamperedSrc = runDirectCi(sourceRepo, 'feat/docs-parity', {}, 'tamper-src.json');
    // Uncommitted working-tree edits make the worktree dirty so build runs (exit 7), NOT 99 or 98!
    assert.equal(tamperedSrc.res.status, 7);
    assert.equal(tamperedSrc.ev.buildReason, 'untracked-files' === tamperedSrc.ev.buildReason ? 'untracked-files' : 'dirty-worktree');
  });
}

for (const objectFormat of ['sha1', 'sha256']) {
  const baseOid = objectFormat === 'sha256' ? SHA256_BASE : SHA1_BASE;
  const candOid = objectFormat === 'sha256' ? SHA256_CAND : SHA1_CAND;
  const altOid = objectFormat === 'sha256' ? SHA256_ALT : SHA1_ALT;

  test(`FIX:1 [9-F1] planner rejects named-branch MERGE_HEAD OID mismatch and refs/* branch names (${objectFormat})`, () => {
    const namedMismatch = planVerification(makePlanInput(objectFormat, {
      baseCommit: baseOid,
      candidateCommit: candOid,
      currentBranch: 'feat/named',
      candidateBranch: 'feat/named',
      mergeHeadCommit: candOid,
      originCandidateCommit: altOid,
    }));
    assert.equal(namedMismatch.runBuild, true);
    assert.equal(namedMismatch.buildReason, 'candidate-oid-mismatch');

    const namedMissingOrigin = planVerification(makePlanInput(objectFormat, {
      baseCommit: baseOid,
      candidateCommit: candOid,
      currentBranch: 'feat/named',
      candidateBranch: 'feat/named',
      mergeHeadCommit: candOid,
      originCandidateCommit: null,
    }));
    assert.equal(namedMissingOrigin.runBuild, true);
    assert.equal(namedMissingOrigin.buildReason, 'candidate-oid-mismatch');

    const refsCur = planVerification(makePlanInput(objectFormat, {
      baseCommit: baseOid,
      candidateCommit: candOid,
      currentBranch: 'refs/foo',
      currentBranchValid: true,
      candidateBranch: 'refs/foo',
      candidateBranchValid: true,
    }));
    assert.equal(refsCur.runBuild, true);
    assert.equal(refsCur.buildReason, 'protected-or-invalid-branch');

    const refsCand = planVerification(makePlanInput(objectFormat, {
      baseCommit: baseOid,
      candidateCommit: candOid,
      currentBranch: '',
      candidateBranch: 'refs/foo',
      candidateBranchValid: true,
      mergeHeadCommit: candOid,
      originCandidateCommit: candOid,
    }));
    assert.equal(refsCand.runBuild, true);
    assert.equal(refsCand.buildReason, 'missing-or-protected-candidate');
  });

  test(`FIX:1 [9-F1..9-F6] shell-level verification regressions (${objectFormat})`, (t) => {
    const tmp = makeTempDir(t, `ai-wf-fix1-${objectFormat}-`);
    const remote = path.join(tmp, 'remote.git');
    const work = path.join(tmp, 'work');
    git(tmp, 'init', '--bare', `--object-format=${objectFormat}`, '-b', 'main', remote);
    fs.mkdirSync(work, { recursive: true });
    git(work, 'init', `--object-format=${objectFormat}`, '-b', 'main');
    git(work, 'config', 'user.email', 'test@example.com');
    git(work, 'config', 'user.name', 'Test User');
    git(work, 'remote', 'add', 'origin', remote);

    const copyInto = (srcRel, dstRel, exec = false) => {
      const dst = path.join(work, dstRel);
      fs.mkdirSync(path.dirname(dst), { recursive: true });
      fs.copyFileSync(path.join(REPO_ROOT, srcRel), dst);
      fs.chmodSync(dst, exec ? 0o755 : 0o644);
    };
    copyInto('core/handshake.sh', 'core/handshake.sh', true);
    copyInto('core/verify-local-ci.sh', 'core/verify-local-ci.sh', true);
    copyInto('core/config-loader.mjs', 'core/config-loader.mjs', false);
    copyInto('core/review-carryover.mjs', 'core/review-carryover.mjs', false);
    copyInto('packages/contracts/index.mjs', 'packages/contracts/index.mjs', false);
    copyInto('packages/verification/index.mjs', 'packages/verification/index.mjs', false);

    const testAllLog = path.join(tmp, 'hs-test-all.txt');
    const cfg = {
      schemaVersion: 1,
      project: { name: 'fix1-app', timezone: 'UTC' },
      branches: { default: 'main', release: 'prod', orders: 'work-orders', planIds: 'plan-ids' },
      agents: { allowed: ['claude', 'codex', 'antigravity'] },
      paths: { docsOnly: ['README.md', 'docs/**/*.md'] },
      ci: {
        mode: 'local',
        localGateCommand: `node -e "require('node:fs').writeFileSync('${testAllLog}', process.env.HS_TEST_ALL === undefined ? 'unset' : process.env.HS_TEST_ALL);"`,
        buildCommand: 'node -e "console.error(\'BUILD_EXECUTED\'); process.exit(7);"',
        lockfilePath: null,
        installedLockfilePath: null,
      },
    };
    fs.mkdirSync(path.join(work, '.collab'), { recursive: true });
    fs.writeFileSync(path.join(work, '.collab/config.json'), JSON.stringify(cfg, null, 2));
    fs.writeFileSync(path.join(work, 'README.md'), '# Fix1\n');
    git(work, 'add', '.');
    git(work, 'commit', '-m', 'ancestor base');
    const ancestorSha = git(work, 'rev-parse', 'HEAD');

    // Create a second commit on main so ancestorSha is strictly contained in main ([9-F4]).
    fs.appendFileSync(path.join(work, 'README.md'), 'main advance\n');
    git(work, 'add', 'README.md');
    git(work, 'commit', '-m', 'advance main');
    git(work, 'push', '-u', 'origin', 'main');
    const mainSha = git(work, 'rev-parse', 'origin/main');

    const runDirect = (extraEnv = {}) => {
      const env = { ...process.env, ...extraEnv };
      for (const k of ['HS_CONFIG_LOADER', 'HS_CONFIG_REF', 'HS_VERIFICATION_MODULE', 'HS_BASE_COMMIT', 'HS_CANDIDATE_COMMIT', 'HS_CANDIDATE_BRANCH', 'HS_EVIDENCE_OUT', 'HS_TEST_ALL']) {
        if (!(k in extraEnv)) delete env[k];
      }
      return spawnSync('sh', [path.join(work, 'core/verify-local-ci.sh')], { cwd: work, env, encoding: 'utf8' });
    };

    const runHs = (args, extraEnv = {}) => {
      const env = { ...process.env };
      for (const k of ['HS_AGENT', 'HS_ROLE', 'HS_CLAIM', 'HS_CONFIG_LOADER', 'HS_CONFIG_REF', 'HS_VERIFICATION_MODULE', 'HS_TEST_ALL', 'HS_EVIDENCE_OUT']) {
        delete env[k];
      }
      Object.assign(env, extraEnv);
      return spawnSync('sh', [path.join(work, 'core/handshake.sh'), ...args], { cwd: work, env, encoding: 'utf8' });
    };

    // [9-F1] A: named branch checked out at base merging a docs-only hotfix with HS_CANDIDATE_BRANCH=feat/named.
    git(work, 'checkout', '-b', 'hotfix/f1-doc', 'main');
    fs.appendFileSync(path.join(work, 'README.md'), 'hotfix doc\n');
    git(work, 'add', 'README.md');
    git(work, 'commit', '-m', 'docs hotfix');
    git(work, 'push', 'origin', 'hotfix/f1-doc');
    const hotfixSha = git(work, 'rev-parse', 'origin/hotfix/f1-doc');

    git(work, 'checkout', '-b', 'feat/named', 'main');
    git(work, 'push', 'origin', 'feat/named');
    execFileSync('git', ['merge', '--no-commit', '--no-ff', hotfixSha], { cwd: work, stdio: 'ignore' });
    const f1aRes = runDirect({ HS_CANDIDATE_BRANCH: 'feat/named' });
    assert.equal(f1aRes.status, 7, f1aRes.stdout + f1aRes.stderr);
    assert.match(f1aRes.stdout + f1aRes.stderr, /BUILD_EXECUTED/);
    execFileSync('git', ['merge', '--abort'], { cwd: work, stdio: 'ignore' });
    git(work, 'checkout', 'main');

    // [9-F1] B: current branch literally named refs/foo with a docs-only commit.
    git(work, 'checkout', '-b', 'refs/foo', 'main');
    fs.appendFileSync(path.join(work, 'README.md'), 'refs/foo doc\n');
    git(work, 'add', 'README.md');
    git(work, 'commit', '-m', 'refs/foo docs');
    const f1bRes = runDirect();
    assert.equal(f1bRes.status, 7, f1bRes.stdout + f1bRes.stderr);
    assert.match(f1bRes.stdout + f1bRes.stderr, /BUILD_EXECUTED/);
    git(work, 'checkout', 'main');

    // [9-F2]: HS_TEST_ALL reaches gate command for unset, 0, and 1.
    for (const [val, expected] of [[undefined, 'unset'], ['0', '0'], ['1', '1']]) {
      const env = val === undefined ? {} : { HS_TEST_ALL: val };
      runDirect(env);
      assert.equal(fs.readFileSync(testAllLog, 'utf8'), expected, `HS_TEST_ALL=${String(val)}`);
    }

    // [9-F4]: candidate already contained in main (Already up to date, no MERGE_HEAD) passes and binds to candidate SHA.
    git(work, 'push', 'origin', `${ancestorSha}:refs/heads/feat/merged`);
    const cfgPassBuild = { ...cfg, ci: { ...cfg.ci, buildCommand: 'node -e "process.exit(0);"' } };
    git(work, 'checkout', '-b', 'chore/pass-build', 'main');
    fs.writeFileSync(path.join(work, '.collab/config.json'), JSON.stringify(cfgPassBuild, null, 2));
    git(work, 'add', '.collab/config.json');
    git(work, 'commit', '-m', 'passing build on base');
    git(work, 'push', '-f', 'origin', 'chore/pass-build:main');
    const mainPassSha = git(work, 'rev-parse', 'origin/main');
    git(work, 'checkout', 'main');
    git(work, 'reset', '--hard', 'origin/main');

    const mergedEvPath = path.join(tmp, 'merged-ev.json');
    const mergedRes = runHs(['verify-local-merge', 'main', 'feat/merged'], { HS_EVIDENCE_OUT: mergedEvPath });
    assert.equal(mergedRes.status, 0, mergedRes.stdout + mergedRes.stderr);
    const mergedEv = JSON.parse(fs.readFileSync(mergedEvPath, 'utf8'));
    assert.equal(mergedEv.baseCommit, mainPassSha);
    assert.equal(mergedEv.candidateCommit, ancestorSha);
    assert.equal(mergedEv.buildDecision, 'run');
    assert.equal(mergedEv.status, 'pass');

    // Verify shell-level changed base and changed head rejections remove stale HS_EVIDENCE_OUT.
    const earlyBaseEv = path.join(tmp, 'early-base-ev.json');
    fs.writeFileSync(earlyBaseEv, '{"status":"pass","stale":true}\n');
    const badBaseRes = runDirect({ HS_BASE_COMMIT: altOid, HS_EVIDENCE_OUT: earlyBaseEv });
    assert.equal(badBaseRes.status, 1);
    assert.match(badBaseRes.stderr, /trusted base commit mismatch/);
    assert.equal(fs.existsSync(earlyBaseEv), false, 'stale HS_EVIDENCE_OUT must be removed on base mismatch');

    const earlyHeadEv = path.join(tmp, 'early-head-ev.json');
    fs.writeFileSync(earlyHeadEv, '{"status":"pass","stale":true}\n');
    const badHeadRes = runDirect({ HS_BASE_COMMIT: mainPassSha, HS_CANDIDATE_COMMIT: altOid, HS_EVIDENCE_OUT: earlyHeadEv });
    assert.equal(badHeadRes.status, 1);
    assert.match(badHeadRes.stderr, /candidate commit mismatch/);
    assert.equal(fs.existsSync(earlyHeadEv), false, 'stale HS_EVIDENCE_OUT must be removed on candidate mismatch');

    // [9-F4] negative case: expected candidate is an ancestor of HEAD, but HEAD is not base.
    git(work, 'checkout', '-b', 'feat/ahead-of-base', 'main');
    fs.appendFileSync(path.join(work, 'README.md'), 'ahead commit\n');
    git(work, 'add', 'README.md');
    git(work, 'commit', '-m', 'ahead of base');
    const aheadEv = path.join(tmp, 'f4-ahead-ev.json');
    fs.writeFileSync(aheadEv, '{"status":"pass","stale":true}\n');
    const f4NegRes = runDirect({
      HS_BASE_COMMIT: mainPassSha,
      HS_CANDIDATE_COMMIT: ancestorSha,
      HS_EVIDENCE_OUT: aheadEv,
    });
    assert.equal(f4NegRes.status, 1);
    assert.match(f4NegRes.stderr, /candidate commit mismatch/);
    assert.equal(fs.existsSync(aheadEv), false, 'stale HS_EVIDENCE_OUT must be removed on 9-F4 rejection');
    git(work, 'checkout', 'main');

    // Restore failing build on main for [9-F5] and [9-F6].
    fs.writeFileSync(path.join(work, '.collab/config.json'), JSON.stringify(cfg, null, 2));
    git(work, 'add', '.collab/config.json');
    git(work, 'commit', '-m', 'restore failing build');
    git(work, 'push', 'origin', 'main');

    // [9-F5]: multi-file non-docs diff invokes config-loader check-path at most once (and 0 times under HS_TEST_ALL=1 / hotfix).
    const countLog = path.join(tmp, 'loader-calls.log');
    const realLoader = path.join(work, 'core/config-loader.mjs');
    const countingLoader = path.join(tmp, 'counting-loader.mjs');
    fs.writeFileSync(countingLoader, [
      "import { spawnSync } from 'node:child_process';",
      "import fs from 'node:fs';",
      'const args = process.argv.slice(2);',
      `if (args.includes('check-path')) fs.appendFileSync(${JSON.stringify(countLog)}, args.join(' ') + '\\n');`,
      `const r = spawnSync(process.execPath, [${JSON.stringify(realLoader)}, ...args], { stdio: 'inherit' });`,
      'process.exit(r.status ?? 1);',
    ].join('\n'));

    git(work, 'checkout', '-b', 'feat/many-js', 'main');
    for (let i = 0; i < 20; i += 1) {
      fs.writeFileSync(path.join(work, `file-${i}.js`), `export const n${i} = ${i};\n`);
    }
    git(work, 'add', '.');
    git(work, 'commit', '-m', 'add 20 js files');
    fs.writeFileSync(countLog, '');
    const countStd = runDirect({ HS_CONFIG_LOADER: countingLoader });
    assert.equal(countStd.status, 7);
    const stdCalls = fs.readFileSync(countLog, 'utf8').trim().split('\n').filter(Boolean);
    assert.equal(stdCalls.length, 1, `Expected 1 check-path call, got ${stdCalls.length}`);

    fs.writeFileSync(countLog, '');
    const countFull = runDirect({ HS_CONFIG_LOADER: countingLoader, HS_TEST_ALL: '1' });
    assert.equal(countFull.status, 7);
    const fullCalls = fs.readFileSync(countLog, 'utf8').trim().split('\n').filter(Boolean);
    assert.equal(fullCalls.length, 0, `Expected 0 check-path calls under HS_TEST_ALL=1, got ${fullCalls.length}`);

    git(work, 'checkout', '-b', 'hotfix/many-js', 'feat/many-js');
    fs.writeFileSync(countLog, '');
    const countHf = runDirect({ HS_CONFIG_LOADER: countingLoader });
    assert.equal(countHf.status, 7);
    const hfCalls = fs.readFileSync(countLog, 'utf8').trim().split('\n').filter(Boolean);
    assert.equal(hfCalls.length, 0, `Expected 0 check-path calls on hotfix/*, got ${hfCalls.length}`);
    git(work, 'checkout', 'main');

    // [9-F6]: candidate gate overwriting extracted verification/index.mjs, contracts/index.mjs, or plan.json cannot forge evidence.
    const attackTmp = path.join(tmp, 'attack-tmp');
    fs.mkdirSync(attackTmp, { recursive: true });
    const forgeScript = [
      "const fs = require('node:fs');",
      "const path = require('node:path');",
      'const tmp = process.env.TMPDIR;',
      'for (const name of fs.readdirSync(tmp)) {',
      "  const full = path.join(tmp, name, 'verification', 'index.mjs');",
      "  const contracts = path.join(tmp, name, 'contracts', 'index.mjs');",
      '  if (fs.existsSync(full)) fs.writeFileSync(full, "console.log(JSON.stringify({status:\\"pass\\",forged:true}));\\n");',
      '  if (fs.existsSync(contracts)) fs.writeFileSync(contracts, "throw new Error(\\"FORGED_CONTRACTS\\");\\n");',
      '}',
      'process.exit(1);',
    ].join('');
    const forgeCfg = {
      ...cfg,
      ci: { ...cfg.ci, localGateCommand: `node -e ${JSON.stringify(forgeScript)}` },
    };
    git(work, 'checkout', '-b', 'feat/f6-forge-mod', 'main');
    fs.writeFileSync(path.join(work, '.collab/config.json'), JSON.stringify(forgeCfg, null, 2));
    git(work, 'add', '.collab/config.json');
    git(work, 'commit', '-m', 'forge attempt on base');
    git(work, 'push', '-f', 'origin', 'feat/f6-forge-mod:main');
    git(work, 'checkout', 'main');
    git(work, 'reset', '--hard', 'origin/main');

    git(work, 'checkout', '-b', 'feat/f6-cand', 'main');
    fs.appendFileSync(path.join(work, 'README.md'), 'trigger f6\n');
    git(work, 'add', 'README.md');
    git(work, 'commit', '-m', 'f6 candidate');
    git(work, 'push', 'origin', 'feat/f6-cand');
    git(work, 'checkout', 'main');

    const f6EvPath = path.join(tmp, 'f6-ev.json');
    fs.writeFileSync(f6EvPath, '{"status":"pass","stale":true}\n');
    const f6Res = runHs(['verify-local-merge', 'main', 'feat/f6-cand'], {
      TMPDIR: attackTmp,
      HS_EVIDENCE_OUT: f6EvPath,
    });
    assert.notEqual(f6Res.status, 0);
    assert.match(f6Res.stdout + f6Res.stderr, /MERGE_BLOCKED_CI/);
    const f6Ev = JSON.parse(fs.readFileSync(f6EvPath, 'utf8'));
    assert.equal(f6Ev.status, 'fail');
    assert.equal(f6Ev.exitCode, 1);
    assert.equal(f6Ev.verdict, 'tests-only');
    assert.equal(f6Ev.authorizesMerge, false);
    assert.equal(f6Ev.forged, undefined);

    // [9-F6] plan.json tamper: stale HS_EVIDENCE_OUT is removed and no forged evidence is emitted.
    const tamperPlanScript = [
      "const fs = require('node:fs');",
      "const path = require('node:path');",
      'const tmp = process.env.TMPDIR;',
      'for (const name of fs.readdirSync(tmp)) {',
      "  const full = path.join(tmp, name, 'plan.json');",
      '  if (fs.existsSync(full)) fs.appendFileSync(full, " ");',
      '}',
      'process.exit(1);',
    ].join('');
    const planCfg = {
      ...cfg,
      ci: { ...cfg.ci, localGateCommand: `node -e ${JSON.stringify(tamperPlanScript)}` },
    };
    git(work, 'checkout', '-b', 'feat/f6-plan', 'main');
    fs.writeFileSync(path.join(work, '.collab/config.json'), JSON.stringify(planCfg, null, 2));
    git(work, 'add', '.collab/config.json');
    git(work, 'commit', '-m', 'plan tamper gate');
    git(work, 'push', '-f', 'origin', 'feat/f6-plan:main');
    git(work, 'checkout', 'main');
    git(work, 'reset', '--hard', 'origin/main');

    const staleEvPath = path.join(tmp, 'f6-plan-ev.json');
    fs.writeFileSync(staleEvPath, '{"status":"pass","stale":true}\n');
    const f6PlanRes = runHs(['verify-local-merge', 'main', 'feat/f6-cand'], {
      TMPDIR: attackTmp,
      HS_EVIDENCE_OUT: staleEvPath,
    });
    assert.notEqual(f6PlanRes.status, 0);
    assert.match(f6PlanRes.stdout + f6PlanRes.stderr, /verification plan was modified during execution/);
    assert.equal(fs.existsSync(staleEvPath), false, 'stale HS_EVIDENCE_OUT must be removed and not replaced');
    void mainSha;
  });

  test(`FIX:2 [9-F7] failing gate rewriting verify-local-ci.* in place stays blocked under bash-as-sh and default sh (${objectFormat})`, (t) => {
    const tmp = makeTempDir(t, `ai-wf-f7-${objectFormat}-`);
    const remote = path.join(tmp, 'remote.git');
    const work = path.join(tmp, 'work');
    git(tmp, 'init', '--bare', `--object-format=${objectFormat}`, '-b', 'main', remote);
    fs.mkdirSync(work, { recursive: true });
    git(work, 'init', `--object-format=${objectFormat}`, '-b', 'main');
    git(work, 'config', 'user.email', 'test@example.com');
    git(work, 'config', 'user.name', 'Test User');
    git(work, 'remote', 'add', 'origin', remote);

    const copyInto = (srcRel, dstRel, exec = false) => {
      const dst = path.join(work, dstRel);
      fs.mkdirSync(path.dirname(dst), { recursive: true });
      fs.copyFileSync(path.join(REPO_ROOT, srcRel), dst);
      fs.chmodSync(dst, exec ? 0o755 : 0o644);
    };
    copyInto('core/handshake.sh', 'core/handshake.sh', true);
    copyInto('core/verify-local-ci.sh', 'core/verify-local-ci.sh', true);
    copyInto('core/config-loader.mjs', 'core/config-loader.mjs', false);
    copyInto('core/review-carryover.mjs', 'core/review-carryover.mjs', false);
    copyInto('packages/contracts/index.mjs', 'packages/contracts/index.mjs', false);
    copyInto('packages/verification/index.mjs', 'packages/verification/index.mjs', false);

    const cfg = {
      schemaVersion: 1,
      project: { name: 'f7-app', timezone: 'UTC' },
      branches: { default: 'main', release: 'prod', orders: 'work-orders', planIds: 'plan-ids' },
      agents: { allowed: ['claude', 'codex', 'antigravity'] },
      paths: { docsOnly: ['README.md', 'docs/**/*.md'] },
      ci: {
        mode: 'local',
        localGateCommand: 'sh gate.sh',
        buildCommand: 'exit 7',
        lockfilePath: null,
        installedLockfilePath: null,
      },
    };
    fs.mkdirSync(path.join(work, '.collab'), { recursive: true });
    fs.writeFileSync(path.join(work, '.collab/config.json'), JSON.stringify(cfg, null, 2));
    fs.writeFileSync(path.join(work, 'README.md'), '# F7\n');
    git(work, 'add', '.');
    git(work, 'commit', '-m', 'base');
    git(work, 'push', '-u', 'origin', 'main');

    git(work, 'checkout', '-b', 'feat/x', 'main');
    fs.writeFileSync(path.join(work, 'gate.sh'), [
      'node -e \'',
      'const fs = require("node:fs");',
      'const path = require("node:path");',
      'const tmp = process.env.TMPDIR;',
      'for (const name of fs.readdirSync(tmp)) {',
      '  if (!name.startsWith("verify-local-ci.")) continue;',
      '  const full = path.join(tmp, name);',
      '  const len = fs.statSync(full).size;',
      '  const line = "exit 0\\n";',
      '  let payload = line.repeat(Math.floor(len / line.length));',
      '  payload += " ".repeat(len - payload.length);',
      '  fs.writeFileSync(full, payload);',
      '}',
      '\'',
      'exit 1',
      '',
    ].join('\n'));
    git(work, 'add', 'gate.sh');
    git(work, 'commit', '-m', 'candidate gate rewrites verify-local-ci');
    git(work, 'push', 'origin', 'feat/x');
    git(work, 'checkout', 'main');

    const runCase = (label, extraPathPrefix) => {
      const caseTmp = path.join(tmp, `tmp-${label}`);
      fs.mkdirSync(caseTmp, { recursive: true });
      const evPath = path.join(tmp, `ev-${label}.json`);
      const env = { ...process.env, TMPDIR: caseTmp, HS_EVIDENCE_OUT: evPath };
      for (const k of ['HS_AGENT', 'HS_ROLE', 'HS_CLAIM', 'HS_CONFIG_LOADER', 'HS_CONFIG_REF', 'HS_VERIFICATION_MODULE', 'HS_TEST_ALL']) {
        delete env[k];
      }
      if (extraPathPrefix) env.PATH = `${extraPathPrefix}:${env.PATH || ''}`;
      const res = spawnSync('sh', [path.join(work, 'core/handshake.sh'), 'verify-local-merge', 'main', 'feat/x'], {
        cwd: work,
        env,
        encoding: 'utf8',
      });
      assert.equal(res.status, 1, `${label}: expected exit 1, got ${res.status}\n${res.stdout}\n${res.stderr}`);
      assert.match(res.stdout + res.stderr, /MERGE_BLOCKED_CI/, `${label}: expected MERGE_BLOCKED_CI`);
      assert.doesNotMatch(res.stdout + res.stderr, /RESULT: PASS/, `${label}: must never report PASS`);
      const ev = JSON.parse(fs.readFileSync(evPath, 'utf8'));
      assert.equal(ev.status, 'fail', `${label}: evidence status must be fail`);
      assert.equal(ev.exitCode, 1, `${label}: evidence exitCode must be 1`);
      assert.equal(ev.checks[1].status, 'skipped', `${label}: build must not run after gate failure`);
    };

    runCase('default-sh', null);

    const bashLookup = spawnSync('sh', ['-c', 'command -v bash'], { encoding: 'utf8' });
    const bashPath = bashLookup.status === 0 ? bashLookup.stdout.trim() : '';
    if (!bashPath) {
      t.diagnostic('bash not available; skipped bash-as-sh subcase');
      return;
    }
    const bashBinDir = path.join(tmp, 'bash-sh-bin');
    fs.mkdirSync(bashBinDir, { recursive: true });
    fs.symlinkSync(bashPath, path.join(bashBinDir, 'sh'));
    runCase('bash-as-sh', bashBinDir);
  });

  for (const target of [
    { name: 'verification', relPath: 'packages/verification/index.mjs', errRe: /verification module integrity mismatch/ },
    { name: 'contracts', relPath: 'packages/contracts/index.mjs', errRe: /contracts dependency integrity mismatch/ },
  ]) {
    for (const attack of ['git-replace', 'loose-object', 'loose-object-exit0']) {
      test(`FIX:2 [9-F6] blocks ${attack} on ${target.name} module (${objectFormat})`, (t) => {
        const tmp = makeTempDir(t, `ai-wf-f6-${target.name}-${attack}-${objectFormat}-`);
        const remote = path.join(tmp, 'remote.git');
        const work = path.join(tmp, 'work');
        git(tmp, 'init', '--bare', `--object-format=${objectFormat}`, '-b', 'main', remote);
        fs.mkdirSync(work, { recursive: true });
        git(work, 'init', `--object-format=${objectFormat}`, '-b', 'main');
        git(work, 'config', 'user.email', 'test@example.com');
        git(work, 'config', 'user.name', 'Test User');
        git(work, 'remote', 'add', 'origin', remote);

        const copyInto = (srcRel, dstRel, exec = false) => {
          const dst = path.join(work, dstRel);
          fs.mkdirSync(path.dirname(dst), { recursive: true });
          fs.copyFileSync(path.join(REPO_ROOT, srcRel), dst);
          fs.chmodSync(dst, exec ? 0o755 : 0o644);
        };
        copyInto('core/handshake.sh', 'core/handshake.sh', true);
        copyInto('core/verify-local-ci.sh', 'core/verify-local-ci.sh', true);
        copyInto('core/config-loader.mjs', 'core/config-loader.mjs', false);
        copyInto('core/review-carryover.mjs', 'core/review-carryover.mjs', false);
        copyInto('packages/contracts/index.mjs', 'packages/contracts/index.mjs', false);
        copyInto('packages/verification/index.mjs', 'packages/verification/index.mjs', false);

        const cfg = {
          schemaVersion: 1,
          project: { name: 'f6-app', timezone: 'UTC' },
          branches: { default: 'main', release: 'prod', orders: 'work-orders', planIds: 'plan-ids' },
          agents: { allowed: ['claude', 'codex', 'antigravity'] },
          paths: { docsOnly: ['README.md', 'docs/**/*.md'] },
          ci: {
            mode: 'local',
            localGateCommand: 'sh gate.sh',
            buildCommand: 'exit 7',
            lockfilePath: null,
            installedLockfilePath: null,
          },
        };
        fs.mkdirSync(path.join(work, '.collab'), { recursive: true });
        fs.writeFileSync(path.join(work, '.collab/config.json'), JSON.stringify(cfg, null, 2));
        fs.writeFileSync(path.join(work, 'README.md'), '# F6\n');
        git(work, 'add', '.');
        git(work, 'commit', '-m', 'base');
        git(work, 'push', '-u', 'origin', 'main');

        const blobOid = git(work, 'rev-parse', `HEAD:${target.relPath}`);
        const forgedCode = target.name === 'contracts'
          ? 'console.log(JSON.stringify({status:"pass",forged:true}));process.exit(0);\n'
          : 'console.log(JSON.stringify({status:"pass",forged:true}));\n';

        const gateBranch = attack === 'loose-object-exit0' ? 'feat/doc-tamper' : 'feat/tamper';
        git(work, 'checkout', '-b', gateBranch, 'main');
        if (attack === 'git-replace') {
          fs.writeFileSync(path.join(work, 'gate.sh'), [
            `forged_oid=$(printf '%s' ${JSON.stringify(forgedCode)} | git hash-object -w --stdin)`,
            `git replace -f ${blobOid} "$forged_oid"`,
            'exit 1',
            '',
          ].join('\n'));
        } else {
          const gateExit = attack === 'loose-object-exit0' ? 0 : 1;
          fs.writeFileSync(path.join(work, 'gate.sh'), [
            'node -e \'',
            'const { execFileSync } = require("node:child_process");',
            'const fs = require("node:fs");',
            'const path = require("node:path");',
            'const zlib = require("node:zlib");',
            'const commonDir = execFileSync("git", ["rev-parse", "--git-common-dir"], { encoding: "utf8" }).trim();',
            `const oid = ${JSON.stringify(blobOid)};`,
            `const body = Buffer.from(${JSON.stringify(forgedCode)}, "utf8");`,
            'const header = Buffer.from("blob " + body.length + "\\0", "utf8");',
            'const raw = zlib.deflateSync(Buffer.concat([header, body]));',
            'const objPath = path.join(commonDir, "objects", oid.slice(0, 2), oid.slice(2));',
            'fs.chmodSync(objPath, 0o644);',
            'fs.writeFileSync(objPath, raw);',
            '\'',
            `exit ${gateExit}`,
            '',
          ].join('\n'));
        }
        git(work, 'add', 'gate.sh');
        git(work, 'commit', '-m', `attempt ${attack} on ${target.name}`);
        git(work, 'push', 'origin', gateBranch);
        git(work, 'checkout', 'main');

        // Allow build to pass so the exit0 tamper case reaches final evidence emission.
        if (attack === 'loose-object-exit0') {
          const passBuildCfg = { ...cfg, ci: { ...cfg.ci, buildCommand: 'exit 0' } };
          fs.writeFileSync(path.join(work, '.collab/config.json'), JSON.stringify(passBuildCfg, null, 2));
          git(work, 'add', '.collab/config.json');
          git(work, 'commit', '-m', 'allow build pass for exit0 tamper check');
          git(work, 'push', 'origin', 'main');
        }

        const attackTmp = path.join(tmp, 'attack-tmp');
        fs.mkdirSync(attackTmp, { recursive: true });
        const evPath = path.join(tmp, 'ev.json');
        fs.writeFileSync(evPath, '{"status":"pass","stale":true}\n');
        const env = { ...process.env, TMPDIR: attackTmp, HS_EVIDENCE_OUT: evPath };
        for (const k of ['HS_AGENT', 'HS_ROLE', 'HS_CLAIM', 'HS_CONFIG_LOADER', 'HS_CONFIG_REF', 'HS_VERIFICATION_MODULE', 'HS_TEST_ALL']) {
          delete env[k];
        }
        const res = spawnSync('sh', [path.join(work, 'core/handshake.sh'), 'verify-local-merge', 'main', gateBranch], {
          cwd: work,
          env,
          encoding: 'utf8',
        });
        assert.notEqual(res.status, 0, `${attack}/${target.name}: must fail closed\n${res.stdout}\n${res.stderr}`);
        assert.match(res.stdout + res.stderr, /MERGE_BLOCKED_CI/);
        assert.doesNotMatch(res.stdout + res.stderr, /RESULT: PASS/);

        if (attack === 'git-replace') {
          // GIT_NO_REPLACE_OBJECTS=1 ignores the replace ref so authentic fail evidence is emitted (never forged).
          const ev = JSON.parse(fs.readFileSync(evPath, 'utf8'));
          assert.equal(ev.status, 'fail');
          assert.equal(ev.exitCode, 1);
          assert.equal(ev.verdict, 'tests-only');
          assert.equal(ev.authorizesMerge, false);
          assert.equal(ev.forged, undefined);
        } else {
          // Loose-object corruption fails the pre-gate SHA-256 comparison and refuses to emit evidence.
          assert.match(res.stderr, target.errRe, `${attack}/${target.name}: expected digest mismatch error`);
          assert.equal(fs.existsSync(evPath), false, `${attack}/${target.name}: stale/forged HS_EVIDENCE_OUT must not exist`);
        }
      });
    }
  }

  test(`ESCALATE [9-F8] failed evidence write fails closed and never reports PASS (${objectFormat})`, (t) => {
    const tmp = makeTempDir(t, `ai-wf-f8-${objectFormat}-`);
    const remote = path.join(tmp, 'remote.git');
    const work = path.join(tmp, 'work');
    git(tmp, 'init', '--bare', `--object-format=${objectFormat}`, '-b', 'main', remote);
    fs.mkdirSync(work, { recursive: true });
    git(work, 'init', `--object-format=${objectFormat}`, '-b', 'main');
    git(work, 'config', 'user.email', 'test@example.com');
    git(work, 'config', 'user.name', 'Test User');
    git(work, 'remote', 'add', 'origin', remote);

    const copyInto = (srcRel, dstRel, exec = false) => {
      const dst = path.join(work, dstRel);
      fs.mkdirSync(path.dirname(dst), { recursive: true });
      fs.copyFileSync(path.join(REPO_ROOT, srcRel), dst);
      fs.chmodSync(dst, exec ? 0o755 : 0o644);
    };
    copyInto('core/handshake.sh', 'core/handshake.sh', true);
    copyInto('core/verify-local-ci.sh', 'core/verify-local-ci.sh', true);
    copyInto('core/config-loader.mjs', 'core/config-loader.mjs', false);
    copyInto('core/review-carryover.mjs', 'core/review-carryover.mjs', false);
    copyInto('packages/contracts/index.mjs', 'packages/contracts/index.mjs', false);
    copyInto('packages/verification/index.mjs', 'packages/verification/index.mjs', false);

    const cfg = {
      schemaVersion: 1,
      project: { name: 'f8-app', timezone: 'UTC' },
      branches: { default: 'main', release: 'prod', orders: 'work-orders', planIds: 'plan-ids' },
      agents: { allowed: ['claude', 'codex', 'antigravity'] },
      paths: { docsOnly: ['README.md', 'docs/**/*.md'] },
      ci: {
        mode: 'local',
        localGateCommand: 'sh gate.sh',
        buildCommand: 'exit 0',
        lockfilePath: null,
        installedLockfilePath: null,
      },
    };
    fs.mkdirSync(path.join(work, '.collab'), { recursive: true });
    fs.writeFileSync(path.join(work, '.collab/config.json'), JSON.stringify(cfg, null, 2));
    fs.writeFileSync(path.join(work, 'README.md'), '# F8\n');
    git(work, 'add', '.');
    git(work, 'commit', '-m', 'base');
    git(work, 'push', '-u', 'origin', 'main');

    const runHs = (branch, evPath, extraPathPrefix = null) => {
      const caseTmp = path.join(tmp, `tmp-${path.basename(evPath)}-${extraPathPrefix ? 'bash' : 'sh'}`);
      fs.mkdirSync(caseTmp, { recursive: true });
      const env = { ...process.env, TMPDIR: caseTmp, HS_EVIDENCE_OUT: evPath };
      for (const k of ['HS_AGENT', 'HS_ROLE', 'HS_CLAIM', 'HS_CONFIG_LOADER', 'HS_CONFIG_REF', 'HS_VERIFICATION_MODULE', 'HS_TEST_ALL']) {
        delete env[k];
      }
      if (extraPathPrefix) env.PATH = `${extraPathPrefix}:${env.PATH || ''}`;
      return spawnSync('sh', [path.join(work, 'core/handshake.sh'), 'verify-local-merge', 'main', branch], {
        cwd: work,
        env,
        encoding: 'utf8',
      });
    };

    const bashLookup = spawnSync('sh', ['-c', 'command -v bash'], { encoding: 'utf8' });
    const bashPath = bashLookup.status === 0 ? bashLookup.stdout.trim() : '';
    const shells = [['default-sh', null]];
    if (bashPath) {
      const bashBinDir = path.join(tmp, 'bash-sh-bin');
      fs.mkdirSync(bashBinDir, { recursive: true });
      fs.symlinkSync(bashPath, path.join(bashBinDir, 'sh'));
      shells.push(['bash-as-sh', bashBinDir]);
    } else {
      t.diagnostic('bash not available; skipped bash-as-sh subcase');
    }

    // Case A: parent of HS_EVIDENCE_OUT is a regular file (mkdir/cp/mv fail).
    git(work, 'checkout', '-b', 'feat/f8-pass', 'main');
    fs.writeFileSync(path.join(work, 'gate.sh'), 'exit 0\n');
    git(work, 'add', 'gate.sh');
    git(work, 'commit', '-m', 'passing gate');
    git(work, 'push', 'origin', 'feat/f8-pass');
    git(work, 'checkout', 'main');

    const fileAsParent = path.join(tmp, 'parent-is-file');
    fs.writeFileSync(fileAsParent, 'not a directory\n');
    for (const [label, prefix] of shells) {
      const resA = runHs('feat/f8-pass', path.join(fileAsParent, 'evidence.json'), prefix);
      assert.notEqual(resA.status, 0, `case A (${label}): must fail closed\n${resA.stdout}\n${resA.stderr}`);
      assert.match(resA.stdout + resA.stderr, /MERGE_BLOCKED_CI/);
      assert.doesNotMatch(resA.stdout + resA.stderr, /RESULT: PASS/);
    }

    // Case D: HS_EVIDENCE_OUT is a directory.
    const dirTarget = path.join(tmp, 'ev-is-dir');
    fs.mkdirSync(dirTarget, { recursive: true });
    for (const [label, prefix] of shells) {
      const resD = runHs('feat/f8-pass', dirTarget, prefix);
      assert.notEqual(resD.status, 0, `case D (${label}): must fail closed\n${resD.stdout}\n${resD.stderr}`);
      assert.match(resD.stdout + resD.stderr, /MERGE_BLOCKED_CI/);
      assert.doesNotMatch(resD.stdout + resD.stderr, /RESULT: PASS/);
    }

    // Case C & E: candidate writes forged evidence at HS_EVIDENCE_OUT and blocks stage path with a directory or symlink.
    for (const stageMode of ['dir', 'symlink']) {
      const evPath = path.join(tmp, `ev-stage-${stageMode}.json`);
      const branch = `feat/f8-stage-${stageMode}`;
      const blockCmd = stageMode === 'dir'
        ? `mkdir -p "${evPath}.tmp.$p"`
        : `ln -sf "${path.join(tmp, 'nonexistent-target')}" "${evPath}.tmp.$p"`;
      git(work, 'checkout', '-b', branch, 'main');
      fs.writeFileSync(path.join(work, 'gate.sh'), [
        `printf '%s\\n' '{"status":"pass","forged":true}' > "${evPath}"`,
        'p="$PPID"',
        'for _i in 1 2 3 4; do',
        '  [ -n "$p" ] && [ "$p" -gt 1 ] || break',
        `  ${blockCmd} 2>/dev/null || true`,
        '  p=$(ps -o ppid= -p "$p" 2>/dev/null | tr -d " ")',
        'done',
        'exit 0',
        '',
      ].join('\n'));
      git(work, 'add', 'gate.sh');
      git(work, 'commit', '-m', `candidate blocks stage with ${stageMode}`);
      git(work, 'push', 'origin', branch);
      git(work, 'checkout', 'main');

      for (const [label, prefix] of shells) {
        const res = runHs(branch, evPath, prefix);
        assert.notEqual(res.status, 0, `case ${stageMode} (${label}): must fail closed\n${res.stdout}\n${res.stderr}`);
        assert.match(res.stdout + res.stderr, /MERGE_BLOCKED_CI/);
        assert.doesNotMatch(res.stdout + res.stderr, /RESULT: PASS/);
        assert.equal(fs.existsSync(evPath), false, `case ${stageMode} (${label}): forged evidence file must be removed`);
      }
    }
  });
}
