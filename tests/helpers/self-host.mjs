import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

/**
 * Fast, non-recursive local gate command for nested fixture repositories.
 * Avoids spawning recursive `npm run verify` inside test fixtures while still
 * proving pass/fail gate behavior and clean HS_* stripping.
 */
export const DEFAULT_FIXTURE_GATE_COMMAND = [
  'env -u HS_CONFIG_LOADER -u HS_CONFIG_REF node -e "',
  'const fs=require(\'fs\');',
  'if(process.env.HS_CONFIG_LOADER||process.env.HS_CONFIG_REF){console.error(\'HS_LEAK\');process.exit(2);}',
  'if(!fs.existsSync(\'package.json\')){console.error(\'MISSING_PKG\');process.exit(3);}',
  'if(fs.existsSync(\'FAIL_GATE\')){console.error(\'FIXTURE_GATE_FAIL\');process.exit(4);}',
  'console.log(\'FIXTURE_GATE_OK\');',
  '"',
].join('');

export function makeTempDir(prefix) {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
}

export function cleanDrillEnv(overrides = {}) {
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (
      key.startsWith('HS_')
      || key.startsWith('GH_')
      || key.startsWith('GITHUB_')
      || key === 'SSH_AUTH_SOCK'
      || key === 'SELF_HOST_PIN'
      || key === 'GIT_DIR'
      || key === 'GIT_WORK_TREE'
      || key === 'GIT_INDEX_FILE'
      || key === 'GIT_COMMON_DIR'
      || key === 'GIT_OBJECT_DIRECTORY'
      || key === 'GIT_ALTERNATE_OBJECT_DIRECTORIES'
      || key === 'GIT_PREFIX'
    ) {
      delete env[key];
    }
  }
  return {
    ...env,
    GIT_TERMINAL_PROMPT: '0',
    HS_SKIP_GH_VERIFY: '1',
    HS_DEFAULT_BRANCH: 'main',
    ...overrides,
  };
}

