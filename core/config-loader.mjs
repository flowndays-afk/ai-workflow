#!/usr/bin/env node
// Zero-dependency configuration loader and path/scope/topic policy engine.
// Security invariant: when --git-ref / gitRef is specified, config is read
// strictly from Git objects (never from the working tree) and fails closed on
// invalid refs, symlinks, malformed JSON, or schema validation errors.

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

export const CONFIG_DEFAULT_RELPATH = '.collab/config.json';
export const CONFIG_CANDIDATE_RELPATHS = Object.freeze([
  'workflow.config.json',
  '.collab/config.json',
]);

/** Non-removable security floor always unioned into paths.protected. */
export const BASE_PROTECTED_PATHS = Object.freeze([
  '**/AGENTS.md',
  '**/CLAUDE.md',
  '**/GEMINI.md',
  '.agents',
  '.agents/**',
  '.claude',
  '.claude/**',
  '.collab',
  '.collab/**',
  'workflow.config.json',
  '.github',
  '.github/**',
  'ops/agent-skills',
  'ops/agent-skills/**',
  'scripts/verify-local-ci.sh',
  'scripts/collab',
  'scripts/collab/**',
  '.env',
  '.env.*',
  '**/*.pem',
  '**/*.key',
  '**/.npmrc',
  '**/.gitattributes',
  '.gitmodules',
  '**/.mcp.json',
]);

function deepFreeze(value) {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const key of Object.keys(value)) {
      deepFreeze(value[key]);
    }
  }
  return value;
}

export const DEFAULT_CONFIG = deepFreeze({
  schemaVersion: 1,
  project: {
    name: 'my-project',
    repo: '',
    timezone: 'UTC',
    owner: '',
  },
  branches: {
    default: 'main',
    release: null,
    orders: 'work-orders',
    planIds: 'plan-ids',
  },
  agents: {
    allowed: ['claude', 'codex', 'antigravity'],
    models: {
      standard: 'STANDARD',
      advanced: 'ADVANCED',
    },
  },
  schedule: {
    dayStartHour: 9,
    dayEndHour: 1,
    staleMinutes: 30,
  },
  paths: {
    protected: [...BASE_PROTECTED_PATHS],
    trustRoot: [],
    forcedR3: [],
    failClosedPrefixes: [],
    ordinaryAllowlist: [],
    nonDelegableExtra: [],
    nonDelegableTopicPatterns: [],
    globalInputs: [
      'ops/agent-skills/**',
      'skills/**',
      'tests/skills/**',
    ],
    reportScripts: [],
    docsOnly: [
      'README.md',
      'docs/**/*.md',
      'docs/**/*.txt',
      '.gitignore',
      '.editorconfig',
    ],
    broadScopeDirs: [
      'src',
      'src/**',
      'scripts',
      'scripts/**',
      'tests',
      'tests/**',
      'ops',
      'ops/**',
      'ops/agent-skills',
      'ops/agent-skills/**',
      '.agents',
      '.claude',
      '.collab',
      '.github',
      'skills',
    ],
  },
  ci: {
    mode: 'local',
    localGateCommand: null,
    affectedCommand: null,
    buildCommand: null,
    lockfilePath: null,
    installedLockfilePath: null,
    envCleanAllowlist: ['PATH', 'HOME', 'TMPDIR', 'LANG', 'LC_ALL'],
  },
  policy: {
    legacyMergeCutoffId: 0,
    fixedP0Ids: [],
    newPriorityRuleMinId: 1,
    decisionBasisPatterns: [],
    requireDeployNo: true,
    maxRounds: 3,
    maxStackedChain: 3,
    maxUnbackfilledSelfReviewR3: 5,
    promotionStreakThreshold: 3,
  },
  features: {
    factories: false,
    stackedPrs: false,
    decisionAgent: false,
    dashboard: false,
    selfReviewFallback: false,
    singleVendorR3Preauthorized: false,
    bypassGrants: false,
    minorFixAfterPass: true,
    reviewCarryover: true,
    batchWorkOrders: false,
  },
  dashboard: {
    enabled: false,
    label: 'order-dashboard',
    marker: '<!-- ai-workflow-order-dashboard -->',
    alertKeysPrefix: '<!-- ai-workflow-alert-keys:',
    title: '[Dashboard] Active Work Orders',
    trustedAssociations: ['OWNER', 'MEMBER', 'COLLABORATOR'],
  },
  skills: {
    sourceRoot: 'ops/agent-skills',
    generatedTargets: ['.agents/skills', '.claude/skills'],
    forbidRepoSymlinks: true,
    lenses: [],
    domains: [],
  },
  models: {
    defaultTopology: 'cross-vendor',
    profiles: {},
  },
  governance: {
    policyVersion: '1',
    rulesPath: 'ops/agent-skills/core/decision-agent/references/rules.md',
    replayIntervalOrders: 20,
  },
  state: {
    backend: 'git-ledger',
    sqlitePath: null,
  },
  e2e: {
    command: null,
    browser: null,
    timeoutSeconds: 300,
  },
});

const TOP_LEVEL_KEYS = new Set([
  '$schema',
  'schemaVersion',
  'project',
  'branches',
  'agents',
  'schedule',
  'paths',
  'ci',
  'policy',
  'features',
  'dashboard',
  'skills',
  'models',
  'governance',
  'state',
  'e2e',
]);

const SECTION_ALLOWED_KEYS = {
  project: new Set(['name', 'repo', 'timezone', 'owner']),
  branches: new Set(['default', 'release', 'orders', 'planIds']),
  agents: new Set(['allowed', 'models']),
  schedule: new Set(['dayStartHour', 'dayEndHour', 'staleMinutes']),
  paths: new Set([
    'protected',
    'trustRoot',
    'forcedR3',
    'failClosedPrefixes',
    'ordinaryAllowlist',
    'nonDelegableExtra',
    'nonDelegableTopicPatterns',
    'globalInputs',
    'reportScripts',
    'docsOnly',
    'broadScopeDirs',
  ]),
  ci: new Set([
    'mode',
    'localGateCommand',
    'affectedCommand',
    'buildCommand',
    'lockfilePath',
    'installedLockfilePath',
    'envCleanAllowlist',
  ]),
  policy: new Set([
    'legacyMergeCutoffId',
    'fixedP0Ids',
    'newPriorityRuleMinId',
    'decisionBasisPatterns',
    'requireDeployNo',
    'maxRounds',
    'maxStackedChain',
    'maxUnbackfilledSelfReviewR3',
    'promotionStreakThreshold',
  ]),
  features: new Set([
    'factories',
    'stackedPrs',
    'decisionAgent',
    'dashboard',
    'selfReviewFallback',
    'singleVendorR3Preauthorized',
    'bypassGrants',
    'minorFixAfterPass',
    'reviewCarryover',
    'batchWorkOrders',
  ]),
  dashboard: new Set([
    'enabled',
    'label',
    'marker',
    'alertKeysPrefix',
    'title',
    'trustedAssociations',
  ]),
  skills: new Set([
    'sourceRoot',
    'generatedTargets',
    'forbidRepoSymlinks',
    'lenses',
    'domains',
  ]),
  models: new Set(['defaultTopology', 'profiles']),
  governance: new Set(['policyVersion', 'rulesPath', 'replayIntervalOrders']),
  state: new Set(['backend', 'sqlitePath']),
  e2e: new Set(['command', 'browser', 'timeoutSeconds']),
};

