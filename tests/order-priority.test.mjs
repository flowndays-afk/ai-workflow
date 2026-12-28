import assert from 'node:assert/strict';
import test from 'node:test';
import {
  DEFAULT_FIXED_P0_IDS,
  DEFAULT_NEW_PRIORITY_RULE_MIN_ID,
  compareOrderIds,
  computeBasePriority,
  evaluateOrderSchedule,
  formatDeclaredPriority,
  formatInheritanceSource,
  formatPrioritySummary,
  inspectOrderPriorityHeader,
  validateOrderPriorityHeader,
} from '../core/order-priority.mjs';

test('defaults are generic with no hardcoded project IDs', () => {
  assert.deepEqual([...DEFAULT_FIXED_P0_IDS], []);
  assert.equal(DEFAULT_NEW_PRIORITY_RULE_MIN_ID, 1);
  assert.equal(computeBasePriority('94', { declaredPriority: 'P2', status: 'valid', raw: 'P2' }, 'NEW').baseEffectivePriority, 'P2');
});

test('compareOrderIds sorts numerically then by suffix', () => {
  const sorted = ['100', '39b', '7', '39', '39a', '10', 'alpha'].sort(compareOrderIds);
  assert.deepEqual(sorted, ['7', '10', '39', '39a', '39b', '100', 'alpha']);
});

test('header inspection and validation ignore body and detect duplicates', () => {
  const valid = 'ID: 1\nPRIORITY: P1\n## Builder\nPRIORITY: P0\n';
  assert.deepEqual(inspectOrderPriorityHeader(valid), {
    count: 1,
    rawValues: ['P1'],
    declaredPriority: 'P1',
    status: 'valid',
    raw: 'P1',
  });
  assert.equal(validateOrderPriorityHeader(valid).ok, true);
  assert.equal(validateOrderPriorityHeader('ID: 1\n## Body\n').ok, false);
  assert.equal(validateOrderPriorityHeader('ID: 1\nPRIORITY: P0\nPRIORITY: P2\n## Body\n').ok, false);
  assert.equal(validateOrderPriorityHeader('ID: 1\nPRIORITY: P9\n## Body\n').ok, false);
});

test('custom fixedP0Ids and newPriorityRuleMinId apply cleanly via options or config', () => {
  const cfg = { policy: { fixedP0Ids: ['5'], newPriorityRuleMinId: 10 } };
  const sched = evaluateOrderSchedule([
    { id: '5', state: 'NEW', priority: 'P3' },
    { id: '7', state: 'NEW', priority: 'P0' },
    { id: '8', state: 'NEW', priority: 'P1' },
    { id: '9', state: 'NEW', priority: undefined },
    { id: '10', state: 'NEW', priority: 'P0' },
  ], { config: cfg });

  assert.equal(sched.byId.get('5').effectivePriority, 'P0');
  assert.equal(sched.byId.get('5').priorityOrigin, 'fixed_p0');
  assert.equal(sched.byId.get('7').effectivePriority, 'P1');
  assert.equal(sched.byId.get('7').priorityOrigin, 'legacy_downgraded');
  assert.equal(sched.byId.get('8').effectivePriority, 'P2');
  assert.equal(sched.byId.get('9').effectivePriority, 'P2');
  assert.equal(sched.byId.get('9').priorityOrigin, 'legacy_fallback');
  assert.ok(sched.byId.get('9').priorityWarning.includes('missing header PRIORITY'));
  assert.equal(sched.byId.get('10').effectivePriority, 'P0');
  assert.equal(sched.byId.get('10').priorityOrigin, 'declared');
});

