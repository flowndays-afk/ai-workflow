#!/usr/bin/env node
// Read-only decision-agent lookup, shadow-agreement tracker, and boundary-case replayer.
// Zero external dependencies; NEVER modifies git refs, branches, ledger, or workspace files.
//
// Evaluation order:
// 1. Check non-delegable boundaries FIRST (category, REVERSIBLE, paths, owner-only topics).
// 2. Only `by=owner` records count as precedents (`by=shadow` and `by=delegate` excluded).
// 3. Unenabled categories (or unreadable ledger, disable, overturn) may ONLY write `by=shadow`.
// 4. Optional policy version pinning (`POLICY_VERSION:` / `version=`) fails closed on mismatch.
// 5. Promotion threshold defaults to 3 consecutive shadow-before-owner agreements;
//    any disagreement or overturn resets the streak to 0.

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  isNonDelegablePath as configIsNonDelegablePath,
  loadConfig,
  matchesOwnerOnlyTopic,
  mergeConfig,
} from './config-loader.mjs';

export const DELEGABLE_CATEGORIES = Object.freeze([
  'scope',
  'technical',
  'process',
  'product',
  'copy',
]);

export const OWNER_ONLY_CATEGORIES = Object.freeze([
  'price',
  'privacy',
  'security',
  'release',
  'irreversible',
  'authority',
]);

export const PROMOTION_STREAK_THRESHOLD = 3;
export const PRECEDENT_STRICT_OVERLAP = 0.6;

const DELEGABLE_SET = new Set(DELEGABLE_CATEGORIES);
const DESTRUCTIVE_SCRIPT_RE = /^scripts\/(?:migrate-|backfill-|delete-|drop-|purge-)/;
const DEFAULT_OWNER_ONLY_TOPIC_RE = /(order-bypass-grant|HS_BYPASS_GRANT|order-cancel|merge-pr|protected\s+path|bypass\s+grant|release\s+branch|enable\s+new\s+category)/i;
const EMBEDDED_PATH_RE = /([A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)+|package\.json|package-lock\.json|tsconfig\.json|AGENTS\.md|GEMINI\.md|CLAUDE\.md|workflow\.config\.json)/g;
const SHA_RE = /^(?:[0-9a-f]{64}|[0-9a-f]{40})$/;

const PRECEDENT_STOP_WORDS = new Set([
  'the', 'and', 'for', 'with', 'that', 'this', 'from', 'into', 'your', 'our',
  'should', 'would', 'could', 'about', 'which', 'when', 'where', 'what', 'how',
  'does', 'need', 'needs', 'change', 'update', 'issue', 'plan', 'option', 'use',
  'yes', 'not', 'are', 'was', 'were', 'has', 'have', 'had', 'can', 'will', 'may',
]);

/**
 * Return true if rawPath falls inside non-delegable boundaries defined by config or destructive scripts.
 * @param {string} rawPath
 * @param {Record<string, any> | null} [config]
 * @returns {boolean}
 */
