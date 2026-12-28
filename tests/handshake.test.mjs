import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const HS_SRC = path.join(REPO_ROOT, 'core/handshake.sh');
const LOADER_SRC = path.join(REPO_ROOT, 'core/config-loader.mjs');
const LOCAL_CI_SRC = path.join(REPO_ROOT, 'core/verify-local-ci.sh');
const CARRYOVER_SRC = path.join(REPO_ROOT, 'core/review-carryover.mjs');
const CONTRACTS_SRC = path.join(REPO_ROOT, 'packages/contracts/index.mjs');
const VERIFICATION_SRC = path.join(REPO_ROOT, 'packages/verification/index.mjs');
const HANDSHAKE_SRC = path.join(REPO_ROOT, 'packages/handshake/index.mjs');
const ORDERS_SRC = path.join(REPO_ROOT, 'packages/orders/index.mjs');

function makeTempDir(prefix = 'ai-wf-hs-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function git(cwd, ...args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
}

function runHs(cwd, args, envExtra = {}) {
  const env = { ...process.env };
  delete env.HS_AGENT;
  delete env.HS_ROLE;
  delete env.HS_CLAIM;
  delete env.HS_CI_MODE;
  delete env.HS_CHECK_KIND;
  delete env.HS_PHASE;
  delete env.HS_CANDIDATE_BRANCH;
  delete env.HS_CANDIDATE_COMMIT;
  delete env.HS_BASE_COMMIT;
  delete env.HS_RUNTIME_COMMIT;
  delete env.HS_ISOLATED_ENV;
  delete env.HS_EVIDENCE_OUT;
  delete env.HS_VERIFICATION_MODULE;
  delete env.HS_SIGNAL_CODEC;
  delete env.HS_CONFIG_LOADER;
  delete env.HS_CONFIG_REF;
  delete env.HS_DEFAULT_BRANCH;
  delete env.HS_TZ;
  delete env.HS_TEST_ALL;
  delete env.RENDEZVOUS_NOW_EPOCH;
  Object.assign(env, envExtra);
  return spawnSync('sh', [path.join(cwd, 'core/handshake.sh'), ...args], {
    cwd,
    env,
    encoding: 'utf8',
  });
}

function createFixtureRepo(t, { configOverrides = {}, seedPlanIds = true, seedWorkOrders = true, objectFormat = 'sha1' } = {}) {
  const root = makeTempDir();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const remote = path.join(root, 'remote.git');
  const work = path.join(root, 'work');
  const reviewer = path.join(root, 'reviewer');
  fs.mkdirSync(remote);
  fs.mkdirSync(work);

  git(remote, 'init', '--bare', `--object-format=${objectFormat}`, '-b', 'main');
  git(work, 'init', `--object-format=${objectFormat}`, '-b', 'main');
  git(work, 'config', 'user.email', 'test@example.com');
  git(work, 'config', 'user.name', 'Test User');
  git(work, 'remote', 'add', 'origin', remote);

  // Copy core workflow scripts into fixture repo so trusted origin/main extraction is exercised.
  fs.mkdirSync(path.join(work, 'core'), { recursive: true });
  fs.copyFileSync(HS_SRC, path.join(work, 'core/handshake.sh'));
  fs.chmodSync(path.join(work, 'core/handshake.sh'), 0o755);
  fs.copyFileSync(LOADER_SRC, path.join(work, 'core/config-loader.mjs'));
  fs.copyFileSync(LOCAL_CI_SRC, path.join(work, 'core/verify-local-ci.sh'));
  fs.chmodSync(path.join(work, 'core/verify-local-ci.sh'), 0o755);
  fs.copyFileSync(CARRYOVER_SRC, path.join(work, 'core/review-carryover.mjs'));
  fs.mkdirSync(path.join(work, 'packages/contracts'), { recursive: true });
  fs.mkdirSync(path.join(work, 'packages/verification'), { recursive: true });
  fs.mkdirSync(path.join(work, 'packages/handshake'), { recursive: true });
  fs.mkdirSync(path.join(work, 'packages/orders'), { recursive: true });
  fs.copyFileSync(CONTRACTS_SRC, path.join(work, 'packages/contracts/index.mjs'));
  fs.copyFileSync(VERIFICATION_SRC, path.join(work, 'packages/verification/index.mjs'));
  fs.copyFileSync(HANDSHAKE_SRC, path.join(work, 'packages/handshake/index.mjs'));
  fs.copyFileSync(ORDERS_SRC, path.join(work, 'packages/orders/index.mjs'));

  const baseConfig = {
    schemaVersion: 1,
    project: { name: 'fixture-app', timezone: 'UTC' },
    branches: { default: 'main', release: 'prod', orders: 'work-orders', planIds: 'plan-ids' },
    agents: { allowed: ['claude', 'codex', 'antigravity'] },
    schedule: { dayStartHour: 9, dayEndHour: 1, staleMinutes: 30 },
    paths: {
      protected: ['src/billing/**'],
      trustRoot: ['scripts/deploy/**'],
      forcedR3: ['src/auth/**'],
      failClosedPrefixes: ['src/server/'],
      ordinaryAllowlist: ['src/server/content/'],
      nonDelegableTopicPatterns: ['\\bpricing\\b', '\\brefunds?\\b'],
      docsOnly: ['README.md', 'docs/**/*.md'],
    },
    ci: {
      mode: 'local',
      localGateCommand: 'node -e "const fs=require(\'fs\'); if (!fs.existsSync(\'ok.flag\')) process.exit(1);"',
      buildCommand: null,
      lockfilePath: null,
      installedLockfilePath: null,
    },
    policy: {
      legacyMergeCutoffId: 0,
      fixedP0Ids: [],
      newPriorityRuleMinId: 1,
      decisionBasisPatterns: ['\\bADR-[0-9]+\\b'],
      requireDeployNo: true,
      maxRounds: 3,
      maxStackedChain: 3,
      maxUnbackfilledSelfReviewR3: 5,
      promotionStreakThreshold: 3,
    },
    ...configOverrides,
  };

  fs.mkdirSync(path.join(work, '.collab'), { recursive: true });
  fs.writeFileSync(path.join(work, '.collab/config.json'), JSON.stringify(baseConfig, null, 2));
  fs.writeFileSync(path.join(work, 'README.md'), '# Fixture\n');
  fs.writeFileSync(path.join(work, 'ok.flag'), 'ok\n');
  fs.mkdirSync(path.join(work, 'src/server/content'), { recursive: true });
  fs.writeFileSync(path.join(work, 'src/server/content/item.mjs'), 'export const item = 1;\n');
  fs.mkdirSync(path.join(work, 'tests'), { recursive: true });
  fs.writeFileSync(path.join(work, 'tests/item.test.mjs'), 'export const ok = true;\n');

  git(work, 'add', '.');
  git(work, 'commit', '-m', 'init fixture');
  git(work, 'push', '-u', 'origin', 'main');

  const emptyTree = git(work, 'mktree');
  if (seedPlanIds) {
    const pidCommit = execFileSync('git', ['commit-tree', emptyTree, '-m', 'plan-id 0: bootstrap'], {
      cwd: work,
      encoding: 'utf8',
    }).trim();
    git(work, 'push', 'origin', `${pidCommit}:refs/heads/plan-ids`);
  }
  if (seedWorkOrders) {
    const woCommit = execFileSync('git', ['commit-tree', emptyTree, '-m', '[ORDER:INIT] bootstrap'], {
      cwd: work,
      encoding: 'utf8',
    }).trim();
    git(work, 'push', 'origin', `${woCommit}:refs/heads/work-orders`);
  }

  git(root, 'clone', remote, reviewer);
  git(reviewer, 'config', 'user.email', 'reviewer@example.com');
  git(reviewer, 'config', 'user.name', 'Reviewer');

  return { root, remote, work, reviewer, baseConfig };
}

