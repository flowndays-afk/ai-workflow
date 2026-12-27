#!/usr/bin/env node
// Idempotently creates canonical collaboration PR/Issue labels via GitHub REST API.
// Preserves the configured dashboard label if it already exists. Zero external dependencies, GraphQL-free.

import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { loadConfig, mergeConfig } from './config-loader.mjs';

/** @type {ReadonlyArray<{ name: string; color: string; description: string; preserveIfExists?: boolean }>} */
export const DEFAULT_COLLAB_LABELS = Object.freeze([
  // Dashboard label (preserved without overwriting if already configured)
  { name: 'order-dashboard', color: '0E5A8A', description: 'Pinned work-order status dashboard', preserveIfExists: true },
  // Lane & micro-batch labels
  { name: 'lane/S', color: 'BFDADC', description: 'Small low-risk lane' },
  { name: 'lane/M', color: '5319E7', description: 'Standard feature lane' },
  { name: 'lane/L', color: '0052CC', description: 'Large or cross-module lane' },
  { name: 'type/batch-wo', color: 'C2E0C6', description: 'Bundled S-lane micro-batch work orders' },
  // Isolation & gate state labels
  { name: 'blocked/decision', color: 'D93F0B', description: 'Blocked pending explicit decision' },
  { name: 'blocked/stalled', color: 'B60205', description: 'Circuit-broken after repeated stall or rework' },
  { name: 'merge/human-approval', color: 'FBCA04', description: 'Protected path or redline requiring human merge' },
  // Review & self-review lens labels
  { name: 'lens/domain-compliance', color: '1D76DB', description: 'Domain compliance lens checked (project rules, copy, privacy)' },
  { name: 'lens/contract-regression', color: '006B75', description: 'Contract and counterexample regression lens checked' },
  { name: 'review/self-reviewed', color: 'D4C5F9', description: 'Single-client self-review awaiting cross-client audit' },
  { name: 'review/bypass-authorized', color: 'F9D0C4', description: 'Owner-authorized review bypass (gates still required)' },
  // Gate reminder labels
  { name: 'gate/protected-path', color: 'E99695', description: 'Touches protected paths (human merge only)' },
  { name: 'gate/redline-privacy', color: 'B60205', description: 'Touches privacy or data-handling boundary' },
  { name: 'gate/redline-billing-auth', color: 'B60205', description: 'Touches billing, entitlements, quota, or auth boundary' },
]);

/**
 * Build canonical label definitions honoring config.dashboard.label when customized.
 * @param {Record<string, any> | null} [config]
 */
export function buildCollabLabels(config = null) {
  const cfg = config ?? mergeConfig({});
  const dashboardLabel = cfg.dashboard?.label || 'order-dashboard';
  return DEFAULT_COLLAB_LABELS.map((label) => (
    label.name === 'order-dashboard'
      ? { ...label, name: dashboardLabel }
      : { ...label }
  ));
}

/**
 * Parse `owner/repo` from a GitHub git remote URL.
 * @param {string} remoteUrl
 * @returns {string | null}
 */
