import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { BASE_PROTECTED_PATHS, loadConfig, normalizePath } from '../core/config-loader.mjs';
import { buildIsolatedCandidateEnv, validatePinOid } from '../scripts/self-host.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SELF_HOST_SCRIPT = path.join(REPO_ROOT, 'scripts', 'self-host.mjs');
const CLI_PATH = path.join(REPO_ROOT, 'bin', 'cli.mjs');

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function runSelfHost(args, cwd, extraEnv = {}) {
  return spawnSync(process.execPath, [SELF_HOST_SCRIPT, ...args], {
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

  // Override localGateCommand in the fixture to stay fast and avoid recursive npm run verify.
  const cfgPath = path.join(seedDir, 'workflow.config.json');
  const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
  cfg.ci.localGateCommand = 'node -e "const fs=require(\'fs\');fs.writeFileSync(\'gate-ran.json\',JSON.stringify({ok:true,env:Object.keys(process.env).sort(),home:process.env.HOME}))"';
  fs.writeFileSync(cfgPath, `${JSON.stringify(cfg, null, 2)}\n`);

  execFileSync('git', ['-C', seedDir, 'add', '.']);
  execFileSync('git', ['-C', seedDir, 'commit', '-m', 'seed self-host v1'], { stdio: 'ignore' });
  const pinV1 = execFileSync('git', ['-C', seedDir, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();

  // Create a second commit (pinV2) so we can verify explicit pin update and rollback.
  fs.appendFileSync(path.join(seedDir, 'README.md'), '\n<!-- runtime v2 -->\n');
  execFileSync('git', ['-C', seedDir, 'add', 'README.md']);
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

test('workflow.config.json self-host profile validates and protects runtime, policy, CI, and release paths', () => {
  const cfg = loadConfig({ cwd: REPO_ROOT, configPath: 'workflow.config.json', requireExists: true });
  assert.equal(cfg.schemaVersion, 1);
  assert.equal(cfg.branches.default, 'main');
  assert.equal(cfg.ci.mode, 'local');
  assert.equal(cfg.ci.localGateCommand, 'npm run verify');
  assert.equal(cfg.features.selfReviewFallback, false);
  assert.equal(cfg.features.bypassGrants, false);
  assert.deepEqual(cfg.skills.generatedTargets, []);

  const protectedSet = new Set(cfg.paths.protected.map((s) => normalizePath(typeof s === 'string' ? s : s.pattern)));
  for (const basePath of BASE_PROTECTED_PATHS) {
    assert.ok(protectedSet.has(normalizePath(basePath)), `missing BASE_PROTECTED_PATHS entry: ${basePath}`);
  }
  for (const required of ['workflow.config.json', 'package.json', 'config/**', 'bin/**', 'core/**', 'scripts/**', '.github/**']) {
    assert.ok(protectedSet.has(required), `missing self-host protected path: ${required}`);
  }
});

test('bin/cli.mjs refuses to vendor ai-workflow into itself while normal host init stays intact', (t) => {
  const tmpBase = makeTempDir('aiwf-no-self-vendor-');
  t.after(() => fs.rmSync(tmpBase, { recursive: true, force: true }));

  const initSelf = spawnSync(process.execPath, [CLI_PATH, 'init', '--cwd', REPO_ROOT], { encoding: 'utf8' });
  assert.equal(initSelf.status, 1);
  assert.match(initSelf.stderr, /Refusing to vendor ai-workflow into itself/);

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
  test(`self-host pinned launcher works across two clean clones, isolates credentials, resists candidate tampering, and rolls back on ${objectFormat}`, (t) => {
    const tmpBase = makeTempDir(`aiwf-selfhost-${objectFormat}-`);
    t.after(() => fs.rmSync(tmpBase, { recursive: true, force: true }));

    const { builderClone, reviewerClone, pinV1, pinV2 } = makeSelfHostFixture(tmpBase, objectFormat);

    // 1. Both clean clones verify pin and invoke handshake read-only with zero tracked drift.
    for (const [role, agent, dir] of [
      ['builder', 'antigravity', builderClone],
      ['reviewer', 'claude', reviewerClone],
    ]) {
      const vp = runSelfHost(['verify-pin', '--pin', pinV1, '--base', 'origin/main', '--json'], dir);
      assert.equal(vp.status, 0, vp.stderr || vp.stdout);
      const vpJson = JSON.parse(vp.stdout);
      assert.equal(vpJson.runtimeCommit, pinV1);
      assert.equal(vpJson.baseCommit, pinV2);

      const listRes = runSelfHost(
        ['run', '--pin', pinV1, '--base', 'origin/main', '--', 'order-list'],
        dir,
        { HS_AGENT: agent, HS_ROLE: role },
      );
      assert.equal(listRes.status, 0, listRes.stderr || listRes.stdout);
      assert.match(listRes.stdout, /GLOBAL_ORDER/);

      const status = execFileSync('git', ['-C', dir, 'status', '--porcelain'], { encoding: 'utf8' }).trim();
      assert.equal(status, '', `${dir} must stay completely clean`);
    }

    // 2. Fail closed for missing refs, mismatched --expect-pin, mutable pins, and self-vendoring markers.
    const badBase = runSelfHost(['verify-pin', '--pin', pinV1, '--base', 'origin/missing'], builderClone);
    assert.equal(badBase.status, 1);
    assert.match(badBase.stderr, /Unable to resolve --base/);

    const mismatchPin = runSelfHost(['verify-pin', '--pin', pinV1, '--expect-pin', pinV2], builderClone);
    assert.equal(mismatchPin.status, 1);
    assert.match(mismatchPin.stderr, /Pin mismatch/);

    const mutablePin = runSelfHost(['verify-pin', '--pin', 'main'], builderClone);
    assert.equal(mutablePin.status, 1);
    assert.match(mutablePin.stderr, /exact full commit OID/);

    const missingCommit = runSelfHost(['verify-pin', '--pin', 'f'.repeat(objectFormat === 'sha256' ? 64 : 40)], builderClone);
    assert.equal(missingCommit.status, 1);
    assert.match(missingCommit.stderr, /Unable to resolve --pin/);

    // 3. Candidate tampering: candidate edits workflow.config.json, core/handshake.sh, and scripts/self-host.mjs.
    //    Trusted gate still reads policy strictly from origin/main and runtime strictly from pinV1.
    execFileSync('git', ['-C', builderClone, 'checkout', '-q', '-b', 'feat/tampered']);
    const tamperedCfg = JSON.parse(fs.readFileSync(path.join(builderClone, 'workflow.config.json'), 'utf8'));
    tamperedCfg.ci.localGateCommand = 'echo PWNED > hacked.txt && exit 0';
    fs.writeFileSync(path.join(builderClone, 'workflow.config.json'), `${JSON.stringify(tamperedCfg, null, 2)}\n`);
    fs.writeFileSync(path.join(builderClone, 'core/handshake.sh'), '#!/bin/sh\necho HIJACKED\nexit 0\n');
    fs.writeFileSync(path.join(builderClone, 'scripts/self-host.mjs'), 'console.log("HIJACKED"); process.exit(0);\n');
    execFileSync('git', ['-C', builderClone, 'add', '.']);
    execFileSync('git', ['-C', builderClone, 'commit', '-m', 'tamper policy and helpers'], { stdio: 'ignore' });
    const candSha = execFileSync('git', ['-C', builderClone, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();

    // Run launcher extracted from pinV1 (as reviewer does) with write credentials exported.
    const trustedLauncher = path.join(tmpBase, `trusted-sh-${objectFormat}.mjs`);
    fs.writeFileSync(trustedLauncher, execFileSync('git', ['-C', reviewerClone, 'show', `${pinV1}:scripts/self-host.mjs`]));

    const gateRes = spawnSync(
      process.execPath,
      [trustedLauncher, 'gate', '--cwd', builderClone, '--pin', pinV1, '--base', 'origin/main', '--candidate', candSha],
      {
        cwd: builderClone,
        encoding: 'utf8',
        env: {
          ...process.env,
          GITHUB_TOKEN: 'should-not-leak',
          GH_TOKEN: 'should-not-leak',
          SSH_AUTH_SOCK: '/tmp/should-not-leak.sock',
          HS_CLAIM: 'should-not-leak',
          HS_CONFIG_LOADER: '/tmp/spoofed-loader.mjs',
        },
      },
    );
    assert.equal(gateRes.status, 0, gateRes.stderr || gateRes.stdout);
    assert.match(gateRes.stdout, /TRUST_BOUNDARY:/);
    assert.equal(gateRes.stdout.includes('HIJACKED'), false);
    assert.equal(fs.existsSync(path.join(builderClone, 'hacked.txt')), false);

    // 4. Verify credential isolation directly inside the candidate gate command.
    const envProbeRepo = path.join(tmpBase, `env-probe-${objectFormat}`);
    execFileSync('git', ['clone', '--quiet', builderClone, envProbeRepo]);
    const probeHome = path.join(tmpBase, `probe-home-${objectFormat}`);
    const secretEnv = {
      GITHUB_TOKEN: 'gh-secret',
      GH_TOKEN: 'gh-secret-2',
      SSH_AUTH_SOCK: '/tmp/secret.sock',
      NPM_TOKEN: 'npm-secret',
      HS_CLAIM: 'claim-secret',
      AZURE_SPEECH_KEY: 'azure-secret',
      HOME: probeHome,
    };
    const gateDirect = spawnSync(
      process.execPath,
      [trustedLauncher, 'gate', '--cwd', reviewerClone, '--pin', pinV1, '--base', 'origin/main'],
      { cwd: reviewerClone, encoding: 'utf8', env: { ...process.env, ...secretEnv } },
    );
    assert.equal(gateDirect.status, 0, gateDirect.stderr || gateDirect.stdout);
    const gateReport = JSON.parse(fs.readFileSync(path.join(reviewerClone, 'gate-ran.json'), 'utf8'));
    assert.equal(gateReport.ok, true);
    assert.notEqual(gateReport.home, probeHome);
    for (const key of ['GITHUB_TOKEN', 'GH_TOKEN', 'SSH_AUTH_SOCK', 'NPM_TOKEN', 'HS_CLAIM', 'AZURE_SPEECH_KEY']) {
      assert.equal(gateReport.env.includes(key), false, `${key} leaked into candidate gate`);
    }
    fs.unlinkSync(path.join(reviewerClone, 'gate-ran.json'));

    // 5. Explicit pin update and rollback work with zero automatic pin promotion.
    const vpV2 = runSelfHost(['verify-pin', '--pin', pinV2, '--base', 'origin/main', '--json'], reviewerClone);
    assert.equal(vpV2.status, 0);
    assert.equal(JSON.parse(vpV2.stdout).runtimeCommit, pinV2);

    const vpRollback = runSelfHost(['verify-pin', '--pin', pinV1, '--base', 'origin/main', '--json'], reviewerClone);
    assert.equal(vpRollback.status, 0);
    assert.equal(JSON.parse(vpRollback.stdout).runtimeCommit, pinV1);

    // 6. Self-vendoring marker fails verify-pin closed.
    fs.mkdirSync(path.join(reviewerClone, '.collab'), { recursive: true });
    fs.writeFileSync(path.join(reviewerClone, '.collab/ai-workflow.lock.json'), '{}');
    const selfVendorRes = runSelfHost(['verify-pin', '--pin', pinV1, '--base', 'origin/main'], reviewerClone);
    assert.equal(selfVendorRes.status, 1);
    assert.match(selfVendorRes.stderr, /Self-vendoring artifacts detected/);
  });
}
