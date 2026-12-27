import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { domainPaths, stageInstructions, workerStage } from '../core/delivery-skills.mjs';
import { syncAgentSkills } from '../core/sync-agent-skills.mjs';
import { mergeConfig } from '../core/config-loader.mjs';

function makeTempDir(prefix = 'ai-wf-skills-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function writeFile(root, rel, content, mode = 0o644) {
  const abs = path.join(root, rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, content);
  fs.chmodSync(abs, mode);
  return abs;
}

function skillMd(name, desc, body, { manualOnly = false } = {}) {
  return [
    '---',
    `name: ${name}`,
    `description: ${desc}`,
    ...(manualOnly ? ['disable-model-invocation: true'] : []),
    '---',
    '',
    body,
    '',
  ].join('\n');
}

function buildSkillsFixture(root) {
  const cfg = mergeConfig({
    schemaVersion: 1,
    project: { name: 'fixture-skills' },
    skills: {
      sourceRoot: 'ops/agent-skills',
      generatedTargets: ['.agents/skills', '.claude/skills'],
      lenses: [
        'ops/agent-skills/lenses/lens-domain-compliance.md',
        'ops/agent-skills/lenses/lens-contract-regression.md',
      ],
      domains: [
        { name: 'ui-copy', match: '^src/ui/', path: 'ops/agent-skills/domains/ui-copy', role: 'build' },
        { name: 'ui-audit', match: '^src/ui/', path: 'ops/agent-skills/domains/ui-audit', role: 'review' },
      ],
    },
  });
  writeFile(root, '.collab/config.json', JSON.stringify(cfg, null, 2));

  writeFile(root, 'ops/agent-skills/core/engineering-quality/SKILL.md', skillMd('engineering-quality', 'Quality baseline', 'Check contracts.'));
  writeFile(root, 'ops/agent-skills/core/implementation/SKILL.md', skillMd('implementation', 'Builder workflow', 'Build cleanly.'));
  writeFile(root, 'ops/agent-skills/core/independent-review/SKILL.md', skillMd('independent-review', 'Reviewer workflow', 'Review independently.'));
  writeFile(root, 'ops/agent-skills/core/git-handshake/SKILL.md', skillMd('git-handshake', 'Git handshake', 'Use handshake.sh.'));
  writeFile(root, 'ops/agent-skills/core/git-handshake/scripts/handshake.sh', '#!/bin/sh\necho ok\n', 0o755);
  writeFile(root, 'ops/agent-skills/domains/ui-copy/SKILL.md', skillMd('ui-copy', 'UI copy guard', 'Keep copy clean.'));
  writeFile(root, 'ops/agent-skills/domains/ui-audit/SKILL.md', skillMd('ui-audit', 'UI audit guard', 'Audit copy.'));
  writeFile(root, 'ops/agent-skills/factories/manual-factory/SKILL.md', skillMd(
    'manual-factory',
    'Optional manual factory',
    '# Manual Factory\n## Entry\n## Roles\n## Queue\n## Safety\n',
    { manualOnly: true },
  ));
  writeFile(root, 'ops/agent-skills/lenses/lens-domain-compliance.md', '# Domain Lens\nVerify compliance.\n');
  writeFile(root, 'ops/agent-skills/lenses/lens-contract-regression.md', '# Contract Lens\nVerify contracts.\n');

  const registry = {
    singleSourceRoot: 'ops/agent-skills',
    generatedTargets: ['.agents/skills', '.claude/skills'],
    forbidRepoSymlinks: true,
    deprecatedSkills: ['legacy-skill'],
    skeletonRules: {
      factories: ['ops/agent-skills/factories/manual-factory/SKILL.md'],
      requiredSections: ['## Entry', '## Roles', '## Queue', '## Safety'],
    },
    lenses: [
      {
        source: 'ops/agent-skills/lenses/lens-domain-compliance.md',
        maxLines: 20,
        syncTargets: ['.agents/skills/independent-review/references/lens-domain-compliance.md'],
      },
      {
        source: 'ops/agent-skills/lenses/lens-contract-regression.md',
        maxLines: 20,
        syncTargets: ['.agents/skills/independent-review/references/lens-contract-regression.md'],
      },
    ],
    skills: [
      {
        name: 'engineering-quality',
        source: 'ops/agent-skills/core/engineering-quality',
        manualOnly: false,
        mirrorTargets: ['.agents/skills/engineering-quality', '.claude/skills/engineering-quality'],
        pointerTargets: [],
      },
      {
        name: 'implementation',
        source: 'ops/agent-skills/core/implementation',
        manualOnly: false,
        mirrorTargets: ['.agents/skills/implementation', '.claude/skills/implementation'],
        pointerTargets: [],
      },
      {
        name: 'independent-review',
        source: 'ops/agent-skills/core/independent-review',
        manualOnly: false,
        mirrorTargets: ['.agents/skills/independent-review', '.claude/skills/independent-review'],
        pointerTargets: [],
      },
      {
        name: 'git-handshake',
        source: 'ops/agent-skills/core/git-handshake',
        manualOnly: false,
        mirrorTargets: ['.agents/skills/git-handshake'],
        pointerTargets: ['.claude/skills/git-handshake/SKILL.md'],
      },
      {
        name: 'ui-copy',
        source: 'ops/agent-skills/domains/ui-copy',
        manualOnly: false,
        mirrorTargets: [],
        pointerTargets: ['.agents/skills/ui-copy/SKILL.md'],
      },
      {
        name: 'ui-audit',
        source: 'ops/agent-skills/domains/ui-audit',
        manualOnly: false,
        mirrorTargets: [],
        pointerTargets: ['.agents/skills/ui-audit/SKILL.md'],
      },
      {
        name: 'manual-factory',
        source: 'ops/agent-skills/factories/manual-factory',
        manualOnly: true,
        mirrorTargets: [],
        pointerTargets: ['.agents/skills/manual-factory/SKILL.md'],
      },
    ],
  };
  writeFile(root, 'ops/agent-skills/registry.json', JSON.stringify(registry, null, 2));
  return { cfg, registry };
}

