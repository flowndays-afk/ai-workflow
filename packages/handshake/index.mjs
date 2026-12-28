// Handshake signal codec with legacy interoperability for ai-workflow.
// Pure, read-only layer: zero external runtime dependencies, zero network/subprocess/write calls,
// zero imports from core/, bin/, scripts/, or packages/registry/. Depends only on packages/contracts.

import fs from 'node:fs';
import { pathToFileURL } from 'node:url';
import {
  CONTRACT_VERSION,
  HANDSHAKE_SIGNAL_SCHEMA,
  MERGE_DIRECTIVES,
  formatSignalSubject,
  isCommitOid,
  validateHandshakeSignal,
} from '../contracts/index.mjs';

export const HANDSHAKE_MODULE_VERSION = '1.0.0';
export const HANDSHAKE_CONTRACT_VERSION = CONTRACT_VERSION;
export const HANDSHAKE_CODEC_SCHEMA = HANDSHAKE_SIGNAL_SCHEMA;

export const PROTOCOL_TAGS = Object.freeze([
  'BUILD:READY',
  'BUILD:MINOR_FIX',
  'BUILD:ABORT',
  'REVIEW:FIX',
  'REVIEW:PASS',
  'REVIEW:ESCALATE',
  'SYNC:PROPOSE:BUILDER',
  'SYNC:DECIDE:BUILDER',
  'SYNC:TALK:BUILDER',
  'SYNC:PROPOSE:REVIEWER',
  'SYNC:DECIDE:REVIEWER',
  'SYNC:TALK:REVIEWER',
]);