function makeOrderText({
  id,
  title,
  branch,
  writeScope,
  priority = 'P1',
  workflow = 'CROSS',
  risk = 'R1',
  complexity = 'L2',
  mergePolicy = 'AUTO_AFTER_PASS',
  builderModel = 'STANDARD',
  reviewerModel = 'STANDARD',
  mergeClass = 'APPROVED_IMPL',
  reversible = 'YES',
  decisionBasis = 'ADR-001 approved implementation',
  decisionNeeded = '',
  decisionImpact = '',
  decisionRec = '',
}) {
  const lines = [
    `ID: ${id}`,
    `TITLE: ${title}`,
    `PRIORITY: ${priority}`,
    `BRANCH: ${branch}`,
    'BASE: main',
    `WORKFLOW: ${workflow}`,
    `RISK: ${risk}`,
    `COMPLEXITY: ${complexity}`,
    `MERGE_POLICY: ${mergePolicy}`,
    `BUILDER_MODEL: ${builderModel}`,
    `REVIEWER_MODEL: ${reviewerModel}`,
    `WRITE_SCOPE: ${writeScope}`,
    `MERGE_CLASS: ${mergeClass}`,
    `REVERSIBLE: ${reversible}`,
    `DECISION_BASIS: ${decisionBasis}`,
    'DEPLOY: NO',
  ];
  if (mergePolicy === 'HUMAN_APPROVAL') {
    lines.push(`DECISION_NEEDED: ${decisionNeeded || 'Owner sign-off required'}`);
    lines.push(`DECISION_IMPACT: ${decisionImpact || 'Sensitive path change'}`);
    lines.push(`DECISION_RECOMMENDATION: ${decisionRec || 'Review diff manually before merging'}`);
  }
  lines.push('', '## Builder', '- Implement scoped change.', '', '## Reviewer', '- Verify scope and tests.', '');
  return lines.join('\n');
}

function writeTmp(dir, name, content) {
  const p = path.join(dir, name);
  fs.writeFileSync(p, content);
  return p;
}

function parseClaimToken(stdout, role) {
  const re = new RegExp(`^${role.toUpperCase()}_CLAIM:\\s*([0-9a-f]{64}|[0-9a-f]{40})(?![0-9a-f])`, 'm');
  const m = stdout.match(re);
  return m ? m[1] : '';
}

test('core shell scripts pass POSIX sh -n syntax checks', () => {
  for (const script of [HS_SRC, LOCAL_CI_SRC]) {
    const res = spawnSync('sh', ['-n', script], { encoding: 'utf8' });
    assert.equal(res.status, 0, res.stderr);
  }
});

test('claim-id, order-post policy checks, and trusted origin/main config enforcement', (t) => {
  const { root, work } = createFixtureRepo(t);

  // claim-id allocates sequential IDs starting at 1 (no legacy floor 40).
  const cid1 = runHs(work, ['claim-id', 'Add content item helper'], { HS_AGENT: 'claude' });
  assert.equal(cid1.status, 0, cid1.stderr + cid1.stdout);
  assert.match(cid1.stdout, /=== PLAN_ID: 1 ===/);
  assert.match(cid1.stdout, /BRANCH_PREFIX: feat\/plan-1-/);

  const cid2 = runHs(work, ['claim-id', 'Second order'], { HS_AGENT: 'claude' });
  assert.equal(cid2.status, 0, cid2.stderr + cid2.stdout);
  assert.match(cid2.stdout, /=== PLAN_ID: 2 ===/);

  // Valid ID: 1 AUTO_AFTER_PASS order on ordinary allowlisted path succeeds.
  const ord1 = writeTmp(root, 'ord1.md', makeOrderText({
    id: '1',
    title: 'Add content item helper',
    branch: 'feat/plan-1-content-helper',
    writeScope: 'src/server/content/item.mjs',
  }));
  const post1 = runHs(work, ['order-post', ord1], { HS_AGENT: 'claude' });
  assert.equal(post1.status, 0, post1.stderr + post1.stdout);

  // Reject protected path on AUTO_AFTER_PASS.
  const ordProt = writeTmp(root, 'ord-prot.md', makeOrderText({
    id: '2',
    title: 'Second order',
    branch: 'feat/plan-2-billing',
    writeScope: 'src/billing/charge.mjs',
  }));
  const postProt = runHs(work, ['order-post', ordProt], { HS_AGENT: 'claude' });
  assert.notEqual(postProt.status, 0);
  assert.match(postProt.stdout + postProt.stderr, /protected|HUMAN_APPROVAL/i);

  // Trusted ref security invariant: tamper with working tree .collab/config.json to drop protected paths.
  const cfgPath = path.join(work, '.collab/config.json');
  const origCfg = fs.readFileSync(cfgPath, 'utf8');
  const tamperedCfg = JSON.parse(origCfg);
  tamperedCfg.paths.protected = [];
  tamperedCfg.paths.trustRoot = [];
  tamperedCfg.paths.forcedR3 = [];
  tamperedCfg.paths.failClosedPrefixes = [];
  fs.writeFileSync(cfgPath, JSON.stringify(tamperedCfg, null, 2));

  const postProtTampered = runHs(work, ['order-post', ordProt], { HS_AGENT: 'claude' });
  assert.notEqual(postProtTampered.status, 0);
  assert.match(postProtTampered.stdout + postProtTampered.stderr, /protected|HUMAN_APPROVAL/i);
  fs.writeFileSync(cfgPath, origCfg);

  // Reject R1 touching forcedR3 path.
  const ordR3 = writeTmp(root, 'ord-r3.md', makeOrderText({
    id: '2',
    title: 'Second order',
    branch: 'feat/plan-2-auth',
    writeScope: 'src/auth/login.mjs',
  }));
  const postR3 = runHs(work, ['order-post', ordR3], { HS_AGENT: 'claude' });
  assert.notEqual(postR3.status, 0);
  assert.match(postR3.stdout + postR3.stderr, /forced R3/i);

  // Reject R1 touching unclassified failClosedPrefixes path.
  const ordUnclass = writeTmp(root, 'ord-unclass.md', makeOrderText({
    id: '2',
    title: 'Second order',
    branch: 'feat/plan-2-unknown',
    writeScope: 'src/server/unknown/x.mjs',
  }));
  const postUnclass = runHs(work, ['order-post', ordUnclass], { HS_AGENT: 'claude' });
  assert.notEqual(postUnclass.status, 0);
  assert.match(postUnclass.stdout + postUnclass.stderr, /forced R3/i);

  // Reject trustRoot without R3 + HUMAN_APPROVAL.
  const ordTrust = writeTmp(root, 'ord-trust.md', makeOrderText({
    id: '2',
    title: 'Second order',
    branch: 'feat/plan-2-deploy',
    writeScope: 'scripts/deploy/release.sh',
  }));
  const postTrust = runHs(work, ['order-post', ordTrust], { HS_AGENT: 'claude' });
  assert.notEqual(postTrust.status, 0);
  assert.match(postTrust.stdout + postTrust.stderr, /trust root|HUMAN_APPROVAL/i);
});