test('evaluateOrderSchedule handles cycles, dead-blocked propagation, recursive inheritance, and English formatters', () => {
  const sched = evaluateOrderSchedule([
    { id: '1', state: 'NEW', priority: 'P3' },
    { id: '2', state: 'NEW', priority: 'P2', after: ['1'] },
    { id: '3', state: 'NEW', priority: 'P0', after: ['2'] },
    { id: '10', state: 'BLOCKED', priority: 'P3' },
    { id: '11', state: 'NEW', priority: 'P0', after: ['10'] },
    { id: '12', state: 'NEW', priority: 'P1', after: ['11'] },
    { id: '20', state: 'NEW', priority: 'P2', after: ['21'] },
    { id: '21', state: 'NEW', priority: 'P2', after: ['20'] },
    { id: '30', state: 'CLAIMED', priority: 'P1', reviewer: 'OPEN', workflow: 'CROSS' },
  ]);

  // Recursive inheritance 3 -> 2 -> 1
  const o1 = sched.byId.get('1');
  assert.equal(o1.effectivePriority, 'P0');
  assert.equal(o1.inheritedFrom, '3');
  assert.equal(o1.inheritedVia, '2');
  assert.equal(o1.builderClaimable, true);
  assert.equal(formatInheritanceSource(o1), '<- #3 (via #2)');
  assert.match(formatPrioritySummary(o1), /^declared P3 -> effective P0 <- #3 \(via #2\)$/);

  // Dead-blocked successor propagates to BLOCKED root (10) for unblock triage, and marks 11 & 12 dead-blocked.
  assert.equal(sched.byId.get('11').isDeadBlocked, true);
  assert.equal(sched.byId.get('12').isDeadBlocked, true);
  assert.equal(sched.byId.get('10').effectivePriority, 'P0');
  assert.match(sched.byId.get('12').blockReasons.join(' '), /waiting on #11/);

  // Cycle detection
  assert.equal(sched.byId.get('20').inCycle, true);
  assert.equal(sched.byId.get('21').inCycle, true);
  assert.match(sched.byId.get('20').blockReasons.join(' '), /dependency cycle/);

  // Reviewer claimable queue
  assert.deepEqual(sched.reviewerClaimableOrder.map((o) => o.id), ['30']);
  assert.equal(formatDeclaredPriority({ declaredPriority: null, declaredStatus: 'missing', declaredRaw: null }), 'missing');
  assert.equal(formatDeclaredPriority({ declaredPriority: null, declaredStatus: 'duplicate', declaredRaw: 'P0 | P1' }), 'duplicate(P0 | P1)');
  assert.equal(formatDeclaredPriority({ declaredPriority: null, declaredStatus: 'invalid', declaredRaw: 'P9' }), 'invalid(P9)');
});

test('core/order-priority.mjs shim delegates to packages/orders, supports vendored layout, and fails closed', async (t) => {
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const { pathToFileURL } = await import('node:url');
  const direct = await import('../packages/orders/index.mjs');
  const shim = await import('../core/order-priority.mjs');

  for (const name of [
    'VALID_PRIORITIES',
    'DEFAULT_FIXED_P0_IDS',
    'DEFAULT_NEW_PRIORITY_RULE_MIN_ID',
    'FIXED_P0_IDS',
    'NEW_PRIORITY_RULE_MIN_ID',
    'LEGACY_FALLBACK_PRIORITY',
    'DUPLICATE_PRIORITY_PREFIX',
    'PRIORITY_LABELS',
    'cleanOrderId',
    'ledgerEventState',
    'parseOrderIdParts',
    'compareOrderIds',
    'isValidPriority',
    'priorityRank',
    'parseAfterDependencies',
    'parseHeaderPriorityValue',
    'inspectOrderPriorityHeader',
    'validateOrderPriorityHeader',
    'computeBasePriority',
    'compareByEffectivePriority',
    'evaluateOrderSchedule',
    'formatDeclaredPriority',
    'formatInheritanceSource',
    'formatPrioritySummary',
  ]) {
    assert.equal(shim[name], direct[name], `shim export ${name} must reference packages/orders/index.mjs directly`);
  }

  // Vendored host layout (scripts/collab/order-priority.mjs -> ./orders/index.mjs + ./contracts/index.mjs)
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'aiwf-orders-shim-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const collab = path.join(tmp, 'scripts/collab');
  fs.mkdirSync(path.join(collab, 'orders'), { recursive: true });
  fs.mkdirSync(path.join(collab, 'contracts'), { recursive: true });
  fs.copyFileSync(path.resolve('core/order-priority.mjs'), path.join(collab, 'order-priority.mjs'));
  fs.copyFileSync(path.resolve('packages/orders/index.mjs'), path.join(collab, 'orders/index.mjs'));
  fs.copyFileSync(path.resolve('packages/contracts/index.mjs'), path.join(collab, 'contracts/index.mjs'));
  const vendored = await import(`${pathToFileURL(path.join(collab, 'order-priority.mjs')).href}?t=vendored`);
  assert.equal(vendored.evaluateOrderSchedule([{ id: '1', state: 'NEW', priority: 'P1' }]).byId.get('1').effectivePriority, 'P1');

  // Missing sibling contracts fails closed
  fs.unlinkSync(path.join(collab, 'contracts/index.mjs'));
  await assert.rejects(
    () => import(`${pathToFileURL(path.join(collab, 'order-priority.mjs')).href}?t=missing-contracts`),
    /ORDERS_EVALUATOR_INVALID: missing sibling contracts module/,
  );

  // Missing orders evaluator fails closed
  fs.unlinkSync(path.join(collab, 'orders/index.mjs'));
  await assert.rejects(
    () => import(`${pathToFileURL(path.join(collab, 'order-priority.mjs')).href}?t=missing-orders`),
    /ORDERS_EVALUATOR_UNAVAILABLE/,
  );

  // Symlinked orders evaluator fails closed
  fs.symlinkSync(path.resolve('packages/orders/index.mjs'), path.join(collab, 'orders/index.mjs'));
  await assert.rejects(
    () => import(`${pathToFileURL(path.join(collab, 'order-priority.mjs')).href}?t=symlink-orders`),
    /ORDERS_EVALUATOR_INVALID: refusing symlink/,
  );
});
