// Legacy compatibility shim delegating to the single trusted orders evaluator
// (packages/orders/index.mjs in local source layout, or ./orders/index.mjs in
// vendored scripts/collab host layout). Fails closed if the module or its sibling
// contracts module is missing, symlinked, or non-regular.

import fs from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';

function isRegularFileStrict(url) {
  const filePath = fileURLToPath(url);
  let lst;
  try {
    lst = fs.lstatSync(filePath);
  } catch (err) {
    if (err && (err.code === 'ENOENT' || err.code === 'ENOTDIR')) {
      return { state: 'missing', filePath };
    }
    throw new Error(`ORDERS_EVALUATOR_UNAVAILABLE: unable to inspect ${filePath}: ${err?.message || String(err)}`);
  }
  if (lst.isSymbolicLink() || !lst.isFile()) {
    throw new Error(`ORDERS_EVALUATOR_INVALID: refusing symlink or non-regular file ${filePath}`);
  }
  return { state: 'exists', filePath };
}

function resolveOrdersModuleUrl() {
  const candidates = [
    {
      orders: new URL('./orders/index.mjs', import.meta.url),
      contracts: new URL('./contracts/index.mjs', import.meta.url),
      label: 'vendored',
    },
    {
      orders: new URL('../packages/orders/index.mjs', import.meta.url),
      contracts: new URL('../packages/contracts/index.mjs', import.meta.url),
      label: 'local',
    },
  ];
  for (const cand of candidates) {
    const oStat = isRegularFileStrict(cand.orders);
    if (oStat.state === 'missing') continue;
    const cStat = isRegularFileStrict(cand.contracts);
    if (cStat.state === 'missing') {
      throw new Error(`ORDERS_EVALUATOR_INVALID: missing sibling contracts module for ${cand.label} layout (${cStat.filePath})`);
    }
    return pathToFileURL(oStat.filePath).href;
  }
  throw new Error('ORDERS_EVALUATOR_UNAVAILABLE: trusted orders evaluator module (orders/index.mjs) not found');
}

const ordersModule = await import(resolveOrdersModuleUrl());

export const {
  ORDERS_MODULE_VERSION,
  ORDERS_CONTRACT_VERSION,
  ORDERS_SNAPSHOT_SCHEMA,
  OrdersEvaluationError,
  VALID_PRIORITIES,
  DEFAULT_FIXED_P0_IDS,
  DEFAULT_NEW_PRIORITY_RULE_MIN_ID,
  FIXED_P0_IDS,
  NEW_PRIORITY_RULE_MIN_ID,
  LEGACY_FALLBACK_PRIORITY,
  DUPLICATE_PRIORITY_PREFIX,
  PRIORITY_LABELS,
  cleanOrderId,
  ledgerEventState,
  parseOrderIdParts,
  compareOrderIds,
  isValidPriority,
  priorityRank,
  parseAfterDependencies,
  parseHeaderPriorityValue,
  inspectOrderPriorityHeader,
  validateOrderPriorityHeader,
  computeBasePriority,
  compareByEffectivePriority,
  evaluateOrderSchedule,
  evaluateSnapshotStream,
  formatQueueSnapshotRows,
  formatDeclaredPriority,
  formatInheritanceSource,
  formatPrioritySummary,
} = ordersModule;