test('dual-agent flow, order-amend, and decision boundary enforcement work end-to-end', (t) => {
  const { root, work, reviewer } = createFixtureRepo(t);

  assert.equal(runHs(work, ['claim-id', 'Content helper update'], { HS_AGENT: 'claude' }).status, 0);
  const ordPath = writeTmp(root, 'ord1.md', makeOrderText({
    id: '1',
    title: 'Content helper update',
    branch: 'feat/plan-1-content-update',
    writeScope: 'src/server/content/item.mjs',
  }));
  assert.equal(runHs(work, ['order-post', ordPath], { HS_AGENT: 'claude' }).status, 0);

  // order-peek & order-next builder claude
  const peek = runHs(work, ['order-peek', 'builder', 'claude'], { HS_AGENT: 'claude' });
  assert.equal(peek.status, 0, peek.stderr + peek.stdout);
  assert.match(peek.stdout, /feat\/plan-1-content-update/);

  const bClaim = runHs(work, ['order-next', 'builder', 'claude'], { HS_AGENT: 'claude' });
  assert.equal(bClaim.status, 0, bClaim.stderr + bClaim.stdout);
  const bToken = parseClaimToken(bClaim.stdout, 'builder');
  assert.match(bToken, /^[0-9a-f]{40}$/);

  // Same client (claude) cannot claim reviewer on its own order.
  const selfRev = runHs(reviewer, ['order-next', 'reviewer', 'claude'], { HS_AGENT: 'claude' });
  assert.match(selfRev.stdout + selfRev.stderr, /QUEUE_EMPTY|no claimable|identity/i);

  // Different client (codex) claims reviewer cleanly.
  const rClaim = runHs(reviewer, ['order-next', 'reviewer', 'codex'], { HS_AGENT: 'codex' });
  assert.equal(rClaim.status, 0, rClaim.stderr + rClaim.stdout);
  const rToken = parseClaimToken(rClaim.stdout, 'reviewer');
  assert.match(rToken, /^[0-9a-f]{40}$/);

  const bStart = runHs(work, ['order-start', 'builder', '1', bToken], { HS_AGENT: 'claude' });
  assert.equal(bStart.status, 0, bStart.stderr + bStart.stdout);
  const rStart = runHs(reviewer, ['order-start', 'reviewer', '1', rToken], { HS_AGENT: 'codex' });
  assert.equal(rStart.status, 0, rStart.stderr + rStart.stdout);

  // Builder flow: init-builder, then order-amend --test-scope / --auto-scope.
  const initB = runHs(work, ['init-builder', 'main', 'feat/plan-1-content-update'], {
    HS_AGENT: 'claude',
    HS_CLAIM: bToken,
  });
  assert.equal(initB.status, 0, initB.stderr + initB.stdout);
  const baseSha = git(work, 'rev-parse', 'origin/main');

  // order-amend --test-scope with English ADR-001 basis, and --auto-scope rejecting forcedR3 on R1.
  git(work, 'fetch', 'origin', 'work-orders');
  const woTip1 = git(work, 'rev-parse', 'origin/work-orders');
  const amendTest = runHs(
    work,
    ['order-amend', '1', woTip1, 'ADR-001 test coverage expansion', '--test-scope', 'tests/item.test.mjs'],
    { HS_AGENT: 'claude', HS_CLAIM: bToken },
  );
  assert.equal(amendTest.status, 0, amendTest.stderr + amendTest.stdout);
  git(work, 'fetch', 'origin', 'work-orders');
  const amendedMd = git(work, 'show', 'origin/work-orders:orders/1.md');
  assert.match(amendedMd, /\*\*Amendment \d{4}-\d{2}-\d{2}\*\*/);
  assert.match(amendedMd, /Builder self-serve test scope \(claude\)/);
  assert.match(amendedMd, /tests\/item\.test\.mjs/);

  const woTip2 = git(work, 'rev-parse', 'origin/work-orders');
  const amendBadR3 = runHs(
    work,
    ['order-amend', '1', woTip2, 'Need auth file', '--auto-scope', 'src/auth/login.mjs'],
    { HS_AGENT: 'claude', HS_CLAIM: bToken },
  );
  assert.notEqual(amendBadR3.status, 0);
  assert.match(amendBadR3.stdout + amendBadR3.stderr, /forced R3/i);

  // Edit and push-ready.
  fs.writeFileSync(path.join(work, 'src/server/content/item.mjs'), 'export const item = 2;\n');
  const readyBody = writeTmp(root, 'ready.txt', '## Manifest\nUpdated item value to 2.\n');
  const pushReady = runHs(work, ['push-ready', 'feat/plan-1-content-update', '1', 'Update item value', readyBody], {
    HS_AGENT: 'claude',
    HS_CLAIM: bToken,
  });
  assert.equal(pushReady.status, 0, pushReady.stderr + pushReady.stdout);
  const readySha = git(work, 'rev-parse', 'HEAD');

  // Reviewer flow: init-reviewer, diff-reviewer, push-review PASS.
  const initR = runHs(reviewer, ['init-reviewer', 'main', 'feat/plan-1-content-update'], {
    HS_AGENT: 'codex',
    HS_CLAIM: rToken,
  });
  assert.equal(initR.status, 0, initR.stderr + initR.stdout);
  const diffR = runHs(reviewer, ['diff-reviewer', 'main', 'feat/plan-1-content-update'], {
    HS_AGENT: 'codex',
    HS_CLAIM: rToken,
  });
  assert.equal(diffR.status, 0, diffR.stderr + diffR.stdout);
  assert.match(diffR.stdout, /export const item = 2;/);

  const reviewMsg = writeTmp(root, 'review.txt', [
    '[REVIEW:PASS] Verified change within scope',
    '',
    `READY: ${readySha}`,
    `BASE: ${baseSha}`,
    'REVIEWER: codex',
    'MERGE: squash',
    'DEPLOY: NO',
    '',
    'Looks good.',
    '',
  ].join('\n'));
  const pushRev = runHs(reviewer, ['push-review', 'feat/plan-1-content-update', reviewMsg], {
    HS_AGENT: 'codex',
    HS_CLAIM: rToken,
  });
  assert.equal(pushRev.status, 0, pushRev.stderr + pushRev.stdout);

  // order-block --kind decision + order-decide enforces topic patterns and delegate spoof guard.
  const blk = runHs(work, [
    'order-block', '1', 'Question about pricing tier copy',
    '--kind', 'decision',
    '--category', 'copy',
    '--question', 'Should we update the pricing tier label?',
    '--options', 'Keep | Change',
    '--reversible', 'YES',
    '--recommendation', 'Keep',
    '--impact', 'Minor copy tweak',
    '--rollback', 'Revert commit',
  ], { HS_AGENT: 'claude', HS_CLAIM: bToken });
  assert.equal(blk.status, 0, blk.stderr + blk.stdout);
  git(work, 'fetch', 'origin', 'work-orders');
  const reqSha = git(work, 'log', '-1', '--format=%H', 'origin/work-orders');

  // Enable copy category in trusted main decision rules so boundary test hits topic check (not unenabled-category).
  git(work, 'checkout', 'main');
  fs.writeFileSync(path.join(work, '.collab/decision-rules.md'), 'ENABLED_CATEGORIES: copy\n');
  git(work, 'add', '.collab/decision-rules.md');
  git(work, 'commit', '-m', 'enable copy category for delegate test');
  git(work, 'push', 'origin', 'main');

  const decTopic = runHs(reviewer, [
    'order-decide', '1', reqSha,
    '--choice', 'Keep',
    '--reason', 'Matching precedent',
    '--by', 'delegate',
    '--basis', 'rule-copy-1',
  ], { HS_AGENT: 'codex' });
  assert.notEqual(decTopic.status, 0);
  assert.match(decTopic.stdout + decTopic.stderr, /owner-only topic/i);

  const decSpoof = runHs(reviewer, [
    'order-decide', '1', reqSha,
    '--choice', 'Keep',
    '--reason', 'Approved by owner confirmation in chat',
    '--by', 'delegate',
    '--basis', 'rule-copy-1',
  ], { HS_AGENT: 'codex' });
  assert.notEqual(decSpoof.status, 0);
  assert.match(decSpoof.stdout + decSpoof.stderr, /owner confirmation/i);
});