const SHA256_OID_RE = /^[0-9a-f]{64}$/;
const SHA1_OID_RE = /^[0-9a-f]{40}$/;
const OID_RE = /^(?:[0-9a-f]{64}|[0-9a-f]{40})$/;
const ACTOR_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const POSITIVE_INT_RE = /^[1-9][0-9]*$/;
const NOISE_SUBJECT_RE = /^\[(?:HEARTBEAT|PING|SYNC:(?:HEARTBEAT|PING))(?::|\])/;
const PROTOCOL_NAMESPACE_RE = /^\[(?:BUILD|REVIEW|SYNC|STACK):/;
const STACK_SYNC_RE = /^\[STACK:SYNC\](?:[ \t]+(.*))?$/;
const SUBJECT_TAG_RE = /^\[([A-Z]+(?::[A-Z0-9_]+)*)\](?:[ \t]+(.*))?$/;
const FENCE_LINE_RE = /^ {0,3}(`{3,}|~{3,})(.*)$/;
const PROTOCOL_KEY_RE = /^(READY|BASE|REVIEWER|MERGE|DEPLOY|MINOR_FIX_ALLOWED|STACK_BASE|SELF_REVIEW|LENSES):/;
const CORE_DIRECTIVE_SPOOF_RE = /^[ \t>]*(READY|BASE|REVIEWER|MERGE|DEPLOY):/;
const CORE_HEADER_KEYS = Object.freeze(['READY', 'BASE', 'REVIEWER', 'MERGE', 'DEPLOY']);
const HEADER_FIELD_KEYS = Object.freeze([
  ['READY', 'readySha'],
  ['BASE', 'baseSha'],
  ['REVIEWER', 'reviewerAgent'],
  ['MERGE', 'mergeDirective'],
  ['DEPLOY', 'deployDirective'],
]);
const ISO_TS_RE = /^([0-9]{4})-([0-9]{2})-([0-9]{2})T([0-9]{2}):([0-9]{2}):([0-9]{2})(?:\.([0-9]{1,3}))?(Z|[+-]([0-9]{2}):([0-9]{2}))$/;
const CONTROL_CHAR_RE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/;
const LENS_NAME_RE = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/;

export class SignalCodecError extends Error {
  /**
   * @param {string} code
   * @param {string} message
   * @param {string | null} [field]
   */
  constructor(code, message, field = null) {
    super(`${code}: ${message}`);
    this.name = 'SignalCodecError';
    this.code = code;
    this.field = field;
  }
}

function fail(code, message, field = null) {
  throw new SignalCodecError(code, message, field);
}

function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function detectObjectFormat(oid) {
  if (SHA256_OID_RE.test(oid)) return 'sha256';
  if (SHA1_OID_RE.test(oid)) return 'sha1';
  return null;
}

function isSafeRelativePath(rel) {
  if (typeof rel !== 'string' || rel.length === 0 || rel.includes('\0')) return false;
  if (rel.startsWith('/') || /^[A-Za-z]:/.test(rel) || rel.includes('\\')) return false;
  if (rel.startsWith('./') || rel.endsWith('/') || rel.includes('//')) return false;
  const parts = rel.split('/');
  return parts.every((seg) => seg.length > 0 && seg !== '.' && seg !== '..' && !/[\r\n]/.test(seg));
}

function splitEscapedAlternation(raw) {
  const tokens = [];
  let cur = '';
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i];
    if (ch === '\\') {
      if (i + 1 >= raw.length) {
        fail('INVALID_FORMAT', 'Trailing backslash in allowedAgents regex', 'allowedAgents');
      }
      cur += raw[i + 1];
      i += 1;
    } else if (ch === '|') {
      tokens.push(cur);
      cur = '';
    } else {
      cur += ch;
    }
  }
  tokens.push(cur);
  return tokens;
}

function normalizeAllowedAgents(allowedAgents, { regexEscaped = false } = {}) {
  if (allowedAgents === undefined || allowedAgents === null) return null;
  let items;
  if (typeof allowedAgents === 'string') {
    const trimmed = allowedAgents.trim();
    if (!trimmed) return null;
    if (regexEscaped) {
      items = splitEscapedAlternation(trimmed).map((s) => s.trim()).filter(Boolean);
    } else {
      items = trimmed.split(/[|,]/).map((s) => s.trim()).filter(Boolean);
    }
  } else if (Array.isArray(allowedAgents) || allowedAgents instanceof Set) {
    items = Array.from(allowedAgents, (s) => (typeof s === 'string' ? s.trim() : '')).filter(Boolean);
  } else {
    fail('INVALID_TYPE', 'allowedAgents must be a string, array, or Set of agent names', 'allowedAgents');
  }
  if (items.length === 0) {
    fail('INVALID_FORMAT', 'allowedAgents must not be empty', 'allowedAgents');
  }
  const set = new Set();
  for (const agent of items) {
    if (!agent || /[\r\n\0]/.test(agent) || CONTROL_CHAR_RE.test(agent)) {
      fail('INVALID_FORMAT', `Invalid allowed agent identifier "${agent}"`, 'allowedAgents');
    }
    set.add(agent);
  }
  return set;
}

function normalizeIsoTimestamp(value, field = 'committedAt') {
  if (value === undefined || value === null || value === '') {
    fail('MISSING_FIELD', `${field} is required`, field);
  }
  if (typeof value !== 'string') {
    fail('INVALID_FORMAT', `${field} must be an ISO-8601 timestamp string`, field);
  }
  const m = value.match(ISO_TS_RE);
  if (!m) {
    fail('INVALID_FORMAT', `${field} must be a valid ISO-8601 timestamp`, field);
  }
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  const hour = Number(m[4]);
  const minute = Number(m[5]);
  const second = Number(m[6]);
  const offHour = m[9] !== undefined ? Number(m[9]) : 0;
  const offMin = m[10] !== undefined ? Number(m[10]) : 0;
  if (month < 1 || month > 12 || day < 1 || day > 31 || hour > 23 || minute > 59 || second > 59) {
    fail('INVALID_FORMAT', `${field} contains an out-of-range date or time component`, field);
  }
  if (offHour > 23 || offMin > 59) {
    fail('INVALID_FORMAT', `${field} contains an invalid timezone offset`, field);
  }
  const check = new Date(Date.UTC(year, month - 1, day, hour, minute, second));
  if (
    check.getUTCFullYear() !== year
    || check.getUTCMonth() !== month - 1
    || check.getUTCDate() !== day
  ) {
    fail('INVALID_FORMAT', `${field} is not a real calendar date`, field);
  }
  const ms = Date.parse(value);
  if (Number.isNaN(ms)) {
    fail('INVALID_FORMAT', `${field} could not be parsed`, field);
  }
  return new Date(ms).toISOString().replace(/\.000Z$/, 'Z');
}

function splitStrictLines(text, field = 'body') {
  if (typeof text !== 'string') {
    fail('INVALID_TYPE', `${field} must be a string`, field);
  }
  if (text.includes('\0')) {
    fail('INVALID_FORMAT', `${field} must not contain NUL bytes`, field);
  }
  const rawLines = text.split('\n');
  const lines = [];
  for (let i = 0; i < rawLines.length; i += 1) {
    const raw = rawLines[i];
    const line = raw.endsWith('\r') ? raw.slice(0, -1) : raw;
    if (line.includes('\r')) {
      fail('FORGED_MARKER', `${field} line ${i + 1} contains bare carriage return`, field);
    }
    if (CONTROL_CHAR_RE.test(line)) {
      fail('INVALID_FORMAT', `${field} line ${i + 1} contains forbidden control characters`, field);
    }
    lines.push(line);
  }
  return lines;
}

/**
 * Return true when a commit subject is a liveness/noise marker ([HEARTBEAT], [PING]).
 * @param {unknown} subject
 * @returns {boolean}
 */
export function isNoiseSignalSubject(subject) {
  if (typeof subject !== 'string') return false;
  return NOISE_SUBJECT_RE.test(subject);
}

/**
 * Parse a canonical protocol commit subject line strictly.
 * Rejects embedded CR/LF/NUL/control chars, leading whitespace, unknown tags,
 * leading-zero/non-positive rounds, and missing separators like `[REVIEW:PASS]foo`.
 * @param {unknown} subject
 * @param {{ allowEmptySummary?: boolean }} [options]
 */
export function parseSignalSubject(subject, options = {}) {
  if (!isPlainObject(options)) {
    fail('INVALID_TYPE', 'options must be a plain object', 'options');
  }
  if (typeof subject !== 'string' || subject.length === 0) {
    fail('MISSING_FIELD', 'subject must be a non-empty string', 'subject');
  }
  if (/[\r\n\0]/.test(subject) || CONTROL_CHAR_RE.test(subject)) {
    fail('INVALID_FORMAT', 'subject must be a single line without CR, LF, NUL, or control characters', 'subject');
  }
  if (/^[ \t]/.test(subject)) {
    fail('FORGED_MARKER', 'subject must start with a protocol tag at column 0', 'subject');
  }
  if (isNoiseSignalSubject(subject)) {
    fail('NOISE_SIGNAL', `subject "${subject}" is a noise/liveness marker`, 'subject');
  }

  const m = subject.match(SUBJECT_TAG_RE);
  if (!m) {
    fail('INVALID_FORMAT', `subject does not match a canonical protocol tag: "${subject}"`, 'subject');
  }
  const tag = m[1];
  const rawSummary = (m[2] ?? '').trim();

  let kind = null;
  let round = null;
  let syncAction = null;

  if (tag.startsWith('BUILD:READY:')) {
    const roundStr = tag.slice('BUILD:READY:'.length);
    if (!POSITIVE_INT_RE.test(roundStr)) {
      fail('INVALID_FORMAT', `Invalid BUILD:READY round "${roundStr}"`, 'round');
    }
    kind = 'READY';
    round = Number(roundStr);
  } else if (tag === 'BUILD:MINOR_FIX') {
    kind = 'MINOR_FIX';
  } else if (tag === 'BUILD:ABORT') {
    kind = 'ABORT';
  } else if (tag.startsWith('REVIEW:FIX:')) {
    const roundStr = tag.slice('REVIEW:FIX:'.length);
    if (!POSITIVE_INT_RE.test(roundStr)) {
      fail('INVALID_FORMAT', `Invalid REVIEW:FIX round "${roundStr}"`, 'round');
    }
    kind = 'FIX';
    round = Number(roundStr);
  } else if (tag === 'REVIEW:PASS') {
    kind = 'PASS';
  } else if (tag === 'REVIEW:ESCALATE') {
    kind = 'ESCALATE';
  } else {
    const syncMatch = tag.match(/^SYNC:(PROPOSE|DECIDE|TALK):(BUILDER|REVIEWER)$/);
    if (!syncMatch) {
      fail('INVALID_STATUS', `Unsupported protocol signal tag "${tag}"`, 'tag');
    }
    kind = syncMatch[2] === 'BUILDER' ? 'SYNC_BUILDER' : 'SYNC_REVIEWER';
    syncAction = syncMatch[1];
  }

  if (!rawSummary && options.allowEmptySummary !== true) {
    fail('MISSING_FIELD', `signal subject "${subject}" requires a non-empty summary`, 'summary');
  }

  return Object.freeze({
    tag,
    kind,
    round,
    syncAction,
    summary: rawSummary || tag,
    rawSubject: subject,
  });
}

function parseSingleOidHeader(key, line, expectedFormat) {
  const prefix = `${key}: `;
  if (!line.startsWith(prefix)) {
    fail('INVALID_FORMAT', `${key} header must use single-space separator "${key}: <oid>"`, key);
  }
  const value = line.slice(prefix.length).replace(/[ \t]+$/, '');
  if (!OID_RE.test(value)) {
    fail('INVALID_OID', `${key} header must be a lowercase 64-hex (SHA-256) or 40-hex (SHA-1) OID`, key);
  }
  const fmt = detectObjectFormat(value);
  if (expectedFormat && fmt !== expectedFormat) {
    fail('INVALID_BINDING', `${key} header uses ${fmt} but expected ${expectedFormat}`, key);
  }
  return { value, format: fmt };
}

function parseMinorFixAllowedHeader(line) {
  const prefix = 'MINOR_FIX_ALLOWED: ';
  if (!line.startsWith(prefix)) {
    fail('INVALID_FORMAT', 'MINOR_FIX_ALLOWED header must use single-space separator', 'MINOR_FIX_ALLOWED');
  }
  const raw = line.slice(prefix.length).trim();
  if (!raw) {
    fail('INVALID_FORMAT', 'MINOR_FIX_ALLOWED header must list at least one relative path', 'MINOR_FIX_ALLOWED');
  }
  const entries = raw.split(',').map((p) => p.trim());
  const seen = new Set();
  for (const entry of entries) {
    if (!isSafeRelativePath(entry)) {
      fail('INVALID_FORMAT', `MINOR_FIX_ALLOWED contains unsafe path "${entry}"`, 'MINOR_FIX_ALLOWED');
    }
    if (seen.has(entry)) {
      fail('INVALID_FORMAT', `MINOR_FIX_ALLOWED contains duplicate path "${entry}"`, 'MINOR_FIX_ALLOWED');
    }
    seen.add(entry);
  }
  return Object.freeze(entries);
}

/**
 * Strictly parse standalone protocol directive lines from a commit body.
 * Enforces single-occurrence, exact uppercase keys, exact single-space separation,
 * no trailing junk, dual SHA-1/SHA-256 consistency, and rejects forged/indented/quoted/fenced markers.
 * @param {string} body
 * @param {{ allowedAgents?: string | Iterable<string> | null; allowedAgentsRegexEscaped?: boolean; expectedObjectFormat?: 'sha1' | 'sha256' | null; rejectSpoofedCoreMarkers?: boolean }} [options]
 */
export function parseSignalHeaders(body = '', options = {}) {
  if (!isPlainObject(options)) {
    fail('INVALID_TYPE', 'options must be a plain object', 'options');
  }
  const allowedAgents = normalizeAllowedAgents(options.allowedAgents, {
    regexEscaped: options.allowedAgentsRegexEscaped === true,
  });
  let objectFormat = options.expectedObjectFormat ?? null;
  if (objectFormat !== null && objectFormat !== 'sha1' && objectFormat !== 'sha256') {
    fail('INVALID_FORMAT', `Invalid expectedObjectFormat "${objectFormat}"`, 'expectedObjectFormat');
  }
  const rejectSpoofedCoreMarkers = options.rejectSpoofedCoreMarkers !== false;
  const lines = splitStrictLines(body, 'body');

  const counts = Object.create(null);
  let readySha = null;
  let baseSha = null;
  let reviewerAgent = null;
  let mergeDirective = null;
  let deployDirective = null;
  let minorFixAllowed = null;
  let stackBase = null;
  let selfReview = null;
  let lenses = null;

  let activeFence = '';
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const fenceMatch = line.match(FENCE_LINE_RE);
    if (activeFence) {
      if (fenceMatch && fenceMatch[1].startsWith(activeFence) && /^[ \t]*$/.test(fenceMatch[2])) {
        activeFence = '';
        continue;
      }
      const fencedCoreMatch = line.match(PROTOCOL_KEY_RE);
      if (fencedCoreMatch && CORE_HEADER_KEYS.includes(fencedCoreMatch[1])) {
        fail('FORGED_MARKER', `Protocol header ${fencedCoreMatch[1]}: is forbidden inside a fenced code block (line ${i + 1})`, fencedCoreMatch[1]);
      }
      continue;
    }
    if (fenceMatch) {
      const isBacktick = fenceMatch[1][0] === '`';
      // Per CommonMark, a backtick info string cannot contain backticks (inline code line).
      if (!(isBacktick && fenceMatch[2].includes('`'))) {
        activeFence = fenceMatch[1];
        continue;
      }
    }

    const coreMatch = line.match(PROTOCOL_KEY_RE);
    if (coreMatch) {
      const key = coreMatch[1];
      counts[key] = (counts[key] ?? 0) + 1;
      if (counts[key] > 1) {
        fail('DUPLICATE_HEADER', `Duplicate ${key}: header in commit body`, key);
      }

      if (key === 'READY') {
        const parsed = parseSingleOidHeader('READY', line, objectFormat);
        objectFormat = parsed.format;
        readySha = parsed.value;
      } else if (key === 'BASE') {
        const parsed = parseSingleOidHeader('BASE', line, objectFormat);
        objectFormat = parsed.format;
        baseSha = parsed.value;
      } else if (key === 'STACK_BASE') {
        const parsed = parseSingleOidHeader('STACK_BASE', line, objectFormat);
        objectFormat = parsed.format;
        stackBase = parsed.value;
      } else if (key === 'REVIEWER') {
        if (!line.startsWith('REVIEWER: ')) {
          fail('INVALID_FORMAT', 'REVIEWER header must use single-space separator "REVIEWER: <agent>"', 'REVIEWER');
        }
        const value = line.slice('REVIEWER: '.length).replace(/[ \t]+$/, '');
        if (allowedAgents) {
          if (!allowedAgents.has(value)) {
            fail('INVALID_STATUS', `REVIEWER "${value}" is not in allowedAgents`, 'REVIEWER');
          }
        } else if (!ACTOR_RE.test(value)) {
          fail('INVALID_FORMAT', `REVIEWER header contains invalid actor "${value}"`, 'REVIEWER');
        }
        reviewerAgent = value;
      } else if (key === 'MERGE') {
        if (!line.startsWith('MERGE: ')) {
          fail('INVALID_FORMAT', 'MERGE header must use single-space separator "MERGE: <HOLD|squash>"', 'MERGE');
        }
        const value = line.slice('MERGE: '.length).replace(/[ \t]+$/, '');
        if (!MERGE_DIRECTIVES.includes(value)) {
          fail('INVALID_STATUS', `MERGE header must be exactly "HOLD" or "squash" (got "${value}")`, 'MERGE');
        }
        mergeDirective = value;
      } else if (key === 'DEPLOY') {
        if (!line.startsWith('DEPLOY: ')) {
          fail('INVALID_FORMAT', 'DEPLOY header must use single-space separator "DEPLOY: <value>"', 'DEPLOY');
        }
        const value = line.slice('DEPLOY: '.length).replace(/[ \t]+$/, '');
        if (!value || /\s/.test(value)) {
          fail('INVALID_FORMAT', `DEPLOY header must be a single non-empty token (got "${value}")`, 'DEPLOY');
        }
        deployDirective = value;
      } else if (key === 'MINOR_FIX_ALLOWED') {
        minorFixAllowed = parseMinorFixAllowedHeader(line);
      } else if (key === 'SELF_REVIEW') {
        if (!line.startsWith('SELF_REVIEW: ')) {
          fail('INVALID_FORMAT', 'SELF_REVIEW header must use single-space separator', 'SELF_REVIEW');
        }
        const value = line.slice('SELF_REVIEW: '.length).replace(/[ \t]+$/, '');
        if (value !== 'true' && value !== 'false') {
          fail('INVALID_STATUS', `SELF_REVIEW header must be "true" or "false" (got "${value}")`, 'SELF_REVIEW');
        }
        selfReview = value === 'true';
      } else if (key === 'LENSES') {
        if (!line.startsWith('LENSES: ')) {
          fail('INVALID_FORMAT', 'LENSES header must use single-space separator', 'LENSES');
        }
        const raw = line.slice('LENSES: '.length).trim();
        if (!raw) {
          fail('INVALID_FORMAT', 'LENSES header must list at least one lens name', 'LENSES');
        }
        const items = raw.split(',').map((s) => s.trim());
        for (const item of items) {
          if (!LENS_NAME_RE.test(item)) {
            fail('INVALID_FORMAT', `LENSES contains invalid lens name "${item}"`, 'LENSES');
          }
        }
        lenses = Object.freeze(items);
      }
      continue;
    }

    if (rejectSpoofedCoreMarkers && CORE_DIRECTIVE_SPOOF_RE.test(line)) {
      fail('FORGED_MARKER', `Indented or quoted protocol marker is forbidden (line ${i + 1})`, 'body');
    }
  }

  const corePresent = CORE_HEADER_KEYS.filter((k) => (counts[k] ?? 0) === 1);
  return Object.freeze({
    readySha,
    baseSha,
    reviewerAgent,
    mergeDirective,
    deployDirective,
    minorFixAllowed,
    stackBase,
    selfReview,
    lenses,
    objectFormat,
    corePresentCount: corePresent.length,
    coreMissing: Object.freeze(CORE_HEADER_KEYS.filter((k) => (counts[k] ?? 0) === 0)),
    passBindingValid: corePresent.length === CORE_HEADER_KEYS.length,
  });
}

