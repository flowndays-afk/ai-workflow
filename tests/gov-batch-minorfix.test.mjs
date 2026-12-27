import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import {
  createFixtureRepo,
  git,
  makeOrderText,
  parseClaimToken,
  runHs,
  writeTmp,
} from './helpers/mock-repo.mjs';

test('BATCH-WO / LANE: S enforces header rules, item count, uniqueness, diff cap, and protected paths', (t) => {
  const { root, work } = createFixtureRepo(t);

  assert.equal(runHs(work, ['claim-id', 'Batch content cleanup'], { HS_AGENT: 'claude' }).status, 0);

  // Reject LANE: M with BATCH-WO.
  const badLane = writeTmp(root, 'ord-bad-lane.md', makeOrderText({
    id: '1',
    title: 'Batch content cleanup',
    branch: 'feat/plan-1-batch',
    writeScope: 'src/server/content/item.mjs',
    lane: 'M',
    batchWo: 'batch-20261227-a',
    builderItems: ['Trim comment A', 'Trim comment B', 'Trim comment C'],
  }));
  const rLane = runHs(work, ['order-post', badLane], { HS_AGENT: 'claude' });
  assert.notEqual(rLane.status, 0, 'BATCH-WO must reject LANE: M');

  // Reject fewer than 3 [ITEM] lines.
  const badCount = writeTmp(root, 'ord-bad-count.md', makeOrderText({
    id: '1',
    title: 'Batch content cleanup',
    branch: 'feat/plan-1-batch',
    writeScope: 'src/server/content/item.mjs',
    lane: 'S',
    batchWo: 'batch-20261227-a',
    builderItems: ['Only one item', 'Only two items'],
  }));
  const rCount = runHs(work, ['order-post', badCount], { HS_AGENT: 'claude' });
  assert.notEqual(rCount.status, 0, 'BATCH-WO must reject < 3 [ITEM] lines');

  // Reject duplicate [ITEM] lines.
  const badDup = writeTmp(root, 'ord-bad-dup.md', makeOrderText({
    id: '1',
    title: 'Batch content cleanup',
    branch: 'feat/plan-1-batch',
    writeScope: 'src/server/content/item.mjs',
    lane: 'S',
    batchWo: 'batch-20261227-a',
    builderItems: ['Same item', 'Same item', 'Third item'],
  }));
  const rDup = runHs(work, ['order-post', badDup], { HS_AGENT: 'claude' });
  assert.notEqual(rDup.status, 0, 'BATCH-WO must reject duplicate [ITEM] lines');

  // Valid 3-item LANE: S BATCH-WO succeeds.
  const goodOrd = writeTmp(root, 'ord-good-batch.md', makeOrderText({
    id: '1',
    title: 'Batch content cleanup',
    branch: 'feat/plan-1-batch',
    writeScope: 'src/server/content/item.mjs',
    lane: 'S',
    batchWo: 'batch-20261227-a',
    builderItems: ['Export helper alpha', 'Export helper beta', 'Export helper gamma'],
  }));
  const rGood = runHs(work, ['order-post', goodOrd], { HS_AGENT: 'claude' });
  assert.equal(rGood.status, 0, rGood.stderr + rGood.stdout);

  // Small diff (<= 150 lines) on non-protected file passes batch-wo-check.
  git(work, 'checkout', '-b', 'feat/plan-1-batch');
  fs.appendFileSync(path.join(work, 'src/server/content/item.mjs'), 'export const alpha = 1;\nexport const beta = 2;\nexport const gamma = 3;\n');
  git(work, 'add', 'src/server/content/item.mjs');
  git(work, 'commit', '-m', 'small batch change');
  const okCheck = runHs(work, ['batch-wo-check', 'batch-20261227-a', 'origin/main', 'HEAD'], { HS_AGENT: 'claude' });
  assert.equal(okCheck.status, 0, okCheck.stderr + okCheck.stdout);

  // Large diff (> 150 lines) fails batch-wo-check.
  const bigLines = Array.from({ length: 160 }, (_, i) => `export const v${i} = ${i};`).join('\n') + '\n';
  fs.appendFileSync(path.join(work, 'src/server/content/item.mjs'), bigLines);
  git(work, 'add', 'src/server/content/item.mjs');
  git(work, 'commit', '-m', 'oversize batch change');
  const bigCheck = runHs(work, ['batch-wo-check', 'batch-20261227-a', 'origin/main', 'HEAD'], { HS_AGENT: 'claude' });
  assert.notEqual(bigCheck.status, 0, 'batch-wo-check must reject diffs > 150 lines');

  // Protected path touch fails batch-wo-check.
  git(work, 'reset', '--hard', 'HEAD~1');
  fs.mkdirSync(path.join(work, 'src/billing'), { recursive: true });
  fs.writeFileSync(path.join(work, 'src/billing/charge.mjs'), 'export const charge = 1;\n');
  git(work, 'add', 'src/billing/charge.mjs');
  git(work, 'commit', '-m', 'touch protected billing');
  const protCheck = runHs(work, ['batch-wo-check', 'batch-20261227-a', 'origin/main', 'HEAD'], { HS_AGENT: 'claude' });
  assert.notEqual(protCheck.status, 0, 'batch-wo-check must reject protected paths');
});