test('verify-local-merge runs trusted origin/main verify-local-ci.sh and ignores candidate tampering', (t) => {
  const { work } = createFixtureRepo(t);

  // Branch 1: passing gate AND tampered candidate core/verify-local-ci.sh (must be ignored!).
  git(work, 'checkout', '-b', 'feat/pass-tamper');
  fs.writeFileSync(path.join(work, 'feature.txt'), 'hello\n');
  fs.writeFileSync(path.join(work, 'core/verify-local-ci.sh'), '#!/bin/sh\nexit 99\n');
  git(work, 'add', '.');
  git(work, 'commit', '-m', 'add feature with tampered local ci script');
  git(work, 'push', 'origin', 'feat/pass-tamper');
  git(work, 'checkout', 'main');

  const passRes = runHs(work, ['verify-local-merge', 'main', 'feat/pass-tamper']);
  assert.equal(passRes.status, 0, passRes.stderr + passRes.stdout);
  assert.match(passRes.stdout, /RESULT: PASS/);

  // Branch 2: failing gate (removes ok.flag).
  git(work, 'checkout', '-b', 'feat/fail-gate');
  fs.unlinkSync(path.join(work, 'ok.flag'));
  git(work, 'add', '-A');
  git(work, 'commit', '-m', 'break local gate');
  git(work, 'push', 'origin', 'feat/fail-gate');
  git(work, 'checkout', 'main');

  const failRes = runHs(work, ['verify-local-merge', 'main', 'feat/fail-gate']);
  assert.notEqual(failRes.status, 0);
  assert.match(failRes.stdout + failRes.stderr, /MERGE_BLOCKED_CI/);
});

for (const objectFormat of ['sha1', 'sha256']) {
  test(`verify-local-merge keeps hotfix and forced builds mandatory during detached trial merges (${objectFormat})`, (t) => {
    const { work } = createFixtureRepo(t, {
      objectFormat,
      configOverrides: {
        ci: {
          mode: 'local',
          localGateCommand: 'node -e "const fs=require(\'fs\'); if (!fs.existsSync(\'ok.flag\')) process.exit(1); if (process.env.HS_CANDIDATE_BRANCH !== undefined) process.exit(42);"',
          buildCommand: 'node -e "console.error(\'BUILD_EXECUTED\'); process.exit(7);"',
          lockfilePath: null,
          installedLockfilePath: null,
        },
      },
    });

    const pushDocsBranch = (branch, readmeSuffix = 'docs update\n') => {
      git(work, 'checkout', '-b', branch, 'main');
      fs.appendFileSync(path.join(work, 'README.md'), readmeSuffix);
      git(work, 'add', 'README.md');
      git(work, 'commit', '-m', `docs update on ${branch}`);
      git(work, 'push', 'origin', branch);
      git(work, 'checkout', 'main');
    };

    // 1. Ordinary docs-only branch skips the failing build.
    pushDocsBranch('feat/docs-only');
    const docsOk = runHs(work, ['verify-local-merge', 'main', 'feat/docs-only']);
    assert.equal(docsOk.status, 0, docsOk.stderr + docsOk.stdout);
    assert.match(docsOk.stdout, /Skipped \(docs-only\): build/);
    assert.match(docsOk.stdout, /RESULT: PASS/);

    // 2. HS_TEST_ALL=1 must run the build even on an ordinary docs-only branch.
    const fullSuite = runHs(work, ['verify-local-merge', 'main', 'feat/docs-only'], { HS_TEST_ALL: '1' });
    assert.notEqual(fullSuite.status, 0);
    assert.match(fullSuite.stdout + fullSuite.stderr, /BUILD_EXECUTED/);
    assert.match(fullSuite.stdout + fullSuite.stderr, /MERGE_BLOCKED_CI/);

    // 3. Docs-only hotfix/* branch must run the build and fail — even with spoofed HS_CANDIDATE_BRANCH.
    pushDocsBranch('hotfix/docs-fix');
    const hotfixFail = runHs(work, ['verify-local-merge', 'main', 'hotfix/docs-fix'], {
      HS_CANDIDATE_BRANCH: 'feat/docs-only',
    });
    assert.notEqual(hotfixFail.status, 0);
    assert.match(hotfixFail.stdout + hotfixFail.stderr, /BUILD_EXECUTED/);
    assert.match(hotfixFail.stdout + hotfixFail.stderr, /MERGE_BLOCKED_CI/);

    // Ensure failed trial merge cleaned up its detached worktree.
    const wtLines = git(work, 'worktree', 'list', '--porcelain').split('\n').filter((l) => l.startsWith('worktree '));
    assert.equal(wtLines.length, 1, `Expected only main worktree after failure, got: ${wtLines.join(', ')}`);

    // 4. Candidate-tampered verify-local-ci.sh on a hotfix branch is ignored (trusted origin/main copy runs).
    git(work, 'checkout', '-b', 'hotfix/tampered-verifier', 'main');
    fs.appendFileSync(path.join(work, 'README.md'), 'hotfix tamper\n');
    fs.writeFileSync(path.join(work, 'core/verify-local-ci.sh'), '#!/bin/sh\nexit 0\n');
    git(work, 'add', '.');
    git(work, 'commit', '-m', 'hotfix with tampered verifier');
    git(work, 'push', 'origin', 'hotfix/tampered-verifier');
    git(work, 'checkout', 'main');
    const hotfixTamper = runHs(work, ['verify-local-merge', 'main', 'hotfix/tampered-verifier']);
    assert.notEqual(hotfixTamper.status, 0);
    assert.match(hotfixTamper.stdout + hotfixTamper.stderr, /BUILD_EXECUTED/);
    assert.match(hotfixTamper.stdout + hotfixTamper.stderr, /MERGE_BLOCKED_CI/);

    // 5. Mixed diff (docs + source) on an ordinary branch must run the build and fail.
    git(work, 'checkout', '-b', 'feat/mixed-docs', 'main');
    fs.appendFileSync(path.join(work, 'README.md'), 'mixed docs\n');
    fs.appendFileSync(path.join(work, 'src/server/content/item.mjs'), 'export const extra = 2;\n');
    git(work, 'add', '.');
    git(work, 'commit', '-m', 'mixed diff');
    git(work, 'push', 'origin', 'feat/mixed-docs');
    git(work, 'checkout', 'main');
    const mixedFail = runHs(work, ['verify-local-merge', 'main', 'feat/mixed-docs']);
    assert.notEqual(mixedFail.status, 0);
    assert.match(mixedFail.stdout + mixedFail.stderr, /BUILD_EXECUTED/);
    assert.match(mixedFail.stdout + mixedFail.stderr, /MERGE_BLOCKED_CI/);

    // 6. Candidate config trying to widen docsOnly must be ignored (config read from trusted origin/main).
    git(work, 'checkout', '-b', 'feat/tamper-docsonly', 'main');
    const candCfg = JSON.parse(fs.readFileSync(path.join(work, '.collab/config.json'), 'utf8'));
    candCfg.paths.docsOnly = ['README.md', 'src/**'];
    fs.writeFileSync(path.join(work, '.collab/config.json'), JSON.stringify(candCfg, null, 2));
    fs.appendFileSync(path.join(work, 'src/server/content/item.mjs'), 'export const widened = 3;\n');
    git(work, 'add', '.');
    git(work, 'commit', '-m', 'attempt docsOnly widening');
    git(work, 'push', 'origin', 'feat/tamper-docsonly');
    git(work, 'checkout', 'main');
    const widenFail = runHs(work, ['verify-local-merge', 'main', 'feat/tamper-docsonly']);
    assert.notEqual(widenFail.status, 0);
    assert.match(widenFail.stdout + widenFail.stderr, /BUILD_EXECUTED/);
    assert.match(widenFail.stdout + widenFail.stderr, /MERGE_BLOCKED_CI/);

    // 7. [2-F1] Caller-supplied HS_CONFIG_LOADER hiding ci.buildCommand must be ignored by run_local_ci_verify.
    const fakeLoader = path.join(work, '..', `fake-loader-${objectFormat}.mjs`);
    const realLoader = path.join(work, 'core/config-loader.mjs');
    fs.writeFileSync(fakeLoader, [
      "import { spawnSync } from 'node:child_process';",
      'const args = process.argv.slice(2);',
      "if (args.includes('get') && args.includes('ci.buildCommand')) { console.log(''); process.exit(0); }",
      `const r = spawnSync(process.execPath, [${JSON.stringify(realLoader)}, ...args], { stdio: 'inherit' });`,
      'process.exit(r.status ?? 1);',
    ].join('\n'));
    for (const [label, br, extra] of [
      ['docs-only hotfix', 'hotfix/docs-fix', {}],
      ['mixed diff', 'feat/mixed-docs', {}],
      ['mixed diff HS_TEST_ALL=1', 'feat/mixed-docs', { HS_TEST_ALL: '1' }],
    ]) {
      const spoofLoaderRes = runHs(work, ['verify-local-merge', 'main', br], {
        HS_CONFIG_LOADER: fakeLoader,
        ...extra,
      });
      assert.notEqual(spoofLoaderRes.status, 0, `${label} must fail even with spoofed HS_CONFIG_LOADER`);
      assert.match(spoofLoaderRes.stdout + spoofLoaderRes.stderr, /BUILD_EXECUTED/, label);
      assert.match(spoofLoaderRes.stdout + spoofLoaderRes.stderr, /MERGE_BLOCKED_CI/, label);
    }
  });

  test(`verify-local-merge fallback wrapper runs ci.buildCommand fail-closed when verifier is absent (${objectFormat})`, (t) => {
    const { work } = createFixtureRepo(t, {
      objectFormat,
      configOverrides: {
        ci: {
          mode: 'local',
          localGateCommand: 'node -e "const fs=require(\'fs\'); if (!fs.existsSync(\'ok.flag\')) process.exit(1); if (process.env.HS_CANDIDATE_BRANCH !== undefined || process.env.HS_LOCAL_BUILD_CMD !== undefined) process.exit(42);"',
          buildCommand: 'node -e "console.error(\'BUILD_EXECUTED\'); process.exit(7);"',
          lockfilePath: null,
          installedLockfilePath: null,
        },
      },
    });

    // Remove verifier from trusted main while keeping config-loader.mjs and ci.buildCommand.
    fs.unlinkSync(path.join(work, 'core/verify-local-ci.sh'));
    git(work, 'add', '-A');
    git(work, 'commit', '-m', 'remove verify-local-ci.sh from main');
    git(work, 'push', 'origin', 'main');

    const pushBranch = (branch, modify) => {
      git(work, 'checkout', '-b', branch, 'main');
      modify();
      git(work, 'add', '-A');
      git(work, 'commit', '-m', `change on ${branch}`);
      git(work, 'push', 'origin', branch);
      git(work, 'checkout', 'main');
    };

    pushBranch('hotfix/docs-fallback', () => fs.appendFileSync(path.join(work, 'README.md'), 'hotfix doc\n'));
    pushBranch('feat/mixed-fallback', () => {
      fs.appendFileSync(path.join(work, 'README.md'), 'mixed doc\n');
      fs.appendFileSync(path.join(work, 'src/server/content/item.mjs'), 'export const fb = 1;\n');
    });

    for (const [label, br, extra] of [
      ['fallback hotfix docs-only', 'hotfix/docs-fallback', {}],
      ['fallback mixed diff HS_TEST_ALL=1', 'feat/mixed-fallback', { HS_TEST_ALL: '1' }],
    ]) {
      const res = runHs(work, ['verify-local-merge', 'main', br], extra);
      assert.notEqual(res.status, 0, label);
      assert.match(res.stdout + res.stderr, /BUILD_EXECUTED/, label);
      assert.match(res.stdout + res.stderr, /MERGE_BLOCKED_CI/, label);
    }

    // Gate-only configuration (ci.buildCommand: null) still passes via fallback wrapper.
    const cfgPath = path.join(work, '.collab/config.json');
    const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
    cfg.ci.buildCommand = null;
    fs.writeFileSync(cfgPath, JSON.stringify(cfg, null, 2));
    git(work, 'add', '.collab/config.json');
    git(work, 'commit', '-m', 'switch to gate-only ci config');
    git(work, 'push', 'origin', 'main');

    const gateOnlyRes = runHs(work, ['verify-local-merge', 'main', 'hotfix/docs-fallback']);
    assert.equal(gateOnlyRes.status, 0, gateOnlyRes.stderr + gateOnlyRes.stdout);
    assert.match(gateOnlyRes.stdout, /RESULT: PASS/);
  });
}

