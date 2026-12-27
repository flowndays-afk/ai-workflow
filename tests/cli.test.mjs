import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CLI_PATH = path.join(REPO_ROOT, 'bin', 'cli.mjs');

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function runCli(args, cwd = REPO_ROOT, extraEnv = {}) {
  return spawnSync(process.execPath, [CLI_PATH, ...args], {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, ...extraEnv },
  });
}

function initGitRepo(dir, objectFormat = 'sha1') {
  execFileSync('git', ['init', '-b', 'main', `--object-format=${objectFormat}`, dir], { stdio: 'ignore' });
  execFileSync('git', ['-C', dir, 'config', 'user.name', 'Test User']);
  execFileSync('git', ['-C', dir, 'config', 'user.email', 'test@example.com']);
  fs.writeFileSync(path.join(dir, 'README.md'), '# host\n');
  execFileSync('git', ['-C', dir, 'add', 'README.md']);
  execFileSync('git', ['-C', dir, 'commit', '-m', 'init'], { stdio: 'ignore' });
}

for (const objectFormat of ['sha1', 'sha256']) {
  test(`cli init/sync/doctor/handshake end-to-end on ${objectFormat} host repo`, (t) => {
    const tmpBase = makeTempDir(`aiwf-e2e-${objectFormat}-`);
    t.after(() => fs.rmSync(tmpBase, { recursive: true, force: true }));

    const repoDir = path.join(tmpBase, 'host-app');
    const bareDir = path.join(tmpBase, 'origin.git');
    fs.mkdirSync(repoDir, { recursive: true });
    initGitRepo(repoDir, objectFormat);
    execFileSync('git', ['init', '--bare', `--object-format=${objectFormat}`, bareDir], { stdio: 'ignore' });
    execFileSync('git', ['-C', repoDir, 'remote', 'add', 'origin', bareDir]);

    const initRes = runCli(['init', '--cwd', repoDir, '--preset', 'node-ts', '--init-ledgers', '--json']);
    assert.equal(initRes.status, 0, initRes.stderr || initRes.stdout);
    const initJson = JSON.parse(initRes.stdout);
    assert.equal(initJson.ok, true);
    assert.equal(initJson.configPath, '.collab/config.json');
    assert.equal(initJson.includeFactories, false);
    assert.deepEqual(initJson.ledgers.created.sort(), ['plan-ids', 'work-orders']);

    // Verify expected files exist and are ordinary files (no symlinks).
    for (const rel of [
      '.collab/config.json',
      '.collab/config.schema.json',
      '.collab/ai-workflow.lock.json',
      'AGENTS.md',
      'CLAUDE.md',
      'GEMINI.md',
      'docs/work-order-template.md',
      'scripts/collab/handshake.sh',
      'scripts/collab/verify-local-ci.sh',
      'scripts/collab/config-loader.mjs',
      'scripts/collab/sync-agent-skills.mjs',
      'ops/agent-skills/registry.json',
      'ops/agent-skills/core/git-handshake/scripts/handshake.sh',
      'ops/agent-skills/core/decision-agent/references/rules.md',
      '.agents/skills/delivery-flow/SKILL.md',
      '.agents/skills/work-orders/SKILL.md',
      '.agents/skills/git-handshake/scripts/handshake.sh',
      '.claude/skills/git-handshake/scripts/handshake.sh',
    ]) {
      const lst = fs.lstatSync(path.join(repoDir, rel));
      assert.equal(lst.isSymbolicLink(), false, `${rel} must not be a symlink`);
      assert.equal(lst.isFile(), true, `${rel} must be a regular file`);
    }

    // Config has sanitized project name and stripped example-org placeholder.
    const cfg = JSON.parse(fs.readFileSync(path.join(repoDir, '.collab/config.json'), 'utf8'));
    assert.equal(cfg.project.name, 'host-app');
    assert.equal(cfg.project.owner, undefined);
    assert.equal(cfg.project.repo, undefined);
    assert.equal(cfg.features.factories, false);
    assert.equal(cfg.skills.domains.length, 0);

    // Doctor & sync --check pass.
    const docRes = runCli(['doctor', '--cwd', repoDir, '--json']);
    assert.equal(docRes.status, 0, docRes.stdout || docRes.stderr);
    const docJson = JSON.parse(docRes.stdout);
    assert.equal(docJson.ok, true);
    assert.equal(docJson.fails, 0);

    const syncCheck = runCli(['sync', '--cwd', repoDir, '--check']);
    assert.equal(syncCheck.status, 0, syncCheck.stderr || syncCheck.stdout);
    assert.match(syncCheck.stdout, /SYNC_OK/);

    // Vendored sync-agent-skills.mjs --check works directly from host repo root.
    const vendoredSync = spawnSync(process.execPath, ['scripts/collab/sync-agent-skills.mjs', '--check'], {
      cwd: repoDir,
      encoding: 'utf8',
    });
    assert.equal(vendoredSync.status, 0, vendoredSync.stderr || vendoredSync.stdout);
    assert.match(vendoredSync.stdout, /agent skills in sync/);

    // Commit vendored files, push main + ledgers to local bare origin, and run vendored handshake.sh.
    execFileSync('git', ['-C', repoDir, 'add', '.']);
    execFileSync('git', ['-C', repoDir, 'commit', '-m', 'vendor ai-workflow'], { stdio: 'ignore' });
    execFileSync('git', ['-C', repoDir, 'push', '-u', 'origin', 'main', 'plan-ids', 'work-orders'], { stdio: 'ignore' });
    execFileSync('git', ['-C', repoDir, 'fetch', 'origin'], { stdio: 'ignore' });

    const peek = spawnSync('sh', ['.agents/skills/git-handshake/scripts/handshake.sh', 'order-peek', 'builder', 'claude'], {
      cwd: repoDir,
      encoding: 'utf8',
      env: { ...process.env, HS_AGENT: 'claude' },
    });
    assert.equal(peek.status, 0, `${peek.stdout}\n${peek.stderr}`);
    assert.match(peek.stdout, /QUEUE_EMPTY/);
  });
}

