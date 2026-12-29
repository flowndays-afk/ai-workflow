import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  LEGACY_LOCKFILE_RELPATH,
  LOCAL_MANIFEST_RELPATH,
  MODULE_MANIFEST_SCHEMA,
  RegistryValidationError,
  VENDORED_MANIFEST_RELPATH,
  compareModuleInventories,
  inspectModuleManifest,
  listModules,
  resolveTrustedModuleFile,
  validateModuleManifest,
  verifyDistributionInventory,
} from '../packages/registry/index.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SHA256_OID = 'a'.repeat(64);
const SHA1_OID = 'b'.repeat(40);

function sha256(content) {
  return crypto.createHash('sha256').update(content).digest('hex');
}

function makeTempDir(t, prefix = 'aiwf-registry-test-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function writeFile(root, relPath, content, { executable = false } = {}) {
  const abs = path.join(root, relPath);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, content);
  fs.chmodSync(abs, executable ? 0o755 : 0o644);
  return { abs, hash: sha256(content) };
}

function buildTwoModuleFixture(root, { layout = 'local', sourceCommit = SHA256_OID } = {}) {
  const alphaCode = '// alpha v1.0.0\nexport const alpha = 1;\n';
  const betaCode = '// beta v1.0.0\nexport const beta = 2;\n';
  const alphaLocal = 'packages/alpha/index.mjs';
  const alphaVendored = 'scripts/collab/alpha/index.mjs';
  const betaLocal = 'packages/beta/index.mjs';
  const betaVendored = 'scripts/collab/beta/index.mjs';

  const alphaRel = layout === 'vendored' ? alphaVendored : alphaLocal;
  const betaRel = layout === 'vendored' ? betaVendored : betaLocal;

  const a = writeFile(root, alphaRel, alphaCode);
  const b = writeFile(root, betaRel, betaCode);

  const manifest = {
    schema: MODULE_MANIFEST_SCHEMA,
    version: '1.0.0',
    distribution: 'ai-workflow',
    distributionVersion: '0.2.0',
    contractVersion: '1.0.0',
    sourceCommit,
    pin: sourceCommit ? 'v0.2.0' : null,
    modules: [
      {
        name: 'beta',
        version: '1.0.0',
        contractVersion: '1.0.0',
        description: 'Peer module depending on alpha.',
        entrypoint: betaLocal,
        vendoredEntrypoint: betaVendored,
        dependencies: [{ name: 'alpha', contractMajor: 1, minVersion: '1.0.0' }],
        files: [{ path: betaLocal, vendoredPath: betaVendored, sha256: b.hash, executable: false }],
      },
      {
        name: 'alpha',
        version: '1.0.0',
        contractVersion: '1.0.0',
        description: 'Base module.',
        entrypoint: alphaLocal,
        vendoredEntrypoint: alphaVendored,
        dependencies: [],
        files: [{ path: alphaLocal, vendoredPath: alphaVendored, sha256: a.hash, executable: false }],
      },
    ],
  };

  const manifestRel = layout === 'vendored' ? VENDORED_MANIFEST_RELPATH : LOCAL_MANIFEST_RELPATH;
  writeFile(root, manifestRel, `${JSON.stringify(manifest, null, 2)}\n`);
  return { manifest, manifestRel, alphaCode, betaCode, alphaHash: a.hash, betaHash: b.hash };
}

function buildLegacyLockfile(sourceCommit = SHA256_OID) {
  return {
    schemaVersion: 1,
    packageVersion: '0.1.0',
    sourceCommit,
    pin: null,
    includeFactories: false,
    sourceRoot: 'ops/agent-skills',
    scriptsDir: 'scripts/collab',
    userOwned: ['ops/agent-skills/custom.md'],
    managedFiles: {
      'scripts/collab/handshake.sh': { sha256: '1'.repeat(64), executable: true },
      'scripts/collab/config-loader.mjs': { sha256: '2'.repeat(64), executable: false },
    },
  };
}

function snapshotTree(root) {
  const entries = [];
  const walk = (dir) => {
    for (const name of fs.readdirSync(dir).sort()) {
      const full = path.join(dir, name);
      const rel = path.relative(root, full);
      const st = fs.lstatSync(full);
      if (st.isDirectory()) {
        entries.push(`D:${rel}`);
        walk(full);
      } else if (st.isSymbolicLink()) {
        entries.push(`L:${rel}->${fs.readlinkSync(full)}`);
      } else {
        entries.push(`F:${rel}:${sha256(fs.readFileSync(full))}`);
      }
    }
  };
  walk(root);
  return entries;
}