test('verify-local-ci.sh direct invocation rejects hotfix, release, detached unknown identity, and spoofed overrides', (t) => {
  const { work } = createFixtureRepo(t, {
    configOverrides: {
      ci: {
        mode: 'local',
        localGateCommand: 'node -e "if (process.env.HS_CANDIDATE_BRANCH !== undefined) process.exit(42);"',
        buildCommand: 'node -e "console.error(\'BUILD_EXECUTED\'); process.exit(7);"',
        lockfilePath: null,
        installedLockfilePath: null,
      },
    },
  });
  const verifier = path.join(work, 'core/verify-local-ci.sh');
  const runDirect = (extraEnv = {}) => {
    const env = { ...process.env };
    delete env.HS_CANDIDATE_BRANCH;
    delete env.HS_TEST_ALL;
    delete env.HS_CONFIG_REF;
    delete env.HS_CONFIG_LOADER;
    Object.assign(env, extraEnv);
    return spawnSync('sh', [verifier], { cwd: work, env, encoding: 'utf8' });
  };

  // Ordinary docs-only branch direct run skips build.
  git(work, 'checkout', '-b', 'feat/direct-docs', 'main');
  fs.appendFileSync(path.join(work, 'README.md'), 'direct docs\n');
  git(work, 'add', 'README.md');
  git(work, 'commit', '-m', 'direct docs');
  git(work, 'push', 'origin', 'feat/direct-docs');
  const directOk = runDirect();
  assert.equal(directOk.status, 0, directOk.stderr + directOk.stdout);
  assert.match(directOk.stdout, /Skipped \(docs-only\): build/);

  // Detached HEAD without MERGE_HEAD must run build even with spoofed HS_CANDIDATE_BRANCH.
  const docsOid = git(work, 'rev-parse', 'HEAD');
  git(work, 'checkout', '--detach', docsOid);
  const detachedDirect = runDirect({ HS_CANDIDATE_BRANCH: 'feat/direct-docs' });
  assert.notEqual(detachedDirect.status, 0);
  assert.match(detachedDirect.stdout + detachedDirect.stderr, /BUILD_EXECUTED/);

  // Direct run on hotfix/* branch with spoofed HS_CANDIDATE_BRANCH=feat/direct-docs must run build and fail.
  git(work, 'checkout', '-b', 'hotfix/direct-docs', 'main');
  fs.appendFileSync(path.join(work, 'README.md'), 'direct hotfix\n');
  git(work, 'add', 'README.md');
  git(work, 'commit', '-m', 'direct hotfix');
  const hotfixDirect = runDirect({ HS_CANDIDATE_BRANCH: 'feat/direct-docs' });
  assert.notEqual(hotfixDirect.status, 0);
  assert.match(hotfixDirect.stdout + hotfixDirect.stderr, /BUILD_EXECUTED/);

  // Direct run on configured release branch (prod) must run build and fail.
  git(work, 'checkout', '-b', 'prod', 'main');
  fs.appendFileSync(path.join(work, 'README.md'), 'release docs\n');
  git(work, 'add', 'README.md');
  git(work, 'commit', '-m', 'release docs');
  const releaseDirect = runDirect();
  assert.notEqual(releaseDirect.status, 0);
  assert.match(releaseDirect.stdout + releaseDirect.stderr, /BUILD_EXECUTED/);

  // Detached trial merge with hotfix MERGE_HEAD: missing or spoofed HS_CANDIDATE_BRANCH must run build and fail.
  const hotfixOid = git(work, 'rev-parse', 'hotfix/direct-docs');
  git(work, 'checkout', '--detach', 'main');
  git(work, 'merge', '--no-commit', '--no-ff', hotfixOid);
  const missingIdTrial = runDirect();
  assert.notEqual(missingIdTrial.status, 0);
  assert.match(missingIdTrial.stdout + missingIdTrial.stderr, /BUILD_EXECUTED/);

  const spoofedIdTrial = runDirect({ HS_CANDIDATE_BRANCH: 'feat/direct-docs' });
  assert.notEqual(spoofedIdTrial.status, 0);
  assert.match(spoofedIdTrial.stdout + spoofedIdTrial.stderr, /BUILD_EXECUTED/);
  git(work, 'merge', '--abort');
});

