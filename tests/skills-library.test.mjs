import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { stageInstructions, stages } from '../core/delivery-skills.mjs';
import { syncAgentSkills } from '../core/sync-agent-skills.mjs';
import { mergeConfig } from '../core/config-loader.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SKILLS_SRC = path.join(REPO_ROOT, 'skills');
const SCAN_SCRIPT = path.join(REPO_ROOT, 'skills/factories/review-factory/scripts/scan.sh');
const WATCH_SCRIPT = path.join(REPO_ROOT, 'skills/factories/review-factory/scripts/watch.sh');

function makeTempDir(prefix = 'ai-wf-lib-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function copyDir(src, dst) {
  fs.mkdirSync(dst, { recursive: true });
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    const s = path.join(src, entry.name);
    const d = path.join(dst, entry.name);
    const st = fs.lstatSync(s);
    assert.equal(st.isSymbolicLink(), false, `Unexpected symlink in skills/: ${s}`);
    if (st.isDirectory()) {
      copyDir(s, d);
    } else {
      fs.copyFileSync(s, d);
      fs.chmodSync(d, st.mode & 0o777);
    }
  }
}

test('real skills/registry.json syncs cleanly into a temp host repo and passes all stage checks', (t) => {
  const host = makeTempDir();
  t.after(() => fs.rmSync(host, { recursive: true, force: true }));

  copyDir(SKILLS_SRC, path.join(host, 'skills'));
  const cfg = mergeConfig({
    schemaVersion: 1,
    project: { name: 'host-sample', timezone: 'UTC' },
    skills: {
      sourceRoot: 'skills',
      generatedTargets: ['.agents/skills', '.claude/skills'],
      lenses: [
        'skills/lenses/lens-domain-compliance.md',
        'skills/lenses/lens-contract-regression.md',
      ],
    },
  });
  fs.mkdirSync(path.join(host, '.collab'), { recursive: true });
  fs.writeFileSync(path.join(host, '.collab/config.json'), JSON.stringify(cfg, null, 2));

  const synced = syncAgentSkills({ rootDir: host, registryPath: 'skills/registry.json' });
  assert.equal(synced.ok, true, synced.problems.join('\n'));

  const checked = syncAgentSkills({ rootDir: host, registryPath: 'skills/registry.json', check: true });
  assert.equal(checked.ok, true, checked.problems.join('\n'));

  // Verify core count (9), factories (2), and lenses (2).
  const registry = JSON.parse(fs.readFileSync(path.join(SKILLS_SRC, 'registry.json'), 'utf8'));
  assert.equal(registry.skills.filter((s) => s.group === 'core').length, 9);
  assert.equal(registry.skills.filter((s) => s.group === 'factories').length, 2);
  assert.equal(registry.lenses.length, 2);

  // Verify dual-lens line caps and executable bits on factory scripts.
  for (const lens of registry.lenses) {
    const lines = fs.readFileSync(path.join(REPO_ROOT, lens.source), 'utf8').trimEnd().split('\n').length;
    assert.ok(lines <= lens.maxLines, `${lens.name} exceeds ${lens.maxLines} lines (${lines})`);
  }
  assert.notEqual(fs.statSync(SCAN_SCRIPT).mode & 0o111, 0);
  assert.notEqual(fs.statSync(WATCH_SCRIPT).mode & 0o111, 0);

  // Verify builder-factory pointer preserves disable-model-invocation: true.
  const bfPtr = fs.readFileSync(path.join(host, '.agents/skills/builder-factory/SKILL.md'), 'utf8');
  assert.ok(bfPtr.includes('disable-model-invocation: true'));
  assert.ok(bfPtr.includes('.claude/skills/builder-factory/SKILL.md'));

  // Verify stageInstructions builds cleanly for all 10 stages and attaches dual lenses on R3.
  for (const stage of Object.keys(stages)) {
    const txt = stageInstructions(stage, [], { rootDir: host, config: cfg, risk: 'R2' });
    assert.ok(txt.length > 50, `Empty instructions for stage ${stage}`);
  }
  const r3Review = stageInstructions('review', [], { rootDir: host, config: cfg, risk: 'R3' });
  assert.ok(r3Review.includes('Domain & Compliance Review Lens'));
  assert.ok(r3Review.includes('Contract & Regression Review Lens'));
});