function assertExpectedOid(actual, expected, field, expectedFormat) {
  if (expected === undefined || expected === null) return;
  if (!isCommitOid(expected)) {
    fail('INVALID_OID', `${field} must be a lowercase 64-hex or 40-hex commit OID`, field);
  }
  if (expectedFormat && detectObjectFormat(expected) !== expectedFormat) {
    fail('INVALID_BINDING', `${field} object format does not match signal`, field);
  }
  if (actual !== expected) {
    fail('STALE_SIGNAL', `${field} mismatch (expected ${expected}, got ${actual ?? 'null'})`, field);
  }
}

/**
 * Decode a single Git commit record into a validated v1 HandshakeSignal plus codec metadata.
 * Implements Owner-approved Option B for [7-N1]:
 * - `PASS`: all 5 bindings (`READY`, `BASE`, `REVIEWER`, `MERGE`, `DEPLOY`) strictly mandatory.
 * - `FIX` and `MINOR_FIX`: all 5 absent (minimal/standalone) OR all 5 present and valid.
 *   Partial or malformed bindings fail closed.
 * @param {{ sha: string; subject: string; body?: string; committedAt?: string; parents?: string[] }} commit
 * @param {{
 *   branch: string;
 *   source?: 'commit' | 'pr_comment';
 *   allowedAgents?: string | Iterable<string> | null;
 *   expectedReadySha?: string | null;
 *   expectedBaseSha?: string | null;
 *   expectedReviewer?: string | null;
 *   allowEmptySummary?: boolean;
 * }} options
 */
