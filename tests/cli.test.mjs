import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CLI_PATH = path.join(REPO_ROOT, 'bin', 'cli.mjs');

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function runCli(args, cwd = REPO_ROOT, extraEnv = {}) {
  return spawnSync(process.execPath, [CLI_PATH, ...args], {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, ...extraEnv },
  });
}

function initGitRepo(dir, objectFormat = 'sha1') {
  execFileSync('git', ['init', '-b', 'main', `--object-format=${objectFormat}`, dir], { stdio: 'ignore' });
  execFileSync('git', ['-C', dir, 'config', 'user.name', 'Test User']);
  execFileSync('git', ['-C', dir, 'config', 'user.email', 'test@example.com']);
  fs.writeFileSync(path.join(dir, 'README.md'), '# host\n');
  execFileSync('git', ['-C', dir, 'add', 'README.md']);
  execFileSync('git', ['-C', dir, 'commit', '-m', 'init'], { stdio: 'ignore' });
}

for (const objectFormat of ['sha1', 'sha256']) {
  test(`cli init/sync/doctor/handshake end-to-end on ${objectFormat} host repo`, (t) => {
    const tmpBase = makeTempDir(`aiwf-e2e-${objectFormat}-`);
    t.after(() => fs.rmSync(tmpBase, { recursive: true, force: true }));

    const repoDir = path.join(tmpBase, 'host-app');
    const bareDir = path.join(tmpBase, 'origin.git');
    fs.mkdirSync(repoDir, { recursive: true });
    initGitRepo(repoDir, objectFormat);
    execFileSync('git', ['init', '--bare', '-b', 'main', `--object-format=${objectFormat}`, bareDir], { stdio: 'ignore' });
    execFileSync('git', ['-C', repoDir, 'remote', 'add', 'origin', bareDir]);

    const initRes = runCli(['init', '--cwd', repoDir, '--preset', 'node-ts', '--init-ledgers', '--json']);
    assert.equal(initRes.status, 0, initRes.stderr || initRes.stdout);
    const initJson = JSON.parse(initRes.stdout);
    assert.equal(initJson.ok, true);
    assert.equal(initJson.configPath, '.collab/config.json');
    assert.equal(initJson.includeFactories, false);
    assert.deepEqual(initJson.ledgers.created.sort(), ['plan-ids', 'work-orders']);
    assert.equal(initJson.ledgers.pushHint, 'git push origin plan-ids work-orders');

    // init --init-ledgers must stay local only (never push to origin).
    const remoteHeadsBeforePush = execFileSync('git', ['-C', repoDir, 'ls-remote', '--heads', 'origin'], {
      encoding: 'utf8',
    }).trim();
    assert.equal(remoteHeadsBeforePush, '');

    // Bootstrap commits match handshake.sh integration fixtures (empty tree + canonical subjects).
    const planTipSubject = execFileSync('git', ['-C', repoDir, 'log', '-1', '--format=%s', 'refs/heads/plan-ids'], {
      encoding: 'utf8',
    }).trim();
    const ordersTipSubject = execFileSync('git', ['-C', repoDir, 'log', '-1', '--format=%s', 'refs/heads/work-orders'], {
      encoding: 'utf8',
    }).trim();
    assert.equal(planTipSubject, 'plan-id 0: bootstrap');
    assert.equal(ordersTipSubject, '[ORDER:INIT] bootstrap');
    assert.equal(
      execFileSync('git', ['-C', repoDir, 'ls-tree', '-r', '--name-only', 'refs/heads/plan-ids'], { encoding: 'utf8' }).trim(),
      '',
    );
    assert.equal(
      execFileSync('git', ['-C', repoDir, 'ls-tree', '-r', '--name-only', 'refs/heads/work-orders'], { encoding: 'utf8' }).trim(),
      '',
    );

    const planTipBeforeRerun = execFileSync('git', ['-C', repoDir, 'rev-parse', 'refs/heads/plan-ids'], { encoding: 'utf8' }).trim();
    const ordersTipBeforeRerun = execFileSync('git', ['-C', repoDir, 'rev-parse', 'refs/heads/work-orders'], { encoding: 'utf8' }).trim();
    const agentsBeforeRerun = fs.readFileSync(path.join(repoDir, 'AGENTS.md'), 'utf8');

    // Re-running init --init-ledgers preserves existing ledger tips and files.
    const rerunRes = runCli(['init', '--cwd', repoDir, '--preset', 'node-ts', '--init-ledgers', '--json']);
    assert.equal(rerunRes.status, 0, rerunRes.stderr || rerunRes.stdout);
    const rerunJson = JSON.parse(rerunRes.stdout);
    assert.equal(rerunJson.ok, true);
    assert.deepEqual(rerunJson.ledgers.created, []);
    assert.deepEqual(rerunJson.ledgers.existing.sort(), ['plan-ids', 'work-orders']);
    assert.equal(rerunJson.ledgers.pushHint, null);
    assert.equal(execFileSync('git', ['-C', repoDir, 'rev-parse', 'refs/heads/plan-ids'], { encoding: 'utf8' }).trim(), planTipBeforeRerun);
    assert.equal(execFileSync('git', ['-C', repoDir, 'rev-parse', 'refs/heads/work-orders'], { encoding: 'utf8' }).trim(), ordersTipBeforeRerun);
    assert.equal(fs.readFileSync(path.join(repoDir, 'AGENTS.md'), 'utf8'), agentsBeforeRerun);

    // Verify expected files exist and are ordinary files (no symlinks).
    for (const rel of [
      '.collab/config.json',
      '.collab/config.schema.json',
      '.collab/ai-workflow.lock.json',
      'AGENTS.md',
      'CLAUDE.md',
      'GEMINI.md',
      'docs/work-order-template.md',
      'scripts/collab/handshake.sh',
      'scripts/collab/verify-local-ci.sh',
      'scripts/collab/config-loader.mjs',
      'scripts/collab/contracts/index.mjs',
      'scripts/collab/verification/index.mjs',
      'scripts/collab/handshake/index.mjs',
      'scripts/collab/orders/index.mjs',
      'scripts/collab/sync-agent-skills.mjs',
      'ops/agent-skills/registry.json',
      'ops/agent-skills/core/git-handshake/scripts/handshake.sh',
      'ops/agent-skills/core/decision-agent/references/rules.md',
      '.agents/skills/delivery-flow/SKILL.md',
      '.agents/skills/work-orders/SKILL.md',
      '.agents/skills/git-handshake/scripts/handshake.sh',
      '.claude/skills/git-handshake/scripts/handshake.sh',
    ]) {
      const lst = fs.lstatSync(path.join(repoDir, rel));
      assert.equal(lst.isSymbolicLink(), false, `${rel} must not be a symlink`);
      assert.equal(lst.isFile(), true, `${rel} must be a regular file`);
    }

    // Config has sanitized project name and stripped example-org placeholder.
    const cfg = JSON.parse(fs.readFileSync(path.join(repoDir, '.collab/config.json'), 'utf8'));
    assert.equal(cfg.project.name, 'host-app');
    assert.equal(cfg.project.owner, undefined);
    assert.equal(cfg.project.repo, undefined);
    assert.equal(cfg.features.factories, false);
    assert.equal(cfg.skills.domains.length, 0);

    // Doctor & sync --check pass.
    const docRes = runCli(['doctor', '--cwd', repoDir, '--json']);
    assert.equal(docRes.status, 0, docRes.stdout || docRes.stderr);
    const docJson = JSON.parse(docRes.stdout);
    assert.equal(docJson.ok, true);
    assert.equal(docJson.fails, 0);

    const syncCheck = runCli(['sync', '--cwd', repoDir, '--check']);
    assert.equal(syncCheck.status, 0, syncCheck.stderr || syncCheck.stdout);
    assert.match(syncCheck.stdout, /SYNC_OK/);

    // Vendored sync-agent-skills.mjs --check works directly from host repo root.
    const vendoredSync = spawnSync(process.execPath, ['scripts/collab/sync-agent-skills.mjs', '--check'], {
      cwd: repoDir,
      encoding: 'utf8',
    });
    assert.equal(vendoredSync.status, 0, vendoredSync.stderr || vendoredSync.stdout);
    assert.match(vendoredSync.stdout, /agent skills in sync/);

    // Commit vendored files, push main + ledgers to local bare origin, and run vendored handshake.sh.
    execFileSync('git', ['-C', repoDir, 'add', '.']);
    execFileSync('git', ['-C', repoDir, 'commit', '-m', 'vendor ai-workflow'], { stdio: 'ignore' });
    execFileSync('git', ['-C', repoDir, 'push', '-u', 'origin', 'main', 'plan-ids', 'work-orders'], { stdio: 'ignore' });
    execFileSync('git', ['-C', repoDir, 'fetch', 'origin'], { stdio: 'ignore' });

    const hsPath = '.agents/skills/git-handshake/scripts/handshake.sh';
    const hsEnv = { ...process.env, HS_AGENT: 'claude' };

    const peek = spawnSync('sh', [hsPath, 'order-peek', 'builder', 'claude'], {
      cwd: repoDir,
      encoding: 'utf8',
      env: hsEnv,
    });
    assert.equal(peek.status, 0, `${peek.stdout}\n${peek.stderr}`);
    assert.match(peek.stdout, /QUEUE_EMPTY/);

    // Claim sequential IDs 1 and 2, repeat first title and get 1.
    const claim1 = spawnSync('sh', [hsPath, 'claim-id', 'First bootstrapped order'], {
      cwd: repoDir,
      encoding: 'utf8',
      env: hsEnv,
    });
    assert.equal(claim1.status, 0, `${claim1.stdout}\n${claim1.stderr}`);
    assert.match(claim1.stdout, /^=== PLAN_ID: 1 ===$/m);

    const claim2 = spawnSync('sh', [hsPath, 'claim-id', 'Second bootstrapped order'], {
      cwd: repoDir,
      encoding: 'utf8',
      env: hsEnv,
    });
    assert.equal(claim2.status, 0, `${claim2.stdout}\n${claim2.stderr}`);
    assert.match(claim2.stdout, /^=== PLAN_ID: 2 ===$/m);

    const claim1Repeat = spawnSync('sh', [hsPath, 'claim-id', 'First bootstrapped order'], {
      cwd: repoDir,
      encoding: 'utf8',
      env: hsEnv,
    });
    assert.equal(claim1Repeat.status, 0, `${claim1Repeat.stdout}\n${claim1Repeat.stderr}`);
    assert.match(claim1Repeat.stdout, /^=== PLAN_ID: 1 ===$/m);

    // Post and list order 1.
    const orderFile = path.join(tmpBase, 'order-1.md');
    fs.writeFileSync(orderFile, [
      'ID: 1',
      'TITLE: First bootstrapped order',
      'PRIORITY: P1',
      'BRANCH: feat/plan-1-first',
      'BASE: main',
      'WORKFLOW: CROSS',
      'RISK: R1',
      'COMPLEXITY: L2',
      'MERGE_POLICY: AUTO_AFTER_PASS',
      'BUILDER_MODEL: STANDARD',
      'REVIEWER_MODEL: STANDARD',
      'WRITE_SCOPE: src/server/content/example.mjs',
      'MERGE_CLASS: APPROVED_IMPL',
      'REVERSIBLE: YES',
      'DECISION_BASIS: DEC-001 bootstrap verification',
      'DEPLOY: NO',
      '',
      '## Builder',
      '- Add example content module.',
      '',
      '## Reviewer',
      '- Verify scope and tests.',
      '',
    ].join('\n'));

    const post = spawnSync('sh', [hsPath, 'order-post', orderFile], {
      cwd: repoDir,
      encoding: 'utf8',
      env: hsEnv,
    });
    assert.equal(post.status, 0, `${post.stdout}\n${post.stderr}`);
    assert.match(post.stdout, /=== ORDER_POSTED: 1 \(feat\/plan-1-first\) ===/);

    const list = spawnSync('sh', [hsPath, 'order-list'], {
      cwd: repoDir,
      encoding: 'utf8',
      env: hsEnv,
    });
    assert.equal(list.status, 0, `${list.stdout}\n${list.stderr}`);
    assert.match(list.stdout, /feat\/plan-1-first/);

    // Verify idempotent title lookup, order-post, order-list, and local-only init against valid origin ledgers from a second clean clone.
    const secondClone = path.join(tmpBase, 'second-clone');
    execFileSync('git', ['clone', bareDir, secondClone], { stdio: 'ignore' });
    execFileSync('git', ['-C', secondClone, 'config', 'user.name', 'Second Clone']);
    execFileSync('git', ['-C', secondClone, 'config', 'user.email', 'second@example.com']);

    // init --init-ledgers in the second clone must recognize valid origin/* ledgers without creating divergent local roots.
    const secondInit = runCli(['init', '--cwd', secondClone, '--preset', 'node-ts', '--init-ledgers', '--json']);
    assert.equal(secondInit.status, 0, secondInit.stderr || secondInit.stdout);
    const secondInitJson = JSON.parse(secondInit.stdout);
    assert.equal(secondInitJson.ok, true);
    assert.deepEqual(secondInitJson.ledgers.created, []);
    assert.deepEqual(secondInitJson.ledgers.existing.sort(), ['origin/plan-ids', 'origin/work-orders']);
    assert.equal(secondInitJson.ledgers.pushHint, null);
    assert.equal(spawnSync('git', ['-C', secondClone, 'show-ref', '--verify', '--quiet', 'refs/heads/plan-ids']).status, 1);
    assert.equal(spawnSync('git', ['-C', secondClone, 'show-ref', '--verify', '--quiet', 'refs/heads/work-orders']).status, 1);
    const secondDoc = runCli(['doctor', '--cwd', secondClone, '--json']);
    assert.equal(secondDoc.status, 0, secondDoc.stdout || secondDoc.stderr);
    assert.equal(JSON.parse(secondDoc.stdout).checks.find((c) => c.id === 'git.repo').status, 'pass');

    const secondClaim = spawnSync('sh', [hsPath, 'claim-id', 'First bootstrapped order'], {
      cwd: secondClone,
      encoding: 'utf8',
      env: hsEnv,
    });
    assert.equal(secondClaim.status, 0, `${secondClaim.stdout}\n${secondClaim.stderr}`);
    assert.match(secondClaim.stdout, /^=== PLAN_ID: 1 ===$/m);
    const secondList = spawnSync('sh', [hsPath, 'order-list'], {
      cwd: secondClone,
      encoding: 'utf8',
      env: hsEnv,
    });
    assert.equal(secondList.status, 0, `${secondList.stdout}\n${secondList.stderr}`);
    assert.match(secondList.stdout, /feat\/plan-1-first/);

    const secondNewClaim = spawnSync('sh', [hsPath, 'claim-id', 'Second clone order'], {
      cwd: secondClone,
      encoding: 'utf8',
      env: hsEnv,
    });
    assert.equal(secondNewClaim.status, 0, `${secondNewClaim.stdout}\n${secondNewClaim.stderr}`);
    assert.match(secondNewClaim.stdout, /^=== PLAN_ID: 3 ===$/m);
    const order3File = path.join(tmpBase, 'order-3.md');
    fs.writeFileSync(order3File, [
      'ID: 3',
      'TITLE: Second clone order',
      'PRIORITY: P1',
      'BRANCH: feat/plan-3-second-clone',
      'BASE: main',
      'WORKFLOW: CROSS',
      'RISK: R1',
      'COMPLEXITY: L2',
      'MERGE_POLICY: AUTO_AFTER_PASS',
      'BUILDER_MODEL: STANDARD',
      'REVIEWER_MODEL: STANDARD',
      'WRITE_SCOPE: src/server/content/second.mjs',
      'MERGE_CLASS: APPROVED_IMPL',
      'REVERSIBLE: YES',
      'DECISION_BASIS: DEC-002 second clone verification',
      'DEPLOY: NO',
      '',
      '## Builder',
      '- Add second clone content module.',
      '',
      '## Reviewer',
      '- Verify scope and tests.',
      '',
    ].join('\n'));
    const secondPost = spawnSync('sh', [hsPath, 'order-post', order3File], {
      cwd: secondClone,
      encoding: 'utf8',
      env: hsEnv,
    });
    assert.equal(secondPost.status, 0, `${secondPost.stdout}\n${secondPost.stderr}`);
    assert.match(secondPost.stdout, /=== ORDER_POSTED: 3 \(feat\/plan-3-second-clone\) ===/);
    const firstListAfterSecondPost = spawnSync('sh', [hsPath, 'order-list'], {
      cwd: repoDir,
      encoding: 'utf8',
      env: hsEnv,
    });
    assert.equal(firstListAfterSecondPost.status, 0, `${firstListAfterSecondPost.stdout}\n${firstListAfterSecondPost.stderr}`);
    assert.match(firstListAfterSecondPost.stdout, /feat\/plan-3-second-clone/);

    // Re-running init after claims/orders advances local refs must still preserve valid tips.
    execFileSync('git', ['-C', repoDir, 'fetch', 'origin', '+refs/heads/plan-ids:refs/heads/plan-ids', '+refs/heads/work-orders:refs/heads/work-orders'], { stdio: 'ignore' });
    const advancedPlanTip = execFileSync('git', ['-C', repoDir, 'rev-parse', 'refs/heads/plan-ids'], { encoding: 'utf8' }).trim();
    const advancedOrdersTip = execFileSync('git', ['-C', repoDir, 'rev-parse', 'refs/heads/work-orders'], { encoding: 'utf8' }).trim();
    const rerunAfterPost = runCli(['init', '--cwd', repoDir, '--preset', 'node-ts', '--init-ledgers', '--json']);
    assert.equal(rerunAfterPost.status, 0, rerunAfterPost.stderr || rerunAfterPost.stdout);
    assert.equal(execFileSync('git', ['-C', repoDir, 'rev-parse', 'refs/heads/plan-ids'], { encoding: 'utf8' }).trim(), advancedPlanTip);
    assert.equal(execFileSync('git', ['-C', repoDir, 'rev-parse', 'refs/heads/work-orders'], { encoding: 'utf8' }).trim(), advancedOrdersTip);
  });

  test(`cli init, doctor, and claim-id reject malformed ledgers without resetting on ${objectFormat}`, (t) => {
    const tmpBase = makeTempDir(`aiwf-bad-ledger-${objectFormat}-`);
    t.after(() => fs.rmSync(tmpBase, { recursive: true, force: true }));

    const repoDir = path.join(tmpBase, 'host-bad');
    const bareDir = path.join(tmpBase, 'origin.git');
    fs.mkdirSync(repoDir, { recursive: true });
    initGitRepo(repoDir, objectFormat);
    execFileSync('git', ['init', '--bare', '-b', 'main', `--object-format=${objectFormat}`, bareDir], { stdio: 'ignore' });
    execFileSync('git', ['-C', repoDir, 'remote', 'add', 'origin', bareDir]);

    // Seed malformed legacy v0.1.0 plan-ids ledger locally.
    const emptyTree = execFileSync('git', ['-C', repoDir, 'mktree'], { input: '', encoding: 'utf8' }).trim();
    const badPlanCommit = execFileSync(
      'git',
      ['-C', repoDir, 'commit-tree', emptyTree, '-m', 'Initialize plan-ids ledger'],
      { encoding: 'utf8' },
    ).trim();
    execFileSync('git', ['-C', repoDir, 'update-ref', 'refs/heads/plan-ids', badPlanCommit]);
    const readmeBefore = fs.readFileSync(path.join(repoDir, 'README.md'), 'utf8');

    // Plain-text init rejection must not print "Initialized ai-workflow".
    const badInitText = runCli(['init', '--cwd', repoDir, '--preset', 'node-ts', '--init-ledgers']);
    assert.equal(badInitText.status, 1);
    assert.doesNotMatch(badInitText.stdout, /^Initialized ai-workflow/m);
    assert.match(badInitText.stderr, /Initialization rejected/);

    // init --init-ledgers rejects malformed plan-ids without writing files, resetting plan-ids, or creating work-orders.
    const badInit = runCli(['init', '--cwd', repoDir, '--preset', 'node-ts', '--init-ledgers', '--json']);
    assert.equal(badInit.status, 1);
    const badInitJson = JSON.parse(badInit.stdout);
    assert.equal(badInitJson.ok, false);
    assert.match(badInitJson.problems.join('\n'), /Malformed plan-ids ledger ref "plan-ids"/);
    assert.deepEqual(badInitJson.ledgers.created, []);
    assert.equal(execFileSync('git', ['-C', repoDir, 'rev-parse', 'refs/heads/plan-ids'], { encoding: 'utf8' }).trim(), badPlanCommit);
    assert.equal(spawnSync('git', ['-C', repoDir, 'show-ref', '--verify', '--quiet', 'refs/heads/work-orders']).status, 1);
    assert.equal(fs.existsSync(path.join(repoDir, '.collab/config.json')), false);
    assert.equal(fs.readFileSync(path.join(repoDir, 'README.md'), 'utf8'), readmeBefore);

    // Initialize files without --init-ledgers, then verify doctor and claim-id both fail closed non-destructively.
    const filesInit = runCli(['init', '--cwd', repoDir, '--preset', 'node-ts', '--json']);
    assert.equal(filesInit.status, 0, filesInit.stderr || filesInit.stdout);

    const docBadPlan = runCli(['doctor', '--cwd', repoDir, '--json']);
    assert.equal(docBadPlan.status, 1);
    const docBadPlanJson = JSON.parse(docBadPlan.stdout);
    const gitCheck = docBadPlanJson.checks.find((c) => c.id === 'git.repo');
    assert.equal(gitCheck.status, 'fail');
    assert.match(gitCheck.details.join('\n'), /Initialize plan-ids ledger/);
    assert.equal(execFileSync('git', ['-C', repoDir, 'rev-parse', 'refs/heads/plan-ids'], { encoding: 'utf8' }).trim(), badPlanCommit);

    // Also verify malformed work-orders is rejected without resetting.
    const badOrdersCommit = execFileSync(
      'git',
      ['-C', repoDir, 'commit-tree', emptyTree, '-m', 'Initialize work-orders ledger'],
      { encoding: 'utf8' },
    ).trim();
    execFileSync('git', ['-C', repoDir, 'update-ref', 'refs/heads/work-orders', badOrdersCommit]);
    const badBothInit = runCli(['init', '--cwd', repoDir, '--preset', 'node-ts', '--init-ledgers', '--json']);
    assert.equal(badBothInit.status, 1);
    const badBothJson = JSON.parse(badBothInit.stdout);
    assert.match(badBothJson.problems.join('\n'), /Malformed plan-ids ledger ref/);
    assert.match(badBothJson.problems.join('\n'), /Malformed work-orders ledger ref/);
    assert.equal(execFileSync('git', ['-C', repoDir, 'rev-parse', 'refs/heads/plan-ids'], { encoding: 'utf8' }).trim(), badPlanCommit);
    assert.equal(execFileSync('git', ['-C', repoDir, 'rev-parse', 'refs/heads/work-orders'], { encoding: 'utf8' }).trim(), badOrdersCommit);

    // Push malformed ledgers to temporary bare origin and verify both claim-id and a fresh clone's init/doctor reject without resetting.
    execFileSync('git', ['-C', repoDir, 'add', '.']);
    execFileSync('git', ['-C', repoDir, 'commit', '-m', 'vendor ai-workflow'], { stdio: 'ignore' });
    execFileSync('git', ['-C', repoDir, 'push', '-u', 'origin', 'main', 'plan-ids', 'work-orders'], { stdio: 'ignore' });
    const badClaim = spawnSync('sh', ['.agents/skills/git-handshake/scripts/handshake.sh', 'claim-id', 'Should fail'], {
      cwd: repoDir,
      encoding: 'utf8',
      env: { ...process.env, HS_AGENT: 'claude' },
    });
    assert.equal(badClaim.status, 1);
    assert.match(`${badClaim.stdout}\n${badClaim.stderr}`, /PLAN_ID_LEDGER_CORRUPT/);
    const remotePlanAfter = execFileSync('git', ['-C', bareDir, 'rev-parse', 'refs/heads/plan-ids'], { encoding: 'utf8' }).trim();
    assert.equal(remotePlanAfter, badPlanCommit);

    const badRemoteClone = path.join(tmpBase, 'clone-bad-origin');
    execFileSync('git', ['clone', bareDir, badRemoteClone], { stdio: 'ignore' });
    // Verify init --init-ledgers rejects malformed origin/* ledgers in a clone with no local ledger branches.
    const badOriginInit = runCli(['init', '--cwd', badRemoteClone, '--preset', 'node-ts', '--init-ledgers', '--json']);
    assert.equal(badOriginInit.status, 1);
    const badOriginInitJson = JSON.parse(badOriginInit.stdout);
    assert.equal(badOriginInitJson.ok, false);
    assert.deepEqual(badOriginInitJson.wrote, []);
    assert.deepEqual(badOriginInitJson.ledgers.created, []);
    assert.equal(badOriginInitJson.ledgers.pushHint, null);
    assert.match(badOriginInitJson.problems.join('\n'), /origin\/plan-ids/);
    assert.match(badOriginInitJson.problems.join('\n'), /origin\/work-orders/);
    assert.equal(spawnSync('git', ['-C', badRemoteClone, 'show-ref', '--verify', '--quiet', 'refs/heads/plan-ids']).status, 1);
    assert.equal(spawnSync('git', ['-C', badRemoteClone, 'show-ref', '--verify', '--quiet', 'refs/heads/work-orders']).status, 1);

    const badOriginDoc = runCli(['doctor', '--cwd', badRemoteClone, '--json']);
    assert.equal(badOriginDoc.status, 1);
    const badOriginGit = JSON.parse(badOriginDoc.stdout).checks.find((c) => c.id === 'git.repo');
    assert.equal(badOriginGit.status, 'fail');
    assert.match(badOriginGit.details.join('\n'), /origin\/plan-ids/);
    assert.match(badOriginGit.details.join('\n'), /origin\/work-orders/);
  });

  for (const [branch, subject] of [
    ['plan-ids', 'plan-id 41: real'],
    ['work-orders', '[ORDER:NEW] 41 real'],
  ]) {
    test(`cli init and doctor reject dangling ${branch} ref without overwriting on ${objectFormat}`, (t) => {
      const tmpBase = makeTempDir(`aiwf-dangling-${branch}-${objectFormat}-`);
      t.after(() => fs.rmSync(tmpBase, { recursive: true, force: true }));

      const repoDir = path.join(tmpBase, 'host-dangling');
      fs.mkdirSync(repoDir, { recursive: true });
      initGitRepo(repoDir, objectFormat);

      const emptyTree = execFileSync('git', ['-C', repoDir, 'mktree'], { input: '', encoding: 'utf8' }).trim();
      const tipOid = execFileSync(
        'git',
        ['-C', repoDir, 'commit-tree', emptyTree, '-m', subject],
        { encoding: 'utf8' },
      ).trim();
      execFileSync('git', ['-C', repoDir, 'update-ref', `refs/heads/${branch}`, tipOid]);

      // Remove only the tip commit's loose object file so the ref stays intact and dangling.
      const looseObj = path.join(repoDir, '.git', 'objects', tipOid.slice(0, 2), tipOid.slice(2));
      fs.chmodSync(looseObj, 0o644);
      fs.unlinkSync(looseObj);

      const refFile = path.join(repoDir, '.git', 'refs', 'heads', branch);
      const rawRefBefore = fs.readFileSync(refFile, 'utf8').trim();
      assert.equal(rawRefBefore, tipOid);
      const otherBranch = branch === 'plan-ids' ? 'work-orders' : 'plan-ids';

      const badInit = runCli(['init', '--cwd', repoDir, '--preset', 'node-ts', '--init-ledgers', '--json']);
      assert.equal(badInit.status, 1);
      const badInitJson = JSON.parse(badInit.stdout);
      assert.equal(badInitJson.ok, false);
      assert.deepEqual(badInitJson.wrote, []);
      assert.deepEqual(badInitJson.ledgers.created, []);
      assert.match(badInitJson.problems.join('\n'), new RegExp(`Malformed ${branch} ledger ref "${branch}"`));
      assert.equal(fs.readFileSync(refFile, 'utf8').trim(), rawRefBefore);
      assert.equal(fs.existsSync(path.join(repoDir, '.collab/config.json')), false);
      assert.equal(spawnSync('git', ['-C', repoDir, 'show-ref', '--verify', '--quiet', `refs/heads/${otherBranch}`]).status, 1);

      const filesInit = runCli(['init', '--cwd', repoDir, '--preset', 'node-ts', '--json']);
      assert.equal(filesInit.status, 0, filesInit.stderr || filesInit.stdout);

      const docRes = runCli(['doctor', '--cwd', repoDir, '--json']);
      assert.equal(docRes.status, 1);
      const gitCheck = JSON.parse(docRes.stdout).checks.find((c) => c.id === 'git.repo');
      assert.equal(gitCheck.status, 'fail');
      assert.match(gitCheck.details.join('\n'), new RegExp(branch));
      assert.equal(fs.readFileSync(refFile, 'utf8').trim(), rawRefBefore);
    });
  }
}

