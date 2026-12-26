#!/usr/bin/env node
// Repository hygiene and leak guard.
// Zero external dependencies. Scans every non-ignored entry under --dir (default: cwd) for:
//   1. Symlinks anywhere inside the repository.
//   2. Credential / private-key markers.
//   3. Private-project leftovers (constructed dynamically to avoid self-matching).
//   4. Non-English CJK characters.

import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const SKIP_DIRS = new Set(['.git', 'node_modules']);

const FORBIDDEN_TERMS = [
  ['certi', 'swiss'].join(''),
  ['tw', 'int'].join(''),
  ['nfa', 'dp'].join(''),
  ['app', 'hosting'].join(''),
  ['switzerland', 'north'].join(''),
  ['zur', 'ich'].join(''),
  ['hoch', 'deutsch'].join(''),
  ['pocket', '-kit'].join(''),
  ['v2', '-offers'].join(''),
  ['v2', '-worker'].join(''),
  ['dispatch', '-v2'].join(''),
  ['question', '-factory'].join(''),
  ['fide', '-test'].join(''),
  ['daten', 'schutz'].join(''),
  ['impres', 'sum'].join(''),
  ['order ', '117'].join(''),
  ['order ', '133'].join(''),
  ['order ', '176'].join(''),
  ['order ', '178'].join(''),
  ['order ', '179'].join(''),
  ['D-', '148'].join(''),
  ['D-', '161'].join(''),
  ['D-', '162'].join(''),
  ['D-', '164'].join(''),
  ['D-', '170'].join(''),
];

const FORBIDDEN_TERM_REGEXES = FORBIDDEN_TERMS.map((term) => ({
  label: 'forbidden private-project term',
  re: new RegExp(term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i'),
}));

const SECRET_REGEXES = [
  { label: 'AWS access key marker', re: new RegExp(['AK', 'IA', '[0-9A-Z]{16}'].join('')) },
  { label: 'GitHub PAT marker', re: new RegExp(['gh', 'p_', '[A-Za-z0-9]{20,}'].join('')) },
  { label: 'GitHub OAuth token marker', re: new RegExp(['gh', 'o_', '[A-Za-z0-9]{20,}'].join('')) },
  { label: 'live Stripe key marker', re: new RegExp(['sk_', 'live_', '[A-Za-z0-9]{16,}'].join('')) },
  { label: 'private key PEM header', re: new RegExp(['-----BEGIN ', '[A-Z ]*', 'PRIVATE KEY-----'].join('')) },
];

const CJK_RE = /[\u4e00-\u9fff]/;

function isBinaryBuffer(buf) {
  const sampleLen = Math.min(buf.length, 8192);
  for (let i = 0; i < sampleLen; i += 1) {
    if (buf[i] === 0) return true;
  }
  return false;
}

function walkDir(rootDir, currentDir, findings, state) {
  const entries = fs.readdirSync(currentDir);
  for (const name of entries) {
    if (SKIP_DIRS.has(name)) continue;
    const abs = path.join(currentDir, name);
    const rel = path.relative(rootDir, abs).replace(/\\/g, '/');
    const lst = fs.lstatSync(abs);

    if (lst.isSymbolicLink()) {
      findings.push(`${rel}:1: symlink forbidden in repository`);
      continue;
    }
    if (lst.isDirectory()) {
      walkDir(rootDir, abs, findings, state);
      continue;
    }
    if (!lst.isFile()) continue;

    state.filesScanned += 1;
    const buf = fs.readFileSync(abs);
    if (isBinaryBuffer(buf)) continue;

    const lines = buf.toString('utf8').split(/\r?\n/);
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i];
      const lineNo = i + 1;

      for (const { label, re } of SECRET_REGEXES) {
        if (re.test(line)) {
          findings.push(`${rel}:${lineNo}: ${label}`);
        }
      }
      for (const { label, re } of FORBIDDEN_TERM_REGEXES) {
        if (re.test(line)) {
          findings.push(`${rel}:${lineNo}: ${label}`);
        }
      }
      if (CJK_RE.test(line)) {
        findings.push(`${rel}:${lineNo}: non-English CJK character detected`);
      }
    }
  }
}

export function scanDirectory(targetDir) {
  const rootDir = path.resolve(targetDir);
  const findings = [];
  const state = { filesScanned: 0 };
  walkDir(rootDir, rootDir, findings, state);
  return { ok: findings.length === 0, filesScanned: state.filesScanned, findings };
}

function parseTargetDir(argv) {
  let targetDir = process.cwd();
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--dir') {
      const next = argv[i + 1];
      if (!next) throw new Error('--dir requires a path');
      targetDir = next;
      i += 1;
    } else {
      throw new Error(`Unknown argument: ${argv[i]}`);
    }
  }
  return targetDir;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const targetDir = parseTargetDir(process.argv.slice(2));
    const result = scanDirectory(targetDir);
    if (!result.ok) {
      for (const f of result.findings) {
        console.error(f);
      }
      process.exitCode = 1;
    } else {
      console.log(`LEAK_CHECK_OK (${result.filesScanned} files scanned)`);
    }
  } catch (err) {
    console.error(err.message);
    process.exitCode = 2;
  }
}