export function decodeSignalCommit(commit, options = {}) {
  if (!isPlainObject(commit)) {
    fail('INVALID_TYPE', 'commit must be a plain object', 'commit');
  }
  if (!isPlainObject(options)) {
    fail('INVALID_TYPE', 'options must be a plain object', 'options');
  }
  const commitSha = commit.sha;
  if (!isCommitOid(commitSha)) {
    fail('INVALID_OID', 'commit.sha must be a lowercase 64-hex (SHA-256) or 40-hex (SHA-1) commit OID', 'commitSha');
  }
  const fmt = detectObjectFormat(commitSha);
  const createdAt = normalizeIsoTimestamp(commit.committedAt, 'committedAt');

  const parsedSubject = parseSignalSubject(commit.subject, {
    allowEmptySummary: options.allowEmptySummary === true,
  });
  const body = commit.body === undefined || commit.body === null ? '' : commit.body;
  const headers = parseSignalHeaders(body, {
    allowedAgents: options.allowedAgents ?? null,
    allowedAgentsRegexEscaped: options.allowedAgentsRegexEscaped === true,
    expectedObjectFormat: fmt,
    rejectSpoofedCoreMarkers: true,
  });

  // Prevent Builders from forging review-authority headers on BUILD:* and SYNC:*:BUILDER commits ([10-F3]).
  if (parsedSubject.kind === 'READY' || parsedSubject.kind === 'ABORT' || parsedSubject.kind === 'SYNC_BUILDER') {
    if (headers.readySha !== null) {
      fail('FORGED_MARKER', `${parsedSubject.tag} commit must not contain a READY: header`, 'READY');
    }
    if (headers.reviewerAgent !== null) {
      fail('FORGED_MARKER', `${parsedSubject.tag} commit must not contain a REVIEWER: header`, 'REVIEWER');
    }
    if (headers.mergeDirective === 'squash') {
      fail('FORGED_MARKER', `${parsedSubject.tag} commit must not declare MERGE: squash`, 'MERGE');
    }
  }

  // Option B ([7-N1]): PASS requires all 5; FIX and MINOR_FIX accept 0 or 5; partial fails closed.
  if (parsedSubject.kind === 'PASS' && !headers.passBindingValid) {
    fail(
      'MISSING_FIELD',
      `REVIEW:PASS requires all 5 binding headers (missing: ${headers.coreMissing.join(', ')})`,
      headers.coreMissing[0] ?? null,
    );
  }
  if ((parsedSubject.kind === 'FIX' || parsedSubject.kind === 'MINOR_FIX') && headers.corePresentCount > 0 && headers.corePresentCount < CORE_HEADER_KEYS.length) {
    fail(
      'INVALID_BINDING',
      `${parsedSubject.tag} bindings must be either all present or all absent (missing: ${headers.coreMissing.join(', ')})`,
      headers.coreMissing[0] ?? null,
    );
  }

  // [10-F3]: MINOR_FIX carrying reviewer bindings requires a verified direct parent PASS with identical values.
  const parentPass = options.parentPass ?? null;
  if (parsedSubject.kind === 'MINOR_FIX' && headers.corePresentCount > 0) {
    if (!parentPass || !isPlainObject(parentPass) || !isPlainObject(parentPass.signal) || parentPass.signal.kind !== 'PASS') {
      fail('FORGED_MARKER', 'BUILD:MINOR_FIX cannot carry reviewer bindings without a direct parent REVIEW:PASS', 'READY');
    }
    if (parentPass.signal.objectFormat !== fmt) {
      fail('INVALID_BINDING', 'BUILD:MINOR_FIX and parent REVIEW:PASS use different Git object formats', 'commitSha');
    }
    for (const [headerKey, field] of HEADER_FIELD_KEYS) {
      if (headers[field] !== parentPass.signal[field]) {
        fail('INVALID_BINDING', `BUILD:MINOR_FIX ${headerKey} contradicts parent REVIEW:PASS`, headerKey);
      }
    }
  }

  // Optional caller expectations for binding/staleness enforcement.
  if (parsedSubject.kind === 'PASS') {
    assertExpectedOid(headers.readySha, options.expectedReadySha, 'expectedReadySha', fmt);
    assertExpectedOid(headers.baseSha, options.expectedBaseSha, 'expectedBaseSha', fmt);
    if (options.expectedReviewer !== undefined && options.expectedReviewer !== null) {
      if (typeof options.expectedReviewer !== 'string' || !options.expectedReviewer.trim() || /[\r\n\0]/.test(options.expectedReviewer)) {
        fail('INVALID_FORMAT', 'expectedReviewer must be a non-empty agent identifier', 'expectedReviewer');
      }
      if (headers.reviewerAgent !== options.expectedReviewer) {
        fail(
          'INVALID_BINDING',
          `REVIEWER mismatch (expected ${options.expectedReviewer}, got ${headers.reviewerAgent})`,
          'REVIEWER',
        );
      }
    }
    if (commit.parents !== undefined) {
      if (!Array.isArray(commit.parents) || commit.parents.length !== 1) {
        fail('INVALID_BINDING', 'REVIEW:PASS commit must have exactly one parent commit', 'parents');
      }
      const parentSha = commit.parents[0];
      if (!isCommitOid(parentSha) || detectObjectFormat(parentSha) !== fmt) {
        fail('INVALID_OID', 'REVIEW:PASS parent must be a valid commit OID matching object format', 'parents');
      }
      if (parentSha !== headers.readySha) {
        fail(
          'INVALID_BINDING',
          `REVIEW:PASS READY: ${headers.readySha} does not match parent commit ${parentSha}`,
          'READY',
        );
      }
    }
  } else if (parsedSubject.kind === 'FIX' || parsedSubject.kind === 'MINOR_FIX') {
    if (headers.passBindingValid) {
      if (options.expectedReadySha !== undefined && options.expectedReadySha !== null) {
        assertExpectedOid(headers.readySha, options.expectedReadySha, 'expectedReadySha', fmt);
      }
      if (options.expectedBaseSha !== undefined && options.expectedBaseSha !== null) {
        assertExpectedOid(headers.baseSha, options.expectedBaseSha, 'expectedBaseSha', fmt);
      }
      if (options.expectedReviewer !== undefined && options.expectedReviewer !== null && headers.reviewerAgent !== options.expectedReviewer) {
        fail('INVALID_BINDING', `REVIEWER mismatch (expected ${options.expectedReviewer}, got ${headers.reviewerAgent})`, 'REVIEWER');
      }
    }
  } else if (headers.baseSha !== null && options.expectedBaseSha !== undefined && options.expectedBaseSha !== null) {
    assertExpectedOid(headers.baseSha, options.expectedBaseSha, 'expectedBaseSha', fmt);
  }

  let signal;
  try {
    signal = validateHandshakeSignal({
      schema: HANDSHAKE_SIGNAL_SCHEMA,
      version: CONTRACT_VERSION,
      kind: parsedSubject.kind,
      syncAction: parsedSubject.syncAction,
      round: parsedSubject.round,
      branch: options.branch,
      commitSha,
      readySha: headers.readySha,
      baseSha: headers.baseSha,
      reviewerAgent: headers.reviewerAgent,
      mergeDirective: headers.mergeDirective,
      deployDirective: headers.deployDirective,
      summary: parsedSubject.summary,
      source: options.source ?? 'commit',
      createdAt,
    });
  } catch (err) {
    fail(err?.code ?? 'INVALID_FORMAT', err?.message ?? String(err), err?.field ?? null);
  }

  return Object.freeze({
    signal,
    meta: Object.freeze({
      tag: parsedSubject.tag,
      rawSubject: parsedSubject.rawSubject,
      minorFixAllowed: headers.minorFixAllowed,
      stackBase: headers.stackBase,
      selfReview: headers.selfReview,
      lenses: headers.lenses,
      passBindingValid: parsedSubject.kind === 'PASS',
      headersPresent: headers.corePresentCount > 0,
      minimal: (parsedSubject.kind === 'FIX' || parsedSubject.kind === 'MINOR_FIX') && headers.corePresentCount === 0,
    }),
  });
}