/**
 * Normalize a repository-relative path or glob pattern.
 * Converts backslashes, trims whitespace, strips leading "./" and trailing "/".
 * Preserves a leading "/" so callers validating auto-scope can reject absolute paths.
 */
export function normalizePath(rawPath) {
  if (rawPath === null || rawPath === undefined) return '';
  let p = String(rawPath).replace(/\\/g, '/').trim();
  if (!p) return '';
  while (p.startsWith('./')) p = p.slice(2);
  while (p.length > 1 && p.endsWith('/')) p = p.slice(0, -1);
  return p;
}

/**
 * Convert a POSIX glob pattern supporting "**\/", "**", "*", and "?"
 * into an anchored RegExp with all regex metacharacters safely escaped.
 */
export function globToRegExp(pattern) {
  const g = normalizePath(pattern);
  let re = '^';
  for (let i = 0; i < g.length; i += 1) {
    const ch = g[i];
    if (ch === '*') {
      if (g[i + 1] === '*') {
        if (g[i + 2] === '/') {
          re += '(?:.+/)?';
          i += 2;
        } else {
          re += '.*';
          i += 1;
        }
      } else {
        re += '[^/]*';
      }
    } else if (ch === '?') {
      re += '[^/]';
    } else if ('.+()[]{}^$|\\'.includes(ch)) {
      re += `\\${ch}`;
    } else {
      re += ch;
    }
  }
  return new RegExp(`${re}$`);
}

function getSpecPattern(spec) {
  return typeof spec === 'string' ? spec : spec.pattern;
}

/**
 * Generate representative concrete sample paths for a glob string or { pattern, sample } object.
 */