test('cli init --with-factories --config-path workflow.config.json', (t) => {
  const repoDir = makeTempDir('aiwf-factories-');
  t.after(() => fs.rmSync(repoDir, { recursive: true, force: true }));
  initGitRepo(repoDir, 'sha1');

  const initRes = runCli([
    'init',
    '--cwd', repoDir,
    '--preset', 'minimal',
    '--config-path', 'workflow.config.json',
    '--with-factories',
  ]);
  assert.equal(initRes.status, 0, initRes.stderr || initRes.stdout);
  assert.equal(fs.existsSync(path.join(repoDir, 'workflow.config.json')), true);
  assert.equal(fs.existsSync(path.join(repoDir, '.collab/config.json')), false);

  const wfCfg = JSON.parse(fs.readFileSync(path.join(repoDir, 'workflow.config.json'), 'utf8'));
  assert.equal(wfCfg.$schema, './.collab/config.schema.json');
  assert.equal(wfCfg.features.factories, true);

  for (const execRel of [
    'ops/agent-skills/factories/review-factory/scripts/scan.sh',
    'ops/agent-skills/factories/review-factory/scripts/watch.sh',
    '.agents/skills/review-factory/scripts/scan.sh',
    '.claude/skills/review-factory/scripts/watch.sh',
  ]) {
    const st = fs.lstatSync(path.join(repoDir, execRel));
    assert.equal(st.isSymbolicLink(), false);
    assert.notEqual(st.mode & 0o111, 0, `${execRel} must be executable`);
  }

  assert.equal(fs.existsSync(path.join(repoDir, '.claude/skills/builder-factory/SKILL.md')), true);
  assert.equal(fs.existsSync(path.join(repoDir, '.agents/skills/builder-factory/SKILL.md')), true);

  const docRes = runCli(['doctor', '--cwd', repoDir, '--json']);
  assert.equal(docRes.status, 0, docRes.stdout || docRes.stderr);
  assert.equal(JSON.parse(docRes.stdout).ok, true);
});

