import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HELPERS_DIR = path.dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = path.resolve(HELPERS_DIR, '../..');
export const HS_SRC = path.join(REPO_ROOT, 'core/handshake.sh');
export const LOADER_SRC = path.join(REPO_ROOT, 'core/config-loader.mjs');
export const LOCAL_CI_SRC = path.join(REPO_ROOT, 'core/verify-local-ci.sh');
export const CARRYOVER_SRC = path.join(REPO_ROOT, 'core/review-carryover.mjs');
export const CONTRACTS_SRC = path.join(REPO_ROOT, 'packages/contracts/index.mjs');
export const VERIFICATION_SRC = path.join(REPO_ROOT, 'packages/verification/index.mjs');
export const HANDSHAKE_SRC = path.join(REPO_ROOT, 'packages/handshake/index.mjs');
export const ORDERS_SRC = path.join(REPO_ROOT, 'packages/orders/index.mjs');

export function makeTempDir(prefix = 'ai-wf-gov-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

export function git(cwd, ...args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
}

export function runHs(cwd, args, envExtra = {}) {
  const env = { ...process.env };
  for (const key of [
    'HS_AGENT',
    'HS_ROLE',
    'HS_CLAIM',
    'HS_CI_MODE',
    'HS_CHECK_KIND',
    'HS_PHASE',
    'HS_CANDIDATE_BRANCH',
    'HS_CONFIG_LOADER',
    'HS_CONFIG_REF',
    'HS_DEFAULT_BRANCH',
    'HS_TZ',
    'HS_TEST_ALL',
    'HS_FACTORY',
    'HS_EXPECT_CLAIMED',
    'HS_BY_DELEGATE',
    'HS_SELF_REVIEW',
    'HS_SELF_REVIEW_MODEL',
    'HS_SELF_REVIEW_BUILDER_MODEL',
    'HS_SELF_REVIEW_OWNER_QUOTE',
    'HS_GITHUB_REPO',
    'HS_BYPASS_GRANT',
    'RENDEZVOUS_NOW_EPOCH',
  ]) {
    delete env[key];
  }
  Object.assign(env, envExtra);
  return spawnSync('sh', [path.join(cwd, 'core/handshake.sh'), ...args], {
    cwd,
    env,
    encoding: 'utf8',
  });
}

export function createFixtureRepo(t, {
  configOverrides = {},
  seedPlanIds = true,
  seedWorkOrders = true,
  objectFormat = 'sha1',
  extraFiles = {},
  originSubpath = 'remote.git',
} = {}) {
  const root = makeTempDir();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const remote = path.join(root, originSubpath);
  const work = path.join(root, 'work');
  const reviewer = path.join(root, 'reviewer');
  fs.mkdirSync(remote, { recursive: true });
  fs.mkdirSync(work, { recursive: true });

  git(remote, 'init', '--bare', `--object-format=${objectFormat}`, '-b', 'main');
  git(work, 'init', `--object-format=${objectFormat}`, '-b', 'main');
  git(work, 'config', 'user.email', 'test@example.com');
  git(work, 'config', 'user.name', 'Test User');
  git(work, 'remote', 'add', 'origin', remote);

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
  fs.writeFileSync(path.join(work, 'src/server/content/item2.mjs'), 'export const item2 = 2;\n');
  fs.mkdirSync(path.join(work, 'tests'), { recursive: true });
  fs.writeFileSync(path.join(work, 'tests/item.test.mjs'), 'export const ok = true;\n');

  for (const [rel, content] of Object.entries(extraFiles)) {
    const abs = path.join(work, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content);
  }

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

export function makeOrderText({
  id,
  title,
  branch,
  writeScope,
  after = '',
  lane = '',
  batchWo = '',
  builderItems = null,
  testScope = '',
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
  ];
  if (after) lines.push(`AFTER: ${after}`);
  lines.push(
    `WORKFLOW: ${workflow}`,
    `RISK: ${risk}`,
    `COMPLEXITY: ${complexity}`,
    `MERGE_POLICY: ${mergePolicy}`,
    `BUILDER_MODEL: ${builderModel}`,
    `REVIEWER_MODEL: ${reviewerModel}`,
  );
  if (lane) lines.push(`LANE: ${lane}`);
  if (batchWo) lines.push(`BATCH-WO: ${batchWo}`);
  lines.push(`WRITE_SCOPE: ${writeScope}`);
  if (testScope) lines.push(`TEST_SCOPE: ${testScope}`);
  lines.push(
    `MERGE_CLASS: ${mergeClass}`,
    `REVERSIBLE: ${reversible}`,
    `DECISION_BASIS: ${decisionBasis}`,
    'DEPLOY: NO',
  );
  if (mergePolicy === 'HUMAN_APPROVAL') {
    lines.push(`DECISION_NEEDED: ${decisionNeeded || 'Owner sign-off required'}`);
    lines.push(`DECISION_IMPACT: ${decisionImpact || 'Sensitive path change'}`);
    lines.push(`DECISION_RECOMMENDATION: ${decisionRec || 'Review diff manually before merging'}`);
  }
  lines.push('', '## Builder');
  if (Array.isArray(builderItems) && builderItems.length > 0) {
    for (const item of builderItems) lines.push(`- [ITEM] ${item}`);
  } else {
    lines.push('- Implement scoped change.');
  }
  lines.push('', '## Reviewer', '- Verify scope and tests.', '');
  return lines.join('\n');
}

export function writeTmp(dir, name, content) {
  const p = path.join(dir, name);
  fs.writeFileSync(p, content);
  return p;
}

export function parseClaimToken(stdout, role) {
  const re = new RegExp(`^${role.toUpperCase()}_CLAIM:\\s*([0-9a-f]{64}|[0-9a-f]{40})(?![0-9a-f])`, 'm');
  const m = stdout.match(re);
  return m ? m[1] : '';
}

export function createFakeGh(t, scriptBody) {
  const binDir = makeTempDir('ai-wf-fake-gh-');
  t.after(() => fs.rmSync(binDir, { recursive: true, force: true }));
  const ghPath = path.join(binDir, 'gh');
  fs.writeFileSync(ghPath, `#!/bin/sh\nset -eu\n${scriptBody}\n`);
  fs.chmodSync(ghPath, 0o755);
  return { binDir, ghPath, envPath: `${binDir}:${process.env.PATH}` };
}

export function bindGitHubOrigin(cwd, bareRemote, slug = 'example-org/fixture-app') {
  const url = `https://github.com/${slug}.git`;
  git(cwd, 'config', '--local', `url.${bareRemote}.insteadOf`, url);
  git(cwd, 'remote', 'set-url', 'origin', url);
}
