// Stage-to-skill routing map shared by sync-agent-skills.mjs and trusted workers.
// Zero external dependencies; domain mappings and dual-lens paths are config-driven.

import fs from 'node:fs';
import path from 'node:path';
import { mergeConfig } from './config-loader.mjs';

const BUILD_SKILLS = ['engineering-quality', 'implementation'];
const REVIEW_SKILLS = ['engineering-quality', 'independent-review'];

/** @satisfies {Record<string, [string, string[]]>} */
export const stages = {
  scope: ['New requirement or scope change; define acceptance criteria and deferrals', ['work-planning']],
  design: ['New module boundary, data migration, or architecture tradeoff', ['architecture-design', 'engineering-quality']],
  plan: ['Order decomposition, dependencies, or parallel scheduling', ['work-planning']],
  build: ['Builder implementation or continuation; verify counterexamples first', BUILD_SKILLS],
  test: ['Targeted test selection or checking whether prior verification holds', ['engineering-quality']],
  review: ['Reviewer or read-only Verifier first independent pass', REVIEW_SKILLS],
  repair: ['Builder repair; reproduce feedback first, then verify affected behavior', BUILD_SKILLS],
  recheck: ['Reviewer or read-only Verifier re-review; verify each finding and regression', REVIEW_SKILLS],
  integrate: ['Connect real dependencies and run pre-merge checks', ['implementation']],
  release: ['Explicitly requested release readiness or rollback evaluation', ['release-readiness']],
};

export const skillNames = [...new Set(Object.values(stages).flatMap(([, names]) => names))];

export const DEFAULT_DUAL_LENS_PATHS = Object.freeze([
  'ops/agent-skills/lenses/lens-domain-compliance.md',
  'ops/agent-skills/lenses/lens-contract-regression.md',
]);

/**
 * Resolve the canonical delivery stage for a worker role and review round.
 * Only the trusted controller decides role and round.
 * @param {'Builder' | 'Reviewer'} role
 * @param {number} round
 * @returns {'build' | 'repair' | 'review' | 'recheck'}
 */
export function workerStage(role, round) {
  if (!Number.isInteger(round) || round < 1) throw new Error('Invalid round');
  if (role === 'Builder') return round === 1 ? 'build' : 'repair';
  if (role === 'Reviewer') return round === 1 ? 'review' : 'recheck';
  throw new Error('Unknown worker role');
}

/**
 * Compile configured domain skill mappings into [name, RegExp, path, role?] tuples.
 * @param {Record<string, any> | null} [config]
 */
export function getDomains(config = null) {
  const cfg = config ?? mergeConfig({});
  return (cfg.skills?.domains ?? []).map((entry) => [
    entry.name,
    new RegExp(entry.match),
    entry.path,
    entry.role ?? null,
  ]);
}

/**
 * Return domain skill directory paths matching the given stage and changed files.
 * @param {string} stage
 * @param {string[]} files
 * @param {Record<string, any> | null} [config]
 * @returns {string[]}
 */
export function domainPaths(stage, files, config = null) {
  const role = stage === 'review' || stage === 'recheck' ? 'review' : 'build';
  return getDomains(config)
    .filter(([, pattern, , target]) => (!target || role === target) && files.some((file) => pattern.test(file)))
    .map(([, , skillPath]) => skillPath);
}

/**
 * Return configured dual-lens markdown paths (or default core lens paths).
 * @param {Record<string, any> | null} [config]
 * @returns {string[]}
 */
export function getDualLensPaths(config = null) {
  const configured = config?.skills?.lenses;
  if (Array.isArray(configured) && configured.length > 0) {
    return [...configured];
  }
  return [...DEFAULT_DUAL_LENS_PATHS];
}

function resolveContainedFile(rootDir, relPath) {
  const norm = String(relPath ?? '').replace(/\\/g, '/').trim();
  if (!norm || norm.startsWith('/') || norm === '..' || norm.startsWith('../') || norm.includes('/../')) {
    throw new Error(`Unsafe relative path: ${relPath}`);
  }
  const base = path.resolve(rootDir);
  const abs = path.resolve(base, norm);
  if (abs !== base && !abs.startsWith(base + path.sep)) {
    throw new Error(`Path escapes rootDir: ${relPath}`);
  }
  return abs;
}

function readSkillBody(rootDir, relDir) {
  const abs = resolveContainedFile(rootDir, path.posix.join(relDir, 'SKILL.md'));
  const source = fs.readFileSync(abs, 'utf8').replaceAll('\r\n', '\n');
  const match = source.match(/^---\n([\s\S]*?)\n---\n([\s\S]+)/);
  const name = relDir.split('/').pop();
  if (!match
      || !match[1].split('\n').includes(`name: ${name}`)
      || !/^description: .+/m.test(match[1])
      || !match[2].trim()) {
    throw new Error(`Invalid skill: ${name}`);
  }
  return match[2].trim();
}

function readMarkdownBody(rootDir, relPath) {
  const abs = resolveContainedFile(rootDir, relPath);
  return fs.readFileSync(abs, 'utf8').replaceAll('\r\n', '\n').trim();
}

/**
 * Assemble stage instructions from core skills, matching domain skills, and optional dual lenses.
 * @param {string} stage
 * @param {string[]} [files]
 * @param {{
 *   rootDir?: string;
 *   config?: Record<string, any> | null;
 *   risk?: string;
 *   selfReview?: boolean;
 *   skillMirrorDir?: string;
 * }} [options]
 * @returns {string}
 */
export function stageInstructions(stage, files = [], options = {}) {
  if (!Object.hasOwn(stages, stage)) throw new Error(`Unknown delivery stage: ${stage}`);
  const cfg = options.config ?? mergeConfig({});
  const rootDir = options.rootDir ?? path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
  const mirrorDir = options.skillMirrorDir ?? cfg.skills?.generatedTargets?.[0] ?? '.agents/skills';
  const [action, names] = stages[stage];
  const attachLenses = (stage === 'review' || stage === 'recheck')
    && (options.risk === 'R3' || options.selfReview === true);

  const coreBodies = names.map((name) => readSkillBody(rootDir, path.posix.join(mirrorDir, name)));
  const domainBodies = domainPaths(stage, files, cfg).map((p) => readSkillBody(rootDir, p));
  const lensBodies = attachLenses
    ? getDualLensPaths(cfg).map((p) => readMarkdownBody(rootDir, p))
    : [];

  return [action, ...coreBodies, ...domainBodies, ...lensBodies].join('\n\n');
}