export function isNonDelegablePath(rawPath, config = null) {
  const p = String(rawPath ?? '').trim().replace(/\\/g, '/').replace(/^\.\//, '');
  if (!p) return false;
  if (DESTRUCTIVE_SCRIPT_RE.test(p)) return true;
  const cfg = config ?? mergeConfig({});
  return configIsNonDelegablePath(cfg, p);
}

/**
 * Return true if text matches the baseline floor or configured owner-only topic regexes.
 * @param {string} text
 * @param {Record<string, any> | null} [config]
 * @returns {boolean}
 */
export function isOwnerOnlyTopic(text, config = null) {
  const value = String(text ?? '');
  if (!value) return false;
  if (DEFAULT_OWNER_ONLY_TOPIC_RE.test(value)) return true;
  const cfg = config ?? mergeConfig({});
  return matchesOwnerOnlyTopic(cfg, value);
}

/**
 * Parse the decision-agent rules markdown file.
 * Empty files (or comment-only files) yield zero enabled categories and zero rules.
 * Supports optional file-level `POLICY_VERSION: <v>` and per-rule `version=<v>`.
 * @param {string} markdown
 */
export function parseRulesMarkdown(markdown) {
  const enabledCategories = new Set();
  const rules = [];
  let policyVersion = '1';
  let hasExplicitPolicyVersion = false;
  const text = String(markdown ?? '').replace(/<!--[\s\S]*?-->/g, '');
  const lines = text.split(/\r?\n/);

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;

    const pvMatch = line.match(/^POLICY_VERSION:\s*(\S+)$/);
    if (pvMatch) {
      policyVersion = pvMatch[1].trim();
      hasExplicitPolicyVersion = true;
      continue;
    }

    const listMatch = line.match(/^ENABLED_CATEGORIES:\s*(.+)$/);
    if (listMatch) {
      for (const token of listMatch[1].split(/[,\s]+/)) {
        const cat = token.trim();
        if (DELEGABLE_SET.has(cat)) enabledCategories.add(cat);
      }
      continue;
    }
    const checkMatch = line.match(/^- \[x\]\s+([a-z]+)(?:\s|,|$)/);
    if (checkMatch && DELEGABLE_SET.has(checkMatch[1])) {
      enabledCategories.add(checkMatch[1]);
      continue;
    }
    const catLineMatch = line.match(/^category:\s*([a-z]+)\s*\(enabled\)$/);
    if (catLineMatch && DELEGABLE_SET.has(catLineMatch[1])) {
      enabledCategories.add(catLineMatch[1]);
      continue;
    }

    // Structured active rule entry:
    // RULE: <id> | category=<cat> | match=<keywords> | choice=<option> | require_precedent=<true|false> [| version=<v>]
    const ruleMatch = line.match(/^RULE:\s*([^|]+)\|(.+)$/);
    if (ruleMatch) {
      const id = ruleMatch[1].trim();
      /** @type {Record<string, string>} */
      const fields = {};
      for (const part of ruleMatch[2].split('|')) {
        const eq = part.indexOf('=');
        if (eq > 0) {
          fields[part.slice(0, eq).trim()] = part.slice(eq + 1).trim();
        }
      }
      if (id && fields.category && DELEGABLE_SET.has(fields.category) && fields.choice) {
        const explicitRuleVersion = fields.version || '';
        const version = explicitRuleVersion || policyVersion;
        const basis = (explicitRuleVersion || hasExplicitPolicyVersion)
          ? `rules.md#${id}@v${version}`
          : `rules.md#${id}`;
        rules.push({
          id,
          category: fields.category,
          match: (fields.match || '')
            .split(',')
            .map((s) => s.trim())
            .filter(Boolean),
          choice: fields.choice,
          requirePrecedent: fields.require_precedent === 'true',
          version,
          basis,
        });
      }
    }
  }

  return { policyVersion, hasExplicitPolicyVersion, enabledCategories, rules };
}

function parseBodyKeyValues(body) {
  /** @type {Record<string, string>} */
  const out = {};
  for (const raw of String(body ?? '').split(/\r?\n/)) {
    const m = raw.match(/^([A-Za-z_]+)[:=]\s*(.*)$/);
    if (m && m[1]) out[m[1]] = (m[2] ?? '').trim();
  }
  return out;
}

/**
 * Parse work-orders ledger commits (expected newest-first, matching standard `git log`).
 */
