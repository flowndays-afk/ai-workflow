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