test('delivery-skills routes stages, role-filtered domains, dual lenses, and blocks path traversal', (t) => {
  const root = makeTempDir();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const { cfg } = buildSkillsFixture(root);
  assert.equal(syncAgentSkills({ rootDir: root }).ok, true);

  assert.equal(workerStage('Builder', 1), 'build');
  assert.equal(workerStage('Builder', 2), 'repair');
  assert.equal(workerStage('Reviewer', 1), 'review');
  assert.equal(workerStage('Reviewer', 3), 'recheck');
  assert.throws(() => workerStage('Unknown', 1), /Unknown worker role/);

  assert.deepEqual(domainPaths('build', ['src/ui/app.tsx'], cfg), ['ops/agent-skills/domains/ui-copy']);
  assert.deepEqual(domainPaths('review', ['src/ui/app.tsx'], cfg), ['ops/agent-skills/domains/ui-audit']);

  const r2Review = stageInstructions('review', ['src/ui/app.tsx'], { rootDir: root, config: cfg, risk: 'R2' });
  assert.ok(r2Review.includes('Audit copy.'));
  assert.ok(!r2Review.includes('Domain Lens'));

  const r3Review = stageInstructions('review', ['src/ui/app.tsx'], { rootDir: root, config: cfg, risk: 'R3' });
  assert.ok(r3Review.includes('Domain Lens'));
  assert.ok(r3Review.includes('Contract Lens'));

  const badLensCfg = mergeConfig({ schemaVersion: 1, skills: { lenses: ['../escape.md'] } });
  assert.throws(() => stageInstructions('review', [], { rootDir: root, config: badLensCfg, selfReview: true }), /Unsafe relative path/);
});