export function canonicalSamplesForGlob(spec) {
  const samples = new Set();
  const rawPattern = getSpecPattern(spec);
  const pat = normalizePath(rawPattern);
  if (typeof spec === 'object' && spec !== null && typeof spec.sample === 'string') {
    const explicit = normalizePath(spec.sample);
    if (explicit) samples.add(explicit);
  }
  if (!pat) return [...samples];

  if (!pat.includes('*') && !pat.includes('?')) {
    samples.add(pat);
    return [...samples];
  }

  if (pat.endsWith('/**') && pat.length > 3) {
    const dir = pat.slice(0, -3);
    if (dir && !dir.includes('*') && !dir.includes('?')) {
      samples.add(dir);
    }
  }

  const slashStarVariants = pat.includes('**/')
    ? [pat.replaceAll('**/', ''), pat.replaceAll('**/', 'a/')]
    : [pat];

  for (const variant of slashStarVariants) {
    const doubleStarVariants = variant.includes('**')
      ? [variant.replaceAll('**', 'sample'), variant.replaceAll('**', 'a/sample')]
      : [variant];
    for (const dsv of doubleStarVariants) {
      const concrete = dsv.replaceAll('*', 'sample').replaceAll('?', 'x');
      const normalized = normalizePath(concrete);
      if (normalized) samples.add(normalized);
    }
  }

  return [...samples];
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function checkUnknownKeys(obj, allowed, prefix, errors) {
  for (const key of Object.keys(obj)) {
    if (!allowed.has(key)) {
      errors.push(`${prefix}${key}: unknown key`);
    }
  }
}

function checkString(value, field, errors, { nonEmpty = false, allowNull = false } = {}) {
  if (value === null && allowNull) return;
  if (typeof value !== 'string') {
    errors.push(`${field}: expected string${allowNull ? ' or null' : ''}`);
    return;
  }
  if (nonEmpty && value.length === 0) {
    errors.push(`${field}: must be non-empty`);
  }
}

function checkBoolean(value, field, errors) {
  if (typeof value !== 'boolean') {
    errors.push(`${field}: expected boolean`);
  }
}

function checkInteger(value, field, errors, { min = 0, max = Number.MAX_SAFE_INTEGER } = {}) {
  if (!Number.isInteger(value) || value < min || value > max) {
    errors.push(`${field}: expected integer in [${min}, ${max}]`);
  }
}

function checkStringArray(value, field, errors, { minItems = 0, validateRegex = false } = {}) {
  if (!Array.isArray(value)) {
    errors.push(`${field}: expected array of strings`);
    return;
  }
  if (value.length < minItems) {
    errors.push(`${field}: expected at least ${minItems} item(s)`);
  }
  for (let i = 0; i < value.length; i += 1) {
    const item = value[i];
    if (typeof item !== 'string' || item.length === 0) {
      errors.push(`${field}[${i}]: expected non-empty string`);
      continue;
    }
    if (validateRegex) {
      try {
        // Validate syntax without storing compiled instance here.
        new RegExp(item, 'i');
      } catch (err) {
        errors.push(`${field}[${i}]: invalid regex (${err.message})`);
      }
    }
  }
}

function checkGlobSpecArray(value, field, errors) {
  if (!Array.isArray(value)) {
    errors.push(`${field}: expected array of glob strings or { pattern, sample } objects`);
    return;
  }
  for (let i = 0; i < value.length; i += 1) {
    const item = value[i];
    if (typeof item === 'string') {
      if (item.length === 0) {
        errors.push(`${field}[${i}]: expected non-empty string`);
      }
      continue;
    }
    if (isPlainObject(item)) {
      const allowed = new Set(['pattern', 'sample']);
      checkUnknownKeys(item, allowed, `${field}[${i}].`, errors);
      if (typeof item.pattern !== 'string' || item.pattern.length === 0) {
        errors.push(`${field}[${i}].pattern: expected non-empty string`);
      }
      if (item.sample !== undefined && (typeof item.sample !== 'string' || item.sample.length === 0)) {
        errors.push(`${field}[${i}].sample: expected non-empty string`);
      }
      continue;
    }
    errors.push(`${field}[${i}]: expected non-empty string or { pattern, sample } object`);
  }
}

/**
 * Strictly validate a raw parsed .collab/config.json object.
 * Returns { ok: boolean, errors: string[] }.
 */
export function validateConfigObject(raw) {
  const errors = [];
  if (!isPlainObject(raw)) {
    return { ok: false, errors: ['root: expected JSON object'] };
  }

  checkUnknownKeys(raw, TOP_LEVEL_KEYS, '', errors);

  if (raw.$schema !== undefined) checkString(raw.$schema, '$schema', errors);
  if (raw.schemaVersion !== 1) {
    errors.push('schemaVersion: expected constant 1');
  }

  for (const section of Object.keys(SECTION_ALLOWED_KEYS)) {
    if (raw[section] === undefined) continue;
    if (!isPlainObject(raw[section])) {
      errors.push(`${section}: expected object`);
      continue;
    }
    checkUnknownKeys(raw[section], SECTION_ALLOWED_KEYS[section], `${section}.`, errors);
  }

  if (isPlainObject(raw.project)) {
    const p = raw.project;
    if (p.name !== undefined) checkString(p.name, 'project.name', errors, { nonEmpty: true });
    if (p.repo !== undefined) checkString(p.repo, 'project.repo', errors);
    if (p.timezone !== undefined) checkString(p.timezone, 'project.timezone', errors, { nonEmpty: true });
    if (p.owner !== undefined) checkString(p.owner, 'project.owner', errors);
  }

  if (isPlainObject(raw.branches)) {
    const b = raw.branches;
    if (b.default !== undefined) checkString(b.default, 'branches.default', errors, { nonEmpty: true });
    if (b.release !== undefined) checkString(b.release, 'branches.release', errors, { allowNull: true });
    if (b.orders !== undefined) checkString(b.orders, 'branches.orders', errors, { nonEmpty: true });
    if (b.planIds !== undefined) checkString(b.planIds, 'branches.planIds', errors, { nonEmpty: true });
  }

  if (isPlainObject(raw.agents)) {
    const a = raw.agents;
    if (a.allowed !== undefined) checkStringArray(a.allowed, 'agents.allowed', errors, { minItems: 1 });
    if (a.models !== undefined) {
      if (!isPlainObject(a.models)) {
        errors.push('agents.models: expected object');
      } else {
        checkUnknownKeys(a.models, new Set(['standard', 'advanced']), 'agents.models.', errors);
        if (a.models.standard !== undefined) checkString(a.models.standard, 'agents.models.standard', errors, { nonEmpty: true });
        if (a.models.advanced !== undefined) checkString(a.models.advanced, 'agents.models.advanced', errors, { nonEmpty: true });
      }
    }
  }

  if (isPlainObject(raw.schedule)) {
    const s = raw.schedule;
    if (s.dayStartHour !== undefined) checkInteger(s.dayStartHour, 'schedule.dayStartHour', errors, { min: 0, max: 23 });
    if (s.dayEndHour !== undefined) checkInteger(s.dayEndHour, 'schedule.dayEndHour', errors, { min: 0, max: 23 });
    if (s.staleMinutes !== undefined) checkInteger(s.staleMinutes, 'schedule.staleMinutes', errors, { min: 1 });
  }

  if (isPlainObject(raw.paths)) {
    const p = raw.paths;
    if (p.protected !== undefined) checkGlobSpecArray(p.protected, 'paths.protected', errors);
    if (p.trustRoot !== undefined) checkGlobSpecArray(p.trustRoot, 'paths.trustRoot', errors);
    if (p.forcedR3 !== undefined) checkGlobSpecArray(p.forcedR3, 'paths.forcedR3', errors);
    if (p.failClosedPrefixes !== undefined) checkStringArray(p.failClosedPrefixes, 'paths.failClosedPrefixes', errors);
    if (p.ordinaryAllowlist !== undefined) checkStringArray(p.ordinaryAllowlist, 'paths.ordinaryAllowlist', errors);
    if (p.nonDelegableExtra !== undefined) checkStringArray(p.nonDelegableExtra, 'paths.nonDelegableExtra', errors);
    if (p.nonDelegableTopicPatterns !== undefined) {
      checkStringArray(p.nonDelegableTopicPatterns, 'paths.nonDelegableTopicPatterns', errors, { validateRegex: true });
    }
    if (p.globalInputs !== undefined) checkStringArray(p.globalInputs, 'paths.globalInputs', errors);
    if (p.reportScripts !== undefined) checkStringArray(p.reportScripts, 'paths.reportScripts', errors);
    if (p.docsOnly !== undefined) checkStringArray(p.docsOnly, 'paths.docsOnly', errors);
    if (p.broadScopeDirs !== undefined) checkStringArray(p.broadScopeDirs, 'paths.broadScopeDirs', errors);
  }

  if (isPlainObject(raw.ci)) {
    const c = raw.ci;
    if (c.mode !== undefined && c.mode !== 'local' && c.mode !== 'github') {
      errors.push('ci.mode: expected "local" or "github"');
    }
    if (c.localGateCommand !== undefined) checkString(c.localGateCommand, 'ci.localGateCommand', errors, { allowNull: true });
    if (c.affectedCommand !== undefined) checkString(c.affectedCommand, 'ci.affectedCommand', errors, { allowNull: true });
    if (c.buildCommand !== undefined) checkString(c.buildCommand, 'ci.buildCommand', errors, { allowNull: true });
    if (c.lockfilePath !== undefined) checkString(c.lockfilePath, 'ci.lockfilePath', errors, { allowNull: true });
    if (c.installedLockfilePath !== undefined) checkString(c.installedLockfilePath, 'ci.installedLockfilePath', errors, { allowNull: true });
    if (c.envCleanAllowlist !== undefined) checkStringArray(c.envCleanAllowlist, 'ci.envCleanAllowlist', errors);
  }

  if (isPlainObject(raw.policy)) {
    const p = raw.policy;
    if (p.legacyMergeCutoffId !== undefined) checkInteger(p.legacyMergeCutoffId, 'policy.legacyMergeCutoffId', errors, { min: 0 });
    if (p.fixedP0Ids !== undefined) checkStringArray(p.fixedP0Ids, 'policy.fixedP0Ids', errors);
    if (p.newPriorityRuleMinId !== undefined) checkInteger(p.newPriorityRuleMinId, 'policy.newPriorityRuleMinId', errors, { min: 1 });
    if (p.decisionBasisPatterns !== undefined) {
      checkStringArray(p.decisionBasisPatterns, 'policy.decisionBasisPatterns', errors, { validateRegex: true });
    }
    if (p.requireDeployNo !== undefined) checkBoolean(p.requireDeployNo, 'policy.requireDeployNo', errors);
    if (p.maxRounds !== undefined) checkInteger(p.maxRounds, 'policy.maxRounds', errors, { min: 1 });
    if (p.maxStackedChain !== undefined) checkInteger(p.maxStackedChain, 'policy.maxStackedChain', errors, { min: 1 });
    if (p.maxUnbackfilledSelfReviewR3 !== undefined) {
      checkInteger(p.maxUnbackfilledSelfReviewR3, 'policy.maxUnbackfilledSelfReviewR3', errors, { min: 0 });
    }
    if (p.promotionStreakThreshold !== undefined) {
      checkInteger(p.promotionStreakThreshold, 'policy.promotionStreakThreshold', errors, { min: 1 });
    }
  }

  if (isPlainObject(raw.features)) {
    for (const key of Object.keys(raw.features)) {
      if (SECTION_ALLOWED_KEYS.features.has(key)) {
        checkBoolean(raw.features[key], `features.${key}`, errors);
      }
    }
  }

  if (isPlainObject(raw.dashboard)) {
    const d = raw.dashboard;
    if (d.enabled !== undefined) checkBoolean(d.enabled, 'dashboard.enabled', errors);
    if (d.label !== undefined) checkString(d.label, 'dashboard.label', errors, { nonEmpty: true });
    if (d.marker !== undefined) checkString(d.marker, 'dashboard.marker', errors, { nonEmpty: true });
    if (d.alertKeysPrefix !== undefined) checkString(d.alertKeysPrefix, 'dashboard.alertKeysPrefix', errors, { nonEmpty: true });
    if (d.title !== undefined) checkString(d.title, 'dashboard.title', errors, { nonEmpty: true });
    if (d.trustedAssociations !== undefined) checkStringArray(d.trustedAssociations, 'dashboard.trustedAssociations', errors);
  }

  if (isPlainObject(raw.skills)) {
    const sk = raw.skills;
    if (sk.sourceRoot !== undefined) checkString(sk.sourceRoot, 'skills.sourceRoot', errors, { nonEmpty: true });
    if (sk.generatedTargets !== undefined) checkStringArray(sk.generatedTargets, 'skills.generatedTargets', errors);
    if (sk.forbidRepoSymlinks !== undefined) checkBoolean(sk.forbidRepoSymlinks, 'skills.forbidRepoSymlinks', errors);
    if (sk.lenses !== undefined) checkStringArray(sk.lenses, 'skills.lenses', errors);
    if (sk.domains !== undefined) {
      if (!Array.isArray(sk.domains)) {
        errors.push('skills.domains: expected array of domain mappings');
      } else {
        for (let i = 0; i < sk.domains.length; i += 1) {
          const d = sk.domains[i];
          if (!isPlainObject(d)) {
            errors.push(`skills.domains[${i}]: expected object`);
            continue;
          }
          checkUnknownKeys(d, new Set(['name', 'match', 'path', 'role']), `skills.domains[${i}].`, errors);
          checkString(d.name, `skills.domains[${i}].name`, errors, { nonEmpty: true });
          checkString(d.path, `skills.domains[${i}].path`, errors, { nonEmpty: true });
          if (typeof d.match !== 'string' || d.match.length === 0) {
            errors.push(`skills.domains[${i}].match: expected non-empty regex string`);
          } else {
            try {
              new RegExp(d.match);
            } catch (err) {
              errors.push(`skills.domains[${i}].match: invalid regex (${err.message})`);
            }
          }
          if (d.role !== undefined && d.role !== 'build' && d.role !== 'review') {
            errors.push(`skills.domains[${i}].role: expected "build" or "review"`);
          }
        }
      }
    }
  }

  if (isPlainObject(raw.models)) {
    const m = raw.models;
    const validTopologies = new Set(['cross-vendor', 'same-vendor-cross-model', 'same-vendor-isolated-session']);
    if (m.defaultTopology !== undefined && !validTopologies.has(m.defaultTopology)) {
      errors.push('models.defaultTopology: expected cross-vendor, same-vendor-cross-model, or same-vendor-isolated-session');
    }
    if (m.profiles !== undefined) {
      if (!isPlainObject(m.profiles)) {
        errors.push('models.profiles: expected object');
      } else {
        for (const [profileName, profile] of Object.entries(m.profiles)) {
          const pField = `models.profiles.${profileName}`;
          if (!isPlainObject(profile)) {
            errors.push(`${pField}: expected object`);
            continue;
          }
          checkUnknownKeys(profile, new Set(['vendor', 'model', 'tier']), `${pField}.`, errors);
          checkString(profile.vendor, `${pField}.vendor`, errors, { nonEmpty: true });
          checkString(profile.model, `${pField}.model`, errors, { nonEmpty: true });
          if (profile.tier !== undefined && profile.tier !== 'STANDARD' && profile.tier !== 'ADVANCED') {
            errors.push(`${pField}.tier: expected "STANDARD" or "ADVANCED"`);
          }
        }
      }
    }
  }

  if (isPlainObject(raw.governance)) {
    const g = raw.governance;
    if (g.policyVersion !== undefined) checkString(g.policyVersion, 'governance.policyVersion', errors, { nonEmpty: true });
    if (g.rulesPath !== undefined) checkString(g.rulesPath, 'governance.rulesPath', errors, { nonEmpty: true });
    if (g.replayIntervalOrders !== undefined) checkInteger(g.replayIntervalOrders, 'governance.replayIntervalOrders', errors, { min: 1 });
  }

  if (isPlainObject(raw.state)) {
    const st = raw.state;
    if (st.backend !== undefined && st.backend !== 'git-ledger' && st.backend !== 'sqlite-wal') {
      errors.push('state.backend: expected "git-ledger" or "sqlite-wal"');
    }
    if (st.sqlitePath !== undefined) checkString(st.sqlitePath, 'state.sqlitePath', errors, { allowNull: true });
  }

  if (isPlainObject(raw.e2e)) {
    const e = raw.e2e;
    if (e.command !== undefined) checkString(e.command, 'e2e.command', errors, { allowNull: true });
    if (e.browser !== undefined) checkString(e.browser, 'e2e.browser', errors, { allowNull: true });
    if (e.timeoutSeconds !== undefined) checkInteger(e.timeoutSeconds, 'e2e.timeoutSeconds', errors, { min: 10 });
  }

  return { ok: errors.length === 0, errors };
}

function dedupeSpecs(specs) {
  const seen = new Set();
  const out = [];
  for (const spec of specs) {
    const key = typeof spec === 'string'
      ? `s:${normalizePath(spec)}`
      : `o:${normalizePath(spec.pattern)}|${normalizePath(spec.sample ?? '')}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(typeof spec === 'string' ? normalizePath(spec) : {
      pattern: normalizePath(spec.pattern),
      ...(spec.sample ? { sample: normalizePath(spec.sample) } : {}),
    });
  }
  return out;
}

/**
 * Validate and deep-merge a user configuration onto DEFAULT_CONFIG.
 * Always unions BASE_PROTECTED_PATHS into paths.protected.
 */
export function mergeConfig(userConfig = {}) {
  const input = isPlainObject(userConfig) && Object.keys(userConfig).length === 0
    ? { schemaVersion: 1 }
    : userConfig;
  const validation = validateConfigObject(input);
  if (!validation.ok) {
    throw new Error(`Invalid config: ${validation.errors.join('; ')}`);
  }

  const protectedMerged = dedupeSpecs([
    ...BASE_PROTECTED_PATHS,
    ...(input.paths?.protected ?? []),
  ]);

  const globalInputsMerged = [...new Set([
    ...DEFAULT_CONFIG.paths.globalInputs,
    ...(input.paths?.globalInputs ?? []),
  ])];

  const broadScopeDirsMerged = [...new Set([
    ...DEFAULT_CONFIG.paths.broadScopeDirs,
    ...(input.paths?.broadScopeDirs ?? []),
  ].map(normalizePath).filter(Boolean))];

  return deepFreeze({
    schemaVersion: 1,
    project: {
      ...DEFAULT_CONFIG.project,
      ...(input.project ?? {}),
    },
    branches: {
      ...DEFAULT_CONFIG.branches,
      ...(input.branches ?? {}),
    },
    agents: {
      allowed: [...(input.agents?.allowed ?? DEFAULT_CONFIG.agents.allowed)],
      models: {
        ...DEFAULT_CONFIG.agents.models,
        ...(input.agents?.models ?? {}),
      },
    },
    schedule: {
      ...DEFAULT_CONFIG.schedule,
      ...(input.schedule ?? {}),
    },
    paths: {
      protected: protectedMerged,
      trustRoot: dedupeSpecs(input.paths?.trustRoot ?? []),
      forcedR3: dedupeSpecs(input.paths?.forcedR3 ?? []),
      failClosedPrefixes: (input.paths?.failClosedPrefixes ?? []).map(normalizePath).filter(Boolean),
      ordinaryAllowlist: (input.paths?.ordinaryAllowlist ?? []).map(normalizePath).filter(Boolean),
      nonDelegableExtra: (input.paths?.nonDelegableExtra ?? []).map(normalizePath).filter(Boolean),
      nonDelegableTopicPatterns: [...(input.paths?.nonDelegableTopicPatterns ?? [])],
      globalInputs: globalInputsMerged.map(normalizePath).filter(Boolean),
      reportScripts: (input.paths?.reportScripts ?? []).map(normalizePath).filter(Boolean),
      docsOnly: (input.paths?.docsOnly ?? DEFAULT_CONFIG.paths.docsOnly).map(normalizePath).filter(Boolean),
      broadScopeDirs: broadScopeDirsMerged,
    },
    ci: {
      ...DEFAULT_CONFIG.ci,
      ...(input.ci ?? {}),
      envCleanAllowlist: [...(input.ci?.envCleanAllowlist ?? DEFAULT_CONFIG.ci.envCleanAllowlist)],
    },
    policy: {
      ...DEFAULT_CONFIG.policy,
      ...(input.policy ?? {}),
      fixedP0Ids: [...(input.policy?.fixedP0Ids ?? DEFAULT_CONFIG.policy.fixedP0Ids)],
      decisionBasisPatterns: [...(input.policy?.decisionBasisPatterns ?? DEFAULT_CONFIG.policy.decisionBasisPatterns)],
    },
    features: {
      ...DEFAULT_CONFIG.features,
      ...(input.features ?? {}),
    },
    dashboard: {
      ...DEFAULT_CONFIG.dashboard,
      ...(input.dashboard ?? {}),
      trustedAssociations: [...(input.dashboard?.trustedAssociations ?? DEFAULT_CONFIG.dashboard.trustedAssociations)],
    },
    skills: {
      ...DEFAULT_CONFIG.skills,
      ...(input.skills ?? {}),
      generatedTargets: [...(input.skills?.generatedTargets ?? DEFAULT_CONFIG.skills.generatedTargets)],
      lenses: [...(input.skills?.lenses ?? DEFAULT_CONFIG.skills.lenses)],
      domains: (input.skills?.domains ?? DEFAULT_CONFIG.skills.domains).map((d) => ({ ...d })),
    },
    models: {
      defaultTopology: input.models?.defaultTopology ?? DEFAULT_CONFIG.models.defaultTopology,
      profiles: Object.fromEntries(
        Object.entries(input.models?.profiles ?? {}).map(([k, v]) => [k, { ...v }]),
      ),
    },
    governance: {
      ...DEFAULT_CONFIG.governance,
      ...(input.governance ?? {}),
    },
    state: {
      ...DEFAULT_CONFIG.state,
      ...(input.state ?? {}),
    },
    e2e: {
      ...DEFAULT_CONFIG.e2e,
      ...(input.e2e ?? {}),
    },
  });
}

function assertSafeConfigRelPath(configPath) {
  const raw = String(configPath ?? '').replace(/\\/g, '/').trim();
  if (!raw || raw.startsWith('/') || raw === '..' || raw.startsWith('../') || raw.includes('/../') || raw.endsWith('/..')) {
    throw new Error(`Invalid config path: ${configPath}`);
  }
  return normalizePath(raw);
}

/**
 * Load and validate configuration either from a trusted Git ref or the filesystem.
 * When gitRef is provided, working tree files are never read.
 * When configPath is omitted/null, probes workflow.config.json and .collab/config.json
 * and fails closed if both exist.
 */
export function loadConfig({
  cwd = process.cwd(),
  gitRef = null,
  configPath = null,
  requireExists = false,
} = {}) {
  const explicit = configPath !== null && configPath !== undefined && String(configPath).trim() !== '';
  const candidates = explicit
    ? [assertSafeConfigRelPath(configPath)]
    : [...CONFIG_CANDIDATE_RELPATHS];
  let relPath = candidates[0];
  let text = null;

  if (gitRef !== null && gitRef !== undefined && gitRef !== '') {
    const ref = String(gitRef).trim();
    const git = (...args) => execFileSync('git', args, {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    // Fail closed if gitRef itself is invalid or cannot be resolved to a tree/commit.
    try {
      git('rev-parse', '--verify', `${ref}^{tree}`);
    } catch (err) {
      throw new Error(`Invalid git ref "${ref}": ${String(err.stderr || err.message).trim()}`);
    }

    const found = [];
    for (const cand of candidates) {
      const lsOut = git('ls-tree', ref, '--', cand).trim();
      if (lsOut) found.push({ cand, lsOut });
    }
    if (found.length > 1) {
      throw new Error(`Ambiguous config at ${ref}: both ${found.map((f) => f.cand).join(' and ')} exist; keep one or pass --config`);
    }
    if (found.length === 0) {
      if (requireExists) {
        throw new Error(`Config not found at ${ref}:${candidates.join(' or ')}`);
      }
      return mergeConfig({});
    }
    relPath = found[0].cand;
    const mode = found[0].lsOut.split(/\s+/)[0];
    if (mode !== '100644' && mode !== '100755') {
      throw new Error(`Refusing non-regular file mode ${mode} at ${ref}:${relPath}`);
    }
    text = git('show', `${ref}:${relPath}`);
  } else {
    const found = [];
    for (const cand of candidates) {
      const absPath = path.resolve(cwd, cand);
      try {
        const stat = fs.lstatSync(absPath);
        found.push({ cand, absPath, stat });
      } catch (err) {
        if (!err || err.code !== 'ENOENT') throw err;
      }
    }
    if (found.length > 1) {
      throw new Error(`Ambiguous config: both ${found.map((f) => f.cand).join(' and ')} exist; keep one or pass --config`);
    }
    if (found.length === 0) {
      if (requireExists) {
        throw new Error(`Config not found: ${candidates.join(' or ')}`);
      }
      return mergeConfig({});
    }
    relPath = found[0].cand;
    const { absPath, stat } = found[0];
    if (stat.isSymbolicLink()) {
      throw new Error(`Refusing symlink config file: ${relPath}`);
    }
    if (!stat.isFile()) {
      throw new Error(`Config path is not a regular file: ${relPath}`);
    }
    text = fs.readFileSync(absPath, 'utf8');
  }

  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch (err) {
    throw new Error(`Failed to parse config JSON (${relPath}): ${err.message}`);
  }
  return mergeConfig(parsed);
}

function matchesAnySpec(specs, normPath) {
  if (!normPath) return false;
  for (const spec of specs) {
    if (globToRegExp(getSpecPattern(spec)).test(normPath)) return true;
  }
  return false;
}

function collectSamples(specs) {
  const out = new Set();
  for (const spec of specs) {
    for (const s of canonicalSamplesForGlob(spec)) {
      out.add(s);
    }
  }
  return [...out];
}

function isPrefixMatch(candidate, prefix) {
  const p = normalizePath(prefix);
  if (!p) return false;
  if (p.includes('*') || p.includes('?')) {
    return globToRegExp(p).test(candidate);
  }
  return candidate === p || candidate.startsWith(`${p}/`);
}

function matchesAnyPrefixOrGlob(entries, normPath) {
  if (!normPath) return false;
  return entries.some((entry) => isPrefixMatch(normPath, entry));
}

function isBareParentOfAny(normPath, samples) {
  if (!normPath) return false;
  const prefix = `${normPath}/`;
  return samples.some((sample) => sample === normPath || sample.startsWith(prefix));
}

function splitScopeCsv(scopeCsv) {
  return String(scopeCsv ?? '')
    .split(',')
    .map((part) => part.trim())
    .filter((part, idx, arr) => part.length > 0 || arr.length > 1);
}

export function isTrustRootPath(config, filePath) {
  const norm = normalizePath(filePath);
  if (!norm) return false;
  return matchesAnySpec(config.paths.trustRoot, norm);
}

export function isProtectedPath(config, filePath) {
  const norm = normalizePath(filePath);
  if (!norm) return false;
  if (isTrustRootPath(config, norm)) return true;
  return matchesAnySpec(config.paths.protected, norm);
}

export function isForcedR3Path(config, filePath) {
  const norm = normalizePath(filePath);
  if (!norm) return false;
  if (matchesAnySpec(config.paths.forcedR3, norm)) return true;
  if (matchesAnyPrefixOrGlob(config.paths.failClosedPrefixes, norm)) {
    if (matchesAnyPrefixOrGlob(config.paths.ordinaryAllowlist, norm)) return false;
    return true;
  }
  return false;
}

export function isNonDelegablePath(config, filePath) {
  const norm = normalizePath(filePath);
  if (!norm) return false;
  if (isTrustRootPath(config, norm)) return true;
  if (isProtectedPath(config, norm)) return true;
  if (isForcedR3Path(config, norm)) return true;
  if (matchesAnyPrefixOrGlob(config.paths.nonDelegableExtra, norm)) return true;
  if (config.paths.broadScopeDirs.includes(norm)) return true;

  const sensitiveSamples = [
    ...collectSamples(config.paths.trustRoot),
    ...collectSamples(config.paths.protected),
    ...collectSamples(config.paths.forcedR3),
  ];
  return isBareParentOfAny(norm, sensitiveSamples);
}

export function isWriteScopeForbiddenForAuto(config, scopeEntry) {
  const raw = String(scopeEntry ?? '').trim();
  if (!raw) return true;
  if (/[\u0000-\u001f\u007f\s]/.test(raw)) return true;
  if (raw.startsWith('/') || raw.startsWith('./') || raw.endsWith('/')) return true;
  if (raw === '.' || raw === '..' || raw.startsWith('../') || raw.includes('/../') || raw.endsWith('/..')) return true;
  if (raw.includes('/./') || raw.endsWith('/.')) return true;
  if (raw.startsWith('*') || raw.startsWith('?')) return true;

  const norm = normalizePath(raw);
  if (!norm) return true;
  if (config.paths.broadScopeDirs.includes(norm)) return true;
  if (isProtectedPath(config, norm)) return true;

  const protectedSamples = [
    ...collectSamples(config.paths.trustRoot),
    ...collectSamples(config.paths.protected),
  ];
  const entryRe = globToRegExp(norm);
  if (protectedSamples.some((sample) => entryRe.test(sample))) return true;
  if (isBareParentOfAny(norm, protectedSamples)) return true;
  return false;
}

export function findAutoForbiddenScopeEntry(config, scopeCsv, { requireNonEmpty = false } = {}) {
  const trimmed = String(scopeCsv ?? '').trim();
  if (!trimmed) {
    return requireNonEmpty ? '' : null;
  }
  const parts = splitScopeCsv(trimmed);
  for (const entry of parts) {
    if (isWriteScopeForbiddenForAuto(config, entry)) {
      return entry;
    }
  }
  return null;
}

export function writeScopeCoversTrustRoot(config, scopeCsv) {
  const trimmed = String(scopeCsv ?? '').trim();
  if (!trimmed) return false;
  const trustSamples = collectSamples(config.paths.trustRoot);
  if (trustSamples.length === 0) return false;

  for (const entry of splitScopeCsv(trimmed)) {
    const norm = normalizePath(entry);
    if (!norm) continue;
    if (isTrustRootPath(config, norm)) return true;
    const entryRe = globToRegExp(norm);
    if (trustSamples.some((sample) => entryRe.test(sample))) return true;
    if (isBareParentOfAny(norm, trustSamples)) return true;
  }
  return false;
}

export function writeScopeCoversForcedR3(config, scopeCsv) {
  const trimmed = String(scopeCsv ?? '').trim();
  if (!trimmed) return null;

  const forcedSamples = [
    ...collectSamples(config.paths.forcedR3),
    ...config.paths.failClosedPrefixes
      .map(normalizePath)
      .filter(Boolean)
      .flatMap((prefix) => {
        const base = prefix.replace(/\/?\*\*$/, '');
        return base && !base.includes('*') ? [base, `${base}/__unclassified_probe__`] : [];
      }),
  ];

  for (const entry of splitScopeCsv(trimmed)) {
    const norm = normalizePath(entry);
    if (!norm) continue;
    if (isForcedR3Path(config, norm)) return entry;
    if (config.paths.broadScopeDirs.includes(norm)) return entry;
    const entryRe = globToRegExp(norm);
    if (forcedSamples.some((sample) => entryRe.test(sample))) return entry;
    if (isBareParentOfAny(norm, forcedSamples)) return entry;
  }
  return null;
}

export function writeScopeTouchesProtected(config, scopeCsv) {
  const trimmed = String(scopeCsv ?? '').trim();
  if (!trimmed) return false;
  if (writeScopeCoversTrustRoot(config, trimmed)) return true;

  const protectedSamples = collectSamples(config.paths.protected);
  for (const entry of splitScopeCsv(trimmed)) {
    const norm = normalizePath(entry);
    if (!norm) continue;
    if (isProtectedPath(config, norm)) return true;
    const entryRe = globToRegExp(norm);
    if (protectedSamples.some((sample) => entryRe.test(sample))) return true;
    if (isBareParentOfAny(norm, protectedSamples)) return true;
  }
  return false;
}

export function findNonDelegableScopeEntry(config, scopeCsv) {
  const trimmed = String(scopeCsv ?? '').trim();
  if (!trimmed) return null;
  if (writeScopeCoversTrustRoot(config, trimmed)) return 'trust-root';
  if (writeScopeTouchesProtected(config, trimmed)) return 'protected-path';
  const r3Hit = writeScopeCoversForcedR3(config, trimmed);
  if (r3Hit !== null) return `forced-r3:${r3Hit}`;
  for (const entry of splitScopeCsv(trimmed)) {
    if (isNonDelegablePath(config, entry)) return entry;
  }
  return null;
}

export function isGlobalInput(config, filePath) {
  const norm = normalizePath(filePath);
  if (!norm) return false;
  if (!norm.includes('/')) return true;
  if (norm.startsWith('.')) return true;
  if (isProtectedPath(config, norm)) return true;
  if (matchesAnySpec(config.paths.globalInputs, norm)) return true;
  if (/(?:^|\/)scripts\//.test(norm)) {
    return !config.paths.reportScripts.includes(norm);
  }
  const name = path.posix.basename(norm);
  return (
    /^(?:AGENTS|GEMINI|CLAUDE)\.md$/.test(name) ||
    name.startsWith('.') ||
    name.endsWith('.d.ts') ||
    /^(?:package(?:-lock)?|tsconfig.*|jsconfig.*)\.json$/.test(name) ||
    /\.config\.[cm]?[jt]s$/.test(name)
  );
}

export function isDocsOnlyPath(config, filePath) {
  const norm = normalizePath(filePath);
  if (!norm) return false;
  if (isProtectedPath(config, norm)) return false;
  return matchesAnySpec(config.paths.docsOnly, norm);
}

export function matchesOwnerOnlyTopic(config, text) {
  const value = String(text ?? '');
  if (!value) return false;
  return config.paths.nonDelegableTopicPatterns.some((pattern) => new RegExp(pattern, 'i').test(value));
}

function getByDotPath(obj, dotPath) {
  const segments = String(dotPath ?? '').split('.').filter(Boolean);
  if (segments.length === 0) return undefined;
  let cur = obj;
  for (const seg of segments) {
    if (cur === null || cur === undefined || typeof cur !== 'object' || !Object.hasOwn(cur, seg)) {
      return undefined;
    }
    cur = cur[seg];
  }
  return cur;
}

function escapeRegExp(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function formatHourHHMM(hour) {
  return `${String(hour).padStart(2, '0')}00`;
}

export function getShellVars(config) {
  const vars = [
    ['DEFAULT_BRANCH', config.branches.default],
    ['RELEASE_BRANCH', config.branches.release ?? ''],
    ['ORDERS_BRANCH', config.branches.orders],
    ['PLAN_IDS_BRANCH', config.branches.planIds],
    ['TIMEZONE', config.project.timezone],
    ['NIGHT_START', formatHourHHMM(config.schedule.dayEndHour)],
    ['NIGHT_END', formatHourHHMM(config.schedule.dayStartHour)],
    ['ALLOWED_AGENTS_RE', config.agents.allowed.map(escapeRegExp).join('|')],
    ['LEGACY_MERGE_CUTOFF_ID', String(config.policy.legacyMergeCutoffId)],
    ['FIXED_P0_IDS', config.policy.fixedP0Ids.join(',')],
    ['NEW_PRIORITY_RULE_MIN_ID', String(config.policy.newPriorityRuleMinId)],
    ['REQUIRE_DEPLOY_NO', config.policy.requireDeployNo ? '1' : '0'],
    ['MAX_ROUNDS', String(config.policy.maxRounds)],
    ['MAX_STACKED_CHAIN', String(config.policy.maxStackedChain)],
    ['MAX_UNBACKFILLED_R3', String(config.policy.maxUnbackfilledSelfReviewR3)],
    ['CI_MODE', config.ci.mode],
    ['CI_LOCAL_GATE', config.ci.localGateCommand ?? ''],
    ['CI_BUILD_CMD', config.ci.buildCommand ?? ''],
    ['CI_LOCKFILE', config.ci.lockfilePath ?? ''],
    ['CI_INSTALLED_LOCKFILE', config.ci.installedLockfilePath ?? ''],
    ['SKILLS_SOURCE_ROOT', config.skills.sourceRoot],
    ['DECISION_BASIS_RE', config.policy.decisionBasisPatterns.join('|')],
    ['SINGLE_VENDOR_R3_PREAUTH', config.features.singleVendorR3Preauthorized ? '1' : '0'],
    ['GOVERNANCE_RULES_PATH', config.governance.rulesPath],
  ];
  for (const [k, v] of vars) {
    if (/[\r\n\t]/.test(v)) {
      throw new Error(`Config value for ${k} contains forbidden control character`);
    }
  }
  return vars;
}

const PATH_CHECKS = {
  'trust-root': isTrustRootPath,
  protected: isProtectedPath,
  'forced-r3': isForcedR3Path,
  'non-delegable': isNonDelegablePath,
  'auto-scope-forbidden': isWriteScopeForbiddenForAuto,
  'global-input': isGlobalInput,
  'docs-only': isDocsOnlyPath,
};

function parseCliArgs(argv) {
  const opts = {
    cwd: process.cwd(),
    gitRef: null,
    configPath: null,
    requireExists: false,
    requireNonEmpty: false,
  };
  const positional = [];

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--cwd') {
      opts.cwd = argv[i + 1];
      if (!opts.cwd) throw new Error('--cwd requires a value');
      i += 1;
    } else if (arg === '--git-ref') {
      opts.gitRef = argv[i + 1];
      if (!opts.gitRef) throw new Error('--git-ref requires a value');
      i += 1;
    } else if (arg === '--config') {
      opts.configPath = argv[i + 1];
      if (!opts.configPath) throw new Error('--config requires a value');
      i += 1;
    } else if (arg === '--require-exists') {
      opts.requireExists = true;
    } else if (arg === '--require-nonempty') {
      opts.requireNonEmpty = true;
    } else {
      positional.push(arg);
    }
  }
  return { opts, positional };
}

function runCli(argv) {
  const { opts, positional } = parseCliArgs(argv);
  const [cmd, arg1, arg2] = positional;
  if (!cmd) {
    console.error('Usage: config-loader.mjs [--cwd dir] [--git-ref ref] [--config path] [--require-exists] <validate|json|shell-vars|get|check-path|check-paths|check-scope|check-topic> ...');
    return 2;
  }

  let config;
  try {
    config = loadConfig(opts);
  } catch (err) {
    console.error(err.message);
    return cmd.startsWith('check-') ? 2 : 1;
  }

  switch (cmd) {
    case 'validate':
      console.log('CONFIG_OK');
      return 0;

    case 'json':
      console.log(JSON.stringify(config, null, 2));
      return 0;

    case 'shell-vars': {
      for (const [k, v] of getShellVars(config)) {
        console.log(`${k}\t${v}`);
      }
      return 0;
    }

    case 'get': {
      if (!arg1) {
        console.error('get requires a dot.path argument');
        return 1;
      }
      const val = getByDotPath(config, arg1);
      if (val === undefined) return 1;
      if (Array.isArray(val)) {
        for (const item of val) {
          console.log(typeof item === 'object' ? JSON.stringify(item) : String(item));
        }
      } else if (val !== null && typeof val === 'object') {
        console.log(JSON.stringify(val));
      } else if (val === null) {
        console.log('');
      } else {
        console.log(String(val));
      }
      return 0;
    }

    case 'check-path': {
      if (!arg1 || arg2 === undefined) {
        console.error('check-path requires <kind> <path>');
        return 2;
      }
      const fn = PATH_CHECKS[arg1];
      if (!fn) {
        console.error(`Unknown check-path kind: ${arg1}`);
        return 2;
      }
      return fn(config, arg2) ? 0 : 1;
    }

    case 'check-paths': {
      if (!arg1) {
        console.error('check-paths requires <kind> and newline-separated paths on stdin');
        return 2;
      }
      const fn = PATH_CHECKS[arg1];
      if (!fn) {
        console.error(`Unknown check-paths kind: ${arg1}`);
        return 2;
      }
      const stdin = fs.readFileSync(0, 'utf8');
      for (const rawLine of stdin.split(/\r?\n/)) {
        const line = rawLine.trim();
        if (!line) continue;
        if (fn(config, line)) {
          console.log(line);
          return 0;
        }
      }
      return 1;
    }

    case 'check-scope': {
      if (!arg1 || arg2 === undefined) {
        console.error('check-scope requires <auto-valid|has-trust-root|touches-protected|has-forced-r3|has-non-delegable> <csv>');
        return 2;
      }
      if (arg1 === 'auto-valid') {
        const offender = findAutoForbiddenScopeEntry(config, arg2, { requireNonEmpty: opts.requireNonEmpty });
        if (offender === null) return 0;
        if (offender) console.log(offender);
        return 1;
      }
      if (arg1 === 'has-trust-root') {
        return writeScopeCoversTrustRoot(config, arg2) ? 0 : 1;
      }
      if (arg1 === 'touches-protected') {
        return writeScopeTouchesProtected(config, arg2) ? 0 : 1;
      }
      if (arg1 === 'has-forced-r3') {
        const offender = writeScopeCoversForcedR3(config, arg2);
        if (offender === null) return 1;
        console.log(offender);
        return 0;
      }
      if (arg1 === 'has-non-delegable') {
        const offender = findNonDelegableScopeEntry(config, arg2);
        if (offender === null) return 1;
        console.log(offender);
        return 0;
      }
      console.error(`Unknown check-scope kind: ${arg1}`);
      return 2;
    }

    case 'check-topic': {
      if (arg1 === undefined) {
        console.error('check-topic requires <text>');
        return 2;
      }
      return matchesOwnerOnlyTopic(config, arg1) ? 0 : 1;
    }

    default:
      console.error(`Unknown command: ${cmd}`);
      return 2;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    process.exitCode = runCli(process.argv.slice(2));
  } catch (err) {
    console.error(err.message);
    process.exitCode = 2;
  }
}