export function git(cwd, args, env = undefined) {
  return execFileSync('git', ['-C', cwd, ...args], {
    encoding: 'utf8',
    env: env ? cleanDrillEnv(env) : cleanDrillEnv(),
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

export function assertCleanWorktree(repoDir, label = repoDir) {
  const status = git(repoDir, ['status', '--porcelain']);
  assert.equal(status, '', `Expected clean worktree at ${label}, found:\n${status}`);
}

export function extractPinnedLauncher(repoDir, pinOid, dstDir) {
  fs.mkdirSync(dstDir, { recursive: true, mode: 0o700 });
  const launcherPath = path.join(dstDir, 'self-host.mjs');
  const bytes = execFileSync('git', ['-C', repoDir, 'show', `${pinOid}:scripts/self-host.mjs`], {
    env: cleanDrillEnv(),
  });
  assert.ok(bytes.length > 0, `Extracted launcher from ${pinOid} is empty`);
  fs.writeFileSync(launcherPath, bytes, { mode: 0o644 });
  return fs.realpathSync(launcherPath);
}

export function runPinned(launcherPath, args, { cwd, env = {} }) {
  return spawnSync(process.execPath, [launcherPath, ...args], {
    cwd,
    encoding: 'utf8',
    env: cleanDrillEnv(env),
  });
}

export function runHandshake(repoDir, args, { env = {} } = {}) {
  return spawnSync('sh', [path.join(repoDir, 'core', 'handshake.sh'), ...args], {
    cwd: repoDir,
    encoding: 'utf8',
    env: cleanDrillEnv(env),
  });
}

export function writeOrderFile(filePath, {
  id,
  title,
  branch,
  base = 'main',
  writeScope = 'docs/drill-note.md',
}) {
  const content = [
    `ID: ${id}`,
    `TITLE: ${title}`,
    `BASE: ${base}`,
    `BRANCH: ${branch}`,
    'PRIORITY: P1',
    'COMPLEXITY: L2',
    'RISK: R3',
    'WORKFLOW: CRITICAL',
    'BUILDER_MODEL: ADVANCED',
    'REVIEWER_MODEL: ADVANCED',
    'MODEL_WHY: Drill order requiring independent review and owner hold',
    'MERGE_POLICY: HUMAN_APPROVAL',
    'MERGE_CLASS: TRUST_RULE',
    'REVERSIBLE: YES',
    'DECISION_BASIS: Self-host recovery drill fixture',
    'DECISION_NEEDED: Owner approval after independent review',
    'DECISION_IMPACT: Drill fixture only',
    'DECISION_RECOMMENDATION: Hold merge until owner approves',
    'DEPLOY: NO',
    `WRITE_SCOPE: ${writeScope}`,
    '',
    '## Builder',
    '',
    'Rehearse the two-client self-host recovery flow in a disposable fixture.',
    '',
    '## Reviewer',
    '',
    'Verify the exact READY commit and keep MERGE: HOLD.',
    '',
  ].join('\n');
  fs.writeFileSync(filePath, content, 'utf8');
  return filePath;
}

export function writeReviewFile(filePath, {
  verdict,
  summary,
  readySha,
  baseSha,
  reviewer = 'claude',
  merge = 'HOLD',
  deploy = 'NO',
  body = '',
}) {
  const lines = [
    `${verdict} ${summary}`,
    '',
    `READY: ${readySha}`,
    `BASE: ${baseSha}`,
    `REVIEWER: ${reviewer}`,
    `MERGE: ${merge}`,
    `DEPLOY: ${deploy}`,
    '',
  ];
  if (body) lines.push(body, '');
  fs.writeFileSync(filePath, lines.join('\n'), 'utf8');
  return filePath;
}

/**
 * Create an isolated bare origin with empty bootstrap ledgers and independent
 * Builder, Reviewer, and Owner clones for either SHA-1 or SHA-256 object format.
 */
export function createSelfHostDrillFixture(tmpBase, {
  objectFormat = 'sha1',
  localGateCommand = DEFAULT_FIXTURE_GATE_COMMAND,
} = {}) {
  const bareDir = path.join(tmpBase, `origin-${objectFormat}.git`);
  const seedDir = path.join(tmpBase, `seed-${objectFormat}`);
  const fixtureTmp = path.join(tmpBase, `tmp-${objectFormat}`);
  fs.mkdirSync(fixtureTmp, { recursive: true, mode: 0o700 });

  const gitEnv = cleanDrillEnv();
  execFileSync('git', ['init', '--bare', '-b', 'main', `--object-format=${objectFormat}`, bareDir], { stdio: 'ignore', env: gitEnv });
  fs.cpSync(REPO_ROOT, seedDir, {
    recursive: true,
    filter: (p) => path.basename(p) !== '.git',
  });
  execFileSync('git', ['init', '-b', 'main', `--object-format=${objectFormat}`, seedDir], { stdio: 'ignore', env: gitEnv });
  git(seedDir, ['config', 'user.name', 'Fixture Seed']);
  git(seedDir, ['config', 'user.email', 'seed@example.test']);

  const cfgPath = path.join(seedDir, 'workflow.config.json');
  const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
  cfg.ci.mode = 'local';
  cfg.ci.localGateCommand = localGateCommand;
  fs.writeFileSync(cfgPath, `${JSON.stringify(cfg, null, 2)}\n`, 'utf8');

  git(seedDir, ['add', '.']);
  git(seedDir, ['commit', '-m', 'seed self-host drill baseline']);
  const pinCommit = git(seedDir, ['rev-parse', 'HEAD']);

  // Fresh empty ledgers so tests never touch live work-orders or plan-ids.
  const emptyTree = execFileSync('git', ['-C', seedDir, 'mktree'], { input: '', encoding: 'utf8', env: gitEnv }).trim();
  const planCommit = execFileSync('git', ['-C', seedDir, 'commit-tree', emptyTree, '-m', 'plan-id 0: drill bootstrap'], { encoding: 'utf8', env: gitEnv }).trim();
  const orderCommit = execFileSync('git', ['-C', seedDir, 'commit-tree', emptyTree, '-m', '[ORDER:INIT] drill bootstrap'], { encoding: 'utf8', env: gitEnv }).trim();
  git(seedDir, ['update-ref', 'refs/heads/plan-ids', planCommit]);
  git(seedDir, ['update-ref', 'refs/heads/work-orders', orderCommit]);
  git(seedDir, ['remote', 'add', 'origin', bareDir]);
  execFileSync('git', ['-C', seedDir, 'push', '-u', 'origin', 'main', 'plan-ids', 'work-orders'], { stdio: 'ignore', env: gitEnv });

  const builderClone = path.join(tmpBase, `builder-${objectFormat}`);
  const reviewerClone = path.join(tmpBase, `reviewer-${objectFormat}`);
  const ownerClone = path.join(tmpBase, `owner-${objectFormat}`);
  for (const [dir, name, email] of [
    [builderClone, 'Builder Client', 'builder@example.test'],
    [reviewerClone, 'Reviewer Client', 'reviewer@example.test'],
    [ownerClone, 'Owner Client', 'owner@example.test'],
  ]) {
    execFileSync('git', ['clone', '--quiet', bareDir, dir], { env: gitEnv });
    git(dir, ['config', 'user.name', name]);
    git(dir, ['config', 'user.email', email]);
    git(dir, ['fetch', '-q', 'origin', '+refs/heads/plan-ids:refs/remotes/origin/plan-ids', '+refs/heads/work-orders:refs/remotes/origin/work-orders']);
  }

  const launcherDir = path.join(tmpBase, `launcher-${objectFormat}`);
  const trustedLauncher = extractPinnedLauncher(ownerClone, pinCommit, launcherDir);

  return {
    bareDir,
    seedDir,
    fixtureTmp,
    builderClone,
    reviewerClone,
    ownerClone,
    pinCommit,
    trustedLauncher,
    launcherDir,
  };
}
