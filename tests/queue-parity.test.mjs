import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  listModules,
  resolveTrustedModuleFile,
} from '../packages/registry/index.mjs';
import {
  evaluateOrderSchedule,
  evaluateSnapshotStream,
  formatQueueSnapshotRows,
} from '../packages/orders/index.mjs';
import * as shim from '../core/order-priority.mjs';
import {
  buildDashboardModel,
  parseLedgerCommits,
  parseOrderHeader,
} from '../core/order-dashboard.mjs';
import {
  CONTRACTS_SRC,
  HS_SRC,
  LOADER_SRC,
  ORDERS_SRC,
  REPO_ROOT,
} from './helpers/mock-repo.mjs';

const ORDERS_MODULE_PATH = path.join(REPO_ROOT, 'packages/orders/index.mjs');
const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
assert.equal(path.resolve(TEST_DIR, '..'), REPO_ROOT);

function git(cwd, ...args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
}

function makeOrderMd(id, {
  title = `Order ${id}`,
  priority = 'P2',
  after = '',
  wf = 'CROSS',
  branch = `feat/plan-${id}-test`,
  scope = `src/o${id}.mjs`,
  extra = '',
  builder = '',
  reviewer = '',
} = {}) {
  const lines = [`ID: ${id}`, `TITLE: ${title}`];
  if (priority !== null) lines.push(`PRIORITY: ${priority}`);
  if (extra) lines.push(extra);
  if (builder) lines.push(`BUILDER: ${builder}`);
  if (reviewer) lines.push(`REVIEWER: ${reviewer}`);
  lines.push(`BRANCH: ${branch}`, 'BASE: main');
  if (after) lines.push(`AFTER: ${after}`);
  lines.push(
    `WORKFLOW: ${wf}`,
    'RISK: R1',
    'COMPLEXITY: L1',
    'MERGE_POLICY: AUTO_AFTER_PASS',
    'BUILDER_MODEL: STANDARD',
    'REVIEWER_MODEL: STANDARD',
    `WRITE_SCOPE: ${scope}`,
    'MERGE_CLASS: APPROVED_IMPL',
    'REVERSIBLE: YES',
    'DECISION_BASIS: ADR-1',
    'DEPLOY: NO',
    '',
    '## Builder',
    'PRIORITY: P0',
    '- Implement change.',
    '',
    '## Reviewer',
    '- Verify change.',
    '',
  );
  return lines.join('\n');
}

function createParityRepo(t, {
  objectFormat = 'sha1',
  fixedP0Ids = ['5'],
  newPriorityRuleMinId = 20,
  orders = {},
  ledgerEvents = [],
  stageOrdersModule = true,
  stageContractsModule = true,
  vendored = false,
} = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), `aiwf-qparity-${objectFormat}-`));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const remote = path.join(root, 'remote.git');
  const work = path.join(root, 'work');
  fs.mkdirSync(remote, { recursive: true });
  fs.mkdirSync(work, { recursive: true });

  git(root, 'init', '--bare', `--object-format=${objectFormat}`, '-b', 'main', remote);
  git(work, 'init', `--object-format=${objectFormat}`, '-b', 'main');
  git(work, 'config', 'user.email', 'test@example.com');
  git(work, 'config', 'user.name', 'Test User');
  git(work, 'remote', 'add', 'origin', remote);

  const scriptDir = vendored ? 'scripts/collab' : 'core';
  const ordersRel = vendored ? 'scripts/collab/orders/index.mjs' : 'packages/orders/index.mjs';
  const contractsRel = vendored ? 'scripts/collab/contracts/index.mjs' : 'packages/contracts/index.mjs';

  fs.mkdirSync(path.join(work, scriptDir), { recursive: true });
  fs.copyFileSync(HS_SRC, path.join(work, scriptDir, 'handshake.sh'));
  fs.chmodSync(path.join(work, scriptDir, 'handshake.sh'), 0o755);
  fs.copyFileSync(LOADER_SRC, path.join(work, scriptDir, 'config-loader.mjs'));

  if (stageOrdersModule) {
    fs.mkdirSync(path.dirname(path.join(work, ordersRel)), { recursive: true });
    fs.copyFileSync(ORDERS_SRC, path.join(work, ordersRel));
  }
  if (stageContractsModule) {
    fs.mkdirSync(path.dirname(path.join(work, contractsRel)), { recursive: true });
    fs.copyFileSync(CONTRACTS_SRC, path.join(work, contractsRel));
  }

  fs.mkdirSync(path.join(work, '.collab'), { recursive: true });
  fs.writeFileSync(path.join(work, '.collab/config.json'), JSON.stringify({
    schemaVersion: 1,
    project: { name: 'parity-app', timezone: 'UTC' },
    branches: { default: 'main', release: 'prod', orders: 'work-orders', planIds: 'plan-ids' },
    agents: { allowed: ['claude', 'codex', 'antigravity'] },
    schedule: { dayStartHour: 9, dayEndHour: 1, staleMinutes: 30 },
    paths: {
      protected: [],
      trustRoot: [],
      forcedR3: [],
      failClosedPrefixes: [],
      ordinaryAllowlist: [],
      nonDelegableTopicPatterns: [],
      docsOnly: ['README.md'],
    },
    ci: {
      mode: 'local',
      localGateCommand: 'true',
      buildCommand: null,
      lockfilePath: null,
      installedLockfilePath: null,
    },
    policy: {
      legacyMergeCutoffId: 0,
      fixedP0Ids,
      newPriorityRuleMinId,
      decisionBasisPatterns: [],
      requireDeployNo: true,
      maxRounds: 3,
      maxStackedChain: 3,
      maxUnbackfilledSelfReviewR3: 5,
      promotionStreakThreshold: 3,
    },
  }, null, 2));
  fs.writeFileSync(path.join(work, 'README.md'), '# Parity Fixture\n');
  git(work, 'add', '.');
  git(work, 'commit', '-m', 'init parity fixture');
  git(work, 'push', '-u', 'origin', 'main');

  // Commit work-orders ledger tree.
  const idx = path.join(root, 'wo.index');
  const woEnv = { ...process.env, GIT_INDEX_FILE: idx };
  for (const [id, md] of Object.entries(orders)) {
    const blob = execFileSync('git', ['hash-object', '-w', '--stdin'], { cwd: work, input: md, encoding: 'utf8' }).trim();
    execFileSync('git', ['update-index', '--add', '--cacheinfo', `100644,${blob},orders/${id}.md`], { cwd: work, env: woEnv });
  }
  const tree = execFileSync('git', ['write-tree'], { cwd: work, env: woEnv, encoding: 'utf8' }).trim();
  const commitMsg = (parent, msg) => {
    const args = ['commit-tree', tree];
    if (parent) args.push('-p', parent);
    args.push('-m', msg);
    return execFileSync('git', args, { cwd: work, encoding: 'utf8' }).trim();
  };
  let tip = commitMsg(null, '[ORDER:INIT] bootstrap');
  const ledgerCommitsNewestFirst = [];
  for (let i = 0; i < ledgerEvents.length; i += 1) {
    const subj = ledgerEvents[i];
    tip = commitMsg(tip, subj);
    ledgerCommitsNewestFirst.unshift({
      sha: tip,
      subject: subj,
      committedAt: `2026-12-28T00:${String(i + 1).padStart(2, '0')}:00Z`,
    });
  }
  git(work, 'push', 'origin', `${tip}:refs/heads/work-orders`);

  const run = (args, extraEnv = {}) => spawnSync('sh', [path.join(work, scriptDir, 'handshake.sh'), ...args], {
    cwd: work,
    env: {
      ...process.env,
      HS_AGENT: 'antigravity',
      HS_ROLE: 'builder',
      ...extraEnv,
    },
    encoding: 'utf8',
  });

  return { root, remote, work, tip, scriptDir, ordersRel, contractsRel, ledgerCommitsNewestFirst, run };
}

