import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { checkCarryover, isGlobalInput, isSensitiveCarryoverPath } from '../core/review-carryover.mjs';
import { mergeConfig } from '../core/config-loader.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CARRYOVER_CLI = path.join(REPO_ROOT, 'core/review-carryover.mjs');

function makeRepo(t, objectFormat = 'sha1') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `ai-wf-co-${objectFormat}-`));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', args, { cwd: dir, encoding: 'utf8' }).trim();
  git('init', `--object-format=${objectFormat}`, '-b', 'main');
  git('config', 'user.email', 'test@example.com');
  git('config', 'user.name', 'Test User');

  fs.mkdirSync(path.join(dir, '.collab'), { recursive: true });
  fs.writeFileSync(path.join(dir, '.collab/config.json'), JSON.stringify({
    schemaVersion: 1,
    paths: {
      protected: ['src/billing/**'],
      forcedR3: ['src/auth/**'],
      reportScripts: ['scripts/report.mjs'],
    },
  }));
  fs.mkdirSync(path.join(dir, 'src/content'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'src/content/a.mjs'), 'export const a = 1;\n');
  fs.writeFileSync(path.join(dir, 'src/content/b.mjs'), 'export const b = 1;\n');
  git('add', '.');
  git('commit', '-m', 'base commit');
  const base = git('rev-parse', 'HEAD');
  return { dir, git, base };
}

test('isGlobalInput and isSensitiveCarryoverPath delegate to config-loader', () => {
  const cfg = mergeConfig({
    schemaVersion: 1,
    paths: {
      protected: ['src/billing/**'],
      forcedR3: ['src/auth/**'],
      reportScripts: ['scripts/metrics.mjs'],
    },
  });
  assert.equal(isGlobalInput('package.json', cfg), true);
  assert.equal(isGlobalInput('scripts/metrics.mjs', cfg), false);
  assert.equal(isGlobalInput('scripts/verify.sh', cfg), true);
  assert.equal(isGlobalInput('src/content/a.mjs', cfg), false);
  assert.equal(isSensitiveCarryoverPath('src/billing/charge.mjs', cfg), true);
  assert.equal(isSensitiveCarryoverPath('src/auth/token.mjs', cfg), true);
  assert.equal(isSensitiveCarryoverPath('src/content/a.mjs', cfg), false);
});

for (const fmt of ['sha1', 'sha256']) {
  test(`checkCarryover and CLI work on ${fmt} repos and ignore tampered working tree config`, (t) => {
    const { dir, git, base } = makeRepo(t, fmt);

    // Feature branch edits src/content/a.mjs.
    git('checkout', '-b', 'feat/a');
    fs.writeFileSync(path.join(dir, 'src/content/a.mjs'), 'export const a = 2;\n');
    git('add', '.');
    git('commit', '-m', 'update a');
    const ready = git('rev-parse', 'HEAD');

    // Main advances on disjoint ordinary file src/content/b.mjs.
    git('checkout', 'main');
    fs.writeFileSync(path.join(dir, 'src/content/b.mjs'), 'export const b = 2;\n');
    git('add', '.');
    git('commit', '-m', 'update b');
    const main = git('rev-parse', 'HEAD');

    // Tamper with working-tree config to drop protected paths; checker must still read from `main`.
    fs.writeFileSync(path.join(dir, '.collab/config.json'), JSON.stringify({
      schemaVersion: 1,
      paths: { protected: [], forcedR3: [] },
    }));

    const res = checkCarryover({ cwd: dir, base, main, ready });
    assert.deepEqual(res.own, ['src/content/a.mjs']);
    assert.deepEqual(res.incoming, ['src/content/b.mjs']);

    const cliOk = spawnSync(process.execPath, [CARRYOVER_CLI, '--base', base, '--main', main, '--ready', ready], {
      cwd: dir,
      encoding: 'utf8',
    });
    assert.equal(cliOk.status, 0, cliOk.stderr + cliOk.stdout);
    assert.match(cliOk.stdout, new RegExp(`^CARRYOVER_OK base=${base} main=${main} ready=${ready}`));

    // Restore clean working tree and test protected path on `main` (ignored by tampered working tree above).
    git('checkout', '--', '.collab/config.json');
    fs.mkdirSync(path.join(dir, 'src/billing'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'src/billing/pay.mjs'), 'export const pay = 1;\n');
    git('add', '.');
    git('commit', '-m', 'touch billing');
    const mainBilling = git('rev-parse', 'HEAD');
    fs.writeFileSync(path.join(dir, '.collab/config.json'), JSON.stringify({
      schemaVersion: 1,
      paths: { protected: [], forcedR3: [] },
    }));

    const cliBad = spawnSync(process.execPath, [CARRYOVER_CLI, '--base', base, '--main', mainBilling, '--ready', ready], {
      cwd: dir,
      encoding: 'utf8',
    });
    assert.equal(cliBad.status, 1);
    assert.match(cliBad.stdout, /^CARRYOVER_NO main touches protected or forced-R3 code: src\/billing\/pay\.mjs/);

    // Overlapping file rejected.
    git('checkout', '--', '.collab/config.json');
    git('checkout', '-b', 'feat/overlap', base);
    fs.writeFileSync(path.join(dir, 'src/content/b.mjs'), 'export const b = 9;\n');
    git('add', '.');
    git('commit', '-m', 'overlap b');
    const readyOverlap = git('rev-parse', 'HEAD');
    assert.throws(() => checkCarryover({ cwd: dir, base, main, ready: readyOverlap }), /both sides change src\/content\/b\.mjs/);
  });
}