test('syncAgentSkills validates mirrors, pointers, drift, symlinks, skeletons, maxLines, deprecated, and link-global', (t) => {
  const root = makeTempDir();
  const fakeHome = makeTempDir('ai-wf-home-');
  t.after(() => {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(fakeHome, { recursive: true, force: true });
  });
  buildSkillsFixture(root);

  const synced = syncAgentSkills({ rootDir: root });
  assert.equal(synced.ok, true, synced.problems.join('\n'));
  assert.ok(synced.wrote.includes('.agents/skills/delivery-flow/SKILL.md'));
  assert.equal(syncAgentSkills({ rootDir: root, check: true }).ok, true);

  // Executable bit preserved on handshake.sh mirror.
  const hsMirrorMode = fs.statSync(path.join(root, '.agents/skills/git-handshake/scripts/handshake.sh')).mode;
  assert.notEqual(hsMirrorMode & 0o111, 0);

  // Manual pointer preserves disable-model-invocation: true in English.
  const ptr = fs.readFileSync(path.join(root, '.agents/skills/manual-factory/SKILL.md'), 'utf8');
  assert.ok(ptr.includes('disable-model-invocation: true'));
  assert.ok(ptr.includes('explicitly requests'));

  // Drift detection.
  fs.writeFileSync(path.join(root, '.agents/skills/ui-copy/SKILL.md'), 'drifted\n');
  const drift = syncAgentSkills({ rootDir: root, check: true });
  assert.equal(drift.ok, false);
  assert.ok(drift.problems.some((p) => p.includes('out of date')));
  assert.equal(syncAgentSkills({ rootDir: root }).ok, true);

  // Non-executable handshake.sh rejected.
  fs.chmodSync(path.join(root, 'ops/agent-skills/core/git-handshake/scripts/handshake.sh'), 0o644);
  const badExec = syncAgentSkills({ rootDir: root, check: true });
  assert.equal(badExec.ok, false);
  assert.ok(badExec.problems.some((p) => p.includes('must be executable')));
  fs.chmodSync(path.join(root, 'ops/agent-skills/core/git-handshake/scripts/handshake.sh'), 0o755);

  // Lens maxLines violation rejected.
  const lensAbs = path.join(root, 'ops/agent-skills/lenses/lens-domain-compliance.md');
  const origLens = fs.readFileSync(lensAbs, 'utf8');
  fs.writeFileSync(lensAbs, Array.from({ length: 25 }, (_, i) => `line ${i}`).join('\n'));
  const badLens = syncAgentSkills({ rootDir: root, check: true });
  assert.equal(badLens.ok, false);
  assert.ok(badLens.problems.some((p) => p.includes('exceeds maxLines')));
  fs.writeFileSync(lensAbs, origLens);

  // Missing factory skeleton section rejected.
  const facAbs = path.join(root, 'ops/agent-skills/factories/manual-factory/SKILL.md');
  const origFac = fs.readFileSync(facAbs, 'utf8');
  fs.writeFileSync(facAbs, skillMd('manual-factory', 'desc', '# Missing sections\n', { manualOnly: true }));
  const badFac = syncAgentSkills({ rootDir: root, check: true });
  assert.equal(badFac.ok, false);
  assert.ok(badFac.problems.some((p) => p.includes('missing required skeleton section')));
  fs.writeFileSync(facAbs, origFac);

  // Deprecated and unregistered dirs rejected.
  fs.mkdirSync(path.join(root, '.agents/skills/legacy-skill'), { recursive: true });
  fs.mkdirSync(path.join(root, '.agents/skills/rogue-dir'), { recursive: true });
  const badDirs = syncAgentSkills({ rootDir: root, check: true });
  assert.ok(badDirs.problems.some((p) => p.includes('Deprecated skill')));
  assert.ok(badDirs.problems.some((p) => p.includes('Unregistered .agents/skills/rogue-dir')));
  fs.rmSync(path.join(root, '.agents/skills/legacy-skill'), { recursive: true });
  fs.rmSync(path.join(root, '.agents/skills/rogue-dir'), { recursive: true });

  // Symlink rejected.
  fs.symlinkSync(path.join(root, 'ops/agent-skills/domains/ui-copy/SKILL.md'), path.join(root, '.agents/skills/bad-link'));
  const badSym = syncAgentSkills({ rootDir: root, check: true });
  assert.ok(badSym.problems.some((p) => p.includes('symlink')));
  fs.unlinkSync(path.join(root, '.agents/skills/bad-link'));

  // linkGlobal creates symlinks safely and preserves existing real dir & external symlink.
  const realDir = path.join(fakeHome, '.agents/skills/ui-copy');
  fs.mkdirSync(realDir, { recursive: true });
  const extDir = makeTempDir('ai-wf-ext-');
  t.after(() => fs.rmSync(extDir, { recursive: true, force: true }));
  fs.symlinkSync(extDir, path.join(fakeHome, '.agents/skills/ui-audit'), 'dir');

  const linked = syncAgentSkills({ rootDir: root, linkGlobal: true, homeDir: fakeHome });
  assert.equal(linked.ok, true);
  assert.equal(fs.lstatSync(realDir).isSymbolicLink(), false);
  assert.equal(fs.readlinkSync(path.join(fakeHome, '.agents/skills/ui-audit')), extDir);
  assert.equal(fs.lstatSync(path.join(fakeHome, '.agents/skills/delivery-flow')).isSymbolicLink(), true);
});

test('syncAgentSkills invokes onBeforeWrite hook and rejects symlinked parent generatedTargets', (t) => {
  const root = makeTempDir();
  const movedAgents = makeTempDir('ai-wf-agents-');
  t.after(() => {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(movedAgents, { recursive: true, force: true });
  });
  buildSkillsFixture(root);

  const backups = [];
  const res = syncAgentSkills({ rootDir: root, onBeforeWrite: (rel) => backups.push(rel) });
  assert.equal(res.ok, true);
  assert.ok(backups.includes('.agents/skills/delivery-flow/SKILL.md'));
  assert.equal(backups.length, res.wrote.length);

  // Replace .agents with a symlink pointing outside root and confirm both sync and check fail without writing through it.
  const agentsDir = path.join(root, '.agents');
  fs.rmSync(agentsDir, { recursive: true });
  fs.symlinkSync(movedAgents, agentsDir, 'dir');
  const symSync = syncAgentSkills({ rootDir: root });
  assert.equal(symSync.ok, false);
  assert.ok(symSync.problems.some((p) => p.includes('.agents') && p.includes('symlink')));
  assert.deepEqual(fs.readdirSync(movedAgents), []);
  const symCheck = syncAgentSkills({ rootDir: root, check: true });
  assert.equal(symCheck.ok, false);
  assert.ok(symCheck.problems.some((p) => p.includes('.agents') && p.includes('symlink')));
});