function parseOrderListOutput(stdout) {
  const rows = [];
  let cur = null;
  for (const line of stdout.split('\n')) {
    const hdr = line.match(/^(\S+)\s+(NEW|CLAIMED|BLOCKED|DONE|CANCELLED)\s+(\S+)\s+AFTER=(.*)$/);
    if (hdr) {
      if (cur) rows.push(cur);
      cur = { id: hdr[1], state: hdr[2], branch: hdr[3], after: hdr[4] };
      continue;
    }
    if (!cur) continue;
    const kv = line.match(/^([A-Z0-9_]+):\s*(.*)$/);
    if (kv) cur[kv[1]] = kv[2];
  }
  if (cur) rows.push(cur);
  return rows;
}

function parseKvLines(stdout) {
  const out = {};
  for (const line of stdout.split('\n')) {
    const m = line.match(/^([A-Z0-9_]+):\s*(.*)$/);
    if (m) out[m[1]] = m[2];
  }
  return out;
}

function buildParityFixtureOrders() {
  return {
    '5': makeOrderMd('5', { priority: 'P3' }),
    '7': makeOrderMd('7', { priority: 'P0' }),
    '8': makeOrderMd('8', { priority: null }),
    '9': makeOrderMd('9', { priority: 'P1', extra: 'PRIORITY: P3' }),
    '10': makeOrderMd('10', { priority: 'P2' }),
    '11': makeOrderMd('11', { priority: 'P9' }),
    '20': makeOrderMd('20', { priority: 'P3' }),
    '21': makeOrderMd('21', { priority: 'P2', after: '20' }),
    '22': makeOrderMd('22', { priority: 'P0', after: '21' }),
    '30': makeOrderMd('30', { priority: 'P3' }),
    '31': makeOrderMd('31', { priority: 'P1' }),
    '39': makeOrderMd('39', { priority: 'P2', after: '30' }),
    '39a': makeOrderMd('39a', { priority: 'P2', scope: 'src/shared.mjs' }),
    '39b': makeOrderMd('39b', { priority: 'P2', scope: 'src/shared.mjs' }),
    '40': makeOrderMd('40', { priority: 'P3' }),
    '41': makeOrderMd('41', { priority: 'P0', after: '40' }),
    '42': makeOrderMd('42', { priority: 'P1', after: '41' }),
    '50': makeOrderMd('50', { priority: 'P2', after: '51' }),
    '51': makeOrderMd('51', { priority: 'P1', after: '50' }),
    '52': makeOrderMd('52', { priority: 'P2', after: '50' }),
    '55': makeOrderMd('55', { priority: 'P2', after: '55' }),
    '60': makeOrderMd('60', { priority: 'P3' }),
    '61': makeOrderMd('61', { priority: 'P2', after: '60' }),
    '62': makeOrderMd('62', { priority: 'P2', after: '60' }),
    '63': makeOrderMd('63', { priority: 'P0', after: '61,62' }),
    '70': makeOrderMd('70', { priority: 'P2', after: '999' }),
    '100': makeOrderMd('100', { priority: 'P1' }),
  };
}

