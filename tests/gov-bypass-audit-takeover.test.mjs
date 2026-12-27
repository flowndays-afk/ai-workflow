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

test('order-bypass-grant, order-bypass-list, and order-bypass-revoke enforce owner-only guards', (t) => {
  const { work } = createFixtureRepo(t);

  // Reject automated workers, delegate agents, and placeholder quotes.
  assert.notEqual(
    runHs(work, ['order-bypass-grant', '--client', 'claude', '--scope', 'once', '--quote', 'Owner approves bypass'], {
      HS_AGENT: 'claude',
      HS_EXPECT_CLAIMED: '1',
    }).status,
    0,
  );
  assert.notEqual(
    runHs(work, ['order-bypass-grant', '--client', 'claude', '--scope', 'once', '--quote', 'Owner approves bypass'], {
      HS_AGENT: 'claude',
      HS_BY_DELEGATE: '1',
    }).status,
    0,
  );
  assert.notEqual(
    runHs(work, ['order-bypass-grant', '--client', 'claude', '--scope', 'once', '--quote', 'TBD'], {
      HS_AGENT: 'claude',
    }).status,
    0,
  );

  // Valid grant appears in list, then revoke clears it cleanly.
  const grant = runHs(work, [
    'order-bypass-grant',
    '--client', 'claude',
    '--scope', 'once',
    '--quote', 'Owner approves one-time bypass for order 1',
  ], { HS_AGENT: 'claude' });
  assert.equal(grant.status, 0, grant.stderr + grant.stdout);
  const m = grant.stdout.match(/^GRANT_SHA:\s*([0-9a-f]{40,64})/m);
  assert.ok(m, `Missing GRANT_SHA in:\n${grant.stdout}`);
  const grantSha = m[1];

  const list1 = runHs(work, ['order-bypass-list'], { HS_AGENT: 'claude' });
  assert.equal(list1.status, 0, list1.stderr + list1.stdout);
  assert.match(list1.stdout, new RegExp(grantSha));

  const revoke = runHs(work, [
    'order-bypass-revoke',
    '--grant', grantSha,
    '--quote', 'Owner revokes bypass grant after completion',
  ], { HS_AGENT: 'claude' });
  assert.equal(revoke.status, 0, revoke.stderr + revoke.stdout);
  assert.match(revoke.stdout, new RegExp(`ORDER_BYPASS_REVOKED: ${grantSha}`));
});

test('audit-prod-readiness passes clean ledger, fails on unresolved overturn, and recovers after resolve-overturn', (t) => {
  const { work } = createFixtureRepo(t);

  // Clean ledger passes.
  const clean = runHs(work, ['audit-prod-readiness'], { HS_AGENT: 'claude' });
  assert.equal(clean.status, 0, clean.stderr + clean.stdout);
  assert.match(clean.stdout, /=== UNBACKFILLED_SELF_REVIEWS ===\nNONE/);
  assert.match(clean.stdout, /=== BLOCKED_BACKFILLS ===\nNONE/);

  // Record an overturned delegate decision.
  const ov = runHs(work, [
    'order-delegate-control',
    '--action', 'overturn',
    '--category', 'scope',
    '--order', '1',
    '--quote', 'Owner overturns delegated scope choice on order 1',
  ], { HS_AGENT: 'claude' });
  assert.equal(ov.status, 0, ov.stderr + ov.stdout);
  git(work, 'fetch', 'origin', 'work-orders');
  const overturnSha = git(work, 'rev-parse', 'origin/work-orders');

  // Unresolved overturn blocks prod readiness.
  const blocked = runHs(work, ['audit-prod-readiness'], { HS_AGENT: 'claude' });
  assert.notEqual(blocked.status, 0, 'audit-prod-readiness must fail when an overturn is unresolved');

  // Resolve the overturn and verify readiness returns to pass.
  const res = runHs(work, [
    'order-delegate-control',
    '--action', 'resolve-overturn',
    '--category', 'scope',
    '--order', '1',
    '--decision-sha', overturnSha,
    '--fix-order', '2',
    '--quote', 'Owner confirms follow-up fix order 2 resolves overturn',
  ], { HS_AGENT: 'claude' });
  assert.equal(res.status, 0, res.stderr + res.stdout);

  const recovered = runHs(work, ['audit-prod-readiness'], { HS_AGENT: 'claude' });
  assert.equal(recovered.status, 0, recovered.stderr + recovered.stdout);
});

