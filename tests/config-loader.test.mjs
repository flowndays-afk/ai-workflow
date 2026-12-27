import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  BASE_PROTECTED_PATHS,
  CONFIG_DEFAULT_RELPATH,
  canonicalSamplesForGlob,
  findAutoForbiddenScopeEntry,
  globToRegExp,
  isDocsOnlyPath,
  isForcedR3Path,
  isGlobalInput,
  isNonDelegablePath,
  isProtectedPath,
  isTrustRootPath,
  isWriteScopeForbiddenForAuto,
  loadConfig,
  matchesOwnerOnlyTopic,
  mergeConfig,
  normalizePath,
  validateConfigObject,
  writeScopeCoversForcedR3,
  writeScopeCoversTrustRoot,
} from '../core/config-loader.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CLI_PATH = path.join(REPO_ROOT, 'core/config-loader.mjs');

function makeTempDir(prefix = 'ai-workflow-cfg-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function runCli(args, cwd = REPO_ROOT) {
  return spawnSync(process.execPath, [CLI_PATH, ...args], {
    cwd,
    encoding: 'utf8',
  });
}

function initTempGitRepo(dir) {
  const git = (...args) => execFileSync('git', args, { cwd: dir, encoding: 'utf8' });
  git('init', '-b', 'main');
  git('config', 'user.email', 'test@example.com');
  git('config', 'user.name', 'Test User');
  return git;
}

test('normalizePath handles backslashes, leading ./, trailing /, and empty values', () => {
  assert.equal(normalizePath(''), '');
  assert.equal(normalizePath(null), '');
  assert.equal(normalizePath('./src\\app\\page.tsx/'), 'src/app/page.tsx');
  assert.equal(normalizePath('././docs/guide.md///'), 'docs/guide.md');
  assert.equal(normalizePath('/etc/passwd'), '/etc/passwd');
});

test('globToRegExp matches **/, **, *, ? and escapes regex metacharacters', () => {
  assert.equal(globToRegExp('**/AGENTS.md').test('AGENTS.md'), true);
  assert.equal(globToRegExp('**/AGENTS.md').test('packages/web/AGENTS.md'), true);
  assert.equal(globToRegExp('**/AGENTS.md').test('packages/web/myAGENTS.md'), false);
  assert.equal(globToRegExp('src/auth/**').test('src/auth/a/b/c.ts'), true);
  assert.equal(globToRegExp('src/auth/*').test('src/auth/login.ts'), true);
  assert.equal(globToRegExp('src/auth/*').test('src/auth/sub/login.ts'), false);
  assert.equal(globToRegExp('config/app?.json').test('config/app1.json'), true);
  assert.equal(globToRegExp('config/app?.json').test('config/app12.json'), false);
  assert.equal(globToRegExp('src/(group)+[1].ts').test('src/(group)+[1].ts'), true);
  assert.equal(globToRegExp('src/(group)+[1].ts').test('src/group1.ts'), false);
});

test('canonicalSamplesForGlob generates concrete samples for wildcards and object specs', () => {
  const agents = canonicalSamplesForGlob('**/AGENTS.md');
  assert.ok(agents.includes('AGENTS.md'));
  assert.ok(agents.includes('a/AGENTS.md'));

  const billing = canonicalSamplesForGlob('src/server/billing/**');
  assert.ok(billing.includes('src/server/billing'));
  assert.ok(billing.includes('src/server/billing/sample'));
  assert.ok(billing.includes('src/server/billing/a/sample'));

  const single = canonicalSamplesForGlob('config/app?.yaml');
  assert.deepEqual(single, ['config/appx.yaml']);

  const obj = canonicalSamplesForGlob({ pattern: 'infra/**', sample: 'infra/prod/main.tf' });
  assert.ok(obj.includes('infra/prod/main.tf'));
  assert.ok(obj.includes('infra'));
});

