import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import {
  createFakeGh,
  createFixtureRepo,
  git,
  makeOrderText,
  parseClaimToken,
  runHs,
  writeTmp,
} from './helpers/mock-repo.mjs';

test('stacked PR claiming allows REVERSIBLE: YES after PASS tip, rejects REVERSIBLE: NO, and stack-sync creates 2-parent merge', (t) => {
  const { root, work, reviewer } = createFixtureRepo(t);

  // Order 1 (base) and Order 2 (stacked, reversible) and Order 3 (stacked, irreversible).
  assert.equal(runHs(work, ['claim-id', 'Upstream item'], { HS_AGENT: 'claude' }).status, 0);
  assert.equal(runHs(work, ['claim-id', 'Downstream reversible'], { HS_AGENT: 'claude' }).status, 0);
  assert.equal(runHs(work, ['claim-id', 'Downstream irreversible'], { HS_AGENT: 'claude' }).status, 0);

  const ord1 = writeTmp(root, 'ord1.md', makeOrderText({
    id: '1',
    title: 'Upstream item',
    branch: 'feat/plan-1-up',
    writeScope: 'src/server/content/item.mjs',
  }));
  const ord2 = writeTmp(root, 'ord2.md', makeOrderText({
    id: '2',
    title: 'Downstream reversible',
    branch: 'feat/plan-2-down',
    after: '1',
    writeScope: 'src/server/content/item2.mjs',
    reversible: 'YES',
  }));
  const ord3 = writeTmp(root, 'ord3.md', makeOrderText({
    id: '3',
    title: 'Downstream irreversible',
    branch: 'feat/plan-3-irrev',
    after: '1',
    writeScope: 'src/server/content/item3.mjs',
    reversible: 'NO',
    mergePolicy: 'HUMAN_APPROVAL',
  }));

  assert.equal(runHs(work, ['order-post', ord1], { HS_AGENT: 'claude' }).status, 0);
  assert.equal(runHs(work, ['order-post', ord2], { HS_AGENT: 'claude' }).status, 0);
  assert.equal(runHs(work, ['order-post', ord3], { HS_AGENT: 'claude' }).status, 0);

  // Claim, build, and PASS Order 1.
  const b1Take = runHs(work, ['order-take', 'builder', 'claude', '1'], { HS_AGENT: 'claude' });
  assert.equal(b1Take.status, 0, b1Take.stderr + b1Take.stdout);
  const b1Claim = parseClaimToken(b1Take.stdout, 'builder');
  assert.equal(runHs(work, ['order-start', 'builder', '1', b1Claim], { HS_AGENT: 'claude' }).status, 0);

  const r1Take = runHs(reviewer, ['order-take', 'reviewer', 'codex', '1'], { HS_AGENT: 'codex' });
  assert.equal(r1Take.status, 0, r1Take.stderr + r1Take.stdout);
  const r1Claim = parseClaimToken(r1Take.stdout, 'reviewer');
  assert.equal(runHs(reviewer, ['order-start', 'reviewer', '1', r1Claim], { HS_AGENT: 'codex' }).status, 0);

  const b1Env = { HS_AGENT: 'claude', HS_ROLE: 'builder', HS_CLAIM: b1Claim };
  assert.equal(runHs(work, ['init-builder', 'main', 'feat/plan-1-up'], b1Env).status, 0);
  fs.appendFileSync(path.join(work, 'src/server/content/item.mjs'), 'export const up = 1;\n');
  assert.equal(runHs(work, ['push-ready', 'feat/plan-1-up', '1', 'Upstream ready'], b1Env).status, 0);
  const upHeadSha = git(work, 'rev-parse', 'HEAD');

  const r1Env = { HS_AGENT: 'codex', HS_ROLE: 'reviewer', HS_CLAIM: r1Claim };
  assert.equal(runHs(reviewer, ['init-reviewer', 'main', 'feat/plan-1-up'], r1Env).status, 0);
  const pass1 = writeTmp(root, 'pass1.txt', '[REVIEW:PASS] Upstream approved\nMERGE: squash\nDEPLOY: NO\nLooks good.\n');
  assert.equal(runHs(reviewer, ['push-review', 'feat/plan-1-up', pass1], r1Env).status, 0);

  // Irreversible Order 3 must NOT be stack-claimable.
  const take3 = runHs(work, ['order-take', 'builder', 'claude', '3'], { HS_AGENT: 'claude' });
  assert.notEqual(take3.status, 0, 'REVERSIBLE: NO order must not be stacked-claimed');

  // Peek selects Order 2 as stacked candidate, and order-next claims it.
  const peek2 = runHs(work, ['order-peek', 'builder', 'claude'], { HS_AGENT: 'claude' });
  assert.equal(peek2.status, 0, peek2.stderr + peek2.stdout);
  assert.match(peek2.stdout, /2/);

  const b2Take = runHs(work, ['order-next', 'builder', 'claude'], { HS_AGENT: 'claude' });
  assert.equal(b2Take.status, 0, b2Take.stderr + b2Take.stdout);
  const b2Claim = parseClaimToken(b2Take.stdout, 'builder');
  assert.ok(b2Claim, 'Expected builder claim token for stacked order 2');
  assert.equal(runHs(work, ['order-start', 'builder', '2', b2Claim], { HS_AGENT: 'claude' }).status, 0);

  // Order 2 builder branches from Order 1 tip and pushes READY.
  git(work, 'fetch', 'origin', 'feat/plan-1-up');
  git(work, 'checkout', '-b', 'feat/plan-2-down', 'origin/feat/plan-1-up');
  fs.appendFileSync(path.join(work, 'src/server/content/item2.mjs'), 'export const down = 2;\n');
  const b2Env = { HS_AGENT: 'claude', HS_ROLE: 'builder', HS_CLAIM: b2Claim };
  const ready2 = runHs(work, ['push-ready', 'feat/plan-2-down', '1', 'Downstream ready'], b2Env);
  assert.equal(ready2.status, 0, ready2.stderr + ready2.stdout);

  // Reviewer claims Order 2 and pushes PASS.
  const r2Take = runHs(reviewer, ['order-take', 'reviewer', 'codex', '2'], { HS_AGENT: 'codex' });
  assert.equal(r2Take.status, 0, r2Take.stderr + r2Take.stdout);
  const r2Claim = parseClaimToken(r2Take.stdout, 'reviewer');
  assert.equal(runHs(reviewer, ['order-start', 'reviewer', '2', r2Claim], { HS_AGENT: 'codex' }).status, 0);
  const r2Env = { HS_AGENT: 'codex', HS_ROLE: 'reviewer', HS_CLAIM: r2Claim };
  git(reviewer, 'fetch', 'origin', 'feat/plan-2-down');
  git(reviewer, 'checkout', '-B', 'feat/plan-2-down', 'origin/feat/plan-2-down');
  const pass2 = writeTmp(root, 'pass2.txt', '[REVIEW:PASS] Stacked approved\nMERGE: squash\nDEPLOY: NO\nStacked pass.\n');
  assert.equal(runHs(reviewer, ['push-review', 'feat/plan-2-down', pass2], r2Env).status, 0);

  // Simulate Order 1 squash-merged into main and marked DONE on ledger.
  git(work, 'checkout', 'main');
  git(work, 'pull', '--ff-only', 'origin', 'main');
  fs.appendFileSync(path.join(work, 'src/server/content/item.mjs'), 'export const up = 1;\n');
  git(work, 'add', 'src/server/content/item.mjs');
  git(work, 'commit', '-m', 'squash: upstream item (#1)');
  git(work, 'push', 'origin', 'main');
  const merge1Sha = git(work, 'rev-parse', 'HEAD');
  const done1 = runHs(work, ['order-done', '1', merge1Sha], {
    HS_AGENT: 'claude',
    HS_ROLE: 'builder',
    HS_CLAIM: b1Claim,
  });
  assert.equal(done1.status, 0, done1.stderr + done1.stdout);

  // Stub gh api for stack-sync Mode B REST verification.
  const fakeGh = createFakeGh(t, `
if [ "\${1:-}" = "api" ]; then
  url="\${2:-}"
  case "$url" in
    *"state=all"*)
      printf '[]\\n'
      ;;
    *"state=closed"*)
      printf '[{"number":1,"state":"closed","merged_at":"2026-12-27T00:00:00Z","base":{"ref":"main"},"head":{"ref":"feat/plan-1-up","sha":"${upHeadSha}","repo":{"full_name":"example-org/fixture-app"}},"merge_commit_sha":"${merge1Sha}"}]\\n'
      ;;
    *"/pulls/1")
      printf '{"number":1,"state":"closed","merged":true,"merged_at":"2026-12-27T00:00:00Z","base":{"ref":"main"},"head":{"ref":"feat/plan-1-up","sha":"${upHeadSha}","repo":{"full_name":"example-org/fixture-app"}},"merge_commit_sha":"${merge1Sha}"}\\n'
      ;;
    *)
      printf '[]\\n'
      ;;
  esac
  exit 0
fi
exit 1
`);

  // Run stack-sync for Order 2 and verify it creates a normal 2-parent merge commit.
  git(work, 'fetch', 'origin', 'feat/plan-2-down');
  git(work, 'checkout', '-B', 'feat/plan-2-down', 'origin/feat/plan-2-down');
  const syncRes = runHs(work, ['stack-sync', '2', 'feat/plan-2-down'], {
    ...b2Env,
    PATH: fakeGh.envPath,
    HS_GITHUB_REPO: 'example-org/fixture-app',
  });
  assert.equal(syncRes.status, 0, `${syncRes.stdout}\n${syncRes.stderr}`);

  git(work, 'fetch', 'origin', 'feat/plan-2-down');
  const parents = git(work, 'rev-list', '--parents', '-n', '1', 'origin/feat/plan-2-down').split(/\s+/);
  assert.equal(parents.length, 3, `Expected 2-parent merge commit (commit + 2 parents), got: ${parents.join(' ')}`);
});