function parseStackSyncSubject(subject) {
  if (/[\r\n\0]/.test(subject) || CONTROL_CHAR_RE.test(subject)) {
    fail('INVALID_FORMAT', 'subject must be a single line without CR, LF, NUL, or control characters', 'subject');
  }
  const m = subject.match(STACK_SYNC_RE);
  if (!m) {
    fail('INVALID_STATUS', `Unsupported STACK protocol tag: "${subject}"`, 'tag');
  }
  const summary = (m[1] ?? '').trim() || 'STACK:SYNC';
  return Object.freeze({
    tag: 'STACK:SYNC',
    kind: 'STACK_SYNC',
    rawSubject: subject,
    summary,
    passBindingValid: false,
    headersPresent: false,
    minimal: false,
    authorizesMerge: false,
  });
}

/**
 * Inspect branch commits (newest first), skipping liveness noise (`[HEARTBEAT]`, `[PING]`,
 * `[SYNC:HEARTBEAT*]`, `[SYNC:PING*]`) and non-protocol commits (including ordinary bracketed
 * subjects such as `[docs] tidy`), and decode the latest meaningful protocol signal.
 * - `[STACK:SYNC]` stops traversal and returns `{ signal: null, meta: { kind: 'STACK_SYNC', authorizesMerge: false, ... } }`
 *   so it is never confused with a fresh `[REVIEW:PASS]`.
 * - `[BUILD:MINOR_FIX]` stacked directly on `[REVIEW:PASS]` stays `kind: 'MINOR_FIX'` (never `'PASS'`),
 *   validates the parent `[REVIEW:PASS]`, and inherits its 5 bindings (with `passBindingValid: false`,
 *   `meta.inheritedFromPass: true`, and `meta.parentPass`).
 * - Standalone bare `[BUILD:MINOR_FIX]` (without parent `[REVIEW:PASS]` and with 0 of 5 bindings) is accepted per Option B.
 * - `[BUILD:MINOR_FIX]` carrying bindings without a direct parent `[REVIEW:PASS]` fails closed with `FORGED_MARKER`.
 * @param {Array<{ sha: string; subject: string; body?: string; committedAt?: string; parents?: string[] }>} commits
 * @param {Parameters<typeof decodeSignalCommit>[1] & { allowStandaloneMinorFix?: boolean; requireMinorFixAllowlist?: boolean }} options
 */
export function decodeBranchSignal(commits, options = {}) {
  if (!Array.isArray(commits)) {
    fail('INVALID_TYPE', 'commits must be an array ordered newest-first', 'commits');
  }
  if (!isPlainObject(options)) {
    fail('INVALID_TYPE', 'options must be a plain object', 'options');
  }

  for (let i = 0; i < commits.length; i += 1) {
    const commit = commits[i];
    if (!commit || typeof commit !== 'object') {
      fail('INVALID_TYPE', `commits[${i}] must be a plain object`, `commits[${i}]`);
    }
    if (typeof commit.subject !== 'string' || !commit.subject.trim()) continue;
    if (isNoiseSignalSubject(commit.subject)) continue;

    // Ignore ordinary commits (including bracketed scopes like "[docs] tidy") outside protocol namespaces.
    if (!PROTOCOL_NAMESPACE_RE.test(commit.subject)) continue;

    if (commit.subject.startsWith('[STACK:')) {
      return Object.freeze({
        signal: null,
        meta: parseStackSyncSubject(commit.subject),
      });
    }

    const parsedSubject = parseSignalSubject(commit.subject, {
      allowEmptySummary: options.allowEmptySummary === true,
    });

    if (parsedSubject.kind === 'MINOR_FIX') {
      const allowStandalone = options.allowStandaloneMinorFix !== false;
      let parentCommit = null;
      for (let j = i + 1; j < commits.length; j += 1) {
        const candidate = commits[j];
        if (!candidate || typeof candidate !== 'object' || typeof candidate.subject !== 'string') continue;
        if (isNoiseSignalSubject(candidate.subject)) continue;
        parentCommit = candidate;
        break;
      }

      const parentIsPass = parentCommit && parentCommit.subject.startsWith('[REVIEW:PASS]');
      if (!parentIsPass) {
        const decodedSelf = decodeSignalCommit(commit, {
          ...options,
          parentPass: null,
          expectedReadySha: null,
          expectedBaseSha: null,
          expectedReviewer: null,
        });
        if (!allowStandalone) {
          fail('INVALID_BINDING', 'BUILD:MINOR_FIX must sit directly on top of a valid REVIEW:PASS commit', 'parents');
        }
        return decodedSelf;
      }

      const decodedParent = decodeSignalCommit(parentCommit, options);
      if (options.requireMinorFixAllowlist === true && (!decodedParent.meta.minorFixAllowed || decodedParent.meta.minorFixAllowed.length === 0)) {
        fail('MISSING_FIELD', 'Parent REVIEW:PASS is missing required MINOR_FIX_ALLOWED header', 'MINOR_FIX_ALLOWED');
      }
      const decodedSelf = decodeSignalCommit(commit, {
        ...options,
        parentPass: decodedParent,
        expectedReadySha: null,
        expectedBaseSha: null,
        expectedReviewer: null,
      });
      if (commit.parents !== undefined) {
        const fmt = detectObjectFormat(commit.sha);
        if (!Array.isArray(commit.parents) || commit.parents.length !== 1) {
          fail('INVALID_BINDING', 'BUILD:MINOR_FIX commit must have exactly one parent commit', 'parents');
        }
        const parentSha = commit.parents[0];
        if (!isCommitOid(parentSha) || detectObjectFormat(parentSha) !== fmt) {
          fail('INVALID_OID', 'BUILD:MINOR_FIX parent must be a valid commit OID matching object format', 'parents');
        }
        if (parentSha !== parentCommit.sha) {
          fail(
            'INVALID_BINDING',
            `BUILD:MINOR_FIX parent commit ${parentSha} does not match parent REVIEW:PASS ${parentCommit.sha}`,
            'parents',
          );
        }
      }
      if (decodedSelf.meta.headersPresent) {
        return Object.freeze({
          signal: decodedSelf.signal,
          meta: Object.freeze({
            ...decodedSelf.meta,
            passBindingValid: false,
            parentPass: decodedParent,
          }),
        });
      }

      // Inherit parent PASS bindings while preserving kind: 'MINOR_FIX' and passBindingValid: false.
      const inherited = validateHandshakeSignal({
        schema: HANDSHAKE_SIGNAL_SCHEMA,
        version: CONTRACT_VERSION,
        kind: 'MINOR_FIX',
        syncAction: null,
        round: null,
        branch: options.branch,
        commitSha: decodedSelf.signal.commitSha,
        readySha: decodedParent.signal.readySha,
        baseSha: decodedParent.signal.baseSha,
        reviewerAgent: decodedParent.signal.reviewerAgent,
        mergeDirective: decodedParent.signal.mergeDirective,
        deployDirective: decodedParent.signal.deployDirective,
        summary: decodedSelf.signal.summary,
        source: decodedSelf.signal.source,
        createdAt: decodedSelf.signal.createdAt,
      });
      return Object.freeze({
        signal: inherited,
        meta: Object.freeze({
          ...decodedSelf.meta,
          passBindingValid: false,
          minimal: false,
          inheritedFromPass: true,
          parentPass: decodedParent,
        }),
      });
    }

    return decodeSignalCommit(commit, options);
  }

  return null;
}