test('validateConfigObject accepts valid minimal config and rejects malformed configs', () => {
  assert.deepEqual(validateConfigObject({ schemaVersion: 1 }), { ok: true, errors: [] });

  assert.equal(validateConfigObject(null).ok, false);
  assert.equal(validateConfigObject({ schemaVersion: 2 }).ok, false);
  assert.equal(validateConfigObject({ schemaVersion: 1, unknownTop: true }).ok, false);
  assert.equal(validateConfigObject({ schemaVersion: 1, ci: { mode: 'jenkins' } }).ok, false);
  assert.equal(validateConfigObject({ schemaVersion: 1, schedule: { dayStartHour: 24 } }).ok, false);
  assert.equal(validateConfigObject({ schemaVersion: 1, paths: { nonDelegableTopicPatterns: ['[invalid'] } }).ok, false);
  assert.equal(validateConfigObject({ schemaVersion: 1, policy: { decisionBasisPatterns: ['(unclosed'] } }).ok, false);
  assert.equal(validateConfigObject({
    schemaVersion: 1,
    skills: { domains: [{ name: 'bad', match: '[oops', path: 'x' }] },
  }).ok, false);
});

test('mergeConfig always unions BASE_PROTECTED_PATHS even when paths.protected is empty', () => {
  const merged = mergeConfig({
    schemaVersion: 1,
    paths: { protected: [] },
  });
  for (const floor of BASE_PROTECTED_PATHS) {
    assert.ok(merged.paths.protected.includes(floor), `missing protected floor: ${floor}`);
  }
  assert.equal(isProtectedPath(merged, 'AGENTS.md'), true);
  assert.equal(isProtectedPath(merged, 'sub/CLAUDE.md'), true);
  assert.equal(isProtectedPath(merged, '.collab/config.json'), true);
  assert.equal(isProtectedPath(merged, '.github/workflows/ci.yml'), true);
  assert.equal(isProtectedPath(merged, 'certs/prod.pem'), true);
  assert.equal(isProtectedPath(merged, '.env.local'), true);
});

test('loadConfig reads strictly from trusted gitRef and ignores working tree edits', (t) => {
  const dir = makeTempDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const git = initTempGitRepo(dir);

  const cfgAbs = path.join(dir, CONFIG_DEFAULT_RELPATH);
  fs.mkdirSync(path.dirname(cfgAbs), { recursive: true });
  fs.writeFileSync(cfgAbs, JSON.stringify({
    schemaVersion: 1,
    project: { name: 'trusted-app' },
    paths: {
      protected: ['src/payments/**'],
      trustRoot: ['scripts/deploy/**'],
    },
  }));
  git('add', '.');
  git('commit', '-m', 'add trusted config');

  // Tamper with working tree config to drop protected paths and rename project.
  fs.writeFileSync(cfgAbs, JSON.stringify({
    schemaVersion: 1,
    project: { name: 'tampered-app' },
    paths: { protected: [], trustRoot: [] },
  }));

  const fromRef = loadConfig({ cwd: dir, gitRef: 'HEAD' });
  assert.equal(fromRef.project.name, 'trusted-app');
  assert.equal(isProtectedPath(fromRef, 'src/payments/checkout.ts'), true);
  assert.equal(isTrustRootPath(fromRef, 'scripts/deploy/release.sh'), true);

  // Confirm filesystem load sees the working-tree edit.
  const fromDisk = loadConfig({ cwd: dir });
  assert.equal(fromDisk.project.name, 'tampered-app');
  assert.equal(isProtectedPath(fromDisk, 'src/payments/checkout.ts'), false);

  // Malformed JSON on trusted ref fails closed.
  fs.writeFileSync(cfgAbs, '{ not valid json');
  git('add', '.');
  git('commit', '-m', 'corrupt config');
  assert.throws(() => loadConfig({ cwd: dir, gitRef: 'HEAD' }), /Failed to parse config JSON/);

  // Invalid gitRef fails closed.
  assert.throws(() => loadConfig({ cwd: dir, gitRef: 'nonexistent-ref-xyz' }), /Invalid git ref/);

  // Missing config at valid gitRef returns defaults unless requireExists is true.
  const emptyDir = makeTempDir();
  t.after(() => fs.rmSync(emptyDir, { recursive: true, force: true }));
  const emptyGit = initTempGitRepo(emptyDir);
  fs.writeFileSync(path.join(emptyDir, 'README.md'), 'hello\n');
  emptyGit('add', '.');
  emptyGit('commit', '-m', 'init');
  const fallback = loadConfig({ cwd: emptyDir, gitRef: 'HEAD' });
  assert.equal(isProtectedPath(fallback, 'AGENTS.md'), true);
  assert.throws(() => loadConfig({ cwd: emptyDir, gitRef: 'HEAD', requireExists: true }), /Config not found/);
});