test('MINOR_FIX_ALLOWED allows one allowlisted push-minor-fix and blocks R3, extras, and 2nd fix', (t) => {
  const { root, work, reviewer } = createFixtureRepo(t);

  // Order 1: R1 AUTO_AFTER_PASS
  assert.equal(runHs(work, ['claim-id', 'Content minor fix flow'], { HS_AGENT: 'claude' }).status, 0);
  const ord1 = writeTmp(root, 'ord1.md', makeOrderText({
    id: '1',
    title: 'Content minor fix flow',
    branch: 'feat/plan-1-minor-fix',
    writeScope: 'src/server/content/item.mjs,src/server/content/item2.mjs',
  }));
  assert.equal(runHs(work, ['order-post', ord1], { HS_AGENT: 'claude' }).status, 0);

  const bTake = runHs(work, ['order-take', 'builder', 'claude', '1'], { HS_AGENT: 'claude' });
  assert.equal(bTake.status, 0, bTake.stderr + bTake.stdout);
  const bClaim = parseClaimToken(bTake.stdout, 'builder');
  assert.equal(runHs(work, ['order-start', 'builder', '1', bClaim], { HS_AGENT: 'claude' }).status, 0);

  const rTake = runHs(reviewer, ['order-take', 'reviewer', 'codex', '1'], { HS_AGENT: 'codex' });
  assert.equal(rTake.status, 0, rTake.stderr + rTake.stdout);
  const rClaim = parseClaimToken(rTake.stdout, 'reviewer');
  assert.equal(runHs(reviewer, ['order-start', 'reviewer', '1', rClaim], { HS_AGENT: 'codex' }).status, 0);

  // Builder pushes READY.
  const bEnv = { HS_AGENT: 'claude', HS_ROLE: 'builder', HS_CLAIM: bClaim };
  assert.equal(runHs(work, ['init-builder', 'main', 'feat/plan-1-minor-fix'], bEnv).status, 0);
  fs.appendFileSync(path.join(work, 'src/server/content/item.mjs'), 'export const helper = 2;\n');
  const ready = runHs(work, ['push-ready', 'feat/plan-1-minor-fix', '1', 'Initial implementation'], bEnv);
  assert.equal(ready.status, 0, ready.stderr + ready.stdout);

  // Reviewer approves with MINOR_FIX_ALLOWED naming only item.mjs.
  const rEnv = { HS_AGENT: 'codex', HS_ROLE: 'reviewer', HS_CLAIM: rClaim };
  assert.equal(runHs(reviewer, ['init-reviewer', 'main', 'feat/plan-1-minor-fix'], rEnv).status, 0);
  const passBody = writeTmp(root, 'pass1.txt', [
    '[REVIEW:PASS] Approved with optional comment cleanup',
    'MINOR_FIX_ALLOWED: src/server/content/item.mjs',
    'MERGE: squash',
    'DEPLOY: NO',
  ].join('\n'));
  const passRes = runHs(reviewer, ['push-review', 'feat/plan-1-minor-fix', passBody], rEnv);
  assert.equal(passRes.status, 0, passRes.stderr + passRes.stdout);

  // Builder modifying a file outside MINOR_FIX_ALLOWED is blocked.
  git(work, 'fetch', 'origin', 'feat/plan-1-minor-fix');
  git(work, 'merge', '--ff-only', 'origin/feat/plan-1-minor-fix');
  fs.appendFileSync(path.join(work, 'src/server/content/item2.mjs'), '// disallowed edit\n');
  const badMf = runHs(work, ['push-minor-fix', 'feat/plan-1-minor-fix', 'Disallowed file'], bEnv);
  assert.notEqual(badMf.status, 0, 'push-minor-fix must reject edits outside MINOR_FIX_ALLOWED');
  git(work, 'checkout', '--', 'src/server/content/item2.mjs');

  // Builder modifying allowlisted item.mjs succeeds (1st minor fix).
  fs.appendFileSync(path.join(work, 'src/server/content/item.mjs'), '// polished comment\n');
  const okMf = runHs(work, ['push-minor-fix', 'feat/plan-1-minor-fix', 'Polish comment'], bEnv);
  assert.equal(okMf.status, 0, okMf.stderr + okMf.stdout);

  // 2nd push-minor-fix is blocked.
  fs.appendFileSync(path.join(work, 'src/server/content/item.mjs'), '// second tweak\n');
  const mf2 = runHs(work, ['push-minor-fix', 'feat/plan-1-minor-fix', 'Second tweak'], bEnv);
  assert.notEqual(mf2.status, 0, 'push-minor-fix must reject a second minor fix');
  git(work, 'checkout', '--', 'src/server/content/item.mjs');

  // Order 2: R3 CRITICAL forbids MINOR_FIX_ALLOWED on push-review and push-minor-fix.
  assert.equal(runHs(work, ['claim-id', 'Auth R3 flow'], { HS_AGENT: 'claude' }).status, 0);
  const ord2 = writeTmp(root, 'ord2.md', makeOrderText({
    id: '2',
    title: 'Auth R3 flow',
    branch: 'feat/plan-2-auth',
    writeScope: 'src/auth/guard.mjs',
    workflow: 'CRITICAL',
    risk: 'R3',
    builderModel: 'ADVANCED',
    reviewerModel: 'ADVANCED',
    mergePolicy: 'HUMAN_APPROVAL',
  }));
  assert.equal(runHs(work, ['order-post', ord2], { HS_AGENT: 'claude' }).status, 0);
  const b2Take = runHs(work, ['order-take', 'builder', 'claude', '2'], { HS_AGENT: 'claude' });
  const b2Claim = parseClaimToken(b2Take.stdout, 'builder');
  assert.equal(runHs(work, ['order-start', 'builder', '2', b2Claim], { HS_AGENT: 'claude' }).status, 0);
  const r2Take = runHs(reviewer, ['order-take', 'reviewer', 'codex', '2'], { HS_AGENT: 'codex' });
  const r2Claim = parseClaimToken(r2Take.stdout, 'reviewer');
  assert.equal(runHs(reviewer, ['order-start', 'reviewer', '2', r2Claim], { HS_AGENT: 'codex' }).status, 0);

  const b2Env = { HS_AGENT: 'claude', HS_ROLE: 'builder', HS_CLAIM: b2Claim };
  git(work, 'checkout', 'main');
  assert.equal(runHs(work, ['init-builder', 'main', 'feat/plan-2-auth'], b2Env).status, 0);
  fs.mkdirSync(path.join(work, 'src/auth'), { recursive: true });
  fs.writeFileSync(path.join(work, 'src/auth/guard.mjs'), 'export const guard = true;\n');
  assert.equal(runHs(work, ['push-ready', 'feat/plan-2-auth', '1', 'Initial auth guard'], b2Env).status, 0);

  const r2Env = { HS_AGENT: 'codex', HS_ROLE: 'reviewer', HS_CLAIM: r2Claim };
  git(reviewer, 'checkout', 'main');
  assert.equal(runHs(reviewer, ['init-reviewer', 'main', 'feat/plan-2-auth'], r2Env).status, 0);
  const r3Pass = writeTmp(root, 'pass-r3.txt', [
    '[REVIEW:PASS] R3 review attempt',
    'MINOR_FIX_ALLOWED: src/auth/guard.mjs',
    'MERGE: HOLD',
    'DEPLOY: NO',
  ].join('\n'));
  const r3Res = runHs(reviewer, ['push-review', 'feat/plan-2-auth', r3Pass], r2Env);
  assert.equal(r3Res.status, 0, r3Res.stderr + r3Res.stdout);

  git(work, 'fetch', 'origin', 'feat/plan-2-auth');
  git(work, 'merge', '--ff-only', 'origin/feat/plan-2-auth');
  fs.appendFileSync(path.join(work, 'src/auth/guard.mjs'), '// attempted minor fix\n');
  const r3Mf = runHs(work, ['push-minor-fix', 'feat/plan-2-auth', 'Try minor fix on R3'], b2Env);
  assert.notEqual(r3Mf.status, 0, 'R3/CRITICAL order must reject push-minor-fix');
  assert.match(r3Mf.stdout + r3Mf.stderr, /MINOR_FIX_BLOCKED/);
});