test('review-factory scan.sh and watch.sh pass syntax check and run on SHA-256 fixture repo', (t) => {
  for (const script of [SCAN_SCRIPT, WATCH_SCRIPT]) {
    const res = spawnSync('sh', ['-n', script], { encoding: 'utf8' });
    assert.equal(res.status, 0, res.stderr);
  }

  const root = makeTempDir('ai-wf-rf-');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const remote = path.join(root, 'remote.git');
  const work = path.join(root, 'work');
  const fakeBin = path.join(root, 'fake-bin');
  fs.mkdirSync(remote);
  fs.mkdirSync(work);
  fs.mkdirSync(fakeBin);

  // Fake gh CLI returning empty PR list.
  const ghShim = path.join(fakeBin, 'gh');
  fs.writeFileSync(ghShim, '#!/bin/sh\necho "|"\n');
  fs.chmodSync(ghShim, 0o755);

  const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
  git(remote, 'init', '--bare', '--object-format=sha256', '-b', 'main');
  git(work, 'init', '--object-format=sha256', '-b', 'main');
  git(work, 'config', 'user.email', 'test@example.com');
  git(work, 'config', 'user.name', 'Test User');
  git(work, 'remote', 'add', 'origin', remote);

  fs.mkdirSync(path.join(work, 'core'), { recursive: true });
  fs.copyFileSync(path.join(REPO_ROOT, 'core/config-loader.mjs'), path.join(work, 'core/config-loader.mjs'));
  fs.copyFileSync(path.join(REPO_ROOT, 'core/handshake.sh'), path.join(work, 'core/handshake.sh'));
  fs.chmodSync(path.join(work, 'core/handshake.sh'), 0o755);
  fs.mkdirSync(path.join(work, 'packages/contracts'), { recursive: true });
  fs.mkdirSync(path.join(work, 'packages/orders'), { recursive: true });
  fs.copyFileSync(path.join(REPO_ROOT, 'packages/contracts/index.mjs'), path.join(work, 'packages/contracts/index.mjs'));
  fs.copyFileSync(path.join(REPO_ROOT, 'packages/orders/index.mjs'), path.join(work, 'packages/orders/index.mjs'));

  fs.mkdirSync(path.join(work, 'skills/factories/review-factory/scripts'), { recursive: true });
  fs.copyFileSync(SCAN_SCRIPT, path.join(work, 'skills/factories/review-factory/scripts/scan.sh'));
  fs.chmodSync(path.join(work, 'skills/factories/review-factory/scripts/scan.sh'), 0o755);
  fs.copyFileSync(WATCH_SCRIPT, path.join(work, 'skills/factories/review-factory/scripts/watch.sh'));
  fs.chmodSync(path.join(work, 'skills/factories/review-factory/scripts/watch.sh'), 0o755);

  fs.mkdirSync(path.join(work, '.collab'), { recursive: true });
  fs.writeFileSync(path.join(work, '.collab/config.json'), JSON.stringify({
    schemaVersion: 1,
    project: { name: 'rf-fixture', repo: 'acme/rf-fixture', timezone: 'UTC' },
    agents: { allowed: ['claude', 'codex'] },
    branches: { default: 'main', orders: 'work-orders', planIds: 'plan-ids' },
    paths: { ordinaryAllowlist: ['src/'] },
  }, null, 2));
  fs.mkdirSync(path.join(work, 'src'), { recursive: true });
  fs.writeFileSync(path.join(work, 'src/app.mjs'), 'export const app = 1;\n');
  git(work, 'add', '.');
  git(work, 'commit', '-m', 'init rf fixture');
  git(work, 'push', '-u', 'origin', 'main');

  const emptyTree = git(work, 'mktree');
  const pidCommit = execFileSync('git', ['commit-tree', emptyTree, '-m', 'plan-id 0: bootstrap'], { cwd: work, encoding: 'utf8' }).trim();
  git(work, 'push', 'origin', `${pidCommit}:refs/heads/plan-ids`);
  const woCommit = execFileSync('git', ['commit-tree', emptyTree, '-m', '[ORDER:INIT] bootstrap'], { cwd: work, encoding: 'utf8' }).trim();
  git(work, 'push', 'origin', `${woCommit}:refs/heads/work-orders`);

  const envBase = { ...process.env, PATH: `${fakeBin}:${process.env.PATH}` };

  // Reject agent not in configured agents.allowed.
  const badAgent = spawnSync('sh', [path.join(work, 'skills/factories/review-factory/scripts/scan.sh')], {
    cwd: work,
    env: { ...envBase, HS_AGENT: 'antigravity' },
    encoding: 'utf8',
  });
  assert.notEqual(badAgent.status, 0);
  assert.match(badAgent.stdout, /^SCAN_ERROR HS_AGENT/);

  // Empty queue scan succeeds cleanly.
  const scanEmpty = spawnSync('sh', [path.join(work, 'skills/factories/review-factory/scripts/scan.sh')], {
    cwd: work,
    env: { ...envBase, HS_AGENT: 'codex' },
    encoding: 'utf8',
  });
  assert.equal(scanEmpty.status, 0, scanEmpty.stderr + scanEmpty.stdout);
  assert.match(scanEmpty.stdout, /^SCAN_DONE .* pending=0 stalled=0 active_other=0/m);

  // watch.sh --max 1 exits cleanly with WATCH_IDLE on empty queue.
  const watchIdle = spawnSync('sh', [path.join(work, 'skills/factories/review-factory/scripts/watch.sh'), '--max', '1'], {
    cwd: work,
    env: { ...envBase, HS_AGENT: 'codex', WATCH_INTERVAL: '1' },
    encoding: 'utf8',
  });
  assert.equal(watchIdle.status, 0, watchIdle.stderr + watchIdle.stdout);
  assert.match(watchIdle.stdout, /=== WATCH_IDLE ===/);

  // Post a CLAIMED order with a READY signal and verify scan.sh reports PENDING.
  const hsPath = path.join(work, 'core/handshake.sh');
  const orderFile = path.join(root, 'ord-1.md');
  fs.writeFileSync(orderFile, [
    'ID: 1',
    'TITLE: Ready item',
    'PRIORITY: P1',
    'BRANCH: feat/plan-1-ready',
    'BASE: main',
    'WORKFLOW: CROSS',
    'RISK: R1',
    'COMPLEXITY: L1',
    'MERGE_POLICY: AUTO_AFTER_PASS',
    'BUILDER_MODEL: STANDARD',
    'REVIEWER_MODEL: STANDARD',
    'WRITE_SCOPE: src/app.mjs',
    'DEPLOY: NO',
    '',
    '## Builder',
    '- Update app.',
    '',
    '## Reviewer',
    '- Verify app.',
    '',
  ].join('\n'));
  assert.equal(spawnSync('sh', [hsPath, 'claim-id', 'Ready item'], { cwd: work, env: { ...envBase, HS_AGENT: 'claude' }, encoding: 'utf8' }).status, 0);
  assert.equal(spawnSync('sh', [hsPath, 'order-post', orderFile], { cwd: work, env: { ...envBase, HS_AGENT: 'claude' }, encoding: 'utf8' }).status, 0);
  const bClaim = spawnSync('sh', [hsPath, 'order-next', 'builder', 'claude'], { cwd: work, env: { ...envBase, HS_AGENT: 'claude' }, encoding: 'utf8' });
  const bToken = bClaim.stdout.match(/^BUILDER_CLAIM:\s*([0-9a-f]{64}|[0-9a-f]{40})/m)?.[1] || '';
  assert.ok(bToken.length === 64);
  assert.equal(spawnSync('sh', [hsPath, 'order-start', 'builder', '1', bToken], { cwd: work, env: { ...envBase, HS_AGENT: 'claude' }, encoding: 'utf8' }).status, 0);
  assert.equal(spawnSync('sh', [hsPath, 'init-builder', 'main', 'feat/plan-1-ready'], { cwd: work, env: { ...envBase, HS_AGENT: 'claude', HS_CLAIM: bToken }, encoding: 'utf8' }).status, 0);
  fs.writeFileSync(path.join(work, 'src/app.mjs'), 'export const app = 2;\n');
  const notes = path.join(root, 'notes.txt');
  fs.writeFileSync(notes, '## Manifest\nBumped app.\n');
  assert.equal(spawnSync('sh', [hsPath, 'push-ready', 'feat/plan-1-ready', '1', 'Bump app', notes], { cwd: work, env: { ...envBase, HS_AGENT: 'claude', HS_CLAIM: bToken }, encoding: 'utf8' }).status, 0);

  const scanPending = spawnSync('sh', [path.join(work, 'skills/factories/review-factory/scripts/scan.sh')], {
    cwd: work,
    env: { ...envBase, HS_AGENT: 'codex' },
    encoding: 'utf8',
  });
  assert.equal(scanPending.status, 0, scanPending.stderr + scanPending.stdout);
  assert.match(scanPending.stdout, /^PENDING 1 1 [0-9a-f]{7} OPEN\/OPEN /m);
  assert.match(scanPending.stdout, /^SCAN_DONE .* pending=1 /m);
});