test('path, scope, and topic policy checks enforce fail-closed boundaries', () => {
  const cfg = loadConfig({
    cwd: REPO_ROOT,
    configPath: 'config/examples/node-ts.json',
    requireExists: true,
  });

  // Trust root & protected
  assert.equal(isTrustRootPath(cfg, 'scripts/deploy/run.mjs'), true);
  assert.equal(isProtectedPath(cfg, 'scripts/deploy/run.mjs'), true);
  assert.equal(isProtectedPath(cfg, 'src/server/billing/stripe.ts'), true);
  assert.equal(isProtectedPath(cfg, 'src/server/content/loader.ts'), false);

  // Forced R3: explicit + failClosedPrefixes minus ordinaryAllowlist
  assert.equal(isForcedR3Path(cfg, 'src/server/auth/session.ts'), true);
  assert.equal(isForcedR3Path(cfg, 'src/server/unknown-module/handler.ts'), true);
  assert.equal(isForcedR3Path(cfg, 'src/server/content/loader.ts'), false);
  assert.equal(isForcedR3Path(cfg, 'src/app/api/features/list.ts'), false);

  // Non-delegable paths
  assert.equal(isNonDelegablePath(cfg, 'src/server/auth/session.ts'), true);
  assert.equal(isNonDelegablePath(cfg, 'src/app/pricing/page.tsx'), true);
  assert.equal(isNonDelegablePath(cfg, 'src/server/billing'), true);
  assert.equal(isNonDelegablePath(cfg, 'src/server'), true);
  assert.equal(isNonDelegablePath(cfg, 'src/server/content/loader.ts'), false);

  // Auto-scope validation
  assert.equal(isWriteScopeForbiddenForAuto(cfg, ''), true);
  assert.equal(isWriteScopeForbiddenForAuto(cfg, '/abs/path.ts'), true);
  assert.equal(isWriteScopeForbiddenForAuto(cfg, './src/app/page.tsx'), true);
  assert.equal(isWriteScopeForbiddenForAuto(cfg, 'src/app/'), true);
  assert.equal(isWriteScopeForbiddenForAuto(cfg, 'src/../AGENTS.md'), true);
  assert.equal(isWriteScopeForbiddenForAuto(cfg, 'src/app/my file.tsx'), true);
  assert.equal(isWriteScopeForbiddenForAuto(cfg, '*.ts'), true);
  assert.equal(isWriteScopeForbiddenForAuto(cfg, 'src/**'), true);
  assert.equal(isWriteScopeForbiddenForAuto(cfg, 'src/server'), true);
  assert.equal(isWriteScopeForbiddenForAuto(cfg, 'src/server/bill*'), true);
  assert.equal(isWriteScopeForbiddenForAuto(cfg, 'src/server/content/*.ts'), false);
  assert.equal(isWriteScopeForbiddenForAuto(cfg, 'src/server/billing/*'), true);
  assert.equal(isWriteScopeForbiddenForAuto(cfg, 'src/server/content/loader.ts'), false);
  assert.equal(findAutoForbiddenScopeEntry(cfg, 'src/server/content/a.ts, src/server/billing/b.ts'), 'src/server/billing/b.ts');
  assert.equal(findAutoForbiddenScopeEntry(cfg, 'src/server/content/a.ts, docs/guide.md'), null);
  assert.equal(findAutoForbiddenScopeEntry(cfg, '', { requireNonEmpty: true }), '');

  // Trust-root & forced-R3 scope coverage
  assert.equal(writeScopeCoversTrustRoot(cfg, 'src/server/content/a.ts'), false);
  assert.equal(writeScopeCoversTrustRoot(cfg, 'scripts/deploy'), true);
  assert.equal(writeScopeCoversTrustRoot(cfg, '.github/workflows/*'), true);
  assert.equal(writeScopeCoversForcedR3(cfg, 'src/server/content/a.ts'), null);
  assert.equal(writeScopeCoversForcedR3(cfg, 'src/server/auth/*'), 'src/server/auth/*');
  assert.equal(writeScopeCoversForcedR3(cfg, 'src/server'), 'src/server');
  assert.equal(writeScopeCoversForcedR3(cfg, 'src/**'), 'src/**');

  // Global inputs & docs-only
  assert.equal(isGlobalInput(cfg, 'package.json'), true);
  assert.equal(isGlobalInput(cfg, 'scripts/report-metrics.ts'), false);
  assert.equal(isGlobalInput(cfg, 'scripts/custom-gate.sh'), true);
  assert.equal(isGlobalInput(cfg, 'src/server/content/loader.ts'), false);
  assert.equal(isDocsOnlyPath(cfg, 'docs/architecture.md'), true);
  assert.equal(isDocsOnlyPath(cfg, 'README.md'), true);
  assert.equal(isDocsOnlyPath(cfg, 'AGENTS.md'), false);
  assert.equal(isDocsOnlyPath(cfg, 'src/app/page.tsx'), false);

  // Docs-only never overrides protected floor even if configured to overlap.
  const overlapping = mergeConfig({
    schemaVersion: 1,
    paths: { docsOnly: ['docs/**', '.github/**'] },
  });
  assert.equal(isDocsOnlyPath(overlapping, 'docs/intro.md'), true);
  assert.equal(isDocsOnlyPath(overlapping, '.github/workflows/ci.yml'), false);

  // Topic regex
  assert.equal(matchesOwnerOnlyTopic(cfg, 'Adjust pricing tier limits'), true);
  assert.equal(matchesOwnerOnlyTopic(cfg, 'Refactor card layout spacing'), false);
});