export function parseRepoSlug(remoteUrl) {
  const m = String(remoteUrl ?? '').trim().match(/github\.com[:/]([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+?)(?:\.git)?\/?$/i);
  return m ? (m[1] ?? null) : null;
}

/**
 * Detect repository slug from config.project.repo or git origin.
 * @param {{ cwd?: string; config?: Record<string, any> | null }} [options]
 * @returns {string}
 */
export function detectRepo({ cwd = process.cwd(), config = null } = {}) {
  const configured = String(config?.project?.repo ?? '').trim();
  if (configured && /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(configured)) {
    return configured;
  }
  if (configured) {
    const parsedConfigured = parseRepoSlug(configured);
    if (parsedConfigured) return parsedConfigured;
  }
  try {
    const url = execFileSync('git', ['remote', 'get-url', 'origin'], { cwd, encoding: 'utf8' }).trim();
    const parsed = parseRepoSlug(url);
    if (parsed) return parsed;
  } catch {
    // Error handled below.
  }
  throw new Error('Could not determine repository slug; pass --repo owner/name or set project.repo in config');
}

function runGhApi(args) {
  return execFileSync('gh', ['api', ...args], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

/**
 * Idempotently ensure all canonical labels exist in `repo`.
 * @param {{
 *   repo: string;
 *   dryRun?: boolean;
 *   ghApi?: (args: string[]) => string;
 *   labels?: ReadonlyArray<{ name: string; color: string; description: string; preserveIfExists?: boolean }>;
 * }} options
 * @returns {{ created: string[]; updated: string[]; unchanged: string[]; skipped: string[] }}
 */
export function setupLabels({ repo, dryRun = false, ghApi = runGhApi, labels = DEFAULT_COLLAB_LABELS }) {
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo)) {
    throw new Error(`Invalid repository slug: ${repo}`);
  }
  /** @type {{ created: string[]; updated: string[]; unchanged: string[]; skipped: string[] }} */
  const result = { created: [], updated: [], unchanged: [], skipped: [] };

  if (dryRun) {
    for (const label of labels) {
      result.skipped.push(label.name);
    }
    return result;
  }

  /** @type {Map<string, { name: string; color: string; description: string }>} */
  const existing = new Map();
  for (let page = 1; page <= 10; page += 1) {
    const raw = ghApi([`repos/${repo}/labels?per_page=100&page=${page}`]);
    const list = JSON.parse(raw || '[]');
    if (!Array.isArray(list) || list.length === 0) break;
    for (const item of list) {
      if (item && typeof item.name === 'string') {
        existing.set(item.name, {
          name: item.name,
          color: String(item.color ?? '').toLowerCase(),
          description: String(item.description ?? ''),
        });
      }
    }
    if (list.length < 100) break;
  }

  for (const label of labels) {
    const cur = existing.get(label.name);
    if (!cur) {
      ghApi([
        '--method', 'POST',
        `repos/${repo}/labels`,
        '-f', `name=${label.name}`,
        '-f', `color=${label.color}`,
        '-f', `description=${label.description}`,
      ]);
      result.created.push(label.name);
      continue;
    }
    if (label.preserveIfExists) {
      result.unchanged.push(label.name);
      continue;
    }
    if (cur.color === label.color.toLowerCase() && cur.description === label.description) {
      result.unchanged.push(label.name);
      continue;
    }
    ghApi([
      '--method', 'PATCH',
      `repos/${repo}/labels/${encodeURIComponent(label.name)}`,
      '-f', `color=${label.color}`,
      '-f', `description=${label.description}`,
    ]);
    result.updated.push(label.name);
  }

  return result;
}

/**
 * Parse CLI flags for setup-labels.mjs.
 * @param {string[]} argv
 */
export function parseCliArgs(argv) {
  let repo = '';
  let dryRun = false;
  let cwd = process.cwd();
  let configPath = null;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--dry-run') {
      dryRun = true;
    } else if (arg === '--repo' && argv[i + 1]) {
      repo = argv[i + 1] ?? '';
      i += 1;
    } else if (arg === '--cwd' && argv[i + 1]) {
      cwd = argv[i + 1] ?? cwd;
      i += 1;
    } else if (arg === '--config' && argv[i + 1]) {
      configPath = argv[i + 1] ?? null;
      i += 1;
    } else {
      throw new Error(`Unknown option: ${arg}`);
    }
  }
  return { repo, dryRun, cwd, configPath };
}

const isEntrypoint = process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isEntrypoint) {
  const { repo: rawRepo, dryRun, cwd, configPath } = parseCliArgs(process.argv.slice(2));
  let config = mergeConfig({});
  try {
    config = loadConfig({ cwd, configPath });
  } catch (err) {
    if (configPath) throw err;
  }
  const repo = rawRepo || detectRepo({ cwd, config });
  const labels = buildCollabLabels(config);
  const summary = setupLabels({ repo, dryRun, labels });
  if (dryRun) {
    console.log(`DRY_RUN repo=${repo} labels=${labels.map((l) => l.name).join(',')}`);
  } else {
    console.log(
      `LABELS_SYNCED repo=${repo} created=${summary.created.length} updated=${summary.updated.length} unchanged=${summary.unchanged.length}`,
    );
  }
}
