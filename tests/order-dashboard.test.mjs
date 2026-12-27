import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildDashboardModel,
  classifyOrder,
  computeAlertDelta,
  extractAlertCommentKeys,
  formatAlertComment,
  formatLocalDate,
  formatLocalTime,
  isBotAlertCommentResolved,
  parseBranchSignal,
  parseLedgerCommits,
  parseOrderHeader,
  renderDashboardMarkdown,
  syncDashboardIssue,
} from '../core/order-dashboard.mjs';
import { mergeConfig } from '../core/config-loader.mjs';

const SHA1_A = '1'.repeat(40);
const SHA1_B = '2'.repeat(40);
const SHA256_A = 'a'.repeat(64);
const SHA256_B = 'b'.repeat(64);

test('parseOrderHeader preserves duplicate PRIORITY declarations', () => {
  const md = [
    'ID: 42',
    'TITLE: Test order',
    'PRIORITY: P0',
    'PRIORITY: P2',
    'BASE: main',
    'BRANCH: feat/plan-42',
    '## Builder',
    'PRIORITY: P3',
  ].join('\n');
  const h = parseOrderHeader(md);
  assert.equal(h.ID, '42');
  assert.equal(h.PRIORITY, 'DUPLICATE: P0 | P2');
  assert.equal(h.BRANCH, 'feat/plan-42');
});

test('parseLedgerCommits and parseBranchSignal accept SHA-1 and SHA-256 OIDs', () => {
  const headers = {
    1: parseOrderHeader('ID: 1\nTITLE: First\nBASE: main\nBRANCH: feat/1\nRISK: R2\nWORKFLOW: CROSS\nPRIORITY: P1\n'),
    2: parseOrderHeader('ID: 2\nTITLE: Second\nBASE: main\nBRANCH: feat/2\nRISK: R2\nWORKFLOW: CROSS\nPRIORITY: P2\n'),
  };
  const orders = parseLedgerCommits([
    { sha: SHA256_A, committedAt: '2026-12-01T10:00:00Z', subject: `[ORDER:AMEND] 1 ref=x state=CLAIMED head=${SHA256_B}`, body: '' },
    { sha: SHA1_A, committedAt: '2026-12-01T09:00:00Z', subject: `[ORDER:AMEND] 2 ref=x state=CLAIMED head=${SHA1_B}`, body: '' },
    { sha: 'c'.repeat(64), committedAt: '2026-12-01T08:00:00Z', subject: '[ORDER:CLAIM] 1 role=builder agent=claude', body: '' },
    { sha: 'd'.repeat(64), committedAt: '2026-12-01T08:00:00Z', subject: '[ORDER:CLAIM] 2 role=builder agent=codex', body: '' },
  ], headers);
  assert.equal(orders.find((o) => o.id === '1').amendHead, SHA256_B);
  assert.equal(orders.find((o) => o.id === '2').amendHead, SHA1_B);

  const sig256 = parseBranchSignal([
    {
      sha: SHA256_B,
      committedAt: '2026-12-01T12:00:00Z',
      subject: '[REVIEW:PASS] Looks good',
      body: `READY: ${SHA256_A}\nBASE: ${SHA256_B}\nREVIEWER: codex\nMERGE: squash\nDEPLOY: NO\n`,
    },
  ]);
  assert.equal(sig256.kind, 'PASS');
  assert.equal(sig256.readySha, SHA256_A);
  assert.equal(sig256.baseSha, SHA256_B);

  const sig1 = parseBranchSignal([
    {
      sha: SHA1_B,
      committedAt: '2026-12-01T12:00:00Z',
      subject: '[REVIEW:PASS] Looks good',
      body: `READY: ${SHA1_A}\nBASE: ${SHA1_B}\nREVIEWER: codex\nMERGE: squash\nDEPLOY: NO\n`,
    },
  ]);
  assert.equal(sig1.readySha, SHA1_A);
  assert.equal(sig1.baseSha, SHA1_B);
});

test('formatLocalTime and formatLocalDate respect requested IANA timezones', () => {
  const ts = Date.parse('2026-06-15T02:30:00Z');
  assert.equal(formatLocalDate(ts, 'UTC'), '2026-06-15');
  assert.equal(formatLocalDate(ts, 'America/New_York'), '2026-06-14');
  assert.equal(formatLocalDate(ts, 'Asia/Tokyo'), '2026-06-15');
  assert.match(formatLocalTime(ts, 'UTC'), /^2026-06-15 02:30 /);
  assert.match(formatLocalTime(ts, 'Asia/Tokyo'), /^2026-06-15 11:30 /);
});