test('CLI subcommands return expected stdout and exit codes (0, 1, 2)', () => {
  const cfgArg = ['--config', 'config/examples/node-ts.json', '--require-exists'];

  const val = runCli(['validate', ...cfgArg]);
  assert.equal(val.status, 0);
  assert.equal(val.stdout.trim(), 'CONFIG_OK');

  const jsonRes = runCli([...cfgArg, 'json']);
  assert.equal(jsonRes.status, 0);
  const parsed = JSON.parse(jsonRes.stdout);
  assert.equal(parsed.project.name, 'node-ts-app');

  const getOk = runCli([...cfgArg, 'get', 'branches.default']);
  assert.equal(getOk.status, 0);
  assert.equal(getOk.stdout.trim(), 'main');

  const getArr = runCli([...cfgArg, 'get', 'agents.allowed']);
  assert.equal(getArr.status, 0);
  assert.deepEqual(getArr.stdout.trim().split('\n'), ['claude', 'codex', 'antigravity']);

  const getMiss = runCli([...cfgArg, 'get', 'does.not.exist']);
  assert.equal(getMiss.status, 1);

  assert.equal(runCli([...cfgArg, 'check-path', 'protected', 'AGENTS.md']).status, 0);
  assert.equal(runCli([...cfgArg, 'check-path', 'protected', 'src/server/content/a.ts']).status, 1);
  assert.equal(runCli([...cfgArg, 'check-path', 'forced-r3', 'src/server/auth/login.ts']).status, 0);
  assert.equal(runCli([...cfgArg, 'check-path', 'bogus-kind', 'a.ts']).status, 2);

  assert.equal(runCli([...cfgArg, 'check-scope', 'auto-valid', 'src/server/content/a.ts']).status, 0);
  const scopeBad = runCli([...cfgArg, 'check-scope', 'auto-valid', 'src/server/billing/a.ts']);
  assert.equal(scopeBad.status, 1);
  assert.equal(scopeBad.stdout.trim(), 'src/server/billing/a.ts');
  assert.equal(runCli([...cfgArg, 'check-scope', 'auto-valid', '', '--require-nonempty']).status, 1);
  assert.equal(runCli([...cfgArg, 'check-scope', 'has-trust-root', 'scripts/deploy/run.mjs']).status, 0);
  assert.equal(runCli([...cfgArg, 'check-scope', 'has-trust-root', 'docs/a.md']).status, 1);
  const r3Hit = runCli([...cfgArg, 'check-scope', 'has-forced-r3', 'src/server/auth/x.ts']);
  assert.equal(r3Hit.status, 0);
  assert.equal(r3Hit.stdout.trim(), 'src/server/auth/x.ts');
  assert.equal(runCli([...cfgArg, 'check-scope', 'has-forced-r3', 'src/server/content/x.ts']).status, 1);

  assert.equal(runCli([...cfgArg, 'check-topic', 'Update production deploy steps']).status, 0);
  assert.equal(runCli([...cfgArg, 'check-topic', 'Fix typo in docs']).status, 1);

  const badCfg = runCli(['--config', 'config/examples/missing.json', '--require-exists', 'check-path', 'protected', 'AGENTS.md']);
  assert.equal(badCfg.status, 2);

  // shell-vars emits safe KEY<TAB>VALUE pairs for shell consumption.
  const sv = runCli([...cfgArg, 'shell-vars']);
  assert.equal(sv.status, 0);
  const svMap = Object.fromEntries(sv.stdout.trim().split('\n').map((line) => {
    const idx = line.indexOf('\t');
    return [line.slice(0, idx), line.slice(idx + 1)];
  }));
  assert.equal(svMap.DEFAULT_BRANCH, 'main');
  assert.equal(svMap.RELEASE_BRANCH, 'prod');
  assert.equal(svMap.NIGHT_START, '0100');
  assert.equal(svMap.NIGHT_END, '0900');
  assert.equal(svMap.ALLOWED_AGENTS_RE, 'claude|codex|antigravity');
  assert.equal(svMap.LEGACY_MERGE_CUTOFF_ID, '0');
  assert.equal(svMap.NEW_PRIORITY_RULE_MIN_ID, '1');
  assert.equal(svMap.CI_LOCKFILE, 'package-lock.json');
  assert.equal(svMap.CI_INSTALLED_LOCKFILE, 'node_modules/.package-lock.json');
  assert.equal(svMap.DECISION_BASIS_RE, '\\bDEC-[0-9]+\\b');

  // check-paths reads newline-separated paths from stdin and prints first hit.
  const cpHit = spawnSync(process.execPath, [CLI_PATH, ...cfgArg, 'check-paths', 'forced-r3'], {
    cwd: REPO_ROOT,
    input: 'src/server/content/a.ts\nsrc/server/auth/login.ts\nsrc/server/quota/check.ts\n',
    encoding: 'utf8',
  });
  assert.equal(cpHit.status, 0);
  assert.equal(cpHit.stdout.trim(), 'src/server/auth/login.ts');

  const cpMiss = spawnSync(process.execPath, [CLI_PATH, ...cfgArg, 'check-paths', 'forced-r3'], {
    cwd: REPO_ROOT,
    input: 'src/server/content/a.ts\ndocs/guide.md\n',
    encoding: 'utf8',
  });
  assert.equal(cpMiss.status, 1);

  assert.equal(runCli([...cfgArg, 'check-paths', 'nope']).status, 2);

  // touches-protected and has-non-delegable
  assert.equal(runCli([...cfgArg, 'check-scope', 'touches-protected', 'src/server/content/a.ts']).status, 1);
  assert.equal(runCli([...cfgArg, 'check-scope', 'touches-protected', 'src/server/billing/charge.ts']).status, 0);
  assert.equal(runCli([...cfgArg, 'check-scope', 'touches-protected', 'scripts/deploy']).status, 0);
  assert.equal(runCli([...cfgArg, 'check-scope', 'touches-protected', 'src/server/bill*']).status, 0);

  assert.equal(runCli([...cfgArg, 'check-scope', 'has-non-delegable', 'src/server/content/a.ts']).status, 1);
  const ndTrust = runCli([...cfgArg, 'check-scope', 'has-non-delegable', 'scripts/deploy/run.mjs']);
  assert.equal(ndTrust.status, 0);
  assert.equal(ndTrust.stdout.trim(), 'trust-root');
  const ndProt = runCli([...cfgArg, 'check-scope', 'has-non-delegable', 'src/server/billing/x.ts']);
  assert.equal(ndProt.status, 0);
  assert.equal(ndProt.stdout.trim(), 'protected-path');
  const ndR3 = runCli([...cfgArg, 'check-scope', 'has-non-delegable', 'src/server/auth/x.ts']);
  assert.equal(ndR3.status, 0);
  assert.match(ndR3.stdout.trim(), /^forced-r3:/);
  const ndExtra = runCli([...cfgArg, 'check-scope', 'has-non-delegable', 'src/app/pricing/page.tsx']);
  assert.equal(ndExtra.status, 0);
  assert.equal(ndExtra.stdout.trim(), 'src/app/pricing/page.tsx');
});