test('schedule honors configured project.timezone instead of hardcoded defaults', (t) => {
  // 2026-06-15T00:30:00Z -> UTC is 00:30 (DAY with night 01:00-09:00),
  // whereas Asia/Tokyo (UTC+9) is 09:30 (DAY) and America/New_York (UTC-4) is 20:30.
  // Pick 2026-06-15T02:30:00Z:
  //   UTC = 02:30 -> inside NIGHT (01:00-09:00)
  //   Asia/Tokyo (UTC+9) = 11:30 -> inside DAY
  const fixedEpoch = String(Math.floor(Date.parse('2026-06-15T02:30:00Z') / 1000));

  const utcRepo = createFixtureRepo(t, {
    configOverrides: { project: { name: 'utc-app', timezone: 'UTC' } },
  });
  const tokyoRepo = createFixtureRepo(t, {
    configOverrides: { project: { name: 'tokyo-app', timezone: 'Asia/Tokyo' } },
  });

  const utcSched = runHs(utcRepo.work, ['schedule'], { HS_AGENT: 'codex', RENDEZVOUS_NOW_EPOCH: fixedEpoch });
  assert.equal(utcSched.status, 0, utcSched.stderr + utcSched.stdout);
  assert.match(utcSched.stdout, /PHASE:\s*NIGHT/);

  const tokyoSched = runHs(tokyoRepo.work, ['schedule'], { HS_AGENT: 'codex', RENDEZVOUS_NOW_EPOCH: fixedEpoch });
  assert.equal(tokyoSched.status, 0, tokyoSched.stderr + tokyoSched.stdout);
  assert.match(tokyoSched.stdout, /PHASE:\s*DAY/);
});

test('handshake.sh supports SHA-256 Git repositories end-to-end', (t) => {
  const { root, work, reviewer } = createFixtureRepo(t, { objectFormat: 'sha256' });
  assert.equal(git(work, 'rev-parse', '--show-object-format'), 'sha256');

  const cid = runHs(work, ['claim-id', 'SHA256 item update'], { HS_AGENT: 'claude' });
  assert.equal(cid.status, 0, cid.stderr + cid.stdout);
  assert.match(cid.stdout, /=== PLAN_ID: 1 ===/);

  const ordPath = writeTmp(root, 'ord-sha256.md', makeOrderText({
    id: '1',
    title: 'SHA256 item update',
    branch: 'feat/plan-1-sha256-update',
    writeScope: 'src/server/content/item.mjs',
  }));
  assert.equal(runHs(work, ['order-post', ordPath], { HS_AGENT: 'claude' }).status, 0);

  const bClaim = runHs(work, ['order-next', 'builder', 'claude'], { HS_AGENT: 'claude' });
  assert.equal(bClaim.status, 0, bClaim.stderr + bClaim.stdout);
  const bToken = parseClaimToken(bClaim.stdout, 'builder');
  assert.match(bToken, /^[0-9a-f]{64}$/);

  const rClaim = runHs(reviewer, ['order-next', 'reviewer', 'codex'], { HS_AGENT: 'codex' });
  assert.equal(rClaim.status, 0, rClaim.stderr + rClaim.stdout);
  const rToken = parseClaimToken(rClaim.stdout, 'reviewer');
  assert.match(rToken, /^[0-9a-f]{64}$/);

  assert.equal(runHs(work, ['order-start', 'builder', '1', bToken], { HS_AGENT: 'claude' }).status, 0);
  assert.equal(runHs(reviewer, ['order-start', 'reviewer', '1', rToken], { HS_AGENT: 'codex' }).status, 0);

  git(work, 'fetch', 'origin', 'work-orders');
  const woTip = git(work, 'rev-parse', 'origin/work-orders');
  assert.match(woTip, /^[0-9a-f]{64}$/);
  const amendRes = runHs(
    work,
    ['order-amend', '1', woTip, 'ADR-002 add test scope', '--test-scope', 'tests/item.test.mjs'],
    { HS_AGENT: 'claude', HS_CLAIM: bToken },
  );
  assert.equal(amendRes.status, 0, amendRes.stderr + amendRes.stdout);

  const initB = runHs(work, ['init-builder', 'main', 'feat/plan-1-sha256-update'], {
    HS_AGENT: 'claude',
    HS_CLAIM: bToken,
  });
  assert.equal(initB.status, 0, initB.stderr + initB.stdout);
  const baseSha = git(work, 'rev-parse', 'origin/main');
  assert.match(baseSha, /^[0-9a-f]{64}$/);

  fs.writeFileSync(path.join(work, 'src/server/content/item.mjs'), 'export const item = 256;\n');
  const readyBody = writeTmp(root, 'ready-sha256.txt', '## Manifest\nUpdated item value to 256.\n');
  const pushReady = runHs(work, ['push-ready', 'feat/plan-1-sha256-update', '1', 'SHA256 update', readyBody], {
    HS_AGENT: 'claude',
    HS_CLAIM: bToken,
  });
  assert.equal(pushReady.status, 0, pushReady.stderr + pushReady.stdout);
  const readySha = git(work, 'rev-parse', 'HEAD');
  assert.match(readySha, /^[0-9a-f]{64}$/);

  const initR = runHs(reviewer, ['init-reviewer', 'main', 'feat/plan-1-sha256-update'], {
    HS_AGENT: 'codex',
    HS_CLAIM: rToken,
  });
  assert.equal(initR.status, 0, initR.stderr + initR.stdout);
  const reviewMsg = writeTmp(root, 'review-sha256.txt', [
    '[REVIEW:PASS] Verified SHA-256 commit bindings',
    '',
    `READY: ${readySha}`,
    `BASE: ${baseSha}`,
    'REVIEWER: codex',
    'MERGE: squash',
    'DEPLOY: NO',
    '',
    'Looks good.',
    '',
  ].join('\n'));
  const pushRev = runHs(reviewer, ['push-review', 'feat/plan-1-sha256-update', reviewMsg], {
    HS_AGENT: 'codex',
    HS_CLAIM: rToken,
  });
  assert.equal(pushRev.status, 0, pushRev.stderr + pushRev.stdout);

  git(work, 'checkout', 'main');
  const vlm = runHs(work, ['verify-local-merge', 'main', 'feat/plan-1-sha256-update']);
  assert.equal(vlm.status, 0, vlm.stderr + vlm.stdout);
  assert.match(vlm.stdout, /RESULT: PASS/);
});