/**
 * Validate a branch's signal sequence (ordered newest-first) for round monotonicity,
 * duplicate READY rounds, mismatched READY references on FIX/PASS, and stale PASS commits.
 *
 * Reviewability rules for `PASS` (matching `core/handshake.sh` direct-parent semantics):
 * - Noise/liveness commits (`[HEARTBEAT]`, `[PING]`, `[SYNC:HEARTBEAT*]`, `[SYNC:PING*]`)
 *   are skipped and leave the current reviewable `READY` intact.
 * - `FIX`, `ESCALATE`, `ABORT`, `PASS`, `MINOR_FIX`, `STACK:SYNC`, `SYNC:PROPOSE|DECIDE|TALK`,
 *   and any non-noise implementation commit (including bracketed scopes like `[docs] tidy`)
 *   clear the reviewable `READY`; a fresh `READY` is required before a new `PASS`.
 * - When `amendHeadSha` is supplied, the `READY` named by `PASS` must come strictly after `amendHeadSha`.
 * @param {Array<{ sha: string; subject: string; body?: string; committedAt?: string; parents?: string[] }>} commits
 * @param {{ branch: string; allowedAgents?: string | Iterable<string> | null; allowedAgentsRegexEscaped?: boolean; expectedBaseSha?: string | null; amendHeadSha?: string | null; allowEmptySummary?: boolean }} options
 */
export function validateSignalSequence(commits, options = {}) {
  if (!Array.isArray(commits)) {
    fail('INVALID_TYPE', 'commits must be an array ordered newest-first', 'commits');
  }
  if (!isPlainObject(options)) {
    fail('INVALID_TYPE', 'options must be a plain object', 'options');
  }

  const chronological = [...commits].reverse();
  let lastReadyRound = 0;
  let lastReadySha = null;
  let reviewableReadySha = null;
  let reviewableAfterAmend = !options.amendHeadSha;
  let lastFixRound = 0;
  let seenAmendHead = !options.amendHeadSha;
  let prevNonNoiseDecoded = null;
  const readyByRound = new Map();
  const decodedSignals = [];

  for (const commit of chronological) {
    if (!commit || typeof commit !== 'object') {
      fail('INVALID_TYPE', 'commit entry must be a plain object', 'commits');
    }
    const subject = typeof commit.subject === 'string' ? commit.subject : '';
    const isNoise = !subject.trim() ? false : isNoiseSignalSubject(subject);

    if (isNoise) {
      // Liveness commits leave reviewableReadySha and prevNonNoiseDecoded intact.
      if (options.amendHeadSha && commit.sha === options.amendHeadSha) {
        seenAmendHead = true;
      }
      continue;
    }

    if (!subject.trim() || !PROTOCOL_NAMESPACE_RE.test(subject)) {
      // Ordinary implementation commits (including "[docs] tidy") invalidate any prior reviewable READY.
      reviewableReadySha = null;
      reviewableAfterAmend = false;
      prevNonNoiseDecoded = null;
      if (options.amendHeadSha && commit.sha === options.amendHeadSha) {
        seenAmendHead = true;
      }
      continue;
    }

    if (subject.startsWith('[STACK:')) {
      parseStackSyncSubject(subject);
      reviewableReadySha = null;
      reviewableAfterAmend = false;
      prevNonNoiseDecoded = null;
      if (options.amendHeadSha && commit.sha === options.amendHeadSha) {
        seenAmendHead = true;
      }
      continue;
    }

    const parentPass = prevNonNoiseDecoded?.signal?.kind === 'PASS' ? prevNonNoiseDecoded : null;
    const decoded = decodeSignalCommit(commit, {
      branch: options.branch,
      allowedAgents: options.allowedAgents ?? null,
      allowedAgentsRegexEscaped: options.allowedAgentsRegexEscaped === true,
      allowEmptySummary: options.allowEmptySummary === true,
      parentPass,
    });
    const { signal } = decoded;
    decodedSignals.push(decoded);

    if (signal.kind === 'READY') {
      if (readyByRound.has(signal.round)) {
        fail('CONTRADICTORY_SIGNAL', `Duplicate BUILD:READY:${signal.round} commit (${signal.commitSha})`, 'round');
      }
      if (signal.round <= lastReadyRound) {
        fail('STALE_SIGNAL', `BUILD:READY:${signal.round} regresses behind round ${lastReadyRound}`, 'round');
      }
      if (signal.round !== lastReadyRound + 1) {
        fail('INVALID_FORMAT', `BUILD:READY:${signal.round} skips expected round ${lastReadyRound + 1}`, 'round');
      }
      lastReadyRound = signal.round;
      lastReadySha = signal.commitSha;
      reviewableReadySha = signal.commitSha;
      reviewableAfterAmend = seenAmendHead;
      readyByRound.set(signal.round, signal.commitSha);
    } else if (signal.kind === 'FIX') {
      if (lastReadyRound === 0) {
        fail('CONTRADICTORY_SIGNAL', `REVIEW:FIX:${signal.round} appears before any BUILD:READY commit`, 'round');
      }
      if (signal.round <= lastFixRound) {
        fail('STALE_SIGNAL', `REVIEW:FIX:${signal.round} regresses behind previous FIX round ${lastFixRound}`, 'round');
      }
      if (signal.round !== lastReadyRound) {
        fail('CONTRADICTORY_SIGNAL', `REVIEW:FIX:${signal.round} does not match latest BUILD:READY:${lastReadyRound}`, 'round');
      }
      if (signal.readySha !== null && signal.readySha !== lastReadySha) {
        fail('STALE_SIGNAL', `REVIEW:FIX:${signal.round} references ${signal.readySha} instead of latest READY ${lastReadySha}`, 'READY');
      }
      lastFixRound = signal.round;
      reviewableReadySha = null;
      reviewableAfterAmend = false;
    } else if (signal.kind === 'MINOR_FIX') {
      if (signal.readySha !== null) {
        if (!lastReadySha) {
          fail('CONTRADICTORY_SIGNAL', 'BUILD:MINOR_FIX with bindings appears before any BUILD:READY commit', 'READY');
        }
        if (signal.readySha !== lastReadySha) {
          fail('STALE_SIGNAL', `BUILD:MINOR_FIX references ${signal.readySha} instead of latest READY ${lastReadySha}`, 'READY');
        }
      }
      reviewableReadySha = null;
      reviewableAfterAmend = false;
    } else if (signal.kind === 'PASS') {
      if (!lastReadySha) {
        fail('CONTRADICTORY_SIGNAL', 'REVIEW:PASS appears before any BUILD:READY commit', 'READY');
      }
      if (!reviewableReadySha) {
        fail('STALE_SIGNAL', `REVIEW:PASS has no reviewable BUILD:READY commit directly before it (latest READY ${lastReadySha})`, 'READY');
      }
      if (signal.readySha !== reviewableReadySha) {
        fail('STALE_SIGNAL', `REVIEW:PASS references ${signal.readySha} instead of reviewable READY ${reviewableReadySha}`, 'READY');
      }
      if (options.expectedBaseSha && signal.baseSha !== options.expectedBaseSha) {
        fail('STALE_SIGNAL', `REVIEW:PASS BASE: ${signal.baseSha} does not match expected ${options.expectedBaseSha}`, 'BASE');
      }
      if (options.amendHeadSha && !reviewableAfterAmend) {
        fail('STALE_SIGNAL', `REVIEW:PASS references READY ${reviewableReadySha} which predates or equals amendment head ${options.amendHeadSha}`, 'READY');
      }
      reviewableReadySha = null;
      reviewableAfterAmend = false;
    } else {
      // ESCALATE, ABORT, SYNC_BUILDER, SYNC_REVIEWER all invalidate any prior reviewable READY.
      reviewableReadySha = null;
      reviewableAfterAmend = false;
    }

    prevNonNoiseDecoded = decoded;
    if (options.amendHeadSha && commit.sha === options.amendHeadSha) {
      seenAmendHead = true;
    }
  }

  return Object.freeze({
    ok: true,
    latestRound: lastReadyRound,
    latestReadySha: lastReadySha,
    signals: Object.freeze(decodedSignals),
  });
}