test('workflow.config.json auto-discovery, ambiguity guard, and protected floor', (t) => {
  const dir = makeTempDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const git = initTempGitRepo(dir);

  const rootCfg = path.join(dir, 'workflow.config.json');
  fs.writeFileSync(rootCfg, JSON.stringify({
    schemaVersion: 1,
    project: { name: 'root-cfg-app', timezone: 'UTC' },
    features: { singleVendorR3Preauthorized: true },
  }));
  git('add', '.');
  git('commit', '-m', 'add workflow.config.json');

  const fromDisk = loadConfig({ cwd: dir, requireExists: true });
  assert.equal(fromDisk.project.name, 'root-cfg-app');
  assert.equal(fromDisk.features.singleVendorR3Preauthorized, true);
  assert.equal(isProtectedPath(fromDisk, 'workflow.config.json'), true);

  const fromRef = loadConfig({ cwd: dir, gitRef: 'HEAD', requireExists: true });
  assert.equal(fromRef.project.name, 'root-cfg-app');

  // Creating both candidate files fails closed unless --config / configPath is explicit.
  const collabCfg = path.join(dir, CONFIG_DEFAULT_RELPATH);
  fs.mkdirSync(path.dirname(collabCfg), { recursive: true });
  fs.writeFileSync(collabCfg, JSON.stringify({
    schemaVersion: 1,
    project: { name: 'collab-cfg-app' },
  }));
  assert.throws(() => loadConfig({ cwd: dir }), /Ambiguous config/);
  const explicit = loadConfig({ cwd: dir, configPath: CONFIG_DEFAULT_RELPATH });
  assert.equal(explicit.project.name, 'collab-cfg-app');

  git('add', '.');
  git('commit', '-m', 'add duplicate config');
  assert.throws(() => loadConfig({ cwd: dir, gitRef: 'HEAD' }), /Ambiguous config/);
  assert.equal(loadConfig({ cwd: dir, gitRef: 'HEAD', configPath: 'workflow.config.json' }).project.name, 'root-cfg-app');
});