test('builder self-check standards stay in the core skills and ship with their case library', (t) => {
  const host = makeTempDir('ai-wf-selfcheck-');
  t.after(() => fs.rmSync(host, { recursive: true, force: true }));
  copyDir(SKILLS_SRC, path.join(host, 'skills'));
  const synced = syncAgentSkills({ rootDir: host, registryPath: 'skills/registry.json' });
  assert.equal(synced.ok, true, synced.problems.join('\n'));

  const cfg = mergeConfig({ schemaVersion: 1, skills: { sourceRoot: 'skills' } });
  for (const mirror of ['.agents/skills', '.claude/skills']) {
    for (const stage of ['build', 'repair']) {
      const txt = stageInstructions(stage, [], { rootDir: host, config: cfg, skillMirrorDir: mirror });
      for (const rule of [
        'single guard',
        'state-transition table',
        '**Mutation check**',
        '### Self-check evidence',
        'Repair the root cause, not the cited line',
        'through the real writer function',
        '| Async & switching |',
      ]) {
        assert.ok(txt.includes(rule), `${mirror} ${stage} instructions lack: ${rule}`);
      }
    }

    // The case library is mirrored, its link resolves, and every section named in its index exists.
    const skillDir = path.join(host, mirror, 'implementation');
    const skill = fs.readFileSync(path.join(skillDir, 'SKILL.md'), 'utf8');
    const link = skill.match(/\[cases\]\(([^)]+)\)/);
    assert.ok(link, `${mirror} implementation does not link the case library`);
    const cases = fs.readFileSync(path.join(skillDir, link[1]), 'utf8');
    const indexed = [...cases.matchAll(/^\| [^|]+ \| ([A-Z]) \|/gm)].map((m) => m[1]);
    const sections = [...cases.matchAll(/^## ([A-Z])\. /gm)].map((m) => m[1]);
    assert.deepEqual(indexed, ['A', 'B', 'C', 'D', 'E']);
    assert.deepEqual(sections, indexed);
  }
});
