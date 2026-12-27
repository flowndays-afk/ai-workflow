import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import {
  assertCleanWorktree,
  createSelfHostDrillFixture,
  git,
  makeTempDir,
  runPinned,
  writeOrderFile,
  writeReviewFile,
} from './helpers/self-host.mjs';

for (const objectFormat of ['sha1', 'sha256']) {
  test(`two-client self-host recovery drill (${objectFormat}) rehearses full lifecycle and rejects invalid actions`, (t) => {
    const tmpBase = makeTempDir(`aiwf-e2e-drill-${objectFormat}-`);
    t.after(() => fs.rmSync(tmpBase, { recursive: true, force: true }));

    const {
      bareDir,
      fixtureTmp,
      builderClone,
      reviewerClone,
      ownerClone,
      pinCommit,
      trustedLauncher,
    } = createSelfHostDrillFixture(tmpBase, { objectFormat });

    const expectedOidLen = objectFormat === 'sha256' ? 64 : 40;
    assert.equal(pinCommit.length, expectedOidLen, `expected ${objectFormat} OID length`);

    const commonEnv = { TMPDIR: fixtureTmp };

    // 1. Verify pinned runtime from both independent client clones.
    for (const dir of [builderClone, reviewerClone]) {
      const vp = runPinned(
        trustedLauncher,
        ['verify-pin', '--cwd', dir, '--pin', pinCommit, '--base', 'origin/main', '--json'],
        { cwd: dir, env: commonEnv },
      );
      assert.equal(vp.status, 0, vp.stderr || vp.stdout);
      const vpData = JSON.parse(vp.stdout);
      assert.equal(vpData.runtimeCommit, pinCommit);
      assert.equal(vpData.baseCommit, pinCommit);
      assertCleanWorktree(dir, `verify-pin ${path.basename(dir)}`);
    }

    // 2. Claim order ID and post a HUMAN_APPROVAL / TRUST_RULE R3 order to the disposable ledger.
    const title = 'Rehearse self-host recovery drill';
    const branch = 'feat/plan-1-drill';
    const claimIdRes = runPinned(
      trustedLauncher,
      ['run', '--cwd', builderClone, '--pin', pinCommit, '--base', 'origin/main', '--', 'claim-id', title],
      { cwd: builderClone, env: { ...commonEnv, HS_AGENT: 'antigravity', HS_ROLE: 'builder' } },
    );
    assert.equal(claimIdRes.status, 0, claimIdRes.stderr || claimIdRes.stdout);
    assert.match(claimIdRes.stdout, /PLAN_ID:\s*1\b/);

    const orderPath = writeOrderFile(path.join(tmpBase, `order-1-${objectFormat}.md`), {
      id: 1,
      title,
      branch,
      writeScope: 'docs/drill-note.md',
    });
    const postRes = runPinned(
      trustedLauncher,
      ['run', '--cwd', builderClone, '--pin', pinCommit, '--base', 'origin/main', '--', 'order-post', orderPath],
      { cwd: builderClone, env: { ...commonEnv, HS_AGENT: 'antigravity', HS_ROLE: 'builder' } },
    );
    assert.equal(postRes.status, 0, postRes.stderr || postRes.stdout);
    assert.match(postRes.stdout, /ORDER_POSTED:\s*1\b/);

    // 3. Builder takes order, rejects stale claim on start, starts with real claim, and rejects same-actor review.
    const takeBuilder = runPinned(
      trustedLauncher,
      ['run', '--cwd', builderClone, '--pin', pinCommit, '--base', 'origin/main', '--', 'order-take', 'builder', 'antigravity', '1'],
      { cwd: builderClone, env: { ...commonEnv, HS_AGENT: 'antigravity', HS_ROLE: 'builder' } },
    );
    assert.equal(takeBuilder.status, 0, takeBuilder.stderr || takeBuilder.stdout);
    const builderClaim = takeBuilder.stdout.match(/^BUILDER_CLAIM:\s*([0-9a-f]{40,64})$/m)?.[1];
    assert.ok(builderClaim && builderClaim.length === expectedOidLen, `missing builder claim:\n${takeBuilder.stdout}`);

    const staleClaim = '0'.repeat(expectedOidLen);
    const staleStart = runPinned(
      trustedLauncher,
      ['run', '--cwd', builderClone, '--pin', pinCommit, '--base', 'origin/main', '--', 'order-start', 'builder', '1', staleClaim],
      { cwd: builderClone, env: { ...commonEnv, HS_AGENT: 'antigravity', HS_ROLE: 'builder', HS_CLAIM: staleClaim } },
    );
    assert.notEqual(staleStart.status, 0, 'stale claim must be rejected');
    assert.match(`${staleStart.stdout}\n${staleStart.stderr}`, /stale claim/i);

    const startBuilder = runPinned(
      trustedLauncher,
      ['run', '--cwd', builderClone, '--pin', pinCommit, '--base', 'origin/main', '--', 'order-start', 'builder', '1', builderClaim],
      { cwd: builderClone, env: { ...commonEnv, HS_AGENT: 'antigravity', HS_ROLE: 'builder', HS_CLAIM: builderClaim } },
    );
    assert.equal(startBuilder.status, 0, startBuilder.stderr || startBuilder.stdout);
    assert.match(startBuilder.stdout, /^BUILDER_STATUS:\s*STARTED$/m);

    // Same-actor review must be refused by the protocol.
    const sameActorTake = runPinned(
      trustedLauncher,
      ['run', '--cwd', builderClone, '--pin', pinCommit, '--base', 'origin/main', '--', 'order-take', 'reviewer', 'antigravity', '1'],
      { cwd: builderClone, env: { ...commonEnv, HS_AGENT: 'antigravity', HS_ROLE: 'reviewer' } },
    );
    assert.notEqual(sameActorTake.status, 0, 'same-actor reviewer take must be rejected');
    assert.match(`${sameActorTake.stdout}\n${sameActorTake.stderr}`, /ORDER_UNAVAILABLE: 1[\s\S]*BLOCK_REASON: NOT_ASSIGNED_OR_INDEPENDENCE/);

    // 4. Independent Reviewer client takes and starts reviewer role (also rejects builder's claim).
    const takeReviewer = runPinned(
      trustedLauncher,
      ['run', '--cwd', reviewerClone, '--pin', pinCommit, '--base', 'origin/main', '--', 'order-take', 'reviewer', 'claude', '1'],
      { cwd: reviewerClone, env: { ...commonEnv, HS_AGENT: 'claude', HS_ROLE: 'reviewer' } },
    );
    assert.equal(takeReviewer.status, 0, takeReviewer.stderr || takeReviewer.stdout);
    const reviewerClaim = takeReviewer.stdout.match(/^REVIEWER_CLAIM:\s*([0-9a-f]{40,64})$/m)?.[1];
    assert.ok(reviewerClaim && reviewerClaim.length === expectedOidLen, `missing reviewer claim:\n${takeReviewer.stdout}`);
    assert.notEqual(reviewerClaim, builderClaim);

    const wrongRoleClaim = runPinned(
      trustedLauncher,
      ['run', '--cwd', reviewerClone, '--pin', pinCommit, '--base', 'origin/main', '--', 'order-start', 'reviewer', '1', builderClaim],
      { cwd: reviewerClone, env: { ...commonEnv, HS_AGENT: 'claude', HS_ROLE: 'reviewer', HS_CLAIM: builderClaim } },
    );
    assert.notEqual(wrongRoleClaim.status, 0, 'reviewer starting with builder claim must fail');
    assert.match(`${wrongRoleClaim.stdout}\n${wrongRoleClaim.stderr}`, /stale claim/i);

    const startReviewer = runPinned(
      trustedLauncher,
      ['run', '--cwd', reviewerClone, '--pin', pinCommit, '--base', 'origin/main', '--', 'order-start', 'reviewer', '1', reviewerClaim],
      { cwd: reviewerClone, env: { ...commonEnv, HS_AGENT: 'claude', HS_ROLE: 'reviewer', HS_CLAIM: reviewerClaim } },
    );
    assert.equal(startReviewer.status, 0, startReviewer.stderr || startReviewer.stdout);
    assert.match(startReviewer.stdout, /^REVIEWER_STATUS:\s*STARTED$/m);

    // 5. Round 1: Builder pushes [BUILD:READY:1], Reviewer responds with [REVIEW:FIX:1].
    git(builderClone, ['checkout', '-q', '-b', branch, 'origin/main']);
    fs.writeFileSync(path.join(builderClone, 'docs', 'drill-note.md'), '# Drill Note\n\ndraft v1\n', 'utf8');
    const ready1Notes = path.join(tmpBase, `ready1-${objectFormat}.txt`);
    fs.writeFileSync(ready1Notes, `Base: ${pinCommit}\nInitial drill draft.\n`, 'utf8');
    const staleReadyRes = runPinned(
      trustedLauncher,
      ['run', '--cwd', builderClone, '--pin', pinCommit, '--base', 'origin/main', '--', 'push-ready', branch, '1', 'Stale claim attempt', ready1Notes],
      { cwd: builderClone, env: { ...commonEnv, HS_AGENT: 'antigravity', HS_ROLE: 'builder', HS_CLAIM: staleClaim } },
    );
    assert.notEqual(staleReadyRes.status, 0, 'push-ready with stale claim must be rejected');

    const pushReady1 = runPinned(
      trustedLauncher,
      ['run', '--cwd', builderClone, '--pin', pinCommit, '--base', 'origin/main', '--', 'push-ready', branch, '1', 'Add initial drill note', ready1Notes],
      { cwd: builderClone, env: { ...commonEnv, HS_AGENT: 'antigravity', HS_ROLE: 'builder', HS_CLAIM: builderClaim } },
    );
    assert.equal(pushReady1.status, 0, pushReady1.stderr || pushReady1.stdout);
    const ready1Sha = git(builderClone, ['rev-parse', 'HEAD']);

    git(reviewerClone, ['fetch', '-q', 'origin', `+refs/heads/${branch}:refs/remotes/origin/${branch}`]);
    git(reviewerClone, ['checkout', '-q', '--detach', `origin/${branch}`]);
    assert.equal(git(reviewerClone, ['rev-parse', 'HEAD']), ready1Sha);
    const fix1Msg = writeReviewFile(path.join(tmpBase, `fix1-${objectFormat}.txt`), {
      verdict: '[REVIEW:FIX:1]',
      summary: 'Update drill note to final v2 (#1)',
      readySha: ready1Sha,
      baseSha: pinCommit,
      body: '[1-F1] Replace draft v1 with final v2.',
    });
    const stalePushRevRes = runPinned(
      trustedLauncher,
      ['run', '--cwd', reviewerClone, '--pin', pinCommit, '--base', 'origin/main', '--', 'push-review', branch, fix1Msg],
      { cwd: reviewerClone, env: { ...commonEnv, HS_AGENT: 'claude', HS_ROLE: 'reviewer', HS_CLAIM: staleClaim } },
    );
    assert.notEqual(stalePushRevRes.status, 0, 'push-review with stale claim must be rejected');

    const pushFix1 = runPinned(
      trustedLauncher,
      ['run', '--cwd', reviewerClone, '--pin', pinCommit, '--base', 'origin/main', '--', 'push-review', branch, fix1Msg],
      { cwd: reviewerClone, env: { ...commonEnv, HS_AGENT: 'claude', HS_ROLE: 'reviewer', HS_CLAIM: reviewerClaim } },
    );
    assert.equal(pushFix1.status, 0, pushFix1.stderr || pushFix1.stdout);
    const fix1Sha = git(reviewerClone, ['rev-parse', 'HEAD']);

    // 6. Round 2: Builder repairs and pushes [BUILD:READY:2]; Reviewer detects stale head, then issues [REVIEW:PASS] on new head.
    git(builderClone, ['fetch', '-q', 'origin', `+refs/heads/${branch}:refs/remotes/origin/${branch}`]);
    git(builderClone, ['merge', '--ff-only', `origin/${branch}`]);
    fs.writeFileSync(path.join(builderClone, 'docs', 'drill-note.md'), '# Drill Note\n\nfinal v2\n', 'utf8');
    const ready2Notes = path.join(tmpBase, `ready2-${objectFormat}.txt`);
    fs.writeFileSync(ready2Notes, `Base: ${pinCommit}\nAddressed [1-F1] by updating to final v2.\n`, 'utf8');
    const pushReady2 = runPinned(
      trustedLauncher,
      ['run', '--cwd', builderClone, '--pin', pinCommit, '--base', 'origin/main', '--', 'push-ready', branch, '2', 'Resolve FIX:1 in drill note', ready2Notes],
      { cwd: builderClone, env: { ...commonEnv, HS_AGENT: 'antigravity', HS_ROLE: 'builder', HS_CLAIM: builderClaim } },
    );
    assert.equal(pushReady2.status, 0, pushReady2.stderr || pushReady2.stdout);
    const ready2Sha = git(builderClone, ['rev-parse', 'HEAD']);
    assert.notEqual(ready2Sha, ready1Sha);

    // Reviewer still on old fix1Sha must be blocked with TIP_MOVED.
    const staleRevMsg = writeReviewFile(path.join(tmpBase, `stale-rev-${objectFormat}.txt`), {
      verdict: '[REVIEW:PASS]',
      summary: 'Stale head attempt (#1)',
      readySha: ready1Sha,
      baseSha: pinCommit,
    });
    const staleRevRes = runPinned(
      trustedLauncher,
      ['run', '--cwd', reviewerClone, '--pin', pinCommit, '--base', 'origin/main', '--', 'push-review', branch, staleRevMsg],
      { cwd: reviewerClone, env: { ...commonEnv, HS_AGENT: 'claude', HS_ROLE: 'reviewer', HS_CLAIM: reviewerClaim } },
    );
    assert.notEqual(staleRevRes.status, 0, 'review on stale branch head must be rejected');
    assert.match(`${staleRevRes.stdout}\n${staleRevRes.stderr}`, /TIP_MOVED/);

    // Reviewer fast-forwards to ready2Sha and reviews the new head.
    git(reviewerClone, ['fetch', '-q', 'origin', `+refs/heads/${branch}:refs/remotes/origin/${branch}`]);
    git(reviewerClone, ['checkout', '-q', '--detach', `origin/${branch}`]);
    assert.equal(git(reviewerClone, ['rev-parse', 'HEAD']), ready2Sha);
    assert.match(fs.readFileSync(path.join(reviewerClone, 'docs', 'drill-note.md'), 'utf8'), /final v2/);
    const passMsg = writeReviewFile(path.join(tmpBase, `pass-${objectFormat}.txt`), {
      verdict: '[REVIEW:PASS]',
      summary: 'Final v2 verified on new head; owner hold retained (#1)',
      readySha: ready2Sha,
      baseSha: pinCommit,
      merge: 'HOLD',
      deploy: 'NO',
    });
    const pushPass = runPinned(
      trustedLauncher,
      ['run', '--cwd', reviewerClone, '--pin', pinCommit, '--base', 'origin/main', '--', 'push-review', branch, passMsg],
      { cwd: reviewerClone, env: { ...commonEnv, HS_AGENT: 'claude', HS_ROLE: 'reviewer', HS_CLAIM: reviewerClaim } },
    );
    assert.equal(pushPass.status, 0, pushPass.stderr || pushPass.stdout);
    const passSha = git(reviewerClone, ['rev-parse', 'HEAD']);
    assert.equal(git(reviewerClone, ['rev-parse', `${passSha}^`]), ready2Sha, 'Round 2 PASS commit parent must be READY:2');
    const passBody = git(reviewerClone, ['log', '-1', '--format=%B', passSha]);
    assert.match(passBody, new RegExp(`^READY: ${ready2Sha}$`, 'm'), 'Round 2 PASS must tie to the new READY:2 commit');
    assert.match(passBody, /^MERGE: HOLD$/m);

    // 7. Trial verification (both verify-local-merge and pinned gate) passes without modifying worktree or refs.
    const vlmPass = runPinned(
      trustedLauncher,
      ['run', '--cwd', reviewerClone, '--pin', pinCommit, '--base', 'origin/main', '--', 'verify-local-merge', 'main', branch],
      { cwd: reviewerClone, env: commonEnv },
    );
    assert.equal(vlmPass.status, 0, vlmPass.stderr || vlmPass.stdout);
    assert.match(vlmPass.stdout, /RESULT:\s*PASS \(verification only; does NOT approve or merge\)/);
    assert.match(vlmPass.stdout, new RegExp(`HEAD_SHA:\\s*${passSha}`));
    assertCleanWorktree(reviewerClone, 'after verify-local-merge PASS');

    const gatePass = runPinned(
      trustedLauncher,
      ['gate', '--cwd', reviewerClone, '--pin', pinCommit, '--base', 'origin/main', '--candidate', `origin/${branch}`],
      { cwd: reviewerClone, env: commonEnv },
    );
    assert.equal(gatePass.status, 0, gatePass.stderr || gatePass.stdout);
    assert.match(gatePass.stdout, /FIXTURE_GATE_OK/);
    assert.match(gatePass.stdout, new RegExp(`TRUST_BOUNDARY:.*candidate=${passSha}.*verdict=tests-only status=0`));
    assertCleanWorktree(reviewerClone, 'after pinned gate PASS');

    // 7b. Negative: PASS alone cannot merge a held HUMAN_APPROVAL PR via merge-pr ([6-F1]).
    git(builderClone, ['fetch', '-q', 'origin', `+refs/heads/${branch}:refs/remotes/origin/${branch}`]);
    git(builderClone, ['merge', '--ff-only', `origin/${branch}`]);
    const heldMerge = runPinned(
      trustedLauncher,
      ['run', '--cwd', builderClone, '--pin', pinCommit, '--base', 'origin/main', '--', 'merge-pr', 'main', branch],
      { cwd: builderClone, env: { ...commonEnv, HS_AGENT: 'antigravity', HS_ROLE: 'builder', HS_CLAIM: builderClaim } },
    );
    assert.notEqual(heldMerge.status, 0, 'PASS alone must not merge a held HUMAN_APPROVAL PR');
    assert.match(`${heldMerge.stdout}\n${heldMerge.stderr}`, /MERGE_BLOCKED: owner approval and manual merge required/);
    assert.equal(git(bareDir, ['rev-parse', 'refs/heads/main']), pinCommit, 'bare origin main must remain unchanged');

    // 7c. Negative: Failed CI trial merge and failing pinned gate exit nonzero and leave caller worktree clean.
    const failBranch = 'feat/plan-1-fail-ci';
    git(builderClone, ['checkout', '-q', '-b', failBranch, 'origin/main']);
    fs.writeFileSync(path.join(builderClone, 'FAIL_GATE'), 'trigger failure\n', 'utf8');
    git(builderClone, ['add', 'FAIL_GATE']);
    git(builderClone, ['commit', '-m', 'add FAIL_GATE marker']);
    git(builderClone, ['push', '-q', 'origin', `HEAD:refs/heads/${failBranch}`]);

    const vlmFail = runPinned(
      trustedLauncher,
      ['run', '--cwd', reviewerClone, '--pin', pinCommit, '--base', 'origin/main', '--', 'verify-local-merge', 'main', failBranch],
      { cwd: reviewerClone, env: commonEnv },
    );
    assert.notEqual(vlmFail.status, 0, 'failing gate must fail verify-local-merge');
    assert.match(`${vlmFail.stdout}\n${vlmFail.stderr}`, /MERGE_BLOCKED_CI|FIXTURE_GATE_FAIL/);
    assertCleanWorktree(reviewerClone, 'after failed trial merge');
    assert.equal(git(bareDir, ['rev-parse', 'refs/heads/main']), pinCommit);

    const gateFail = runPinned(
      trustedLauncher,
      ['gate', '--cwd', reviewerClone, '--pin', pinCommit, '--base', 'origin/main', '--candidate', `origin/${failBranch}`],
      { cwd: reviewerClone, env: commonEnv },
    );
    assert.notEqual(gateFail.status, 0, 'failing gate must fail scripts/self-host.mjs gate');
    assert.match(`${gateFail.stdout}\n${gateFail.stderr}`, /FIXTURE_GATE_FAIL/);
    assert.match(gateFail.stdout, /TRUST_BOUNDARY:.*verdict=tests-only status=4/);
    assertCleanWorktree(reviewerClone, 'after failing pinned gate');

    // 7d. Negative: Stale approval after a changed HEAD is rejected.
    git(builderClone, ['checkout', '-q', branch]);
    fs.appendFileSync(path.join(builderClone, 'docs', 'drill-note.md'), '\nunreviewed edit\n', 'utf8');
    git(builderClone, ['add', 'docs/drill-note.md']);
    git(builderClone, ['commit', '-m', 'chore: unreviewed post-pass change']);
    git(builderClone, ['push', '-q', 'origin', `HEAD:refs/heads/${branch}`]);
    const postPassSha = git(builderClone, ['rev-parse', 'HEAD']);
    assert.notEqual(postPassSha, passSha);

    const staleMerge = runPinned(
      trustedLauncher,
      ['run', '--cwd', builderClone, '--pin', pinCommit, '--base', 'origin/main', '--', 'merge-pr', 'main', branch],
      { cwd: builderClone, env: { ...commonEnv, HS_AGENT: 'antigravity', HS_ROLE: 'builder', HS_CLAIM: builderClaim } },
    );
    assert.notEqual(staleMerge.status, 0, 'stale approval after changed HEAD must be rejected');
    assert.match(`${staleMerge.stdout}\n${staleMerge.stderr}`, /MERGE_BLOCKED:.*expected \[REVIEW:PASS\]/);
    assert.equal(git(bareDir, ['rev-parse', 'refs/heads/main']), pinCommit);

    // 8. Manual fixture merge of the APPROVED passSha (not postPassSha) and completion reconciliation.
    git(ownerClone, ['fetch', '-q', 'origin', `+refs/heads/${branch}:refs/remotes/origin/${branch}`]);
    git(ownerClone, ['checkout', '-q', 'main']);
    git(ownerClone, ['merge', '--squash', '--quiet', passSha]);
    git(ownerClone, ['commit', '-m', `feat: drill order #1 (squash ${passSha.slice(0, 7)})`]);
    git(ownerClone, ['push', '-q', 'origin', 'main']);
    const mergeSha = git(ownerClone, ['rev-parse', 'HEAD']);
    const mergedNote = fs.readFileSync(path.join(ownerClone, 'docs', 'drill-note.md'), 'utf8');
    assert.match(mergedNote, /final v2/);
    assert.equal(mergedNote.includes('unreviewed edit'), false, 'manual merge must only include approved passSha');

    const reconcile = runPinned(
      trustedLauncher,
      [
        'run', '--cwd', ownerClone, '--pin', pinCommit, '--base', 'origin/main', '--',
        'order-reconcile-done', '1', mergeSha, `Manual fixture merge of approved ${passSha.slice(0, 7)}; deploy=no`,
      ],
      { cwd: ownerClone, env: { ...commonEnv, HS_AGENT: 'antigravity', HS_ROLE: 'builder' } },
    );
    assert.equal(reconcile.status, 0, reconcile.stderr || reconcile.stdout);
    assert.match(reconcile.stdout, /ORDER_DONE:\s*1\b/);

    const statusRes = runPinned(
      trustedLauncher,
      ['run', '--cwd', ownerClone, '--pin', pinCommit, '--base', 'origin/main', '--', 'order-status', '1'],
      { cwd: ownerClone, env: { ...commonEnv, HS_AGENT: 'antigravity', HS_ROLE: 'builder' } },
    );
    assert.equal(statusRes.status, 0, statusRes.stderr || statusRes.stdout);
    assert.match(statusRes.stdout, /STATE:\s*DONE/);

    // Verify zero tracked drift and zero leaked temp directories.
    assertCleanWorktree(builderClone, 'final builderClone');
    assertCleanWorktree(reviewerClone, 'final reviewerClone');
    assertCleanWorktree(ownerClone, 'final ownerClone');
    const remainingTmp = fs.readdirSync(fixtureTmp);
    const leakedRuntimeDirs = remainingTmp.filter((name) => (
      name.startsWith('ai-workflow-self-host-')
      || name.startsWith('ai-workflow-gate-env-')
      || name.startsWith('hs-loader.')
      || name.startsWith('local-ci-')
      || name.startsWith('verify-local-ci.')
    ));
    assert.deepEqual(leakedRuntimeDirs, [], `fixture TMPDIR leaked runtime/gate dirs: ${leakedRuntimeDirs.join(', ')}`);
  });
}