test('buildDashboardModel, renderDashboardMarkdown, alerts, and syncDashboardIssue work cleanly in English', async () => {
  const cfg = mergeConfig({
    schemaVersion: 1,
    project: { name: 'demo', timezone: 'UTC' },
    dashboard: {
      marker: '<!-- custom-board -->',
      title: '[Custom] Active Orders',
    },
  });
  const nowMs = Date.parse('2026-12-01T12:00:00Z');
  const orders = parseLedgerCommits([
    {
      sha: SHA256_A,
      committedAt: '2026-12-01T10:00:00Z',
      subject: '[ORDER:BLOCKED] 1 kind=decision',
      body: 'KIND: decision\nCATEGORY: scope\nQUESTION: Choose API shape?\nOPTIONS: A | B\nREVERSIBLE: YES\nRECOMMENDATION: A\nIMPACT: low\nROLLBACK: revert\n',
    },
    { sha: 'e'.repeat(64), committedAt: '2026-12-01T09:00:00Z', subject: '[ORDER:CLAIM] 1 role=builder agent=claude', body: '' },
  ], {
    1: parseOrderHeader('ID: 1\nTITLE: API Shape\nBASE: main\nBRANCH: feat/api\nRISK: R2\nWORKFLOW: CROSS\nPRIORITY: P1\n'),
  });

  const model = buildDashboardModel(
    { mainSha: 'abcdef1', orders, signalsByBranch: new Map(), ledgerStatus: 'ok', signalStatus: 'ok' },
    { status: 'ok', openPrs: [], mergedPrs: [] },
    nowMs,
    30,
    { config: cfg },
  );
  assert.equal(model.items.length, 1);
  assert.equal(model.items[0].bucket, 'owner_action');
  assert.equal(model.marker, '<!-- custom-board -->');
  assert.equal(model.title, '[Custom] Active Orders');

  const rendered = renderDashboardMarkdown({ ...model, notifiedKeys: [] });
  assert.ok(rendered.markdown.includes('<!-- custom-board -->'));
  assert.ok(rendered.markdown.includes('# [Custom] Active Orders'));
  assert.equal(/[\u4e00-\u9fff]/.test(rendered.markdown), false);

  const delta = computeAlertDelta(model.currentAlerts, []);
  assert.ok(delta.newAlerts.length >= 1);
  const comment = formatAlertComment(delta.newAlerts, 'alice', 'https://example.com/issues/1');
  assert.deepEqual(extractAlertCommentKeys(comment), delta.nextNotifiedKeys);

  // Resolved bot comment detection when alert is cleared.
  const botComment = { id: 1, authorLogin: 'github-actions[bot]', authorType: 'Bot', body: comment };
  assert.equal(isBotAlertCommentResolved(botComment, new Set(), []), true);
  assert.equal(isBotAlertCommentResolved(botComment, new Set(delta.nextNotifiedKeys), delta.newAlerts), false);

  // Stale alert formatting and resolution matching.
  const staleModelItem = classifyOrder(
    parseLedgerCommits([{ sha: SHA1_A, committedAt: '2026-12-01T09:00:00Z', subject: '[ORDER:CLAIM] 2 role=builder agent=claude', body: '' }], {
      2: parseOrderHeader('ID: 2\nTITLE: Stale Item\nBASE: main\nBRANCH: feat/2\nRISK: R1\nWORKFLOW: CROSS\nPRIORITY: P2\n'),
    })[0],
    null,
    null,
    null,
    nowMs,
    30,
    new Set(),
    false,
    '2026-12-01T09:00:00Z',
  );
  const staleAlerts = staleModelItem.alerts.filter((a) => a.kind === 'stale');
  assert.equal(staleAlerts.length, 1);
  const staleComment = {
    id: 2,
    authorLogin: 'github-actions[bot]',
    authorType: 'Bot',
    body: formatAlertComment(staleAlerts, 'alice'),
  };
  assert.equal(isBotAlertCommentResolved(staleComment, new Set(staleAlerts.map((a) => a.key)), staleAlerts), false);
  assert.equal(isBotAlertCommentResolved(staleComment, new Set(), []), true);
  // Also exercise marker-less fallback parsing path.
  const unmarkedStale = {
    id: 3,
    authorLogin: 'github-actions[bot]',
    authorType: 'Bot',
    body: staleComment.body.split('\n').filter((l) => !l.includes('ai-workflow-alert-keys')).join('\n'),
  };
  assert.equal(isBotAlertCommentResolved(unmarkedStale, new Set(), staleAlerts), false);
  assert.equal(isBotAlertCommentResolved(unmarkedStale, new Set(), []), true);

  // Degraded ledger refuses to overwrite existing issue.
  let updated = false;
  const skip = await syncDashboardIssue({
    repoSlug: 'acme/demo',
    existingIssue: { number: 7, body: rendered.markdown },
    model: { ...model, ledgerStatus: 'degraded' },
    ownerHandle: 'alice',
    noNotify: false,
    force: false,
    createIssue: async () => ({ number: 8 }),
    updateIssue: async () => { updated = true; },
    postComment: async () => {},
  });
  assert.equal(skip.action, 'skipped');
  assert.equal(skip.reason, 'ledger_degraded');
  assert.equal(updated, false);

  // Healthy create + alert post, then unchanged skip.
  const posted = [];
  const created = await syncDashboardIssue({
    repoSlug: 'acme/demo',
    existingIssue: null,
    model,
    ownerHandle: 'alice',
    noNotify: false,
    force: false,
    createIssue: async (body) => ({ number: 9, body, html_url: 'https://example.com/issues/9' }),
    updateIssue: async () => {},
    postComment: async (_n, body) => { posted.push(body); },
  });
  assert.equal(created.action, 'created');
  assert.equal(posted.length, 1);
});
