// Pure, read-only effective order priority & dependency schedule evaluator.
// Shared single source of truth for order-dashboard.mjs and parity tests.
// Zero external dependencies; never mutates Git branches or rewrites legacy orders.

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

/** @typedef {'P0' | 'P1' | 'P2' | 'P3'} PriorityLevel */
/** @typedef {'NEW' | 'CLAIMED' | 'BLOCKED' | 'DONE' | 'CANCELLED'} OrderState */
/** @typedef {'valid' | 'missing' | 'invalid' | 'duplicate'} DeclaredPriorityStatus */
/** @typedef {'declared' | 'fixed_p0' | 'legacy_downgraded' | 'legacy_kept' | 'legacy_fallback' | 'invalid_fallback' | 'historical'} PriorityOrigin */

/**
 * Resolve priority rule options from explicit overrides or a loaded config object.
 * @param {{ fixedP0Ids?: Iterable<string>; newPriorityRuleMinId?: number; config?: Record<string, any> }} [options]
 */
function resolvePriorityOptions(options = {}) {
  const cfgPolicy = options?.config?.policy ?? null;
  const fixedSource = options?.fixedP0Ids ?? cfgPolicy?.fixedP0Ids ?? DEFAULT_FIXED_P0_IDS;
  const fixedSet = fixedSource instanceof Set ? fixedSource : new Set([...fixedSource].map(cleanOrderId));
  const rawMin = options?.newPriorityRuleMinId ?? cfgPolicy?.newPriorityRuleMinId ?? DEFAULT_NEW_PRIORITY_RULE_MIN_ID;
  const newPriorityRuleMinId = Number.isInteger(rawMin) && rawMin >= 1 ? rawMin : DEFAULT_NEW_PRIORITY_RULE_MIN_ID;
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
 * @param {{ fixedP0Ids?: Iterable<string>; newPriorityRuleMinId?: number; config?: Record<string, any> }} [options]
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
 * @param {{ fixedP0Ids?: Iterable<string>; newPriorityRuleMinId?: number; config?: Record<string, any> }} [options]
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

  // 1. Cycle detection on unfinished non-cancelled nodes.
  /** @type {Map<string, string[]>} */
  const cyclePathById = new Map();
  for (const startId of ids) {
    const startRaw = rawById.get(startId);
    if (!startRaw || startRaw.graphState === 'DONE' || startRaw.graphState === 'CANCELLED') continue;
    /** @type {Set<string>} */
    const visited = new Set();
    /** @type {string[]} */
    let foundPath = [];

    /**
     * @param {string} currentId
     * @param {string[]} path
     * @returns {boolean}
     */
    const dfs = (currentId, path) => {
      const curRaw = rawById.get(currentId);
      if (!curRaw || curRaw.graphState === 'DONE' || curRaw.graphState === 'CANCELLED') return false;
      for (const depId of curRaw.afterList) {
        if (depId === startId) {
          foundPath = [...path, startId];
          return true;
        }
        const depRaw = rawById.get(depId);
        if (!depRaw || depRaw.graphState === 'DONE' || depRaw.graphState === 'CANCELLED') continue;
        if (visited.has(depId)) continue;
        visited.add(depId);
        if (dfs(depId, [...path, depId])) return true;
      }
      return false;
    };

    if (dfs(startId, [startId])) {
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