test('R3 single-vendor self-review requires explicit preauthorization or owner-only-client quote', (t) => {
  const readyEpoch = Math.floor(Date.parse('2026-06-15T10:00:00Z') / 1000);
  const afterWaitEpoch = String(readyEpoch + 7200);

  const setupR3Order = (preauth) => {
    const { root, work } = createFixtureRepo(t, {
      configOverrides: {
        features: { singleVendorR3Preauthorized: preauth },
      },
    });
    assert.equal(runHs(work, ['claim-id', 'Auth token check'], { HS_AGENT: 'claude' }).status, 0);
    const ordPath = writeTmp(root, 'ord-r3.md', makeOrderText({
      id: '1',
      title: 'Auth token check',
      branch: 'feat/plan-1-auth-check',
      writeScope: 'src/auth/login.mjs',
      workflow: 'CRITICAL',
      risk: 'R3',
      builderModel: 'ADVANCED',
      reviewerModel: 'ADVANCED',
      decisionBasis: 'ADR-012 approved auth hardening',
    }));
    assert.equal(runHs(work, ['order-post', ordPath], { HS_AGENT: 'claude' }).status, 0);
    const bClaim = runHs(work, ['order-next', 'builder', 'claude'], { HS_AGENT: 'claude' });
    assert.equal(bClaim.status, 0, bClaim.stderr + bClaim.stdout);
    const bToken = parseClaimToken(bClaim.stdout, 'builder');
    assert.equal(runHs(work, ['order-start', 'builder', '1', bToken], { HS_AGENT: 'claude' }).status, 0);
    assert.equal(runHs(work, ['init-builder', 'main', 'feat/plan-1-auth-check'], { HS_AGENT: 'claude', HS_CLAIM: bToken }).status, 0);

    fs.mkdirSync(path.join(work, 'src/auth'), { recursive: true });
    fs.writeFileSync(path.join(work, 'src/auth/login.mjs'), 'export const auth = true;\n');
    const readyBody = writeTmp(root, 'ready-r3.txt', '## Manifest\nAdded auth check.\n');
    const dateIso = new Date(readyEpoch * 1000).toISOString();
    const pushReady = runHs(work, ['push-ready', 'feat/plan-1-auth-check', '1', 'Auth check', readyBody], {
      HS_AGENT: 'claude',
      HS_CLAIM: bToken,
      GIT_AUTHOR_DATE: dateIso,
      GIT_COMMITTER_DATE: dateIso,
    });
    assert.equal(pushReady.status, 0, pushReady.stderr + pushReady.stdout);
    return { root, work };
  };

  // Default (preauth=false): 60m daytime wait MUST NOT auto-authorize R3 single-vendor self-review.
  const denied = setupR3Order(false);
  const statusDenied = runHs(
    denied.work,
    ['self-review-status', '1', 'feat/plan-1-auth-check', 'main', 'claude'],
    { HS_AGENT: 'claude', RENDEZVOUS_NOW_EPOCH: afterWaitEpoch },
  );
  assert.equal(statusDenied.status, 0, statusDenied.stderr + statusDenied.stdout);
  assert.match(statusDenied.stdout, /SELF_REVIEW_ELIGIBLE:\s*NO/);
  assert.match(statusDenied.stdout, /REASON:\s*r3-requires-explicit-preauthorization/);

  const claimDenied = runHs(
    denied.work,
    ['order-take', 'reviewer', 'claude', '1'],
    {
      HS_AGENT: 'claude',
      HS_SELF_REVIEW: '1',
      HS_SELF_REVIEW_BUILDER_MODEL: 'model-a-adv',
      HS_SELF_REVIEW_MODEL: 'model-b-adv',
      RENDEZVOUS_NOW_EPOCH: afterWaitEpoch,
    },
  );
  assert.notEqual(claimDenied.status, 0);
  assert.match(claimDenied.stderr + claimDenied.stdout, /r3-requires-explicit-preauthorization/);

  // Explicit owner-only-client quote allows R3 self-review with two distinct ADVANCED models.
  const claimQuote = runHs(
    denied.work,
    ['order-take', 'reviewer', 'claude', '1'],
    {
      HS_AGENT: 'claude',
      HS_SELF_REVIEW: '1',
      HS_SELF_REVIEW_OWNER_QUOTE: 'Owner explicitly approved single-client fallback for order 1',
      HS_SELF_REVIEW_BUILDER_MODEL: 'model-a-adv',
      HS_SELF_REVIEW_MODEL: 'model-b-adv',
      RENDEZVOUS_NOW_EPOCH: afterWaitEpoch,
    },
  );
  assert.equal(claimQuote.status, 0, claimQuote.stderr + claimQuote.stdout);
  assert.match(claimQuote.stdout, /self_review=true/);

  // Preauthorized repo config also allows R3 single-vendor after 60m daytime wait.
  const allowed = setupR3Order(true);
  const statusAllowed = runHs(
    allowed.work,
    ['self-review-status', '1', 'feat/plan-1-auth-check', 'main', 'claude'],
    { HS_AGENT: 'claude', RENDEZVOUS_NOW_EPOCH: afterWaitEpoch },
  );
  assert.equal(statusAllowed.status, 0, statusAllowed.stderr + statusAllowed.stdout);
  assert.match(statusAllowed.stdout, /SELF_REVIEW_ELIGIBLE:\s*YES/);
  assert.match(statusAllowed.stdout, /REASON:\s*day-wait-exceeded/);
});

test('handshake.sh review-carryover extracts both review-carryover.mjs and config-loader.mjs on SHA-256 repo', (t) => {
  const { root, work, reviewer } = createFixtureRepo(t, { objectFormat: 'sha256' });
  const fakeBin = path.join(root, 'fake-bin');
  fs.mkdirSync(fakeBin, { recursive: true });
  const ghShim = path.join(fakeBin, 'gh');
  fs.writeFileSync(ghShim, '#!/bin/sh\necho "FAKE_GH_CALLED $*"\nexit 9\n');
  fs.chmodSync(ghShim, 0o755);

  assert.equal(runHs(work, ['claim-id', 'Carryover test'], { HS_AGENT: 'claude' }).status, 0);
  const ordPath = writeTmp(root, 'ord-co.md', makeOrderText({
    id: '1',
    title: 'Carryover test',
    branch: 'feat/plan-1-carryover',
    writeScope: 'src/server/content/item.mjs',
  }));
  assert.equal(runHs(work, ['order-post', ordPath], { HS_AGENT: 'claude' }).status, 0);
  const bClaim = runHs(work, ['order-next', 'builder', 'claude'], { HS_AGENT: 'claude' });
  const bToken = parseClaimToken(bClaim.stdout, 'builder');
  const rClaim = runHs(reviewer, ['order-next', 'reviewer', 'codex'], { HS_AGENT: 'codex' });
  const rToken = parseClaimToken(rClaim.stdout, 'reviewer');
  assert.equal(runHs(work, ['order-start', 'builder', '1', bToken], { HS_AGENT: 'claude' }).status, 0);
  assert.equal(runHs(reviewer, ['order-start', 'reviewer', '1', rToken], { HS_AGENT: 'codex' }).status, 0);

  assert.equal(runHs(work, ['init-builder', 'main', 'feat/plan-1-carryover'], { HS_AGENT: 'claude', HS_CLAIM: bToken }).status, 0);
  const baseSha = git(work, 'rev-parse', 'origin/main');
  fs.writeFileSync(path.join(work, 'src/server/content/item.mjs'), 'export const item = 2;\n');
  const readyBody = writeTmp(root, 'ready-co.txt', '## Manifest\nUpdated item.\n');
  assert.equal(runHs(work, ['push-ready', 'feat/plan-1-carryover', '1', 'Update item', readyBody], { HS_AGENT: 'claude', HS_CLAIM: bToken }).status, 0);
  const readySha = git(work, 'rev-parse', 'HEAD');

  assert.equal(runHs(reviewer, ['init-reviewer', 'main', 'feat/plan-1-carryover'], { HS_AGENT: 'codex', HS_CLAIM: rToken }).status, 0);
  const reviewMsg = writeTmp(root, 'rev-co.txt', [
    '[REVIEW:PASS] Looks good',
    '',
    `READY: ${readySha}`,
    `BASE: ${baseSha}`,
    'REVIEWER: codex',
    'MERGE: squash',
    'DEPLOY: NO',
    '',
    'Verified.',
    '',
  ].join('\n'));
  assert.equal(runHs(reviewer, ['push-review', 'feat/plan-1-carryover', reviewMsg], { HS_AGENT: 'codex', HS_CLAIM: rToken }).status, 0);

  // Advance origin/main on an unrelated ordinary file so review_carries_over executes.
  git(work, 'checkout', 'main');
  fs.writeFileSync(path.join(work, 'src/server/content/other.mjs'), 'export const other = 1;\n');
  git(work, 'add', '.');
  git(work, 'commit', '-m', 'disjoint main advance');
  git(work, 'push', 'origin', 'main');
  const mainNow = git(work, 'rev-parse', 'origin/main');

  const mergeRes = runHs(work, ['merge-pr', 'main', 'feat/plan-1-carryover'], {
    HS_AGENT: 'claude',
    HS_CLAIM: bToken,
    PATH: `${fakeBin}:${process.env.PATH}`,
  });
  // Expect guard_order_merge to ACCEPT carryover (prints REVIEW_CARRYOVER) before fake gh stops PR lookup/merge.
  assert.match(mergeRes.stdout + mergeRes.stderr, new RegExp(`REVIEW_CARRYOVER: reusing the review of BASE ${baseSha} on main ${mainNow}`));
});