test('packages/orders maintains strict dependency boundary and registers cleanly in manifest.json', () => {
  const src = fs.readFileSync(ORDERS_MODULE_PATH, 'utf8');
  const codeOnly = src.replace(/^\s*\/\/.*$/gm, '');
  const imports = [...codeOnly.matchAll(/from\s+['"]([^'"]+)['"]/g)].map((m) => m[1]).sort();
  assert.deepEqual(imports, ['../contracts/index.mjs', 'node:fs', 'node:url']);
  assert.doesNotMatch(codeOnly, /node:child_process|node:http|node:https|\bfetch\s*\(/);
  assert.doesNotMatch(codeOnly, /writeFile|unlinkSync|mkdirSync|rmSync|renameSync|chmodSync|appendFile/);
  assert.doesNotMatch(codeOnly, /\bimport\s*\(|\beval\s*\(|new Function\b/);

  const listed = listModules({ cwd: REPO_ROOT, layout: 'local', verifyFiles: true });
  assert.equal(listed.ok, true, listed.problems.map((p) => `${p.code}: ${p.message}`).join('\n'));
  assert.ok(listed.loadOrder.includes('orders'));
  const ordersMod = listed.modules.find((m) => m.name === 'orders');
  assert.ok(ordersMod);
  assert.equal(ordersMod.version, '1.0.0');
  assert.equal(ordersMod.verified, true);
  assert.equal(ordersMod.entrypoint, 'packages/orders/index.mjs');

  const resolved = resolveTrustedModuleFile({
    rootDir: REPO_ROOT,
    manifest: listed.manifest,
    moduleName: 'orders',
    layout: 'local',
  });
  assert.equal(resolved.verified, true);
  assert.equal(resolved.relativePath, 'packages/orders/index.mjs');
});

for (const objectFormat of ['sha1', 'sha256']) {
  test(`dashboard, order-priority shim, order-list, and order-peek share identical priority ranking (${objectFormat})`, (t) => {
    const orders = buildParityFixtureOrders();
    const claimSha = (objectFormat === 'sha256' ? 'a' : 'b').repeat(objectFormat === 'sha256' ? 64 : 40);
    const ledgerEvents = [
      '[ORDER:DONE] 30 merged',
      '[ORDER:CANCEL] 31 dropped',
      '[ORDER:BLOCKED] 40 owner-input',
      '[ORDER:CLAIM] 39a agent=claude pending',
      `[ORDER:START] 39a role=builder agent=claude claim=${claimSha}`,
    ];
    const fixture = createParityRepo(t, { objectFormat, orders, ledgerEvents });

    const listRes = fixture.run(['order-list']);
    assert.equal(listRes.status, 0, listRes.stderr || listRes.stdout);
    const listRows = parseOrderListOutput(listRes.stdout);

    // Build dashboard model directly from the same orders + ledger commits.
    const headersById = Object.fromEntries(Object.entries(orders).map(([id, md]) => [id, parseOrderHeader(md)]));
    const parsedOrders = parseLedgerCommits(fixture.ledgerCommitsNewestFirst, headersById);
    const dash = buildDashboardModel(
      {
        orders: parsedOrders,
        mainSha: fixture.tip,
        signalsByBranch: new Map(),
        latestCommitAtByBranch: new Map(),
        ledgerStatus: 'ok',
        signalStatus: 'ok',
      },
      { openPrs: [], mergedPrs: [], status: 'ok' },
      Date.parse('2026-12-28T01:00:00Z'),
      30,
      { fixedP0Ids: ['5'], newPriorityRuleMinId: 20 },
    );

    const directSched = evaluateOrderSchedule(
      parsedOrders.map((o) => ({
        id: o.id,
        state: o.state,
        after: o.after,
        priorityInfo: o.priorityInfo,
        workflow: o.workflow,
        builder: o.builder,
        reviewer: o.reviewer,
        reviewerClaimed: o.reviewerClaimed,
      })),
      { fixedP0Ids: ['5'], newPriorityRuleMinId: 20 },
    );
    const shimSched = shim.evaluateOrderSchedule(
      parsedOrders.map((o) => ({
        id: o.id,
        state: o.state,
        after: o.after,
        priorityInfo: o.priorityInfo,
        workflow: o.workflow,
        builder: o.builder,
        reviewer: o.reviewer,
        reviewerClaimed: o.reviewerClaimed,
      })),
      { fixedP0Ids: ['5'], newPriorityRuleMinId: 20 },
    );

    const expectedActive = '5,20,21,22,40,41,60,61,62,63,7,42,51,100,8,9,11,39,39a,39b,50,52,55,70,10';
    const cliActive = listRows.filter((r) => r.state !== 'DONE' && r.state !== 'CANCELLED').map((r) => r.id);
    const dashActive = dash.schedule.activeGlobalOrder.map((o) => o.id);
    const directActive = directSched.activeGlobalOrder.map((o) => o.id);
    const shimActive = shimSched.activeGlobalOrder.map((o) => o.id);

    assert.equal(cliActive.join(','), expectedActive);
    assert.equal(dashActive.join(','), expectedActive);
    assert.equal(directActive.join(','), expectedActive);
    assert.equal(shimActive.join(','), expectedActive);

    // Every single row's effective priority, origin, inheritance, and block reason match identically.
    for (const row of listRows) {
      const ev = directSched.byId.get(row.id);
      assert.ok(ev, `missing schedule record for ${row.id}`);
      assert.equal(row.EFFECTIVE_PRIORITY, ev.effectivePriority ?? '-', `eff mismatch for ${row.id}`);
      assert.equal(row.PRIORITY_ORIGIN, ev.priorityOrigin, `origin mismatch for ${row.id}`);
      const expectedInh = ev.inheritedFrom
        ? (ev.inheritedVia && ev.inheritedVia !== ev.inheritedFrom ? `${ev.inheritedFrom} (via ${ev.inheritedVia})` : ev.inheritedFrom)
        : 'NONE';
      assert.equal(row.INHERITED_FROM, expectedInh, `inheritance mismatch for ${row.id}`);
      const expectedBlock = ev.blockReasons.length > 0 ? ev.blockReasons.join('; ') : 'NONE';
      assert.equal(row.BLOCK_REASON, expectedBlock, `block reason mismatch for ${row.id}`);
    }

    // Dependency diamond: 60 inherits P0 from 63 via 61 (lower natural ID).
    const row60 = listRows.find((r) => r.id === '60');
    assert.equal(row60.EFFECTIVE_PRIORITY, 'P0');
    assert.equal(row60.INHERITED_FROM, '63 (via 61)');

    // Blocked high-priority order (41) propagates P0 to blocked root (40), while unaffected work (5, 20, 60, 100) stays eligible.
    const row40 = listRows.find((r) => r.id === '40');
    assert.equal(row40.EFFECTIVE_PRIORITY, 'P0');
    assert.equal(row40.INHERITED_FROM, '41');
    const row41 = listRows.find((r) => r.id === '41');
    assert.match(row41.BLOCK_REASON, /blocked prerequisite #40/);
    const builderClaimableLine = listRes.stdout.split('\n').find((l) => l.startsWith('BUILDER_CLAIMABLE_ORDER:'));
    assert.ok(builderClaimableLine);
    const claimableIds = builderClaimableLine.split(': ')[1].split(',');
    for (const id of ['5', '20', '60', '39', '39b', '100']) {
      assert.ok(claimableIds.includes(id), `unaffected order ${id} must stay claimable`);
    }
    for (const id of ['30', '31', '39a', '40', '41', '42', '50', '51', '52', '55', '70']) {
      assert.ok(!claimableIds.includes(id), `blocked/completed/claimed/cycle order ${id} must not be claimable`);
    }

    // order-peek matches order-list and dashboard schedule for multi-hop inheritance (20 <- 22 via 21).
    const peek20 = fixture.run(['order-peek', 'builder', 'antigravity', '20']);
    assert.equal(peek20.status, 0, peek20.stderr || peek20.stdout);
    const kv20 = parseKvLines(peek20.stdout);
    assert.equal(kv20.DECLARED_PRIORITY, 'P3');
    assert.equal(kv20.BASE_PRIORITY, 'P3');
    assert.equal(kv20.EFFECTIVE_PRIORITY, 'P0');
    assert.equal(kv20.PRIORITY_ORIGIN, 'declared');
    assert.equal(kv20.INHERITED_FROM, '22 (via 21)');
    assert.equal(kv20.GLOBAL_RANK, String(directSched.byId.get('20').globalRank));
    assert.equal(kv20.QUEUE_RANK, String(directSched.byId.get('20').builderRank));
    assert.equal(kv20.BLOCK_REASON, 'NONE');

    // Overlapping writes: factory-next skips 39b (overlaps CLAIMED 39a on src/shared.mjs) while keeping unaffected orders eligible.
    const fnOverlap = fixture.run(['factory-next', '--only', '39b'], { HS_FACTORY: '1' });
    assert.equal(fnOverlap.status, 0, fnOverlap.stderr || fnOverlap.stdout);
    assert.match(fnOverlap.stdout, /SKIP: 39b shares files with 39a/);
    assert.doesNotMatch(fnOverlap.stdout, /FACTORY_ORDER: 39b/);

    const fnUnaffected = fixture.run(['factory-next', '--only', '100'], { HS_FACTORY: '1' });
    assert.equal(fnUnaffected.status, 0, fnUnaffected.stderr || fnUnaffected.stdout);
    assert.match(fnUnaffected.stdout, /FACTORY_ORDER: 100/);

    // Verify zero per-order network fetches occurred (only a single ledger fetch for origin/work-orders).
    const traceOut = fixture.run(['order-list'], { GIT_TRACE: '1' });
    assert.equal(traceOut.status, 0);
    const fetchCalls = `${traceOut.stdout}\n${traceOut.stderr}`.split('\n').filter((l) => /trace: built-in: git fetch\b/.test(l));
    assert.equal(fetchCalls.length, 1, `expected exactly 1 batched git fetch, got ${fetchCalls.length}`);
  });
}

test('vendored layout extracts scripts/collab/orders/index.mjs cleanly and deep chains avoid stack overflow', (t) => {
  const orders = {
    '1': makeOrderMd('1', { priority: 'P2' }),
    '2': makeOrderMd('2', { priority: 'P0', after: '1' }),
  };
  const vendored = createParityRepo(t, { orders, vendored: true, newPriorityRuleMinId: 1 });
  const listRes = vendored.run(['order-list']);
  assert.equal(listRes.status, 0, listRes.stderr || listRes.stdout);
  const rows = parseOrderListOutput(listRes.stdout);
  assert.equal(rows[0].id, '1');
  assert.equal(rows[0].EFFECTIVE_PRIORITY, 'P0');
  assert.equal(rows[0].INHERITED_FROM, '2');

  // Deep chain of 1500 orders must not throw RangeError in iterative DFS cycle detection.
  const chain = [];
  for (let i = 1; i <= 1500; i += 1) {
    chain.push({
      id: String(i),
      state: 'NEW',
      priority: 'P2',
      after: i > 1 ? [String(i - 1)] : [],
    });
  }
  const sched = evaluateOrderSchedule(chain);
  assert.equal(sched.byId.get('1').inCycle, false);
  assert.equal(sched.byId.get('1').builderClaimable, true);
  assert.equal(sched.byId.get('1').effectivePriority, 'P2');
});

test('missing, symlinked, or sibling-less trusted orders evaluator fails closed (no awk or working-tree fallback)', (t) => {
  const orders = {
    '1': makeOrderMd('1', { priority: 'P1' }),
    '2': makeOrderMd('2', { priority: 'P2', after: '1' }),
  };
  const fixture = createParityRepo(t, { orders });

  // 1. Caller HS_ORDER_EVALUATOR override is ignored even when pointing to a poisoned file.
  const poisonFile = path.join(fixture.root, 'poison.mjs');
  fs.writeFileSync(poisonFile, 'throw new Error("POISON_EXECUTED");\n');
  const overrideRes = fixture.run(['order-list'], { HS_ORDER_EVALUATOR: poisonFile });
  assert.equal(overrideRes.status, 0, overrideRes.stderr || overrideRes.stdout);
  assert.doesNotMatch(overrideRes.stderr, /POISON_EXECUTED/);

  // 2. Remove packages/orders/index.mjs on origin/main while KEEPING the working-tree copy.
  const savedOrders = fs.readFileSync(path.join(fixture.work, 'packages/orders/index.mjs'));
  fs.rmSync(path.join(fixture.work, 'packages/orders/index.mjs'));
  git(fixture.work, 'add', '-A');
  git(fixture.work, 'commit', '-m', 'remove orders evaluator on main');
  git(fixture.work, 'push', 'origin', 'main');
  // Restore working-tree copy to prove handshake.sh never falls back to working tree.
  fs.mkdirSync(path.join(fixture.work, 'packages/orders'), { recursive: true });
  fs.writeFileSync(path.join(fixture.work, 'packages/orders/index.mjs'), savedOrders);

  for (const cmd of [
    ['order-list'],
    ['order-peek', 'builder', 'antigravity', '1'],
    ['order-next', 'builder', 'antigravity'],
    ['order-take', 'builder', 'antigravity', '1'],
    ['factory-next'],
  ]) {
    const res = fixture.run(cmd, cmd[0] === 'factory-next' ? { HS_FACTORY: '1' } : {});
    assert.equal(res.status, 1, `expected fail-closed exit 1 for ${cmd.join(' ')}`);
    assert.match(res.stderr, /ORDERS_EVALUATOR_UNAVAILABLE/, `expected explicit error for ${cmd.join(' ')}`);
    assert.doesNotMatch(res.stdout, /QUEUE_EMPTY|ORDER_NOT_FOUND|ORDER_PEEK|ORDER_CLAIMED/);
  }

  // 3. Symlinked packages/orders/index.mjs on origin/main fails closed.
  fs.unlinkSync(path.join(fixture.work, 'packages/orders/index.mjs'));
  fs.symlinkSync('../contracts/index.mjs', path.join(fixture.work, 'packages/orders/index.mjs'));
  git(fixture.work, 'add', 'packages/orders/index.mjs');
  git(fixture.work, 'commit', '-m', 'symlink orders evaluator');
  git(fixture.work, 'push', 'origin', 'main');
  const symRes = fixture.run(['order-list']);
  assert.equal(symRes.status, 1);
  assert.match(symRes.stderr, /refusing non-regular orders module/);

  // 4. Restore orders/index.mjs as regular file, remove sibling contracts/index.mjs on origin/main -> fails closed.
  fs.unlinkSync(path.join(fixture.work, 'packages/orders/index.mjs'));
  fs.writeFileSync(path.join(fixture.work, 'packages/orders/index.mjs'), savedOrders);
  fs.unlinkSync(path.join(fixture.work, 'packages/contracts/index.mjs'));
  git(fixture.work, 'add', '-A');
  git(fixture.work, 'commit', '-m', 'remove sibling contracts module');
  git(fixture.work, 'push', 'origin', 'main');
  const sibRes = fixture.run(['order-list']);
  assert.equal(sibRes.status, 1);
  assert.match(sibRes.stderr, /trusted contracts module missing or non-regular/);
});

test('evaluateSnapshotStream sanitizes tab/CR/LF injection and keeps strict 30-column TSV contract', () => {
  const tip = 'a'.repeat(40);
  const stream = [
    'ID\t1',
    `${tip}:orders/1.md:PRIORITY: P1\tINJECTED\rP0`,
    `${tip}:orders/1.md:BRANCH: feat/plan-1-a\tb`,
    `${tip}:orders/1.md:WORKFLOW: CROSS`,
    `${tip}:orders/1.md:## Builder`,
    `${tip}:orders/1.md:PRIORITY: P0`,
  ].join('\n');
  const rows = evaluateSnapshotStream(stream, { tip, agent: 'antigravity' });
  assert.equal(rows.length, 1);
  const tsv = formatQueueSnapshotRows(rows);
  const lines = tsv.trimEnd().split('\n');
  assert.equal(lines.length, 1);
  const cols = lines[0].split('\t');
  assert.equal(cols.length, 30);
  assert.equal(cols[0], '1');
  assert.equal(cols[11], 'invalid');
  assert.equal(cols[14], 'P2');
  assert.doesNotMatch(lines[0], /\r/);
});

test('symlinked TMPDIR works, and silent/truncated/throwing evaluators fail closed across all callers ([11-R1-1])', (t) => {
  const orders = {
    '1': makeOrderMd('1', { priority: 'P1' }),
    '2': makeOrderMd('2', { priority: 'P2', after: '1' }),
    '3': makeOrderMd('3', { priority: 'P2', after: '1' }),
    '7': makeOrderMd('7', { priority: 'P2' }),
  };
  const fixture = createParityRepo(t, { orders });

  // 1. Symlinked TMPDIR must not cause the orders evaluator to fail open as QUEUE_EMPTY
  //    (pre-existing config-loader.mjs symlink behavior is tracked separately in [11-N12]).
  const realTmp = path.join(fixture.root, 'real-tmp');
  const linkTmp = path.join(fixture.root, 'link-tmp');
  fs.mkdirSync(realTmp, { recursive: true });
  fs.symlinkSync(realTmp, linkTmp);
  const symEnv = { TMPDIR: linkTmp };

  const listSym = fixture.run(['order-list'], symEnv);
  assert.equal(listSym.status, 0, listSym.stderr || listSym.stdout);
  assert.equal(parseOrderListOutput(listSym.stdout).length, 4);

  const peekSym = fixture.run(['order-peek', 'builder', 'antigravity'], symEnv);
  assert.equal(peekSym.status, 0, peekSym.stderr || peekSym.stdout);
  assert.match(peekSym.stdout, /=== ORDER_PEEK: 1 ===/);

  const peekTargetSym = fixture.run(['order-peek', 'builder', 'antigravity', '1'], symEnv);
  assert.equal(peekTargetSym.status, 0, peekTargetSym.stderr || peekTargetSym.stdout);
  assert.match(peekTargetSym.stdout, /=== ORDER_PEEK: 1 ===/);

  const fnSym = fixture.run(['factory-next'], { ...symEnv, HS_FACTORY: '1' });
  assert.equal(fnSym.status, 0, fnSym.stderr || fnSym.stdout);
  assert.match(fnSym.stdout, /=== FACTORY_ORDER: 1 ===/);

  const cancelBlocked = fixture.run(['order-cancel', '1', 'Owner confirmed cancel', '--replaced-by', '7'], symEnv);
  assert.notEqual(cancelBlocked.status, 0);
  assert.match(`${cancelBlocked.stdout}\n${cancelBlocked.stderr}`, /unfinished orders still depend on 1: #2\(NEW\) #3\(NEW\)/);

  const waitSym = fixture.run(['order-wait', 'builder', '1'], symEnv);
  assert.equal(waitSym.status, 0, waitSym.stderr || waitSym.stdout);
  assert.match(waitSym.stdout, /ORDER_AVAILABLE/);

  // 2. Trusted evaluator exiting 0 with NO output must fail closed on every caller (never cancel or report QUEUE_EMPTY).
  const woTipBefore = git(fixture.work, 'rev-parse', 'refs/remotes/origin/work-orders');
  const silentMod = 'export const x = 1;\n';
  fs.writeFileSync(path.join(fixture.work, 'packages/orders/index.mjs'), silentMod);
  git(fixture.work, 'add', 'packages/orders/index.mjs');
  git(fixture.work, 'commit', '-m', 'silent evaluator');
  git(fixture.work, 'push', 'origin', 'main');

  for (const [args, extraEnv] of [
    [['order-list'], {}],
    [['order-peek', 'builder', 'antigravity'], {}],
    [['order-peek', 'builder', 'antigravity', '1'], {}],
    [['order-next', 'builder', 'antigravity'], {}],
    [['order-wait', 'builder', '1'], {}],
    [['factory-next'], { HS_FACTORY: '1' }],
    [['order-cancel', '1', 'Owner confirmed cancel', '--replaced-by', '7'], {}],
  ]) {
    const res = fixture.run(args, extraEnv);
    assert.notEqual(res.status, 0, `silent evaluator must fail closed for ${args.join(' ')}`);
    assert.match(res.stderr, /ORDERS_EVALUATOR_UNAVAILABLE/, `missing explicit error for ${args.join(' ')}`);
    assert.doesNotMatch(res.stdout, /QUEUE_EMPTY|ORDER_NOT_FOUND|FACTORY_STOP|ORDER_CANCELLED|ORDER_AVAILABLE/);
  }
  assert.equal(git(fixture.work, 'rev-parse', 'refs/remotes/origin/work-orders'), woTipBefore, 'silent evaluator must not mutate ledger');

  // 3. Trusted evaluator emitting valid rows WITHOUT completion sentinel fails closed.
  const noSentinelMod = [
    'import fs from "node:fs";',
    `process.stdout.write("${'1'}\tNEW\t-\t\tCROSS\tOPEN\tOPEN\tOPEN\tOPEN\t-\t-\tvalid\tP1\tP1\tP1\tdeclared\t-\tNONE\tNONE\tNONE\t0\t1\t0\t1\t0\t1\t1\t-\t1\t0\\n");`,
  ].join('\n');
  fs.writeFileSync(path.join(fixture.work, 'packages/orders/index.mjs'), noSentinelMod);
  git(fixture.work, 'add', 'packages/orders/index.mjs');
  git(fixture.work, 'commit', '-m', 'missing sentinel evaluator');
  git(fixture.work, 'push', 'origin', 'main');
  const noSentRes = fixture.run(['order-list']);
  assert.notEqual(noSentRes.status, 0);
  assert.match(noSentRes.stderr, /ORDERS_EVALUATOR_UNAVAILABLE/);

  // 4. Trusted evaluator emitting wrong row count in sentinel fails closed.
  const badCountMod = [
    'const tipIdx = process.argv.indexOf("--tip");',
    'const tip = process.argv[tipIdx + 1];',
    'process.stdout.write(`1\tNEW\t-\t\tCROSS\tOPEN\tOPEN\tOPEN\tOPEN\t-\t-\tvalid\tP1\tP1\tP1\tdeclared\t-\tNONE\tNONE\tNONE\t0\t1\t0\t1\t0\t1\t1\t-\t1\t0\\n__AIWF_ORDERS_SNAP_OK:${tip}:2\\n`);',
  ].join('\n');
  fs.writeFileSync(path.join(fixture.work, 'packages/orders/index.mjs'), badCountMod);
  git(fixture.work, 'add', 'packages/orders/index.mjs');
  git(fixture.work, 'commit', '-m', 'wrong count evaluator');
  git(fixture.work, 'push', 'origin', 'main');
  const badCountRes = fixture.run(['order-list']);
  assert.notEqual(badCountRes.status, 0);
  assert.match(badCountRes.stderr, /ORDERS_EVALUATOR_UNAVAILABLE/);

  // 4b. Trusted evaluator emitting 29 columns with a matching sentinel fails closed ([11-N10]).
  const badColsMod = [
    'const tipIdx = process.argv.indexOf("--tip");',
    'const tip = process.argv[tipIdx + 1];',
    'process.stdout.write(`1\tNEW\t-\t\tCROSS\tOPEN\tOPEN\tOPEN\tOPEN\t-\t-\tvalid\tP1\tP1\tP1\tdeclared\t-\tNONE\tNONE\tNONE\t0\t1\t0\t1\t0\t1\t1\t-\t1\\n__AIWF_ORDERS_SNAP_OK:${tip}:1\\n`);',
  ].join('\n');
  fs.writeFileSync(path.join(fixture.work, 'packages/orders/index.mjs'), badColsMod);
  git(fixture.work, 'add', 'packages/orders/index.mjs');
  git(fixture.work, 'commit', '-m', '29 column evaluator');
  git(fixture.work, 'push', 'origin', 'main');
  const badColsRes = fixture.run(['order-list']);
  assert.notEqual(badColsRes.status, 0);
  assert.match(badColsRes.stderr, /ORDERS_EVALUATOR_UNAVAILABLE/);

  // 5. Trusted evaluator that throws exits non-zero.
  fs.writeFileSync(path.join(fixture.work, 'packages/orders/index.mjs'), 'throw new Error("BOOM_EVAL");\n');
  git(fixture.work, 'add', 'packages/orders/index.mjs');
  git(fixture.work, 'commit', '-m', 'throwing evaluator');
  git(fixture.work, 'push', 'origin', 'main');
  const throwRes = fixture.run(['order-list']);
  assert.notEqual(throwRes.status, 0);
  assert.match(throwRes.stderr, /BOOM_EVAL/);
});

test('tag, local branch, git-replace, and working-tree copies cannot shadow refs/remotes/origin/main ([11-R1-2], [11-N8])', (t) => {
  const orders = {
    '1': makeOrderMd('1', { priority: 'P1' }),
  };
  const fixture = createParityRepo(t, { orders });
  const baseOrdersContent = fs.readFileSync(path.join(fixture.work, 'packages/orders/index.mjs'), 'utf8');
  const baseCommit = git(fixture.work, 'rev-parse', 'HEAD');

  // Create candidate branch with stderr marker in packages/orders/index.mjs.
  git(fixture.work, 'checkout', '-b', 'feat/shadow-test');
  const poisonedContent = `process.stderr.write("CANDIDATE_SHADOW_RAN\\n");\n${baseOrdersContent}`;
  fs.writeFileSync(path.join(fixture.work, 'packages/orders/index.mjs'), poisonedContent);
  git(fixture.work, 'add', 'packages/orders/index.mjs');
  git(fixture.work, 'commit', '-m', 'candidate poisoned evaluator');
  const poisonedCommit = git(fixture.work, 'rev-parse', 'HEAD');

  // 1. Checked-out working tree differs from refs/remotes/origin/main -> remote base runs.
  const wtRes = fixture.run(['order-list']);
  assert.equal(wtRes.status, 0, wtRes.stderr || wtRes.stdout);
  assert.doesNotMatch(wtRes.stderr, /CANDIDATE_SHADOW_RAN/);

  // 2. Tag named origin/main pointing to candidate commit must NOT shadow refs/remotes/origin/main.
  git(fixture.work, 'tag', 'origin/main', poisonedCommit);
  const tagRes = fixture.run(['order-list']);
  assert.equal(tagRes.status, 0, tagRes.stderr || tagRes.stdout);
  assert.doesNotMatch(tagRes.stderr, /CANDIDATE_SHADOW_RAN/);
  git(fixture.work, 'tag', '-d', 'origin/main');

  // 3. Local branch named origin/main pointing to candidate commit must NOT shadow refs/remotes/origin/main.
  git(fixture.work, 'branch', 'origin/main', poisonedCommit);
  const branchRes = fixture.run(['order-list']);
  assert.equal(branchRes.status, 0, branchRes.stderr || branchRes.stdout);
  assert.doesNotMatch(branchRes.stderr, /CANDIDATE_SHADOW_RAN/);
  git(fixture.work, 'branch', '-D', 'origin/main');

  // 4. git replace ref on the base orders blob must be ignored due to GIT_NO_REPLACE_OBJECTS=1 ([11-N8]).
  git(fixture.work, 'checkout', 'main');
  assert.equal(git(fixture.work, 'rev-parse', 'HEAD'), baseCommit);
  const realBlob = git(fixture.work, 'rev-parse', 'refs/remotes/origin/main:packages/orders/index.mjs');
  const poisonedBlob = execFileSync('git', ['hash-object', '-w', '--stdin'], {
    cwd: fixture.work,
    input: poisonedContent,
    encoding: 'utf8',
  }).trim();
  git(fixture.work, 'replace', realBlob, poisonedBlob);
  const replaceRes = fixture.run(['order-list']);
  assert.equal(replaceRes.status, 0, replaceRes.stderr || replaceRes.stdout);
  assert.doesNotMatch(replaceRes.stderr, /CANDIDATE_SHADOW_RAN/);
  git(fixture.work, 'replace', '-d', realBlob);
});

for (const objectFormat of ['sha1', 'sha256']) {
  test(`empty ledger prints no phantom order row (${objectFormat}) ([11-R1-3])`, (t) => {
    const fixture = createParityRepo(t, { objectFormat, orders: {} });
    const listRes = fixture.run(['order-list']);
    assert.equal(listRes.status, 0, listRes.stderr || listRes.stdout);
    assert.equal(
      listRes.stdout,
      [
        '=== GLOBAL_ORDER (active sorted by effective priority, then natural ID) ===',
        'BUILDER_CLAIMABLE_ORDER: NONE',
        'REVIEWER_CLAIMABLE_ORDER: NONE',
        'BUILDER_ELIGIBLE_FOR_antigravity: NONE',
        'REVIEWER_ELIGIBLE_FOR_antigravity: NONE',
        '',
      ].join('\n'),
    );

    const peekRes = fixture.run(['order-peek', 'builder', 'antigravity']);
    assert.equal(peekRes.status, 0, peekRes.stderr || peekRes.stdout);
    assert.match(peekRes.stdout, /QUEUE_EMPTY/);

    const peekMissing = fixture.run(['order-peek', 'builder', 'antigravity', '1']);
    assert.equal(peekMissing.status, 2);
    assert.match(peekMissing.stdout, /ORDER_NOT_FOUND/);
  });
}

test('stray #5.md is skipped, malformed ORDER:START sets unknown for builder and reviewer, and reviewer independence holds ([11-N2], [11-N3], [11-N11])', () => {
  const tip = 'a'.repeat(40);
  const claim = 'b'.repeat(40);
  const stream = [
    'ID\t#5',
    'ID\t1',
    'ID\t2',
    'ID\t3',
    `${tip}:orders/#5.md:PRIORITY: P0`,
    `${tip}:orders/1.md:PRIORITY: P1`,
    `${tip}:orders/1.md:WORKFLOW: CROSS`,
    `${tip}:orders/2.md:PRIORITY: P2`,
    `${tip}:orders/2.md:WORKFLOW: CROSS`,
    `${tip}:orders/3.md:PRIORITY: P2`,
    `${tip}:orders/3.md:WORKFLOW: CROSS`,
    `LOG\t${claim} [ORDER:START] 1 role=builder garbage-token claim=${claim}`,
    `LOG\t${claim} [ORDER:START] 2 role=builder agent=antigravity claim=${claim}`,
    `LOG\t${claim} [ORDER:CLAIM] 2 agent=antigravity pending`,
    `LOG\t${claim} [ORDER:START] 3 role=reviewer garbage-token claim=${claim}`,
  ].join('\n');

  const rows = evaluateSnapshotStream(stream, { tip, agent: 'antigravity' });
  assert.deepEqual(rows.map((r) => r.id), ['1', '2', '3']);

  // Malformed [ORDER:START] keeps owner=unknown, status=STARTED, and blocks role eligibility.
  const r1 = rows.find((r) => r.id === '1');
  assert.equal(r1.bOut, 'unknown');
  assert.equal(r1.bStatus, 'STARTED');
  assert.equal(r1.bAssigned, false);
  assert.equal(r1.rAssigned, false);

  // Malformed reviewer [ORDER:START] keeps reviewer owner=unknown, status=STARTED, and blocks reviewer assignment.
  const r3 = rows.find((r) => r.id === '3');
  assert.equal(r3.rOut, 'unknown');
  assert.equal(r3.rStatus, 'STARTED');
  assert.equal(r3.rAssigned, false);
  assert.equal(r3.rGlobalElig, false);

  // Reviewer independence: antigravity built order 2, so antigravity cannot review order 2,
  // while an independent reviewer (claude) remains eligible.
  const r2 = rows.find((r) => r.id === '2');
  assert.equal(r2.bOut, 'antigravity');
  assert.equal(r2.rOut, 'OPEN');
  assert.equal(r2.rGlobalElig, true);
  assert.equal(r2.rAssigned, false);
  assert.equal(r2.rRoleElig, false);

  const peerRows = evaluateSnapshotStream(stream, { tip, agent: 'claude' });
  const r2Peer = peerRows.find((r) => r.id === '2');
  assert.equal(r2Peer.rAssigned, true);
  assert.equal(r2Peer.rRoleElig, true);
});