test('cli preserves user-owned config, templates, rules.md, and custom domain skills', (t) => {
  const repoDir = makeTempDir('aiwf-preserve-');
  t.after(() => fs.rmSync(repoDir, { recursive: true, force: true }));
  initGitRepo(repoDir, 'sha1');

  const customCfg = {
    schemaVersion: 1,
    project: { name: 'custom-host', timezone: 'UTC' },
    paths: { protected: ['infra/prod/**'] },
    skills: {
      sourceRoot: 'ops/agent-skills',
      generatedTargets: ['.agents/skills', '.claude/skills'],
      forbidRepoSymlinks: true,
      domains: [{ name: 'custom-guard', match: '^src/', path: 'ops/agent-skills/domains/custom-guard' }],
    },
  };
  fs.mkdirSync(path.join(repoDir, '.collab'), { recursive: true });
  fs.writeFileSync(path.join(repoDir, '.collab/config.json'), JSON.stringify(customCfg, null, 2));
  fs.writeFileSync(path.join(repoDir, 'AGENTS.md'), '# Custom Host AGENTS\n');
  fs.mkdirSync(path.join(repoDir, 'ops/agent-skills/core/decision-agent/references'), { recursive: true });
  fs.writeFileSync(path.join(repoDir, 'ops/agent-skills/core/decision-agent/references/rules.md'), '# Custom Rules\n');
  fs.mkdirSync(path.join(repoDir, 'ops/agent-skills/domains/custom-guard'), { recursive: true });
  fs.writeFileSync(
    path.join(repoDir, 'ops/agent-skills/domains/custom-guard/SKILL.md'),
    '---\nname: custom-guard\ndescription: Custom domain guardrail\n---\n\n# Custom Guard\n',
  );
  fs.writeFileSync(
    path.join(repoDir, 'ops/agent-skills/registry.json'),
    JSON.stringify({
      schemaVersion: 1,
      singleSourceRoot: 'ops/agent-skills',
      generatedTargets: ['.agents/skills', '.claude/skills'],
      skills: [
        {
          name: 'custom-guard',
          group: 'domains',
          source: 'ops/agent-skills/domains/custom-guard',
          manualOnly: false,
          mirrorTargets: ['.agents/skills/custom-guard', '.claude/skills/custom-guard'],
          pointerTargets: [],
        },
      ],
    }, null, 2),
  );

  const initRes = runCli(['init', '--cwd', repoDir]);
  assert.equal(initRes.status, 0, initRes.stderr || initRes.stdout);

  const syncRes = runCli(['sync', '--cwd', repoDir]);
  assert.equal(syncRes.status, 0, syncRes.stderr || syncRes.stdout);

  // User-owned files remain untouched.
  assert.equal(JSON.parse(fs.readFileSync(path.join(repoDir, '.collab/config.json'), 'utf8')).project.name, 'custom-host');
  assert.equal(fs.readFileSync(path.join(repoDir, 'AGENTS.md'), 'utf8'), '# Custom Host AGENTS\n');
  assert.equal(fs.readFileSync(path.join(repoDir, 'ops/agent-skills/core/decision-agent/references/rules.md'), 'utf8'), '# Custom Rules\n');
  assert.equal(fs.existsSync(path.join(repoDir, '.agents/skills/custom-guard/SKILL.md')), true);
  assert.equal(fs.existsSync(path.join(repoDir, '.claude/skills/custom-guard/SKILL.md')), true);

  assert.equal(runCli(['doctor', '--cwd', repoDir]).status, 0);
  assert.equal(runCli(['sync', '--cwd', repoDir, '--check']).status, 0);
});

test('cli sync --pin HEAD records resolved 64-hex commit SHA from ai-workflow repo', (t) => {
  const repoDir = makeTempDir('aiwf-pin-');
  t.after(() => fs.rmSync(repoDir, { recursive: true, force: true }));
  initGitRepo(repoDir, 'sha1');

  const syncRes = runCli(['sync', '--cwd', repoDir, '--source', REPO_ROOT, '--pin', 'HEAD', '--json']);
  assert.equal(syncRes.status, 0, syncRes.stderr || syncRes.stdout);
  const expectedSha = execFileSync('git', ['-C', REPO_ROOT, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  const lock = JSON.parse(fs.readFileSync(path.join(repoDir, '.collab/ai-workflow.lock.json'), 'utf8'));
  assert.equal(lock.pin, 'HEAD');
  assert.equal(lock.sourceCommit, expectedSha);
  assert.match(lock.sourceCommit, /^[0-9a-f]{64}$/);
});

test('cli doctor and sync --check detect drift, mode loss, symlinks, and invalid config', (t) => {
  const repoDir = makeTempDir('aiwf-doctor-fail-');
  t.after(() => fs.rmSync(repoDir, { recursive: true, force: true }));
  initGitRepo(repoDir, 'sha1');

  assert.equal(runCli(['init', '--cwd', repoDir]).status, 0);

  // 1. Content drift -> sync --check & doctor fail, sync repairs.
  const hsPath = path.join(repoDir, 'scripts/collab/handshake.sh');
  fs.appendFileSync(hsPath, '\n# drifted\n');
  assert.equal(runCli(['sync', '--cwd', repoDir, '--check']).status, 1);
  let doc = JSON.parse(runCli(['doctor', '--cwd', repoDir, '--json']).stdout);
  assert.equal(doc.checks.find((c) => c.id === 'lockfile.integrity').status, 'fail');

  assert.equal(runCli(['sync', '--cwd', repoDir]).status, 0);
  assert.equal(runCli(['sync', '--cwd', repoDir, '--check']).status, 0);

  // 2. Executable bit loss -> doctor fails executables.bits.
  fs.chmodSync(hsPath, 0o644);
  doc = JSON.parse(runCli(['doctor', '--cwd', repoDir, '--json']).stdout);
  assert.equal(doc.checks.find((c) => c.id === 'executables.bits').status, 'fail');
  fs.chmodSync(hsPath, 0o755);

  // 3. Symlink injection -> doctor fails symlinks.none and skills.sync.
  const badLink = path.join(repoDir, '.agents/skills/bad-link');
  fs.symlinkSync(path.join(repoDir, 'README.md'), badLink);
  doc = JSON.parse(runCli(['doctor', '--cwd', repoDir, '--json']).stdout);
  assert.equal(doc.checks.find((c) => c.id === 'symlinks.none').status, 'fail');
  assert.equal(doc.checks.find((c) => c.id === 'skills.sync').status, 'fail');
  fs.unlinkSync(badLink);

  // 4. Invalid JSON config -> doctor fails config.valid.
  fs.writeFileSync(path.join(repoDir, '.collab/config.json'), '{broken json');
  const badDocRes = runCli(['doctor', '--cwd', repoDir, '--json']);
  assert.equal(badDocRes.status, 1);
  doc = JSON.parse(badDocRes.stdout);
  assert.equal(doc.checks.find((c) => c.id === 'config.valid').status, 'fail');
});

function snapshotTree(rootDir) {
  const out = {};
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir).sort()) {
      if (entry === '.git') continue;
      const full = path.join(dir, entry);
      const rel = path.relative(rootDir, full).split(path.sep).join('/');
      const lst = fs.lstatSync(full);
      if (lst.isSymbolicLink()) {
        out[rel] = { type: 'symlink', target: fs.readlinkSync(full) };
      } else if (lst.isDirectory()) {
        out[rel] = { type: 'dir' };
        walk(full);
      } else if (lst.isFile()) {
        out[rel] = {
          type: 'file',
          size: lst.size,
          mode: lst.mode & 0o777,
          mtimeMs: lst.mtimeMs,
          content: fs.readFileSync(full, 'base64'),
        };
      }
    }
  };
  walk(rootDir);
  return out;
}