test('repository shipped packages/registry/manifest.json validates cleanly and resolves deterministically', () => {
  const res = listModules({ cwd: REPO_ROOT, layout: 'local', verifyFiles: true });
  assert.equal(res.ok, true, res.problems.map((p) => `${p.code}: ${p.message}`).join('\n'));
  assert.equal(res.compatible, true);
  assert.equal(res.legacy, false);
  assert.equal(res.layout, 'local');
  assert.equal(res.manifestPath, LOCAL_MANIFEST_RELPATH);
  const pkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8'));
  assert.equal(res.manifest.distributionVersion, pkg.version);
  assert.deepEqual(res.loadOrder, ['contracts', 'handshake', 'orders', 'registry', 'verification']);
  assert.deepEqual(res.modules.map((m) => m.name), ['contracts', 'handshake', 'orders', 'registry', 'verification']);
  assert.ok(res.modules.every((m) => m.verified));

  const resolvedContracts = resolveTrustedModuleFile({
    rootDir: REPO_ROOT,
    manifest: res.manifest,
    moduleName: 'contracts',
    layout: 'local',
  });
  assert.equal(resolvedContracts.relativePath, 'packages/contracts/index.mjs');
  assert.equal(resolvedContracts.verified, true);

  const resolvedRegistry = resolveTrustedModuleFile({
    rootDir: REPO_ROOT,
    manifest: res.manifest,
    moduleName: 'registry',
    layout: 'local',
  });
  assert.equal(resolvedRegistry.relativePath, 'packages/registry/index.mjs');
  assert.equal(resolvedRegistry.verified, true);
});

test('accepts both SHA-256 (64-hex) and SHA-1 (40-hex) sourceCommit OIDs and rejects malformed OIDs', (t) => {
  for (const [oid, expectedFmt] of [[SHA256_OID, 'sha256'], [SHA1_OID, 'sha1'], [null, null]]) {
    const dir = makeTempDir(t);
    const { manifest } = buildTwoModuleFixture(dir, { sourceCommit: oid });
    const inspected = inspectModuleManifest(manifest);
    assert.equal(inspected.ok, true);
    assert.equal(inspected.objectFormat, expectedFmt);
    assert.equal(inspected.contractMajor, 1);
    const validated = validateModuleManifest(manifest);
    assert.deepEqual(validateModuleManifest(validated), validated);
  }

  for (const badOid of ['A'.repeat(64), 'a'.repeat(41), 'a'.repeat(39), 'not-an-oid', '']) {
    const dir = makeTempDir(t);
    const { manifest } = buildTwoModuleFixture(dir, { sourceCommit: badOid });
    const check = inspectModuleManifest(manifest);
    assert.equal(check.ok, false);
    assert.ok(check.problems.some((p) => p.code === 'INVALID_OID'), `expected INVALID_OID for ${JSON.stringify(badOid)}`);
  }
});

test('rejects unknown fields, unknown major versions, and incompatible contract majors', (t) => {
  const dir = makeTempDir(t);
  const { manifest } = buildTwoModuleFixture(dir);

  // Unknown fields at every level
  const extraRoot = { ...manifest, unexpected: true };
  assert.ok(inspectModuleManifest(extraRoot).problems.some((p) => p.code === 'UNKNOWN_FIELD'));

  const extraMod = structuredClone(manifest);
  extraMod.modules[0].extra = 'nope';
  assert.ok(inspectModuleManifest(extraMod).problems.some((p) => p.code === 'UNKNOWN_FIELD'));

  const extraDep = structuredClone(manifest);
  extraDep.modules[0].dependencies[0].range = '^1.0.0';
  assert.ok(inspectModuleManifest(extraDep).problems.some((p) => p.code === 'UNKNOWN_FIELD'));

  const extraFile = structuredClone(manifest);
  extraFile.modules[0].files[0].mode = '0644';
  assert.ok(inspectModuleManifest(extraFile).problems.some((p) => p.code === 'UNKNOWN_FIELD'));

  // Unknown manifest major version
  for (const badVer of ['0.9.0', '2.0.0']) {
    const m = { ...manifest, version: badVer };
    assert.ok(inspectModuleManifest(m).problems.some((p) => p.code === 'UNKNOWN_MAJOR_VERSION'));
  }

  // Unsupported contract major on manifest and on module
  for (const badContract of ['0.1.0', '2.0.0']) {
    const m = { ...manifest, contractVersion: badContract };
    assert.ok(inspectModuleManifest(m).problems.some((p) => p.code === 'UNKNOWN_MAJOR_VERSION'));

    const mm = structuredClone(manifest);
    mm.modules[1].contractVersion = badContract;
    assert.ok(inspectModuleManifest(mm).problems.some((p) => p.code === 'UNKNOWN_MAJOR_VERSION'));
  }

  // Incompatible dependency contractMajor
  const badDepMajor = structuredClone(manifest);
  badDepMajor.modules[0].dependencies[0].contractMajor = 2;
  assert.ok(inspectModuleManifest(badDepMajor).problems.some((p) => p.code === 'INCOMPATIBLE_CONTRACT'));

  // Incompatible dependency minVersion (higher than peer)
  const badMinVer = structuredClone(manifest);
  badMinVer.modules[0].dependencies[0].minVersion = '1.2.0';
  assert.ok(inspectModuleManifest(badMinVer).problems.some((p) => p.code === 'INCOMPATIBLE_CONTRACT'));

  // Incompatible dependency major (peer is 2.0.0, dep expects 1.x)
  const peerMajorBump = structuredClone(manifest);
  peerMajorBump.modules[1].version = '2.0.0';
  assert.ok(inspectModuleManifest(peerMajorBump).problems.some((p) => p.code === 'INCOMPATIBLE_CONTRACT'));

  // resolveTrustedModuleFile refuses incompatible manifests before returning any path
  assert.throws(
    () => resolveTrustedModuleFile({ rootDir: dir, manifest: badDepMajor, moduleName: 'alpha' }),
    (err) => err instanceof RegistryValidationError && err.code === 'INCOMPATIBLE_CONTRACT',
  );
});