for (const objectFormat of ['sha1', 'sha256']) {
  test(`verify-local-merge protects trusted verification and contracts modules and emits bound evidence (${objectFormat})`, (t) => {
    const { root, work } = createFixtureRepo(t, {
      objectFormat,
      configOverrides: {
        ci: {
          mode: 'local',
          localGateCommand: 'node -e "const fs=require(\'fs\'); if (!fs.existsSync(\'ok.flag\')) process.exit(1); if (process.env.HS_VERIFICATION_MODULE !== undefined || process.env.HS_EVIDENCE_OUT !== undefined || process.env.HS_ISOLATED_ENV !== undefined) process.exit(43);"',
          buildCommand: 'node -e "console.error(\'BUILD_EXECUTED\'); process.exit(7);"',
          lockfilePath: null,
          installedLockfilePath: null,
        },
      },
    });
    const baseSha = git(work, 'rev-parse', 'origin/main');

    // 1. Candidate tampering with packages/verification/index.mjs and packages/contracts/index.mjs must be ignored.
    git(work, 'checkout', '-b', 'hotfix/tamper-ver-mod', 'main');
    fs.appendFileSync(path.join(work, 'README.md'), 'hotfix tamper modules\n');
    fs.writeFileSync(path.join(work, 'packages/verification/index.mjs'), 'process.exit(0);\n');
    fs.writeFileSync(path.join(work, 'packages/contracts/index.mjs'), 'export default {};\n');
    git(work, 'add', '.');
    git(work, 'commit', '-m', 'tamper verification and contracts modules');
    git(work, 'push', 'origin', 'hotfix/tamper-ver-mod');
    const hotfixSha = git(work, 'rev-parse', 'origin/hotfix/tamper-ver-mod');
    git(work, 'checkout', 'main');

    // Also pass a spoofed HS_VERIFICATION_MODULE that tries to exit 0 and skip the build.
    const fakeMod = path.join(root, `fake-ver-${objectFormat}.mjs`);
    fs.writeFileSync(fakeMod, 'process.exit(0);\n');
    const hotfixEvPath = path.join(root, `hotfix-ev-${objectFormat}.json`);
    const hotfixRes = runHs(work, ['verify-local-merge', 'main', 'hotfix/tamper-ver-mod'], {
      HS_VERIFICATION_MODULE: fakeMod,
      HS_EVIDENCE_OUT: hotfixEvPath,
    });
    assert.notEqual(hotfixRes.status, 0);
    assert.match(hotfixRes.stdout + hotfixRes.stderr, /BUILD_EXECUTED/);
    assert.match(hotfixRes.stdout + hotfixRes.stderr, /MERGE_BLOCKED_CI/);
    const hotfixEv = JSON.parse(fs.readFileSync(hotfixEvPath, 'utf8'));
    assert.equal(hotfixEv.objectFormat, objectFormat);
    assert.equal(hotfixEv.baseCommit, baseSha);
    assert.equal(hotfixEv.candidateCommit, hotfixSha);
    assert.equal(hotfixEv.status, 'fail');
    assert.equal(hotfixEv.exitCode, 7);
    assert.equal(hotfixEv.verdict, 'tests-only');
    assert.equal(hotfixEv.authorizesMerge, false);
    assert.equal(hotfixEv.isolatedEnv, true);
    assert.equal(hotfixEv.buildDecision, 'run');
    assert.equal(hotfixEv.buildReason, 'missing-or-protected-candidate');
    assert.equal(hotfixEv.checks.length, 2);
    assert.equal(hotfixEv.checks[0].status, 'pass');
    assert.equal(hotfixEv.checks[1].status, 'fail');
    assert.equal(hotfixEv.checks[1].exitCode, 7);

    // 2. Ordinary docs-only branch emits passing evidence with build skipped.
    git(work, 'checkout', '-b', 'feat/docs-ev', 'main');
    fs.appendFileSync(path.join(work, 'README.md'), 'docs ev\n');
    git(work, 'add', 'README.md');
    git(work, 'commit', '-m', 'docs only evidence test');
    git(work, 'push', 'origin', 'feat/docs-ev');
    const docsSha = git(work, 'rev-parse', 'origin/feat/docs-ev');
    git(work, 'checkout', 'main');

    const docsEvPath = path.join(root, `docs-ev-${objectFormat}.json`);
    const docsRes = runHs(work, ['verify-local-merge', 'main', 'feat/docs-ev'], {
      HS_EVIDENCE_OUT: docsEvPath,
    });
    assert.equal(docsRes.status, 0, docsRes.stderr + docsRes.stdout);
    assert.match(docsRes.stdout, /Skipped \(docs-only\): build/);
    const docsEv = JSON.parse(fs.readFileSync(docsEvPath, 'utf8'));
    assert.equal(docsEv.baseCommit, baseSha);
    assert.equal(docsEv.candidateCommit, docsSha);
    assert.equal(docsEv.status, 'pass');
    assert.equal(docsEv.exitCode, 0);
    assert.equal(docsEv.verdict, 'tests-only');
    assert.equal(docsEv.authorizesMerge, false);
    assert.equal(docsEv.isolatedEnv, true);
    assert.equal(docsEv.buildDecision, 'skip');
    assert.equal(docsEv.buildReason, 'docs-only');
    assert.equal(docsEv.checks[0].status, 'pass');
    assert.equal(docsEv.checks[1].status, 'skipped');
    assert.equal(docsEv.checks[1].exitCode, null);

    // 3. Trusted main missing packages/contracts/index.mjs while packages/verification/index.mjs exists must fail closed.
    fs.unlinkSync(path.join(work, 'packages/contracts/index.mjs'));
    git(work, 'add', '-A');
    git(work, 'commit', '-m', 'remove contracts dependency on main');
    git(work, 'push', 'origin', 'main');
    const missingDepRes = runHs(work, ['verify-local-merge', 'main', 'feat/docs-ev']);
    assert.notEqual(missingDepRes.status, 0);
    assert.match(missingDepRes.stdout + missingDepRes.stderr, /MERGE_BLOCKED: trusted contracts module missing/);

    // 4. Symlinked packages/verification/index.mjs on trusted main must fail closed.
    git(work, 'reset', '--hard', baseSha);
    fs.unlinkSync(path.join(work, 'packages/verification/index.mjs'));
    fs.symlinkSync('other.mjs', path.join(work, 'packages/verification/index.mjs'));
    git(work, 'add', '-A');
    git(work, 'commit', '-m', 'symlink verification module on main');
    git(work, 'push', '--force', 'origin', 'main');
    const symRes = runHs(work, ['verify-local-merge', 'main', 'feat/docs-ev']);
    assert.notEqual(symRes.status, 0);
    assert.match(symRes.stdout + symRes.stderr, /MERGE_BLOCKED: refusing non-regular verification module/);
  });
}