function makePinnedSourceFixture(tmpBase, objectFormat = 'sha1') {
  const srcDir = path.join(tmpBase, `src-${objectFormat}`);
  fs.cpSync(REPO_ROOT, srcDir, {
    recursive: true,
    filter: (p) => path.basename(p) !== '.git',
  });
  execFileSync('git', ['init', '-b', 'main', `--object-format=${objectFormat}`, srcDir], { stdio: 'ignore' });
  execFileSync('git', ['-C', srcDir, 'config', 'user.name', 'Source Fixture']);
  execFileSync('git', ['-C', srcDir, 'config', 'user.email', 'source@example.com']);
  const pkgPath = path.join(srcDir, 'package.json');
  const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
  pkg.version = '0.1.0';
  fs.writeFileSync(pkgPath, `${JSON.stringify(pkg, null, 2)}\n`);
  execFileSync('git', ['-C', srcDir, 'add', '.']);
  execFileSync('git', ['-C', srcDir, 'commit', '-m', 'release v0.1.0'], { stdio: 'ignore' });
  execFileSync('git', ['-C', srcDir, 'tag', 'v0.1.0']);
  const commitV1 = execFileSync('git', ['-C', srcDir, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();

  pkg.version = '0.1.1';
  fs.writeFileSync(pkgPath, `${JSON.stringify(pkg, null, 2)}\n`);
  fs.appendFileSync(path.join(srcDir, 'core', 'order-priority.mjs'), '\n// v0.1.1 release note\n');
  execFileSync('git', ['-C', srcDir, 'add', 'package.json', 'core/order-priority.mjs']);
  execFileSync('git', ['-C', srcDir, 'commit', '-m', 'release v0.1.1'], { stdio: 'ignore' });
  execFileSync('git', ['-C', srcDir, 'tag', 'v0.1.1']);
  const commitV2 = execFileSync('git', ['-C', srcDir, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();

  return { srcDir, commitV1, commitV2 };
}

for (const objectFormat of ['sha1', 'sha256']) {
  test(`cli sync --check enforces complete lockfile inventory, schema, and read-only checks on ${objectFormat}`, (t) => {
    const tmpBase = makeTempDir(`aiwf-lock-strict-${objectFormat}-`);
    t.after(() => fs.rmSync(tmpBase, { recursive: true, force: true }));

    const { srcDir, commitV1 } = makePinnedSourceFixture(tmpBase, objectFormat);
    const repoDir = path.join(tmpBase, 'host');
    fs.mkdirSync(repoDir, { recursive: true });
    initGitRepo(repoDir, objectFormat);

    const initRes = runCli(['init', '--cwd', repoDir, '--source', srcDir, '--pin', 'v0.1.0', '--json']);
    assert.equal(initRes.status, 0, initRes.stderr || initRes.stdout);

    const lockPath = path.join(repoDir, '.collab/ai-workflow.lock.json');
    const originalLockText = fs.readFileSync(lockPath, 'utf8');
    const originalLock = JSON.parse(originalLockText);
    assert.equal(originalLock.pin, 'v0.1.0');
    assert.equal(originalLock.sourceCommit, commitV1);

    // Intact matching pin passes and writes nothing.
    const beforeSnap = snapshotTree(repoDir);
    const okCheck = runCli(['sync', '--cwd', repoDir, '--source', srcDir, '--pin', 'v0.1.0', '--check']);
    assert.equal(okCheck.status, 0, okCheck.stderr || okCheck.stdout);
    assert.match(okCheck.stdout, /^SYNC_OK$/m);
    assert.deepEqual(snapshotTree(repoDir), beforeSnap);

    const writeLock = (mutator) => {
      const next = structuredClone(originalLock);
      mutator(next);
      fs.writeFileSync(lockPath, `${JSON.stringify(next, null, 2)}\n`);
    };
    const restoreLock = () => fs.writeFileSync(lockPath, originalLockText);

    // 1. Remove scripts/collab/verify-local-ci.sh and its lock entry.
    const verifyScriptPath = path.join(repoDir, 'scripts/collab/verify-local-ci.sh');
    const verifyScriptBuf = fs.readFileSync(verifyScriptPath);
    fs.unlinkSync(verifyScriptPath);
    writeLock((l) => { delete l.managedFiles['scripts/collab/verify-local-ci.sh']; });
    const missingMandRes = runCli(['sync', '--cwd', repoDir, '--source', srcDir, '--pin', 'v0.1.0', '--check', '--json']);
    assert.equal(missingMandRes.status, 1);
    const missingMandJson = JSON.parse(missingMandRes.stdout);
    assert.match(missingMandJson.integrityProblems.join('\n'), /Missing mandatory managed file entry in lockfile: scripts\/collab\/verify-local-ci\.sh/);
    assert.match(missingMandJson.integrityProblems.join('\n'), /also missing on disk/);
    assert.equal(missingMandJson.versionMismatches.length, 0);
    const missingMandDoc = JSON.parse(runCli(['doctor', '--cwd', repoDir, '--json']).stdout);
    assert.equal(missingMandDoc.checks.find((c) => c.id === 'lockfile.integrity').status, 'fail');
    fs.writeFileSync(verifyScriptPath, verifyScriptBuf);
    fs.chmodSync(verifyScriptPath, 0o755);
    restoreLock();

    for (const relMod of ['scripts/collab/verification/index.mjs', 'scripts/collab/handshake/index.mjs', 'scripts/collab/orders/index.mjs', 'scripts/collab/contracts/index.mjs']) {
      const modPath = path.join(repoDir, relMod);
      const modBuf = fs.readFileSync(modPath);
      fs.unlinkSync(modPath);
      writeLock((l) => { delete l.managedFiles[relMod]; });
      const missingModRes = runCli(['sync', '--cwd', repoDir, '--source', srcDir, '--pin', 'v0.1.0', '--check', '--json']);
      assert.equal(missingModRes.status, 1, relMod);
      const missingModJson = JSON.parse(missingModRes.stdout);
      assert.match(missingModJson.integrityProblems.join('\n'), new RegExp(`Missing mandatory managed file entry in lockfile: ${relMod.replaceAll('/', '\\/').replaceAll('.', '\\.')}`));
      fs.writeFileSync(modPath, modBuf);
      fs.chmodSync(modPath, 0o644);
      restoreLock();
    }

    // 2. Empty managedFiles map.
    writeLock((l) => { l.managedFiles = {}; });
    const emptyMapRes = runCli(['sync', '--cwd', repoDir, '--source', srcDir, '--pin', 'v0.1.0', '--check', '--json']);
    assert.equal(emptyMapRes.status, 1);
    assert.match(JSON.parse(emptyMapRes.stdout).schemaProblems.join('\n'), /managedFiles map is empty/);
    restoreLock();

    // 3. Absent / invalid sha256 digest.
    writeLock((l) => { delete l.managedFiles['scripts/collab/handshake.sh'].sha256; });
    const noDigestRes = runCli(['sync', '--cwd', repoDir, '--source', srcDir, '--pin', 'v0.1.0', '--check', '--json']);
    assert.equal(noDigestRes.status, 1);
    assert.match(JSON.parse(noDigestRes.stdout).integrityProblems.join('\n'), /Missing or invalid sha256 digest.*scripts\/collab\/handshake\.sh/);
    writeLock((l) => { l.managedFiles['scripts/collab/handshake.sh'].sha256 = 'A'.repeat(64); });
    const upperDigestRes = runCli(['sync', '--cwd', repoDir, '--source', srcDir, '--pin', 'v0.1.0', '--check', '--json']);
    assert.equal(upperDigestRes.status, 1);
    assert.match(JSON.parse(upperDigestRes.stdout).integrityProblems.join('\n'), /Missing or invalid sha256 digest.*scripts\/collab\/handshake\.sh/);
    writeLock((l) => { l.managedFiles['scripts/collab/handshake.sh'].sha256 = 'a'.repeat(40); });
    const shortDigestRes = runCli(['sync', '--cwd', repoDir, '--source', srcDir, '--pin', 'v0.1.0', '--check', '--json']);
    assert.equal(shortDigestRes.status, 1);
    assert.match(JSON.parse(shortDigestRes.stdout).integrityProblems.join('\n'), /Missing or invalid sha256 digest.*scripts\/collab\/handshake\.sh/);
    restoreLock();

    // 4. Malformed executable mode flag.
    for (const badExec of ['0755', 0o755, null, undefined]) {
      writeLock((l) => {
        if (badExec === undefined) delete l.managedFiles['scripts/collab/handshake.sh'].executable;
        else l.managedFiles['scripts/collab/handshake.sh'].executable = badExec;
      });
      const badExecRes = runCli(['sync', '--cwd', repoDir, '--source', srcDir, '--pin', 'v0.1.0', '--check', '--json']);
      assert.equal(badExecRes.status, 1);
      assert.match(JSON.parse(badExecRes.stdout).integrityProblems.join('\n'), /Missing or malformed executable flag.*scripts\/collab\/handshake\.sh/);
    }
    restoreLock();

    // 5. Unexpected managed entry.
    writeLock((l) => {
      l.managedFiles['README.md'] = { sha256: '0'.repeat(64), executable: false };
    });
    const unexpectedRes = runCli(['sync', '--cwd', repoDir, '--source', srcDir, '--pin', 'v0.1.0', '--check', '--json']);
    assert.equal(unexpectedRes.status, 1);
    assert.match(JSON.parse(unexpectedRes.stdout).integrityProblems.join('\n'), /Unexpected managed file entry in lockfile: README\.md/);
    restoreLock();

    // 6. Missing non-mandatory skill entry from lockfile.
    writeLock((l) => { delete l.managedFiles['ops/agent-skills/core/work-orders/SKILL.md']; });
    const missingSkillRes = runCli(['sync', '--cwd', repoDir, '--source', srcDir, '--pin', 'v0.1.0', '--check', '--json']);
    assert.equal(missingSkillRes.status, 1);
    assert.match(JSON.parse(missingSkillRes.stdout).integrityProblems.join('\n'), /Missing expected managed file entry in lockfile: ops\/agent-skills\/core\/work-orders\/SKILL\.md/);
    restoreLock();

    // 7. Tampered file AND matching tampered lockfile digest rejected against selected source.
    const orderPrioPath = path.join(repoDir, 'scripts/collab/order-priority.mjs');
    const origOrderPrio = fs.readFileSync(orderPrioPath);
    const tamperedBuf = Buffer.concat([origOrderPrio, Buffer.from('\n// tampered\n')]);
    fs.writeFileSync(orderPrioPath, tamperedBuf);
    const cryptoHash = execFileSync(process.execPath, [
      '-e',
      `const fs=require('fs'),c=require('crypto');process.stdout.write(c.createHash('sha256').update(fs.readFileSync(process.argv[1])).digest('hex'));`,
      orderPrioPath,
    ], { encoding: 'utf8' });
    writeLock((l) => { l.managedFiles['scripts/collab/order-priority.mjs'].sha256 = cryptoHash; });
    const tamperedLockRes = runCli(['sync', '--cwd', repoDir, '--source', srcDir, '--pin', 'v0.1.0', '--check', '--json']);
    assert.equal(tamperedLockRes.status, 1);
    assert.match(JSON.parse(tamperedLockRes.stdout).integrityProblems.join('\n'), /Lockfile digest mismatch against selected source: scripts\/collab\/order-priority\.mjs/);
    fs.writeFileSync(orderPrioPath, origOrderPrio);
    restoreLock();

    // 8. Unsafe / non-normalized path, unknown lockfile field, and invalid entry field.
    writeLock((l) => {
      l.extraField = true;
      l.managedFiles['scripts/collab/../collab/handshake.sh'] = { sha256: '0'.repeat(64), executable: true };
      l.managedFiles['scripts/collab/handshake.sh'].mode = '0755';
    });
    const schemaRes = runCli(['sync', '--cwd', repoDir, '--source', srcDir, '--pin', 'v0.1.0', '--check', '--json']);
    assert.equal(schemaRes.status, 1);
    const schemaJson = JSON.parse(schemaRes.stdout);
    assert.match(schemaJson.schemaProblems.join('\n'), /Unexpected lockfile field: extraField/);
    assert.match(schemaJson.integrityProblems.join('\n'), /Unsafe path in lockfile: scripts\/collab\/\.\.\/collab\/handshake\.sh/);
    assert.match(schemaJson.integrityProblems.join('\n'), /Unexpected field "mode" in lockfile entry for scripts\/collab\/handshake\.sh/);
    restoreLock();
  });
}

test('cli sync --check distinguishes version/pin mismatches from corruption, preserves user-owned rules, and rejects parent symlinks', (t) => {
  const tmpBase = makeTempDir('aiwf-lock-versions-');
  t.after(() => fs.rmSync(tmpBase, { recursive: true, force: true }));

  const { srcDir } = makePinnedSourceFixture(tmpBase, 'sha1');
  const repoDir = path.join(tmpBase, 'host');
  fs.mkdirSync(repoDir, { recursive: true });
  initGitRepo(repoDir, 'sha1');

  assert.equal(runCli(['init', '--cwd', repoDir, '--source', srcDir, '--pin', 'v0.1.0']).status, 0);

  // 1. Modified user-owned rules.md stays outside managed drift checks.
  const rulesPath = path.join(repoDir, 'ops/agent-skills/core/decision-agent/references/rules.md');
  const customRules = '# Custom Host Rules\n\nOwner policy override.\n';
  fs.writeFileSync(rulesPath, customRules);
  // Without re-syncing mirrors, lockfile must still never report managed drift on rules.md.
  const unsyncedRulesCheck = runCli(['sync', '--cwd', repoDir, '--source', srcDir, '--pin', 'v0.1.0', '--check', '--json']);
  assert.equal(unsyncedRulesCheck.status, 1);
  assert.doesNotMatch(
    JSON.parse(unsyncedRulesCheck.stdout).integrityProblems.join('\n'),
    /Content drift detected: ops\/agent-skills\/core\/decision-agent\/references\/rules\.md/,
  );
  // After sync, custom rules are preserved and sync --check passes.
  assert.equal(runCli(['sync', '--cwd', repoDir, '--source', srcDir, '--pin', 'v0.1.0']).status, 0);
  assert.equal(fs.readFileSync(rulesPath, 'utf8'), customRules);
  assert.equal(runCli(['sync', '--cwd', repoDir, '--source', srcDir, '--pin', 'v0.1.0', '--check']).status, 0);

  // Injecting user-owned rules.md into managedFiles must fail.
  const lockPath = path.join(repoDir, '.collab/ai-workflow.lock.json');
  const lockText = fs.readFileSync(lockPath, 'utf8');
  const lockWithUserOwned = JSON.parse(lockText);
  lockWithUserOwned.managedFiles['ops/agent-skills/core/decision-agent/references/rules.md'] = {
    sha256: '0'.repeat(64),
    executable: false,
  };
  fs.writeFileSync(lockPath, `${JSON.stringify(lockWithUserOwned, null, 2)}\n`);
  const userOwnedInManaged = runCli(['sync', '--cwd', repoDir, '--source', srcDir, '--pin', 'v0.1.0', '--check', '--json']);
  assert.equal(userOwnedInManaged.status, 1);
  assert.match(JSON.parse(userOwnedInManaged.stdout).integrityProblems.join('\n'), /User-owned file must not appear in lockfile managedFiles/);
  fs.writeFileSync(lockPath, lockText);

  // 2. Different pinned release (v0.1.1 vs locked v0.1.0) reports versionMismatches separately from corruption.
  const diffPinJsonRes = runCli(['sync', '--cwd', repoDir, '--source', srcDir, '--pin', 'v0.1.1', '--check', '--json']);
  assert.equal(diffPinJsonRes.status, 1);
  const diffPinJson = JSON.parse(diffPinJsonRes.stdout);
  assert.equal(diffPinJson.schemaProblems.length, 0);
  assert.equal(diffPinJson.integrityProblems.length, 0);
  assert.match(diffPinJson.versionMismatches.join('\n'), /Version mismatch.*0\.1\.0.*0\.1\.1/);
  assert.match(diffPinJson.versionMismatches.join('\n'), /Source commit mismatch/);
  assert.match(diffPinJson.versionMismatches.join('\n'), /Pin mismatch.*v0\.1\.0.*v0\.1\.1/);
  assert.match(diffPinJson.versionMismatches.join('\n'), /1 changed managed file/);

  const diffPinText = runCli(['sync', '--cwd', repoDir, '--source', srcDir, '--pin', 'v0.1.1', '--check']);
  assert.equal(diffPinText.status, 1);
  assert.match(diffPinText.stderr, /^VERSION_MISMATCH:/m);
  assert.doesNotMatch(diffPinText.stderr, /^DRIFT:/m);

  // [3-F1] Unpinned sync --check against a pinned lockfile resolves the recorded pin (even when source HEAD is ahead).
  const unpinnedRes = runCli(['sync', '--cwd', repoDir, '--source', srcDir, '--check', '--json']);
  assert.equal(unpinnedRes.status, 0, unpinnedRes.stderr || unpinnedRes.stdout);
  const unpinnedJson = JSON.parse(unpinnedRes.stdout);
  assert.equal(unpinnedJson.ok, true);
  assert.equal(unpinnedJson.pin, 'v0.1.0');

  // Same-commit check using raw commit SHA instead of tag keeps strict entry checks without "0 changed" noise ([3-N1]).
  const commitV1 = JSON.parse(fs.readFileSync(lockPath, 'utf8')).sourceCommit;
  const sameCommitShaRes = runCli(['sync', '--cwd', repoDir, '--source', srcDir, '--pin', commitV1, '--check', '--json']);
  assert.equal(sameCommitShaRes.status, 1);
  const sameCommitShaJson = JSON.parse(sameCommitShaRes.stdout);
  assert.equal(sameCommitShaJson.integrityProblems.length, 0);
  assert.match(sameCommitShaJson.versionMismatches.join('\n'), /Pin mismatch/);
  assert.doesNotMatch(sameCommitShaJson.versionMismatches.join('\n'), /0 added, 0 removed, 0 changed/);

  // Real disk corruption combined with different pin reports BOTH DRIFT and VERSION_MISMATCH.
  const hsPath = path.join(repoDir, 'scripts/collab/handshake.sh');
  const origHs = fs.readFileSync(hsPath);
  fs.appendFileSync(hsPath, '\n# real corruption\n');
  const bothRes = runCli(['sync', '--cwd', repoDir, '--source', srcDir, '--pin', 'v0.1.1', '--check']);
  assert.equal(bothRes.status, 1);
  assert.match(bothRes.stderr, /^DRIFT: Content drift detected: scripts\/collab\/handshake\.sh$/m);
  assert.match(bothRes.stderr, /^VERSION_MISMATCH:/m);

  // Corrupted file on unpinned check against pinned host still fails with DRIFT.
  const unpinnedCorrupt = runCli(['sync', '--cwd', repoDir, '--source', srcDir, '--check']);
  assert.equal(unpinnedCorrupt.status, 1);
  assert.match(unpinnedCorrupt.stderr, /^DRIFT: Content drift detected: scripts\/collab\/handshake\.sh$/m);
  assert.doesNotMatch(unpinnedCorrupt.stderr, /^VERSION_MISMATCH:/m);

  // Unresolvable recorded pin reports VERSION_MISMATCH (and still reports DRIFT when disk is corrupted).
  const badPinLock = JSON.parse(lockText);
  badPinLock.pin = 'v9.9.9-missing';
  fs.writeFileSync(lockPath, `${JSON.stringify(badPinLock, null, 2)}\n`);
  const badPinCorrupt = runCli(['sync', '--cwd', repoDir, '--source', srcDir, '--check']);
  assert.equal(badPinCorrupt.status, 1);
  assert.match(badPinCorrupt.stderr, /^VERSION_MISMATCH: Pin mismatch:/m);
  assert.match(badPinCorrupt.stderr, /^DRIFT: Content drift detected: scripts\/collab\/handshake\.sh$/m);
  fs.writeFileSync(hsPath, origHs);
  fs.chmodSync(hsPath, 0o755);
  const badPinClean = runCli(['sync', '--cwd', repoDir, '--source', srcDir, '--check', '--json']);
  assert.equal(badPinClean.status, 1);
  const badPinCleanJson = JSON.parse(badPinClean.stdout);
  assert.equal(badPinCleanJson.integrityProblems.length, 0);
  assert.match(badPinCleanJson.versionMismatches.join('\n'), /Pin mismatch:.*v9\.9\.9-missing/);
  fs.writeFileSync(lockPath, lockText);

  // Unpinned check with source HEAD at the pinned commit also passes.
  execFileSync('git', ['-C', srcDir, 'checkout', '-q', 'v0.1.0']);
  const atPinRes = runCli(['sync', '--cwd', repoDir, '--source', srcDir, '--check']);
  assert.equal(atPinRes.status, 0, atPinRes.stderr || atPinRes.stdout);
  assert.match(atPinRes.stdout, /^SYNC_OK$/m);
  execFileSync('git', ['-C', srcDir, 'checkout', '-q', 'main']);

  // Factory selection mismatch is rejected explicitly.
  const factoryMismatch = runCli(['sync', '--cwd', repoDir, '--source', srcDir, '--pin', 'v0.1.0', '--with-factories', '--check', '--json']);
  assert.equal(factoryMismatch.status, 1);
  assert.match(JSON.parse(factoryMismatch.stdout).integrityProblems.join('\n'), /Factory selection mismatch/);

  // 3. Parent symlink on scripts/collab is rejected by both sync --check and doctor.
  const scriptsCollabDir = path.join(repoDir, 'scripts/collab');
  const movedCollabDir = path.join(tmpBase, 'moved-collab');
  fs.renameSync(scriptsCollabDir, movedCollabDir);
  fs.symlinkSync(movedCollabDir, scriptsCollabDir, 'dir');
  const parentLinkSync = runCli(['sync', '--cwd', repoDir, '--source', srcDir, '--pin', 'v0.1.0', '--check', '--json']);
  assert.equal(parentLinkSync.status, 1);
  assert.match(JSON.parse(parentLinkSync.stdout).integrityProblems.join('\n'), /parent directory is a symlink.*scripts\/collab/);
  const parentLinkDoc = JSON.parse(runCli(['doctor', '--cwd', repoDir, '--json']).stdout);
  assert.equal(parentLinkDoc.checks.find((c) => c.id === 'lockfile.integrity').status, 'fail');
  fs.unlinkSync(scriptsCollabDir);
  fs.renameSync(movedCollabDir, scriptsCollabDir);

  // 4. Parent symlink on .collab (containing lockfile) is rejected by both sync --check and doctor.
  const collabDir = path.join(repoDir, '.collab');
  const movedDotCollab = path.join(tmpBase, 'moved-dot-collab');
  fs.renameSync(collabDir, movedDotCollab);
  fs.symlinkSync(movedDotCollab, collabDir, 'dir');
  const lockParentLinkSync = runCli(['sync', '--cwd', repoDir, '--source', srcDir, '--pin', 'v0.1.0', '--check', '--json']);
  assert.equal(lockParentLinkSync.status, 1);
  assert.match(JSON.parse(lockParentLinkSync.stdout).schemaProblems.join('\n'), /Lockfile path or parent directory is a symlink.*\.collab/);
  const lockParentLinkDoc = JSON.parse(runCli(['doctor', '--cwd', repoDir, '--json']).stdout);
  assert.equal(lockParentLinkDoc.checks.find((c) => c.id === 'lockfile.integrity').status, 'fail');
  fs.unlinkSync(collabDir);
  fs.renameSync(movedDotCollab, collabDir);

  // Restored layout passes again.
  assert.equal(runCli(['sync', '--cwd', repoDir, '--source', srcDir, '--pin', 'v0.1.0', '--check']).status, 0);
});

test('cli copied into host node_modules without .git stays green after host commits ([3-F2])', (t) => {
  const tmpBase = makeTempDir('aiwf-node-modules-');
  t.after(() => fs.rmSync(tmpBase, { recursive: true, force: true }));

  const hostDir = path.join(tmpBase, 'host');
  fs.mkdirSync(hostDir, { recursive: true });
  initGitRepo(hostDir, 'sha1');
  fs.writeFileSync(path.join(hostDir, '.gitignore'), 'node_modules/\n');
  execFileSync('git', ['-C', hostDir, 'add', '.gitignore']);
  execFileSync('git', ['-C', hostDir, 'commit', '-m', 'ignore node_modules'], { stdio: 'ignore' });

  const pkgDir = path.join(hostDir, 'node_modules', 'ai-workflow');
  fs.cpSync(REPO_ROOT, pkgDir, {
    recursive: true,
    filter: (p) => path.basename(p) !== '.git',
  });
  const pkgCli = path.join(pkgDir, 'bin', 'cli.mjs');
  const runPkgCli = (args) => spawnSync(process.execPath, [pkgCli, ...args], {
    cwd: hostDir,
    encoding: 'utf8',
    env: process.env,
  });

  const initRes = runPkgCli(['init', '--cwd', hostDir, '--json']);
  assert.equal(initRes.status, 0, initRes.stderr || initRes.stdout);
  const lockPath = path.join(hostDir, '.collab/ai-workflow.lock.json');
  const lock = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
  assert.equal(lock.sourceCommit, null);

  execFileSync('git', ['-C', hostDir, 'add', '.']);
  execFileSync('git', ['-C', hostDir, 'commit', '-m', 'vendor workflow'], { stdio: 'ignore' });

  const checkAfterCommit = runPkgCli(['sync', '--cwd', hostDir, '--check']);
  assert.equal(checkAfterCommit.status, 0, checkAfterCommit.stderr || checkAfterCommit.stdout);
  assert.match(checkAfterCommit.stdout, /^SYNC_OK$/m);

  // Baseline v0.1.0 lockfile that accidentally recorded an older host HEAD must still pass.
  const olderHostHead = execFileSync('git', ['-C', hostDir, 'rev-parse', 'HEAD~1'], { encoding: 'utf8' }).trim();
  lock.sourceCommit = olderHostHead;
  fs.writeFileSync(lockPath, `${JSON.stringify(lock, null, 2)}\n`);
  const checkLegacyLock = runPkgCli(['sync', '--cwd', hostDir, '--check']);
  assert.equal(checkLegacyLock.status, 0, checkLegacyLock.stderr || checkLegacyLock.stdout);
  assert.match(checkLegacyLock.stdout, /^SYNC_OK$/m);
});

test('cli rejects stripped factory inventory ([3-F3]) and normalizes sourceRoot in doctor ([3-F4])', (t) => {
  const tmpBase = makeTempDir('aiwf-factory-root-');
  t.after(() => fs.rmSync(tmpBase, { recursive: true, force: true }));

  const hostDir = path.join(tmpBase, 'host');
  fs.mkdirSync(hostDir, { recursive: true });
  initGitRepo(hostDir, 'sha1');

  assert.equal(runCli(['init', '--cwd', hostDir, '--with-factories']).status, 0);
  const lockPath = path.join(hostDir, '.collab/ai-workflow.lock.json');
  const origLockText = fs.readFileSync(lockPath, 'utf8');
  const strippedLock = JSON.parse(origLockText);
  strippedLock.includeFactories = false;
  for (const key of Object.keys(strippedLock.managedFiles)) {
    if (key.includes('/factories/')) delete strippedLock.managedFiles[key];
  }
  fs.writeFileSync(lockPath, `${JSON.stringify(strippedLock, null, 2)}\n`);
  for (const rel of [
    'ops/agent-skills/factories/review-factory/scripts/scan.sh',
    '.agents/skills/review-factory/scripts/scan.sh',
    '.claude/skills/review-factory/scripts/scan.sh',
  ]) {
    fs.appendFileSync(path.join(hostDir, rel), '\n# modified unguarded script\n');
  }
  const strippedSync = runCli(['sync', '--cwd', hostDir, '--check', '--json']);
  assert.equal(strippedSync.status, 1);
  assert.match(JSON.parse(strippedSync.stdout).integrityProblems.join('\n'), /Factory inventory mismatch/);
  const strippedDoc = JSON.parse(runCli(['doctor', '--cwd', hostDir, '--json']).stdout);
  assert.equal(strippedDoc.checks.find((c) => c.id === 'lockfile.integrity').status, 'fail');
  assert.match(strippedDoc.checks.find((c) => c.id === 'lockfile.integrity').details.join('\n'), /Factory inventory mismatch/);

  // Valid flag-over-config: config features.factories=false with sync --with-factories passes both commands.
  const flagHost = path.join(tmpBase, 'flag-host');
  fs.mkdirSync(flagHost, { recursive: true });
  initGitRepo(flagHost, 'sha1');
  assert.equal(runCli(['init', '--cwd', flagHost]).status, 0);
  assert.equal(runCli(['sync', '--cwd', flagHost, '--with-factories']).status, 0);
  assert.equal(runCli(['sync', '--cwd', flagHost, '--check']).status, 0);
  assert.equal(runCli(['doctor', '--cwd', flagHost]).status, 0);

  // [3-F4] doctor and sync --check agree for non-normalized but safe skills.sourceRoot spellings.
  for (const spelling of ['./ops/agent-skills', 'ops//agent-skills']) {
    const cfgPath = path.join(flagHost, '.collab/config.json');
    const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
    cfg.skills = { ...(cfg.skills || {}), sourceRoot: spelling };
    fs.writeFileSync(cfgPath, `${JSON.stringify(cfg, null, 2)}\n`);
    assert.equal(runCli(['sync', '--cwd', flagHost]).status, 0);
    const syncCheck = runCli(['sync', '--cwd', flagHost, '--check']);
    assert.equal(syncCheck.status, 0, syncCheck.stderr || syncCheck.stdout);
    const docCheck = runCli(['doctor', '--cwd', flagHost, '--json']);
    assert.equal(docCheck.status, 0, docCheck.stdout || docCheck.stderr);
    assert.equal(JSON.parse(docCheck.stdout).checks.find((c) => c.id === 'lockfile.integrity').status, 'pass');
  }
});

test('cli supports pinned tracked subdirectory sources and rejects pinned ignored node_modules copy ([3-F5])', (t) => {
  const tmpBase = makeTempDir('aiwf-subdir-pin-');
  t.after(() => fs.rmSync(tmpBase, { recursive: true, force: true }));

  const monoDir = path.join(tmpBase, 'mono');
  fs.mkdirSync(monoDir, { recursive: true });
  initGitRepo(monoDir, 'sha1');
  const subDir = path.join(monoDir, 'tools', 'aw');
  fs.cpSync(REPO_ROOT, subDir, {
    recursive: true,
    filter: (p) => path.basename(p) !== '.git',
  });
  execFileSync('git', ['-C', monoDir, 'add', '.']);
  execFileSync('git', ['-C', monoDir, 'commit', '-m', 'add aw under tools/aw'], { stdio: 'ignore' });
  execFileSync('git', ['-C', monoDir, 'tag', 'rel1']);

  const hostDir = path.join(tmpBase, 'host');
  fs.mkdirSync(hostDir, { recursive: true });
  initGitRepo(hostDir, 'sha1');

  assert.equal(runCli(['init', '--cwd', hostDir, '--source', subDir, '--pin', 'rel1']).status, 0);
  assert.equal(runCli(['sync', '--cwd', hostDir, '--source', subDir, '--pin', 'rel1']).status, 0);
  assert.equal(runCli(['sync', '--cwd', hostDir, '--source', subDir, '--pin', 'rel1', '--check']).status, 0);

  // Unrelated commit in monorepo does not break plain sync --check against the pinned tracked subdir.
  fs.writeFileSync(path.join(monoDir, 'OTHER.md'), '# unrelated\n');
  execFileSync('git', ['-C', monoDir, 'add', 'OTHER.md']);
  execFileSync('git', ['-C', monoDir, 'commit', '-m', 'unrelated change'], { stdio: 'ignore' });
  const plainCheck = runCli(['sync', '--cwd', hostDir, '--source', subDir, '--check']);
  assert.equal(plainCheck.status, 0, plainCheck.stderr || plainCheck.stdout);
  assert.match(plainCheck.stdout, /^SYNC_OK$/m);

  // Ignored node_modules copy with a pinned lockfile must report VERSION_MISMATCH (package.json not in commit).
  const nmHost = path.join(tmpBase, 'nm-host');
  fs.mkdirSync(nmHost, { recursive: true });
  initGitRepo(nmHost, 'sha1');
  fs.writeFileSync(path.join(nmHost, '.gitignore'), 'node_modules/\n');
  execFileSync('git', ['-C', nmHost, 'add', '.gitignore']);
  execFileSync('git', ['-C', nmHost, 'commit', '-m', 'ignore node_modules'], { stdio: 'ignore' });
  const nmPkg = path.join(nmHost, 'node_modules', 'ai-workflow');
  fs.cpSync(REPO_ROOT, nmPkg, {
    recursive: true,
    filter: (p) => path.basename(p) !== '.git',
  });
  const nmCli = path.join(nmPkg, 'bin', 'cli.mjs');
  const runNmCli = (args) => spawnSync(process.execPath, [nmCli, ...args], { cwd: nmHost, encoding: 'utf8' });
  assert.equal(runNmCli(['init', '--cwd', nmHost]).status, 0);
  const nmLockPath = path.join(nmHost, '.collab/ai-workflow.lock.json');
  const nmLock = JSON.parse(fs.readFileSync(nmLockPath, 'utf8'));
  nmLock.pin = 'HEAD';
  nmLock.sourceCommit = execFileSync('git', ['-C', nmHost, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  fs.writeFileSync(nmLockPath, `${JSON.stringify(nmLock, null, 2)}\n`);
  const nmPinnedCheck = runNmCli(['sync', '--cwd', nmHost, '--check', '--json']);
  assert.equal(nmPinnedCheck.status, 1);
  const nmPinnedJson = JSON.parse(nmPinnedCheck.stdout);
  assert.match(nmPinnedJson.versionMismatches.join('\n'), /Pin mismatch:.*package\.json not found/);
});

test('cli allows custom host skills under factories/ ([3-F6]) while still rejecting stripped managed factories', (t) => {
  const tmpBase = makeTempDir('aiwf-custom-factory-');
  t.after(() => fs.rmSync(tmpBase, { recursive: true, force: true }));

  const hostDir = path.join(tmpBase, 'host');
  fs.mkdirSync(hostDir, { recursive: true });
  initGitRepo(hostDir, 'sha1');
  assert.equal(runCli(['init', '--cwd', hostDir]).status, 0);

  const customDir = path.join(hostDir, 'ops/agent-skills/factories/my-factory');
  fs.mkdirSync(customDir, { recursive: true });
  fs.writeFileSync(
    path.join(customDir, 'SKILL.md'),
    '---\nname: my-factory\ndescription: Custom host factory skill\n---\n\n# My Factory\n',
  );
  const regPath = path.join(hostDir, 'ops/agent-skills/registry.json');
  for (const group of ['factories', 'custom']) {
    const reg = JSON.parse(fs.readFileSync(regPath, 'utf8'));
    reg.skills = reg.skills.filter((s) => s.name !== 'my-factory');
    reg.skills.push({
      name: 'my-factory',
      group,
      source: 'ops/agent-skills/factories/my-factory',
      manualOnly: false,
      mirrorTargets: ['.agents/skills/my-factory', '.claude/skills/my-factory'],
      pointerTargets: [],
    });
    fs.writeFileSync(regPath, `${JSON.stringify(reg, null, 2)}\n`);
    assert.equal(runCli(['sync', '--cwd', hostDir]).status, 0);
    const sc = runCli(['sync', '--cwd', hostDir, '--check']);
    assert.equal(sc.status, 0, sc.stderr || sc.stdout);
    const dc = runCli(['doctor', '--cwd', hostDir]);
    assert.equal(dc.status, 0, dc.stdout || dc.stderr);
  }

  // Stripping managed factory entries while custom my-factory is also present must still fail both commands.
  assert.equal(runCli(['sync', '--cwd', hostDir, '--with-factories']).status, 0);
  const lockPath = path.join(hostDir, '.collab/ai-workflow.lock.json');
  const lock = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
  lock.includeFactories = false;
  for (const key of Object.keys(lock.managedFiles)) {
    if (key.includes('/factories/')) delete lock.managedFiles[key];
  }
  fs.writeFileSync(lockPath, `${JSON.stringify(lock, null, 2)}\n`);
  const strippedSync = runCli(['sync', '--cwd', hostDir, '--check', '--json']);
  assert.equal(strippedSync.status, 1);
  assert.match(JSON.parse(strippedSync.stdout).integrityProblems.join('\n'), /Factory inventory mismatch/);
  const strippedDoc = JSON.parse(runCli(['doctor', '--cwd', hostDir, '--json']).stdout);
  assert.equal(strippedDoc.checks.find((c) => c.id === 'lockfile.integrity').status, 'fail');
});

test('cli sync --check ignores enclosing GIT_DIR hook env vars for both unpinned and pinned sources ([3-F7])', (t) => {
  const tmpBase = makeTempDir('aiwf-git-dir-env-');
  t.after(() => fs.rmSync(tmpBase, { recursive: true, force: true }));

  const hostDir = path.join(tmpBase, 'host');
  fs.mkdirSync(hostDir, { recursive: true });
  initGitRepo(hostDir, 'sha1');
  const hookEnv = {
    GIT_DIR: path.join(hostDir, '.git'),
    GIT_WORK_TREE: hostDir,
  };

  assert.equal(runCli(['init', '--cwd', hostDir, '--source', REPO_ROOT]).status, 0);
  const unpinnedCheck = runCli(['sync', '--cwd', hostDir, '--source', REPO_ROOT, '--check'], REPO_ROOT, hookEnv);
  assert.equal(unpinnedCheck.status, 0, unpinnedCheck.stderr || unpinnedCheck.stdout);
  assert.match(unpinnedCheck.stdout, /^SYNC_OK$/m);

  const pinnedHost = path.join(tmpBase, 'pinned-host');
  fs.mkdirSync(pinnedHost, { recursive: true });
  initGitRepo(pinnedHost, 'sha1');
  const pinnedHookEnv = {
    GIT_DIR: path.join(pinnedHost, '.git'),
    GIT_WORK_TREE: pinnedHost,
  };
  assert.equal(runCli(['init', '--cwd', pinnedHost, '--source', REPO_ROOT, '--pin', 'HEAD']).status, 0);
  const pinnedCheck = runCli(['sync', '--cwd', pinnedHost, '--source', REPO_ROOT, '--check'], REPO_ROOT, pinnedHookEnv);
  assert.equal(pinnedCheck.status, 0, pinnedCheck.stderr || pinnedCheck.stdout);
  assert.match(pinnedCheck.stdout, /^SYNC_OK$/m);
});

for (const objectFormat of ['sha1', 'sha256']) {
  test(`cli init --with-factories, sync --no-factories, check, re-enable, and check round-trip on ${objectFormat}`, (t) => {
    const tmpBase = makeTempDir(`aiwf-factory-rt-${objectFormat}-`);
    t.after(() => fs.rmSync(tmpBase, { recursive: true, force: true }));

    const hostDir = path.join(tmpBase, 'host');
    fs.mkdirSync(hostDir, { recursive: true });
    initGitRepo(hostDir, objectFormat);

    // 1. init --with-factories
    assert.equal(runCli(['init', '--cwd', hostDir, '--with-factories']).status, 0);
    assert.equal(runCli(['sync', '--cwd', hostDir, '--check']).status, 0);
    assert.equal(runCli(['doctor', '--cwd', hostDir]).status, 0);
    const factoryPaths = [
      'ops/agent-skills/factories/builder-factory/SKILL.md',
      'ops/agent-skills/factories/review-factory/SKILL.md',
      'ops/agent-skills/factories/review-factory/scripts/scan.sh',
      '.agents/skills/builder-factory/SKILL.md',
      '.agents/skills/review-factory/scripts/scan.sh',
      '.claude/skills/builder-factory/SKILL.md',
      '.claude/skills/review-factory/scripts/scan.sh',
    ];
    for (const rel of factoryPaths) assert.equal(fs.existsSync(path.join(hostDir, rel)), true, rel);

    // 2. sync --no-factories removes managed factories from source, both mirrors, registry, and lock.
    const disableRes = runCli(['sync', '--cwd', hostDir, '--no-factories', '--json']);
    assert.equal(disableRes.status, 0, disableRes.stderr || disableRes.stdout);
    const disableJson = JSON.parse(disableRes.stdout);
    assert.equal(disableJson.ok, true);
    assert.equal(disableJson.includeFactories, false);
    assert.ok(disableJson.removed.includes('ops/agent-skills/factories/review-factory/scripts/scan.sh'));
    assert.ok(disableJson.removed.includes('.agents/skills/builder-factory/SKILL.md'));
    assert.ok(disableJson.removed.includes('.claude/skills/review-factory/scripts/scan.sh'));
    for (const rel of factoryPaths) assert.equal(fs.existsSync(path.join(hostDir, rel)), false, `${rel} should be removed`);
    assert.equal(fs.existsSync(path.join(hostDir, 'ops/agent-skills/factories')), false);
    const regAfterDisable = JSON.parse(fs.readFileSync(path.join(hostDir, 'ops/agent-skills/registry.json'), 'utf8'));
    assert.equal(regAfterDisable.skills.some((s) => s.name === 'builder-factory' || s.name === 'review-factory'), false);
    assert.equal(runCli(['sync', '--cwd', hostDir, '--check']).status, 0);
    assert.equal(runCli(['doctor', '--cwd', hostDir]).status, 0);

    // 3. Re-enable with sync --with-factories and verify again.
    const enableRes = runCli(['sync', '--cwd', hostDir, '--with-factories', '--json']);
    assert.equal(enableRes.status, 0, enableRes.stderr || enableRes.stdout);
    for (const rel of factoryPaths) assert.equal(fs.existsSync(path.join(hostDir, rel)), true, `${rel} should be restored`);
    const regAfterEnable = JSON.parse(fs.readFileSync(path.join(hostDir, 'ops/agent-skills/registry.json'), 'utf8'));
    assert.equal(regAfterEnable.skills.some((s) => s.name === 'builder-factory'), true);
    assert.equal(regAfterEnable.skills.some((s) => s.name === 'review-factory'), true);
    assert.equal(runCli(['sync', '--cwd', hostDir, '--check']).status, 0);
    assert.equal(runCli(['doctor', '--cwd', hostDir]).status, 0);
  });
}

test('cli sync --no-factories preserves modified mirrors, unowned files, custom skills, rejects symlinks, and rolls back on mid-sync failure', (t) => {
  const tmpBase = makeTempDir('aiwf-factory-safe-');
  t.after(() => fs.rmSync(tmpBase, { recursive: true, force: true }));

  const hostDir = path.join(tmpBase, 'host');
  fs.mkdirSync(hostDir, { recursive: true });
  initGitRepo(hostDir, 'sha1');
  assert.equal(runCli(['init', '--cwd', hostDir, '--with-factories']).status, 0);

  const lockPath = path.join(hostDir, '.collab/ai-workflow.lock.json');
  const regPath = path.join(hostDir, 'ops/agent-skills/registry.json');
  const origLock = fs.readFileSync(lockPath, 'utf8');
  const origReg = fs.readFileSync(regPath, 'utf8');

  // 1. Modified mirror (.claude/skills/review-factory/scripts/scan.sh) blocks sync --no-factories and preserves local edit, registry, and lock.
  const scanMirror = path.join(hostDir, '.claude/skills/review-factory/scripts/scan.sh');
  const origScan = fs.readFileSync(scanMirror);
  const modifiedScan = Buffer.concat([origScan, Buffer.from('\n# local mirror edit\n')]);
  fs.writeFileSync(scanMirror, modifiedScan);
  const modMirrorRes = runCli(['sync', '--cwd', hostDir, '--no-factories', '--json']);
  assert.equal(modMirrorRes.status, 1);
  assert.match(JSON.parse(modMirrorRes.stdout).conflicts.join('\n'), /modified retired skill file.*\.claude\/skills\/review-factory\/scripts\/scan\.sh/);
  assert.equal(fs.readFileSync(scanMirror).equals(modifiedScan), true);
  assert.equal(fs.readFileSync(lockPath, 'utf8'), origLock);
  assert.equal(fs.readFileSync(regPath, 'utf8'), origReg);
  fs.writeFileSync(scanMirror, origScan);
  fs.chmodSync(scanMirror, 0o755);

  // 1b. Modified pointer (.agents/skills/builder-factory/SKILL.md) also blocks sync --no-factories.
  const ptrFile = path.join(hostDir, '.agents/skills/builder-factory/SKILL.md');
  const origPtr = fs.readFileSync(ptrFile, 'utf8');
  fs.appendFileSync(ptrFile, '\n<!-- local pointer edit -->\n');
  const modPtrRes = runCli(['sync', '--cwd', hostDir, '--no-factories', '--json']);
  assert.equal(modPtrRes.status, 1);
  assert.match(JSON.parse(modPtrRes.stdout).conflicts.join('\n'), /modified retired pointer file.*\.agents\/skills\/builder-factory\/SKILL\.md/);
  assert.equal(fs.readFileSync(ptrFile, 'utf8'), `${origPtr}\n<!-- local pointer edit -->\n`);
  assert.equal(fs.readFileSync(lockPath, 'utf8'), origLock);
  assert.equal(fs.readFileSync(regPath, 'utf8'), origReg);
  fs.writeFileSync(ptrFile, origPtr);

  // 2. Modified source file also blocks sync --no-factories without changing lock/registry.
  const srcSkill = path.join(hostDir, 'ops/agent-skills/factories/review-factory/SKILL.md');
  const origSrcSkill = fs.readFileSync(srcSkill);
  fs.appendFileSync(srcSkill, '\n<!-- local edit -->\n');
  const modSrcRes = runCli(['sync', '--cwd', hostDir, '--no-factories', '--json']);
  assert.equal(modSrcRes.status, 1);
  assert.match(JSON.parse(modSrcRes.stdout).conflicts.join('\n'), /modified retired skill file.*ops\/agent-skills\/factories\/review-factory\/SKILL\.md/);
  assert.equal(fs.readFileSync(lockPath, 'utf8'), origLock);
  assert.equal(fs.readFileSync(regPath, 'utf8'), origReg);
  fs.writeFileSync(srcSkill, origSrcSkill);

  // 3. Unrelated/unowned file under retired skill (source and mirrors) blocks sync without recursive deletion.
  for (const extraRel of [
    'ops/agent-skills/factories/review-factory/notes.md',
    '.agents/skills/review-factory/notes.md',
    '.claude/skills/builder-factory/notes.md',
  ]) {
    const extraAbs = path.join(hostDir, extraRel);
    fs.writeFileSync(extraAbs, 'keep me\n');
    const unownedRes = runCli(['sync', '--cwd', hostDir, '--no-factories', '--json']);
    assert.equal(unownedRes.status, 1);
    assert.match(JSON.parse(unownedRes.stdout).conflicts.join('\n'), new RegExp(`unowned file.*${extraRel.replaceAll('.', '\\.')}`));
    assert.equal(fs.readFileSync(extraAbs, 'utf8'), 'keep me\n');
    assert.equal(fs.readFileSync(lockPath, 'utf8'), origLock);
    assert.equal(fs.readFileSync(regPath, 'utf8'), origReg);
    fs.unlinkSync(extraAbs);
  }

  // 4. Symlink inside retired skill directory blocks sync without modifying lock or registry.
  const badSym = path.join(hostDir, '.claude/skills/review-factory/bad-link');
  fs.symlinkSync(path.join(hostDir, 'README.md'), badSym);
  const symRes = runCli(['sync', '--cwd', hostDir, '--no-factories', '--json']);
  assert.equal(symRes.status, 1);
  assert.match(JSON.parse(symRes.stdout).conflicts.join('\n'), /symlink in retired skill directory/);
  assert.equal(fs.lstatSync(badSym).isSymbolicLink(), true);
  assert.equal(fs.readFileSync(lockPath, 'utf8'), origLock);
  assert.equal(fs.readFileSync(regPath, 'utf8'), origReg);
  fs.unlinkSync(badSym);

  // 5. Mid-sync failure (unregistered dir triggers syncAgentSkills failure AFTER retired files are removed and registry written)
  //    rolls back all removed/updated files and preserves the previous lockfile; retry succeeds after cleanup.
  const rogueDir = path.join(hostDir, 'ops/agent-skills/core/rogue-temp');
  fs.mkdirSync(rogueDir, { recursive: true });
  const midFailRes = runCli(['sync', '--cwd', hostDir, '--no-factories', '--json']);
  assert.equal(midFailRes.status, 1);
  const midFailJson = JSON.parse(midFailRes.stdout);
  assert.equal(midFailJson.rolledBack, true);
  assert.equal(fs.existsSync(path.join(hostDir, 'ops/agent-skills/factories/review-factory/scripts/scan.sh')), true);
  assert.equal(fs.existsSync(path.join(hostDir, '.agents/skills/builder-factory/SKILL.md')), true);
  assert.equal(fs.existsSync(path.join(hostDir, '.claude/skills/review-factory/scripts/scan.sh')), true);
  assert.equal(fs.readFileSync(lockPath, 'utf8'), origLock);
  assert.equal(fs.readFileSync(regPath, 'utf8'), origReg);
  assert.equal(runCli(['sync', '--cwd', hostDir, '--check']).status, 1); // rogueDir still present
  fs.rmSync(rogueDir, { recursive: true });
  assert.equal(runCli(['sync', '--cwd', hostDir, '--check']).status, 0);

  // 6. Custom host skill under factories/ survives sync --no-factories and retry succeeds cleanly.
  const customDir = path.join(hostDir, 'ops/agent-skills/factories/custom-fac');
  fs.mkdirSync(customDir, { recursive: true });
  fs.writeFileSync(
    path.join(customDir, 'SKILL.md'),
    '---\nname: custom-fac\ndescription: Host custom factory\n---\n\n# Custom\n',
  );
  const regWithCustom = JSON.parse(fs.readFileSync(regPath, 'utf8'));
  regWithCustom.skills.push({
    name: 'custom-fac',
    group: 'custom',
    source: 'ops/agent-skills/factories/custom-fac',
    manualOnly: false,
    mirrorTargets: ['.agents/skills/custom-fac', '.claude/skills/custom-fac'],
    pointerTargets: [],
  });
  fs.writeFileSync(regPath, `${JSON.stringify(regWithCustom, null, 2)}\n`);
  assert.equal(runCli(['sync', '--cwd', hostDir, '--with-factories']).status, 0);
  const retryDisable = runCli(['sync', '--cwd', hostDir, '--no-factories', '--json']);
  assert.equal(retryDisable.status, 0, retryDisable.stderr || retryDisable.stdout);
  assert.equal(fs.existsSync(path.join(hostDir, 'ops/agent-skills/factories/review-factory')), false);
  assert.equal(fs.existsSync(path.join(hostDir, 'ops/agent-skills/factories/custom-fac/SKILL.md')), true);
  assert.equal(fs.existsSync(path.join(hostDir, '.agents/skills/custom-fac/SKILL.md')), true);
  assert.equal(fs.existsSync(path.join(hostDir, '.claude/skills/custom-fac/SKILL.md')), true);
  assert.equal(runCli(['sync', '--cwd', hostDir, '--check']).status, 0);
  assert.equal(runCli(['doctor', '--cwd', hostDir]).status, 0);
});

test('cli upgrade preserves dropped non-factory files, skills, and lenses ([4-F1]) and ignores foreign lock entries ([4-F2])', (t) => {
  const tmpBase = makeTempDir('aiwf-order4-f1-f2-');
  t.after(() => fs.rmSync(tmpBase, { recursive: true, force: true }));

  // [4-F1] Build an older synthetic package source with an extra file in a kept skill, an extra core skill, and an extra lens.
  const oldSrc = path.join(tmpBase, 'old-source');
  fs.cpSync(REPO_ROOT, oldSrc, {
    recursive: true,
    filter: (p) => path.basename(p) !== '.git',
  });
  fs.writeFileSync(path.join(oldSrc, 'skills/core/work-planning/old.md'), '# Legacy Note\n');
  const legacyCoreDir = path.join(oldSrc, 'skills/core/legacy-core');
  fs.mkdirSync(legacyCoreDir, { recursive: true });
  fs.writeFileSync(
    path.join(legacyCoreDir, 'SKILL.md'),
    '---\nname: legacy-core\ndescription: Legacy core skill\n---\n\n# Legacy Core\n',
  );
  fs.writeFileSync(path.join(oldSrc, 'skills/lenses/lens-legacy.md'), '# Legacy Lens\n');
  const oldRegPath = path.join(oldSrc, 'skills/registry.json');
  const oldReg = JSON.parse(fs.readFileSync(oldRegPath, 'utf8'));
  oldReg.skills.push({
    name: 'legacy-core',
    group: 'core',
    source: 'skills/core/legacy-core',
    manualOnly: false,
    mirrorTargets: ['.agents/skills/legacy-core', '.claude/skills/legacy-core'],
    pointerTargets: [],
  });
  oldReg.lenses.push({
    name: 'lens-legacy',
    source: 'skills/lenses/lens-legacy.md',
    maxLines: 50,
    syncTargets: [],
  });
  fs.writeFileSync(oldRegPath, `${JSON.stringify(oldReg, null, 2)}\n`);

  const hostDir = path.join(tmpBase, 'host-upgrade');
  fs.mkdirSync(hostDir, { recursive: true });
  initGitRepo(hostDir, 'sha1');
  assert.equal(runCli(['init', '--cwd', hostDir, '--source', oldSrc]).status, 0);

  // Upgrade to current REPO_ROOT: sync succeeds, sync --check passes, repeat sync passes, and dropped files stay intact.
  const up1 = runCli(['sync', '--cwd', hostDir, '--source', REPO_ROOT]);
  assert.equal(up1.status, 0, up1.stderr || up1.stdout);
  assert.equal(runCli(['sync', '--cwd', hostDir, '--source', REPO_ROOT, '--check']).status, 0);
  const up2 = runCli(['sync', '--cwd', hostDir, '--source', REPO_ROOT]);
  assert.equal(up2.status, 0, up2.stderr || up2.stdout);
  assert.equal(fs.existsSync(path.join(hostDir, 'ops/agent-skills/core/work-planning/old.md')), true);
  assert.equal(fs.existsSync(path.join(hostDir, 'ops/agent-skills/core/legacy-core/SKILL.md')), true);
  assert.equal(fs.existsSync(path.join(hostDir, 'ops/agent-skills/lenses/lens-legacy.md')), true);

  // [4-F2] Foreign lock entries with real SHA-256 digests must NEVER be deleted by sync or sync --no-factories.
  const f2Host = path.join(tmpBase, 'host-foreign-lock');
  fs.mkdirSync(f2Host, { recursive: true });
  initGitRepo(f2Host, 'sha1');
  assert.equal(runCli(['init', '--cwd', f2Host, '--with-factories']).status, 0);
  fs.mkdirSync(path.join(f2Host, 'src'), { recursive: true });
  fs.writeFileSync(path.join(f2Host, 'src/x'), 'app code\n');
  fs.mkdirSync(path.join(f2Host, 'ops/agent-skills/domains/x'), { recursive: true });
  fs.writeFileSync(
    path.join(f2Host, 'ops/agent-skills/domains/x/SKILL.md'),
    '---\nname: x\ndescription: Host domain x\n---\n\n# X\n',
  );
  fs.writeFileSync(path.join(f2Host, 'ops/agent-skills/domains/x/notes.md'), 'domain notes\n');
  const f2RegPath = path.join(f2Host, 'ops/agent-skills/registry.json');
  const f2Reg = JSON.parse(fs.readFileSync(f2RegPath, 'utf8'));
  f2Reg.skills.push({
    name: 'x',
    group: 'domains',
    source: 'ops/agent-skills/domains/x',
    manualOnly: false,
    mirrorTargets: ['.agents/skills/x', '.claude/skills/x'],
    pointerTargets: [],
  });
  fs.writeFileSync(f2RegPath, `${JSON.stringify(f2Reg, null, 2)}\n`);

  const foreignPaths = ['README.md', 'src/x', '.git/config', 'ops/agent-skills/domains/x/notes.md'];
  const lockPath = path.join(f2Host, '.collab/ai-workflow.lock.json');
  const lock = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
  const savedContents = new Map();
  for (const rel of foreignPaths) {
    const abs = path.join(f2Host, rel);
    const buf = fs.readFileSync(abs);
    savedContents.set(rel, buf);
    const hash = execFileSync(process.execPath, [
      '-e',
      `const fs=require('fs'),c=require('crypto');process.stdout.write(c.createHash('sha256').update(fs.readFileSync(process.argv[1])).digest('hex'));`,
      abs,
    ], { encoding: 'utf8' });
    lock.managedFiles[rel] = { sha256: hash, executable: false };
  }
  fs.writeFileSync(lockPath, `${JSON.stringify(lock, null, 2)}\n`);

  const plainSync = runCli(['sync', '--cwd', f2Host]);
  assert.equal(plainSync.status, 0, plainSync.stderr || plainSync.stdout);
  for (const rel of foreignPaths) {
    assert.equal(fs.readFileSync(path.join(f2Host, rel)).equals(savedContents.get(rel)), true, `${rel} must survive plain sync`);
  }

  // Re-inject foreign entries and test sync --no-factories too (also verifies [4-N2] plain-text removal listing).
  fs.writeFileSync(lockPath, `${JSON.stringify(lock, null, 2)}\n`);
  const disableSync = runCli(['sync', '--cwd', f2Host, '--no-factories']);
  assert.equal(disableSync.status, 0, disableSync.stderr || disableSync.stdout);
  assert.match(disableSync.stdout, /^removed ops\/agent-skills\/factories\/review-factory\/scripts\/scan\.sh$/m);
  for (const rel of foreignPaths) {
    assert.equal(fs.readFileSync(path.join(f2Host, rel)).equals(savedContents.get(rel)), true, `${rel} must survive sync --no-factories`);
  }
});

test('cli first init keeps registry when host already has its own skill ([4-F3]) and reports failure accurately ([4-N2], [4-N6])', (t) => {
  const tmpBase = makeTempDir('aiwf-order4-f3-');
  t.after(() => fs.rmSync(tmpBase, { recursive: true, force: true }));

  const hostDir = path.join(tmpBase, 'host-own-skill');
  fs.mkdirSync(hostDir, { recursive: true });
  initGitRepo(hostDir, 'sha1');
  const ownSkillPath = path.join(hostDir, '.claude/skills/my-own/SKILL.md');
  const ownContent = '---\nname: my-own\ndescription: Existing host skill\n---\n\n# My Own\n';
  fs.mkdirSync(path.dirname(ownSkillPath), { recursive: true });
  fs.writeFileSync(ownSkillPath, ownContent);

  const initRes = runCli(['init', '--cwd', hostDir]);
  assert.equal(initRes.status, 1);
  assert.doesNotMatch(initRes.stdout, /^Initialized ai-workflow/m);
  assert.match(initRes.stderr, /^Initialization incomplete/m);
  assert.match(initRes.stderr, /Register existing host skill/);
  // Registry stays on disk so the user can register their skill; lockfile is NOT published yet.
  const regPath = path.join(hostDir, 'ops/agent-skills/registry.json');
  assert.equal(fs.existsSync(regPath), true);
  assert.equal(fs.existsSync(path.join(hostDir, '.collab/ai-workflow.lock.json')), false);
  assert.equal(fs.readFileSync(ownSkillPath, 'utf8'), ownContent);

  // Move own skill into canonical domains source, register it, sync, and verify.
  const domainDir = path.join(hostDir, 'ops/agent-skills/domains/my-own');
  fs.mkdirSync(domainDir, { recursive: true });
  fs.writeFileSync(path.join(domainDir, 'SKILL.md'), ownContent);
  const reg = JSON.parse(fs.readFileSync(regPath, 'utf8'));
  reg.skills.push({
    name: 'my-own',
    group: 'domains',
    source: 'ops/agent-skills/domains/my-own',
    manualOnly: false,
    mirrorTargets: ['.claude/skills/my-own'],
    pointerTargets: [],
  });
  fs.writeFileSync(regPath, `${JSON.stringify(reg, null, 2)}\n`);
  const retrySync = runCli(['sync', '--cwd', hostDir]);
  assert.equal(retrySync.status, 0, retrySync.stderr || retrySync.stdout);
  assert.equal(runCli(['sync', '--cwd', hostDir, '--check']).status, 0);
  assert.equal(fs.readFileSync(ownSkillPath, 'utf8'), ownContent);

  // [4-N2] + [4-N6]: leftover factory files with lock entries stripped give conflict status and repair hint.
  assert.equal(runCli(['sync', '--cwd', hostDir, '--with-factories']).status, 0);
  const lockPath = path.join(hostDir, '.collab/ai-workflow.lock.json');
  const lock = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
  lock.includeFactories = false;
  for (const key of Object.keys(lock.managedFiles)) {
    if (key.includes('/factories/')) delete lock.managedFiles[key];
  }
  fs.writeFileSync(lockPath, `${JSON.stringify(lock, null, 2)}\n`);
  const conflictRes = runCli(['sync', '--cwd', hostDir, '--no-factories']);
  assert.equal(conflictRes.status, 1);
  assert.doesNotMatch(conflictRes.stdout, /^Synced ai-workflow/m);
  assert.match(conflictRes.stderr, /^Sync rejected \(conflicts\)/m);
  assert.match(conflictRes.stderr, /sync --with-factories.*sync --no-factories/);
});

test('cli modules list and doctor verify local layout, legacy v0.1 host compatibility, and fail closed on invalid manifests', (t) => {
  // 1. Local distribution inventory on this repository.
  const localText = runCli(['modules', 'list', '--cwd', REPO_ROOT]);
  assert.equal(localText.status, 0, localText.stderr || localText.stdout);
  assert.match(localText.stdout, /Layout: local \(packages\/registry\/manifest\.json\)/);
  assert.match(localText.stdout, /Load order: contracts -> handshake -> orders -> registry -> verification/);
  assert.match(localText.stdout, /MODULES_OK \(5 module\(s\), local layout\)/);

  const localJson = runCli(['modules', 'list', '--cwd', REPO_ROOT, '--layout', 'local', '--json']);
  assert.equal(localJson.status, 0, localJson.stderr || localJson.stdout);
  const parsedLocal = JSON.parse(localJson.stdout);
  assert.equal(parsedLocal.ok, true);
  assert.equal(parsedLocal.layout, 'local');
  assert.deepEqual(parsedLocal.loadOrder, ['contracts', 'handshake', 'orders', 'registry', 'verification']);

  // 2. Help output documents modules list; unknown subcommands and unsafe --manifest fail closed.
  const helpRes = runCli(['--help']);
  assert.equal(helpRes.status, 0);
  assert.match(helpRes.stdout, /ai-workflow modules list/);
  for (const badArgs of [['modules'], ['modules', 'upgrade'], ['modules', 'publish'], ['modules', 'exec']]) {
    const res = runCli(badArgs);
    assert.equal(res.status, 1, `expected exit 1 for ${badArgs.join(' ')}`);
  }

  const traversalRes = runCli(['modules', 'list', '--cwd', REPO_ROOT, '--manifest', '../escape.json', '--json']);
  assert.equal(traversalRes.status, 1);
  assert.ok(JSON.parse(traversalRes.stdout).problems.some((p) => p.code === 'PATH_TRAVERSAL'));

  // 3. Fresh v0.1 host install stays readable in both modules list and doctor (modules.compat pass).
  const hostDir = makeTempDir('aiwf-cli-modules-host-');
  t.after(() => fs.rmSync(hostDir, { recursive: true, force: true }));
  initGitRepo(hostDir, 'sha256');
  const initRes = runCli(['init', '--cwd', hostDir]);
  assert.equal(initRes.status, 0, initRes.stderr || initRes.stdout);

  const legacyList = runCli(['modules', 'list', '--cwd', hostDir, '--json']);
  assert.equal(legacyList.status, 0, legacyList.stderr || legacyList.stdout);
  const parsedLegacy = JSON.parse(legacyList.stdout);
  assert.equal(parsedLegacy.ok, true);
  assert.equal(parsedLegacy.legacy, true);
  assert.equal(parsedLegacy.layout, 'legacy-v0.1');

  const legacyDoc = runCli(['doctor', '--cwd', hostDir, '--json']);
  assert.equal(legacyDoc.status, 0, legacyDoc.stderr || legacyDoc.stdout);
  const modCheckPass = JSON.parse(legacyDoc.stdout).checks.find((c) => c.id === 'modules.compat');
  assert.equal(modCheckPass?.status, 'pass');
  assert.match(modCheckPass.message, /Legacy v0\.1 host install readable/);

  // 4. Incompatible vendored manifest causes both modules list and doctor to fail closed.
  const badManifest = {
    schema: 'ai-workflow.module-manifest',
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
        contractVersion: '2.0.0',
        description: 'Incompatible major contract.',
        entrypoint: 'scripts/collab/alpha/index.mjs',
        dependencies: [],
        files: [{ path: 'scripts/collab/alpha/index.mjs', sha256: '0'.repeat(64), executable: false }],
      },
    ],
  };
  const vendoredManifestAbs = path.join(hostDir, '.collab/modules.manifest.json');
  fs.writeFileSync(vendoredManifestAbs, `${JSON.stringify(badManifest, null, 2)}\n`);

  const badList = runCli(['modules', 'list', '--cwd', hostDir]);
  assert.equal(badList.status, 1);
  assert.match(badList.stderr, /MODULES_FAIL/);
  assert.match(badList.stderr, /UNKNOWN_MAJOR_VERSION/);

  const badDoc = runCli(['doctor', '--cwd', hostDir, '--json']);
  assert.equal(badDoc.status, 1);
  const modCheckFail = JSON.parse(badDoc.stdout).checks.find((c) => c.id === 'modules.compat');
  assert.equal(modCheckFail?.status, 'fail');
  assert.match(modCheckFail.details.join('\n'), /UNKNOWN_MAJOR_VERSION/);
});

test('cli doctor keeps healthy v0.1 hosts readable despite host packages/ files, symlinks, or foreign manifest ([8-F1], [8-N1])', (t) => {
  const mkHost = () => {
    const dir = makeTempDir('aiwf-cli-f1-');
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    initGitRepo(dir, 'sha256');
    const initRes = runCli(['init', '--cwd', dir]);
    assert.equal(initRes.status, 0, initRes.stderr || initRes.stdout);
    // Simulate a host installed from a pre-release source version ([8-N1]).
    const lockPath = path.join(dir, '.collab/ai-workflow.lock.json');
    const lock = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
    lock.packageVersion = '0.1.1-rc.1';
    fs.writeFileSync(lockPath, `${JSON.stringify(lock, null, 2)}\n`);
    return dir;
  };

  // Case 1: Host has its own packages/registry/manifest.json.
  const hostManifest = mkHost();
  fs.mkdirSync(path.join(hostManifest, 'packages/registry'), { recursive: true });
  fs.writeFileSync(path.join(hostManifest, 'packages/registry/manifest.json'), JSON.stringify({ name: 'my-registry', version: '3.1.0' }));
  const doc1 = runCli(['doctor', '--cwd', hostManifest, '--json']);
  assert.equal(doc1.status, 0, doc1.stdout || doc1.stderr);
  assert.equal(JSON.parse(doc1.stdout).checks.find((c) => c.id === 'modules.compat')?.status, 'pass');
  assert.equal(JSON.parse(runCli(['modules', 'list', '--cwd', hostManifest, '--json']).stdout).layout, 'legacy-v0.1');

  // Case 2: Host has an ordinary file named packages.
  const hostFile = mkHost();
  fs.writeFileSync(path.join(hostFile, 'packages'), 'host file');
  const doc2 = runCli(['doctor', '--cwd', hostFile, '--json']);
  assert.equal(doc2.status, 0, doc2.stdout || doc2.stderr);
  assert.equal(JSON.parse(doc2.stdout).checks.find((c) => c.id === 'modules.compat')?.status, 'pass');

  // Case 3: Host has packages symlinked to libs.
  const hostPkgLink = mkHost();
  fs.mkdirSync(path.join(hostPkgLink, 'libs'), { recursive: true });
  fs.symlinkSync(path.join(hostPkgLink, 'libs'), path.join(hostPkgLink, 'packages'));
  const doc3 = runCli(['doctor', '--cwd', hostPkgLink, '--json']);
  assert.equal(doc3.status, 0, doc3.stdout || doc3.stderr);
  assert.equal(JSON.parse(doc3.stdout).checks.find((c) => c.id === 'modules.compat')?.status, 'pass');

  // Case 4: Host has packages/registry symlinked to another directory.
  const hostRegLink = mkHost();
  fs.mkdirSync(path.join(hostRegLink, 'packages'), { recursive: true });
  fs.mkdirSync(path.join(hostRegLink, 'alt'), { recursive: true });
  fs.symlinkSync(path.join(hostRegLink, 'alt'), path.join(hostRegLink, 'packages/registry'));
  const doc4 = runCli(['doctor', '--cwd', hostRegLink, '--json']);
  assert.equal(doc4.status, 0, doc4.stdout || doc4.stderr);
  assert.equal(JSON.parse(doc4.stdout).checks.find((c) => c.id === 'modules.compat')?.status, 'pass');

  // Case 5: Poisoned .collab/modules.manifest.json symlink STILL fails closed even with lockfile present.
  const poisonHost = mkHost();
  const outsideTarget = path.join(makeTempDir('aiwf-cli-f1-out-'), 'fake.json');
  t.after(() => fs.rmSync(path.dirname(outsideTarget), { recursive: true, force: true }));
  fs.writeFileSync(outsideTarget, '{}');
  fs.symlinkSync(outsideTarget, path.join(poisonHost, '.collab/modules.manifest.json'));
  const poisonDoc = runCli(['doctor', '--cwd', poisonHost, '--json']);
  assert.equal(poisonDoc.status, 1);
  const poisonCheck = JSON.parse(poisonDoc.stdout).checks.find((c) => c.id === 'modules.compat');
  assert.equal(poisonCheck?.status, 'fail');
  assert.match(poisonCheck.details.join('\n'), /SYMLINK_FORBIDDEN/);
});

for (const objectFormat of ['sha1', 'sha256']) {
  test(`cli supports pre-module pins, doctor on intact older installs, rollback, and fails closed on incomplete new sources (${objectFormat})`, (t) => {
    const tmpBase = makeTempDir(`aiwf-premod-${objectFormat}-`);
    t.after(() => fs.rmSync(tmpBase, { recursive: true, force: true }));

    // Build a synthetic source repo with commit 1 = pre-module (no verification/handshake/orders/contracts) and commit 2 = current.
    const srcDir = path.join(tmpBase, 'src');
    fs.cpSync(REPO_ROOT, srcDir, {
      recursive: true,
      filter: (p) => path.basename(p) !== '.git',
    });
    fs.rmSync(path.join(srcDir, 'packages/verification'), { recursive: true, force: true });
    fs.rmSync(path.join(srcDir, 'packages/handshake'), { recursive: true, force: true });
    fs.rmSync(path.join(srcDir, 'packages/orders'), { recursive: true, force: true });
    fs.rmSync(path.join(srcDir, 'packages/contracts'), { recursive: true, force: true });
    const preManifestPath = path.join(srcDir, 'packages/registry/manifest.json');
    const preManifest = JSON.parse(fs.readFileSync(preManifestPath, 'utf8'));
    preManifest.modules = preManifest.modules.filter((m) => m.name !== 'verification' && m.name !== 'handshake' && m.name !== 'orders');
    fs.writeFileSync(preManifestPath, `${JSON.stringify(preManifest, null, 2)}\n`);
    fs.writeFileSync(path.join(srcDir, 'core/verify-local-ci.sh'), '#!/bin/sh\nset -eu\necho "legacy verifier"\n');
    fs.chmodSync(path.join(srcDir, 'core/verify-local-ci.sh'), 0o755);
    fs.writeFileSync(path.join(srcDir, 'core/handshake.sh'), '#!/bin/sh\nset -eu\necho "legacy handshake"\n');
    fs.chmodSync(path.join(srcDir, 'core/handshake.sh'), 0o755);
    fs.writeFileSync(path.join(srcDir, 'core/order-priority.mjs'), 'export const LEGACY_ORDER_PRIORITY = true;\n');

    execFileSync('git', ['init', '-b', 'main', `--object-format=${objectFormat}`, srcDir], { stdio: 'ignore' });
    execFileSync('git', ['-C', srcDir, 'config', 'user.name', 'Source Fixture']);
    execFileSync('git', ['-C', srcDir, 'config', 'user.email', 'source@example.com']);
    execFileSync('git', ['-C', srcDir, 'add', '.']);
    execFileSync('git', ['-C', srcDir, 'commit', '-m', 'pre-module release'], { stdio: 'ignore' });
    execFileSync('git', ['-C', srcDir, 'tag', 'v0.1-premod']);
    const preCommit = execFileSync('git', ['-C', srcDir, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();

    // Commit 2: add verification, handshake, orders & contracts modules and current scripts.
    fs.cpSync(path.join(REPO_ROOT, 'packages/contracts'), path.join(srcDir, 'packages/contracts'), { recursive: true });
    fs.cpSync(path.join(REPO_ROOT, 'packages/verification'), path.join(srcDir, 'packages/verification'), { recursive: true });
    fs.cpSync(path.join(REPO_ROOT, 'packages/handshake'), path.join(srcDir, 'packages/handshake'), { recursive: true });
    fs.cpSync(path.join(REPO_ROOT, 'packages/orders'), path.join(srcDir, 'packages/orders'), { recursive: true });
    fs.copyFileSync(path.join(REPO_ROOT, 'packages/registry/manifest.json'), preManifestPath);
    fs.copyFileSync(path.join(REPO_ROOT, 'core/verify-local-ci.sh'), path.join(srcDir, 'core/verify-local-ci.sh'));
    fs.chmodSync(path.join(srcDir, 'core/verify-local-ci.sh'), 0o755);
    fs.copyFileSync(path.join(REPO_ROOT, 'core/handshake.sh'), path.join(srcDir, 'core/handshake.sh'));
    fs.chmodSync(path.join(srcDir, 'core/handshake.sh'), 0o755);
    fs.copyFileSync(path.join(REPO_ROOT, 'core/order-priority.mjs'), path.join(srcDir, 'core/order-priority.mjs'));
    execFileSync('git', ['-C', srcDir, 'add', '.']);
    execFileSync('git', ['-C', srcDir, 'commit', '-m', 'with verification, handshake and orders modules'], { stdio: 'ignore' });
    execFileSync('git', ['-C', srcDir, 'tag', 'v0.2-ver']);

    const hostDir = path.join(tmpBase, 'host');
    fs.mkdirSync(hostDir, { recursive: true });
    initGitRepo(hostDir, objectFormat);

    // 1. Install pre-module pin cleanly (no contracts/verification/handshake/orders vendored).
    const initPre = runCli(['init', '--cwd', hostDir, '--source', srcDir, '--pin', preCommit]);
    assert.equal(initPre.status, 0, initPre.stderr || initPre.stdout);
    assert.equal(fs.existsSync(path.join(hostDir, 'scripts/collab/verification/index.mjs')), false);
    assert.equal(fs.existsSync(path.join(hostDir, 'scripts/collab/handshake/index.mjs')), false);
    assert.equal(fs.existsSync(path.join(hostDir, 'scripts/collab/orders/index.mjs')), false);
    assert.equal(fs.existsSync(path.join(hostDir, 'scripts/collab/contracts/index.mjs')), false);

    // 2. doctor and sync --check both pass on the intact pre-module install.
    const docPre = runCli(['doctor', '--cwd', hostDir, '--json']);
    assert.equal(docPre.status, 0, docPre.stdout || docPre.stderr);
    assert.equal(JSON.parse(docPre.stdout).ok, true);
    const checkPre = runCli(['sync', '--cwd', hostDir, '--source', srcDir, '--pin', preCommit, '--check']);
    assert.equal(checkPre.status, 0, checkPre.stderr || checkPre.stdout);

    // 3. sync --check against the newer source classifies missing new modules as version mismatch, not corruption.
    const checkUpgrade = runCli(['sync', '--cwd', hostDir, '--source', srcDir, '--pin', 'v0.2-ver', '--check', '--json']);
    assert.equal(checkUpgrade.status, 1);
    const upgradeJson = JSON.parse(checkUpgrade.stdout);
    assert.equal(upgradeJson.integrityProblems.length, 0, upgradeJson.integrityProblems.join('\n'));
    assert.ok(upgradeJson.versionMismatches.length > 0);

    // 4. Upgrade to v0.2-ver installs verification, handshake, orders, and contracts modules.
    const upRes = runCli(['sync', '--cwd', hostDir, '--source', srcDir, '--pin', 'v0.2-ver']);
    assert.equal(upRes.status, 0, upRes.stderr || upRes.stdout);
    assert.equal(fs.existsSync(path.join(hostDir, 'scripts/collab/verification/index.mjs')), true);
    assert.equal(fs.existsSync(path.join(hostDir, 'scripts/collab/handshake/index.mjs')), true);
    assert.equal(fs.existsSync(path.join(hostDir, 'scripts/collab/orders/index.mjs')), true);
    assert.equal(fs.existsSync(path.join(hostDir, 'scripts/collab/contracts/index.mjs')), true);
    assert.equal(runCli(['doctor', '--cwd', hostDir]).status, 0);

    // 5. Removing verification, handshake, OR orders module AND its lock entry on the new install still fails doctor.
    const lockPath = path.join(hostDir, '.collab/ai-workflow.lock.json');
    const savedLock = fs.readFileSync(lockPath, 'utf8');
    for (const relMod of ['scripts/collab/verification/index.mjs', 'scripts/collab/handshake/index.mjs', 'scripts/collab/orders/index.mjs']) {
      const modPath = path.join(hostDir, relMod);
      const savedMod = fs.readFileSync(modPath);
      fs.unlinkSync(modPath);
      const tamperedLock = JSON.parse(savedLock);
      delete tamperedLock.managedFiles[relMod];
      fs.writeFileSync(lockPath, `${JSON.stringify(tamperedLock, null, 2)}\n`);
      const docTamper = JSON.parse(runCli(['doctor', '--cwd', hostDir, '--json']).stdout);
      assert.equal(docTamper.checks.find((c) => c.id === 'lockfile.integrity').status, 'fail', relMod);
      fs.writeFileSync(modPath, savedMod);
      fs.writeFileSync(lockPath, savedLock);
    }

    // 6. Rollback to pre-module pin succeeds cleanly, drops verification/handshake/orders/contracts from lockfile (leaving unmanaged copies per [4-F1]), and doctor passes.
    const rbRes = runCli(['sync', '--cwd', hostDir, '--source', srcDir, '--pin', preCommit]);
    assert.equal(rbRes.status, 0, rbRes.stderr || rbRes.stdout);
    const rbLock = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
    assert.equal(Object.prototype.hasOwnProperty.call(rbLock.managedFiles, 'scripts/collab/verification/index.mjs'), false);
    assert.equal(Object.prototype.hasOwnProperty.call(rbLock.managedFiles, 'scripts/collab/handshake/index.mjs'), false);
    assert.equal(Object.prototype.hasOwnProperty.call(rbLock.managedFiles, 'scripts/collab/orders/index.mjs'), false);
    assert.equal(Object.prototype.hasOwnProperty.call(rbLock.managedFiles, 'scripts/collab/contracts/index.mjs'), false);
    assert.equal(runCli(['doctor', '--cwd', hostDir]).status, 0);

    // 7. A new source that references verification/index.mjs (or registers verification) while missing contracts/index.mjs fails closed.
    const brokenSrc = path.join(tmpBase, 'broken-src');
    fs.cpSync(REPO_ROOT, brokenSrc, {
      recursive: true,
      filter: (p) => path.basename(p) !== '.git',
    });
    fs.rmSync(path.join(brokenSrc, 'packages/contracts/index.mjs'));
    const brokenHost = path.join(tmpBase, 'broken-host');
    fs.mkdirSync(brokenHost, { recursive: true });
    initGitRepo(brokenHost, objectFormat);
    const brokenRes = runCli(['init', '--cwd', brokenHost, '--source', brokenSrc]);
    assert.equal(brokenRes.status, 1);
    assert.match(brokenRes.stderr, /Missing package module in source: packages\/contracts\/index\.mjs/);
  });
}


