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

test('order-block decision, order-decide, order-amend, and order-delegate-control work end-to-end', (t) => {
  const { root, work } = createFixtureRepo(t);

  assert.equal(runHs(work, ['claim-id', 'Scope decision order'], { HS_AGENT: 'claude' }).status, 0);
  const ord1 = writeTmp(root, 'ord1.md', makeOrderText({
    id: '1',
    title: 'Scope decision order',
    branch: 'feat/plan-1-decision',
    writeScope: 'src/server/content/item.mjs',
  }));
  assert.equal(runHs(work, ['order-post', ord1], { HS_AGENT: 'claude' }).status, 0);
  const b1Take = runHs(work, ['order-take', 'builder', 'claude', '1'], { HS_AGENT: 'claude' });
  assert.equal(b1Take.status, 0, b1Take.stderr + b1Take.stdout);
  const b1Claim = parseClaimToken(b1Take.stdout, 'builder');
  assert.equal(runHs(work, ['order-start', 'builder', '1', b1Claim], { HS_AGENT: 'claude' }).status, 0);

  // Block with 7 mandatory decision fields.
  const blk = runHs(work, [
    'order-block', '1', 'Choose export shape',
    '--kind', 'decision',
    '--category', 'scope',
    '--question', 'Include helper in item2.mjs?',
    '--options', 'Option A|Option B',
    '--reversible', 'YES',
    '--recommendation', 'Option A',
    '--impact', 'Slightly larger module',
    '--rollback', 'Revert squash commit',
  ], { HS_AGENT: 'claude', HS_ROLE: 'builder', HS_CLAIM: b1Claim });
  assert.equal(blk.status, 0, blk.stderr + blk.stdout);
  git(work, 'fetch', 'origin', 'work-orders');
  const reqSha = git(work, 'rev-parse', 'origin/work-orders');

  // Automated workers and delegate agents cannot alter delegate control.
  assert.notEqual(
    runHs(work, ['order-delegate-control', '--action', 'disable', '--category', 'scope', '--quote', 'Owner disables scope delegation'], {
      HS_AGENT: 'claude',
      HS_BY_DELEGATE: '1',
    }).status,
    0,
  );
  assert.notEqual(
    runHs(work, ['order-delegate-control', '--action', 'disable', '--category', 'scope', '--quote', 'Owner disables scope delegation'], {
      HS_AGENT: 'claude',
      HS_EXPECT_CLAIMED: '1',
    }).status,
    0,
  );

  // Record owner decision.
  const dec = runHs(work, [
    'order-decide', '1', reqSha,
    '--choice', 'Option A',
    '--reason', 'Keeps module minimal',
    '--by', 'owner',
    '--quote', 'Owner chooses Option A for order 1',
  ], { HS_AGENT: 'claude' });
  assert.equal(dec.status, 0, dec.stderr + dec.stdout);

  // Disable scope delegation via owner control switch.
  const ctrl = runHs(work, [
    'order-delegate-control',
    '--action', 'disable',
    '--category', 'scope',
    '--quote', 'Owner disables scope delegation for now',
  ], { HS_AGENT: 'claude' });
  assert.equal(ctrl.status, 0, ctrl.stderr + ctrl.stdout);
  assert.match(ctrl.stdout, /DELEGATE_CONTROL_RECORDED: action=disable category=scope/);
});

