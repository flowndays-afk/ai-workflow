// Pure, read-only order priority, dependency schedule, and queue snapshot evaluator
// for ai-workflow. Shared single source of truth for core/order-priority.mjs,
// core/order-dashboard.mjs, and core/handshake.sh (queue_snapshot_rows).
//
// Security & boundary invariants:
//   - Zero external runtime dependencies.
//   - Depends only on ../contracts/index.mjs plus node:fs / node:url for read-only CLI mode.
//   - Never writes files, spawns subprocesses, makes network calls, or mutates Git state.
//   - Never runs dynamic imports, eval, or new Function.

import fs from 'node:fs';
import { pathToFileURL } from 'node:url';
import { CONTRACT_VERSION } from '../contracts/index.mjs';

export const ORDERS_MODULE_VERSION = '1.0.0';
export const ORDERS_CONTRACT_VERSION = CONTRACT_VERSION;
export const ORDERS_SNAPSHOT_SCHEMA = 'ai-workflow.order-priority-snapshot';

export const VALID_PRIORITIES = /** @type {const} */ (['P0', 'P1', 'P2', 'P3']);
export const DEFAULT_FIXED_P0_IDS = Object.freeze([]);
export const DEFAULT_NEW_PRIORITY_RULE_MIN_ID = 1;
export const FIXED_P0_IDS = new Set(DEFAULT_FIXED_P0_IDS);
export const NEW_PRIORITY_RULE_MIN_ID = DEFAULT_NEW_PRIORITY_RULE_MIN_ID;
export const LEGACY_FALLBACK_PRIORITY = /** @type {const} */ ('P2');
export const DUPLICATE_PRIORITY_PREFIX = 'DUPLICATE:';

/** @type {Record<'P0' | 'P1' | 'P2' | 'P3', string>} */
export const PRIORITY_LABELS = {
  P0: 'Unblock/Fix',
  P1: 'Foundation',
  P2: 'Enhancement',
  P3: 'Optional',
};

const DEFAULT_AGENTS_RE = 'claude|codex|antigravity';

export class OrdersEvaluationError extends Error {
  /**
   * @param {string} code
   * @param {string} message
   */
  constructor(code, message) {
    super(`${code}: ${message}`);
    this.name = 'OrdersEvaluationError';
    this.code = code;
  }
}

/** @typedef {'P0' | 'P1' | 'P2' | 'P3'} PriorityLevel */
/** @typedef {'NEW' | 'CLAIMED' | 'BLOCKED' | 'DONE' | 'CANCELLED'} OrderState */
/** @typedef {'valid' | 'missing' | 'invalid' | 'duplicate'} DeclaredPriorityStatus */
/** @typedef {'declared' | 'fixed_p0' | 'legacy_downgraded' | 'legacy_kept' | 'legacy_fallback' | 'invalid_fallback' | 'historical'} PriorityOrigin */

/**
 * Sanitize a value for safe single-line TSV output (never inject tabs, CR, or LF).
 * @param {unknown} value
 * @returns {string}
 */
function sanitizeTsv(value) {
  return String(value ?? '').replace(/[\t\r\n]+/g, ' ').trim();
}

/**
 * Parse a comma-separated list of fixed P0 IDs.
 * @param {string | Iterable<string> | null | undefined} source
 * @returns {Set<string>}
 */
function normalizeFixedP0Ids(source) {
  if (!source) return new Set();
  if (source instanceof Set) {
    return new Set([...source].map(cleanOrderId).filter(Boolean));
  }
  if (typeof source === 'string') {
    return new Set(
      source
        .split(',')
        .map(cleanOrderId)
        .filter(Boolean),
    );
  }
  return new Set([...source].map(cleanOrderId).filter(Boolean));
}

/**
 * Resolve priority rule options from explicit overrides or a loaded config object.
 * @param {{ fixedP0Ids?: Iterable<string> | string; newPriorityRuleMinId?: number | string; config?: Record<string, any> }} [options]
 */
function resolvePriorityOptions(options = {}) {
  const cfgPolicy = options?.config?.policy ?? null;
  const fixedSource = options?.fixedP0Ids ?? cfgPolicy?.fixedP0Ids ?? DEFAULT_FIXED_P0_IDS;
  const fixedSet = normalizeFixedP0Ids(fixedSource);
  const rawMin = options?.newPriorityRuleMinId ?? cfgPolicy?.newPriorityRuleMinId ?? DEFAULT_NEW_PRIORITY_RULE_MIN_ID;
  const parsedMin = typeof rawMin === 'string' && /^[0-9]+$/.test(rawMin.trim()) ? Number(rawMin.trim()) : rawMin;
  const newPriorityRuleMinId = Number.isInteger(parsedMin) && parsedMin >= 1
    ? parsedMin
    : DEFAULT_NEW_PRIORITY_RULE_MIN_ID;
  return { fixedP0Ids: fixedSet, newPriorityRuleMinId };
}

/**
 * Normalize an order ID by trimming whitespace and stripping a leading "#".
 * Preserves leading zeros and suffixes so ledger keys like "07" and "39a" stay exact.
 * @param {string | number | null | undefined} raw
 * @returns {string}
 */