test('cli init --with-factories --config-path workflow.config.json', (t) => {
  const repoDir = makeTempDir('aiwf-factories-');
  t.after(() => fs.rmSync(repoDir, { recursive: true, force: true }));
  initGitRepo(repoDir, 'sha1');

  const initRes = runCli([
    'init',
    '--cwd', repoDir,
    '--preset', 'minimal',
    '--config-path', 'workflow.config.json',
    '--with-factories',
  ]);
  assert.equal(initRes.status, 0, initRes.stderr || initRes.stdout);
  assert.equal(fs.existsSync(path.join(repoDir, 'workflow.config.json')), true);
  assert.equal(fs.existsSync(path.join(repoDir, '.collab/config.json')), false);

  const wfCfg = JSON.parse(fs.readFileSync(path.join(repoDir, 'workflow.config.json'), 'utf8'));
  assert.equal(wfCfg.$schema, './.collab/config.schema.json');
  assert.equal(wfCfg.features.factories, true);

  for (const execRel of [
    'ops/agent-skills/factories/review-factory/scripts/scan.sh',
    'ops/agent-skills/factories/review-factory/scripts/watch.sh',
    '.agents/skills/review-factory/scripts/scan.sh',
    '.claude/skills/review-factory/scripts/watch.sh',
  ]) {
    const st = fs.lstatSync(path.join(repoDir, execRel));
    assert.equal(st.isSymbolicLink(), false);
    assert.notEqual(st.mode & 0o111, 0, `${execRel} must be executable`);
  }

  assert.equal(fs.existsSync(path.join(repoDir, '.claude/skills/builder-factory/SKILL.md')), true);
  assert.equal(fs.existsSync(path.join(repoDir, '.agents/skills/builder-factory/SKILL.md')), true);

  const docRes = runCli(['doctor', '--cwd', repoDir, '--json']);
  assert.equal(docRes.status, 0, docRes.stdout || docRes.stderr);
  assert.equal(JSON.parse(docRes.stdout).ok, true);
});

test('cli preserves user-owned config, templates, rules.md, and custom domain skills', (t) => {
  const repoDir = makeTempDir('aiwf-preserve-');
  t.after(() => fs.rmSync(repoDir, { recursive: true, force: true }));
  initGitRepo(repoDir, 'sha1');

  const customCfg = {
    schemaVersion: 1,
    project: { name: 'custom-host', timezone: 'UTC' },
    paths: { protected: ['infra/prod/**'] },
    skills: {
      sourceRoot: 'ops/agent-skills',
      generatedTargets: ['.agents/skills', '.claude/skills'],
      forbidRepoSymlinks: true,
      domains: [{ name: 'custom-guard', match: '^src/', path: 'ops/agent-skills/domains/custom-guard' }],
    },
  };
  fs.mkdirSync(path.join(repoDir, '.collab'), { recursive: true });
  fs.writeFileSync(path.join(repoDir, '.collab/config.json'), JSON.stringify(customCfg, null, 2));
  fs.writeFileSync(path.join(repoDir, 'AGENTS.md'), '# Custom Host AGENTS\n');
  fs.mkdirSync(path.join(repoDir, 'ops/agent-skills/core/decision-agent/references'), { recursive: true });
  fs.writeFileSync(path.join(repoDir, 'ops/agent-skills/core/decision-agent/references/rules.md'), '# Custom Rules\n');
  fs.mkdirSync(path.join(repoDir, 'ops/agent-skills/domains/custom-guard'), { recursive: true });
  fs.writeFileSync(
    path.join(repoDir, 'ops/agent-skills/domains/custom-guard/SKILL.md'),
    '---\nname: custom-guard\ndescription: Custom domain guardrail\n---\n\n# Custom Guard\n',
  );
  fs.writeFileSync(
    path.join(repoDir, 'ops/agent-skills/registry.json'),
    JSON.stringify({
      schemaVersion: 1,
      singleSourceRoot: 'ops/agent-skills',
      generatedTargets: ['.agents/skills', '.claude/skills'],
      skills: [
        {
          name: 'custom-guard',
          group: 'domains',
          source: 'ops/agent-skills/domains/custom-guard',
          manualOnly: false,
          mirrorTargets: ['.agents/skills/custom-guard', '.claude/skills/custom-guard'],
          pointerTargets: [],
        },
      ],
    }, null, 2),
  );

  const initRes = runCli(['init', '--cwd', repoDir]);
  assert.equal(initRes.status, 0, initRes.stderr || initRes.stdout);

  const syncRes = runCli(['sync', '--cwd', repoDir]);
  assert.equal(syncRes.status, 0, syncRes.stderr || syncRes.stdout);

  // User-owned files remain untouched.
  assert.equal(JSON.parse(fs.readFileSync(path.join(repoDir, '.collab/config.json'), 'utf8')).project.name, 'custom-host');
  assert.equal(fs.readFileSync(path.join(repoDir, 'AGENTS.md'), 'utf8'), '# Custom Host AGENTS\n');
  assert.equal(fs.readFileSync(path.join(repoDir, 'ops/agent-skills/core/decision-agent/references/rules.md'), 'utf8'), '# Custom Rules\n');
  assert.equal(fs.existsSync(path.join(repoDir, '.agents/skills/custom-guard/SKILL.md')), true);
  assert.equal(fs.existsSync(path.join(repoDir, '.claude/skills/custom-guard/SKILL.md')), true);

  assert.equal(runCli(['doctor', '--cwd', repoDir]).status, 0);
  assert.equal(runCli(['sync', '--cwd', repoDir, '--check']).status, 0);
});

