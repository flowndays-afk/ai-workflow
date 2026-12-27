import assert from 'node:assert/strict';
import test from 'node:test';
import {
  DEFAULT_COLLAB_LABELS,
  buildCollabLabels,
  detectRepo,
  parseRepoSlug,
  setupLabels,
} from '../core/setup-labels.mjs';
import { mergeConfig } from '../core/config-loader.mjs';

test('parseRepoSlug and detectRepo parse GitHub remotes and config.project.repo', () => {
  assert.equal(parseRepoSlug('https://github.com/acme/demo.git'), 'acme/demo');
  assert.equal(parseRepoSlug('git@github.com:acme/demo.git'), 'acme/demo');
  assert.equal(parseRepoSlug('https://gitlab.com/acme/demo.git'), null);

  const cfg = mergeConfig({ schemaVersion: 1, project: { repo: 'acme/from-cfg' } });
  assert.equal(detectRepo({ config: cfg }), 'acme/from-cfg');
});

test('buildCollabLabels honors custom dashboard.label', () => {
  const cfg = mergeConfig({ schemaVersion: 1, dashboard: { label: 'custom-board' } });
  const labels = buildCollabLabels(cfg);
  assert.equal(labels[0].name, 'custom-board');
  assert.equal(labels[0].preserveIfExists, true);
  assert.equal(labels.length, DEFAULT_COLLAB_LABELS.length);
});

test('setupLabels is idempotent across dry-run, create, preserveIfExists, update, and unchanged', () => {
  const labels = [
    { name: 'order-dashboard', color: '0E5A8A', description: 'Pinned board', preserveIfExists: true },
    { name: 'lane/S', color: 'BFDADC', description: 'Small lane' },
    { name: 'lane/M', color: '5319E7', description: 'Medium lane' },
    { name: 'lane/L', color: '0052CC', description: 'Large lane' },
  ];

  const dry = setupLabels({ repo: 'acme/demo', dryRun: true, labels });
  assert.deepEqual(dry.skipped, ['order-dashboard', 'lane/S', 'lane/M', 'lane/L']);
  assert.equal(dry.created.length, 0);

  const calls = [];
  const ghApi = (args) => {
    calls.push(args);
    if (args[0].startsWith('repos/acme/demo/labels?')) {
      return JSON.stringify([
        { name: 'order-dashboard', color: '111111', description: 'Custom user desc' },
        { name: 'lane/S', color: 'bfdadc', description: 'Small lane' },
        { name: 'lane/M', color: '000000', description: 'Old desc' },
      ]);
    }
    return '{}';
  };
  const res = setupLabels({ repo: 'acme/demo', ghApi, labels });
  assert.deepEqual(res.created, ['lane/L']);
  assert.deepEqual(res.updated, ['lane/M']);
  assert.deepEqual(res.unchanged, ['order-dashboard', 'lane/S']);
  assert.ok(calls.some((c) => c.includes('POST') && c.includes('name=lane/L')));
  assert.ok(calls.some((c) => c.includes('PATCH') && c.some((a) => a.endsWith('lane%2FM'))));
  assert.ok(!calls.some((c) => c.includes('PATCH') && c.some((a) => a.endsWith('order-dashboard'))));

  assert.throws(() => setupLabels({ repo: 'not a slug', ghApi }), /Invalid repository slug/);
});