test('order-takeover enforces anti-self-review and trips zero-progress circuit break', (t) => {
  const { root, work, reviewer } = createFixtureRepo(t);
  const t0 = 1766836800; // 2025-12-27T12:00:00Z (daytime UTC)

  assert.equal(runHs(work, ['claim-id', 'Stalled builder order'], { HS_AGENT: 'claude' }).status, 0);
  const ord1 = writeTmp(root, 'ord1.md', makeOrderText({
    id: '1',
    title: 'Stalled builder order',
    branch: 'feat/plan-1-stalled',
    writeScope: 'src/server/content/item.mjs',
  }));
  assert.equal(runHs(work, ['order-post', ord1], { HS_AGENT: 'claude' }).status, 0);

  // Builder claude claims and starts at t0.
  const b1 = runHs(work, ['order-take', 'builder', 'claude', '1'], {
    HS_AGENT: 'claude',
    RENDEZVOUS_NOW_EPOCH: String(t0),
  });
  assert.equal(b1.status, 0, b1.stderr + b1.stdout);
  const c1 = parseClaimToken(b1.stdout, 'builder');
  assert.equal(runHs(work, ['order-start', 'builder', '1', c1], {
    HS_AGENT: 'claude',
    RENDEZVOUS_NOW_EPOCH: String(t0),
  }).status, 0);

  // Push an empty baseline commit so the branch exists remotely.
  assert.equal(runHs(work, ['init-builder', 'main', 'feat/plan-1-stalled'], {
    HS_AGENT: 'claude',
    HS_ROLE: 'builder',
    HS_CLAIM: c1,
  }).status, 0);
  fs.appendFileSync(path.join(work, 'src/server/content/item.mjs'), '// wip\n');
  git(work, 'add', 'src/server/content/item.mjs');
  git(work, 'commit', '-m', 'wip');
  git(work, 'push', '-u', 'origin', 'feat/plan-1-stalled');

  // After > 60m daytime wait, codex takes over builder role.
  const t1 = t0 + 4000;
  const tk1 = runHs(work, ['order-takeover', 'builder', '1', c1, 'Builder timed out'], {
    HS_AGENT: 'codex',
    RENDEZVOUS_NOW_EPOCH: String(t1),
  });
  assert.equal(tk1.status, 0, tk1.stderr + tk1.stdout);
  const c2 = parseClaimToken(tk1.stdout, 'builder');
  assert.ok(c2 && c2 !== c1, 'Expected new claim token after takeover');

  // Permanent anti-self-review: historical builder claude cannot claim reviewer.
  const badRev = runHs(reviewer, ['order-take', 'reviewer', 'claude', '1'], {
    HS_AGENT: 'claude',
    RENDEZVOUS_NOW_EPOCH: String(t1),
  });
  assert.notEqual(badRev.status, 0, 'Historical builder claude must be excluded from reviewer');

  // Zero-progress 2nd takeover by antigravity trips circuit breaker (blocked/stalled).
  const t2 = t1 + 4000;
  const tk2 = runHs(work, ['order-takeover', 'builder', '1', c2, 'Second timeout with zero progress'], {
    HS_AGENT: 'antigravity',
    RENDEZVOUS_NOW_EPOCH: String(t2),
  });
  assert.equal(tk2.status, 3, `Expected exit 3 circuit break, got ${tk2.status}: ${tk2.stdout}\n${tk2.stderr}`);
  const st = runHs(work, ['order-status', '1'], { HS_AGENT: 'antigravity' });
  assert.match(st.stdout, /BLOCKED/);
});