/**
 * Encode a validated v1 HandshakeSignal back into the canonical single-line Git subject.
 * @param {Record<string, any>} signal
 * @returns {string}
 */
export function encodeSignalSubject(signal) {
  try {
    return formatSignalSubject(signal);
  } catch (err) {
    fail(err?.code ?? 'INVALID_FORMAT', err?.message ?? String(err), err?.field ?? null);
  }
}

/**
 * Encode a validated v1 HandshakeSignal into a canonical Git commit subject and body.
 * Round-trip checks its own emitted message so forged or contradictory body markers cannot pass.
 * @param {Record<string, any>} signal
 * @param {{
 *   body?: string;
 *   minorFixAllowed?: string[] | null;
 *   stackBase?: string | null;
 *   selfReview?: boolean | null;
 *   lenses?: string[] | null;
 * }} [options]
 */
export function encodeSignalCommit(signal, options = {}) {
  if (!isPlainObject(options)) {
    fail('INVALID_TYPE', 'options must be a plain object', 'options');
  }
  let valid;
  try {
    valid = validateHandshakeSignal(signal);
  } catch (err) {
    fail(err?.code ?? 'INVALID_FORMAT', err?.message ?? String(err), err?.field ?? null);
  }

  const subject = encodeSignalSubject(valid);
  const headerLines = [];
  const hasAllBindings = Boolean(
    valid.readySha
    && valid.baseSha
    && valid.reviewerAgent
    && valid.mergeDirective
    && valid.deployDirective,
  );

  if (valid.kind === 'PASS' || ((valid.kind === 'FIX' || valid.kind === 'MINOR_FIX') && hasAllBindings)) {
    headerLines.push(`READY: ${valid.readySha}`);
    headerLines.push(`BASE: ${valid.baseSha}`);
    headerLines.push(`REVIEWER: ${valid.reviewerAgent}`);
    if (options.minorFixAllowed !== undefined && options.minorFixAllowed !== null) {
      if (!Array.isArray(options.minorFixAllowed) || options.minorFixAllowed.length === 0) {
        fail('INVALID_FORMAT', 'minorFixAllowed must be a non-empty array of relative paths', 'MINOR_FIX_ALLOWED');
      }
      for (const rel of options.minorFixAllowed) {
        if (!isSafeRelativePath(rel)) {
          fail('INVALID_FORMAT', `minorFixAllowed contains unsafe path "${rel}"`, 'MINOR_FIX_ALLOWED');
        }
      }
      headerLines.push(`MINOR_FIX_ALLOWED: ${options.minorFixAllowed.join(',')}`);
    }
    if (options.stackBase !== undefined && options.stackBase !== null) {
      if (!isCommitOid(options.stackBase) || detectObjectFormat(options.stackBase) !== valid.objectFormat) {
        fail('INVALID_OID', 'stackBase must match signal object format', 'STACK_BASE');
      }
      headerLines.push(`STACK_BASE: ${options.stackBase}`);
    }
    if (options.selfReview === true) {
      headerLines.push('SELF_REVIEW: true');
    }
    if (options.lenses !== undefined && options.lenses !== null) {
      if (!Array.isArray(options.lenses) || options.lenses.length === 0) {
        fail('INVALID_FORMAT', 'lenses must be a non-empty array', 'LENSES');
      }
      for (const lens of options.lenses) {
        if (typeof lens !== 'string' || !LENS_NAME_RE.test(lens)) {
          fail('INVALID_FORMAT', `Invalid lens name "${lens}"`, 'LENSES');
        }
      }
      headerLines.push(`LENSES: ${options.lenses.join(',')}`);
    }
    headerLines.push(`MERGE: ${valid.mergeDirective}`);
    headerLines.push(`DEPLOY: ${valid.deployDirective}`);
  } else if (valid.kind !== 'FIX' && valid.kind !== 'MINOR_FIX') {
    if (valid.baseSha) headerLines.push(`BASE: ${valid.baseSha}`);
    if (valid.reviewerAgent) headerLines.push(`REVIEWER: ${valid.reviewerAgent}`);
    if (valid.readySha) headerLines.push(`READY: ${valid.readySha}`);
    if (valid.mergeDirective) headerLines.push(`MERGE: ${valid.mergeDirective}`);
    if (valid.deployDirective) headerLines.push(`DEPLOY: ${valid.deployDirective}`);
  }

  let extraBody = '';
  if (options.body !== undefined && options.body !== null) {
    const extraLines = splitStrictLines(options.body, 'body');
    for (let i = 0; i < extraLines.length; i += 1) {
      if (PROTOCOL_KEY_RE.test(extraLines[i]) || CORE_DIRECTIVE_SPOOF_RE.test(extraLines[i])) {
        fail('FORGED_MARKER', `options.body must not contain protocol header line (line ${i + 1})`, 'body');
      }
    }
    extraBody = extraLines.join('\n').trim();
  }

  const bodyParts = [];
  if (headerLines.length > 0) bodyParts.push(headerLines.join('\n'));
  if (extraBody) bodyParts.push(extraBody);
  const body = bodyParts.join('\n\n');
  const message = body ? `${subject}\n\n${body}\n` : `${subject}\n`;

  // Self-verify round-trip so emitted messages can never carry forged or contradictory headers.
  decodeSignalCommit(
    {
      sha: valid.commitSha,
      subject,
      body,
      committedAt: valid.createdAt,
    },
    {
      branch: valid.branch,
      source: valid.source,
      parentPass: options.parentPass ?? null,
    },
  );

  return Object.freeze({ subject, body, message });
}

/**
 * Strictly extract READY, BASE, and REVIEWER binding metadata from a [REVIEW:PASS] commit body.
 * Returns `{ readySha, baseSha, reviewerAgent, objectFormat }` or throws SignalCodecError.
 * @param {string} body
 * @param {{ allowedAgents?: string | Iterable<string> | null; allowedAgentsRegexEscaped?: boolean }} [options]
 */
export function parsePassBindingBody(body, options = {}) {
  const headers = parseSignalHeaders(body, {
    allowedAgents: options.allowedAgents ?? null,
    allowedAgentsRegexEscaped: options.allowedAgentsRegexEscaped === true,
    rejectSpoofedCoreMarkers: true,
  });
  if (!headers.readySha || !headers.baseSha || !headers.reviewerAgent) {
    const missing = ['READY', 'BASE', 'REVIEWER'].filter((k) => headers.coreMissing.includes(k));
    fail('MISSING_FIELD', `Missing required PASS binding header(s): ${missing.join(', ')}`, missing[0]);
  }
  return Object.freeze({
    readySha: headers.readySha,
    baseSha: headers.baseSha,
    reviewerAgent: headers.reviewerAgent,
    objectFormat: headers.objectFormat,
  });
}