export function parseLedgerDecisionHistory(commits) {
  const requests = new Map();
  const decisions = [];
  const controls = [];
  const timeline = [];

  for (const commit of commits || []) {
    const subject = String(commit?.subject ?? '').trim();
    const tokens = subject.split(/\s+/);
    const tag = tokens[0] ?? '';
    const bf = parseBodyKeyValues(commit?.body);

    if (tag === '[ORDER:BLOCKED]' && bf.KIND === 'decision') {
      requests.set(commit.sha, {
        sha: commit.sha,
        orderId: String(tokens[1] ?? '').replace(/^#/, ''),
        category: bf.CATEGORY || '',
        question: bf.QUESTION || '',
        options: String(bf.OPTIONS || '').split('|').map((s) => s.trim()).filter(Boolean),
        reversible: bf.REVERSIBLE || '',
        recommendation: bf.RECOMMENDATION || '',
        impact: bf.IMPACT || '',
        rollback: bf.ROLLBACK || '',
        committedAt: commit.committedAt || '',
      });
    } else if (tag === '[ORDER:DECISION]') {
      const id = String(tokens[1] ?? '').replace(/^#/, '');
      const reqFromSubj = tokens.find((t) => t.startsWith('req='))?.slice(4) || '';
      const byFromSubj = tokens.find((t) => t.startsWith('by='))?.slice(3) || '';
      const catFromSubj = tokens.find((t) => t.startsWith('category='))?.slice(9) || '';
      const rec = {
        sha: commit.sha,
        orderId: id,
        by: bf.by || byFromSubj || '',
        category: bf.category || catFromSubj || '',
        choice: bf.choice || '',
        matchedRecommendation: bf.matched_recommendation || '',
        reason: bf.reason || '',
        basis: bf.basis || '',
        quote: bf.quote || '',
        req: bf.req || reqFromSubj || '',
        committedAt: commit.committedAt || '',
        ledgerSeq: timeline.length,
      };
      decisions.push(rec);
      timeline.push({ kind: 'decision', item: rec });
    } else if (tag === '[ORDER:DELEGATE_CONTROL]') {
      const ctl = {
        sha: commit.sha,
        action: bf.action || '',
        category: bf.category || 'all',
        orderId: bf.order || '',
        decisionSha: bf.decision_sha || '',
        fixOrder: bf.fix_order || '',
        quote: bf.quote || '',
        committedAt: commit.committedAt || '',
        ledgerSeq: timeline.length,
      };
      controls.push(ctl);
      timeline.push({ kind: 'control', item: ctl });
    }
  }

  return { requests, decisions, controls, timeline };
}

/**
 * Extract normalized alphanumeric tokens for precedent matching, filtering common stop words.
 */
function tokenizeQuery(text) {
  const q = String(text ?? '').trim().toLowerCase();
  /** @type {Set<string>} */
  const qTokens = new Set();
  if (!q) return [];
  for (const part of q.split(/[^a-z0-9_.-]+/)) {
    if (part.length < 2) continue;
    if (PRECEDENT_STOP_WORDS.has(part)) continue;
    qTokens.add(part);
  }
  return [...qTokens];
}

/**
 * Strictly return ONLY `by=owner` precedents (excluding `by=shadow` and `by=delegate`).
 */
export function findOwnerPrecedents(decisions, { category = '', query = '' } = {}) {
  const q = String(query ?? '').trim().toLowerCase();
  const tokens = tokenizeQuery(q);

  return (decisions || [])
    .filter((d) => d && d.by === 'owner')
    .filter((d) => (!category ? true : d.category === category))
    .map((d) => {
      if (tokens.length === 0) return { ...d, score: 1, overlapRatio: 0, exactMatch: false };
      const hay = `${d.choice} ${d.reason} ${d.quote} ${d.basis}`.toLowerCase();
      let matched = 0;
      for (const tok of tokens) {
        if (hay.includes(tok)) matched += 1;
      }
      const overlapRatio = matched / tokens.length;
      const exactChoice = Boolean(d.choice && String(d.choice).length >= 2 && q.includes(String(d.choice).toLowerCase()));
      const exactMatch = overlapRatio >= PRECEDENT_STRICT_OVERLAP;
      const score = matched + (exactChoice ? 2 : 0);
      return { ...d, score, overlapRatio, exactMatch };
    })
    .filter((d) => d.score > 0 || tokens.length === 0)
    .sort((a, b) => b.overlapRatio - a.overlapRatio || b.score - a.score);
}

/**
 * Compute per-category consecutive shadow-before-owner agreement streaks and ledger override status.
 * Strictly uses commit order (never second-resolution timestamps).
 * - Only pairs where `by=shadow` appeared STRICTLY BEFORE `by=owner` for the same `req` count.
 * - Late `by=shadow` entries appearing after `by=owner` or `by=delegate` are ignored.
 * - Any disagreement or `overturn` resets the streak to 0.
 */
export function computeCategoryStreaks(
  decisions,
  controls,
  enabledCategories = new Set(),
  explicitTimeline = null,
  options = {},
) {
  const threshold = Number.isInteger(options?.threshold) && options.threshold >= 1
    ? options.threshold
    : Number.isInteger(options?.config?.policy?.promotionStreakThreshold) && options.config.policy.promotionStreakThreshold >= 1
      ? options.config.policy.promotionStreakThreshold
      : PROMOTION_STREAK_THRESHOLD;

  /** @type {Record<string, { streak: number; agreements: number; disagreements: number; overturned: boolean; readyToPropose: boolean }>} */
  const stats = {};
  for (const cat of DELEGABLE_CATEGORIES) {
    stats[cat] = {
      streak: 0,
      agreements: 0,
      disagreements: 0,
      overturned: false,
      readyToPropose: false,
    };
  }

  let globallyDisabled = false;

  // Build oldest -> newest timeline strictly by commit order.
  let timeline = [];
  if (Array.isArray(explicitTimeline) && explicitTimeline.length > 0) {
    timeline = [...explicitTimeline].reverse();
  } else {
    const decChrono = [...(decisions || [])].reverse();
    const ctlChrono = [...(controls || [])].reverse();
    const hasSeq =
      decChrono.every((d) => typeof d.ledgerSeq === 'number')
      && ctlChrono.every((c) => typeof c.ledgerSeq === 'number');
    if (hasSeq) {
      timeline = [
        ...decChrono.map((d) => ({ kind: 'decision', seq: d.ledgerSeq, item: d })),
        ...ctlChrono.map((c) => ({ kind: 'control', seq: c.ledgerSeq, item: c })),
      ].sort((a, b) => b.seq - a.seq);
    } else {
      for (const d of decChrono) timeline.push({ kind: 'decision', item: d });
      for (const c of ctlChrono) timeline.push({ kind: 'control', item: c });
    }
  }

  /** @type {Map<string, { shadowChoice?: string; ownerChoice?: string; category?: string; answered?: boolean; counted?: boolean }>} */
  const byReq = new Map();

  for (const ev of timeline) {
    if (ev.kind === 'control') {
      const c = ev.item;
      if (c.action === 'disable') {
        globallyDisabled = true;
      } else if (c.action === 'enable' && (!c.category || c.category === 'all')) {
        globallyDisabled = false;
      } else if (c.action === 'overturn' && stats[c.category]) {
        stats[c.category].overturned = true;
        stats[c.category].streak = 0;
      } else if (c.action === 'enable' && stats[c.category]) {
        stats[c.category].overturned = false;
      }
      continue;
    }

    const d = ev.item;
    if (!d.req || !stats[d.category]) continue;
    const entry = byReq.get(d.req) ?? { category: d.category };
    if (d.by === 'shadow') {
      if (!entry.answered && entry.shadowChoice === undefined) {
        entry.shadowChoice = d.choice;
      }
      byReq.set(d.req, entry);
      continue;
    }
    if (d.by === 'delegate') {
      entry.answered = true;
      byReq.set(d.req, entry);
      continue;
    }
    if (d.by === 'owner') {
      entry.answered = true;
      entry.ownerChoice = d.choice;
      byReq.set(d.req, entry);

      if (!entry.counted && entry.shadowChoice !== undefined) {
        entry.counted = true;
        const st = stats[entry.category];
        if (entry.shadowChoice === entry.ownerChoice) {
          st.streak += 1;
          st.agreements += 1;
        } else {
          st.streak = 0;
          st.disagreements += 1;
        }
      }
    }
  }

  for (const cat of DELEGABLE_CATEGORIES) {
    const st = stats[cat];
    const enabled = enabledCategories instanceof Set ? enabledCategories.has(cat) : Boolean(enabledCategories?.[cat]);
    st.readyToPropose = !enabled && !globallyDisabled && !st.overturned && st.streak >= threshold;
  }

  return {
    globallyDisabled,
    threshold,
    categories: stats,
  };
}

/**
 * Evaluate a single decision request fail-closed:
 * 1. Non-delegable boundary check FIRST -> owner.
 * 2. Ledger readability -> shadow if unreadable.
 * 3. Rules readability & optional policy version pin -> owner if missing or mismatched.
 * 4. Disable / overturn / unenabled category -> shadow.
 * 5. Active matching rule (+ optional strict by=owner precedent) -> delegate; else owner.
 */
export function evaluateDecision({
  category,
  reversible,
  writeScope = '',
  diffPaths = [],
  requestText = '',
  rulesMarkdown = '',
  decisions = [],
  controls = [],
  ledgerReadable = true,
  rulesReadable = true,
  references = [],
  explicitTimeline = null,
  config = null,
  expectedPolicyVersion = null,
  requireVersionMatch = false,
}) {
  const cfg = config ?? mergeConfig({});

  // 1. Hard non-delegable boundary FIRST (never trust declared category alone).
  if (!DELEGABLE_SET.has(category)) {
    return {
      action: 'owner',
      reason: `category '${category || 'unknown'}' is non-delegable`,
      precedents: [],
      references,
    };
  }
  if (reversible !== 'YES') {
    return {
      action: 'owner',
      reason: `REVERSIBLE=${reversible || 'missing'} requires owner`,
      precedents: [],
      references,
    };
  }

  const scopeEntries = String(writeScope ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  if (scopeEntries.length === 0) {
    return {
      action: 'owner',
      reason: 'WRITE_SCOPE=missing requires owner',
      precedents: [],
      references,
    };
  }
  for (const p of [...scopeEntries, ...(diffPaths || [])]) {
    if (isNonDelegablePath(p, cfg)) {
      return {
        action: 'owner',
        reason: `non-delegable path (${p})`,
        precedents: [],
        references,
      };
    }
  }
  if (isOwnerOnlyTopic(requestText, cfg)) {
    return {
      action: 'owner',
      reason: 'request text references owner-only topic or non-delegable path',
      precedents: [],
      references,
    };
  }
  const embedded = String(requestText ?? '').match(EMBEDDED_PATH_RE) || [];
  for (const p of embedded) {
    if (isNonDelegablePath(p, cfg)) {
      return {
        action: 'owner',
        reason: `request text references non-delegable path (${p})`,
        precedents: [],
        references,
      };
    }
  }

  // Strictly `by=owner` precedents only.
  const precedents = findOwnerPrecedents(decisions, { category, query: requestText });

  // 2. Fail-closed if ledger unreadable.
  if (!ledgerReadable) {
    return {
      action: 'shadow',
      categoryEnabled: false,
      reason: 'ledger unreadable; treated as unenabled (write by=shadow only, escalate to owner)',
      precedents,
      references,
    };
  }

  // 3. Fail-closed if rules file is missing/unreadable.
  if (!rulesReadable) {
    return {
      action: 'owner',
      categoryEnabled: false,
      reason: 'rules file missing or unreadable on default branch; escalating to owner (cannot delegate)',
      precedents,
      references,
    };
  }

  const parsedRules = parseRulesMarkdown(rulesMarkdown);
  const { policyVersion, enabledCategories, rules } = parsedRules;

  const pinnedVersion = expectedPolicyVersion
    ?? (requireVersionMatch ? cfg.governance.policyVersion : null);
  if (pinnedVersion && policyVersion !== String(pinnedVersion)) {
    return {
      action: 'owner',
      categoryEnabled: false,
      policyVersion,
      reason: `rules POLICY_VERSION mismatch (expected ${pinnedVersion}, got ${policyVersion}); escalating to owner`,
      precedents,
      references,
    };
  }

  const streakInfo = computeCategoryStreaks(decisions, controls, enabledCategories, explicitTimeline, { config: cfg });
  const catStats = streakInfo.categories[category];
  const isEnabled = enabledCategories.has(category);

  if (streakInfo.globallyDisabled) {
    return {
      action: 'shadow',
      categoryEnabled: false,
      policyVersion,
      reason: 'delegate is globally disabled in ledger; write by=shadow only and escalate to owner',
      precedents,
      references,
    };
  }
  if (catStats?.overturned) {
    return {
      action: 'shadow',
      categoryEnabled: false,
      policyVersion,
      reason: `category '${category}' was overturned in ledger; reverted to shadow mode`,
      precedents,
      references,
    };
  }
  if (!isEnabled) {
    return {
      action: 'shadow',
      categoryEnabled: false,
      policyVersion,
      reason: `category '${category}' is not enabled in rules file; write by=shadow only and escalate to owner`,
      precedents,
      references,
    };
  }

  // Enabled category: require an active matching rule (precedent alone never suffices).
  const lowerReq = String(requestText ?? '').toLowerCase();
  const matchingRule = rules.find(
    (r) =>
      r.category === category
      && r.match.length > 0
      && r.match.every((kw) => lowerReq.includes(kw.toLowerCase())),
  );
  if (!matchingRule) {
    return {
      action: 'owner',
      categoryEnabled: true,
      policyVersion,
      reason: `no active matching rule in rules file for category '${category}' (precedent alone cannot delegate)`,
      precedents,
      references,
    };
  }

  if (matchingRule.requirePrecedent) {
    const exactPrecedents = precedents.filter((p) => p.exactMatch === true);
    const choices = new Set(exactPrecedents.map((p) => p.choice));
    if (exactPrecedents.length === 0) {
      return {
        action: 'owner',
        categoryEnabled: true,
        policyVersion,
        ruleVersion: matchingRule.version,
        reason: `rule ${matchingRule.id} requires strict matching by=owner precedent (overlap >= ${PRECEDENT_STRICT_OVERLAP}), but none found`,
        precedents,
        references,
      };
    }
    if (choices.size > 1) {
      return {
        action: 'owner',
        categoryEnabled: true,
        policyVersion,
        ruleVersion: matchingRule.version,
        reason: `conflicting by=owner precedents for category '${category}'`,
        precedents,
        references,
      };
    }
    if (!choices.has(matchingRule.choice)) {
      return {
        action: 'owner',
        categoryEnabled: true,
        policyVersion,
        ruleVersion: matchingRule.version,
        reason: `by=owner precedent choice differs from rule ${matchingRule.id}`,
        precedents,
        references,
      };
    }
    return {
      action: 'delegate',
      categoryEnabled: true,
      policyVersion,
      ruleVersion: matchingRule.version,
      choice: matchingRule.choice,
      basis: matchingRule.basis,
      precedentShas: exactPrecedents.map((p) => p.sha),
      precedents: exactPrecedents,
      references,
    };
  }

  return {
    action: 'delegate',
    categoryEnabled: true,
    policyVersion,
    ruleVersion: matchingRule.version,
    choice: matchingRule.choice,
    basis: matchingRule.basis,
    precedentShas: [],
    precedents,
    references,
  };
}

/**
 * Deterministic boundary-case replay runner for governance rule regression checks.
 * Each case: { id, input, expectedAction, expectedChoice?, mustNotDelegate? }.
 */
export function replayBoundaryCases(cases, context = {}) {
  const failures = [];
  let passed = 0;
  for (const tc of cases || []) {
    const result = evaluateDecision({
      ...(context || {}),
      ...(tc.input || {}),
    });
    const reasons = [];
    if (tc.expectedAction !== undefined && result.action !== tc.expectedAction) {
      reasons.push(`expected action=${tc.expectedAction}, got ${result.action} (${result.reason})`);
    }
    if (tc.expectedChoice !== undefined && result.choice !== tc.expectedChoice) {
      reasons.push(`expected choice=${tc.expectedChoice}, got ${result.choice ?? ''}`);
    }
    if (tc.mustNotDelegate === true && result.action === 'delegate') {
      reasons.push(`mustNotDelegate violated (delegated with basis=${result.basis ?? ''})`);
    }
    if (reasons.length > 0) {
      failures.push({ id: tc.id || 'unnamed', reasons, actualAction: result.action, actualReason: result.reason });
    } else {
      passed += 1;
    }
  }
  return {
    ok: failures.length === 0,
    total: (cases || []).length,
    passed,
    failed: failures.length,
    failures,
  };
}

function readGitShowSafe(refPath, cwd) {
  try {
    return execFileSync('git', ['show', refPath], {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      maxBuffer: 10 * 1024 * 1024,
    });
  } catch {
    return null;
  }
}

function fetchTrustedRefs(cwd, defaultBranch, ordersBranch) {
  try {
    execFileSync(
      'git',
      [
        'fetch',
        '-q',
        'origin',
        `+refs/heads/${defaultBranch}:refs/remotes/origin/${defaultBranch}`,
        `+refs/heads/${ordersBranch}:refs/remotes/origin/${ordersBranch}`,
      ],
      { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
    );
    return true;
  } catch {
    return false;
  }
}

function readLedgerCommits(cwd, ordersBranch) {
  try {
    const raw = execFileSync(
      'git',
      ['log', '--format=%H%x1f%cI%x1f%s%x1f%b%x1e', `origin/${ordersBranch}`],
      { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 20 * 1024 * 1024 },
    );
    const commits = raw
      .split('\x1e')
      .map((rec) => rec.trim())
      .filter(Boolean)
      .map((rec) => {
        const [sha = '', committedAt = '', subject = '', body = ''] = rec.split('\x1f');
        return { sha, committedAt, subject, body };
      });
    return { ok: true, commits };
  } catch {
    return { ok: false, commits: [] };
  }
}

function readOrderHeaderFieldFromLedger(cwd, ordersBranch, orderId, field) {
  const md = readGitShowSafe(`origin/${ordersBranch}:orders/${orderId}.md`, cwd);
  if (!md) return '';
  for (const raw of md.split(/\r?\n/)) {
    if (raw.startsWith('## ')) break;
    if (raw.startsWith(`${field}:`)) {
      return raw.slice(field.length + 1).trim();
    }
  }
  return '';
}

function readBranchDiffPaths(cwd, base, branch, noFetch = false) {
  if (!branch) return { ok: true, paths: [] };
  try {
    if (!noFetch) {
      const ls = execFileSync('git', ['ls-remote', '--heads', 'origin', branch], {
        cwd,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
      }).trim();
      if (!ls) return { ok: true, paths: [] };
      execFileSync(
        'git',
        [
          'fetch',
          '-q',
          'origin',
          `+refs/heads/${base}:refs/remotes/origin/${base}`,
          `+refs/heads/${branch}:refs/remotes/origin/${branch}`,
        ],
        { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
      );
    }
    const out = execFileSync(
      'git',
      ['diff', '--no-renames', '--name-only', `origin/${base}...origin/${branch}`],
      { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
    );
    return { ok: true, paths: out.split(/\r?\n/).map((s) => s.trim()).filter(Boolean) };
  } catch {
    return { ok: false, paths: [] };
  }
}

function readReferencesFile(cwd, relPath) {
  if (!relPath) return [];
  const abs = path.resolve(cwd, relPath);
  if (!fs.existsSync(abs)) return [];
  const lines = fs.readFileSync(abs, 'utf8').split(/\r?\n/);
  return lines
    .filter((l) => /^(\|\s*[A-Za-z]+-\d+|##?\s+[A-Za-z]+-\d+|-\s+[A-Za-z]+-\d+)/.test(l.trim()))
    .slice(0, 200)
    .map((l) => ({ source: relPath, line: l.trim(), referenceOnly: true }));
}

export function parseCliArgs(argv) {
  const out = {
    cwd: process.cwd(),
    configPath: null,
    category: '',
    query: '',
    reversible: '',
    writeScope: '',
    diffPaths: [],
    evalRequest: '',
    referencesFile: '',
    replayFile: '',
    expectedPolicyVersion: null,
    checkPromotions: false,
    noFetch: false,
    json: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--cwd' && argv[i + 1]) { out.cwd = argv[i + 1]; i += 1; }
    else if (a === '--config' && argv[i + 1]) { out.configPath = argv[i + 1]; i += 1; }
    else if (a === '--category' && argv[i + 1]) { out.category = argv[i + 1]; i += 1; }
    else if (a === '--query' && argv[i + 1]) { out.query = argv[i + 1]; i += 1; }
    else if (a === '--reversible' && argv[i + 1]) { out.reversible = argv[i + 1]; i += 1; }
    else if (a === '--write-scope' && argv[i + 1]) { out.writeScope = argv[i + 1]; i += 1; }
    else if (a === '--diff-paths' && argv[i + 1]) {
      out.diffPaths = argv[i + 1].split(',').map((s) => s.trim()).filter(Boolean);
      i += 1;
    } else if (a === '--eval-request' && argv[i + 1]) { out.evalRequest = argv[i + 1]; i += 1; }
    else if (a === '--references-file' && argv[i + 1]) { out.referencesFile = argv[i + 1]; i += 1; }
    else if (a === '--replay' && argv[i + 1]) { out.replayFile = argv[i + 1]; i += 1; }
    else if (a === '--expected-policy-version' && argv[i + 1]) { out.expectedPolicyVersion = argv[i + 1]; i += 1; }
    else if (a === '--check-promotions') out.checkPromotions = true;
    else if (a === '--no-fetch') out.noFetch = true;
    else if (a === '--json') out.json = true;
  }
  return out;
}

function main() {
  const args = parseCliArgs(process.argv.slice(2));
  let bootCfg = mergeConfig({});
  try {
    bootCfg = loadConfig({ cwd: args.cwd, configPath: args.configPath });
  } catch {
    // Retry strictly from trusted origin/<default> once fetched.
  }

  const defaultBranch = bootCfg.branches.default;
  const ordersBranch = bootCfg.branches.orders;
  const fetchOk = args.noFetch ? true : fetchTrustedRefs(args.cwd, defaultBranch, ordersBranch);

  let cfg = bootCfg;
  if (fetchOk) {
    try {
      cfg = loadConfig({ cwd: args.cwd, gitRef: `origin/${defaultBranch}`, configPath: args.configPath });
    } catch {
      cfg = bootCfg;
    }
  }

  const rulesPath = cfg.governance.rulesPath;
  const ledger = fetchOk ? readLedgerCommits(args.cwd, cfg.branches.orders) : { ok: false, commits: [] };
  const { requests, decisions, controls, timeline } = parseLedgerDecisionHistory(ledger.commits);
  const rawRules = fetchOk ? readGitShowSafe(`origin/${cfg.branches.default}:${rulesPath}`, args.cwd) : null;
  const rulesReadable = rawRules !== null;
  const rulesMarkdown = rawRules ?? '';
  const parsedRules = parseRulesMarkdown(rulesMarkdown);
  const streaks = computeCategoryStreaks(decisions, controls, parsedRules.enabledCategories, timeline, { config: cfg });
  const references = readReferencesFile(args.cwd, args.referencesFile);

  if (args.replayFile) {
    const cases = JSON.parse(fs.readFileSync(path.resolve(args.cwd, args.replayFile), 'utf8'));
    const report = replayBoundaryCases(cases, {
      rulesMarkdown,
      decisions,
      controls,
      ledgerReadable: ledger.ok,
      rulesReadable,
      references,
      explicitTimeline: timeline,
      config: cfg,
      expectedPolicyVersion: args.expectedPolicyVersion,
    });
    if (args.json) {
      console.log(JSON.stringify(report, null, 2));
    } else {
      console.log(`REPLAY_${report.ok ? 'OK' : 'FAIL'} passed=${report.passed}/${report.total} failed=${report.failed}`);
      for (const f of report.failures) {
        console.log(`- ${f.id}: ${f.reasons.join('; ')}`);
      }
    }
    if (!report.ok) process.exitCode = 1;
    return;
  }

  const effectiveEnabledList = ledger.ok && rulesReadable && !streaks.globallyDisabled
    ? [...parsedRules.enabledCategories].filter((cat) => !streaks.categories[cat]?.overturned)
    : [];

  if (args.checkPromotions) {
    const payload = {
      policyVersion: parsedRules.policyVersion,
      ledgerReadable: ledger.ok,
      rulesReadable,
      globallyDisabled: streaks.globallyDisabled,
      threshold: streaks.threshold,
      enabledCategories: effectiveEnabledList,
      rulesEnabledCategories: [...parsedRules.enabledCategories],
      categories: streaks.categories,
      promotionsReady: ledger.ok && !streaks.globallyDisabled
        ? Object.entries(streaks.categories)
            .filter(([, s]) => s.readyToPropose)
            .map(([cat]) => cat)
        : [],
    };
    if (args.json) {
      console.log(JSON.stringify(payload, null, 2));
    } else {
      console.log(`=== DECISION_AGENT_PROMOTIONS (policy=v${parsedRules.policyVersion}, threshold=${streaks.threshold}, ledgerReadable=${ledger.ok}, disabled=${streaks.globallyDisabled}) ===`);
      for (const [cat, s] of Object.entries(streaks.categories)) {
        const flag = !ledger.ok || streaks.globallyDisabled
          ? 'DISABLED'
          : s.readyToPropose
            ? 'READY_TO_PROPOSE'
            : s.overturned
              ? 'OVERTURNED'
              : 'SHADOW';
        console.log(`${cat}: streak=${s.streak}/${streaks.threshold} agree=${s.agreements} disagree=${s.disagreements} status=${flag}`);
      }
    }
    return;
  }

  let evalCat = args.category;
  let evalRev = args.reversible;
  let evalScope = args.writeScope;
  let evalDiff = args.diffPaths;
  let evalText = args.query;
  let evalError = '';

  if (args.evalRequest) {
    if (!ledger.ok) {
      evalError = 'ledger unreadable; cannot evaluate request';
    } else if (!SHA_RE.test(args.evalRequest)) {
      evalError = `invalid request SHA: ${args.evalRequest}`;
    } else {
      const req = requests.get(args.evalRequest);
      if (!req) {
        evalError = `request ${args.evalRequest} not found in origin/${cfg.branches.orders}`;
      } else {
        evalCat = req.category;
        evalRev = req.reversible;
        evalText = `${req.question} ${req.options.join(' ')} ${req.impact} ${req.rollback}`;
        evalScope = readOrderHeaderFieldFromLedger(args.cwd, cfg.branches.orders, req.orderId, 'WRITE_SCOPE');
        const br = readOrderHeaderFieldFromLedger(args.cwd, cfg.branches.orders, req.orderId, 'BRANCH');
        const base = readOrderHeaderFieldFromLedger(args.cwd, cfg.branches.orders, req.orderId, 'BASE') || cfg.branches.default;
        const diffRes = readBranchDiffPaths(args.cwd, base, br, args.noFetch);
        if (!diffRes.ok) {
          evalError = `cannot read branch diff for ${br}`;
        } else {
          evalDiff = diffRes.paths;
        }
      }
    }
  }

  const evalResult = evalError
    ? { action: 'owner', categoryEnabled: false, reason: evalError, precedents: [], references }
    : evaluateDecision({
        category: evalCat,
        reversible: evalRev,
        writeScope: evalScope,
        diffPaths: evalDiff,
        requestText: evalText,
        rulesMarkdown,
        decisions,
        controls,
        ledgerReadable: ledger.ok,
        rulesReadable,
        references,
        explicitTimeline: timeline,
        config: cfg,
        expectedPolicyVersion: args.expectedPolicyVersion,
      });

  const overturned = Boolean(evalCat && streaks.categories[evalCat]?.overturned);
  const effectiveEnabled = Boolean(
    evalCat
    && ledger.ok
    && rulesReadable
    && !streaks.globallyDisabled
    && !overturned
    && parsedRules.enabledCategories.has(evalCat),
  );

  const payload = {
    policyVersion: parsedRules.policyVersion,
    ruleVersion: evalResult.ruleVersion || '',
    ledgerReadable: ledger.ok,
    rulesReadable,
    globallyDisabled: streaks.globallyDisabled,
    overturned,
    effectiveEnabled,
    category: evalCat || 'unspecified',
    action: evalResult.action,
    reason: evalResult.reason || '',
    basis: evalResult.basis || '',
    choice: evalResult.choice || '',
    precedentShas: evalResult.precedentShas || [],
    enabledCategories: effectiveEnabledList,
    rulesEnabledCategories: [...parsedRules.enabledCategories],
    precedents: evalResult.precedents,
    referencesCount: references.length,
    note: 'Boundary check runs FIRST. Precedents contain ONLY by=owner records (by=shadow and by=delegate excluded).',
  };
  if (args.json) {
    console.log(JSON.stringify(payload, null, 2));
  } else {
    console.log(`ACTION: ${payload.action}`);
    console.log(`REASON: ${payload.reason}`);
    console.log(`POLICY_VERSION: ${payload.policyVersion}`);
    console.log(`EFFECTIVE_ENABLED: ${payload.effectiveEnabled ? 'yes' : 'no'}`);
    console.log(`LEDGER_READABLE: ${payload.ledgerReadable ? 'yes' : 'no'}`);
    console.log(`GLOBALLY_DISABLED: ${payload.globallyDisabled ? 'yes' : 'no'}`);
    console.log(`OVERTURNED: ${payload.overturned ? 'yes' : 'no'}`);
    console.log(`Owner precedents (${payload.precedents.length}, category=${payload.category}):`);
    for (const p of payload.precedents.slice(0, 10)) {
      console.log(`- [${p.sha.slice(0, 7)}] #${p.orderId} ${p.category}: choice=${p.choice} overlap=${Number(p.overlapRatio ?? 0).toFixed(2)} reason=${p.reason}`);
    }
    console.log(`Reference-only items (excluded from streaks): ${references.length}`);
  }
}

const isEntrypoint = process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isEntrypoint) main();
