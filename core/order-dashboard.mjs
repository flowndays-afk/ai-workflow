#!/usr/bin/env node
// Read-only GitHub pinned Issue dashboard & deduplicated mobile alert notifier.
// Zero external dependencies; never writes to Git branches or prints secrets.

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { loadConfig, mergeConfig } from './config-loader.mjs';
import {
  DUPLICATE_PRIORITY_PREFIX,
  compareByEffectivePriority,
  compareOrderIds,
  computeBasePriority,
  evaluateOrderSchedule,
  formatInheritanceSource,
  formatPrioritySummary,
  ledgerEventState,
  parseAfterDependencies,
  parseHeaderPriorityValue,
} from './order-priority.mjs';

export const DASHBOARD_MARKER = '<!-- ai-workflow-order-dashboard -->';
export const DASHBOARD_LABEL = 'order-dashboard';
export const DASHBOARD_TITLE = '[Dashboard] Active Work Orders';
export const DEFAULT_STALE_MINUTES = 30;
export const DEFAULT_OWNER = '';
export const DEFAULT_TIMEZONE = 'UTC';
export const CLIENTS = /** @type {const} */ (['antigravity', 'claude', 'codex']);
export const ALERT_KEYS_MARKER_PREFIX = '<!-- ai-workflow-alert-keys:';
export const TRUSTED_COMMENT_ASSOCIATIONS = new Set(['OWNER', 'MEMBER', 'COLLABORATOR']);

function getLocalFormatter(timeZone = DEFAULT_TIMEZONE) {
  return new Intl.DateTimeFormat('sv-SE', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  });
}

function getTzLabel(ms, timeZone = DEFAULT_TIMEZONE) {
  try {
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone,
      timeZoneName: 'short',
    }).formatToParts(new Date(ms));
    return parts.find((p) => p.type === 'timeZoneName')?.value || timeZone;
  } catch {
    return timeZone;
  }
}

const HEADER_KEYS = new Set([
  'ID',
  'TITLE',
  'BASE',
  'BRANCH',
  'VERSION',
  'PRIORITY',
  'COMPLEXITY',
  'RISK',
  'WORKFLOW',
  'AFTER',
  'MERGE_POLICY',
  'MERGE_CLASS',
  'DECISION_BASIS',
  'REVERSIBLE',
  'DECISION_NEEDED',
  'DECISION_IMPACT',
  'DECISION_RECOMMENDATION',
  'DEPLOY',
  'BUILDER',
  'REVIEWER',
  'BUILDER_MODEL',
  'REVIEWER_MODEL',
  'MODEL',
  'REVIEW_MODEL',
  'LANE',
  'BATCH-WO',
]);

export const LEGACY_MERGE_CUTOFF_ID = 0;

/**
 * Return true for legacy order IDs (<= cutoff or non-numeric like "39a").
 * @param {string} raw
 * @param {number} [cutoffId]
 * @returns {boolean}
 */