test('detects missing files, missing dependencies, hash mismatches, and missing execute bits', (t) => {
  const dir = makeTempDir(t);
  const { manifest } = buildTwoModuleFixture(dir);

  // Missing file on disk
  fs.unlinkSync(path.join(dir, 'packages/beta/index.mjs'));
  const missingRes = verifyDistributionInventory({ rootDir: dir, manifest, layout: 'local' });
  assert.equal(missingRes.ok, false);
  assert.ok(missingRes.problems.some((p) => p.code === 'MISSING_FILE'));

  // Hash mismatch on disk
  writeFile(dir, 'packages/beta/index.mjs', '// tampered\n');
  const hashRes = verifyDistributionInventory({ rootDir: dir, manifest, layout: 'local' });
  assert.equal(hashRes.ok, false);
  assert.ok(hashRes.problems.some((p) => p.code === 'HASH_MISMATCH'));

  // Executable bit loss
  const execDir = makeTempDir(t);
  const script = writeFile(execDir, 'packages/tool/run.sh', '#!/bin/sh\necho ok\n', { executable: false });
  const execManifest = {
    schema: MODULE_MANIFEST_SCHEMA,
    version: '1.0.0',
    distribution: 'ai-workflow',
    distributionVersion: '0.2.0',
    contractVersion: '1.0.0',
    sourceCommit: null,
    pin: null,
    modules: [
      {
        name: 'tool',
        version: '1.0.0',
        contractVersion: '1.0.0',
        description: 'Executable tool.',
        entrypoint: 'packages/tool/run.sh',
        dependencies: [],
        files: [{ path: 'packages/tool/run.sh', sha256: script.hash, executable: true }],
      },
    ],
  };
  const modeRes = verifyDistributionInventory({ rootDir: execDir, manifest: execManifest, layout: 'local' });
  assert.equal(modeRes.ok, false);
  assert.ok(modeRes.problems.some((p) => p.code === 'MODE_MISMATCH'));
  fs.chmodSync(script.abs, 0o755);
  assert.equal(verifyDistributionInventory({ rootDir: execDir, manifest: execManifest, layout: 'local' }).ok, true);

  // Missing dependency
  const missingDep = structuredClone(manifest);
  missingDep.modules[0].dependencies.push({ name: 'ghost', contractMajor: 1, minVersion: '1.0.0' });
  assert.ok(inspectModuleManifest(missingDep).problems.some((p) => p.code === 'MISSING_DEPENDENCY'));

  // Entrypoint not declared in files
  const missingEntry = structuredClone(manifest);
  missingEntry.modules[1].entrypoint = 'packages/alpha/other.mjs';
  assert.ok(inspectModuleManifest(missingEntry).problems.some((p) => p.code === 'MISSING_FILE'));
});

test('detects self, 2-node, and 3-node dependency cycles deterministically', () => {
  const mkMod = (name, deps) => ({
    name,
    version: '1.0.0',
    contractVersion: '1.0.0',
    description: `Module ${name}`,
    entrypoint: `packages/${name}/index.mjs`,
    dependencies: deps.map((d) => ({ name: d, contractMajor: 1, minVersion: '1.0.0' })),
    files: [{ path: `packages/${name}/index.mjs`, sha256: 'c'.repeat(64), executable: false }],
  });
  const wrap = (modules) => ({
    schema: MODULE_MANIFEST_SCHEMA,
    version: '1.0.0',
    distribution: 'ai-workflow',
    distributionVersion: '0.2.0',
    contractVersion: '1.0.0',
    sourceCommit: null,
    pin: null,
    modules,
  });

  // Self cycle
  const selfCheck = inspectModuleManifest(wrap([mkMod('solo', ['solo'])]));
  assert.equal(selfCheck.ok, false);
  assert.equal(selfCheck.problems.find((p) => p.code === 'DEPENDENCY_CYCLE')?.message, 'Dependency cycle detected: solo -> solo');

  // 2-node cycle
  const twoCheck = inspectModuleManifest(wrap([mkMod('beta', ['alpha']), mkMod('alpha', ['beta'])]));
  assert.equal(twoCheck.ok, false);
  assert.equal(twoCheck.problems.find((p) => p.code === 'DEPENDENCY_CYCLE')?.message, 'Dependency cycle detected: alpha -> beta -> alpha');

  // 3-node cycle
  const threeCheck = inspectModuleManifest(wrap([mkMod('c', ['a']), mkMod('a', ['b']), mkMod('b', ['c'])]));
  assert.equal(threeCheck.ok, false);
  assert.equal(threeCheck.problems.find((p) => p.code === 'DEPENDENCY_CYCLE')?.message, 'Dependency cycle detected: a -> b -> c -> a');
});