export function cleanOrderId(raw) {
  return String(raw ?? '').trim().replace(/^#/, '');
}

/**
 * State recorded by one ledger subject, or null when it does not change the state.
 * Callers walk commits newest first and keep the first non-null result. Mirrors ledger_state in handshake.sh:
 * a malformed [ORDER:AMEND] is ignored, so the order keeps its older (blocked) state.
 * @param {string[]} tokens whitespace-split subject: tag, id, then fields
 * @returns {OrderState | null}
 */
export function ledgerEventState(tokens) {
  const tag = tokens[0] ?? '';
  if (tag === '[ORDER:DONE]') return 'DONE';
  if (tag === '[ORDER:CANCEL]') return 'CANCELLED';
  if (tag === '[ORDER:BLOCKED]') return 'BLOCKED';
  if (tag === '[ORDER:CLAIM]' || tag === '[ORDER:TAKEOVER]') return 'CLAIMED';
  if (tag === '[ORDER:RELEASE]' && tokens[2] === 'role=builder') return 'NEW';
  if (tag === '[ORDER:AMEND]') {
    if (tokens[3] === 'state=NEW') return 'NEW';
    if (tokens[3] === 'state=CLAIMED') return 'CLAIMED';
  }
  return null;
}

/**
 * Extract numeric prefix and trailing suffix for rule cutoff and natural sorting.
 * @param {string | number | null | undefined} raw
 * @returns {{ id: string; num: number | null; suffix: string }}
 */
export function parseOrderIdParts(raw) {
  const id = cleanOrderId(raw);
  const match = id.match(/^([0-9]+)(.*)$/);
  if (!match) {
    return { id, num: null, suffix: id };
  }
  return {
    id,
    num: Number(match[1]),
    suffix: match[2] ?? '',
  };
}

/**
 * Deterministic ASCII code-unit string comparison matching POSIX LC_ALL=C awk.
 * @param {string} a
 * @param {string} b
 * @returns {number}
 */
function compareAscii(a, b) {
  if (a === b) return 0;
  return a < b ? -1 : 1;
}

/**
 * Compare two order IDs numerically first, then ASCII suffix, then raw ID.
 * Examples: "7" < "10" < "39" < "39a" < "39b" < "100".
 * @param {string} a
 * @param {string} b
 * @returns {number}
 */
export function compareOrderIds(a, b) {
  const pa = parseOrderIdParts(a);
  const pb = parseOrderIdParts(b);
  if (pa.num !== null && pb.num !== null) {
    if (pa.num !== pb.num) return pa.num - pb.num;
    const sufCmp = compareAscii(pa.suffix, pb.suffix);
    if (sufCmp !== 0) return sufCmp;
    return compareAscii(pa.id, pb.id);
  }
  if (pa.num !== null) return -1;
  if (pb.num !== null) return 1;
  return compareAscii(pa.id, pb.id);
}

/**
 * Check whether a string is a valid canonical priority ("P0".."P3").
 * @param {string | null | undefined} value
 * @returns {value is PriorityLevel}
 */
export function isValidPriority(value) {
  return value === 'P0' || value === 'P1' || value === 'P2' || value === 'P3';
}

/**
 * Numeric rank where lower means more urgent (P0=0 .. P3=3, unknown=99).
 * @param {PriorityLevel | string | null | undefined} priority
 * @returns {number}
 */
export function priorityRank(priority) {
  if (priority === 'P0') return 0;
  if (priority === 'P1') return 1;
  if (priority === 'P2') return 2;
  if (priority === 'P3') return 3;
  return 99;
}

/**
 * Split comma-separated AFTER dependencies into deduplicated exact IDs.
 * @param {string | string[] | null | undefined} raw
 * @returns {string[]}
 */
export function parseAfterDependencies(raw) {
  if (!raw) return [];
  const parts = Array.isArray(raw) ? raw : String(raw).split(',');
  /** @type {string[]} */
  const out = [];
  const seen = new Set();
  for (const part of parts) {
    const dep = cleanOrderId(part);
    if (!dep || dep === '-' || seen.has(dep)) continue;
    seen.add(dep);
    out.push(dep);
  }
  return out;
}

/**
 * Parse a single header PRIORITY value (including our duplicate sentinel) into structured metadata.
 * @param {string | null | undefined} rawHeaderValue
 * @returns {{
 *   count: number;
 *   rawValues: string[];
 *   declaredPriority: PriorityLevel | null;
 *   status: DeclaredPriorityStatus;
 *   raw: string | null;
 * }}
 */
export function parseHeaderPriorityValue(rawHeaderValue) {
  if (rawHeaderValue === undefined || rawHeaderValue === null) {
    return { count: 0, rawValues: [], declaredPriority: null, status: 'missing', raw: null };
  }
  const text = String(rawHeaderValue).replace(/\r/g, '').trim();
  if (text.startsWith(DUPLICATE_PRIORITY_PREFIX)) {
    const inner = text.slice(DUPLICATE_PRIORITY_PREFIX.length).trim();
    const rawValues = inner ? inner.split('|').map((s) => s.trim()) : [];
    return {
      count: Math.max(2, rawValues.length),
      rawValues,
      declaredPriority: null,
      status: 'duplicate',
      raw: inner || 'duplicate',
    };
  }
  if (isValidPriority(text)) {
    return { count: 1, rawValues: [text], declaredPriority: text, status: 'valid', raw: text };
  }
  return {
    count: 1,
    rawValues: [text],
    declaredPriority: null,
    status: 'invalid',
    raw: text,
  };
}

/**
 * Inspect PRIORITY lines strictly inside the order header (before the first "## " heading).
 * Body text after "## " is ignored completely.
 * @param {string} markdown
 * @returns {{
 *   count: number;
 *   rawValues: string[];
 *   declaredPriority: PriorityLevel | null;
 *   status: DeclaredPriorityStatus;
 *   raw: string | null;
 * }}
 */
export function inspectOrderPriorityHeader(markdown) {
  const lines = String(markdown ?? '').split(/\r?\n/);
  /** @type {string[]} */
  const rawValues = [];
  for (const rawLine of lines) {
    const line = rawLine.replace(/\r$/, '');
    if (line.startsWith('## ')) break;
    const match = line.match(/^PRIORITY:(.*)$/);
    if (!match) continue;
    rawValues.push((match[1] ?? '').trim());
  }
  if (rawValues.length === 0) {
    return { count: 0, rawValues, declaredPriority: null, status: 'missing', raw: null };
  }
  if (rawValues.length > 1) {
    return {
      count: rawValues.length,
      rawValues,
      declaredPriority: null,
      status: 'duplicate',
      raw: rawValues.join(' | '),
    };
  }
  const single = rawValues[0] ?? '';
  if (isValidPriority(single)) {
    return { count: 1, rawValues, declaredPriority: single, status: 'valid', raw: single };
  }
  return { count: 1, rawValues, declaredPriority: null, status: 'invalid', raw: single };
}

/**
 * Validate that a new order markdown header contains exactly one legal PRIORITY (P0..P3).
 * @param {string} markdown
 * @returns {{ ok: boolean; priority?: PriorityLevel; reason?: string }}
 */
export function validateOrderPriorityHeader(markdown) {
  const info = inspectOrderPriorityHeader(markdown);
  if (info.status === 'valid' && info.declaredPriority) {
    return { ok: true, priority: info.declaredPriority };
  }
  if (info.status === 'missing') {
    return { ok: false, reason: 'missing header PRIORITY (expected exactly one of P0, P1, P2, P3)' };
  }
  if (info.status === 'duplicate') {
    return { ok: false, reason: `duplicate header PRIORITY (${info.raw ?? ''})` };
  }
  return { ok: false, reason: `invalid header PRIORITY (${info.raw ?? ''}; expected P0, P1, P2, P3)` };
}

/**
 * Compute base effective priority for one order before recursive successor inheritance.
 * - DONE / CANCELLED: historical, never downgraded or warned.
 * - Exact IDs in fixedP0Ids (no suffix): fixed P0.
 * - Numeric IDs >= newPriorityRuleMinId: declared value without downgrade.
 * - Older legacy IDs (< newPriorityRuleMinId or non-numeric): P0->P1, P1->P2, P2->P3, P3->P3;
 *   missing/invalid/duplicate falls back to P2 with a warning.
 * - Never inspects order titles.
 * @param {string} id
 * @param {{ declaredPriority: PriorityLevel | null; status: DeclaredPriorityStatus; raw: string | null }} headerInfo
 * @param {OrderState} state
 * @param {{ fixedP0Ids?: Iterable<string> | string; newPriorityRuleMinId?: number | string; config?: Record<string, any> }} [options]
 * @returns {{
 *   declaredPriority: PriorityLevel | null;
 *   declaredStatus: DeclaredPriorityStatus;
 *   declaredRaw: string | null;
 *   baseEffectivePriority: PriorityLevel | null;
 *   priorityOrigin: PriorityOrigin;
 *   priorityWarning: string | null;
 * }}
 */
export function computeBasePriority(id, headerInfo, state, options = {}) {
  const { fixedP0Ids, newPriorityRuleMinId } = resolvePriorityOptions(options);
  const { num, suffix } = parseOrderIdParts(id);
  const declaredPriority = headerInfo.declaredPriority;
  const declaredStatus = headerInfo.status;
  const declaredRaw = headerInfo.raw;

  if (state === 'DONE' || state === 'CANCELLED') {
    return {
      declaredPriority,
      declaredStatus,
      declaredRaw,
      baseEffectivePriority: declaredPriority,
      priorityOrigin: 'historical',
      priorityWarning: null,
    };
  }

  if (num !== null && suffix === '' && fixedP0Ids.has(String(num))) {
    return {
      declaredPriority,
      declaredStatus,
      declaredRaw,
      baseEffectivePriority: 'P0',
      priorityOrigin: 'fixed_p0',
      priorityWarning: null,
    };
  }

  const issueText =
    declaredStatus === 'missing'
      ? 'missing header PRIORITY, defaulting to P2'
      : declaredStatus === 'duplicate'
        ? `duplicate header PRIORITY (${declaredRaw ?? ''}), defaulting to P2`
        : `invalid header PRIORITY (${declaredRaw || 'empty'}), defaulting to P2`;

  if (num !== null && num >= newPriorityRuleMinId) {
    if (declaredStatus === 'valid' && declaredPriority) {
      return {
        declaredPriority,
        declaredStatus,
        declaredRaw,
        baseEffectivePriority: declaredPriority,
        priorityOrigin: 'declared',
        priorityWarning: null,
      };
    }
    return {
      declaredPriority: null,
      declaredStatus,
      declaredRaw,
      baseEffectivePriority: LEGACY_FALLBACK_PRIORITY,
      priorityOrigin: 'invalid_fallback',
      priorityWarning: issueText,
    };
  }

  // Legacy downgrade rule for orders strictly below newPriorityRuleMinId.
  if (declaredStatus === 'valid' && declaredPriority) {
    if (declaredPriority === 'P0') {
      return { declaredPriority, declaredStatus, declaredRaw, baseEffectivePriority: 'P1', priorityOrigin: 'legacy_downgraded', priorityWarning: null };
    }
    if (declaredPriority === 'P1') {
      return { declaredPriority, declaredStatus, declaredRaw, baseEffectivePriority: 'P2', priorityOrigin: 'legacy_downgraded', priorityWarning: null };
    }
    if (declaredPriority === 'P2') {
      return { declaredPriority, declaredStatus, declaredRaw, baseEffectivePriority: 'P3', priorityOrigin: 'legacy_downgraded', priorityWarning: null };
    }
    return { declaredPriority, declaredStatus, declaredRaw, baseEffectivePriority: 'P3', priorityOrigin: 'legacy_kept', priorityWarning: null };
  }

  return {
    declaredPriority: null,
    declaredStatus,
    declaredRaw,
    baseEffectivePriority: LEGACY_FALLBACK_PRIORITY,
    priorityOrigin: 'legacy_fallback',
    priorityWarning: issueText,
  };
}

/**
 * Compare two scheduled order items by effective priority ascending, then natural ID ascending.
 * @param {{ id: string; effectivePriority: PriorityLevel | string | null }} a
 * @param {{ id: string; effectivePriority: PriorityLevel | string | null }} b
 * @returns {number}
 */
export function compareByEffectivePriority(a, b) {
  const rankDiff = priorityRank(a.effectivePriority) - priorityRank(b.effectivePriority);
  if (rankDiff !== 0) return rankDiff;
  return compareOrderIds(a.id, b.id);
}

/**
 * Iterative DFS cycle finder from startId over active (non-DONE, non-CANCELLED) dependencies.
 * Matches recursive DFS traversal order without call-stack depth limits.
 * @param {string} startId
 * @param {Map<string, { graphState: OrderState; afterList: string[] }>} rawById
 * @returns {string[] | null}
 */
function findCycleFromNode(startId, rawById) {
  const startRaw = rawById.get(startId);
  if (!startRaw || startRaw.graphState === 'DONE' || startRaw.graphState === 'CANCELLED') {
    return null;
  }
  /** @type {Set<string>} */
  const visited = new Set();
  /** @type {Array<{ id: string; path: string[]; nextIdx: number }>} */
  const stack = [{ id: startId, path: [startId], nextIdx: 0 }];

  while (stack.length > 0) {
    const frame = stack[stack.length - 1];
    const curRaw = rawById.get(frame.id);
    if (!curRaw || curRaw.graphState === 'DONE' || curRaw.graphState === 'CANCELLED' || frame.nextIdx >= curRaw.afterList.length) {
      stack.pop();
      continue;
    }
    const depId = curRaw.afterList[frame.nextIdx];
    frame.nextIdx += 1;
    if (depId === startId) {
      return [...frame.path, startId];
    }
    const depRaw = rawById.get(depId);
    if (!depRaw || depRaw.graphState === 'DONE' || depRaw.graphState === 'CANCELLED') continue;
    if (visited.has(depId)) continue;
    visited.add(depId);
    stack.push({ id: depId, path: [...frame.path, depId], nextIdx: 0 });
  }
  return null;
}

/**
 * @typedef {{
 *   id: string;
 *   state: OrderState;
 *   effectiveState?: OrderState;
 *   after?: string[] | string;
 *   priority?: string | null;
 *   priorityInfo?: { declaredPriority: PriorityLevel | null; status: DeclaredPriorityStatus; raw: string | null };
 *   workflow?: string;
 *   builder?: string;
 *   reviewer?: string;
 *   reviewerClaimed?: boolean;
 * }} ScheduleOrderInput
 */

/**
 * @typedef {{
 *   id: string;
 *   state: OrderState;
 *   graphState: OrderState;
 *   after: string[];
 *   declaredPriority: PriorityLevel | null;
 *   declaredStatus: DeclaredPriorityStatus;
 *   declaredRaw: string | null;
 *   baseEffectivePriority: PriorityLevel | null;
 *   effectivePriority: PriorityLevel | null;
 *   priorityOrigin: PriorityOrigin;
 *   priorityWarning: string | null;
 *   inheritedFrom: string | null;
 *   inheritedVia: string | null;
 *   missingDeps: string[];
 *   blockedDeps: string[];
 *   cancelledDeps: string[];
 *   waitingDeps: string[];
 *   cycleDeps: string[];
 *   inCycle: boolean;
 *   cyclePath: string[];
 *   ledgerPendingDeps: string[];
 *   unmetDeps: string[];
 *   isDeadBlocked: boolean;
 *   blockReasons: string[];
 *   builderClaimable: boolean;
 *   reviewerClaimable: boolean;
 *   globalRank: number | null;
 *   builderRank: number | null;
 *   reviewerRank: number | null;
 * }} EvaluatedOrder
 */

/**
 * Evaluate effective priority, recursive successor inheritance, cycle/dead-dependency blocking,
 * global ranking, and separate Builder / Reviewer claimable queues from an order snapshot.
 * @param {ScheduleOrderInput[]} inputOrders
 * @param {{ fixedP0Ids?: Iterable<string> | string; newPriorityRuleMinId?: number | string; config?: Record<string, any> }} [options]
 * @returns {{
 *   byId: Map<string, EvaluatedOrder>;
 *   activeGlobalOrder: EvaluatedOrder[];
 *   builderClaimableOrder: EvaluatedOrder[];
 *   reviewerClaimableOrder: EvaluatedOrder[];
 *   allOrders: EvaluatedOrder[];
 * }}
 */
export function evaluateOrderSchedule(inputOrders, options = {}) {
  const priorityOpts = resolvePriorityOptions(options);
  /** @type {Map<string, ScheduleOrderInput & { id: string; graphState: OrderState; afterList: string[] }>} */
  const rawById = new Map();
  /** @type {string[]} */
  const ids = [];

  for (const order of inputOrders) {
    const id = cleanOrderId(order.id);
    if (!id || rawById.has(id)) continue;
    const afterList = parseAfterDependencies(order.after);
    const graphState = order.effectiveState ?? order.state;
    rawById.set(id, { ...order, id, graphState, afterList });
    ids.push(id);
  }
  ids.sort(compareOrderIds);

  /** @type {Map<string, ReturnType<typeof computeBasePriority>>} */
  const baseById = new Map();
  for (const id of ids) {
    const raw = rawById.get(id);
    if (!raw) continue;
    const headerInfo = raw.priorityInfo ?? parseHeaderPriorityValue(raw.priority);
    baseById.set(id, computeBasePriority(id, headerInfo, raw.graphState, priorityOpts));
  }

  const maxPasses = Math.max(1, ids.length + 1);

  // 1. Iterative cycle detection on unfinished non-cancelled nodes.
  /** @type {Map<string, string[]>} */
  const cyclePathById = new Map();
  for (const startId of ids) {
    const foundPath = findCycleFromNode(startId, rawById);
    if (foundPath) {
      cyclePathById.set(startId, foundPath);
    }
  }

  // 2. Direct and transitive dead-blocked detection for NEW orders.
  /** @type {Map<string, boolean>} */
  const isDeadMap = new Map();
  for (const id of ids) {
    const raw = rawById.get(id);
    if (!raw) continue;
    if (raw.graphState === 'BLOCKED' || raw.graphState === 'CANCELLED') {
      isDeadMap.set(id, true);
      continue;
    }
    if (raw.graphState === 'DONE' || raw.graphState === 'CLAIMED') {
      isDeadMap.set(id, false);
      continue;
    }
    let dead = cyclePathById.has(id);
    for (const depId of raw.afterList) {
      const depRaw = rawById.get(depId);
      if (!depRaw || depRaw.graphState === 'BLOCKED' || depRaw.graphState === 'CANCELLED' || cyclePathById.has(depId)) {
        dead = true;
        break;
      }
    }
    isDeadMap.set(id, dead);
  }

  for (let pass = 0; pass < maxPasses; pass += 1) {
    let changed = false;
    for (const id of ids) {
      const raw = rawById.get(id);
      if (!raw || raw.graphState !== 'NEW' || isDeadMap.get(id)) continue;
      for (const depId of raw.afterList) {
        const depRaw = rawById.get(depId);
        if (depRaw && depRaw.graphState === 'NEW' && isDeadMap.get(depId)) {
          isDeadMap.set(id, true);
          changed = true;
          break;
        }
      }
    }
    if (!changed) break;
  }

  // 3. Recursive fixed-point priority inheritance from active successors (NEW / CLAIMED).
  // Tie-break strictly on (rank asc, rootId asc, hops asc, viaId asc).
  /** @type {Map<string, { rank: number; priority: PriorityLevel | null; inherited: boolean; rootId: string | null; viaId: string | null; hops: number }>} */
  const effState = new Map();
  for (const id of ids) {
    const base = baseById.get(id);
    const bp = base?.baseEffectivePriority ?? null;
    effState.set(id, {
      rank: priorityRank(bp),
      priority: bp,
      inherited: false,
      rootId: bp ? id : null,
      viaId: null,
      hops: 0,
    });
  }

  for (let pass = 0; pass < maxPasses; pass += 1) {
    let changed = false;
    for (const succId of ids) {
      const succRaw = rawById.get(succId);
      const succEff = effState.get(succId);
      if (!succRaw || !succEff || !succEff.priority || !succEff.rootId) continue;
      if (succRaw.graphState !== 'NEW' && succRaw.graphState !== 'CLAIMED') continue;
      const succIsDead = Boolean(isDeadMap.get(succId));

      for (const depId of succRaw.afterList) {
        if (depId === succId) continue;
        const depRaw = rawById.get(depId);
        const depEff = effState.get(depId);
        if (!depRaw || !depEff) continue;
        if (depRaw.graphState === 'DONE' || depRaw.graphState === 'CANCELLED') continue;
        if (succIsDead && depRaw.graphState !== 'BLOCKED') continue;
        if (succEff.rootId === depId) continue;

        const nextHops = succEff.hops + 1;
        let shouldUpdate = false;
        if (succEff.rank < depEff.rank) {
          shouldUpdate = true;
        } else if (succEff.rank === depEff.rank && depEff.inherited) {
          const rootCmp = compareOrderIds(succEff.rootId, depEff.rootId ?? '');
          if (rootCmp < 0) {
            shouldUpdate = true;
          } else if (rootCmp === 0) {
            if (nextHops < depEff.hops) {
              shouldUpdate = true;
            } else if (nextHops === depEff.hops && compareOrderIds(succId, depEff.viaId ?? '') < 0) {
              shouldUpdate = true;
            }
          }
        }

        if (shouldUpdate) {
          depEff.rank = succEff.rank;
          depEff.priority = succEff.priority;
          depEff.inherited = true;
          depEff.rootId = succEff.rootId;
          depEff.viaId = succId;
          depEff.hops = nextHops;
          changed = true;
        }
      }
    }
    if (!changed) break;
  }

  // 4. Build evaluated records with explicit block reasons and global/role eligibility.
  /** @type {Map<string, EvaluatedOrder>} */
  const byId = new Map();
  /** @type {EvaluatedOrder[]} */
  const allOrders = [];

  for (const id of ids) {
    const raw = rawById.get(id);
    const base = baseById.get(id);
    const eff = effState.get(id);
    if (!raw || !base || !eff) continue;

    /** @type {string[]} */
    const missingDeps = [];
    /** @type {string[]} */
    const blockedDeps = [];
    /** @type {string[]} */
    const cancelledDeps = [];
    /** @type {string[]} */
    const waitingDeps = [];
    /** @type {string[]} */
    const cycleDeps = [];
    /** @type {string[]} */
    const ledgerPendingDeps = [];
    /** @type {string[]} */
    const unmetDeps = [];

    const cyclePath = cyclePathById.get(id) ?? [];
    const inCycle = cyclePath.length > 0;

    for (const depId of raw.afterList) {
      const depRaw = rawById.get(depId);
      if (!depRaw) {
        missingDeps.push(depId);
        unmetDeps.push(depId);
      } else if (depRaw.graphState === 'DONE') {
        if (depRaw.state !== 'DONE') {
          ledgerPendingDeps.push(depId);
        }
      } else if (depRaw.graphState === 'CANCELLED') {
        cancelledDeps.push(depId);
        unmetDeps.push(depId);
      } else if (depRaw.graphState === 'BLOCKED') {
        blockedDeps.push(depId);
        unmetDeps.push(depId);
      } else {
        waitingDeps.push(depId);
        unmetDeps.push(depId);
        if (cyclePathById.has(depId)) {
          cycleDeps.push(depId);
        }
      }
    }

    /** @type {string[]} */
    const blockReasons = [];
    if (raw.graphState === 'BLOCKED') {
      blockReasons.push('blocked');
    } else if (raw.graphState === 'CANCELLED') {
      blockReasons.push('cancelled');
    } else if (raw.graphState === 'DONE') {
      // No block reason.
    } else if (raw.graphState === 'NEW') {
      if (missingDeps.length > 0) {
        blockReasons.push(`missing prerequisite ${missingDeps.map((d) => `#${d}`).join(', ')}`);
      }
      if (inCycle) {
        blockReasons.push(`dependency cycle ${cyclePath.map((d) => `#${d}`).join(' -> ')}`);
      } else if (cycleDeps.length > 0) {
        blockReasons.push(`prerequisite in cycle ${cycleDeps.map((d) => `#${d}`).join(', ')}`);
      }
      if (cancelledDeps.length > 0) {
        blockReasons.push(`cancelled prerequisite ${cancelledDeps.map((d) => `#${d}`).join(', ')}`);
      }
      if (blockedDeps.length > 0) {
        blockReasons.push(`blocked prerequisite ${blockedDeps.map((d) => `#${d}`).join(', ')}`);
      }
      const pureWaiting = waitingDeps.filter((d) => !cycleDeps.includes(d));
      if (pureWaiting.length > 0) {
        blockReasons.push(`waiting on ${pureWaiting.map((d) => `#${d}`).join(', ')}`);
      }
      if (unmetDeps.length === 0 && !inCycle && ledgerPendingDeps.length > 0) {
        blockReasons.push(`awaiting ledger close ${ledgerPendingDeps.map((d) => `#${d}`).join(', ')}`);
      }
    }

    const isDeadBlocked = Boolean(isDeadMap.get(id));
    const builderClaimable =
      raw.graphState === 'NEW' && unmetDeps.length === 0 && !inCycle && ledgerPendingDeps.length === 0;
    const reviewerName = String(raw.reviewer ?? 'OPEN').trim();
    const reviewerUnclaimed =
      raw.reviewerClaimed !== undefined
        ? !raw.reviewerClaimed
        : reviewerName === '' || reviewerName === 'OPEN';
    const reviewerClaimable =
      raw.graphState === 'CLAIMED'
      && raw.workflow !== 'SWARM'
      && reviewerUnclaimed;

    /** @type {EvaluatedOrder} */
    const record = {
      id,
      state: raw.state,
      graphState: raw.graphState,
      after: raw.afterList,
      declaredPriority: base.declaredPriority,
      declaredStatus: base.declaredStatus,
      declaredRaw: base.declaredRaw,
      baseEffectivePriority: base.baseEffectivePriority,
      effectivePriority: eff.priority,
      priorityOrigin: base.priorityOrigin,
      priorityWarning: base.priorityWarning,
      inheritedFrom: eff.inherited ? eff.rootId : null,
      inheritedVia: eff.inherited ? eff.viaId : null,
      missingDeps,
      blockedDeps,
      cancelledDeps,
      waitingDeps,
      cycleDeps,
      inCycle,
      cyclePath,
      ledgerPendingDeps,
      unmetDeps,
      isDeadBlocked,
      blockReasons,
      builderClaimable,
      reviewerClaimable,
      globalRank: null,
      builderRank: null,
      reviewerRank: null,
    };
    byId.set(id, record);
    allOrders.push(record);
  }

  const activeGlobalOrder = allOrders
    .filter((o) => o.graphState !== 'DONE' && o.graphState !== 'CANCELLED')
    .sort(compareByEffectivePriority);
  activeGlobalOrder.forEach((o, idx) => {
    o.globalRank = idx + 1;
  });

  const builderClaimableOrder = activeGlobalOrder.filter((o) => o.builderClaimable);
  builderClaimableOrder.forEach((o, idx) => {
    o.builderRank = idx + 1;
  });

  const reviewerClaimableOrder = activeGlobalOrder.filter((o) => o.reviewerClaimable);
  reviewerClaimableOrder.forEach((o, idx) => {
    o.reviewerRank = idx + 1;
  });

  return {
    byId,
    activeGlobalOrder,
    builderClaimableOrder,
    reviewerClaimableOrder,
    allOrders,
  };
}

/**
 * Format declared priority for display (never hides missing/invalid/duplicate state).
 * @param {Pick<EvaluatedOrder, 'declaredPriority' | 'declaredStatus' | 'declaredRaw'>} info
 * @returns {string}
 */
export function formatDeclaredPriority(info) {
  if (info.declaredStatus === 'valid' && info.declaredPriority) {
    return info.declaredPriority;
  }
  if (info.declaredStatus === 'missing') {
    return 'missing';
  }
  if (info.declaredStatus === 'duplicate') {
    return `duplicate(${info.declaredRaw ?? ''})`;
  }
  return `invalid(${info.declaredRaw || 'empty'})`;
}

/**
 * Format inheritance source for display.
 * @param {Pick<EvaluatedOrder, 'inheritedFrom' | 'inheritedVia'>} info
 * @returns {string}
 */
export function formatInheritanceSource(info) {
  if (!info.inheritedFrom) return '-';
  if (info.inheritedVia && info.inheritedVia !== info.inheritedFrom) {
    return `<- #${info.inheritedFrom} (via #${info.inheritedVia})`;
  }
  return `<- #${info.inheritedFrom}`;
}

/**
 * Format compact priority summary showing declared value, effective value, origin, inheritance, and warning.
 * @param {EvaluatedOrder} info
 * @returns {string}
 */
export function formatPrioritySummary(info) {
  const decl = formatDeclaredPriority(info);
  const eff = info.effectivePriority ?? '-';
  const originTag =
    info.priorityOrigin === 'fixed_p0'
      ? 'fixed P0'
      : info.priorityOrigin === 'legacy_downgraded'
        ? 'legacy downgraded'
        : info.priorityOrigin === 'legacy_kept'
          ? 'legacy kept'
          : info.priorityOrigin === 'legacy_fallback' || info.priorityOrigin === 'invalid_fallback'
            ? 'fallback P2'
            : '';
  const inheritPart = info.inheritedFrom ? ` ${formatInheritanceSource(info)}` : '';
  const originPart = originTag ? ` (${originTag})` : '';
  const warnPart = info.priorityWarning ? ' [!]' : '';
  return `declared ${decl} -> effective ${eff}${originPart}${inheritPart}${warnPart}`;
}

/**
 * Compile allowed-agents regex safely (fail closed on malformed regex).
 * @param {string | undefined} rawRe
 * @returns {RegExp}
 */
function compileAgentRegex(rawRe) {
  const expr = rawRe && rawRe.trim() ? rawRe.trim() : DEFAULT_AGENTS_RE;
  try {
    return new RegExp(`^agent=(${expr})$`);
  } catch (err) {
    throw new OrdersEvaluationError(
      'INVALID_AGENTS_RE',
      `Invalid agents regex "${expr}": ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

/**
 * Evaluate the single-pass Git snapshot stream emitted by core/handshake.sh (`queue_snapshot_rows`):
 *   - `ID\t<id>` lines from `git ls-tree`
 *   - `<tip>:orders/<id>.md:<line>` lines from `git grep`
 *   - `LOG\t<sha> <subject>` lines from `git log` (newest first)
 *
 * Uses evaluateOrderSchedule() as the sole priority/dependency/ranking evaluator while
 * preserving role assignment, engagement independence, and exact 30-column TSV contract.
 *
 * @param {string} streamText
 * @param {{
 *   tip: string;
 *   agent?: string;
 *   fixedP0Ids?: Iterable<string> | string;
 *   newPriorityRuleMinId?: number | string;
 *   agentsRe?: string;
 * }} options
 * @returns {Array<Record<string, any>>}
 */
export function evaluateSnapshotStream(streamText, options) {
  const tip = String(options?.tip ?? '');
  if (!tip) {
    return [];
  }
  const agent = sanitizeTsv(options?.agent ?? '');
  const agentTokRe = compileAgentRegex(options?.agentsRe);
  const priorityOpts = resolvePriorityOptions(options);
  const prefix = `${tip}:orders/`;

  /** @type {Map<string, any>} */
  const orders = new Map();

  const ensureOrder = (id) => {
    let rec = orders.get(id);
    if (!rec) {
      rec = {
        id,
        state: /** @type {OrderState} */ ('NEW'),
        stateDone: false,
        bOwner: '',
        bStatus: '',
        bDone: false,
        rOwner: '',
        rStatus: '',
        rDone: false,
        bEng: new Set(),
        rEng: new Set(),
        inBody: false,
        priRawValues: /** @type {string[]} */ ([]),
        hdrBranch: '',
        hdrAfter: '',
        hdrWf: '',
        hdrB: '',
        hdrR: '',
        hdrFixed: false,
        hdrBm: '',
        hdrRm: '',
      };
      orders.set(id, rec);
    }
    return rec;
  };

  const lines = String(streamText ?? '').split('\n');
  for (const rawLine of lines) {
    const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
    if (!line) continue;

    if (line.startsWith('ID\t')) {
      const id = sanitizeTsv(line.slice(3));
      if (id && !id.includes('/') && cleanOrderId(id) === id) ensureOrder(id);
      continue;
    }

    if (line.startsWith('LOG\t')) {
      const msg = line.slice(4).trimEnd();
      const tok = msg.split(/[ \t]+/);
      if (tok.length < 3) continue;
      // tok[0] = sha, tok[1] = tag, tok[2] = cid, ...
      const subjTokens = tok.slice(1);
      const tag = subjTokens[0] ?? '';
      const cid = subjTokens[1] ?? '';
      const rec = orders.get(cid);
      if (!rec) continue;

      if (!rec.stateDone) {
        const nextState = ledgerEventState(subjTokens);
        if (nextState) {
          rec.state = nextState;
          rec.stateDone = true;
        }
      }

      if (!rec.bDone) {
        if (tag === '[ORDER:RELEASE]' && subjTokens[2] === 'role=builder') {
          rec.bDone = true;
        } else if (tag === '[ORDER:TAKEOVER]' && subjTokens[2] === 'role=builder') {
          const m = (subjTokens[3] ?? '').match(agentTokRe);
          rec.bOwner = m ? m[1] : 'unknown';
          rec.bStatus = 'STARTED';
          rec.bDone = true;
        } else if (tag === '[ORDER:START]' && subjTokens[2] === 'role=builder') {
          const m = (subjTokens[3] ?? '').match(agentTokRe);
          rec.bOwner = m ? m[1] : 'unknown';
          rec.bStatus = 'STARTED';
          rec.bDone = true;
        } else if (tag === '[ORDER:CLAIM]') {
          const m = (subjTokens[2] ?? '').match(agentTokRe);
          rec.bOwner = m ? m[1] : 'unknown';
          rec.bStatus = subjTokens.length === 4 && subjTokens[3] === 'pending' ? 'PENDING' : 'LEGACY';
          rec.bDone = true;
        }
      }

      if (!rec.rDone) {
        if (tag === '[ORDER:RELEASE]' && subjTokens[2] === 'role=reviewer') {
          rec.rDone = true;
        } else if (tag === '[ORDER:TAKEOVER]' && subjTokens[2] === 'role=reviewer') {
          const m = (subjTokens[3] ?? '').match(agentTokRe);
          rec.rOwner = m ? m[1] : 'unknown';
          rec.rStatus = 'STARTED';
          rec.rDone = true;
        } else if (tag === '[ORDER:START]' && subjTokens[2] === 'role=reviewer') {
          const m = (subjTokens[3] ?? '').match(agentTokRe);
          rec.rOwner = m ? m[1] : 'unknown';
          rec.rStatus = 'STARTED';
          rec.rDone = true;
        } else if (tag === '[ORDER:REVIEWER]') {
          const m = (subjTokens[2] ?? '').match(agentTokRe);
          rec.rOwner = m ? m[1] : 'unknown';
          rec.rStatus = subjTokens.length === 4 && subjTokens[3] === 'pending' ? 'PENDING' : 'LEGACY';
          rec.rDone = true;
        }
      }

      if (tag === '[ORDER:START]' && subjTokens[2] === 'role=builder' && (subjTokens[3] ?? '').startsWith('agent=')) {
        rec.bEng.add(subjTokens[3].slice(6));
      }
      if (tag === '[ORDER:START]' && subjTokens[2] === 'role=reviewer' && (subjTokens[3] ?? '').startsWith('agent=')) {
        rec.rEng.add(subjTokens[3].slice(6));
      }
      if (tag === '[ORDER:TAKEOVER]' && subjTokens[2] === 'role=builder') {
        if ((subjTokens[3] ?? '').startsWith('agent=')) rec.bEng.add(subjTokens[3].slice(6));
        if ((subjTokens[4] ?? '').startsWith('from=')) rec.bEng.add(subjTokens[4].slice(5));
      }
      if (tag === '[ORDER:TAKEOVER]' && subjTokens[2] === 'role=reviewer') {
        if ((subjTokens[3] ?? '').startsWith('agent=')) rec.rEng.add(subjTokens[3].slice(6));
        if ((subjTokens[4] ?? '').startsWith('from=')) rec.rEng.add(subjTokens[4].slice(5));
      }
      if (tag === '[ORDER:CLAIM]' && subjTokens.length === 3 && (subjTokens[2] ?? '').startsWith('agent=')) {
        rec.bEng.add(subjTokens[2].slice(6));
      }
      if (tag === '[ORDER:REVIEWER]' && subjTokens.length === 3 && (subjTokens[2] ?? '').startsWith('agent=')) {
        rec.rEng.add(subjTokens[2].slice(6));
      }
      continue;
    }

    if (line.startsWith(prefix)) {
      const rest = line.slice(prefix.length);
      const pos = rest.indexOf('.md:');
      if (pos <= 0) continue;
      const id = rest.slice(0, pos);
      if (id.includes('/')) continue;
      const rec = orders.get(id);
      if (!rec || rec.inBody) continue;

      const hdrLine = rest.slice(pos + 4);
      if (hdrLine.startsWith('## ')) {
        rec.inBody = true;
        continue;
      }
      const colon = hdrLine.indexOf(':');
      if (colon <= 0) continue;
      const key = hdrLine.slice(0, colon);
      const val = sanitizeTsv(hdrLine.slice(colon + 1));

      if (key === 'PRIORITY') {
        rec.priRawValues.push(val);
      } else if (key === 'BRANCH') {
        rec.hdrBranch = val;
      } else if (key === 'AFTER') {
        rec.hdrAfter = val;
      } else if (key === 'WORKFLOW') {
        rec.hdrWf = val;
      } else if (key === 'BUILDER') {
        rec.hdrB = val;
        rec.hdrFixed = true;
      } else if (key === 'REVIEWER') {
        rec.hdrR = val;
        rec.hdrFixed = true;
      } else if (key === 'BUILDER_MODEL' || key === 'MODEL') {
        rec.hdrBm = val.toUpperCase();
      } else if (key === 'REVIEWER_MODEL' || key === 'REVIEW_MODEL') {
        rec.hdrRm = val.toUpperCase();
      }
    }
  }

  /** @type {ScheduleOrderInput[]} */
  const scheduleInputs = [];
  for (const rec of orders.values()) {
    /** @type {string | null} */
    let rawPri = null;
    if (rec.priRawValues.length === 1) {
      rawPri = rec.priRawValues[0];
    } else if (rec.priRawValues.length > 1) {
      rawPri = `${DUPLICATE_PRIORITY_PREFIX} ${rec.priRawValues.join(' | ')}`;
    }
    const priorityInfo = parseHeaderPriorityValue(rawPri);
    scheduleInputs.push({
      id: rec.id,
      state: rec.state,
      after: rec.hdrAfter,
      priorityInfo,
      workflow: rec.hdrWf,
      builder: rec.bOwner || rec.hdrB || 'OPEN',
      reviewer: rec.rOwner || rec.hdrR || 'OPEN',
      reviewerClaimed: Boolean(rec.rOwner),
    });
  }

  const schedule = evaluateOrderSchedule(scheduleInputs, priorityOpts);
  const ordered = [
    ...schedule.activeGlobalOrder,
    ...schedule.allOrders
      .filter((o) => o.graphState === 'DONE' || o.graphState === 'CANCELLED')
      .sort((a, b) => compareOrderIds(a.id, b.id)),
  ];

  return ordered.map((ev) => {
    const rec = orders.get(ev.id);
    const wf = rec.hdrWf;
    const openR = (wf === 'CROSS' || wf === 'CRITICAL') && !rec.hdrFixed;
    const bOut = openR ? (rec.bOwner || 'OPEN') : (rec.hdrB || '-');
    const rOut = openR ? (rec.rOwner || 'OPEN') : (rec.hdrR || '-');
    const bSt = openR ? (rec.bStatus || 'OPEN') : (rec.hdrB ? 'FIXED' : 'OPEN');
    const rSt = openR ? (rec.rStatus || 'OPEN') : (rec.hdrR ? 'FIXED' : 'OPEN');
    const bm = rec.hdrBm || '-';
    const rm = rec.hdrRm || bm;

    let bAsgn = false;
    let rAsgn = false;
    if (openR) {
      if (agent) {
        if (rec.rOwner !== 'unknown' && rec.rOwner !== agent && !rec.rEng.has(agent) && (!rec.bOwner || rec.bOwner === agent)) {
          bAsgn = true;
        }
        if (rec.bOwner !== 'unknown' && rec.bOwner !== agent && !rec.bEng.has(agent) && (!rec.rOwner || rec.rOwner === agent)) {
          rAsgn = true;
        }
      }
    } else if (!rec.hdrB && !rec.hdrR && !wf) {
      if (!agent) {
        bAsgn = true;
        rAsgn = true;
      }
    } else if (agent) {
      if (agent === rec.hdrB) bAsgn = true;
      if (wf !== 'SWARM' && agent === rec.hdrR) rAsgn = true;
    }

    const bGlob = ev.builderClaimable;
    const rGlob = ev.reviewerClaimable;
    const bElig = bGlob && bAsgn;
    const rElig = rGlob && rAsgn;

    let declVal;
    if (ev.declaredStatus === 'valid' && ev.declaredPriority) {
      declVal = ev.declaredPriority;
    } else if (ev.declaredStatus === 'missing') {
      declVal = 'MISSING';
    } else if (ev.declaredStatus === 'duplicate') {
      declVal = `DUPLICATE:${ev.declaredRaw ?? ''}`;
    } else {
      declVal = `INVALID:${ev.declaredRaw || 'EMPTY'}`;
    }

    return {
      id: ev.id,
      state: ev.state,
      branch: rec.hdrBranch || '-',
      after: ev.after.join(','),
      workflow: wf || '-',
      bOut,
      bStatus: bSt,
      rOut,
      rStatus: rSt,
      bModel: bm,
      rModel: rm,
      declStatus: ev.declaredStatus,
      declVal,
      baseEff: ev.baseEffectivePriority ?? '-',
      eff: ev.effectivePriority ?? '-',
      origin: ev.priorityOrigin,
      warn: ev.priorityWarning ?? '-',
      inhFrom: ev.inheritedFrom ?? 'NONE',
      inhVia: ev.inheritedVia ?? 'NONE',
      blockReason: ev.blockReasons.length > 0 ? ev.blockReasons.join('; ') : 'NONE',
      isDead: ev.isDeadBlocked,
      bGlobalElig: bGlob,
      rGlobalElig: rGlob,
      bRoleElig: bElig,
      rRoleElig: rElig,
      globalRank: ev.globalRank,
      bRank: ev.builderRank,
      rRank: ev.reviewerRank,
      bAssigned: bAsgn,
      rAssigned: rAsgn,
    };
  });
}

/**
 * Format evaluated snapshot rows into the exact 30-column tab-separated contract
 * consumed by core/handshake.sh.
 * @param {Array<Record<string, any>>} rows
 * @returns {string}
 */
export function formatQueueSnapshotRows(rows) {
  return rows
    .map((r) => [
      sanitizeTsv(r.id),
      sanitizeTsv(r.state),
      sanitizeTsv(r.branch),
      sanitizeTsv(r.after),
      sanitizeTsv(r.workflow),
      sanitizeTsv(r.bOut),
      sanitizeTsv(r.bStatus),
      sanitizeTsv(r.rOut),
      sanitizeTsv(r.rStatus),
      sanitizeTsv(r.bModel),
      sanitizeTsv(r.rModel),
      sanitizeTsv(r.declStatus),
      sanitizeTsv(r.declVal),
      sanitizeTsv(r.baseEff),
      sanitizeTsv(r.eff),
      sanitizeTsv(r.origin),
      sanitizeTsv(r.warn),
      sanitizeTsv(r.inhFrom),
      sanitizeTsv(r.inhVia),
      sanitizeTsv(r.blockReason),
      r.isDead ? '1' : '0',
      r.bGlobalElig ? '1' : '0',
      r.rGlobalElig ? '1' : '0',
      r.bRoleElig ? '1' : '0',
      r.rRoleElig ? '1' : '0',
      r.globalRank !== null && r.globalRank !== undefined ? String(r.globalRank) : '-',
      r.bRank !== null && r.bRank !== undefined ? String(r.bRank) : '-',
      r.rRank !== null && r.rRank !== undefined ? String(r.rRank) : '-',
      r.bAssigned ? '1' : '0',
      r.rAssigned ? '1' : '0',
    ].join('\t'))
    .join('\n') + (rows.length > 0 ? '\n' : '');
}

function usage() {
  return [
    'Usage:',
    '  node packages/orders/index.mjs snapshot --tip <ref> [--agent <name>] [--fixed-p0 <csv>] [--new-priority-min-id <n>] [--agents-re <re>] [--sentinel <token>] [--input <file|->] [--format tsv|json]',
    '  node packages/orders/index.mjs evaluate [--fixed-p0 <csv>] [--new-priority-min-id <n>] [--input <file|->]',
  ].join('\n');
}

function readInput(inputPath) {
  if (!inputPath || inputPath === '-') {
    return fs.readFileSync(0, 'utf8');
  }
  return fs.readFileSync(inputPath, 'utf8');
}

function parseCliFlags(args) {
  /** @type {Record<string, string>} */
  const flags = {};
  for (let i = 0; i < args.length; i += 1) {
    const key = args[i];
    if (!key.startsWith('--')) {
      throw new OrdersEvaluationError('INVALID_ARGS', `Unexpected argument: ${key}`);
    }
    const val = args[i + 1];
    if (val === undefined) {
      throw new OrdersEvaluationError('INVALID_ARGS', `Missing value for flag: ${key}`);
    }
    flags[key.slice(2)] = val;
    i += 1;
  }
  return flags;
}

function runCli(argv) {
  const [cmd, ...rest] = argv;
  if (!cmd || cmd === '--help' || cmd === '-h') {
    process.stdout.write(`${usage()}\n`);
    return cmd ? 0 : 1;
  }
  const flags = parseCliFlags(rest);
  if (cmd === 'snapshot') {
    const tip = flags.tip ?? '';
    if (!tip) {
      throw new OrdersEvaluationError('MISSING_FIELD', 'snapshot requires --tip <ref>');
    }
    const format = flags.format ?? 'tsv';
    if (format !== 'tsv' && format !== 'json') {
      throw new OrdersEvaluationError('INVALID_ARGS', `Unsupported --format "${format}" (expected tsv or json)`);
    }
    const sentinel = flags.sentinel ?? '';
    if (sentinel && /[\t\r\n]/.test(sentinel)) {
      throw new OrdersEvaluationError('INVALID_ARGS', 'sentinel must be a single-line token without tabs or newlines');
    }
    const input = readInput(flags.input);
    const rows = evaluateSnapshotStream(input, {
      tip,
      agent: flags.agent ?? '',
      fixedP0Ids: flags['fixed-p0'] ?? '',
      newPriorityRuleMinId: flags['new-priority-min-id'] ?? DEFAULT_NEW_PRIORITY_RULE_MIN_ID,
      agentsRe: flags['agents-re'] ?? DEFAULT_AGENTS_RE,
    });
    if (format === 'json') {
      process.stdout.write(`${JSON.stringify({
        schema: ORDERS_SNAPSHOT_SCHEMA,
        version: ORDERS_MODULE_VERSION,
        contractVersion: ORDERS_CONTRACT_VERSION,
        tip,
        rows,
      }, null, 2)}\n`);
    } else {
      process.stdout.write(formatQueueSnapshotRows(rows));
      if (sentinel) {
        process.stdout.write(`${sentinel}:${rows.length}\n`);
      }
    }
    return 0;
  }
  if (cmd === 'evaluate') {
    const raw = readInput(flags.input);
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch (err) {
      throw new OrdersEvaluationError('INVALID_JSON', `Failed to parse input JSON: ${err instanceof Error ? err.message : String(err)}`);
    }
    if (!Array.isArray(parsed)) {
      throw new OrdersEvaluationError('INVALID_TYPE', 'evaluate input must be a JSON array of order records');
    }
    const sched = evaluateOrderSchedule(parsed, {
      fixedP0Ids: flags['fixed-p0'] ?? '',
      newPriorityRuleMinId: flags['new-priority-min-id'] ?? DEFAULT_NEW_PRIORITY_RULE_MIN_ID,
    });
    process.stdout.write(`${JSON.stringify({
      schema: ORDERS_SNAPSHOT_SCHEMA,
      version: ORDERS_MODULE_VERSION,
      contractVersion: ORDERS_CONTRACT_VERSION,
      activeGlobalOrder: sched.activeGlobalOrder,
      builderClaimableOrder: sched.builderClaimableOrder,
      reviewerClaimableOrder: sched.reviewerClaimableOrder,
      allOrders: sched.allOrders,
    }, null, 2)}\n`);
    return 0;
  }
  throw new OrdersEvaluationError('INVALID_ARGS', `Unknown command: ${cmd}`);
}

function isMainModule() {
  if (!process.argv[1]) return false;
  try {
    return import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href;
  } catch {
    return false;
  }
}

if (isMainModule()) {
  try {
    process.exitCode = runCli(process.argv.slice(2));
  } catch (err) {
    process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
    process.exitCode = 1;
  }
}
