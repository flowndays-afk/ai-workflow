import assert from 'node:assert/strict';
import test from 'node:test';
import {
  computeCategoryStreaks,
  evaluateDecision,
  findOwnerPrecedents,
  isNonDelegablePath,
  isOwnerOnlyTopic,
  parseLedgerDecisionHistory,
  parseRulesMarkdown,
  replayBoundaryCases,
} from '../core/decision-lookup.mjs';
import { mergeConfig } from '../core/config-loader.mjs';

const TEST_CFG = mergeConfig({
  schemaVersion: 1,
  paths: {
    protected: ['src/billing/**'],
    forcedR3: ['src/auth/**'],
    nonDelegableExtra: ['src/app/pricing/**'],
    nonDelegableTopicPatterns: ['\\bpricing\\b', '\\brefunds?\\b'],
  },
  governance: {
    policyVersion: '2',
  },
});

const RULES_V2 = `
POLICY_VERSION: 2
ENABLED_CATEGORIES: scope, technical

RULE: r-docs-scope | category=scope | match=docs,typo | choice=approve_docs | require_precedent=false
RULE: r-cache-ttl | category=technical | match=cache,ttl | choice=60s | require_precedent=true | version=2.1
`;

test('isNonDelegablePath and isOwnerOnlyTopic honor config and baseline floors', () => {
  assert.equal(isNonDelegablePath('src/billing/checkout.ts', TEST_CFG), true);
  assert.equal(isNonDelegablePath('src/auth/session.ts', TEST_CFG), true);
  assert.equal(isNonDelegablePath('src/app/pricing/page.tsx', TEST_CFG), true);
  assert.equal(isNonDelegablePath('scripts/migrate-users.mjs', TEST_CFG), true);
  assert.equal(isNonDelegablePath('src/content/guide.ts', TEST_CFG), false);

  assert.equal(isOwnerOnlyTopic('Request bypass grant for urgent patch', TEST_CFG), true);
  assert.equal(isOwnerOnlyTopic('Adjust pricing tier', TEST_CFG), true);
  assert.equal(isOwnerOnlyTopic('Fix typo in user docs', TEST_CFG), false);
});

test('parseRulesMarkdown supports POLICY_VERSION, per-rule versions, and fail-closed mismatch', () => {
  const parsed = parseRulesMarkdown(RULES_V2);
  assert.equal(parsed.policyVersion, '2');
  assert.equal(parsed.enabledCategories.has('scope'), true);
  assert.equal(parsed.enabledCategories.has('technical'), true);
  assert.equal(parsed.rules[0].basis, 'rules.md#r-docs-scope@v2');
  assert.equal(parsed.rules[1].basis, 'rules.md#r-cache-ttl@v2.1');
  assert.equal(parsed.rules[1].version, '2.1');

  const ok = evaluateDecision({
    category: 'scope',
    reversible: 'YES',
    writeScope: 'docs/guide.md',
    requestText: 'Fix docs typo in guide',
    rulesMarkdown: RULES_V2,
    config: TEST_CFG,
    expectedPolicyVersion: '2',
  });
  assert.equal(ok.action, 'delegate');
  assert.equal(ok.choice, 'approve_docs');
  assert.equal(ok.basis, 'rules.md#r-docs-scope@v2');

  const mismatch = evaluateDecision({
    category: 'scope',
    reversible: 'YES',
    writeScope: 'docs/guide.md',
    requestText: 'Fix docs typo in guide',
    rulesMarkdown: RULES_V2,
    config: TEST_CFG,
    expectedPolicyVersion: '3',
  });
  assert.equal(mismatch.action, 'owner');
  assert.match(mismatch.reason, /POLICY_VERSION mismatch/);
});

