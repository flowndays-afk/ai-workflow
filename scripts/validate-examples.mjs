#!/usr/bin/env node
// Validate every starter configuration under config/examples/ using core/config-loader.mjs.

import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { BASE_PROTECTED_PATHS, loadConfig, normalizePath } from '../core/config-loader.mjs';

const EXAMPLES_REL_DIR = 'config/examples';

export function validateExamples(rootDir = process.cwd()) {
  const examplesDir = path.resolve(rootDir, EXAMPLES_REL_DIR);
  const files = fs.readdirSync(examplesDir)
    .filter((name) => name.endsWith('.json'))
    .sort();

  if (files.length === 0) {
    throw new Error(`No example JSON files found in ${EXAMPLES_REL_DIR}`);
  }

  for (const name of files) {
    const relPath = path.posix.join(EXAMPLES_REL_DIR, name);
    const config = loadConfig({ cwd: rootDir, configPath: relPath, requireExists: true });
    const protectedSet = new Set(
      config.paths.protected.map((spec) => normalizePath(typeof spec === 'string' ? spec : spec.pattern)),
    );
    for (const basePath of BASE_PROTECTED_PATHS) {
      if (!protectedSet.has(normalizePath(basePath))) {
        throw new Error(`${relPath}: missing BASE_PROTECTED_PATHS entry "${basePath}" after merge`);
      }
    }
  }
  return files;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const files = validateExamples(process.cwd());
    console.log(`EXAMPLES_OK (${files.length} files)`);
  } catch (err) {
    console.error(err.message);
    process.exitCode = 1;
  }
}