test('cli sync --pin HEAD records resolved 64-hex commit SHA from ai-workflow repo', (t) => {
  const repoDir = makeTempDir('aiwf-pin-');
  t.after(() => fs.rmSync(repoDir, { recursive: true, force: true }));
  initGitRepo(repoDir, 'sha1');

  const syncRes = runCli(['sync', '--cwd', repoDir, '--source', REPO_ROOT, '--pin', 'HEAD', '--json']);
  assert.equal(syncRes.status, 0, syncRes.stderr || syncRes.stdout);
  const expectedSha = execFileSync('git', ['-C', REPO_ROOT, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  const lock = JSON.parse(fs.readFileSync(path.join(repoDir, '.collab/ai-workflow.lock.json'), 'utf8'));
  assert.equal(lock.pin, 'HEAD');
  assert.equal(lock.sourceCommit, expectedSha);
  assert.match(lock.sourceCommit, /^[0-9a-f]{64}$/);
});

test('cli doctor and sync --check detect drift, mode loss, symlinks, and invalid config', (t) => {
  const repoDir = makeTempDir('aiwf-doctor-fail-');
  t.after(() => fs.rmSync(repoDir, { recursive: true, force: true }));
  initGitRepo(repoDir, 'sha1');

  assert.equal(runCli(['init', '--cwd', repoDir]).status, 0);

  // 1. Content drift -> sync --check & doctor fail, sync repairs.
  const hsPath = path.join(repoDir, 'scripts/collab/handshake.sh');
  fs.appendFileSync(hsPath, '\n# drifted\n');
  assert.equal(runCli(['sync', '--cwd', repoDir, '--check']).status, 1);
  let doc = JSON.parse(runCli(['doctor', '--cwd', repoDir, '--json']).stdout);
  assert.equal(doc.checks.find((c) => c.id === 'lockfile.integrity').status, 'fail');

  assert.equal(runCli(['sync', '--cwd', repoDir]).status, 0);
  assert.equal(runCli(['sync', '--cwd', repoDir, '--check']).status, 0);

  // 2. Executable bit loss -> doctor fails executables.bits.
  fs.chmodSync(hsPath, 0o644);
  doc = JSON.parse(runCli(['doctor', '--cwd', repoDir, '--json']).stdout);
  assert.equal(doc.checks.find((c) => c.id === 'executables.bits').status, 'fail');
  fs.chmodSync(hsPath, 0o755);

  // 3. Symlink injection -> doctor fails symlinks.none and skills.sync.
  const badLink = path.join(repoDir, '.agents/skills/bad-link');
  fs.symlinkSync(path.join(repoDir, 'README.md'), badLink);
  doc = JSON.parse(runCli(['doctor', '--cwd', repoDir, '--json']).stdout);
  assert.equal(doc.checks.find((c) => c.id === 'symlinks.none').status, 'fail');
  assert.equal(doc.checks.find((c) => c.id === 'skills.sync').status, 'fail');
  fs.unlinkSync(badLink);

  // 4. Invalid JSON config -> doctor fails config.valid.
  fs.writeFileSync(path.join(repoDir, '.collab/config.json'), '{broken json');
  const badDocRes = runCli(['doctor', '--cwd', repoDir, '--json']);
  assert.equal(badDocRes.status, 1);
  doc = JSON.parse(badDocRes.stdout);
  assert.equal(doc.checks.find((c) => c.id === 'config.valid').status, 'fail');
});
