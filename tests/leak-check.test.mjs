import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const LEAK_SCRIPT = path.join(REPO_ROOT, 'scripts/leak-check.mjs');

function makeTempDir(prefix = 'ai-workflow-leak-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function runLeakCheck(dir) {
  return spawnSync(process.execPath, [LEAK_SCRIPT, '--dir', dir], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
  });
}

test('leak-check passes on the ai-workflow repository itself', () => {
  const res = runLeakCheck(REPO_ROOT);
  assert.equal(res.status, 0, res.stderr || res.stdout);
  assert.match(res.stdout, /^LEAK_CHECK_OK \(\d+ files scanned\)/);
});

test('leak-check flags forbidden private-project terms', (t) => {
  const dir = makeTempDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const sampleTerm = ['certi', 'swiss'].join('');
  fs.writeFileSync(path.join(dir, 'notes.md'), `Leftover reference to ${sampleTerm}\n`);

  const res = runLeakCheck(dir);
  assert.equal(res.status, 1);
  assert.match(res.stderr, /notes\.md:1: forbidden private-project term/);
});

test('leak-check flags symlinks inside repository', (t) => {
  const dir = makeTempDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const realFile = path.join(dir, 'real.txt');
  fs.writeFileSync(realFile, 'ok\n');
  fs.symlinkSync(realFile, path.join(dir, 'link.txt'));

  const res = runLeakCheck(dir);
  assert.equal(res.status, 1);
  assert.match(res.stderr, /link\.txt:1: symlink forbidden/);
});

test('leak-check flags secret markers', (t) => {
  const dir = makeTempDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const fakeKey = ['gh', 'p_', 'A'.repeat(24)].join('');
  fs.writeFileSync(path.join(dir, 'env.txt'), `TOKEN=${fakeKey}\n`);

  const res = runLeakCheck(dir);
  assert.equal(res.status, 1);
  assert.match(res.stderr, /env\.txt:1: GitHub PAT marker/);
});

test('leak-check flags non-English CJK characters', (t) => {
  const dir = makeTempDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const cjkSample = '\u4e2d\u6587';
  fs.writeFileSync(path.join(dir, 'doc.md'), `Mixed language ${cjkSample}\n`);

  const res = runLeakCheck(dir);
  assert.equal(res.status, 1);
  assert.match(res.stderr, /doc\.md:1: non-English CJK character detected/);
});