/**
 * Strictly validate MERGE and DEPLOY directive lines from a review verdict commit body.
 * @param {string} body
 * @param {{ requireSquash?: boolean; requireDeployNo?: boolean; allowedAgents?: string | Iterable<string> | null; allowedAgentsRegexEscaped?: boolean }} [options]
 */
export function parseVerdictDirectives(body, options = {}) {
  const headers = parseSignalHeaders(body, {
    allowedAgents: options.allowedAgents ?? null,
    allowedAgentsRegexEscaped: options.allowedAgentsRegexEscaped === true,
    rejectSpoofedCoreMarkers: true,
  });
  if (!headers.mergeDirective || !headers.deployDirective) {
    const missing = ['MERGE', 'DEPLOY'].filter((k) => headers.coreMissing.includes(k));
    fail('MISSING_FIELD', `Missing required verdict directive(s): ${missing.join(', ')}`, missing[0]);
  }
  if (options.requireSquash && headers.mergeDirective !== 'squash') {
    fail('INVALID_STATUS', `Expected MERGE: squash (got MERGE: ${headers.mergeDirective})`, 'MERGE');
  }
  if (options.requireDeployNo && headers.deployDirective !== 'NO') {
    fail('INVALID_STATUS', `Expected DEPLOY: NO (got DEPLOY: ${headers.deployDirective})`, 'DEPLOY');
  }
  return Object.freeze({
    mergeDirective: headers.mergeDirective,
    deployDirective: headers.deployDirective,
  });
}

function readTextInput(inputPath) {
  if (!inputPath || inputPath === '-') {
    return fs.readFileSync(0, 'utf8');
  }
  return fs.readFileSync(inputPath, 'utf8');
}

function readJsonInput(inputPath) {
  const raw = readTextInput(inputPath);
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    fail('INVALID_JSON', `Failed to parse JSON input: ${err instanceof Error ? err.message : String(err)}`, 'input');
  }
  return parsed;
}

function parseCliArgs(args) {
  if (args.length === 0 || args[0] === '--help' || args[0] === '-h' || args[0] === 'help') {
    return {
      command: 'help',
      inputPath: null,
      format: 'json',
      agents: null,
      agentsRegexEscaped: false,
      branch: null,
      requireSquash: false,
      requireDeployNo: false,
    };
  }
  const command = args[0];
  if (!['parse-pass', 'parse-directives', 'decode', 'encode', 'validate-sequence'].includes(command)) {
    fail('UNKNOWN_COMMAND', `Unknown handshake codec command "${command}"`, 'command');
  }
  let inputPath = null;
  let format = 'json';
  let agents = null;
  let agentsRegexEscaped = false;
  let branch = null;
  let requireSquash = false;
  let requireDeployNo = false;

  for (let i = 1; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === '--input') {
      if (i + 1 >= args.length) fail('MISSING_FIELD', '--input requires a file path or "-"', 'input');
      inputPath = args[i + 1];
      i += 1;
    } else if (arg === '--format') {
      if (i + 1 >= args.length) fail('MISSING_FIELD', '--format requires "json" or "shell"', 'format');
      format = args[i + 1];
      if (format !== 'json' && format !== 'shell') {
        fail('INVALID_FORMAT', `--format must be "json" or "shell" (got "${format}")`, 'format');
      }
      i += 1;
    } else if (arg === '--agents') {
      if (i + 1 >= args.length) fail('MISSING_FIELD', '--agents requires a comma/pipe-separated list', 'agents');
      agents = args[i + 1];
      agentsRegexEscaped = false;
      i += 1;
    } else if (arg === '--agents-re') {
      if (i + 1 >= args.length) fail('MISSING_FIELD', '--agents-re requires a regex-escaped alternation', 'agents');
      agents = args[i + 1];
      agentsRegexEscaped = true;
      i += 1;
    } else if (arg === '--branch') {
      if (i + 1 >= args.length) fail('MISSING_FIELD', '--branch requires a branch name', 'branch');
      branch = args[i + 1];
      i += 1;
    } else if (arg === '--require-squash') {
      requireSquash = true;
    } else if (arg === '--require-deploy-no') {
      requireDeployNo = true;
    } else {
      fail('UNKNOWN_FLAG', `Unknown option "${arg}"`, 'args');
    }
  }
  return { command, inputPath, format, agents, agentsRegexEscaped, branch, requireSquash, requireDeployNo };
}

function formatHelp() {
  return `Usage:
  node packages/handshake/index.mjs parse-pass [--input <file|->] [--agents <a,b|a|b> | --agents-re <escaped-re>] [--format json|shell]
  node packages/handshake/index.mjs parse-directives [--input <file|->] [--agents <a,b|a|b> | --agents-re <escaped-re>] [--require-squash] [--require-deploy-no] [--format json|shell]
  node packages/handshake/index.mjs decode [--input <file|->] [--branch <topic>]
  node packages/handshake/index.mjs encode [--input <file|->]
  node packages/handshake/index.mjs validate-sequence [--input <file|->]
`;
}

const isEntrypoint = (() => {
  if (!process.argv[1]) return false;
  try {
    return import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href;
  } catch {
    return false;
  }
})();

if (isEntrypoint) {
  try {
    const opts = parseCliArgs(process.argv.slice(2));
    if (opts.command === 'help') {
      process.stdout.write(formatHelp());
    } else if (opts.command === 'parse-pass') {
      const parsed = parsePassBindingBody(readTextInput(opts.inputPath), {
        allowedAgents: opts.agents,
        allowedAgentsRegexEscaped: opts.agentsRegexEscaped,
      });
      if (opts.format === 'shell') {
        process.stdout.write(`${parsed.readySha} ${parsed.baseSha} ${parsed.reviewerAgent}\n`);
      } else {
        process.stdout.write(`${JSON.stringify(parsed, null, 2)}\n`);
      }
    } else if (opts.command === 'parse-directives') {
      const parsed = parseVerdictDirectives(readTextInput(opts.inputPath), {
        allowedAgents: opts.agents,
        allowedAgentsRegexEscaped: opts.agentsRegexEscaped,
        requireSquash: opts.requireSquash,
        requireDeployNo: opts.requireDeployNo,
      });
      if (opts.format === 'shell') {
        process.stdout.write(`MERGE=${parsed.mergeDirective}\nDEPLOY=${parsed.deployDirective}\n`);
      } else {
        process.stdout.write(`${JSON.stringify(parsed, null, 2)}\n`);
      }
    } else if (opts.command === 'decode') {
      const payload = readJsonInput(opts.inputPath);
      const branch = opts.branch ?? payload.branch;
      const result = Array.isArray(payload.commits)
        ? decodeBranchSignal(payload.commits, { ...payload.options, branch })
        : decodeSignalCommit(payload.commit ?? payload, { ...payload.options, branch });
      process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    } else if (opts.command === 'encode') {
      const payload = readJsonInput(opts.inputPath);
      const encoded = encodeSignalCommit(payload.signal ?? payload, payload.options ?? {});
      process.stdout.write(`${JSON.stringify(encoded, null, 2)}\n`);
    } else if (opts.command === 'validate-sequence') {
      const payload = readJsonInput(opts.inputPath);
      const branch = opts.branch ?? payload.branch;
      const result = validateSignalSequence(payload.commits, { ...payload.options, branch });
      process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    }
  } catch (err) {
    const code = err instanceof SignalCodecError ? err.code : 'SIGNAL_CODEC_ERROR';
    const msg = err instanceof Error ? err.message : String(err);
    process.stderr.write(`SIGNAL_CODEC_ERROR: ${msg.startsWith(`${code}:`) ? msg : `${code}: ${msg}`}\n`);
    process.exitCode = 1;
  }
}