test('detects duplicate module names, duplicate dependencies, duplicate files, and prefix collisions', () => {
  const base = {
    schema: MODULE_MANIFEST_SCHEMA,
    version: '1.0.0',
    distribution: 'ai-workflow',
    distributionVersion: '0.2.0',
    contractVersion: '1.0.0',
    sourceCommit: null,
    pin: null,
    modules: [
      {
        name: 'alpha',
        version: '1.0.0',
        contractVersion: '1.0.0',
        description: 'Alpha',
        entrypoint: 'packages/alpha/index.mjs',
        vendoredEntrypoint: 'scripts/collab/alpha/index.mjs',
        dependencies: [],
        files: [{ path: 'packages/alpha/index.mjs', vendoredPath: 'scripts/collab/alpha/index.mjs', sha256: '1'.repeat(64) }],
      },
      {
        name: 'beta',
        version: '1.0.0',
        contractVersion: '1.0.0',
        description: 'Beta',
        entrypoint: 'packages/beta/index.mjs',
        vendoredEntrypoint: 'scripts/collab/beta/index.mjs',
        dependencies: [{ name: 'alpha', contractMajor: 1, minVersion: '1.0.0' }],
        files: [{ path: 'packages/beta/index.mjs', vendoredPath: 'scripts/collab/beta/index.mjs', sha256: '2'.repeat(64) }],
      },
    ],
  };

  // Duplicate module name
  const dupMod = structuredClone(base);
  dupMod.modules.push(structuredClone(base.modules[0]));
  assert.ok(inspectModuleManifest(dupMod).problems.some((p) => p.code === 'DUPLICATE_MODULE'));

  // Duplicate dependency
  const dupDep = structuredClone(base);
  dupDep.modules[1].dependencies.push({ name: 'alpha', contractMajor: 1, minVersion: '1.0.0' });
  assert.ok(inspectModuleManifest(dupDep).problems.some((p) => p.code === 'DUPLICATE_MODULE'));

  // Duplicate local file across modules
  const dupLocal = structuredClone(base);
  dupLocal.modules[1].files.push({ path: 'packages/alpha/index.mjs', vendoredPath: 'scripts/collab/beta/dup.mjs', sha256: '1'.repeat(64) });
  assert.ok(inspectModuleManifest(dupLocal).problems.some((p) => p.code === 'DUPLICATE_FILE'));

  // Duplicate vendored file across modules (even with distinct local paths)
  const dupVend = structuredClone(base);
  dupVend.modules[1].files.push({ path: 'packages/beta/dup.mjs', vendoredPath: 'scripts/collab/alpha/index.mjs', sha256: '3'.repeat(64) });
  assert.ok(inspectModuleManifest(dupVend).problems.some((p) => p.code === 'DUPLICATE_FILE'));

  // File-vs-directory prefix collision
  const prefixCol = structuredClone(base);
  prefixCol.modules[1].files.push({ path: 'packages/alpha/index.mjs/sub.mjs', vendoredPath: 'scripts/collab/beta/sub.mjs', sha256: '4'.repeat(64) });
  assert.ok(inspectModuleManifest(prefixCol).problems.some((p) => p.code === 'DUPLICATE_FILE'));
});

test('resolves local and vendored layouts deterministically and prevents layout crossover', (t) => {
  const vendoredDir = makeTempDir(t, 'aiwf-vendored-');
  const { manifest } = buildTwoModuleFixture(vendoredDir, { layout: 'vendored' });

  const listed = listModules({ cwd: vendoredDir, verifyFiles: true });
  assert.equal(listed.ok, true);
  assert.equal(listed.layout, 'vendored');
  assert.equal(listed.manifestPath, VENDORED_MANIFEST_RELPATH);
  assert.deepEqual(listed.loadOrder, ['alpha', 'beta']);

  const resolvedVend = resolveTrustedModuleFile({
    rootDir: vendoredDir,
    manifest,
    moduleName: 'beta',
    layout: 'vendored',
  });
  assert.equal(resolvedVend.relativePath, 'scripts/collab/beta/index.mjs');
  assert.equal(resolvedVend.verified, true);

  // Local path must not resolve under vendored layout
  assert.throws(
    () => resolveTrustedModuleFile({
      rootDir: vendoredDir,
      manifest,
      moduleName: 'beta',
      filePath: 'packages/beta/index.mjs',
      layout: 'vendored',
    }),
    (err) => err instanceof RegistryValidationError && err.code === 'MISSING_FILE',
  );
});