export function isLegacyOrderId(raw, cutoffId = LEGACY_MERGE_CUTOFF_ID) {
  const s = String(raw ?? '').trim().replace(/^#/, '');
  if (!/^[1-9][0-9]*$/.test(s)) return true;
  return Number(s) <= cutoffId;
}

/**
 * Return true when a decision field is empty or a placeholder (TBD/TODO/pending/etc.).
 * @param {string | undefined} raw
 * @returns {boolean}
 */
export function isPlaceholderValue(raw) {
  const trimmed = String(raw ?? '').trim();
  if (!trimmed) return true;
  const lower = trimmed.toLowerCase();
  if (/^(tbd|todo|n\/a|na|none|null|unknown|pending|-|--|\?)$/.test(lower)) return true;
  if (/^(tbd|todo|pending)[:/ -]/.test(lower)) return true;
  return false;
}

/**
 * Normalize an order ID like "07" -> "7" while keeping suffixes like "39a".
 * @param {string} raw
 * @returns {string}
 */
export function normalizeOrderId(raw) {
  return String(raw ?? '').trim().replace(/^#/, '').replace(/^0+(\d)/, '$1');
}

/**
 * Parse key-value header lines from orders/<ID>.md before the first markdown heading.
 * Preserves duplicate PRIORITY declarations using DUPLICATE_PRIORITY_PREFIX instead of overwriting.
 * @param {string} markdown
 * @returns {Record<string, string>}
 */
export function parseOrderHeader(markdown) {
  /** @type {Record<string, string>} */
  const header = {};
  /** @type {string[]} */
  const priorityValues = [];
  const lines = String(markdown ?? '').split(/\r?\n/);
  for (const rawLine of lines) {
    const line = rawLine.replace(/\r$/, '');
    if (line.startsWith('## ')) break;
    const match = line.match(/^([A-Z_]+|BATCH-WO):(.*)$/);
    if (!match) continue;
    const key = match[1] ?? '';
    const value = (match[2] ?? '').trim();
    if (!HEADER_KEYS.has(key)) continue;
    if (key === 'PRIORITY') {
      priorityValues.push(value);
      header.PRIORITY = priorityValues.length > 1
        ? `${DUPLICATE_PRIORITY_PREFIX} ${priorityValues.join(' | ')}`
        : value;
    } else {
      header[key] = value;
    }
  }
  return header;
}

/**
 * Neutralize accidental @mentions in untrusted text (commit titles, PR titles, block reasons).
 * @param {string} text
 * @returns {string}
 */
export function escapeMentions(text) {
  return String(text ?? '').replace(/@([A-Za-z0-9_.-]+)/g, '@\u200b$1');
}

/**
 * Split comma-separated AFTER dependencies into trimmed exact IDs.
 * @param {string | undefined} raw
 * @returns {string[]}
 */
export function parseAfterList(raw) {
  return parseAfterDependencies(raw);
}

/**
 * Format a timestamp (ms) in the configured IANA timezone.
 * @param {number} ms
 * @param {string} [timeZone]
 * @returns {string}
 */
export function formatLocalTime(ms, timeZone = DEFAULT_TIMEZONE) {
  const parts = getLocalFormatter(timeZone).formatToParts(new Date(ms));
  const map = Object.fromEntries(parts.map((p) => [p.type, p.value]));
  return `${map.year ?? '0000'}-${map.month ?? '00'}-${map.day ?? '00'} ${map.hour ?? '00'}:${map.minute ?? '00'} ${getTzLabel(ms, timeZone)}`;
}

/**
 * Format a timestamp (ms) as YYYY-MM-DD in the configured IANA timezone.
 * @param {number} ms
 * @param {string} [timeZone]
 * @returns {string}
 */
export function formatLocalDate(ms, timeZone = DEFAULT_TIMEZONE) {
  const parts = getLocalFormatter(timeZone).formatToParts(new Date(ms));
  const map = Object.fromEntries(parts.map((p) => [p.type, p.value]));
  return `${map.year ?? '0000'}-${map.month ?? '00'}-${map.day ?? '00'}`;
}

/**
 * Format elapsed minutes as a compact Chinese duration string.
 * @param {number | null} minutes
 * @returns {string}
 */
export function formatElapsed(minutes) {
  if (minutes === null || !Number.isFinite(minutes) || minutes < 0) return '-';
  if (minutes < 1) return '<1m';
  if (minutes < 60) return `${Math.floor(minutes)}m`;
  const hours = Math.floor(minutes / 60);
  const mins = Math.floor(minutes % 60);
  if (hours < 48) {
    return mins > 0 ? `${hours}h ${mins}m` : `${hours}h`;
  }
  const days = Math.floor(hours / 24);
  const remHours = hours % 24;
  return remHours > 0 ? `${days}d ${remHours}h` : `${days}d`;
}

/**
 * Parse work-orders ledger commits (newest first) matching handshake.sh semantics.
 * @param {Array<{ sha: string; subject: string; body?: string; committedAt: string }>} commits
 * @param {Record<string, Record<string, string>>} headersById
 * @returns {Array<{
 *   id: string;
 *   title: string;
 *   base: string;
 *   branch: string;
 *   workflow: string;
 *   priority: string;
 *   priorityInfo?: ReturnType<typeof parseHeaderPriorityValue>;
 *   declaredPriority?: 'P0' | 'P1' | 'P2' | 'P3' | null;
 *   baseEffectivePriority?: 'P0' | 'P1' | 'P2' | 'P3' | null;
 *   priorityOrigin?: import('./order-priority.mjs').PriorityOrigin;
 *   priorityWarning?: string | null;
 *   complexity: string;
 *   risk: string;
 *   after: string[];
 *   mergePolicy: string;
 *   mergeClass?: string;
 *   decisionBasis?: string;
 *   reversible?: string;
 *   decisionNeeded?: string;
 *   decisionImpact?: string;
 *   decisionRecommendation?: string;
 *   deploy: string;
 *   builderModel: string;
 *   reviewerModel: string;
 *   state: 'NEW' | 'CLAIMED' | 'BLOCKED' | 'DONE' | 'CANCELLED';
 *   builder: string;
 *   builderStatus: 'OPEN' | 'PENDING' | 'STARTED' | 'LEGACY';
 *   builderClaim: string | null;
 *   reviewer: string;
 *   reviewerStatus: 'OPEN' | 'PENDING' | 'STARTED' | 'LEGACY';
 *   reviewerClaim: string | null;
 *   reviewerClaimed?: boolean;
 *   blockReason: string | null;
 *   blockKind?: 'decision' | 'stalled' | null;
 *   decisionRequest?: {
 *     sha: string;
 *     category: string;
 *     question: string;
 *     options: string[];
 *     reversible: string;
 *     recommendation: string;
 *     impact: string;
 *     rollback: string;
 *   } | null;
 *   decisionRecord?: {
 *     sha: string;
 *     by: string;
 *     category: string;
 *     choice: string;
 *     matchedRecommendation: string;
 *     reason: string;
 *     basis: string;
 *     req: string;
 *     committedAt?: string;
 *   } | null;
 *   shadowRecord?: {
 *     sha: string;
 *     by: string;
 *     category: string;
 *     choice: string;
 *     matchedRecommendation: string;
 *     reason: string;
 *     basis: string;
 *     req: string;
 *     committedAt?: string;
 *   } | null;
 *   delegateDecisions?: Array<{
 *     sha: string;
 *     orderId: string;
 *     category: string;
 *     choice: string;
 *     reason: string;
 *     basis: string;
 *     req: string;
 *     committedAt: string;
 *     overturned: boolean;
 *   }>;
 *   lastLedgerAt: string | null;
 *   lastLedgerSubject: string | null;
 *   amendedAt?: string | null;
 *   amendHead?: string | null;
 *   stackOn?: string | null;
 *   stackBase?: string | null;
 * }>}
 */
export function parseLedgerCommits(commits, headersById) {
  /**
   * Parse `KEY: value` lines from a commit body into a map.
   * @param {string | undefined} body
   * @returns {Record<string, string>}
   */
  const parseBodyFields = (body) => {
    /** @type {Record<string, string>} */
    const out = {};
    for (const raw of String(body ?? '').split(/\r?\n/)) {
      const m = raw.match(/^([A-Za-z_]+)[:=]\s*(.*)$/);
      if (m && m[1]) out[m[1]] = (m[2] ?? '').trim();
    }
    return out;
  };

  /** @type {Set<string>} */
  const overturnedDecisionShas = new Set();
  for (const commit of [...(commits || [])].reverse()) {
    const subj = String(commit?.subject ?? '').trim();
    if (!subj.startsWith('[ORDER:DELEGATE_CONTROL]')) continue;
    const bf = parseBodyFields(commit?.body);
    if (bf.action === 'overturn' && bf.decision_sha) {
      overturnedDecisionShas.add(bf.decision_sha);
    } else if (bf.action === 'resolve-overturn' && bf.decision_sha) {
      overturnedDecisionShas.delete(bf.decision_sha);
    }
  }

  const ids = Object.keys(headersById).map((k) => String(k).trim().replace(/^#/, '')).sort(compareOrderIds);
  const results = [];

  for (const id of ids) {
    const header = headersById[id] ?? {};
    /** @type {'NEW' | 'CLAIMED' | 'BLOCKED' | 'DONE' | 'CANCELLED'} */
    let state = 'NEW';
    let stateResolved = false;
    let builder = header.BUILDER && header.BUILDER !== '-' ? header.BUILDER : 'OPEN';
    /** @type {'OPEN' | 'PENDING' | 'STARTED' | 'LEGACY'} */
    let builderStatus = builder === 'OPEN' ? 'OPEN' : 'LEGACY';
    /** @type {string | null} */
    let builderClaim = null;
    let builderResolved = false;

    let reviewer = header.REVIEWER && header.REVIEWER !== '-' ? header.REVIEWER : 'OPEN';
    /** @type {'OPEN' | 'PENDING' | 'STARTED' | 'LEGACY'} */
    let reviewerStatus = reviewer === 'OPEN' ? 'OPEN' : 'LEGACY';
    /** @type {string | null} */
    let reviewerClaim = null;
    let reviewerClaimed = false;
    let reviewerResolved = false;

    /** @type {string | null} */
    let blockReason = null;
    /** @type {'decision' | 'stalled' | null} */
    let blockKind = null;
    /** @type {{ sha: string; category: string; question: string; options: string[]; reversible: string; recommendation: string; impact: string; rollback: string } | null} */
    let decisionRequest = null;
    /** @type {Array<{ sha: string; by: string; category: string; choice: string; matchedRecommendation: string; reason: string; basis: string; req: string; committedAt: string }>} */
    const decisionRecords = [];
    /** @type {string | null} */
    let lastLedgerAt = null;
    /** @type {string | null} */
    let lastLedgerSubject = null;
    /** @type {string | null} */
    let amendedAt = null;
    /** @type {string | null} */
    let amendHead = null;
    /** @type {string | null} */
    let stackOn = null;
    /** @type {string | null} */
    let stackBase = null;

    for (const commit of commits) {
      const tokens = String(commit.subject ?? '').trim().split(/\s+/);
      const tag = tokens[0] ?? '';
      const rawCommitId = tokens[1] ?? '';
      if (`#${rawCommitId}` !== `#${id}`) continue;

      if (!lastLedgerAt && commit.committedAt) {
        lastLedgerAt = commit.committedAt;
        lastLedgerSubject = commit.subject;
      }

      if (tag === '[ORDER:DECISION]') {
        const bf = parseBodyFields(commit.body);
        decisionRecords.push({
          sha: commit.sha,
          by: bf.by || '',
          category: bf.category || '',
          choice: bf.choice || '',
          matchedRecommendation: bf.matched_recommendation || '',
          reason: bf.reason || '',
          basis: bf.basis || '',
          req: bf.req || '',
          committedAt: commit.committedAt || '',
        });
      }

      if (!stateResolved) {
        const eventState = ledgerEventState(tokens);
        if (eventState) {
          state = eventState;
          stateResolved = true;
          if (eventState === 'BLOCKED') {
            blockReason = tokens.slice(2).join(' ').trim() || null;
            const bf = parseBodyFields(commit.body);
            if (bf.KIND === 'decision' || tokens.includes('kind=decision')) {
              blockKind = 'decision';
              const options = String(bf.OPTIONS ?? '')
                .split('|')
                .map((s) => s.trim())
                .filter(Boolean);
              decisionRequest = {
                sha: commit.sha,
                category: bf.CATEGORY || '',
                question: bf.QUESTION || blockReason || '',
                options,
                reversible: bf.REVERSIBLE || '',
                recommendation: bf.RECOMMENDATION || '',
                impact: bf.IMPACT || '',
                rollback: bf.ROLLBACK || '',
              };
            } else if (bf.KIND === 'stalled' || tokens.includes('kind=stalled')) {
              blockKind = 'stalled';
            }
          }
        }
      }

      // A malformed AMEND must not hide the valid one below it.
      if (!amendedAt && tag === '[ORDER:AMEND]' && ledgerEventState(tokens)) {
        amendedAt = commit.committedAt || null;
        const head = (tokens[4] ?? '').match(/^head=([0-9a-f]{64}|[0-9a-f]{40})$/);
        amendHead = head ? (head[1] ?? null) : null;
      }

      if (!builderResolved) {
        if (tag === '[ORDER:RELEASE]' && tokens[2] === 'role=builder') {
          builder = 'OPEN';
          builderStatus = 'OPEN';
          builderClaim = null;
          builderResolved = true;
        } else if (tag === '[ORDER:TAKEOVER]' && tokens[2] === 'role=builder') {
          const agentTok = tokens[3] ?? '';
          builder = /^agent=(codex|claude|antigravity)$/.test(agentTok)
            ? agentTok.slice(6)
            : 'unknown';
          builderStatus = 'STARTED';
          builderClaim = commit.sha;
          builderResolved = true;
        } else if (tag === '[ORDER:START]' && tokens[2] === 'role=builder') {
          const agentTok = tokens[3] ?? '';
          const claimTok = tokens[4] ?? '';
          builder = agentTok.startsWith('agent=') ? agentTok.slice(6) : 'unknown';
          builderStatus = 'STARTED';
          builderClaim = claimTok.startsWith('claim=') ? claimTok.slice(6) : commit.sha;
          builderResolved = true;
        } else if (tag === '[ORDER:CLAIM]') {
          const agentTok = tokens[2] ?? '';
          builder = /^agent=(codex|claude|antigravity)$/.test(agentTok)
            ? agentTok.slice(6)
            : header.BUILDER || 'unknown';
          builderStatus = tokens.length === 4 && tokens[3] === 'pending' ? 'PENDING' : 'LEGACY';
          builderClaim = commit.sha;
          builderResolved = true;
          const bf = parseBodyFields(commit.body);
          if (bf.stack_on) stackOn = bf.stack_on;
          if (bf.stack_base) stackBase = bf.stack_base;
        }
      }

      if (!reviewerResolved) {
        if (tag === '[ORDER:RELEASE]' && tokens[2] === 'role=reviewer') {
          reviewer = 'OPEN';
          reviewerStatus = 'OPEN';
          reviewerClaim = null;
          reviewerClaimed = false;
          reviewerResolved = true;
        } else if (tag === '[ORDER:TAKEOVER]' && tokens[2] === 'role=reviewer') {
          const agentTok = tokens[3] ?? '';
          reviewer = /^agent=(codex|claude|antigravity)$/.test(agentTok)
            ? agentTok.slice(6)
            : 'unknown';
          reviewerStatus = 'STARTED';
          reviewerClaim = commit.sha;
          reviewerClaimed = true;
          reviewerResolved = true;
        } else if (tag === '[ORDER:START]' && tokens[2] === 'role=reviewer') {
          const agentTok = tokens[3] ?? '';
          const claimTok = tokens[4] ?? '';
          reviewer = agentTok.startsWith('agent=') ? agentTok.slice(6) : 'unknown';
          reviewerStatus = 'STARTED';
          reviewerClaim = claimTok.startsWith('claim=') ? claimTok.slice(6) : commit.sha;
          reviewerClaimed = true;
          reviewerResolved = true;
        } else if (tag === '[ORDER:REVIEWER]') {
          const agentTok = tokens[2] ?? '';
          reviewer = /^agent=(codex|claude|antigravity)$/.test(agentTok)
            ? agentTok.slice(6)
            : header.REVIEWER || 'unknown';
          reviewerStatus = tokens.length === 4 && tokens[3] === 'pending' ? 'PENDING' : 'LEGACY';
          reviewerClaim = commit.sha;
          reviewerClaimed = true;
          reviewerResolved = true;
        }
      }
    }

    const priorityInfo = parseHeaderPriorityValue(header.PRIORITY);
    const basePriority = computeBasePriority(id, priorityInfo, state);

    const finalDecisionRecord = decisionRequest
      ? decisionRecords.find((d) => d.req === decisionRequest.sha && (d.by === 'owner' || d.by === 'delegate')) ?? null
      : decisionRecords.find((d) => d.by === 'owner' || d.by === 'delegate') ?? null;
    // Strict shadow isolation: NEVER expose shadow judgement before owner/delegate answers.
    const revealedShadowRecord = decisionRequest && finalDecisionRecord
      ? decisionRecords.find((d) => d.req === decisionRequest.sha && d.by === 'shadow') ?? null
      : null;
    const delegateDecisions = decisionRecords
      .filter((d) => d.by === 'delegate')
      .map((d) => ({
        sha: d.sha,
        orderId: id,
        category: d.category,
        choice: d.choice,
        reason: d.reason,
        basis: d.basis,
        req: d.req,
        committedAt: d.committedAt,
        overturned: overturnedDecisionShas.has(d.sha),
      }));

    results.push({
      id,
      title: header.TITLE || `(Untitled Order #${id})`,
      base: header.BASE || 'main',
      branch: header.BRANCH || '',
      workflow: header.WORKFLOW || 'CROSS',
      priority: header.PRIORITY || '-',
      priorityInfo,
      declaredPriority: basePriority.declaredPriority,
      baseEffectivePriority: basePriority.baseEffectivePriority,
      priorityOrigin: basePriority.priorityOrigin,
      priorityWarning: basePriority.priorityWarning,
      complexity: header.COMPLEXITY || '-',
      risk: header.RISK || '-',
      after: parseAfterList(header.AFTER),
      mergePolicy: header.MERGE_POLICY || (!isLegacyOrderId(id) || header.WORKFLOW === 'CRITICAL' || header.RISK === 'R3' ? 'HUMAN_APPROVAL' : 'AUTO_AFTER_PASS'),
      mergeClass: header.MERGE_CLASS || '',
      decisionBasis: header.DECISION_BASIS || '',
      reversible: header.REVERSIBLE || '',
      decisionNeeded: header.DECISION_NEEDED || '',
      decisionImpact: header.DECISION_IMPACT || '',
      decisionRecommendation: header.DECISION_RECOMMENDATION || '',
      deploy: header.DEPLOY || 'NO',
      builderModel: header.BUILDER_MODEL || header.MODEL || '-',
      reviewerModel: header.REVIEWER_MODEL || header.REVIEW_MODEL || header.MODEL || '-',
      state,
      builder,
      builderStatus,
      builderClaim,
      reviewer,
      reviewerStatus,
      reviewerClaim,
      reviewerClaimed,
      blockReason,
      blockKind,
      decisionRequest,
      decisionRecord: finalDecisionRecord,
      shadowRecord: revealedShadowRecord,
      delegateDecisions,
      lastLedgerAt,
      lastLedgerSubject,
      amendedAt,
      amendHead,
      stackOn,
      stackBase,
    });
  }

  return results;
}

/**
 * Keep only branch commits (newest first) made after the owner amended the order.
 * Verdicts and READY signals from before the amendment no longer count.
 * @template {{ sha: string }} T
 * @param {T[]} commits
 * @param {string | null | undefined} amendHead branch tip recorded by the newest [ORDER:AMEND]
 * @returns {T[]}
 */
export function commitsSinceAmend(commits, amendHead) {
  const idx = amendHead ? commits.findIndex((c) => c.sha === amendHead) : -1;
  return idx === -1 ? commits : commits.slice(0, idx);
}

const NOISE_SIGNAL_RE = /^\[(HEARTBEAT|PING)(?::|\])/;
const REAL_SIGNAL_RE = /^\[(BUILD:READY:\d+|BUILD:MINOR_FIX|BUILD:ABORT|REVIEW:FIX:\d+|REVIEW:PASS|REVIEW:ESCALATE|SYNC:[A-Z_]+:(?:BUILDER|REVIEWER))\]/;

/**
 * Inspect branch commits (newest first) and return latest meaningful protocol signal.
 * Skips HEARTBEAT and PING commits so they never mask READY / MINOR_FIX / FIX / PASS / ABORT / ESCALATE / SYNC.
 * @param {Array<{ sha: string; subject: string; body?: string; committedAt: string }>} commits
 * @returns {{
 *   tag: string;
 *   kind: 'READY' | 'FIX' | 'PASS' | 'ABORT' | 'ESCALATE' | 'SYNC_BUILDER' | 'SYNC_REVIEWER';
 *   round: number | null;
 *   mergeDirective: 'HOLD' | 'squash' | null;
 *   deployDirective: string | null;
 *   readySha?: string | null;
 *   baseSha?: string | null;
 *   reviewerAgent?: string | null;
 *   passBindingValid?: boolean;
 *   sha: string;
 *   committedAt: string;
 *   subject: string;
 *   summary: string;
 *   source: 'commit' | 'pr_comment';
 * } | null}
 */
export function parseBranchSignal(commits) {
  for (let i = 0; i < commits.length; i += 1) {
    const commit = commits[i];
    if (!commit) continue;
    const subject = String(commit.subject ?? '').trim();
    if (!subject || NOISE_SIGNAL_RE.test(subject)) continue;

    const match = subject.match(REAL_SIGNAL_RE);
    if (!match) continue;

    const tag = match[1] ?? '';
    let fullText = `${subject}\n${String(commit.body ?? '')}`;

    /** @type {'READY' | 'FIX' | 'PASS' | 'ABORT' | 'ESCALATE' | 'SYNC_BUILDER' | 'SYNC_REVIEWER'} */
    let kind = 'READY';
    /** @type {number | null} */
    let round = null;

    if (tag.startsWith('BUILD:READY:')) {
      kind = 'READY';
      round = Number(tag.split(':')[2]);
    } else if (tag === 'BUILD:MINOR_FIX') {
      // Single allowlisted post-PASS minor fix must sit directly on top of [REVIEW:PASS]
      // and inherits MERGE / DEPLOY / READY / BASE / REVIEWER from that PASS commit.
      const nextCommit = commits[i + 1];
      const nextSubject = String(nextCommit?.subject ?? '').trim();
      if (!nextCommit || !nextSubject.startsWith('[REVIEW:PASS]')) return null;
      kind = 'PASS';
      fullText = `${nextSubject}\n${String(nextCommit.body ?? '')}`;
    } else if (tag.startsWith('REVIEW:FIX:')) {
      kind = 'FIX';
      round = Number(tag.split(':')[2]);
    } else if (tag === 'REVIEW:PASS') {
      kind = 'PASS';
    } else if (tag === 'BUILD:ABORT') {
      kind = 'ABORT';
    } else if (tag === 'REVIEW:ESCALATE') {
      kind = 'ESCALATE';
    } else if (tag.endsWith(':BUILDER')) {
      kind = 'SYNC_BUILDER';
    } else if (tag.endsWith(':REVIEWER')) {
      kind = 'SYNC_REVIEWER';
    }

    /** @type {'HOLD' | 'squash' | null} */
    let mergeDirective = null;
    if (/^MERGE:\s*HOLD\b/im.test(fullText)) {
      mergeDirective = 'HOLD';
    } else if (/^MERGE:\s*squash\b/im.test(fullText)) {
      mergeDirective = 'squash';
    }

    const deployMatch = fullText.match(/^DEPLOY:\s*(\S+)/im);
    const deployDirective = deployMatch ? (deployMatch[1] ?? null) : null;

    const lines = fullText.split(/\r?\n/);
    let readyCount = 0;
    let baseCount = 0;
    let reviewerCount = 0;
    let bindingBad = false;
    /** @type {string | null} */
    let readySha = null;
    /** @type {string | null} */
    let baseSha = null;
    /** @type {string | null} */
    let reviewerAgent = null;
    for (const rawLine of lines) {
      if (/^READY:/.test(rawLine)) {
        readyCount += 1;
        const m = rawLine.match(/^READY: ([0-9a-f]{64}|[0-9a-f]{40})\s*$/);
        if (!m) bindingBad = true;
        else readySha = m[1] ?? null;
      }
      if (/^BASE:/.test(rawLine)) {
        baseCount += 1;
        const m = rawLine.match(/^BASE: ([0-9a-f]{64}|[0-9a-f]{40})\s*$/);
        if (!m) bindingBad = true;
        else baseSha = m[1] ?? null;
      }
      if (/^REVIEWER:/.test(rawLine)) {
        reviewerCount += 1;
        const m = rawLine.match(/^REVIEWER: (claude|codex|antigravity)\s*$/);
        if (!m) bindingBad = true;
        else reviewerAgent = m[1] ?? null;
      }
    }
    const passBindingValid =
      !bindingBad && readyCount === 1 && baseCount === 1 && reviewerCount === 1 &&
      Boolean(readySha && baseSha && reviewerAgent);

    const summary = subject.replace(/^\[[^\]]+\]\s*/, '').trim() || tag;

    return {
      tag,
      kind,
      round,
      mergeDirective,
      deployDirective,
      readySha,
      baseSha,
      reviewerAgent,
      passBindingValid,
      sha: String(commit.sha ?? '').slice(0, 7),
      committedAt: commit.committedAt || '',
      subject,
      summary,
      source: /** @type {'commit' | 'pr_comment'} */ ('commit'),
    };
  }
  return null;
}

/**
 * Parse the latest trusted non-bot protocol signal posted in PR comments.
 * Ignores bot authors, untrusted author associations, fenced code blocks, and blockquotes.
 * @param {Array<{ id?: number; body?: string; createdAt?: string; authorLogin?: string; authorType?: string; authorAssociation?: string }>} comments
 * @param {number} prNumber
 * @param {string} headSha
 * @param {string | null} [latestAt]
 * @returns {ReturnType<typeof parseBranchSignal>}
 */
export function parsePrCommentSignal(comments, prNumber, headSha, latestAt = null) {
  if (!Array.isArray(comments) || comments.length === 0) return null;

  const sorted = [...comments].sort((a, b) => {
    const ta = Date.parse(a?.createdAt || '') || 0;
    const tb = Date.parse(b?.createdAt || '') || 0;
    return tb - ta;
  });

  for (const comment of sorted) {
    if (!comment) continue;
    const login = String(comment.authorLogin ?? '');
    if (
      comment.authorType === 'Bot' ||
      login.endsWith('[bot]') ||
      login === 'github-actions'
    ) {
      continue;
    }
    const assoc = String(comment.authorAssociation ?? '').trim();
    if (!TRUSTED_COMMENT_ASSOCIATIONS.has(assoc.toUpperCase())) {
      continue;
    }

    const timestamp = Date.parse(comment.createdAt || '');
    if (!Number.isFinite(timestamp) || (latestAt && !(timestamp > Date.parse(latestAt)))) continue;
    const activeLines = [];
    let fence = '';
    for (const raw of String(comment.body ?? '').split(/\r?\n/)) {
      const marker = raw.match(/^ {0,3}(`{3,}|~{3,})(.*)$/);
      if (fence) {
        if (marker && marker[1].startsWith(fence) && !marker[2].trim()) fence = '';
        continue;
      }
      if (marker) { fence = marker[1]; continue; }
      if (/^(?: {4}| {0,3}\t|\s*>)/.test(raw)) continue;
      if (raw.trim()) activeLines.push(raw.trim());
    }

    let matchedLine = '';
    let match = null;
    for (const line of activeLines) {
      const m = line.match(REAL_SIGNAL_RE);
      if (m) {
        matchedLine = line;
        match = m;
        break;
      }
    }
    if (!match) continue;

    const tag = match[1] ?? '';
    const fullText = activeLines.join('\n');
    if (tag === 'REVIEW:PASS' || tag.startsWith('REVIEW:FIX:')) {
      const hashes = fullText.match(/\b[a-f0-9]{7,64}\b/gi) || [];
      if (!headSha || !hashes.some(hash => headSha.toLowerCase().startsWith(hash.toLowerCase()))) continue;
    }

    /** @type {'READY' | 'FIX' | 'PASS' | 'ABORT' | 'ESCALATE' | 'SYNC_BUILDER' | 'SYNC_REVIEWER'} */
    let kind = 'READY';
    /** @type {number | null} */
    let round = null;

    if (tag.startsWith('BUILD:READY:')) {
      kind = 'READY';
      round = Number(tag.split(':')[2]);
    } else if (tag.startsWith('REVIEW:FIX:')) {
      kind = 'FIX';
      round = Number(tag.split(':')[2]);
    } else if (tag === 'REVIEW:PASS') {
      kind = 'PASS';
    } else if (tag === 'BUILD:ABORT') {
      kind = 'ABORT';
    } else if (tag === 'REVIEW:ESCALATE') {
      kind = 'ESCALATE';
    } else if (tag.endsWith(':BUILDER')) {
      kind = 'SYNC_BUILDER';
    } else if (tag.endsWith(':REVIEWER')) {
      kind = 'SYNC_REVIEWER';
    }

    /** @type {'HOLD' | 'squash' | null} */
    let mergeDirective = null;
    if (/^MERGE:\s*HOLD\b/im.test(fullText)) {
      mergeDirective = 'HOLD';
    } else if (/^MERGE:\s*squash\b/im.test(fullText)) {
      mergeDirective = 'squash';
    }

    const deployMatch = fullText.match(/^DEPLOY:\s*(\S+)/im);
    const deployDirective = deployMatch ? (deployMatch[1] ?? null) : null;

    const summary = matchedLine.replace(/^\[[^\]]+\]\s*/, '').trim() || tag;

    return {
      tag,
      kind,
      round,
      mergeDirective,
      deployDirective,
      sha: `PR#${prNumber}`,
      committedAt: comment.createdAt || '',
      subject: matchedLine,
      summary,
      source: /** @type {'commit' | 'pr_comment'} */ ('pr_comment'),
    };
  }
  return null;
}

/**
 * Return the later of two optional ISO timestamps.
 * @param {string | null | undefined} a
 * @param {string | null | undefined} b
 * @returns {string | null}
 */
function laterIso(a, b) {
  if (!a || !b) return a || b || null;
  return Date.parse(b) > Date.parse(a) ? b : a;
}

/**
 * Pick the newer protocol signal between branch commit and PR comment timestamps.
 * @param {ReturnType<typeof parseBranchSignal>} branchSignal
 * @param {ReturnType<typeof parseBranchSignal>} prCommentSignal
 * @returns {ReturnType<typeof parseBranchSignal>}
 */
export function selectLatestSignal(branchSignal, prCommentSignal) {
  if (!branchSignal) return prCommentSignal ?? null;
  if (!prCommentSignal) return branchSignal;
  const prMs = Date.parse(prCommentSignal.committedAt || '');
  const brMs = Date.parse(branchSignal.committedAt || '');
  if (Number.isFinite(prMs) && (!Number.isFinite(brMs) || prMs > brMs)) {
    return prCommentSignal;
  }
  return branchSignal;
}

/**
 * Determine whether a client name is one of the 3 known agent clients.
 * @param {string} name
 * @returns {boolean}
 */
function isKnownClient(name) {
  return CLIENTS.includes(/** @type {any} */ (name));
}

/**
 * Format a compact role label like "antigravity(STARTED)".
 * @param {string} name
 * @param {string} status
 * @returns {string}
 */
export function formatRoleLabel(name, status) {
  if (!name || name === 'OPEN') return 'OPEN';
  if (status === 'OPEN') return name;
  return `${name} (${status})`;
}

/**
 * Determine whether an order's merged PR (with no open PR) counts as completed
 * in dashboard views. Ledger DONE, CANCELLED, and BLOCKED always take precedence (#73).
 * @param {{ state: string }} order
 * @param {unknown} openPr
 * @param {unknown} mergedPr
 * @returns {boolean}
 */
export function isMergedPendingLedger(order, openPr, mergedPr) {
  return (
    order.state !== 'DONE' &&
    order.state !== 'CANCELLED' &&
    order.state !== 'BLOCKED' &&
    Boolean(mergedPr && !openPr)
  );
}

/**
 * Classify an order into dashboard buckets, stale status, copyable command, and Layer 2 alerts.
 * @param {ReturnType<typeof parseLedgerCommits>[number]} order
 * @param {ReturnType<typeof parseBranchSignal>} signal
 * @param {{ number: number; url: string; title: string; ciStatus: string; isDraft?: boolean; baseRefName?: string; comments?: Array<any> } | null} openPr
 * @param {{ number: number; url: string; title: string; mergedAt?: string; baseRefName?: string } | null} mergedPr
 * @param {number} nowMs
 * @param {number} staleMinutes
 * @param {Set<string>} completedIds
 * @param {boolean} [signalDegraded]
 * @param {string | null} [latestBranchCommitAt]
 * @param {import('./order-priority.mjs').EvaluatedOrder | null} [scheduleInfo]
 * @returns {{
 *   order: ReturnType<typeof parseLedgerCommits>[number];
 *   signal: ReturnType<typeof parseBranchSignal>;
 *   openPr: { number: number; url: string; title: string; ciStatus: string; isDraft?: boolean; baseRefName?: string; comments?: Array<any> } | null;
 *   mergedPr: { number: number; url: string; title: string; mergedAt?: string; baseRefName?: string } | null;
 *   bucket: 'owner_action' | 'waiting_reviewer' | 'waiting_builder' | 'open_unclaimed' | 'waiting_after' | 'signal_degraded' | 'done' | 'cancelled';
 *   ownerKind: 'CRITICAL_PASS' | 'MERGE_HOLD' | 'BLOCKED' | 'ABORT' | 'ESCALATE' | 'BATCH_CI_READY' | 'COMMENT_PASS' | null;
 *   waitingOn: string;
 *   waitingClient: 'owner' | 'claude' | 'codex' | 'antigravity' | null;
 *   statusLabel: string;
 *   reason: string;
 *   quickCommand: string;
 *   sinceIso: string | null;
 *   elapsedMinutes: number | null;
 *   isStale: boolean;
 *   scheduleInfo: import('./order-priority.mjs').EvaluatedOrder;
 *   alerts: Array<{ key: string; kind: 'owner_action' | 'stale'; orderId: string; title: string; summary: string; command: string; prUrl: string | null }>;
 * }}
 */
export function classifyOrder(
  order,
  signal,
  openPr,
  mergedPr,
  nowMs,
  staleMinutes,
  completedIds = new Set(),
  signalDegraded = false,
  latestBranchCommitAt = null,
  scheduleInfo = null,
  stackContext = null,
) {
  const baseSince = signal?.committedAt || order.lastLedgerAt || null;
  let effectiveSince = baseSince;
  let sinceMs = baseSince ? Date.parse(baseSince) : NaN;
  const prUrl = openPr?.url || mergedPr?.url || null;
  const mergedDone = isMergedPendingLedger(order, openPr, mergedPr);

  const fallbackPriorityInfo =
    order.priorityInfo ??
    parseHeaderPriorityValue(order.priority === '-' ? undefined : order.priority);
  const fallbackBase = computeBasePriority(order.id, fallbackPriorityInfo, order.state);
  const fallbackReviewerUnclaimed =
    order.reviewerClaimed !== undefined
      ? !order.reviewerClaimed
      : order.reviewer === 'OPEN';
  /** @type {import('./order-priority.mjs').EvaluatedOrder} */
  const effectiveSchedule = scheduleInfo ?? {
    id: order.id,
    state: order.state,
    graphState: mergedDone ? 'DONE' : order.state,
    after: order.after,
    declaredPriority: fallbackBase.declaredPriority,
    declaredStatus: fallbackBase.declaredStatus,
    declaredRaw: fallbackBase.declaredRaw,
    baseEffectivePriority: fallbackBase.baseEffectivePriority,
    effectivePriority: fallbackBase.baseEffectivePriority,
    priorityOrigin: fallbackBase.priorityOrigin,
    priorityWarning: fallbackBase.priorityWarning,
    inheritedFrom: null,
    inheritedVia: null,
    missingDeps: [],
    blockedDeps: [],
    cancelledDeps: [],
    waitingDeps: order.after.filter((dep) => !completedIds.has(dep)),
    cycleDeps: [],
    inCycle: false,
    cyclePath: [],
    ledgerPendingDeps: [],
    unmetDeps: order.after.filter((dep) => !completedIds.has(dep)),
    isDeadBlocked: order.state === 'BLOCKED' || order.state === 'CANCELLED',
    blockReasons: order.state === 'BLOCKED' ? ['blocked'] : order.state === 'CANCELLED' ? ['cancelled'] : [],
    builderClaimable: order.state === 'NEW' && order.after.every((dep) => completedIds.has(dep)),
    reviewerClaimable: order.state === 'CLAIMED' && order.workflow !== 'SWARM' && fallbackReviewerUnclaimed,
    globalRank: null,
    builderRank: null,
    reviewerRank: null,
  };

  /** @type {ReturnType<typeof classifyOrder>['bucket']} */
  let bucket = 'open_unclaimed';
  /** @type {ReturnType<typeof classifyOrder>['ownerKind']} */
  let ownerKind = null;
  let waitingOn = '-';
  /** @type {'owner' | 'claude' | 'codex' | 'antigravity' | null} */
  let waitingClient = null;
  let statusLabel = order.state;
  let reason = '';
  let quickCommand = '';
  let trackStale = false;

  if (order.state === 'DONE') {
    bucket = 'done';
    statusLabel = 'Done';
    waitingOn = '-';
  } else if (order.state === 'CANCELLED') {
    bucket = 'cancelled';
    statusLabel = 'Cancelled';
    waitingOn = '-';
  } else if (mergedDone) {
    bucket = 'done';
    statusLabel = 'Done (PR merged)';
    waitingOn = '-';
    reason = `PR #${mergedPr.number} merged into ${order.base}`;
  } else if (order.state === 'BLOCKED') {
    bucket = 'owner_action';
    ownerKind = 'BLOCKED';
    waitingOn = 'Owner';
    waitingClient = 'owner';
    const inheritNote = effectiveSchedule.inheritedFrom
      ? ` (blocking ${effectiveSchedule.effectivePriority ?? ''} ${formatInheritanceSource(effectiveSchedule)})`
      : '';
    if (order.decisionRequest) {
      const dr = order.decisionRequest;
      const isAnswered = Boolean(order.decisionRecord && order.decisionRecord.req === dr.sha);
      const shadowComparison = isAnswered && order.shadowRecord && order.shadowRecord.req === dr.sha
        ? `; shadow=${order.shadowRecord.choice} (${order.shadowRecord.choice === order.decisionRecord?.choice ? 'agree' : 'disagree'})`
        : '';
      const answered = isAnswered
        ? `; recorded decision (${order.decisionRecord?.by}=${order.decisionRecord?.choice})${shadowComparison}, awaiting order-amend`
        : '';
      statusLabel = isAnswered
        ? '🟡 Ready to resume (answered)'
        : '🔴 Pending decision (blocked/decision)';
      const parts = [
        dr.category ? `category=${dr.category}` : '',
        dr.reversible ? `reversible=${dr.reversible}` : '',
        dr.options.length ? `options=${dr.options.join(' | ')}` : '',
        dr.recommendation ? `recommendation=${dr.recommendation}` : '',
        dr.impact ? `impact=${dr.impact}` : '',
        dr.rollback ? `rollback=${dr.rollback}` : '',
      ].filter(Boolean);
      reason = `${dr.question || order.blockReason || 'Order awaits owner decision'}${parts.length ? `; ${parts.join('; ')}` : ''}${answered}${inheritNote}`;
      quickCommand = isAnswered
        ? `sh .agents/skills/git-handshake/scripts/handshake.sh order-amend ${order.id} <OBSERVED_SHA> "Owner confirmed decision ${order.decisionRecord?.choice}" --note "Execute decision: ${order.decisionRecord?.choice} (req=${dr.sha.slice(0, 7)})"`
        : `sh .agents/skills/git-handshake/scripts/handshake.sh order-decide ${order.id} ${dr.sha} --choice "<option>" --quote "<owner quote>" --reason "<reason>"`;
    } else if (order.blockKind === 'stalled') {
      statusLabel = '🔴 Circuit-broken (blocked/stalled)';
      reason = `${order.blockReason || 'Order circuit-broken after zero progress or repeated rework'}${inheritNote}`;
      quickCommand = `Inspect stall reason and decide order #${order.id}`;
    } else {
      statusLabel = '🔴 Blocked';
      reason = `${order.blockReason || 'Order marked BLOCKED'}${inheritNote}`;
      quickCommand = `Review block reason and decide order #${order.id}`;
    }
  } else if (signalDegraded && order.state === 'CLAIMED') {
    bucket = 'signal_degraded';
    waitingOn = 'Signal unavailable';
    waitingClient = null;
    statusLabel = 'Signal unavailable';
    reason = 'Failed to read remote branch signals; preserving previous alert state';
    quickCommand = '';
    trackStale = false;
  } else if (signal?.kind === 'ABORT') {
    bucket = 'owner_action';
    ownerKind = 'ABORT';
    waitingOn = 'Owner';
    waitingClient = 'owner';
    statusLabel = '🔴 BUILD:ABORT';
    reason = signal.summary || 'Build aborted; requesting owner decision';
    quickCommand = `Handle BUILD:ABORT on order #${order.id}: ${signal.summary}`;
  } else if (signal?.kind === 'ESCALATE') {
    bucket = 'owner_action';
    ownerKind = 'ESCALATE';
    waitingOn = 'Owner';
    waitingClient = 'owner';
    statusLabel = '🔴 ESCALATE';
    reason = signal.summary || 'Review escalated; requesting owner decision';
    quickCommand = `Decide ESCALATE on order #${order.id}: ${signal.summary}`;
  } else if (signal?.kind === 'PASS') {
    const isLegacy = isLegacyOrderId(order.id);
    const isR3OrCritical = order.risk === 'R3' || order.workflow === 'CRITICAL';
    const explicitHuman = order.mergePolicy === 'HUMAN_APPROVAL';
    const legacyCritical = isLegacy && isR3OrCritical;
    const isHold = signal.mergeDirective === 'HOLD';
    const hasPendingDecision = Boolean(order.decisionNeeded && order.decisionNeeded.trim());
    const invalidAutoPolicy = order.mergePolicy !== 'AUTO_AFTER_PASS';
    const deployBad = Boolean(signal.deployDirective && signal.deployDirective !== 'NO');
    const missingDirectives = !isHold && (!signal.mergeDirective || !signal.deployDirective);
    const isCompliantSwarm =
      order.workflow === 'SWARM' &&
      order.risk === 'R1' &&
      order.mergePolicy === 'AUTO_AFTER_PASS' &&
      order.builder === 'antigravity' &&
      order.reviewer === 'antigravity';
    const validWorkflowRisk =
      (order.workflow === 'CRITICAL' && (order.risk === 'R1' || order.risk === 'R2' || order.risk === 'R3')) ||
      (order.workflow === 'CROSS' && (order.risk === 'R1' || order.risk === 'R2')) ||
      (order.workflow === 'SWARM' && order.risk === 'R1');
    const missingR3Evidence =
      isR3OrCritical &&
      !isLegacy &&
      (order.workflow !== 'CRITICAL' ||
        order.mergeClass !== 'APPROVED_IMPL' ||
        order.reversible !== 'YES' ||
        isPlaceholderValue(order.decisionBasis) ||
        hasPendingDecision ||
        order.builderModel !== 'ADVANCED' ||
        order.reviewerModel !== 'ADVANCED');
    const crossConflict =
      !isR3OrCritical &&
      (Boolean(order.mergeClass && order.mergeClass !== 'APPROVED_IMPL') ||
        Boolean(order.reversible && order.reversible !== 'YES') ||
        hasPendingDecision);
    const identityConflict =
      !isLegacy &&
      !isCompliantSwarm &&
      (!isKnownClient(order.builder) || !isKnownClient(order.reviewer) || order.builder === order.reviewer);
    const missingPassBinding =
      !isLegacy &&
      !isCompliantSwarm &&
      signal.source === 'commit' &&
      !isHold &&
      signal.passBindingValid !== true;
    const reviewerBindingMismatch =
      !isLegacy &&
      !isCompliantSwarm &&
      signal.source === 'commit' &&
      !isHold &&
      signal.passBindingValid === true &&
      isKnownClient(order.reviewer) &&
      signal.reviewerAgent !== order.reviewer;

    if (openPr?.ciStatus === 'Failed') {
      // Technical gate failure must go back to Builder for repair/re-review, never owner approval.
      bucket = 'waiting_builder';
      ownerKind = null;
      trackStale = true;
      waitingOn = isKnownClient(order.builder) ? order.builder : 'Builder';
      waitingClient = isKnownClient(order.builder)
        ? /** @type {'claude' | 'codex' | 'antigravity'} */ (order.builder)
        : null;
      statusLabel = '🟠 Gate failed';
      reason = `PR #${openPr.number} checks failed; Builder must fix, re-verify, and re-submit for review`;
      quickCommand = `Fix failing checks on PR #${openPr.number} (order #${order.id}) and push READY`;
    } else if (deployBad) {
      bucket = 'owner_action';
      ownerKind = 'MERGE_HOLD';
      waitingOn = 'Owner';
      waitingClient = 'owner';
      statusLabel = '🔴 MERGE: HOLD (DEPLOY mismatch)';
      reason = `Review DEPLOY directive is ${signal.deployDirective} (must be DEPLOY: NO); auto-merge blocked`;
      quickCommand = `Manually verify DEPLOY directive on order #${order.id} (${signal.sha})`;
    } else if (explicitHuman || legacyCritical) {
      bucket = 'owner_action';
      ownerKind = 'CRITICAL_PASS';
      waitingOn = 'Owner';
      waitingClient = 'owner';
      statusLabel = '🔴 Awaiting human merge approval';
      const decisionParts = [
        order.decisionNeeded ? `decision=${order.decisionNeeded}` : '',
        order.decisionImpact ? `impact=${order.decisionImpact}` : '',
        order.decisionRecommendation ? `recommendation=${order.decisionRecommendation}` : '',
      ].filter(Boolean);
      const commentNote = signal.source === 'pr_comment' ? '; comment PASS still needs push-review commit signal' : '';
      reason = `CRITICAL / HUMAN_APPROVAL PASS${isHold ? ' (MERGE: HOLD)' : ''}${decisionParts.length ? `; ${decisionParts.join('; ')}` : ''}${commentNote}`;
      quickCommand = openPr
        ? `Manually review PR #${openPr.number} (order #${order.id}); optionally run verify-local-merge ${order.base} ${order.branch} before merging`
        : `Manually review order #${order.id} (${signal.sha}) before merging`;
    } else if (isHold || invalidAutoPolicy || (!isLegacy && !validWorkflowRisk) || missingR3Evidence || crossConflict || identityConflict) {
      bucket = 'owner_action';
      ownerKind = 'MERGE_HOLD';
      waitingOn = 'Owner';
      waitingClient = 'owner';
      if (isHold) {
        statusLabel = '🔴 MERGE: HOLD';
        reason = 'Review passed with MERGE: HOLD';
      } else if (!isLegacy && !validWorkflowRisk) {
        statusLabel = '🔴 Manual approval (unknown workflow/risk)';
        reason = `Invalid WORKFLOW/RISK (${order.workflow}/${order.risk}); auto-merge blocked`;
      } else if (identityConflict) {
        statusLabel = '🔴 Manual approval (identity conflict)';
        reason = 'Missing independent Builder/Reviewer identity; auto-merge blocked';
      } else {
        statusLabel = '🔴 Manual approval (missing basis or policy conflict)';
        reason = missingR3Evidence
          ? 'R3/CRITICAL auto-merge missing required basis (APPROVED_IMPL / REVERSIBLE: YES / DECISION_BASIS / both ADVANCED)'
          : 'Conflicting MERGE_POLICY or classification fields; held for owner';
      }
      quickCommand = openPr
        ? `Verify HOLD reason on PR #${openPr.number} (order #${order.id})`
        : `Verify HOLD reason on order #${order.id}`;
    } else if (signal.source === 'pr_comment') {
      bucket = 'owner_action';
      ownerKind = 'COMMENT_PASS';
      waitingOn = 'Owner';
      waitingClient = 'owner';
      statusLabel = 'Comment PASS; commit signal pending';
      reason = 'PR comments alone cannot authorize merge';
      quickCommand = 'Reviewer should record commit signal with push-review';
    } else if (reviewerBindingMismatch) {
      bucket = 'owner_action';
      ownerKind = 'MERGE_HOLD';
      waitingOn = 'Owner';
      waitingClient = 'owner';
      statusLabel = '🔴 Manual approval (reviewer mismatch)';
      reason = `PASS REVIEWER (${signal.reviewerAgent}) differs from ledger reviewer (${order.reviewer})`;
      quickCommand = `Verify REVIEWER binding on order #${order.id} (${signal.sha})`;
    } else if (missingDirectives || missingPassBinding) {
      bucket = 'waiting_reviewer';
      ownerKind = null;
      trackStale = true;
      statusLabel = '🟠 Missing review directives';
      reason = missingDirectives
        ? isLegacy
          ? 'PASS missing explicit MERGE: squash/HOLD or DEPLOY: NO'
          : 'PASS missing explicit MERGE: squash/HOLD or DEPLOY: NO (Builder must re-push READY and Reviewer re-issue PASS)'
        : 'PASS missing or invalid READY/BASE/REVIEWER bindings (Builder must re-push READY and Reviewer re-issue PASS)';
      if (isKnownClient(order.reviewer)) {
        waitingOn = order.reviewer;
        waitingClient = /** @type {'claude' | 'codex' | 'antigravity'} */ (order.reviewer);
        quickCommand = missingDirectives && isLegacy
          ? `Add MERGE/DEPLOY directives on order #${order.id}`
          : `Re-push READY on order #${order.id} and re-issue PASS with READY/BASE/REVIEWER/MERGE/DEPLOY`;
      } else {
        waitingOn = 'Unassigned reviewer';
        quickCommand = missingDirectives && isLegacy
          ? `Claim order #${order.id} and add MERGE/DEPLOY directives`
          : `Claim order #${order.id}, re-push READY, and re-issue PASS with full bindings`;
      }
    } else {
      // Eligible AUTO_AFTER_PASS (R1/R2 CROSS, compliant SWARM R1, or ID >= 118 CRITICAL with full evidence) -> Builder runs merge-pr.
      bucket = 'waiting_builder';
      ownerKind = null;
      trackStale = true;
      waitingOn = isKnownClient(order.builder) ? order.builder : 'Builder';
      waitingClient = isKnownClient(order.builder)
        ? /** @type {'claude' | 'codex' | 'antigravity'} */ (order.builder)
        : null;
      statusLabel = isR3OrCritical ? '🟢 Ready to auto-merge (full local gate)' : '🟢 Ready to auto-merge (merge-pr)';
      const pausedNote = openPr?.ciStatus === 'No checks' ? '; no PR checks reported (not started != passed)' : '';
      reason = `${openPr ? `PASS (PR #${openPr.number})` : 'PASS (PR pending)'}; Builder runs merge-pr (default HS_CI_MODE=local)${isR3OrCritical ? '; R3 forbids batch merge' : ''}${pausedNote}`;
      quickCommand = `(HS=$(mktemp) && trap 'rm -f "$HS"' EXIT && git fetch -q origin +refs/heads/${order.base}:refs/remotes/origin/${order.base} && git show origin/${order.base}:.agents/skills/git-handshake/scripts/handshake.sh > "$HS" && sh "$HS" merge-pr ${order.base} ${order.branch})`;
    }
  } else if (order.state === 'NEW') {
    const unmetDeps = effectiveSchedule.unmetDeps.length > 0
      ? effectiveSchedule.unmetDeps
      : order.after.filter((dep) => !completedIds.has(dep));
    if (unmetDeps.length > 0 || effectiveSchedule.inCycle) {
      let stackableOn = null;
      if (!effectiveSchedule.inCycle && !effectiveSchedule.isDeadBlocked && order.reversible !== 'NO' && stackContext?.allOrders) {
        const orderById = new Map(stackContext.allOrders.map((o) => [String(o.id), o]));
        const allUnmet = [];
        const seenAnc = new Set();
        const q = [...unmetDeps];
        let ok = true;
        while (q.length > 0 && ok) {
          const curId = String(q.shift());
          if (seenAnc.has(curId) || completedIds.has(curId)) continue;
          seenAnc.add(curId);
          const cur = orderById.get(curId);
          if (!cur || cur.state !== 'CLAIMED' || cur.reversible === 'NO') { ok = false; break; }
          const curSig = stackContext.signalsByBranch?.get(cur.branch) ?? null;
          if (!curSig || curSig.kind !== 'PASS') { ok = false; break; }
          allUnmet.push(curId);
          for (const d of cur.after || []) q.push(d);
        }
        if (ok && allUnmet.length >= 1 && allUnmet.length <= 2) {
          // Verify straight chain (no diverging unmerged deps).
          const ancCache = new Map();
          const getAnc = (cid) => {
            if (ancCache.has(cid)) return ancCache.get(cid);
            const set = new Set();
            const s = [...((orderById.get(cid)?.after) || [])];
            while (s.length > 0) {
              const x = String(s.pop());
              if (set.has(x)) continue;
              set.add(x);
              for (const y of (orderById.get(x)?.after) || []) s.push(y);
            }
            ancCache.set(cid, set);
            return set;
          };
          for (const a of allUnmet) {
            for (const b of allUnmet) {
              if (a !== b && !getAnc(a).has(b) && !getAnc(b).has(a)) { ok = false; break; }
            }
            if (!ok) break;
          }
          if (ok) {
            allUnmet.sort((a, b) => getAnc(b).size - getAnc(a).size);
            stackableOn = allUnmet[0] ?? null;
          }
        }
      }
      if (stackableOn) {
        bucket = 'waiting_after';
        waitingOn = `Stackable on #${stackableOn}`;
        statusLabel = `Stackable (waiting on #${stackableOn})`;
        reason = `STACKED_ON: #${stackableOn} (upstream PASS pending merge)`;
        quickCommand = `sh .agents/skills/git-handshake/scripts/handshake.sh order-peek builder <AGENT> ${order.id}`;
      } else {
        bucket = 'waiting_after';
        const detail = effectiveSchedule.blockReasons.length > 0
          ? effectiveSchedule.blockReasons.join('; ')
          : `AFTER unmet: ${unmetDeps.map((d) => `#${d}`).join(', ')}`;
        waitingOn = detail;
        statusLabel = effectiveSchedule.isDeadBlocked ? 'Blocked prerequisite' : 'Waiting on prerequisite';
        reason = detail;
      }
    } else if (effectiveSchedule.ledgerPendingDeps.length > 0) {
      const depsText = effectiveSchedule.ledgerPendingDeps.map((d) => `#${d}`).join(', ');
      bucket = 'open_unclaimed';
      waitingOn = `Ledger close ${depsText}`;
      statusLabel = 'Awaiting ledger close';
      reason = `PR merged; awaiting ledger close for ${depsText}`;
      quickCommand = '';
    } else {
      bucket = 'open_unclaimed';
      waitingOn = 'Unassigned';
      statusLabel = 'Ready for Builder';
      const fixedNote = order.builder && order.builder !== 'OPEN'
        ? `Pinned to ${order.builder}`
        : 'Open to any Builder and Reviewer';
      reason = fixedNote;
      quickCommand = `Claim and build order #${order.id}`;
    }
  } else if (signal?.kind === 'READY' || signal?.kind === 'SYNC_BUILDER') {
    if (signal.kind === 'READY' && openPr?.ciStatus === 'Failed') {
      bucket = 'waiting_builder';
      ownerKind = null;
      trackStale = true;
      waitingOn = isKnownClient(order.builder) ? order.builder : 'Builder';
      waitingClient = isKnownClient(order.builder)
        ? /** @type {'claude' | 'codex' | 'antigravity'} */ (order.builder)
        : null;
      statusLabel = '🟠 Gate failed';
      reason = `PR #${openPr.number} checks failed; Builder must fix and re-push READY`;
      quickCommand = `Fix failing checks on PR #${openPr.number} (order #${order.id}) and push READY`;
    } else {
      bucket = 'waiting_reviewer';
      trackStale = true;
      const isSync = signal.kind === 'SYNC_BUILDER';
      statusLabel = isSync ? 'Awaiting reviewer sync' : `Awaiting review (R${signal.round ?? 1})`;
      reason = signal.summary || (isSync ? 'Builder opened sync proposal' : 'READY pushed; awaiting review');
      if (isKnownClient(order.reviewer)) {
        waitingOn = order.reviewer;
        waitingClient = /** @type {'claude' | 'codex' | 'antigravity'} */ (order.reviewer);
        quickCommand = `Review order #${order.id}`;
      } else {
        waitingOn = 'Unassigned reviewer';
        quickCommand = `Claim and review order #${order.id}`;
      }
    }
  } else if (signal?.kind === 'FIX' || signal?.kind === 'SYNC_REVIEWER') {
    bucket = 'waiting_builder';
    trackStale = true;
    const isSync = signal.kind === 'SYNC_REVIEWER';
    statusLabel = isSync ? 'Awaiting builder sync' : `Awaiting repair (F${signal.round ?? 1})`;
    reason = signal.summary || (isSync ? 'Reviewer replied to sync proposal' : 'Review feedback received');
    waitingOn = isKnownClient(order.builder) ? order.builder : 'Builder';
    waitingClient = isKnownClient(order.builder)
      ? /** @type {'claude' | 'codex' | 'antigravity'} */ (order.builder)
      : null;
    quickCommand = `Resume and repair order #${order.id}`;
  } else {
    bucket = 'waiting_builder';
    trackStale = true;
    statusLabel = order.builderStatus === 'PENDING' ? 'Claimed (not started)' : 'In progress';
    reason = order.builderStatus === 'PENDING'
      ? 'Builder has not recorded order-start yet'
      : order.amendedAt
        ? 'Order amended; awaiting new READY'
        : 'No READY signal yet';
    waitingOn = isKnownClient(order.builder) ? order.builder : 'Builder';
    waitingClient = isKnownClient(order.builder)
      ? /** @type {'claude' | 'codex' | 'antigravity'} */ (order.builder)
      : null;
    quickCommand = order.builderStatus === 'PENDING'
      ? `Start order #${order.id}`
      : `Continue order #${order.id}`;
  }

  if (bucket === 'waiting_builder' && latestBranchCommitAt) {
    const commitMs = Date.parse(latestBranchCommitAt);
    if (Number.isFinite(commitMs) && (!Number.isFinite(sinceMs) || commitMs > sinceMs)) {
      effectiveSince = latestBranchCommitAt;
      sinceMs = commitMs;
    }
  }

  if (
    order.lastLedgerAt &&
    order.lastLedgerSubject &&
    ((bucket === 'waiting_builder' &&
      order.lastLedgerSubject.startsWith(`[ORDER:TAKEOVER] ${order.id} role=builder `)) ||
      (bucket === 'waiting_reviewer' &&
        order.lastLedgerSubject.startsWith(`[ORDER:TAKEOVER] ${order.id} role=reviewer `)))
  ) {
    const takeoverMs = Date.parse(order.lastLedgerAt);
    if (Number.isFinite(takeoverMs) && (!Number.isFinite(sinceMs) || takeoverMs > sinceMs)) {
      effectiveSince = order.lastLedgerAt;
      sinceMs = takeoverMs;
    }
  }

  const elapsedMinutes = Number.isFinite(sinceMs) ? Math.max(0, (nowMs - sinceMs) / 60000) : null;
  const isStale = trackStale && elapsedMinutes !== null && elapsedMinutes >= staleMinutes;

  /** @type {ReturnType<typeof classifyOrder>['alerts']} */
  const alerts = [];
  if (bucket === 'owner_action' && ownerKind) {
    const fingerprint = `owner:${order.id}:${ownerKind}:${signal?.sha || order.lastLedgerSubject || order.state}`;
    alerts.push({
      key: fingerprint,
      kind: 'owner_action',
      orderId: order.id,
      title: order.title,
      summary: `${statusLabel} — ${reason}`,
      command: quickCommand,
      prUrl,
    });
  } else if (isStale) {
    const fingerprint = `stale:${order.id}:${waitingOn}:${signal?.tag || order.builderStatus}:${signal?.sha || order.lastLedgerAt || 'none'}`;
    alerts.push({
      key: fingerprint,
      kind: 'stale',
      orderId: order.id,
      title: order.title,
      summary: `Stuck on ${waitingOn} for ${formatElapsed(elapsedMinutes)} (${statusLabel})`,
      command: quickCommand,
      prUrl,
    });
  }

  return {
    order,
    signal,
    openPr,
    mergedPr,
    bucket,
    ownerKind,
    waitingOn,
    waitingClient,
    statusLabel,
    reason,
    quickCommand,
    sinceIso: effectiveSince,
    elapsedMinutes,
    isStale,
    scheduleInfo: effectiveSchedule,
    alerts,
  };
}

/**
 * Extract content hash stored in dashboard Issue body.
 * @param {string} body
 * @returns {string | null}
 */
export function extractContentHash(body) {
  const match = String(body ?? '').match(/<!--\s*dashboard-hash:\s*([a-f0-9]+)\s*-->/i);
  return match ? (match[1] ?? null) : null;
}

/**
 * Extract previously notified alert fingerprint keys from dashboard Issue body.
 * @param {string} body
 * @returns {string[]}
 */
export function extractNotifiedAlerts(body) {
  const match = String(body ?? '').match(/<!--\s*notified-alerts:\s*(\[[\s\S]*?\])\s*-->/);
  if (!match) return [];
  try {
    const parsed = JSON.parse(match[1] ?? '[]');
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((item) => typeof item === 'string');
  } catch {
    return [];
  }
}

/**
 * Compute newly triggered alerts and pruned active fingerprint list.
 * Resolved alerts are dropped so a future recurrence will notify again.
 * @param {Array<{ key: string; kind: 'owner_action' | 'stale'; orderId: string; title: string; summary: string; command: string; prUrl: string | null }>} currentAlerts
 * @param {string[]} prevNotifiedKeys
 */
export function computeAlertDelta(currentAlerts, prevNotifiedKeys) {
  const prevSet = new Set(prevNotifiedKeys);
  const newAlerts = currentAlerts.filter((a) => !prevSet.has(a.key));
  const nextNotifiedKeys = [...new Set(currentAlerts.map((a) => a.key))].sort();
  return { newAlerts, nextNotifiedKeys };
}

/**
 * Escape pipe chars in markdown table cells.
 * @param {string} text
 * @returns {string}
 */
function escCell(text) {
  return String(text ?? '').replace(/\|/g, '\\|').replace(/\r?\n/g, ' ').trim();
}

/**
 * Compute deterministic SHA-256 hex digest over normalized dashboard body
 * (excluding timestamp line, hash marker, and notified-alerts marker).
 * @param {string} contentWithoutVolatile
 * @returns {string}
 */
export function computeContentHash(contentWithoutVolatile) {
  return createHash('sha256').update(contentWithoutVolatile, 'utf8').digest('hex').slice(0, 16);
}

/**
 * Render the complete dashboard Markdown body plus its content hash.
 * Content hash excludes volatile timestamp, elapsed durations, stale badges, and notified-alerts.
 * @param {{
 *   nowMs: number;
 *   mainSha: string;
 *   staleMinutes: number;
 *   items: Array<ReturnType<typeof classifyOrder>>;
 *   otherOpenPrs: Array<{ number: number; title: string; headRefName: string; url: string; ciStatus: string; isDraft?: boolean }>;
 *   mergedPendingLedgerIds?: string[];
 *   notifiedKeys: string[];
 *   prApiStatus: 'ok' | 'degraded';
 *   ledgerStatus?: 'ok' | 'degraded';
 *   signalStatus?: 'ok' | 'degraded';
 * }} model
 * @returns {{ markdown: string; contentHash: string }}
 */
/**
 * Build bottom-up merge chains for active stacked orders (root -> ... -> top).
 * @param {Array<{ id: string; state?: string; stackOn?: string | null }>} orders
 * @returns {Array<{ root: string; chain: string[] }>}
 */
export function buildStackedMergeOrder(orders) {
  const byId = new Map();
  for (const o of orders || []) {
    if (!o || !o.id) continue;
    if (o.state === 'DONE' || o.state === 'CANCELLED') continue;
    byId.set(String(o.id), o);
  }
  const stacked = [...byId.values()].filter((o) => o.stackOn && byId.has(String(o.stackOn)));
  if (stacked.length === 0) return [];
  const hasChild = new Set(stacked.map((o) => String(o.stackOn)));
  const tips = stacked.filter((o) => !hasChild.has(String(o.id)));
  const chains = [];
  for (const tip of tips) {
    /** @type {string[]} */
    const rev = [];
    const seen = new Set();
    let cur = tip;
    while (cur && !seen.has(String(cur.id))) {
      seen.add(String(cur.id));
      rev.push(String(cur.id));
      if (!cur.stackOn) break;
      const parent = byId.get(String(cur.stackOn));
      if (!parent) break;
      cur = parent;
    }
    rev.reverse();
    if (rev.length >= 2) {
      chains.push({ root: rev[0], chain: rev });
    }
  }
  return chains;
}

export function renderDashboardMarkdown(model) {
  /**
   * @param {ReturnType<typeof classifyOrder>} a
   * @param {ReturnType<typeof classifyOrder>} b
   */
  const byEffPriority = (a, b) => compareByEffectivePriority(a.scheduleInfo, b.scheduleInfo);

  const active = model.items
    .filter((i) => i.bucket !== 'done' && i.bucket !== 'cancelled')
    .sort(byEffPriority);
  const ownerItems = active.filter((i) => i.bucket === 'owner_action').sort(byEffPriority);
  const assignedWaitingReviewer = active
    .filter((i) => i.bucket === 'waiting_reviewer' && i.waitingClient !== null)
    .sort(byEffPriority);
  const waitingBuilder = active.filter((i) => i.bucket === 'waiting_builder').sort(byEffPriority);
  const unassignedItems = active
    .filter(
      (i) =>
        i.bucket === 'open_unclaimed' ||
        (i.bucket === 'waiting_reviewer' && i.waitingClient === null),
    )
    .sort(byEffPriority);
  const builderClaimableItems = unassignedItems
    .filter((i) => i.bucket === 'open_unclaimed' && i.scheduleInfo.builderClaimable)
    .sort(byEffPriority);
  const pendingLedgerReconcileItems = unassignedItems
    .filter((i) => i.bucket === 'open_unclaimed' && !i.scheduleInfo.builderClaimable)
    .sort(byEffPriority);
  const reviewerClaimableItems = unassignedItems
    .filter((i) => i.bucket === 'waiting_reviewer' && i.waitingClient === null && i.scheduleInfo.reviewerClaimable)
    .sort(byEffPriority);
  const nonQueueReviewerItems = unassignedItems
    .filter((i) => i.bucket === 'waiting_reviewer' && i.waitingClient === null && !i.scheduleInfo.reviewerClaimable)
    .sort(byEffPriority);
  const signalDegradedCount = active.filter((i) => i.bucket === 'signal_degraded').length;
  const staleCount = active.filter((i) => i.isStale).length;

  /** @type {Record<'claude' | 'codex' | 'antigravity', { building: number; reviewing: number; pendingItems: Array<ReturnType<typeof classifyOrder>> }>} */
  const clientStats = {
    claude: { building: 0, reviewing: 0, pendingItems: [] },
    codex: { building: 0, reviewing: 0, pendingItems: [] },
    antigravity: { building: 0, reviewing: 0, pendingItems: [] },
  };

  for (const item of active) {
    if (isKnownClient(item.order.builder)) {
      clientStats[/** @type {'claude' | 'codex' | 'antigravity'} */ (item.order.builder)].building += 1;
    }
    if (isKnownClient(item.order.reviewer)) {
      clientStats[/** @type {'claude' | 'codex' | 'antigravity'} */ (item.order.reviewer)].reviewing += 1;
    }
    if (item.waitingClient && item.waitingClient !== 'owner') {
      clientStats[item.waitingClient].pendingItems.push(item);
    }
  }
  for (const client of CLIENTS) {
    clientStats[client].pendingItems.sort(byEffPriority);
  }

  /** @type {string[]} */
  const renderLines = [];
  /** @type {string[]} */
  const hashLines = [];
  /**
   * Append a line identically to both rendered body and stable hash input.
   * @param {string} line
   */
  const pushBoth = (line) => {
    renderLines.push(line);
    hashLines.push(line);
  };
  /**
   * Append a line whose rendered form carries volatile elapsed/stale text while hash input stays time-invariant.
   * @param {string} rendered
   * @param {string} stable
   */
  const pushSplit = (rendered, stable) => {
    renderLines.push(rendered);
    hashLines.push(stable);
  };

  pushBoth(model.marker || DASHBOARD_MARKER);
  pushBoth(`# ${model.title || DASHBOARD_TITLE}`);
  pushBoth('');
  pushBoth('> Source of truth remains the orders ledger, branch signals, and PR state. Merged PRs are removed from the active list automatically.');
  pushBoth('> Priority: P0 Unblock/Fix · P1 Foundation · P2 Enhancement · P3 Optional.');
  pushBoth('');
  pushSplit(
    `Updated: **${formatLocalTime(model.nowMs, model.timeZone || DEFAULT_TIMEZONE)}** · Base \`origin/${model.defaultBranch || 'main'}\` \`${model.mainSha}\` · Stale threshold **${model.staleMinutes}m**`,
    `Base \`origin/${model.defaultBranch || 'main'}\` \`${model.mainSha}\` · Stale threshold **${model.staleMinutes}m**`,
  );
  pushBoth('');

  const prNote = model.prApiStatus === 'degraded' ? ' · PR/CI: unavailable' : '';
  const ledgerNote = model.ledgerStatus === 'degraded' ? ' · Ledger: unavailable' : '';
  const signalNote =
    model.signalStatus === 'degraded' || signalDegradedCount > 0
      ? ' · Branch signals: unavailable'
      : '';
  const overviewBase = `**Overview**: Active **${active.length}** · Owner **${ownerItems.length}** · Unassigned **${unassignedItems.length}** · Awaiting review **${assignedWaitingReviewer.length}** · Awaiting build/repair **${waitingBuilder.length}**`;
  pushSplit(
    `${overviewBase} · Stale **${staleCount}** · Other open PRs **${model.otherOpenPrs.length}**${prNote}${signalNote}${ledgerNote}`,
    `${overviewBase} · Other open PRs **${model.otherOpenPrs.length}**${prNote}${signalNote}${ledgerNote}`,
  );
  pushBoth('');

  // Actionable section: owner + unassigned dispatch (split by role) + 3 clients
  pushBoth('## Action Queues');
  pushBoth('');

  pushBoth(`### Owner Approval / Action Needed (${ownerItems.length})`);
  if (ownerItems.length === 0) {
    pushBoth('- None.');
  } else {
    for (const item of ownerItems) {
      const prLink = item.openPr
        ? ` · [PR #${item.openPr.number}](${item.openPr.url})`
        : item.mergedPr
          ? ` · [PR #${item.mergedPr.number}](${item.mergedPr.url})`
          : '';
      const ciPart = item.openPr ? ` · CI: ${item.openPr.ciStatus}` : '';
      const priText = formatPrioritySummary(item.scheduleInfo);
      pushBoth(
        `- **#${item.order.id} ${escapeMentions(item.order.title)}** [${priText}] — ${item.statusLabel} (${escapeMentions(item.reason)})${prLink}${ciPart}`,
      );
      if (item.quickCommand) {
        pushBoth(`  - Command: \`${escapeMentions(item.quickCommand)}\``);
      }
    }
  }
  pushBoth('');

  const decisionItems = ownerItems.filter((i) => i.order.state === 'BLOCKED' && i.order.decisionRequest);
  if (decisionItems.length > 0) {
    pushBoth(`### Pending Decision Summary (${decisionItems.length})`);
    pushBoth('');
    pushBoth('| Order | Category | Reversible | Question | Options | Recommendation | Impact | Rollback | Status |');
    pushBoth('|---|---|---|---|---|---|---|---|---|');
    for (const item of decisionItems) {
      const dr = /** @type {NonNullable<typeof item.order.decisionRequest>} */ (item.order.decisionRequest);
      const isAnswered = Boolean(item.order.decisionRecord && item.order.decisionRecord.req === dr.sha);
      const shadowTag = isAnswered && item.order.shadowRecord && item.order.shadowRecord.req === dr.sha
        ? ` / shadow=${item.order.shadowRecord.choice} (${item.order.shadowRecord.choice === item.order.decisionRecord?.choice ? 'agree' : 'disagree'})`
        : '';
      const answered = isAnswered
        ? `Answered (${item.order.decisionRecord?.by}=${item.order.decisionRecord?.choice}${shadowTag})`
        : 'Pending';
      pushBoth(
        `| #${item.order.id} | ${escCell(dr.category || '-')} | ${escCell(dr.reversible || '-')} | ${escCell(escapeMentions(dr.question))} | ${escCell(escapeMentions(dr.options.join(' / ')))} | ${escCell(escapeMentions(dr.recommendation))} | ${escCell(escapeMentions(dr.impact))} | ${escCell(escapeMentions(dr.rollback))} | ${escCell(answered)} |`,
      );
    }
    pushBoth('');
  }

  const dailyDelegates = Array.isArray(model.dailyDelegateDecisions) ? model.dailyDelegateDecisions : [];
  if (dailyDelegates.length > 0) {
    pushBoth(`### Delegated Decisions (last 24h: ${dailyDelegates.length})`);
    pushBoth('');
    pushBoth('| Order | Category | Choice | Basis | Status | Overturn command |');
    pushBoth('|---|---|---|---|---|---|');
    for (const d of dailyDelegates) {
      const stateText = d.overturned ? 'Overturned (shadow)' : 'Delegated';
      const cmd = `sh .agents/skills/git-handshake/scripts/handshake.sh order-delegate-control --action overturn --category ${d.category} --order ${d.orderId} --decision-sha ${d.sha} --quote "<owner quote>"`;
      pushBoth(
        `| #${d.orderId} | ${escCell(d.category)} | ${escCell(escapeMentions(d.choice))} | ${escCell(escapeMentions(d.basis))} | ${stateText} | \`${escCell(cmd)}\` |`,
      );
    }
    pushBoth('');
  }

  pushBoth(`### Unassigned / Ready for Claim (${unassignedItems.length})`);
  if (unassignedItems.length === 0) {
    pushBoth('- None.');
  } else {
    pushBoth(`#### Builder Claimable Queue (${builderClaimableItems.length}, by effective priority)`);
    if (builderClaimableItems.length === 0) {
      pushBoth('- None.');
    } else {
      builderClaimableItems.forEach((item, idx) => {
        const staleBadge = item.isStale ? ' [STALE]' : '';
        const elapsed = formatElapsed(item.elapsedMinutes);
        const sinceKey = item.sinceIso || '-';
        const priText = formatPrioritySummary(item.scheduleInfo);
        const bNum = item.scheduleInfo.builderRank ?? idx + 1;
        const fixedNote =
          item.order.builder && item.order.builder !== 'OPEN'
            ? ` · pinned to ${item.order.builder}`
            : '';
        pushSplit(
          `- **B${bNum} · #${item.order.id} ${escapeMentions(item.order.title)}** [${priText}] — ${item.statusLabel}${fixedNote} (${elapsed}${staleBadge})`,
          `- **B${bNum} · #${item.order.id} ${escapeMentions(item.order.title)}** [${priText}] — ${item.statusLabel}${fixedNote} (${sinceKey})`,
        );
        if (item.scheduleInfo.priorityWarning) {
          pushBoth(`  - Note: ${item.scheduleInfo.priorityWarning}`);
        }
        if (item.quickCommand) {
          pushBoth(`  - Command: \`${escapeMentions(item.quickCommand)}\``);
        }
      });
    }
    if (pendingLedgerReconcileItems.length > 0) {
      pushBoth('');
      pushBoth(`#### Awaiting Ledger Close (${pendingLedgerReconcileItems.length})`);
      for (const item of pendingLedgerReconcileItems) {
        const staleBadge = item.isStale ? ' [STALE]' : '';
        const elapsed = formatElapsed(item.elapsedMinutes);
        const sinceKey = item.sinceIso || '-';
        const priText = formatPrioritySummary(item.scheduleInfo);
        const depsText = item.scheduleInfo.ledgerPendingDeps.map((d) => `#${d}`).join(', ');
        pushSplit(
          `- **#${item.order.id} ${escapeMentions(item.order.title)}** [${priText}] — ${item.statusLabel} (${depsText ? `PR merged; awaiting ledger close ${depsText}` : escapeMentions(item.reason)}; ${elapsed}${staleBadge})`,
          `- **#${item.order.id} ${escapeMentions(item.order.title)}** [${priText}] — ${item.statusLabel} (${depsText ? `PR merged; awaiting ledger close ${depsText}` : escapeMentions(item.reason)}; ${sinceKey})`,
        );
        if (item.scheduleInfo.priorityWarning) {
          pushBoth(`  - Note: ${item.scheduleInfo.priorityWarning}`);
        }
      }
    }
    pushBoth('');

    pushBoth(`#### Reviewer Claimable Queue (${reviewerClaimableItems.length}, by effective priority)`);
    if (reviewerClaimableItems.length === 0) {
      pushBoth('- None.');
    } else {
      const hasSkippedRank = reviewerClaimableItems.some(
        (item, idx) => item.scheduleInfo.reviewerRank !== null && item.scheduleInfo.reviewerRank !== idx + 1,
      );
      if (hasSkippedRank) {
        pushBoth('> Note: R numbers align with the master table `Reviewer#N` column.');
      }
      reviewerClaimableItems.forEach((item, idx) => {
        const staleBadge = item.isStale ? ' [STALE]' : '';
        const elapsed = formatElapsed(item.elapsedMinutes);
        const sinceKey = item.sinceIso || '-';
        const priText = formatPrioritySummary(item.scheduleInfo);
        const rNum = item.scheduleInfo.reviewerRank ?? idx + 1;
        const peerNote =
          item.order.builder && item.order.builder !== 'OPEN'
            ? ` · must differ from ${item.order.builder}`
            : '';
        pushSplit(
          `- **R${rNum} · #${item.order.id} ${escapeMentions(item.order.title)}** [${priText}] — ${item.statusLabel}${peerNote} (${elapsed}${staleBadge})`,
          `- **R${rNum} · #${item.order.id} ${escapeMentions(item.order.title)}** [${priText}] — ${item.statusLabel}${peerNote} (${sinceKey})`,
        );
        if (item.scheduleInfo.priorityWarning) {
          pushBoth(`  - Note: ${item.scheduleInfo.priorityWarning}`);
        }
        if (item.quickCommand) {
          pushBoth(`  - Command: \`${escapeMentions(item.quickCommand)}\``);
        }
      });
    }

    if (nonQueueReviewerItems.length > 0) {
      pushBoth('');
      for (const item of nonQueueReviewerItems) {
        const priText = formatPrioritySummary(item.scheduleInfo);
        pushBoth(
          `- **#${item.order.id} ${escapeMentions(item.order.title)}** [${priText}] — SWARM uses internal verifier (excluded from external review queue)`,
        );
      }
    }
  }
  pushBoth('');

  /** @type {Array<['claude' | 'codex' | 'antigravity', string]>} */
  const clientLabels = [
    ['claude', 'Waiting on Claude'],
    ['codex', 'Waiting on Codex'],
    ['antigravity', 'Waiting on Antigravity'],
  ];

  for (const [client, heading] of clientLabels) {
    const pending = clientStats[client].pendingItems;
    pushBoth(`### ${heading} (${pending.length})`);
    if (pending.length === 0) {
      pushBoth('- None.');
    } else {
      for (const item of pending) {
        const staleBadge = item.isStale ? ' [STALE]' : '';
        const elapsed = formatElapsed(item.elapsedMinutes);
        const sinceKey = item.sinceIso || '-';
        const priText = formatPrioritySummary(item.scheduleInfo);
        pushSplit(
          `- **#${item.order.id} ${escapeMentions(item.order.title)}** [${priText}] — ${item.statusLabel} (${elapsed}${staleBadge})`,
          `- **#${item.order.id} ${escapeMentions(item.order.title)}** [${priText}] — ${item.statusLabel} (${sinceKey})`,
        );
        if (item.quickCommand) {
          pushBoth(`  - Command: \`${escapeMentions(item.quickCommand)}\``);
        }
        if (item.isStale && item.order.branch) {
          const prHint = item.openPr ? ` ([PR #${item.openPr.number}](${item.openPr.url}))` : '';
          renderLines.push(
            `  - Handoff: if ${client} is unavailable, another agent may continue branch \`${escapeMentions(item.order.branch)}\`${prHint} via git-handshake`,
          );
        }
      }
    }
    pushBoth('');
  }

  // Active orders table (global effective priority ordering)
  pushBoth('## Active Work Orders');
  pushBoth('');
  pushBoth('> Sorted globally by effective priority ascending, then natural order ID. Includes waiting and in-progress orders.');
  pushBoth('');
  if (model.ledgerStatus === 'degraded') {
    pushBoth('Ledger unavailable (read failed; update skipped to preserve state).');
  } else if (active.length === 0) {
    pushBoth('No active work orders.');
  } else {
    pushBoth('| # | Order | Title | Priority (declared / effective / source) | Workflow/Risk | Builder -> Reviewer | State / Claimable | Latest signal / Age | Waiting on | PR / CI |');
    pushBoth('|---:|---|---|---|---|---|---|---|---|---|');
    active.forEach((item, idx) => {
      const o = item.order;
      const sc = item.scheduleInfo;
      const rolePair = `${formatRoleLabel(o.builder, o.builderStatus)} → ${formatRoleLabel(o.reviewer, o.reviewerStatus)}`;
      const elapsed = formatElapsed(item.elapsedMinutes);
      const staleFlag = item.isStale ? '🟡 ' : '';
      const sinceKey = item.sinceIso || '-';
      const sigMeta = item.signal
        ? item.signal.source === 'pr_comment'
          ? `${item.signal.sha} comment`
          : item.signal.sha
        : '';
      const sigRendered = item.bucket === 'signal_degraded'
        ? 'Signal unavailable'
        : item.signal
          ? `\`${item.signal.tag}\` (${sigMeta}) · ${staleFlag}${elapsed}`
          : `${item.statusLabel} · ${staleFlag}${elapsed}`;
      const sigStable = item.bucket === 'signal_degraded'
        ? 'Signal unavailable'
        : item.signal
          ? `\`${item.signal.tag}\` (${sigMeta}) · ${sinceKey}`
          : `${item.statusLabel} · ${sinceKey}`;
      const prText = item.openPr
        ? `[#${item.openPr.number}](${item.openPr.url}) / ${item.openPr.ciStatus}`
        : item.mergedPr
          ? `Merged [#${item.mergedPr.number}](${item.mergedPr.url})`
          : model.prApiStatus === 'degraded'
            ? 'Unavailable'
            : 'No PR';
      const safeTitle = escCell(escapeMentions(o.title));
      const policyLabel = o.mergePolicy === 'HUMAN_APPROVAL' ? 'human-approval' : 'auto-merge';
      const priCell = escCell(
        `${formatPrioritySummary(sc)}${sc.priorityWarning ? ` · ${sc.priorityWarning}` : ''}`,
      );
      /** @type {string[]} */
      const statusParts = [];
      if (sc.blockReasons.length > 0) {
        statusParts.push(sc.blockReasons.join('; '));
      }
      if (sc.builderClaimable) {
        const bRank = sc.builderRank ?? '-';
        const bScope = o.builder && o.builder !== 'OPEN' ? `pin:${o.builder}` : 'open';
        statusParts.push(`Builder#${bRank}(${bScope})`);
      }
      if (sc.reviewerClaimable) {
        const rRank = sc.reviewerRank ?? '-';
        const rScope = o.reviewer && o.reviewer !== 'OPEN' ? `pin:${o.reviewer}` : 'open';
        statusParts.push(`Reviewer#${rRank}(${rScope})`);
      }
      if (sc.ledgerPendingDeps.length > 0 && !sc.blockReasons.some((r) => r.startsWith('awaiting ledger close'))) {
        statusParts.push(`awaiting ledger close ${sc.ledgerPendingDeps.map((d) => `#${d}`).join(', ')}`);
      }
      const blockOrRoleCell = escCell(statusParts.length > 0 ? statusParts.join(' · ') : '-');
      pushSplit(
        `| ${idx + 1} | #${o.id} | ${safeTitle} | ${priCell} | ${o.workflow} · ${o.complexity}/${o.risk} · ${policyLabel} | ${escCell(rolePair)} | ${blockOrRoleCell} | ${sigRendered} | ${escCell(item.waitingOn)} | ${prText} |`,
        `| ${idx + 1} | #${o.id} | ${safeTitle} | ${priCell} | ${o.workflow} · ${o.complexity}/${o.risk} · ${policyLabel} | ${escCell(rolePair)} | ${blockOrRoleCell} | ${sigStable} | ${escCell(item.waitingOn)} | ${prText} |`,
      );
    });
  }
  pushBoth('');

  // Client workload summary
  pushBoth('## Agent Load Summary');
  pushBoth('');
  pushBoth('| Agent | Building | Reviewing | Waiting on agent |');
  pushBoth('|---|---:|---:|---:|');
  for (const client of CLIENTS) {
    const stat = clientStats[client];
    pushBoth(`| ${client} | ${stat.building} | ${stat.reviewing} | ${stat.pendingItems.length} |`);
  }
  pushBoth('');

  // Other Open PRs
  const stackedChains = buildStackedMergeOrder(active.map((item) => item.order));
  if (stackedChains.length > 0) {
    pushBoth('## Stacked PR Merge Order (bottom to top)');
    pushBoth('');
    for (const c of stackedChains) {
      pushBoth(`- ${c.chain.map((cid) => `#${cid}`).join(' → ')}`);
    }
    pushBoth('');
  }

  pushBoth('## Other Open PRs (Unlinked)');
  pushBoth('');
  if (model.prApiStatus === 'degraded' && model.otherOpenPrs.length === 0) {
    pushBoth('- Unavailable (PR API unreadable or unauthorized).');
  } else if (model.otherOpenPrs.length === 0) {
    pushBoth('- None.');
  } else {
    for (const pr of model.otherOpenPrs) {
      const draftNote = pr.isDraft ? ' [Draft]' : '';
      pushBoth(
        `- [PR #${pr.number}](${pr.url}) ${escapeMentions(pr.title)}${draftNote} (\`${escapeMentions(pr.headRefName)}\`) · CI: ${pr.ciStatus}`,
      );
    }
  }
  pushBoth('');

  // Collapsible details
  pushBoth('<details>');
  pushBoth('<summary>Latest signal details and troubleshooting commands</summary>');
  pushBoth('');
  if (active.length === 0) {
    pushBoth('- No active work orders.');
  } else {
    for (const item of active) {
      const o = item.order;
      const detailText = item.signal
        ? `\`${item.signal.tag}\` ${escapeMentions(item.signal.summary)}`
        : escapeMentions(item.reason || 'No signal');
      pushBoth(`- **#${o.id}** (\`${o.branch || '-'}\`): ${detailText}`);
      pushBoth(`  - \`sh .agents/skills/git-handshake/scripts/handshake.sh order-status ${o.id}\``);
    }
  }
  if (model.mergedPendingLedgerIds && model.mergedPendingLedgerIds.length > 0) {
    pushBoth(`- Merged into default branch (still CLAIMED in ledger): ${model.mergedPendingLedgerIds.map((id) => `#${id}`).join(', ')}`);
  }
  pushBoth('');
  pushBoth('</details>');
  pushBoth('');

  const contentHash = computeContentHash(hashLines.join('\n'));
  const sortedNotified = [...new Set(model.notifiedKeys)].sort();

  const markdown = [
    renderLines.join('\n'),
    `<!-- dashboard-hash: ${contentHash} -->`,
    `<!-- notified-alerts: ${JSON.stringify(sortedNotified)} -->`,
    '',
  ].join('\n');

  return { markdown, contentHash };
}

/**
 * Format a concise deduplicated mobile alert comment mentioning the owner.
 * @param {Array<{ key: string; kind: 'owner_action' | 'stale'; orderId: string; title: string; summary: string; command: string; prUrl: string | null }>} newAlerts
 * @param {string} ownerHandle
 * @param {string | null} [issueUrl]
 * @returns {string}
 */
export function formatAlertComment(newAlerts, ownerHandle, issueUrl = null) {
  const ownerItems = newAlerts.filter((a) => a.kind === 'owner_action');
  const staleItems = newAlerts.filter((a) => a.kind === 'stale');
  const lines = [`@${ownerHandle} Work-order dashboard detected **${newAlerts.length}** new alert(s):`];
  lines.push('');
  if (ownerItems.length > 0) {
    lines.push('**Owner action required**');
    for (const a of ownerItems) {
      const link = a.prUrl ? ` · ${a.prUrl}` : '';
      lines.push(`- #${a.orderId} ${escapeMentions(a.title)}: ${escapeMentions(a.summary)}${link}`);
      if (a.command) lines.push(`  - \`${escapeMentions(a.command)}\``);
    }
    lines.push('');
  }
  if (staleItems.length > 0) {
    lines.push('**Stale / stuck**');
    for (const a of staleItems) {
      const link = a.prUrl ? ` · ${a.prUrl}` : '';
      lines.push(`- #${a.orderId} ${escapeMentions(a.title)}: ${escapeMentions(a.summary)}${link}`);
      if (a.command) lines.push(`  - \`${escapeMentions(a.command)}\``);
    }
    lines.push('');
  }
  if (issueUrl) {
    lines.push(`Dashboard: ${issueUrl}`);
  }
  const keys = [...new Set(newAlerts.map((a) => a.key))].sort();
  lines.push(`${ALERT_KEYS_MARKER_PREFIX} ${JSON.stringify(keys)} -->`);
  return lines.join('\n').trim();
}

/**
 * Extract alert fingerprint keys stored in a bot alert comment marker.
 * @param {string | undefined} body
 * @returns {string[] | null}
 */
export function extractAlertCommentKeys(body, prefix = ALERT_KEYS_MARKER_PREFIX) {
  const escaped = prefix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/^<!--/, '<!--\\s*');
  const re = new RegExp(`${escaped}\\s*(\\[[\\s\\S]*?\\])\\s*-->`);
  const match = String(body ?? '').match(re);
  if (!match) return null;
  try {
    const parsed = JSON.parse(match[1] ?? '[]');
    if (!Array.isArray(parsed)) return null;
    return parsed.filter((item) => typeof item === 'string');
  } catch {
    return null;
  }
}

/**
 * Return true strictly for github-actions[bot] alert comments whose alerts have all resolved.
 * Never returns true for human comments or unmarked comments with zero parsed items.
 * @param {{ id?: number; body?: string; authorLogin?: string; authorType?: string }} comment
 * @param {Set<string>} activeAlertKeySet
 * @param {Array<{ key: string; kind: 'owner_action' | 'stale'; orderId: string; title: string; summary: string; command: string; prUrl: string | null }>} currentAlerts
 * @returns {boolean}
 */
export function isBotAlertCommentResolved(comment, activeAlertKeySet, currentAlerts) {
  const login = String(comment?.authorLogin ?? '');
  const isBot = login === 'github-actions[bot]' || (login === 'github-actions' && comment?.authorType === 'Bot');
  if (!isBot) return false;

  const markedKeys = extractAlertCommentKeys(comment?.body);
  if (markedKeys !== null) {
    return markedKeys.length > 0 && markedKeys.every((k) => !activeAlertKeySet.has(k));
  }

  const lines = String(comment?.body ?? '').split(/\r?\n/);
  if (!/^@[^\s]+\s+Work-order dashboard detected\s+\*\*\d+\*\*\s+new alert\(s\):/.test(lines[0] ?? '')) {
    return false;
  }

  /** @type {'owner_action' | 'stale' | null} */
  let section = null;
  /** @type {Array<{ kind: 'owner_action' | 'stale'; orderId: string; detail: string }>} */
  const bullets = [];
  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed === '**Owner action required**') {
      section = 'owner_action';
      continue;
    }
    if (trimmed === '**Stale / stuck**') {
      section = 'stale';
      continue;
    }
    if (!section) continue;
    const m = trimmed.match(/^- #([0-9]+[a-z]?)\s+.*?:\s*(.+)$/);
    if (m) {
      bullets.push({ kind: section, orderId: m[1] ?? '', detail: (m[2] ?? '').trim() });
    }
  }
  if (bullets.length === 0) return false;

  return bullets.every((b) => {
    if (b.kind === 'owner_action') {
      const stillActive = currentAlerts.some((a) => {
        if (a.kind !== 'owner_action' || a.orderId !== b.orderId) return false;
        const statusPrefix = a.summary.split(' — ')[0] ?? '';
        return Boolean(statusPrefix && b.detail.startsWith(statusPrefix));
      });
      return !stillActive;
    }
    const stillActive = currentAlerts.some((a) => {
      if (a.kind !== 'stale' || a.orderId !== b.orderId) return false;
      const target = a.summary.match(/^Stuck on\s+(\S+)/)?.[1];
      const status = a.summary.match(/\(([^)]+)\)$/)?.[1];
      return Boolean(target && b.detail.includes(`Stuck on ${target}`) && (!status || b.detail.includes(`(${status})`)));
    });
    return !stillActive;
  });
}

/**
 * Run a read-only git command and return stdout.
 * @param {string[]} args
 * @returns {string}
 */
function gitRead(args) {
  return execFileSync('git', args, {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    maxBuffer: 20 * 1024 * 1024,
  });
}

/**
 * Parse repo owner/name from env or git origin URL.
 * @returns {string | null}
 */
function detectRepoSlug() {
  const envRepo = process.env.GITHUB_REPOSITORY?.trim();
  if (envRepo && /^[^/]+\/[^/]+$/.test(envRepo)) return envRepo;
  try {
    const remote = gitRead(['remote', 'get-url', 'origin']).trim();
    const match = remote.match(/github\.com[:/]([^/]+\/[^/]+?)(?:\.git)?$/);
    return match ? (match[1] ?? null) : null;
  } catch {
    return null;
  }
}

/**
 * Parse CLI arguments.
 * @param {string[]} argv
 */
export function parseCliArgs(argv) {
  const args = {
    dryRun: false,
    updateIssue: false,
    noNotify: false,
    force: false,
    output: /** @type {string | null} */ (null),
    staleMinutes: Number(process.env.STALE_MINUTES || DEFAULT_STALE_MINUTES),
  };
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === '--dry-run') args.dryRun = true;
    else if (token === '--update-issue') args.updateIssue = true;
    else if (token === '--no-notify') args.noNotify = true;
    else if (token === '--force') args.force = true;
    else if (token === '--output' && argv[i + 1]) {
      args.output = argv[i + 1] ?? null;
      i += 1;
    } else if (token === '--stale-minutes' && argv[i + 1]) {
      const parsed = Number(argv[i + 1]);
      if (Number.isFinite(parsed) && parsed > 0) args.staleMinutes = parsed;
      i += 1;
    }
  }
  if (!Number.isFinite(args.staleMinutes) || args.staleMinutes <= 0) {
    args.staleMinutes = DEFAULT_STALE_MINUTES;
  }
  return args;
}

/**
 * Perform a GitHub REST API request without ever logging the token.
 * @param {string} path
 * @param {string} token
 * @param {RequestInit} [init]
 */
async function githubFetch(path, token, init = {}) {
  const res = await fetch(`https://api.github.com${path}`, {
    ...init,
    headers: {
      Accept: 'application/vnd.github+json',
      Authorization: `Bearer ${token}`,
      'X-GitHub-Api-Version': '2022-11-28',
      'User-Agent': 'ai-workflow-order-dashboard',
      ...(init.body ? { 'Content-Type': 'application/json' } : {}),
      ...(init.headers || {}),
    },
  });
  if (!res.ok) {
    throw new Error(`GitHub API ${init.method || 'GET'} ${path} failed with HTTP ${res.status}`);
  }
  if (res.status === 204) return null;
  return res.json();
}

/**
 * Summarize GitHub check-runs status safely.
 * @param {Array<{ status?: string; conclusion?: string | null }>} runs
 * @returns {string}
 */
export function summarizeCheckRuns(runs) {
  if (!Array.isArray(runs) || runs.length === 0) return 'No checks';
  const hasFailure = runs.some((r) =>
    ['failure', 'timed_out', 'cancelled', 'action_required', 'startup_failure'].includes(r.conclusion || ''),
  );
  if (hasFailure) return 'Failed';
  const hasPending = runs.some((r) => r.status !== 'completed');
  if (hasPending) return 'Running';
  const allOk = runs.every((r) => ['success', 'neutral', 'skipped'].includes(r.conclusion || ''));
  return allOk ? 'Passed' : 'Unavailable';
}

/**
 * Extract closed PR numbers referenced by merged batch-ci integration/* PR bodies.
 * @param {Array<Record<string, any>>} prs
 * @returns {Map<number, { integrationPrNumber: number; integrationPrUrl: string; mergedAt: string; baseRefName: string }>}
 */
function extractBatchClosedPrs(prs) {
  /** @type {Map<number, { integrationPrNumber: number; integrationPrUrl: string; mergedAt: string; baseRefName: string }>} */
  const map = new Map();
  if (!Array.isArray(prs)) return map;
  for (const pr of prs) {
    const ref = String(pr?.headRefName || pr?.head?.ref || '');
    if (!ref.startsWith('integration/')) continue;
    const mergedAt = String(pr?.mergedAt || pr?.merged_at || '');
    if (!mergedAt) continue;
    const body = String(pr?.body || '');
    const baseRefName = String(pr?.baseRefName || pr?.base?.ref || '');
    const integrationPrUrl = String(pr?.url || pr?.html_url || '');
    for (const m of body.matchAll(/Closes\s+#(\d+)/gi)) {
      const num = Number(m[1]);
      if (Number.isFinite(num) && num > 0 && !map.has(num)) {
        map.set(num, {
          integrationPrNumber: Number(pr.number),
          integrationPrUrl,
          mergedAt,
          baseRefName,
        });
      }
    }
  }
  return map;
}

/**
 * Check whether a list of PRs already contains a matching branch + optional base.
 * @param {Array<{ headRefName: string; baseRefName?: string }>} prs
 * @param {string} branch
 * @param {string} base
 */
function hasMatchingPr(prs, branch, base) {
  return prs.some((pr) => pr.headRefName === branch && (!base || !pr.baseRefName || pr.baseRefName === base));
}

/**
 * Normalize target branch entries into deduplicated { branch, base } pairs.
 * @param {Array<{ branch: string; base?: string }>} targetBranches
 */
function normalizeTargetBranches(targetBranches) {
  const seen = new Set();
  /** @type {Array<{ branch: string; base: string }>} */
  const out = [];
  for (const item of targetBranches || []) {
    const branch = String(item?.branch || '').trim();
    const base = String(item?.base || '').trim();
    if (!branch) continue;
    const key = `${branch}\0${base}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ branch, base });
  }
  return out;
}

function toPrComment(c) {
  return { id: c.id, body: c.body || '', createdAt: c.created_at || '',
    authorLogin: c.user?.login || '', authorType: c.user?.type || '',
    authorAssociation: c.author_association || '' };
}

export async function readCommentPages(repoSlug, number, token, fetchPage = githubFetch) {
  const result = [];
  for (let page = 1; ; page++) {
    const rows = await fetchPage(`/repos/${repoSlug}/issues/${number}/comments?per_page=100&page=${page}`, token);
    if (!Array.isArray(rows)) throw new Error('Invalid comments page');
    result.push(...rows);
    if (rows.length < 100) return result;
  }
}

/**
 * Fetch PR snapshot via gh CLI, retrying without statusCheckRollup if checks fail (e.g. HTTP 403).
 * Preserves the 3-call contract when targetBranches is empty.
 * @param {(args: string[]) => string} runGh
 * @param {Array<{ branch: string; base?: string }>} [targetBranches]
 */
export function fetchPrSnapshotWithGh(runGh, targetBranches = []) {
  /** @type {Array<{ number: number; title: string; headRefName: string; baseRefName: string; headSha: string; url: string; isDraft: boolean; ciStatus: string; commentsDegraded?: boolean; comments: Array<{ id?: number; body?: string; createdAt?: string; authorLogin?: string; authorType?: string; authorAssociation?: string }> }>} */
  const openPrs = [];
  /** @type {Array<{ number: number; title: string; headRefName: string; baseRefName: string; url: string; mergedAt: string }>} */
  const mergedPrs = [];
  const targets = normalizeTargetBranches(targetBranches);
  const targetBranchSet = new Set(targets.map((t) => t.branch));

  try {
    let rawOpen;
    let includesChecks = true;
    try {
      rawOpen = runGh([
        'pr',
        'list',
        '--state',
        'open',
        '--limit',
        '100',
        '--json',
        'number,title,headRefName,baseRefName,headRefOid,url,isDraft,statusCheckRollup',
      ]);
    } catch {
      includesChecks = false;
      rawOpen = runGh([
        'pr',
        'list',
        '--state',
        'open',
        '--limit',
        '100',
        '--json',
        'number,title,headRefName,baseRefName,headRefOid,url,isDraft',
      ]);
    }

    const parsedOpen = JSON.parse(rawOpen);
    if (Array.isArray(parsedOpen)) {
      for (const pr of parsedOpen) {
        let ciStatus = 'Unavailable';
        if (includesChecks && Array.isArray(pr.statusCheckRollup)) {
          ciStatus = summarizeCheckRuns(
            pr.statusCheckRollup.map((c) => ({
              status: String(c.status || '').toLowerCase(),
              conclusion: c.conclusion ? String(c.conclusion).toLowerCase() : null,
            })),
          );
        }
        /** @type {Array<{ id?: number; body?: string; createdAt?: string; authorLogin?: string; authorType?: string; authorAssociation?: string }>} */
        let comments = [];
        let commentsDegraded = false;
        if (targets.length > 0 && targetBranchSet.has(pr.headRefName || '')) {
          try {
            const pages = JSON.parse(runGh(['api', '--paginate', '--slurp',
              `repos/{owner}/{repo}/issues/${pr.number}/comments?per_page=100`]));
            if (!Array.isArray(pages) || !pages.every(Array.isArray)) throw new Error('Invalid comment pages');
            comments = pages.flat().map(toPrComment);
          } catch {
            commentsDegraded = true;
          }
        }
        openPrs.push({
          number: pr.number,
          title: pr.title || '',
          headRefName: pr.headRefName || '',
          baseRefName: pr.baseRefName || '',
          headSha: pr.headRefOid || '',
          url: pr.url || '',
          isDraft: Boolean(pr.isDraft),
          ciStatus,
          comments, commentsDegraded,
        });
      }
    }

    const rawMerged = runGh([
      'pr',
      'list',
      '--state',
      'merged',
      '--limit',
      '50',
      '--json',
      'number,title,headRefName,baseRefName,url,mergedAt,body',
    ]);
    const parsedMerged = JSON.parse(rawMerged);
    const batchClosedByPrNumber = extractBatchClosedPrs(parsedMerged);
    if (Array.isArray(parsedMerged)) {
      for (const pr of parsedMerged) {
        mergedPrs.push({
          number: pr.number,
          title: pr.title || '',
          headRefName: pr.headRefName || '',
          baseRefName: pr.baseRefName || '',
          url: pr.url || '',
          mergedAt: pr.mergedAt || '',
        });
      }
    }

    // Exact per-branch closed PR lookup when targetBranches are provided (handles >50 PR pagination & batch-ci closed PRs).
    for (const { branch, base } of targets) {
      if (hasMatchingPr(openPrs, branch, base) || hasMatchingPr(mergedPrs, branch, base)) {
        continue;
      }
      try {
        const rawClosed = runGh([
          'pr',
          'list',
          '--state',
          'closed',
          '--head',
          branch,
          '--limit',
          '10',
          '--json',
          'number,title,headRefName,baseRefName,url,mergedAt',
        ]);
        const parsedClosed = JSON.parse(rawClosed);
        if (Array.isArray(parsedClosed)) {
          for (const pr of parsedClosed) {
            const batch = batchClosedByPrNumber.get(Number(pr.number));
            const baseRefName = pr.baseRefName || batch?.baseRefName || '';
            if (base && baseRefName && baseRefName !== base) continue;
            const effectiveMergedAt =
              pr.mergedAt ||
              (batch && (!pr.baseRefName || !batch.baseRefName || pr.baseRefName === batch.baseRefName)
                ? batch.mergedAt
                : '');
            if (!effectiveMergedAt) continue;
            mergedPrs.push({
              number: pr.number,
              title: pr.title || '',
              headRefName: pr.headRefName || '',
              baseRefName,
              url: pr.url || '',
              mergedAt: effectiveMergedAt,
            });
          }
        }
      } catch {
        // Inner failure does not degrade the overall snapshot.
      }
    }

    return { openPrs, mergedPrs, status: /** @type {'ok' | 'degraded'} */ ('ok') };
  } catch {
    return { openPrs, mergedPrs, status: /** @type {'ok' | 'degraded'} */ ('degraded') };
  }
}

/**
 * Fetch open PRs, recently merged PRs, and CI check status with graceful degradation.
 * @param {string | null} repoSlug
 * @param {string | null} token
 * @param {Array<{ branch: string; base?: string }>} [targetBranches]
 */
async function fetchPrSnapshot(repoSlug, token, targetBranches = []) {
  /** @type {Array<{ number: number; title: string; headRefName: string; baseRefName: string; headSha: string; url: string; isDraft: boolean; ciStatus: string; commentsDegraded?: boolean; comments: Array<{ id?: number; body?: string; createdAt?: string; authorLogin?: string; authorType?: string; authorAssociation?: string }> }>} */
  const openPrs = [];
  /** @type {Array<{ number: number; title: string; headRefName: string; baseRefName: string; url: string; mergedAt: string }>} */
  const mergedPrs = [];

  if (!repoSlug) {
    return { openPrs, mergedPrs, status: /** @type {'ok' | 'degraded'} */ ('degraded') };
  }

  const targets = normalizeTargetBranches(targetBranches);
  const targetBranchSet = new Set(targets.map((t) => t.branch));

  if (token) {
    try {
      const openList = await githubFetch(`/repos/${repoSlug}/pulls?state=open&per_page=100`, token);
      if (Array.isArray(openList)) {
        for (const pr of openList) {
          let ciStatus = 'Unavailable';
          try {
            const checkData = await githubFetch(`/repos/${repoSlug}/commits/${pr.head.sha}/check-runs?per_page=100`, token);
            ciStatus = summarizeCheckRuns(checkData?.check_runs || []);
          } catch {
            ciStatus = 'Unavailable';
          }
          /** @type {Array<{ id?: number; body?: string; createdAt?: string; authorLogin?: string; authorType?: string; authorAssociation?: string }>} */
          let comments = [];
          let commentsDegraded = false;
          const headRefName = pr.head?.ref || '';
          if (targets.length > 0 && targetBranchSet.has(headRefName)) {
            try {
              comments = (await readCommentPages(repoSlug, pr.number, token)).map(toPrComment);
            } catch {
              commentsDegraded = true;
            }
          }
          openPrs.push({
            number: pr.number,
            title: pr.title || '',
            headRefName,
            baseRefName: pr.base?.ref || '',
            headSha: pr.head?.sha || '',
            url: pr.html_url || '',
            isDraft: Boolean(pr.draft),
            ciStatus,
            comments, commentsDegraded,
          });
        }
      }

      const closedList = await githubFetch(`/repos/${repoSlug}/pulls?state=closed&sort=updated&direction=desc&per_page=50`, token);
      const batchClosedByPrNumber = extractBatchClosedPrs(closedList);
      if (Array.isArray(closedList)) {
        for (const pr of closedList) {
          const batch = batchClosedByPrNumber.get(Number(pr.number));
          const baseRefName = pr.base?.ref || batch?.baseRefName || '';
          const effectiveMergedAt =
            pr.merged_at ||
            (batch && (!pr.base?.ref || !batch.baseRefName || pr.base.ref === batch.baseRefName)
              ? batch.mergedAt
              : '');
          if (!effectiveMergedAt) continue;
          mergedPrs.push({
            number: pr.number,
            title: pr.title || '',
            headRefName: pr.head?.ref || '',
            baseRefName,
            url: pr.html_url || '',
            mergedAt: effectiveMergedAt,
          });
        }
      }

      const owner = repoSlug.split('/')[0] || '';
      for (const { branch, base } of targets) {
        if (hasMatchingPr(openPrs, branch, base) || hasMatchingPr(mergedPrs, branch, base)) {
          continue;
        }
        try {
          const headParam = encodeURIComponent(`${owner}:${branch}`);
          const branchClosed = await githubFetch(`/repos/${repoSlug}/pulls?state=closed&head=${headParam}&per_page=10`, token);
          if (Array.isArray(branchClosed)) {
            for (const pr of branchClosed) {
              const batch = batchClosedByPrNumber.get(Number(pr.number));
              const baseRefName = pr.base?.ref || batch?.baseRefName || '';
              if (base && baseRefName && baseRefName !== base) continue;
              const effectiveMergedAt =
                pr.merged_at ||
                (batch && (!pr.base?.ref || !batch.baseRefName || pr.base.ref === batch.baseRefName)
                  ? batch.mergedAt
                  : '');
              if (!effectiveMergedAt) continue;
              mergedPrs.push({
                number: pr.number,
                title: pr.title || '',
                headRefName: pr.head?.ref || '',
                baseRefName,
                url: pr.html_url || '',
                mergedAt: effectiveMergedAt,
              });
            }
          }
        } catch {
          // Inner failure does not degrade the overall snapshot.
        }
      }

      return { openPrs, mergedPrs, status: /** @type {'ok' | 'degraded'} */ ('ok') };
    } catch {
      return { openPrs, mergedPrs, status: /** @type {'ok' | 'degraded'} */ ('degraded') };
    }
  }

  // Fallback to gh CLI for local dry-run preview.
  return fetchPrSnapshotWithGh(
    (args) => execFileSync('gh', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }),
    targets,
  );
}

/**
 * Read work-orders ledger and active order branch signals (strictly read-only).
 */
function readRepoSnapshot(config = mergeConfig({})) {
  const defaultBranch = config.branches.default;
  const ordersBranch = config.branches.orders;
  try {
    gitRead(['fetch', '-q', '--no-tags', 'origin', `refs/heads/${defaultBranch}:refs/remotes/origin/${defaultBranch}`, `refs/heads/${ordersBranch}:refs/remotes/origin/${ordersBranch}`]);
  } catch {
    // Allow offline dry-run against already-fetched refs.
  }

  let mainSha = 'unknown';
  try {
    mainSha = gitRead(['rev-parse', '--short=7', `origin/${defaultBranch}`]).trim();
  } catch {
    mainSha = 'unknown';
  }

  /** @type {Record<string, Record<string, string>>} */
  const headersById = {};
  /** @type {Array<{ sha: string; subject: string; committedAt: string }>} */
  let ledgerCommits = [];

  try {
    const files = gitRead(['ls-tree', '--name-only', `origin/${ordersBranch}`, 'orders/'])
      .split(/\r?\n/)
      .filter((p) => /^orders\/[^/]+\.md$/.test(p));

    for (const file of files) {
      const id = file.replace(/^orders\//, '').replace(/\.md$/, '').trim();
      const content = gitRead(['show', `origin/${ordersBranch}:${file}`]);
      headersById[id] = parseOrderHeader(content);
    }

    const logOut = gitRead(['log', '--format=%H%x1f%cI%x1f%s%x1f%b%x1e', `origin/${ordersBranch}`]);
    ledgerCommits = logOut
      .split('\x1e')
      .map((rec) => rec.trim())
      .filter(Boolean)
      .map((rec) => {
        const [sha = '', committedAt = '', subject = '', body = ''] = rec.split('\x1f');
        return { sha, committedAt, subject, body };
      });
  } catch {
    return {
      mainSha,
      orders: [],
      signalsByBranch: new Map(),
      latestCommitAtByBranch: new Map(),
      ledgerStatus: /** @type {'ok' | 'degraded'} */ ('degraded'),
      signalStatus: /** @type {'ok' | 'degraded'} */ ('ok'),
      degradedBranches: /** @type {string[]} */ ([]),
    };
  }

  const orders = parseLedgerCommits(ledgerCommits, headersById);
  const activeBranches = [...new Set(
    orders
      .filter((o) => o.state !== 'DONE' && o.state !== 'CANCELLED' && o.branch)
      .map((o) => o.branch),
  )];

  const amendHeadByBranch = new Map(orders.map((o) => [o.branch, o.amendHead]));

  /** @type {Map<string, ReturnType<typeof parseBranchSignal>>} */
  const signalsByBranch = new Map();
  /** @type {Map<string, string | null>} */
  const latestCommitAtByBranch = new Map();
  /** @type {Set<string>} */
  const degradedBranches = new Set();
  let lsRemoteOk = true;

  if (activeBranches.length > 0) {
    /** @type {Set<string>} */
    const existingRemoteBranches = new Set();
    try {
      const lsOut = gitRead(['ls-remote', '--heads', 'origin', ...activeBranches]);
      for (const line of lsOut.split(/\r?\n/)) {
        const parts = line.trim().split(/\s+/);
        const ref = parts[1] || '';
        if (ref.startsWith('refs/heads/')) {
          existingRemoteBranches.add(ref.slice('refs/heads/'.length));
        }
      }
    } catch {
      lsRemoteOk = false;
    }

    for (const branch of activeBranches) {
      const remoteRef = `refs/remotes/origin/${branch}`;
      if (!lsRemoteOk) {
        degradedBranches.add(branch);
        signalsByBranch.set(branch, null);
        latestCommitAtByBranch.set(branch, null);
        continue;
      }
      if (!existingRemoteBranches.has(branch)) {
        // ls-remote succeeded and confirmed this remote branch does not exist yet.
        signalsByBranch.set(branch, null);
        latestCommitAtByBranch.set(branch, null);
        continue;
      }
      try {
        gitRead(['fetch', '-q', '--no-tags', 'origin', `refs/heads/${branch}:${remoteRef}`]);
      } catch {
        degradedBranches.add(branch);
        signalsByBranch.set(branch, null);
        latestCommitAtByBranch.set(branch, null);
        continue;
      }
      try {
        const branchLog = gitRead(['log', '-n', '30', '--format=%H%x1f%cI%x1f%s%x1f%b%x1e', remoteRef]);
        const commits = branchLog
          .split('\x1e')
          .map((rec) => rec.trim())
          .filter(Boolean)
          .map((rec) => {
            const [sha = '', committedAt = '', subject = '', body = ''] = rec.split('\x1f');
            return { sha, committedAt, subject, body };
          });
        signalsByBranch.set(branch, parseBranchSignal(commitsSinceAmend(commits, amendHeadByBranch.get(branch))));
        const latestNonNoise = commits.find((c) => {
          const subj = String(c.subject ?? '').trim();
          return subj.length > 0 && !NOISE_SIGNAL_RE.test(subj);
        });
        latestCommitAtByBranch.set(branch, latestNonNoise?.committedAt || null);
      } catch {
        degradedBranches.add(branch);
        signalsByBranch.set(branch, null);
        latestCommitAtByBranch.set(branch, null);
      }
    }
  }

  return {
    mainSha,
    orders,
    signalsByBranch,
    latestCommitAtByBranch,
    ledgerStatus: /** @type {'ok' | 'degraded'} */ ('ok'),
    signalStatus: /** @type {'ok' | 'degraded'} */ (degradedBranches.size > 0 || !lsRemoteOk ? 'degraded' : 'ok'),
    degradedBranches: [...degradedBranches],
  };
}

/**
 * Send optional webhook notification without leaking URL or failing dashboard update.
 * @param {string} webhookUrl
 * @param {string} text
 * @param {Array<{ key: string; kind: string; orderId: string; title: string; summary: string; command: string; prUrl: string | null }>} newAlerts
 */
async function sendWebhookBestEffort(webhookUrl, text, newAlerts) {
  try {
    const res = await fetch(webhookUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text, alerts: newAlerts }),
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) {
      console.error(`Dashboard webhook returned HTTP ${res.status} (ignored)`);
    }
  } catch {
    console.error('Dashboard webhook request failed (ignored, URL redacted)');
  }
}

/**
 * Ensure the dashboard label exists, returning quietly on conflict or non-fatal failure.
 * @param {string} repoSlug
 * @param {string} token
 */
async function ensureLabelExists(repoSlug, token, labelName = DASHBOARD_LABEL) {
  try {
    await githubFetch(`/repos/${repoSlug}/labels/${encodeURIComponent(labelName)}`, token);
  } catch {
    try {
      await githubFetch(`/repos/${repoSlug}/labels`, token, {
        method: 'POST',
        body: JSON.stringify({
          name: labelName,
          color: '0E5A8A',
          description: 'Pinned work-order status dashboard',
        }),
      });
    } catch {
      // Label may already exist or lack permission; issue lookup also uses marker.
    }
  }
}

/**
 * Locate existing open dashboard issue by label first, then by body marker or exact title.
 * @param {string} repoSlug
 * @param {string} token
 * @param {{ label?: string; marker?: string; title?: string }} [opts]
 */
async function findDashboardIssue(repoSlug, token, opts = {}) {
  const labelName = opts.label || DASHBOARD_LABEL;
  const marker = opts.marker || DASHBOARD_MARKER;
  const title = opts.title || DASHBOARD_TITLE;
  const byLabel = await githubFetch(
    `/repos/${repoSlug}/issues?state=open&labels=${encodeURIComponent(labelName)}&per_page=20`,
    token,
  );
  if (Array.isArray(byLabel)) {
    const found = byLabel.find((i) => !i.pull_request);
    if (found) return found;
  }

  const allOpen = await githubFetch(`/repos/${repoSlug}/issues?state=open&per_page=100`, token);
  if (Array.isArray(allOpen)) {
    const found = allOpen.find(
      (i) => !i.pull_request && (String(i.body || '').includes(marker) || i.title === title),
    );
    if (found) return found;
  }
  return null;
}

/**
 * Build classified items and unmatched Open PR list from raw snapshot data.
 * @param {{
 *   mainSha: string;
 *   orders: ReturnType<typeof parseLedgerCommits>;
 *   signalsByBranch: Map<string, ReturnType<typeof parseBranchSignal>>;
 *   latestCommitAtByBranch?: Map<string, string | null>;
 *   ledgerStatus?: 'ok' | 'degraded';
 *   signalStatus?: 'ok' | 'degraded';
 *   degradedBranches?: string[];
 * }} repo
 * @param {Awaited<ReturnType<typeof fetchPrSnapshot>>} prs
 * @param {number} nowMs
 * @param {number} staleMinutes
 * @param {{ config?: Record<string, any> | null; fixedP0Ids?: Iterable<string>; newPriorityRuleMinId?: number }} [options]
 */
export function buildDashboardModel(repo, prs, nowMs, staleMinutes, options = {}) {
  const cfg = options?.config ?? null;
  /**
   * Pick the best matching PR for an order, preferring baseRefName === order.base when present.
   * @template {{ headRefName: string; baseRefName?: string }} T
   * @param {T[]} list
   * @param {ReturnType<typeof parseLedgerCommits>[number]} order
   * @returns {T | null}
   */
  const pickPrForOrder = (list, order) => {
    const matches = list.filter((pr) => pr.headRefName && pr.headRefName === order.branch);
    if (matches.length === 0) return null;
    return (
      matches.find((pr) => pr.baseRefName && pr.baseRefName === order.base) ??
      matches.find((pr) => !pr.baseRefName) ??
      null
    );
  };

  const orderPrPairs = repo.orders.map((order) => ({
    order,
    openPr: order.branch ? pickPrForOrder(prs.openPrs, order) : null,
    mergedPr: order.branch ? pickPrForOrder(prs.mergedPrs, order) : null,
  }));

  const completedIds = new Set(
    orderPrPairs
      .filter(
        ({ order, openPr, mergedPr }) =>
          order.state === 'DONE' || isMergedPendingLedger(order, openPr, mergedPr),
      )
      .map(({ order }) => order.id),
  );

  const mergedPendingLedgerIds = orderPrPairs
    .filter(({ order, openPr, mergedPr }) => isMergedPendingLedger(order, openPr, mergedPr))
    .map(({ order }) => order.id)
    .sort(compareOrderIds);

  const activeBranches = new Set(
    orderPrPairs
      .filter(
        ({ order, openPr, mergedPr }) =>
          order.state !== 'DONE' &&
          order.state !== 'CANCELLED' &&
          !isMergedPendingLedger(order, openPr, mergedPr) &&
          Boolean(order.branch),
      )
      .map(({ order }) => order.branch),
  );

  const degradedBranchSet = new Set(repo.degradedBranches ?? []);
  const hasExplicitDegradedList = Array.isArray(repo.degradedBranches);
  const signalStatus = repo.signalStatus ?? /** @type {'ok' | 'degraded'} */ ('ok');

  const schedule = evaluateOrderSchedule(
    orderPrPairs.map(({ order, openPr, mergedPr }) => ({
      id: order.id,
      state: order.state,
      effectiveState: isMergedPendingLedger(order, openPr, mergedPr) ? 'DONE' : order.state,
      after: order.after,
      priority: order.priority === '-' ? undefined : order.priority,
      priorityInfo: order.priorityInfo,
      workflow: order.workflow,
      builder: order.builder,
      reviewer: order.reviewer,
      reviewerClaimed: order.reviewerClaimed,
    })),
    options,
  );

  const items = orderPrPairs.map(({ order, openPr, mergedPr }) => {
    const branchSignal = order.branch ? (repo.signalsByBranch.get(order.branch) ?? null) : null;
    const latestBranchCommitAt = order.branch ? (repo.latestCommitAtByBranch?.get(order.branch) ?? null) : null;
    if (openPr?.commentsDegraded) degradedBranchSet.add(order.branch);
    const prCommentSignal = openPr?.comments
      ? parsePrCommentSignal(openPr.comments, openPr.number, openPr.headSha, laterIso(latestBranchCommitAt, order.amendedAt))
      : null;
    const signal = selectLatestSignal(branchSignal, prCommentSignal);
    const isSignalDegraded =
      Boolean(order.branch) &&
      (degradedBranchSet.has(order.branch) || (!hasExplicitDegradedList && signalStatus === 'degraded'));
    return classifyOrder(
      order,
      signal,
      openPr,
      mergedPr,
      nowMs,
      staleMinutes,
      completedIds,
      isSignalDegraded,
      latestBranchCommitAt,
      schedule.byId.get(order.id) ?? null,
      { allOrders: repo.orders, signalsByBranch: repo.signalsByBranch },
    );
  });

  const otherOpenPrs = prs.openPrs.filter((pr) => !activeBranches.has(pr.headRefName));
  const currentAlerts = items.flatMap((i) => i.alerts);
  const windowMs = 24 * 60 * 60 * 1000;
  const dailyDelegateDecisions = repo.orders
    .flatMap((o) => (Array.isArray(o.delegateDecisions) ? o.delegateDecisions : []))
    .filter((d) => {
      const ms = Date.parse(d.committedAt || '');
      return Number.isFinite(ms) && ms <= nowMs && nowMs - ms <= windowMs;
    })
    .sort((a, b) => (Date.parse(b.committedAt || '') || 0) - (Date.parse(a.committedAt || '') || 0));

  return {
    nowMs,
    mainSha: repo.mainSha,
    staleMinutes,
    items,
    schedule,
    otherOpenPrs,
    mergedPendingLedgerIds,
    currentAlerts,
    dailyDelegateDecisions,
    prApiStatus: prs.status,
    ledgerStatus: repo.ledgerStatus ?? /** @type {'ok' | 'degraded'} */ ('ok'),
    signalStatus: signalStatus === 'degraded' || degradedBranchSet.size > 0
      ? /** @type {'ok' | 'degraded'} */ ('degraded')
      : /** @type {'ok' | 'degraded'} */ ('ok'),
    ...(cfg?.project?.timezone ? { timeZone: cfg.project.timezone } : {}),
    ...(cfg?.branches?.default ? { defaultBranch: cfg.branches.default } : {}),
    ...(cfg?.dashboard?.marker ? { marker: cfg.dashboard.marker } : {}),
    ...(cfg?.dashboard?.title ? { title: cfg.dashboard.title } : {}),
  };
}

/**
 * Apply idempotent Issue create/update and deduplicated Layer 2 notification.
 * Exported with injectable fetcher for deterministic unit tests.
 * @param {{
 *   repoSlug: string;
 *   existingIssue: { number: number; body?: string; html_url?: string } | null;
 *   model: ReturnType<typeof buildDashboardModel>;
 *   ownerHandle: string;
 *   noNotify: boolean;
 *   force: boolean;
 *   createIssue: (body: string) => Promise<{ number: number; html_url?: string }>;
 *   updateIssue: (number: number, body: string) => Promise<unknown>;
 *   postComment: (number: number, body: string) => Promise<unknown>;
 *   listComments?: (number: number) => Promise<Array<{ id: number; body?: string; authorLogin?: string; authorType?: string }>>;
 *   deleteComment?: (commentId: number) => Promise<unknown>;
 *   sendWebhook?: (text: string, newAlerts: ReturnType<typeof buildDashboardModel>['currentAlerts']) => Promise<void>;
 * }} params
 */
export async function syncDashboardIssue(params) {
  const prevBody = params.existingIssue?.body || '';
  const prevHash = params.existingIssue ? extractContentHash(prevBody) : null;
  const prevNotifiedKeys = params.existingIssue ? extractNotifiedAlerts(prevBody) : [];

  // Never overwrite dashboard with a fake empty queue or wipe alert fingerprints when ledger read fails.
  if (params.model.ledgerStatus === 'degraded') {
    return {
      action: /** @type {'created' | 'updated' | 'skipped'} */ ('skipped'),
      issueNumber: params.existingIssue?.number ?? null,
      contentHash: prevHash,
      notifiedCount: 0,
      deletedCommentsCount: 0,
      reason: 'ledger_degraded',
    };
  }

  // When PR API or branch signal read is degraded, preserve previous notified fingerprints
  // (no pruning, no new alerts, no comment cleanup) so transient read failures never emit fake alerts or delete comments.
  const isUpstreamDegraded =
    params.model.prApiStatus === 'degraded' || params.model.signalStatus === 'degraded';
  const { newAlerts, nextNotifiedKeys } = isUpstreamDegraded
    ? { newAlerts: [], nextNotifiedKeys: [...new Set(prevNotifiedKeys)].sort() }
    : computeAlertDelta(params.model.currentAlerts, prevNotifiedKeys);
  const effectiveNotifiedKeys = params.noNotify ? prevNotifiedKeys : nextNotifiedKeys;
  const { markdown, contentHash } = renderDashboardMarkdown({
    ...params.model,
    notifiedKeys: effectiveNotifiedKeys,
  });

  const notifiedUnchanged =
    JSON.stringify([...new Set(prevNotifiedKeys)].sort()) === JSON.stringify([...new Set(effectiveNotifiedKeys)].sort());

  if (!params.existingIssue) {
    const created = await params.createIssue(markdown);
    if (!params.noNotify && newAlerts.length > 0) {
      const comment = formatAlertComment(newAlerts, params.ownerHandle, created.html_url || null);
      await params.postComment(created.number, comment);
      if (params.sendWebhook) await params.sendWebhook(comment, newAlerts);
    }
    return {
      action: /** @type {'created' | 'updated' | 'skipped'} */ ('created'),
      issueNumber: created.number,
      contentHash,
      notifiedCount: params.noNotify ? 0 : newAlerts.length,
      deletedCommentsCount: 0,
    };
  }

  // Clean up resolved github-actions[bot] alert comments before the skipped early return.
  let deletedCommentsCount = 0;
  if (!isUpstreamDegraded && !params.noNotify && params.listComments && params.deleteComment) {
    const activeAlertKeySet = new Set(params.model.currentAlerts.map((a) => a.key));
    try {
      const comments = await params.listComments(params.existingIssue.number);
      if (Array.isArray(comments)) {
        for (const comment of comments) {
          if (isBotAlertCommentResolved(comment, activeAlertKeySet, params.model.currentAlerts)) {
            try {
              await params.deleteComment(comment.id);
              deletedCommentsCount += 1;
            } catch {
              // Best-effort cleanup; never fail dashboard sync on individual delete error.
            }
          }
        }
      }
    } catch {
      // Best-effort cleanup; never fail dashboard sync on comment listing error.
    }
  }

  if (!params.force && prevHash === contentHash && notifiedUnchanged) {
    return {
      action: /** @type {'created' | 'updated' | 'skipped'} */ ('skipped'),
      issueNumber: params.existingIssue.number,
      contentHash,
      notifiedCount: 0,
      deletedCommentsCount,
    };
  }

  await params.updateIssue(params.existingIssue.number, markdown);
  if (!params.noNotify && newAlerts.length > 0) {
    const comment = formatAlertComment(newAlerts, params.ownerHandle, params.existingIssue.html_url || null);
    await params.postComment(params.existingIssue.number, comment);
    if (params.sendWebhook) await params.sendWebhook(comment, newAlerts);
  }
  return {
    action: /** @type {'created' | 'updated' | 'skipped'} */ ('updated'),
    issueNumber: params.existingIssue.number,
    contentHash,
    notifiedCount: params.noNotify ? 0 : newAlerts.length,
    deletedCommentsCount,
  };
}

async function main() {
  const args = parseCliArgs(process.argv.slice(2));
  const config = loadConfig({});
  const nowMs = Date.now();
  const repoSlug = detectRepoSlug() || config.project.repo || null;
  const token = process.env.GITHUB_TOKEN?.trim() || null;
  const ownerHandle = process.env.DASHBOARD_OWNER?.trim() || config.project.owner || (repoSlug ? repoSlug.split('/')[0] : '') || 'owner';
  const webhookUrl = process.env.ORDER_DASHBOARD_WEBHOOK_URL?.trim() || null;

  const repo = readRepoSnapshot(config);
  const targetBranches = repo.orders
    .filter((o) => o.state !== 'DONE' && o.state !== 'CANCELLED' && o.branch)
    .map((o) => ({ branch: o.branch, base: o.base }));
  const prs = await fetchPrSnapshot(repoSlug, token, targetBranches);
  const model = buildDashboardModel(repo, prs, nowMs, args.staleMinutes, { config });

  if (args.updateIssue) {
    if (!repoSlug || !token) {
      throw new Error('--update-issue requires GITHUB_REPOSITORY and GITHUB_TOKEN');
    }
    const labelName = config.dashboard.label || DASHBOARD_LABEL;
    const marker = config.dashboard.marker || DASHBOARD_MARKER;
    const title = config.dashboard.title || DASHBOARD_TITLE;
    await ensureLabelExists(repoSlug, token, labelName);
    const existingIssue = await findDashboardIssue(repoSlug, token, { label: labelName, marker, title });
    const result = await syncDashboardIssue({
      repoSlug,
      existingIssue,
      model,
      ownerHandle,
      noNotify: args.noNotify,
      force: args.force,
      createIssue: (body) =>
        githubFetch(`/repos/${repoSlug}/issues`, token, {
          method: 'POST',
          body: JSON.stringify({
            title,
            body,
            labels: [labelName],
          }),
        }),
      updateIssue: (number, body) =>
        githubFetch(`/repos/${repoSlug}/issues/${number}`, token, {
          method: 'PATCH',
          body: JSON.stringify({ body }),
        }),
      postComment: (number, body) =>
        githubFetch(`/repos/${repoSlug}/issues/${number}/comments`, token, {
          method: 'POST',
          body: JSON.stringify({ body }),
        }),
      listComments: async (number) => {
        const list = await readCommentPages(repoSlug, number, token);
        return list.map((c) => ({
          id: c.id,
          body: c.body || '',
          authorLogin: c.user?.login || '',
          authorType: c.user?.type || '',
        }));
      },
      deleteComment: (commentId) =>
        githubFetch(`/repos/${repoSlug}/issues/comments/${commentId}`, token, {
          method: 'DELETE',
        }),
      sendWebhook: webhookUrl ? (text, alerts) => sendWebhookBestEffort(webhookUrl, text, alerts) : undefined,
    });
    const target = result.issueNumber === null ? 'none' : `#${result.issueNumber}`;
    const reasonSuffix = result.reason ? `, reason=${result.reason}` : '';
    console.log(`Dashboard issue ${target}: ${result.action} (hash=${result.contentHash ?? 'none'}, alerts=${result.notifiedCount}, cleaned=${result.deletedCommentsCount ?? 0}${reasonSuffix})`);
    return;
  }

  const { markdown, contentHash } = renderDashboardMarkdown({
    ...model,
    notifiedKeys: [],
  });

  if (args.output) {
    writeFileSync(args.output, markdown, 'utf8');
    console.log(`Wrote dashboard preview to ${args.output} (hash=${contentHash}, alerts=${model.currentAlerts.length})`);
  } else {
    process.stdout.write(markdown);
  }
}

const isEntrypoint = process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isEntrypoint) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : 'order-dashboard failed');
    process.exit(1);
  });
}