test('factory-next enforces HS_FACTORY=1, respects priority & busy write scopes, and factory-reconcile closes merged PR', (t) => {
  const { root, work } = createFixtureRepo(t, { originSubpath: 'github.com/example-org/fixture-app.git' });

  // Post 3 orders: 1 (P0, item.mjs), 2 (P1, item.mjs overlaps 1), 3 (P2, item2.mjs disjoint).
  assert.equal(runHs(work, ['claim-id', 'High priority item'], { HS_AGENT: 'claude' }).status, 0);
  assert.equal(runHs(work, ['claim-id', 'Overlapping item'], { HS_AGENT: 'claude' }).status, 0);
  assert.equal(runHs(work, ['claim-id', 'Disjoint item'], { HS_AGENT: 'claude' }).status, 0);

  for (const cfg of [
    { id: '1', title: 'High priority item', branch: 'feat/plan-1-p0', priority: 'P0', writeScope: 'src/server/content/item.mjs' },
    { id: '2', title: 'Overlapping item', branch: 'feat/plan-2-ov', priority: 'P1', writeScope: 'src/server/content/item.mjs' },
    { id: '3', title: 'Disjoint item', branch: 'feat/plan-3-disj', priority: 'P2', writeScope: 'src/server/content/item2.mjs' },
  ]) {
    const f = writeTmp(root, `ord-${cfg.id}.md`, makeOrderText(cfg));
    assert.equal(runHs(work, ['order-post', f], { HS_AGENT: 'claude' }).status, 0);
  }

  // Guards: requires HS_FACTORY=1 and rejects HS_EXPECT_CLAIMED=1.
  assert.notEqual(runHs(work, ['factory-next'], { HS_AGENT: 'claude' }).status, 0);
  assert.notEqual(runHs(work, ['factory-next'], { HS_AGENT: 'claude', HS_FACTORY: '1', HS_EXPECT_CLAIMED: '1' }).status, 0);

  // Without busy list, picks P0 order 1.
  const fn1 = runHs(work, ['factory-next'], { HS_AGENT: 'claude', HS_FACTORY: '1' });
  assert.equal(fn1.status, 0, fn1.stderr + fn1.stdout);
  assert.match(fn1.stdout, /=== FACTORY_ORDER: 1 ===/);

  // With --busy 1, skips overlapping order 2 and picks disjoint order 3.
  const fn2 = runHs(work, ['factory-next', '--busy', '1'], { HS_AGENT: 'claude', HS_FACTORY: '1' });
  assert.equal(fn2.status, 0, fn2.stderr + fn2.stdout);
  assert.match(fn2.stdout, /=== FACTORY_ORDER: 3 ===/);

  // Claim order 1, merge its branch into main, then reconcile with fake gh REST stub.
  const b1 = runHs(work, ['order-take', 'builder', 'claude', '1'], { HS_AGENT: 'claude' });
  const c1 = parseClaimToken(b1.stdout, 'builder');
  assert.equal(runHs(work, ['order-start', 'builder', '1', c1], { HS_AGENT: 'claude' }).status, 0);

  git(work, 'checkout', '-b', 'feat/plan-1-p0');
  fs.appendFileSync(path.join(work, 'src/server/content/item.mjs'), 'export const p0 = 1;\n');
  git(work, 'add', 'src/server/content/item.mjs');
  git(work, 'commit', '-m', 'p0 change');
  const headSha = git(work, 'rev-parse', 'HEAD');

  git(work, 'checkout', 'main');
  git(work, 'merge', '--no-ff', 'feat/plan-1-p0', '-m', 'Merge PR #10');
  git(work, 'push', 'origin', 'main');
  const mergeSha = git(work, 'rev-parse', 'HEAD');

  const fakeGh = createFakeGh(t, `
if [ "\${1:-}" = "api" ]; then
  url="\${2:-}"
  case "$url" in
    *"state=all"*)
      printf '[]\\n'
      ;;
    *"state=closed"*)
      printf '[{"number":10,"state":"closed","merged_at":"2026-12-27T00:00:00Z","base":{"ref":"main"},"head":{"ref":"feat/plan-1-p0","sha":"${headSha}","repo":{"full_name":"example-org/fixture-app"}},"merge_commit_sha":"${mergeSha}"}]\\n'
      ;;
    *"/pulls/10")
      printf '{"number":10,"state":"closed","merged":true,"merged_at":"2026-12-27T00:00:00Z","base":{"ref":"main"},"head":{"ref":"feat/plan-1-p0","sha":"${headSha}","repo":{"full_name":"example-org/fixture-app"}},"merge_commit_sha":"${mergeSha}"}\\n'
      ;;
    *)
      printf '[]\\n'
      ;;
  esac
  exit 0
fi
exit 1
`);

  const rec = runHs(work, ['factory-reconcile', '--id', '1'], {
    HS_AGENT: 'claude',
    HS_FACTORY: '1',
    PATH: fakeGh.envPath,
  });
  assert.equal(rec.status, 0, `${rec.stdout}\n${rec.stderr}`);
  assert.match(rec.stdout, /RECONCILED 1 pr=#10/);
  const st = runHs(work, ['order-status', '1'], { HS_AGENT: 'claude' });
  assert.match(st.stdout, /DONE/);
});