test('blocks path traversal, symlinks, root escape, and poisoned higher-precedence manifests', (t) => {
  const outsideDir = makeTempDir(t, 'aiwf-outside-');
  const secretFile = writeFile(outsideDir, 'escape.mjs', '// outside\n');

  const dir = makeTempDir(t, 'aiwf-escape-');
  const { manifest } = buildTwoModuleFixture(dir, { layout: 'local' });

  // Unsafe path spellings rejected
  for (const unsafe of ['../escape.mjs', '/etc/passwd', 'C:/win.mjs', 'a\\b.mjs', './packages/alpha/index.mjs', 'packages/alpha/', 'packages//alpha/index.mjs', 'packages/alpha/\0.mjs']) {
    const m = structuredClone(manifest);
    m.modules[1].entrypoint = unsafe;
    m.modules[1].files[0].path = unsafe;
    assert.ok(inspectModuleManifest(m).problems.some((p) => p.code === 'PATH_TRAVERSAL'), `expected PATH_TRAVERSAL for ${JSON.stringify(unsafe)}`);

    assert.throws(
      () => resolveTrustedModuleFile({ rootDir: dir, manifest, moduleName: 'alpha', filePath: unsafe, layout: 'local' }),
      (err) => err instanceof RegistryValidationError && err.code === 'PATH_TRAVERSAL',
    );
  }

  // Symlink target file escaping root
  fs.unlinkSync(path.join(dir, 'packages/alpha/index.mjs'));
  fs.symlinkSync(secretFile.abs, path.join(dir, 'packages/alpha/index.mjs'));
  const symRes = listModules({ cwd: dir, layout: 'local', verifyFiles: true });
  assert.equal(symRes.ok, false);
  assert.ok(symRes.problems.some((p) => p.code === 'SYMLINK_FORBIDDEN'));

  // Symlink ancestor directory
  const ancDir = makeTempDir(t, 'aiwf-anc-');
  const { manifest: ancManifest } = buildTwoModuleFixture(ancDir, { layout: 'local' });
  fs.rmSync(path.join(ancDir, 'packages/beta'), { recursive: true, force: true });
  fs.mkdirSync(path.join(outsideDir, 'beta'), { recursive: true });
  fs.copyFileSync(path.join(ancDir, 'packages/alpha/index.mjs'), path.join(outsideDir, 'beta/index.mjs'));
  fs.symlinkSync(path.join(outsideDir, 'beta'), path.join(ancDir, 'packages/beta'));
  assert.throws(
    () => resolveTrustedModuleFile({ rootDir: ancDir, manifest: ancManifest, moduleName: 'beta', layout: 'local' }),
    (err) => err instanceof RegistryValidationError && err.code === 'SYMLINK_FORBIDDEN',
  );

  // Poisoned vendored manifest symlink MUST fail closed without falling back to local manifest or legacy lockfile
  const poisonDir = makeTempDir(t, 'aiwf-poison-');
  buildTwoModuleFixture(poisonDir, { layout: 'local' });
  writeFile(poisonDir, LEGACY_LOCKFILE_RELPATH, `${JSON.stringify(buildLegacyLockfile(SHA1_OID), null, 2)}\n`);
  fs.symlinkSync(secretFile.abs, path.join(poisonDir, VENDORED_MANIFEST_RELPATH));
  const poisonRes = listModules({ cwd: poisonDir, verifyFiles: true });
  assert.equal(poisonRes.ok, false);
  assert.ok(poisonRes.problems.some((p) => p.code === 'SYMLINK_FORBIDDEN'));
});

test('demonstrates a compatible one-module patch with unchanged peers and rejects unbumped edits/downgrades', (t) => {
  const dir = makeTempDir(t, 'aiwf-patch-');
  const { manifest: baseline, betaHash } = buildTwoModuleFixture(dir, { layout: 'local' });

  // Patch alpha 1.0.0 -> 1.0.1 while leaving peer beta byte-for-byte unchanged.
  const patchedAlphaCode = '// alpha v1.0.1 patch\nexport const alpha = 1;\n';
  const patchedAlpha = writeFile(dir, 'packages/alpha/index.mjs', patchedAlphaCode);
  const candidate = structuredClone(baseline);
  const alphaEntry = candidate.modules.find((m) => m.name === 'alpha');
  alphaEntry.version = '1.0.1';
  alphaEntry.files[0].sha256 = patchedAlpha.hash;
  writeFile(dir, LOCAL_MANIFEST_RELPATH, `${JSON.stringify(candidate, null, 2)}\n`);

  const diff = compareModuleInventories(baseline, candidate);
  assert.equal(diff.ok, true);
  assert.equal(diff.compatible, true);
  assert.deepEqual(diff.patched, ['alpha']);
  assert.deepEqual(diff.unchanged, ['beta']);
  assert.deepEqual(diff.majorChanged, []);
  assert.deepEqual(diff.downgraded, []);
  assert.deepEqual(diff.removed, []);

  // Verify peer beta digest is untouched and full inventory verifies on disk.
  assert.equal(candidate.modules.find((m) => m.name === 'beta').files[0].sha256, betaHash);
  const verified = listModules({ cwd: dir, layout: 'local', verifyFiles: true });
  assert.equal(verified.ok, true);
  assert.equal(verified.modules.find((m) => m.name === 'alpha').version, '1.0.1');
  assert.equal(verified.modules.find((m) => m.name === 'beta').version, '1.0.0');

  // Content change without version bump fails closed.
  const unbumped = structuredClone(baseline);
  unbumped.modules.find((m) => m.name === 'alpha').files[0].sha256 = patchedAlpha.hash;
  assert.ok(compareModuleInventories(baseline, unbumped).problems.some((p) => p.code === 'HASH_MISMATCH'));

  // Downgrade fails closed.
  const downgraded = compareModuleInventories(candidate, baseline);
  assert.equal(downgraded.ok, false);
  assert.deepEqual(downgraded.downgraded, ['alpha']);

  // Removal fails closed.
  const removed = structuredClone(baseline);
  removed.modules = removed.modules.filter((m) => m.name !== 'beta');
  const removedDiff = compareModuleInventories(baseline, removed);
  assert.equal(removedDiff.ok, false);
  assert.deepEqual(removedDiff.removed, ['beta']);
});