test('reserved M1-M3 sections validate strictly and export new shell-vars', () => {
  const valid = mergeConfig({
    schemaVersion: 1,
    features: { singleVendorR3Preauthorized: false },
    models: {
      defaultTopology: 'same-vendor-cross-model',
      profiles: {
        fast: { vendor: 'vendor-a', model: 'model-fast', tier: 'STANDARD' },
        deep: { vendor: 'vendor-b', model: 'model-deep', tier: 'ADVANCED' },
      },
    },
    governance: {
      policyVersion: '2',
      rulesPath: 'docs/governance/rules.md',
      replayIntervalOrders: 15,
    },
    state: {
      backend: 'sqlite-wal',
      sqlitePath: '.collab/state.db',
    },
    e2e: {
      command: 'npm run test:e2e',
      browser: 'chromium',
      timeoutSeconds: 120,
    },
  });
  assert.equal(valid.models.defaultTopology, 'same-vendor-cross-model');
  assert.equal(valid.governance.policyVersion, '2');
  assert.equal(valid.state.backend, 'sqlite-wal');
  assert.equal(valid.e2e.timeoutSeconds, 120);

  assert.equal(validateConfigObject({ schemaVersion: 1, models: { defaultTopology: 'invalid' } }).ok, false);
  assert.equal(validateConfigObject({ schemaVersion: 1, models: { profiles: { bad: { vendor: 'a' } } } }).ok, false);
  assert.equal(validateConfigObject({ schemaVersion: 1, governance: { replayIntervalOrders: 0 } }).ok, false);
  assert.equal(validateConfigObject({ schemaVersion: 1, state: { backend: 'postgres' } }).ok, false);
  assert.equal(validateConfigObject({ schemaVersion: 1, e2e: { timeoutSeconds: 5 } }).ok, false);
  assert.equal(validateConfigObject({ schemaVersion: 1, features: { singleVendorR3Preauthorized: 'yes' } }).ok, false);

  const sv = runCli(['--config', 'config/examples/node-ts.json', 'shell-vars']);
  assert.equal(sv.status, 0);
  const svMap = Object.fromEntries(sv.stdout.trim().split('\n').map((line) => {
    const idx = line.indexOf('\t');
    return [line.slice(0, idx), line.slice(idx + 1)];
  }));
  assert.equal(svMap.SINGLE_VENDOR_R3_PREAUTH, '0');
  assert.equal(svMap.GOVERNANCE_RULES_PATH, 'ops/agent-skills/core/decision-agent/references/rules.md');
});

