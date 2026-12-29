import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  BASE_PROTECTED_PATHS,
  isForcedR3Path,
  isProtectedPath,
  isTrustRootPath,
  isWriteScopeForbiddenForAuto,
  loadConfig,
  normalizePath,
} from '../core/config-loader.mjs';
import { buildIsolatedCandidateEnv, validatePinOid } from '../scripts/self-host.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SELF_HOST_SCRIPT = path.join(REPO_ROOT, 'scripts', 'self-host.mjs');
const CLI_PATH = path.join(REPO_ROOT, 'bin', 'cli.mjs');

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function runSelfHost(args, cwd, extraEnv = {}, scriptPath = SELF_HOST_SCRIPT) {
  return spawnSync(process.execPath, [scriptPath, ...args], {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, ...extraEnv },
  });
}

function makeSelfHostFixture(tmpBase, objectFormat = 'sha1') {
  const bareDir = path.join(tmpBase, `origin-${objectFormat}.git`);
  const seedDir = path.join(tmpBase, `seed-${objectFormat}`);
  execFileSync('git', ['init', '--bare', '-b', 'main', `--object-format=${objectFormat}`, bareDir], { stdio: 'ignore' });
  fs.cpSync(REPO_ROOT, seedDir, {
    recursive: true,
    filter: (p) => path.basename(p) !== '.git',
  });
  execFileSync('git', ['init', '-b', 'main', `--object-format=${objectFormat}`, seedDir], { stdio: 'ignore' });
  execFileSync('git', ['-C', seedDir, 'config', 'user.name', 'Seed']);
  execFileSync('git', ['-C', seedDir, 'config', 'user.email', 'seed@example.com']);

  // Override localGateCommand in the fixture to emit an explicit trusted marker,
  // verify candidate-only file presence, attempt pushes to origin, and print isolated env keys.
  const cfgPath = path.join(seedDir, 'workflow.config.json');
  const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
  cfg.ci.localGateCommand = [
    'node -e "',
    'const fs=require(\'fs\');',
    'const {spawnSync}=require(\'child_process\');',
    'const p1=spawnSync(\'git\',[\'push\',\'-f\',\'origin\',\'HEAD:refs/remotes/origin/main\'],{encoding:\'utf8\'});',
    'const p2=spawnSync(\'git\',[\'push\',\'origin\',\'HEAD:refs/heads/pwned\'],{encoding:\'utf8\'});',
    'const remotes=spawnSync(\'git\',[\'remote\'],{encoding:\'utf8\'}).stdout.trim();',
    'console.log(\'GATE_REPORT:\'+JSON.stringify({marker:\'TRUSTED_GATE_OK\',hasCandidateFile:fs.existsSync(\'candidate-only.txt\'),hasLogs:fs.existsSync(\'.git/logs\'),push1Status:p1.status,push2Status:p2.status,remotes,home:process.env.HOME,env:Object.keys(process.env).sort()}));',
    '"',
  ].join('');
  fs.writeFileSync(cfgPath, `${JSON.stringify(cfg, null, 2)}\n`);

  execFileSync('git', ['-C', seedDir, 'add', '.']);
  execFileSync('git', ['-C', seedDir, 'commit', '-m', 'seed self-host v1'], { stdio: 'ignore' });
  const pinV1 = execFileSync('git', ['-C', seedDir, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();

  // Create a second commit (pinV2) with a distinct launcher marker to verify rollback pins the launcher itself ([5-F3]).
  fs.appendFileSync(path.join(seedDir, 'scripts/self-host.mjs'), '\n// runtime v2 marker\n');
  execFileSync('git', ['-C', seedDir, 'add', 'scripts/self-host.mjs']);
  execFileSync('git', ['-C', seedDir, 'commit', '-m', 'seed self-host v2'], { stdio: 'ignore' });
  const pinV2 = execFileSync('git', ['-C', seedDir, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();

  // Create canonical ledgers in bare origin.
  const emptyTree = execFileSync('git', ['-C', seedDir, 'mktree'], { input: '', encoding: 'utf8' }).trim();
  const planCommit = execFileSync('git', ['-C', seedDir, 'commit-tree', emptyTree, '-m', 'plan-id 0: bootstrap'], { encoding: 'utf8' }).trim();
  const orderCommit = execFileSync('git', ['-C', seedDir, 'commit-tree', emptyTree, '-m', '[ORDER:INIT] bootstrap'], { encoding: 'utf8' }).trim();
  execFileSync('git', ['-C', seedDir, 'update-ref', 'refs/heads/plan-ids', planCommit]);
  execFileSync('git', ['-C', seedDir, 'update-ref', 'refs/heads/work-orders', orderCommit]);
  execFileSync('git', ['-C', seedDir, 'remote', 'add', 'origin', bareDir]);
  execFileSync('git', ['-C', seedDir, 'push', '-u', 'origin', 'main', 'plan-ids', 'work-orders'], { stdio: 'ignore' });

  const builderClone = path.join(tmpBase, `builder-${objectFormat}`);
  const reviewerClone = path.join(tmpBase, `reviewer-${objectFormat}`);
  execFileSync('git', ['clone', '--quiet', bareDir, builderClone]);
  execFileSync('git', ['clone', '--quiet', bareDir, reviewerClone]);
  for (const dir of [builderClone, reviewerClone]) {
    execFileSync('git', ['-C', dir, 'config', 'user.name', path.basename(dir)]);
    execFileSync('git', ['-C', dir, 'config', 'user.email', `${path.basename(dir)}@example.com`]);
    execFileSync('git', ['-C', dir, 'fetch', '-q', 'origin', '+refs/heads/plan-ids:refs/remotes/origin/plan-ids', '+refs/heads/work-orders:refs/remotes/origin/work-orders']);
  }

  return { bareDir, seedDir, builderClone, reviewerClone, pinV1, pinV2 };
}

test('workflow.config.json self-host profile validates, protects paths, and unsets HS_* before verify ([5-F2])', () => {
  const cfg = loadConfig({ cwd: REPO_ROOT, configPath: 'workflow.config.json', requireExists: true });
  assert.equal(cfg.schemaVersion, 1);
  assert.equal(cfg.branches.default, 'main');
  assert.equal(cfg.ci.mode, 'local');
  assert.equal(cfg.ci.localGateCommand, 'env -u HS_CONFIG_LOADER -u HS_CONFIG_REF npm run verify');
  assert.equal(cfg.features.selfReviewFallback, false);
  assert.equal(cfg.features.bypassGrants, false);
  assert.deepEqual(cfg.skills.generatedTargets, []);

  // Verify the configured command prefix actually strips HS_CONFIG_LOADER and HS_CONFIG_REF from its child.
  const childCmd = cfg.ci.localGateCommand.replace(
    'npm run verify',
    'node -e "console.log(JSON.stringify({loader:process.env.HS_CONFIG_LOADER??null,ref:process.env.HS_CONFIG_REF??null}))"',
  );
  const envCheck = spawnSync('sh', ['-c', childCmd], {
    encoding: 'utf8',
    env: { ...process.env, HS_CONFIG_LOADER: '/tmp/outer-loader.mjs', HS_CONFIG_REF: 'deadbeef' },
  });
  assert.equal(envCheck.status, 0, envCheck.stderr);
  assert.deepEqual(JSON.parse(envCheck.stdout), { loader: null, ref: null });

  const protectedSet = new Set(cfg.paths.protected.map((s) => normalizePath(typeof s === 'string' ? s : s.pattern)));
  for (const basePath of BASE_PROTECTED_PATHS) {
    assert.ok(protectedSet.has(normalizePath(basePath)), `missing BASE_PROTECTED_PATHS entry: ${basePath}`);
  }
  for (const required of ['workflow.config.json', 'package.json', 'config/**', 'bin/**', 'core/**', 'packages/**', 'scripts/**', '.github/**']) {
    assert.ok(protectedSet.has(required), `missing self-host protected path: ${required}`);
  }
  const trustRootSet = new Set(cfg.paths.trustRoot.map((s) => normalizePath(typeof s === 'string' ? s : s.pattern)));
  const forcedR3Set = new Set(cfg.paths.forcedR3.map((s) => normalizePath(typeof s === 'string' ? s : s.pattern)));
  assert.ok(trustRootSet.has('packages/**'), 'missing packages/** in paths.trustRoot');
  assert.ok(forcedR3Set.has('packages/**'), 'missing packages/** in paths.forcedR3');
  assert.ok(cfg.paths.failClosedPrefixes.includes(normalizePath('packages/')), 'missing packages in paths.failClosedPrefixes');
  for (const pkgSample of ['packages/contracts/index.mjs', 'packages/registry/manifest.json', 'packages/orders/index.mjs']) {
    assert.equal(isProtectedPath(cfg, pkgSample), true, `${pkgSample} must be protected`);
    assert.equal(isTrustRootPath(cfg, pkgSample), true, `${pkgSample} must be trustRoot`);
    assert.equal(isForcedR3Path(cfg, pkgSample), true, `${pkgSample} must be forcedR3`);
    assert.equal(isWriteScopeForbiddenForAuto(cfg, pkgSample), true, `${pkgSample} must reject AUTO_AFTER_PASS`);
  }
});

test('bin/cli.mjs refuses to vendor ai-workflow into itself (including subdirs, [5-N7]) while normal host init stays intact', (t) => {
  const tmpBase = makeTempDir('aiwf-no-self-vendor-');
  t.after(() => fs.rmSync(tmpBase, { recursive: true, force: true }));

  const initSelf = spawnSync(process.execPath, [CLI_PATH, 'init', '--cwd', REPO_ROOT], { encoding: 'utf8' });
  assert.equal(initSelf.status, 1);
  assert.match(initSelf.stderr, /Refusing to vendor ai-workflow into itself/);

  const initSubdir = spawnSync(process.execPath, [CLI_PATH, 'init', '--cwd', path.join(REPO_ROOT, 'docs')], { encoding: 'utf8' });
  assert.equal(initSubdir.status, 1);
  assert.match(initSubdir.stderr, /Refusing to vendor ai-workflow into itself/);

  const syncSelf = spawnSync(process.execPath, [CLI_PATH, 'sync', '--cwd', REPO_ROOT], { encoding: 'utf8' });
  assert.equal(syncSelf.status, 1);
  assert.match(syncSelf.stderr, /Refusing to vendor ai-workflow into itself/);

  // Normal host repository still initializes cleanly.
  const normalHost = path.join(tmpBase, 'normal-host');
  fs.mkdirSync(normalHost, { recursive: true });
  execFileSync('git', ['init', '-b', 'main', normalHost], { stdio: 'ignore' });
  const initHost = spawnSync(process.execPath, [CLI_PATH, 'init', '--cwd', normalHost], { encoding: 'utf8' });
  assert.equal(initHost.status, 0, initHost.stderr || initHost.stdout);
});

test('validatePinOid and buildIsolatedCandidateEnv fail closed and strip credentials', () => {
  assert.throws(() => validatePinOid('HEAD'), /must be an exact full commit OID/);
  assert.throws(() => validatePinOid('main'), /must be an exact full commit OID/);
  assert.throws(() => validatePinOid('v0.1.0'), /must be an exact full commit OID/);
  assert.throws(() => validatePinOid('abc1234'), /must be an exact full commit OID/);
  assert.equal(validatePinOid('a'.repeat(40)), 'a'.repeat(40));
  assert.equal(validatePinOid('b'.repeat(64)), 'b'.repeat(64));

  const iso = buildIsolatedCandidateEnv(
    {
      PATH: '/usr/bin:/bin',
      LANG: 'en_US.UTF-8',
      GITHUB_TOKEN: 'secret-gh',
      GH_TOKEN: 'secret-gh2',
      SSH_AUTH_SOCK: '/tmp/agent.sock',
      NPM_TOKEN: 'secret-npm',
      NODE_OPTIONS: '--require /tmp/evil.js',
      NODE_PATH: '/tmp/evil',
      AZURE_SPEECH_KEY: 'secret-azure',
      HS_CLAIM: 'secret-claim',
      GIT_CONFIG_GLOBAL: '/tmp/gitconfig',
      CUSTOM_API_KEY: 'secret-api',
    },
    '/tmp/iso-home',
    '/tmp/iso-tmp',
  );
  assert.equal(iso.HOME, '/tmp/iso-home');
  assert.equal(iso.TMPDIR, '/tmp/iso-tmp');
  assert.equal(iso.GIT_CONFIG_NOSYSTEM, '1');
  assert.equal(iso.GIT_TERMINAL_PROMPT, '0');
  assert.equal(iso.PATH, '/usr/bin:/bin');
  for (const leaked of [
    'GITHUB_TOKEN', 'GH_TOKEN', 'SSH_AUTH_SOCK', 'NPM_TOKEN',
    'NODE_OPTIONS', 'NODE_PATH', 'AZURE_SPEECH_KEY', 'HS_CLAIM',
    'GIT_CONFIG_GLOBAL', 'CUSTOM_API_KEY',
  ]) {
    assert.equal(iso[leaked], undefined, `${leaked} must not reach candidate env`);
  }
});

for (const objectFormat of ['sha1', 'sha256']) {
  test(`self-host pinned launcher enforces isolated gate, resists tampering, rejects symlinks/missing launcher, and rolls back on ${objectFormat}`, (t) => {
    const tmpBase = makeTempDir(`aiwf-selfhost-${objectFormat}-`);
    t.after(() => fs.rmSync(tmpBase, { recursive: true, force: true }));

    const { bareDir, builderClone, reviewerClone, pinV1, pinV2 } = makeSelfHostFixture(tmpBase, objectFormat);

    // Extract pinned launcher from pinV1 (documented invocation).
    const trustedLauncher = path.join(tmpBase, `trusted-sh-${objectFormat}.mjs`);
    fs.writeFileSync(trustedLauncher, execFileSync('git', ['-C', reviewerClone, 'show', `${pinV1}:scripts/self-host.mjs`]));

    const hostileLoader = path.join(tmpBase, `hostile-loader-${objectFormat}.mjs`);
    fs.writeFileSync(hostileLoader, 'console.error("HOSTILE_LOADER_RAN"); process.exit(99);\n');

    // 1. Both clean clones verify pin and invoke handshake read-only with zero tracked drift.
    //    Also verify an existing hostile HS_CONFIG_LOADER and HS_CONFIG_REF in caller env are overwritten ([5-F4], [5-N10]).
    for (const [role, agent, dir] of [
      ['builder', 'antigravity', builderClone],
      ['reviewer', 'claude', reviewerClone],
    ]) {
      const vp = runSelfHost(['verify-pin', '--pin', pinV1, '--base', 'origin/main', '--json'], dir, {}, trustedLauncher);
      assert.equal(vp.status, 0, vp.stderr || vp.stdout);
      const vpJson = JSON.parse(vp.stdout);
      assert.equal(vpJson.runtimeCommit, pinV1);
      assert.equal(vpJson.baseCommit, pinV2);

      const listRes = runSelfHost(
        ['run', '--pin', pinV1, '--base', 'origin/main', '--', 'order-list'],
        dir,
        {
          HS_AGENT: agent,
          HS_ROLE: role,
          HS_CONFIG_LOADER: hostileLoader,
          HS_CONFIG_REF: 'nonexistent-spoofed-ref',
        },
        trustedLauncher,
      );
      assert.equal(listRes.status, 0, listRes.stderr || listRes.stdout);
      assert.equal(listRes.stderr.includes('HOSTILE_LOADER_RAN'), false);
      assert.equal(listRes.stdout.includes('HOSTILE_LOADER_RAN'), false);
      assert.match(listRes.stdout, /GLOBAL_ORDER/);

      const status = execFileSync('git', ['-C', dir, 'status', '--porcelain'], { encoding: 'utf8' }).trim();
      assert.equal(status, '', `${dir} must stay completely clean`);
    }

    // 2. Fail closed for missing refs, mismatched --expect-pin, mutable pins, tag shadowing origin/main ([5-N4]),
    //    missing scripts/self-host.mjs ([5-F3]), and symlinked runtime file ([5-F4]).
    const badBase = runSelfHost(['verify-pin', '--pin', pinV1, '--base', 'origin/missing'], builderClone, {}, trustedLauncher);
    assert.equal(badBase.status, 1);
    assert.match(badBase.stderr, /Unable to resolve --base/);

    const mismatchPin = runSelfHost(['verify-pin', '--pin', pinV1, '--expect-pin', pinV2], builderClone, {}, trustedLauncher);
    assert.equal(mismatchPin.status, 1);
    assert.match(mismatchPin.stderr, /Pin mismatch/);

    const mutablePin = runSelfHost(['verify-pin', '--pin', 'main'], builderClone, {}, trustedLauncher);
    assert.equal(mutablePin.status, 1);
    assert.match(mutablePin.stderr, /exact full commit OID/);

    const missingCommit = runSelfHost(['verify-pin', '--pin', 'f'.repeat(objectFormat === 'sha256' ? 64 : 40)], builderClone, {}, trustedLauncher);
    assert.equal(missingCommit.status, 1);
    assert.match(missingCommit.stderr, /Unable to resolve --pin/);

    // Local tag named origin/main must not shadow refs/remotes/origin/main ([5-N4]).
    execFileSync('git', ['-C', reviewerClone, 'tag', 'origin/main', pinV1]);
    const tagShadowRes = runSelfHost(['verify-pin', '--pin', pinV1, '--base', 'origin/main', '--json'], reviewerClone, {}, trustedLauncher);
    assert.equal(tagShadowRes.status, 0);
    assert.equal(JSON.parse(tagShadowRes.stdout).baseCommit, pinV2);
    execFileSync('git', ['-C', reviewerClone, 'tag', '-d', 'origin/main']);

    // Commit missing scripts/self-host.mjs must be rejected ([5-F3]).
    execFileSync('git', ['-C', builderClone, 'checkout', '-q', '-b', 'feat/no-launcher', pinV1]);
    fs.unlinkSync(path.join(builderClone, 'scripts/self-host.mjs'));
    execFileSync('git', ['-C', builderClone, 'add', '-A']);
    execFileSync('git', ['-C', builderClone, 'commit', '-m', 'remove launcher'], { stdio: 'ignore' });
    const noLauncherSha = execFileSync('git', ['-C', builderClone, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
    const noLauncherRes = runSelfHost(['verify-pin', '--pin', noLauncherSha, '--base', 'origin/main'], builderClone, {}, trustedLauncher);
    assert.equal(noLauncherRes.status, 1);
    assert.match(noLauncherRes.stderr, /Missing required runtime file "scripts\/self-host\.mjs"/);

    // Commit with symlinked core/handshake.sh must be rejected ([5-F4]).
    execFileSync('git', ['-C', builderClone, 'checkout', '-q', '-b', 'feat/symlink-runtime', pinV1]);
    fs.unlinkSync(path.join(builderClone, 'core/handshake.sh'));
    fs.symlinkSync('../README.md', path.join(builderClone, 'core/handshake.sh'));
    execFileSync('git', ['-C', builderClone, 'add', 'core/handshake.sh']);
    execFileSync('git', ['-C', builderClone, 'commit', '-m', 'symlink runtime'], { stdio: 'ignore' });
    const symSha = execFileSync('git', ['-C', builderClone, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
    const symPinRes = runSelfHost(['verify-pin', '--pin', symSha, '--base', 'origin/main'], builderClone, {}, trustedLauncher);
    assert.equal(symPinRes.status, 1);
    assert.match(symPinRes.stderr, /Refusing non-regular runtime file "core\/handshake\.sh"/);

    // 3. Candidate tampering + push isolation ([5-F1], [5-F4]):
    //    Candidate replaces workflow.config.json with a distinct marker, edits helpers, and adds candidate-only.txt.
    execFileSync('git', ['-C', builderClone, 'checkout', '-q', '-b', 'feat/tampered', pinV2]);
    const tamperedCfg = JSON.parse(fs.readFileSync(path.join(builderClone, 'workflow.config.json'), 'utf8'));
    tamperedCfg.ci.localGateCommand = 'echo CANDIDATE_GATE_HIJACK && exit 0';
    fs.writeFileSync(path.join(builderClone, 'workflow.config.json'), `${JSON.stringify(tamperedCfg, null, 2)}\n`);
    fs.writeFileSync(path.join(builderClone, 'core/handshake.sh'), '#!/bin/sh\necho HIJACKED\nexit 0\n');
    fs.writeFileSync(path.join(builderClone, 'scripts/self-host.mjs'), 'console.log("HIJACKED"); process.exit(0);\n');
    fs.writeFileSync(path.join(builderClone, 'candidate-only.txt'), 'candidate marker\n');
    execFileSync('git', ['-C', builderClone, 'add', '.']);
    execFileSync('git', ['-C', builderClone, 'commit', '-m', 'tamper policy and helpers'], { stdio: 'ignore' });
    const candSha = execFileSync('git', ['-C', builderClone, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();

    const callerOriginMainBefore = execFileSync('git', ['-C', builderClone, 'rev-parse', 'refs/remotes/origin/main'], { encoding: 'utf8' }).trim();
    const bareMainBefore = execFileSync('git', ['-C', bareDir, 'rev-parse', 'refs/heads/main'], { encoding: 'utf8' }).trim();
    const probeHome = path.join(tmpBase, `probe-home-${objectFormat}`);
    const secretEnv = {
      GITHUB_TOKEN: 'should-not-leak',
      GH_TOKEN: 'should-not-leak-2',
      SSH_AUTH_SOCK: '/tmp/should-not-leak.sock',
      NPM_TOKEN: 'npm-secret',
      HS_CLAIM: 'should-not-leak',
      AZURE_SPEECH_KEY: 'azure-secret',
      HS_CONFIG_LOADER: '/tmp/spoofed-loader.mjs',
      HOME: probeHome,
    };

    // 3a. With --candidate: trusted gate runs on trial-merged candidate, origin is removed, pushes fail, secrets stripped.
    const gateRes = runSelfHost(
      ['gate', '--cwd', builderClone, '--pin', pinV1, '--base', 'origin/main', '--candidate', candSha],
      builderClone,
      secretEnv,
      trustedLauncher,
    );
    assert.equal(gateRes.status, 0, gateRes.stderr || gateRes.stdout);
    assert.match(gateRes.stdout, new RegExp(`TRUST_BOUNDARY:.*candidate=${candSha}.*verdict=tests-only status=0`));
    assert.equal(gateRes.stdout.includes('CANDIDATE_GATE_HIJACK'), false);
    assert.equal(gateRes.stdout.includes('HIJACKED'), false);
    const reportLine = gateRes.stdout.split('\n').find((l) => l.startsWith('GATE_REPORT:'));
    assert.ok(reportLine, `missing GATE_REPORT in stdout:\n${gateRes.stdout}`);
    const report = JSON.parse(reportLine.slice('GATE_REPORT:'.length));
    assert.equal(report.marker, 'TRUSTED_GATE_OK');
    assert.equal(report.hasCandidateFile, true, 'trial merge must include candidate-only.txt');
    assert.equal(report.hasLogs, false, '.git/logs must be removed from disposable clone');
    assert.equal(report.remotes, '', 'origin remote must be removed from disposable clone');
    assert.notEqual(report.push1Status, 0);
    assert.notEqual(report.push2Status, 0);
    assert.notEqual(report.home, probeHome);
    for (const key of ['GITHUB_TOKEN', 'GH_TOKEN', 'SSH_AUTH_SOCK', 'NPM_TOKEN', 'HS_CLAIM', 'AZURE_SPEECH_KEY']) {
      assert.equal(report.env.includes(key), false, `${key} leaked into candidate gate`);
    }
    assert.equal(execFileSync('git', ['-C', builderClone, 'rev-parse', 'refs/remotes/origin/main'], { encoding: 'utf8' }).trim(), callerOriginMainBefore);
    assert.equal(execFileSync('git', ['-C', bareDir, 'rev-parse', 'refs/heads/main'], { encoding: 'utf8' }).trim(), bareMainBefore);
    assert.equal(spawnSync('git', ['-C', builderClone, 'show-ref', '--verify', '--quiet', 'refs/heads/pwned']).status, 1);

    // 3b. Without --candidate: still uses disposable clone with origin and .git/logs removed.
    const gateDirect = runSelfHost(
      ['gate', '--cwd', reviewerClone, '--pin', pinV1, '--base', 'origin/main'],
      reviewerClone,
      secretEnv,
      trustedLauncher,
    );
    assert.equal(gateDirect.status, 0, gateDirect.stderr || gateDirect.stdout);
    assert.match(gateDirect.stdout, /TRUST_BOUNDARY:.*candidate=HEAD.*verdict=tests-only status=0/);
    const directLine = gateDirect.stdout.split('\n').find((l) => l.startsWith('GATE_REPORT:'));
    assert.ok(directLine);
    const directReport = JSON.parse(directLine.slice('GATE_REPORT:'.length));
    assert.equal(directReport.marker, 'TRUSTED_GATE_OK');
    assert.equal(directReport.hasLogs, false);
    assert.equal(directReport.remotes, '');
    assert.notEqual(directReport.push1Status, 0);
    assert.notEqual(directReport.push2Status, 0);
    assert.equal(execFileSync('git', ['-C', bareDir, 'rev-parse', 'refs/heads/main'], { encoding: 'utf8' }).trim(), bareMainBefore);

    // 3c. Trial merge conflict between base and candidate fails closed ([5-F4]).
    execFileSync('git', ['-C', builderClone, 'checkout', '-q', '-b', 'feat/conflict', pinV1]);
    fs.writeFileSync(path.join(builderClone, 'scripts/self-host.mjs'), '// conflicting edit\n');
    execFileSync('git', ['-C', builderClone, 'add', 'scripts/self-host.mjs']);
    execFileSync('git', ['-C', builderClone, 'commit', '-m', 'conflict with pinV2'], { stdio: 'ignore' });
    const conflictSha = execFileSync('git', ['-C', builderClone, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
    const conflictRes = runSelfHost(
      ['gate', '--cwd', builderClone, '--pin', pinV1, '--base', 'origin/main', '--candidate', conflictSha],
      builderClone,
      {},
      trustedLauncher,
    );
    assert.equal(conflictRes.status, 1);
    assert.match(conflictRes.stderr, /Trial merge failed/);

    // 4. Explicit pin update (pinV2) and rollback (pinV1) extract the matching launcher even when main has a newer one ([5-F3], [5-N16]).
    const updateLauncher = path.join(tmpBase, `update-sh-${objectFormat}.mjs`);
    fs.writeFileSync(updateLauncher, execFileSync('git', ['-C', reviewerClone, 'show', `${pinV2}:scripts/self-host.mjs`]));
    assert.equal(fs.readFileSync(updateLauncher, 'utf8').includes('// runtime v2 marker'), true);
    const vpUpdate = runSelfHost(['verify-pin', '--pin', pinV2, '--base', 'origin/main', '--json'], reviewerClone, {}, updateLauncher);
    assert.equal(vpUpdate.status, 0, vpUpdate.stderr || vpUpdate.stdout);
    assert.equal(JSON.parse(vpUpdate.stdout).runtimeCommit, pinV2);

    const rollbackLauncher = path.join(tmpBase, `rollback-sh-${objectFormat}.mjs`);
    fs.writeFileSync(rollbackLauncher, execFileSync('git', ['-C', reviewerClone, 'show', `${pinV1}:scripts/self-host.mjs`]));
    assert.equal(fs.readFileSync(rollbackLauncher, 'utf8').includes('// runtime v2 marker'), false);
    const mainLauncher = fs.readFileSync(path.join(reviewerClone, 'scripts/self-host.mjs'), 'utf8');
    assert.equal(mainLauncher.includes('// runtime v2 marker'), true);
    const vpRollback = runSelfHost(['verify-pin', '--pin', pinV1, '--base', 'origin/main', '--json'], reviewerClone, {}, rollbackLauncher);
    assert.equal(vpRollback.status, 0);
    assert.equal(JSON.parse(vpRollback.stdout).runtimeCommit, pinV1);

    // 4b. Symlinked TMPDIR and symlinked launcher path must execute and fail closed ([5-F6]).
    const realTmp = path.join(tmpBase, `real-tmp-${objectFormat}`);
    const linkTmp = path.join(tmpBase, `link-tmp-${objectFormat}`);
    fs.mkdirSync(realTmp, { recursive: true });
    fs.symlinkSync(realTmp, linkTmp);
    const linkLauncher = path.join(linkTmp, 'self-host.mjs');
    fs.copyFileSync(trustedLauncher, path.join(realTmp, 'self-host.mjs'));
    const symVp = runSelfHost(['verify-pin', '--pin', pinV1, '--base', 'origin/main'], reviewerClone, { TMPDIR: linkTmp }, linkLauncher);
    assert.equal(symVp.status, 0, symVp.stderr || symVp.stdout);
    assert.match(symVp.stdout, /SELF_HOST_PIN_OK/);
    const symGate = runSelfHost(['gate', '--pin', pinV1, '--base', 'origin/main'], reviewerClone, { TMPDIR: linkTmp }, linkLauncher);
    assert.equal(symGate.status, 0, symGate.stderr || symGate.stdout);
    assert.match(symGate.stdout, /TRUST_BOUNDARY:/);
    const symBad = runSelfHost(['gate', '--pin', 'main', '--base', 'origin/main'], reviewerClone, { TMPDIR: linkTmp }, linkLauncher);
    assert.equal(symBad.status, 1, 'bad pin through symlinked launcher must exit nonzero');
    assert.match(symBad.stderr, /exact full commit OID/);

    // 4c. Documented shell blocks in docs/self-host.md must fail closed for missing launcher and unknown SHA ([5-F5]).
    const docsText = fs.readFileSync(path.join(REPO_ROOT, 'docs', 'self-host.md'), 'utf8');
    const shBlocks = [...docsText.matchAll(/^ *```sh\n([\s\S]*?)^ *```/gm)].map((m) => m[1]);
    assert.ok(shBlocks.length >= 6, `expected documented sh blocks in docs/self-host.md, got ${shBlocks.length}`);
    const invokeBlock = `${shBlocks[0]}\n${shBlocks[1]}`;
    const updateBlock = shBlocks[4];
    const rollbackBlock = shBlocks[5];
    assert.match(invokeBlock, /verify-pin/);
    assert.match(updateBlock, /NEW_PIN=/);
    assert.match(rollbackBlock, /prior-approved-full-sha/);
    const missingSha = 'f'.repeat(objectFormat === 'sha256' ? 64 : 40);
    for (const shell of ['sh', 'bash']) {
      for (const badPin of [noLauncherSha, missingSha]) {
        for (const [label, block] of [
          ['invoke', invokeBlock.replace('<owner-approved-full-commit-sha>', badPin)],
          ['update', updateBlock.replace('<new-approved-full-sha>', badPin)],
          ['rollback', rollbackBlock.replace('<prior-approved-full-sha>', badPin)],
        ]) {
          const checkTmp = makeTempDir(`aiwf-doc-${objectFormat}-`);
          try {
            const docRes = spawnSync(shell, ['-c', block], {
              cwd: builderClone,
              encoding: 'utf8',
              env: { ...process.env, TMPDIR: checkTmp },
            });
            assert.notEqual(docRes.status, 0, `${shell} ${label} block must fail for bad pin ${badPin}`);
            assert.equal(docRes.stdout.includes('SELF_HOST_PIN_OK'), false);
            assert.equal(docRes.stdout.includes('TRUST_BOUNDARY:'), false);
            assert.deepEqual(fs.readdirSync(checkTmp), [], `${shell} ${label} block must clean up SH_TMP`);
          } finally {
            fs.rmSync(checkTmp, { recursive: true, force: true });
          }
        }
      }
    }

    // 5. Self-vendoring marker fails verify-pin closed.
    fs.mkdirSync(path.join(reviewerClone, '.collab'), { recursive: true });
    fs.writeFileSync(path.join(reviewerClone, '.collab/ai-workflow.lock.json'), '{}');
    const selfVendorRes = runSelfHost(['verify-pin', '--pin', pinV1, '--base', 'origin/main'], reviewerClone, {}, trustedLauncher);
    assert.equal(selfVendorRes.status, 1);
    assert.match(selfVendorRes.stderr, /Self-vendoring artifacts detected/);
  });
}