test('keeps legacy v0.1 host installs readable (SHA-1 and SHA-256) and fails closed on invalid lockfiles', (t) => {
  for (const oid of [SHA1_OID, SHA256_OID]) {
    const dir = makeTempDir(t, 'aiwf-legacy-');
    writeFile(dir, LEGACY_LOCKFILE_RELPATH, `${JSON.stringify(buildLegacyLockfile(oid), null, 2)}\n`);
    const before = snapshotTree(dir);
    const res = listModules({ cwd: dir, verifyFiles: true });
    assert.equal(res.ok, true);
    assert.equal(res.compatible, true);
    assert.equal(res.legacy, true);
    assert.equal(res.layout, 'legacy-v0.1');
    assert.equal(res.legacyInfo.managedFileCount, 2);
    assert.deepEqual(snapshotTree(dir), before, 'listModules must be strictly read-only');
  }

  // Unsupported schemaVersion
  const badVerDir = makeTempDir(t);
  const badVerLock = { ...buildLegacyLockfile(SHA256_OID), schemaVersion: 2 };
  writeFile(badVerDir, LEGACY_LOCKFILE_RELPATH, `${JSON.stringify(badVerLock, null, 2)}\n`);
  assert.ok(listModules({ cwd: badVerDir }).problems.some((p) => p.code === 'UNKNOWN_MAJOR_VERSION'));

  // Unsafe managedFiles key
  const badKeyDir = makeTempDir(t);
  const badKeyLock = buildLegacyLockfile(SHA256_OID);
  badKeyLock.managedFiles['../outside.sh'] = { sha256: '3'.repeat(64), executable: true };
  writeFile(badKeyDir, LEGACY_LOCKFILE_RELPATH, `${JSON.stringify(badKeyLock, null, 2)}\n`);
  assert.ok(listModules({ cwd: badKeyDir }).problems.some((p) => p.code === 'PATH_TRAVERSAL'));

  // Malformed JSON
  const badJsonDir = makeTempDir(t);
  writeFile(badJsonDir, LEGACY_LOCKFILE_RELPATH, '{ not-json');
  assert.ok(listModules({ cwd: badJsonDir }).problems.some((p) => p.code === 'LEGACY_LOCKFILE_INVALID'));

  // Empty directory returns layout: none, ok: true with warning
  const emptyDir = makeTempDir(t);
  const emptyRes = listModules({ cwd: emptyDir });
  assert.equal(emptyRes.ok, true);
  assert.equal(emptyRes.layout, 'none');
  assert.equal(emptyRes.present, false);
  assert.equal(emptyRes.warnings.length, 1);
});

