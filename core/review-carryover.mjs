#!/usr/bin/env node
// Decide whether a [REVIEW:PASS] bound to an older base commit still holds.
//
// merge-pr extracts this file and config-loader.mjs from the trusted default branch,
// never from the candidate branch. It only reads Git objects. Exit 0 with a CARRYOVER_OK
// line means that the base increment (BASE..MAIN) and the reviewed change (merge-base..READY)
// share no files and neither touches protected paths, forced-R3 paths, shared configuration,
// verification scripts, or workflow rules. Anything else fails closed with exit 1.
//
// Usage: node review-carryover.mjs --base <SHA> --main <SHA> --ready <SHA> [--config <path>]

import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  isForcedR3Path,
  isGlobalInput as configIsGlobalInput,
  isProtectedPath,
  loadConfig,
  mergeConfig,
} from './config-loader.mjs';

const SHA_RE = /^(?:[0-9a-f]{64}|[0-9a-f]{40})$/;

const stop = (reason) => {
  throw new Error(reason);
};

/** Return true when file affects shared dependencies, build/test config, verification scripts, or rules. */
export function isGlobalInput(file, config = null) {
  return configIsGlobalInput(config ?? mergeConfig({}), file);
}

/** Return true when file touches configured protected or forced-R3 paths. */
export function isSensitiveCarryoverPath(file, config = null) {
  const cfg = config ?? mergeConfig({});
  return isProtectedPath(cfg, file) || isForcedR3Path(cfg, file);
}

/**
 * Evaluate whether a PASS bound to `base` may carry over onto `main` for `ready`.
 * Always loads configuration strictly from Git commit `main` when `config` is not supplied.
 */
export function checkCarryover({ cwd = process.cwd(), base, main, ready, config = null, configPath = null }) {
  const git = (...args) => execFileSync('git', ['-c', 'core.quotePath=false', ...args], {
    cwd,
    encoding: 'utf8',
    maxBuffer: 1 << 28,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const isAncestor = (a, b) => {
    try {
      git('merge-base', '--is-ancestor', a, b);
      return true;
    } catch (error) {
      if (error.status === 1) return false;
      throw error;
    }
  };
  /** Changed paths. A rename counts as a deletion plus an addition. */
  const changed = (from, to) => {
    const fields = git('diff', '--no-renames', '--raw', '-z', from, to).split('\0');
    const files = [];
    for (let i = 0; i + 1 < fields.length; i += 2) {
      const [oldMode = '', newMode = ''] = fields[i].replace(/^:/, '').split(' ');
      const file = fields[i + 1];
      if ([oldMode, newMode].some((mode) => !/^(?:000000|100644|100755)$/.test(mode))) {
        stop(`unsupported file mode: ${file}`);
      }
      if (/[\u0000-\u001f\u007f]/.test(file)) stop('unsupported file name');
      files.push(file);
    }
    return files;
  };

  for (const [name, value] of Object.entries({ base, main, ready })) {
    if (!SHA_RE.test(value ?? '')) stop(`invalid ${name} SHA`);
    if (git('rev-parse', '--verify', `${value}^{commit}`).trim() !== value) {
      stop(`not a commit: ${value}`);
    }
  }
  if (base === main) stop('BASE is already current');
  if (!isAncestor(base, main)) stop('BASE is not an ancestor of default branch');

  const cfg = config ?? loadConfig({ cwd, gitRef: main, configPath });

  const forks = git('merge-base', '--all', base, ready).split('\n').filter(Boolean);
  if (forks.length !== 1) stop('READY and BASE need exactly one merge base');
  // Base commits merged into the candidate branch after BASE count as own changes and overlap.
  const own = changed(forks[0], ready);
  const incoming = changed(base, main);
  if (!own.length) stop('empty change');

  const ownSet = new Set(own);
  for (const file of incoming) {
    if (ownSet.has(file)) stop(`both sides change ${file}`);
  }
  for (const [side, files] of [['this change', own], ['main', incoming]]) {
    for (const file of files) {
      if (isSensitiveCarryoverPath(file, cfg)) stop(`${side} touches protected or forced-R3 code: ${file}`);
      if (isGlobalInput(file, cfg)) stop(`${side} touches shared configuration or rules: ${file}`);
    }
  }
  return { own, incoming };
}

function run(argv) {
  const options = { cwd: process.cwd(), configPath: null };
  for (let i = 0; i < argv.length; i += 2) {
    const key = argv[i]?.replace(/^--/, '');
    const value = argv[i + 1];
    if (!['base', 'main', 'ready', 'config'].includes(key) || !value) {
      stop(`bad argument ${argv[i]}`);
    }
    if (key === 'config') options.configPath = value;
    else options[key] = value;
  }
  const { own, incoming } = checkCarryover(options);
  console.log(`CARRYOVER_OK base=${options.base} main=${options.main} ready=${options.ready} own=${own.length} incoming=${incoming.length}`);
}

const isEntrypoint = process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isEntrypoint) {
  try {
    run(process.argv.slice(2));
  } catch (error) {
    console.log(`CARRYOVER_NO ${String(error?.message ?? error).split('\n')[0]}`);
    process.exitCode = 1;
  }
}