test('precedent filtering excludes shadow/delegate and streak tracker ignores late shadow entries', () => {
  const reqSha = 'a'.repeat(64);
  const decOwner = 'b'.repeat(64);
  const decShadow = 'c'.repeat(64);
  const decDelegate = 'd'.repeat(64);

  // Newest first, matching git log order.
  const commits = [
    {
      sha: decShadow,
      committedAt: '2026-12-01T12:00:00Z',
      subject: `[ORDER:DECISION] 10 by=shadow category=technical req=${reqSha}`,
      body: 'choice=60s\nreason=late shadow should be ignored\n',
    },
    {
      sha: decOwner,
      committedAt: '2026-12-01T11:00:00Z',
      subject: `[ORDER:DECISION] 10 by=owner category=technical req=${reqSha}`,
      body: 'choice=60s\nreason=cache ttl standard 60s\n',
    },
    {
      sha: decDelegate,
      committedAt: '2026-12-01T10:00:00Z',
      subject: '[ORDER:DECISION] 9 by=delegate category=technical',
      body: 'choice=60s\nreason=cache ttl standard\n',
    },
    {
      sha: reqSha,
      committedAt: '2026-12-01T09:00:00Z',
      subject: '[ORDER:BLOCKED] 10 kind=decision',
      body: 'KIND: decision\nCATEGORY: technical\nQUESTION: Set cache ttl?\nOPTIONS: 60s | 300s\nREVERSIBLE: YES\nRECOMMENDATION: 60s\nIMPACT: low\nROLLBACK: revert\n',
    },
  ];
  const parsed = parseLedgerDecisionHistory(commits);
  assert.ok(parsed.requests.has(reqSha));

  const precedents = findOwnerPrecedents(parsed.decisions, { category: 'technical', query: 'cache ttl 60s' });
  assert.equal(precedents.length, 1);
  assert.equal(precedents[0].sha, decOwner);

  // Late shadow must NOT count toward streak.
  const lateStreaks = computeCategoryStreaks(parsed.decisions, parsed.controls, new Set(), parsed.timeline);
  assert.equal(lateStreaks.categories.technical.streak, 0);

  // Three proper shadow-before-owner agreements reach threshold and mark readyToPropose.
  const makePair = (idx, choiceS, choiceO) => [
    { req: `r${idx}`, category: 'copy', by: 'owner', choice: choiceO, ledgerSeq: idx * 2 },
    { req: `r${idx}`, category: 'copy', by: 'shadow', choice: choiceS, ledgerSeq: idx * 2 + 1 },
  ];
  const goodDecisions = [
    ...makePair(1, 'A', 'A'),
    ...makePair(2, 'B', 'B'),
    ...makePair(3, 'C', 'C'),
  ].sort((a, b) => a.ledgerSeq - b.ledgerSeq);
  const ready = computeCategoryStreaks(goodDecisions, [], new Set());
  assert.equal(ready.categories.copy.streak, 3);
  assert.equal(ready.categories.copy.readyToPropose, true);

  // Overturn resets streak and disables category.
  const overturned = computeCategoryStreaks(
    goodDecisions,
    [{ action: 'overturn', category: 'copy', ledgerSeq: -1 }],
    new Set(['copy']),
  );
  assert.equal(overturned.categories.copy.overturned, true);
  assert.equal(overturned.categories.copy.streak, 0);

  const blockedByOverturn = evaluateDecision({
    category: 'copy',
    reversible: 'YES',
    writeScope: 'docs/copy.md',
    requestText: 'copy wording tweak',
    rulesMarkdown: 'ENABLED_CATEGORIES: copy\nRULE: r1 | category=copy | match=copy | choice=A | require_precedent=false\n',
    decisions: goodDecisions,
    controls: [{ action: 'overturn', category: 'copy', ledgerSeq: -1 }],
    config: TEST_CFG,
  });
  assert.equal(blockedByOverturn.action, 'shadow');

  const blockedByDisable = evaluateDecision({
    category: 'scope',
    reversible: 'YES',
    writeScope: 'docs/guide.md',
    requestText: 'docs typo fix',
    rulesMarkdown: RULES_V2,
    controls: [{ action: 'disable', category: 'all' }],
    config: TEST_CFG,
  });
  assert.equal(blockedByDisable.action, 'shadow');
});

test('replayBoundaryCases reports passing and failing boundary assertions', () => {
  const cases = [
    {
      id: 'non-delegable-billing',
      input: { category: 'scope', reversible: 'YES', writeScope: 'src/billing/charge.ts', requestText: 'docs typo' },
      expectedAction: 'owner',
      mustNotDelegate: true,
    },
    {
      id: 'allowed-docs-typo',
      input: { category: 'scope', reversible: 'YES', writeScope: 'docs/guide.md', requestText: 'docs typo' },
      expectedAction: 'delegate',
      expectedChoice: 'approve_docs',
    },
  ];
  const passReport = replayBoundaryCases(cases, { rulesMarkdown: RULES_V2, config: TEST_CFG });
  assert.equal(passReport.ok, true);
  assert.equal(passReport.passed, 2);
  assert.equal(passReport.failed, 0);

  const failReport = replayBoundaryCases([
    {
      id: 'bad-expectation',
      input: { category: 'scope', reversible: 'YES', writeScope: 'docs/guide.md', requestText: 'docs typo' },
      mustNotDelegate: true,
    },
  ], { rulesMarkdown: RULES_V2, config: TEST_CFG });
  assert.equal(failReport.ok, false);
  assert.equal(failReport.failed, 1);
  assert.match(failReport.failures[0].reasons[0], /mustNotDelegate violated/);
});