test('registry module performs no writes, subprocesses, network calls, or dynamic imports', () => {
  const src = fs.readFileSync(path.join(REPO_ROOT, 'packages/registry/index.mjs'), 'utf8');
  assert.doesNotMatch(src, /node:child_process|node:http|node:https|\bfetch\s*\(/);
  assert.doesNotMatch(src, /writeFile|unlinkSync|mkdirSync|rmSync|renameSync|chmodSync|appendFile/);
  assert.doesNotMatch(src, /\bimport\s*\(|\beval\s*\(|new Function\b/);
  assert.doesNotMatch(src, /\.\.\/(?:core|bin|scripts)\//);
});

test('auto-detect prefers legacy v0.1 lockfile over host packages/ directory ([8-F1]) and accepts pre-release packageVersion ([8-N1])', (t) => {
  const setupHost = () => {
    const dir = makeTempDir(t, 'aiwf-f1-host-');
    writeFile(dir, LEGACY_LOCKFILE_RELPATH, `${JSON.stringify({ ...buildLegacyLockfile(SHA256_OID), packageVersion: '0.1.1-rc.1' }, null, 2)}\n`);
    return dir;
  };

  // 1. Host's own packages/registry/manifest.json with foreign schema.
  const hostManifestDir = setupHost();
  writeFile(hostManifestDir, LOCAL_MANIFEST_RELPATH, JSON.stringify({ name: 'my-registry', version: '3.1.0' }));
  const r1 = listModules({ cwd: hostManifestDir, verifyFiles: true });
  assert.equal(r1.ok, true);
  assert.equal(r1.layout, 'legacy-v0.1');
  assert.equal(r1.legacyInfo.packageVersion, '0.1.1-rc.1');
  // Explicit --layout local still fails closed against the foreign manifest.
  const explicitLocal = listModules({ cwd: hostManifestDir, layout: 'local', verifyFiles: true });
  assert.equal(explicitLocal.ok, false);

  // 2. Host has an ordinary file named packages.
  const hostFileDir = setupHost();
  writeFile(hostFileDir, 'packages', 'plain file');
  const r2 = listModules({ cwd: hostFileDir, verifyFiles: true });
  assert.equal(r2.ok, true);
  assert.equal(r2.layout, 'legacy-v0.1');

  // 3. Host has packages as a symlink to libs.
  const hostPkgLinkDir = setupHost();
  fs.mkdirSync(path.join(hostPkgLinkDir, 'libs'), { recursive: true });
  fs.symlinkSync(path.join(hostPkgLinkDir, 'libs'), path.join(hostPkgLinkDir, 'packages'));
  const r3 = listModules({ cwd: hostPkgLinkDir, verifyFiles: true });
  assert.equal(r3.ok, true);
  assert.equal(r3.layout, 'legacy-v0.1');

  // 4. Host has packages/registry as a symlink to another directory.
  const hostRegLinkDir = setupHost();
  fs.mkdirSync(path.join(hostRegLinkDir, 'packages'), { recursive: true });
  fs.mkdirSync(path.join(hostRegLinkDir, 'other'), { recursive: true });
  fs.symlinkSync(path.join(hostRegLinkDir, 'other'), path.join(hostRegLinkDir, 'packages/registry'));
  const r4 = listModules({ cwd: hostRegLinkDir, verifyFiles: true });
  assert.equal(r4.ok, true);
  assert.equal(r4.layout, 'legacy-v0.1');

  // Empty/whitespace packageVersion still fails closed.
  const emptyVerDir = makeTempDir(t, 'aiwf-n1-empty-');
  writeFile(emptyVerDir, LEGACY_LOCKFILE_RELPATH, `${JSON.stringify({ ...buildLegacyLockfile(SHA256_OID), packageVersion: '   ' }, null, 2)}\n`);
  assert.ok(listModules({ cwd: emptyVerDir }).problems.some((p) => p.code === 'LEGACY_LOCKFILE_INVALID'));
});

test('detects non-adjacent file-vs-directory prefix collisions in both local and vendored layouts ([8-F2])', () => {
  const mkWrap = (modules) => ({
    schema: MODULE_MANIFEST_SCHEMA,
    version: '1.0.0',
    distribution: 'ai-workflow',
    distributionVersion: '0.2.0',
    contractVersion: '1.0.0',
    sourceCommit: null,
    pin: null,
    modules,
  });

  // Case 1 (local): pkg/a, pkg/a-b, pkg/a/c (intervening '-' sorts before '/').
  const localIntervening = mkWrap([
    {
      name: 'one',
      version: '1.0.0',
      contractVersion: '1.0.0',
      description: 'Local intervening collision test',
      entrypoint: 'pkg/a',
      dependencies: [],
      files: [
        { path: 'pkg/a', vendoredPath: 'v/one/a', sha256: '1'.repeat(64) },
        { path: 'pkg/a-b', vendoredPath: 'v/one/ab', sha256: '2'.repeat(64) },
        { path: 'pkg/a/c', vendoredPath: 'v/one/ac', sha256: '3'.repeat(64) },
      ],
    },
  ]);
  assert.ok(inspectModuleManifest(localIntervening).problems.some((p) => p.code === 'DUPLICATE_FILE' && p.message.includes('Local path prefix collision')));

  // Case 2 (local, cross-module): module m owns pkg/a; module n owns pkg/a.mjs and pkg/a/c.
  const localCross = mkWrap([
    {
      name: 'm',
      version: '1.0.0',
      contractVersion: '1.0.0',
      description: 'Module m',
      entrypoint: 'pkg/a',
      dependencies: [],
      files: [{ path: 'pkg/a', vendoredPath: 'v/m/a', sha256: '1'.repeat(64) }],
    },
    {
      name: 'n',
      version: '1.0.0',
      contractVersion: '1.0.0',
      description: 'Module n',
      entrypoint: 'pkg/a.mjs',
      dependencies: [],
      files: [
        { path: 'pkg/a.mjs', vendoredPath: 'v/n/amjs', sha256: '2'.repeat(64) },
        { path: 'pkg/a/c', vendoredPath: 'v/n/ac', sha256: '3'.repeat(64) },
      ],
    },
  ]);
  assert.ok(inspectModuleManifest(localCross).problems.some((p) => p.code === 'DUPLICATE_FILE' && p.message.includes('Local path prefix collision')));

  // Case 3 (vendored): distinct safe local paths, colliding non-adjacent vendored paths with '-'.
  const vendoredIntervening = mkWrap([
    {
      name: 'one',
      version: '1.0.0',
      contractVersion: '1.0.0',
      description: 'Vendored intervening collision test',
      entrypoint: 'l/one/a',
      dependencies: [],
      files: [
        { path: 'l/one/a', vendoredPath: 'v/a', sha256: '1'.repeat(64) },
        { path: 'l/one/ab', vendoredPath: 'v/a-b', sha256: '2'.repeat(64) },
        { path: 'l/one/ac', vendoredPath: 'v/a/c', sha256: '3'.repeat(64) },
      ],
    },
  ]);
  assert.ok(inspectModuleManifest(vendoredIntervening).problems.some((p) => p.code === 'DUPLICATE_FILE' && p.message.includes('Vendored path prefix collision')));

  // Case 4 (vendored, cross-module): distinct local paths, colliding vendored paths with '.'.
  const vendoredCross = mkWrap([
    {
      name: 'm',
      version: '1.0.0',
      contractVersion: '1.0.0',
      description: 'Module m vendored',
      entrypoint: 'l/m/a',
      dependencies: [],
      files: [{ path: 'l/m/a', vendoredPath: 'v/a', sha256: '1'.repeat(64) }],
    },
    {
      name: 'n',
      version: '1.0.0',
      contractVersion: '1.0.0',
      description: 'Module n vendored',
      entrypoint: 'l/n/amjs',
      dependencies: [],
      files: [
        { path: 'l/n/amjs', vendoredPath: 'v/a.mjs', sha256: '2'.repeat(64) },
        { path: 'l/n/ac', vendoredPath: 'v/a/c', sha256: '3'.repeat(64) },
      ],
    },
  ]);
  assert.ok(inspectModuleManifest(vendoredCross).problems.some((p) => p.code === 'DUPLICATE_FILE' && p.message.includes('Vendored path prefix collision')));
});

test('resolveTrustedModuleFile enforces hash verification and exact execute-bit parity directly ([8-F3], [8-N6])', (t) => {
  const dir = makeTempDir(t, 'aiwf-resolver-integrity-');
  const scriptContent = '#!/bin/sh\necho ok\n';
  const script = writeFile(dir, 'packages/tool/run.sh', scriptContent, { executable: true });
  const dataContent = '// data\nexport const x = 1;\n';
  const data = writeFile(dir, 'packages/tool/data.mjs', dataContent, { executable: false });

  const manifest = {
    schema: MODULE_MANIFEST_SCHEMA,
    version: '1.0.0',
    distribution: 'ai-workflow',
    distributionVersion: '0.2.0',
    contractVersion: '1.0.0',
    sourceCommit: null,
    pin: null,
    modules: [
      {
        name: 'tool',
        version: '1.0.0',
        contractVersion: '1.0.0',
        description: 'Tool module for resolver integrity tests.',
        entrypoint: 'packages/tool/run.sh',
        dependencies: [],
        files: [
          { path: 'packages/tool/run.sh', sha256: script.hash, executable: true },
          { path: 'packages/tool/data.mjs', sha256: data.hash, executable: false },
        ],
      },
    ],
  };

  // Baseline valid resolution.
  assert.equal(resolveTrustedModuleFile({ rootDir: dir, manifest, moduleName: 'tool', filePath: 'packages/tool/run.sh' }).verified, true);
  assert.equal(resolveTrustedModuleFile({ rootDir: dir, manifest, moduleName: 'tool', filePath: 'packages/tool/data.mjs' }).verified, true);

  // Missing execute bit on executable: true file -> MODE_MISMATCH.
  fs.chmodSync(script.abs, 0o644);
  assert.throws(
    () => resolveTrustedModuleFile({ rootDir: dir, manifest, moduleName: 'tool', filePath: 'packages/tool/run.sh' }),
    (err) => err instanceof RegistryValidationError && err.code === 'MODE_MISMATCH',
  );
  fs.chmodSync(script.abs, 0o755);

  // Unexpected execute bit on executable: false file -> MODE_MISMATCH in both inventory and resolver ([8-N6]).
  fs.chmodSync(data.abs, 0o755);
  assert.ok(verifyDistributionInventory({ rootDir: dir, manifest, layout: 'local' }).problems.some((p) => p.code === 'MODE_MISMATCH'));
  assert.throws(
    () => resolveTrustedModuleFile({ rootDir: dir, manifest, moduleName: 'tool', filePath: 'packages/tool/data.mjs' }),
    (err) => err instanceof RegistryValidationError && err.code === 'MODE_MISMATCH',
  );
  fs.chmodSync(data.abs, 0o644);

  // Tampered file content -> HASH_MISMATCH directly from resolver.
  fs.writeFileSync(data.abs, '// tampered content\n');
  assert.throws(
    () => resolveTrustedModuleFile({ rootDir: dir, manifest, moduleName: 'tool', filePath: 'packages/tool/data.mjs' }),
    (err) => err instanceof RegistryValidationError && err.code === 'HASH_MISMATCH',
  );

  // Explicit verifyHash: false skips hash check and marks verified: false.
  const unverified = resolveTrustedModuleFile({
    rootDir: dir,
    manifest,
    moduleName: 'tool',
    filePath: 'packages/tool/data.mjs',
    verifyHash: false,
  });
  assert.equal(unverified.verified, false);
});

test('compareModuleInventories detects description changes ([8-N4]) and handles 20,000-module chains without RangeError ([8-N5])', (t) => {
  const dir = makeTempDir(t, 'aiwf-n4-n5-');
  const { manifest: baseline } = buildTwoModuleFixture(dir, { layout: 'local' });

  // Description-only change without version bump fails closed.
  const descUnbumped = structuredClone(baseline);
  descUnbumped.modules.find((m) => m.name === 'alpha').description = 'Updated description.';
  assert.ok(compareModuleInventories(baseline, descUnbumped).problems.some((p) => p.code === 'HASH_MISMATCH'));

  // Description change with patch bump is classified as patched, not unchanged.
  const descBumped = structuredClone(descUnbumped);
  descBumped.modules.find((m) => m.name === 'alpha').version = '1.0.1';
  const bumpedDiff = compareModuleInventories(baseline, descBumped);
  assert.equal(bumpedDiff.ok, true);
  assert.deepEqual(bumpedDiff.patched, ['alpha']);
  assert.deepEqual(bumpedDiff.unchanged, ['beta']);

  // Deep 20,000-module linear dependency chain must not overflow the call stack.
  const count = 20000;
  const chainModules = [];
  for (let i = 0; i < count; i += 1) {
    const name = `m${i}`;
    chainModules.push({
      name,
      version: '1.0.0',
      contractVersion: '1.0.0',
      description: `Chain ${i}`,
      entrypoint: `packages/${name}/index.mjs`,
      dependencies: i > 0 ? [{ name: `m${i - 1}`, contractMajor: 1, minVersion: '1.0.0' }] : [],
      files: [{ path: `packages/${name}/index.mjs`, sha256: 'd'.repeat(64), executable: false }],
    });
  }
  const chainRes = inspectModuleManifest({
    schema: MODULE_MANIFEST_SCHEMA,
    version: '1.0.0',
    distribution: 'ai-workflow',
    distributionVersion: '0.2.0',
    contractVersion: '1.0.0',
    sourceCommit: null,
    pin: null,
    modules: chainModules,
  });
  assert.equal(chainRes.ok, true);
  assert.equal(chainRes.loadOrder.length, count);
  assert.equal(chainRes.loadOrder[0], 'm0');
  assert.equal(chainRes.loadOrder[count - 1], `m${count - 1}`);
});

