import assert from 'node:assert/strict';
import test from 'node:test';
import {
  evaluateBranchCleanup,
  parseCandidateBranch,
  parseCliArgs,
  runCleanup,
} from './cleanup-merged-branches.mjs';

test('parseCandidateBranch 只匹配 issue-<N>-* 与 release-v<ver>，绝不匹配 main/HEAD/archive/其他前缀', () => {
  assert.deepEqual(parseCandidateBranch('issue-40-foo'), {
    kind: 'issue',
    issueNumber: 40,
    branch: 'issue-40-foo',
  });
  assert.deepEqual(parseCandidateBranch('origin/release-v0.2.1'), {
    kind: 'release',
    version: '0.2.1',
    tagName: 'v0.2.1',
    branch: 'release-v0.2.1',
  });

  for (const ignored of [
    'main',
    'origin/main',
    'HEAD',
    'origin/HEAD',
    'archive/68-r1-xxx',
    'origin/archive/68-r1-xxx',
    'feat/other',
    'fix/issue-40',
    'release-0.2.1',
    'issue-abc-foo',
  ]) {
    assert.equal(parseCandidateBranch(ignored), null, ignored);
  }
});

test('evaluateBranchCleanup 正反例：issue 已合入/未合入、open/closed、open PR、非候选分支与 release tag', () => {
  const openPrHeads = new Set(['issue-99-open-pr']);
  const issueStates = new Map([
    [40, 'closed'],
    [74, 'open'],
    [75, 'open'],
    [99, 'closed'],
  ]);
  const existingTags = new Set(['v0.2.1']);

  // 1. issue-40-xxx 已合入 + Issue closed + 无 open PR -> 删除
  const case1 = evaluateBranchCleanup('issue-40-xxx', {
    isMerged: true,
    openPrHeads,
    issueStates,
    existingTags,
  });
  assert.equal(case1.eligible, true);
  assert.equal(case1.reason, 'merged-issue-closed');

  // 2. issue-74-xxx 已合入 + Issue open -> 保留
  const case2 = evaluateBranchCleanup('issue-74-xxx', {
    isMerged: true,
    openPrHeads,
    issueStates,
    existingTags,
  });
  assert.equal(case2.eligible, false);
  assert.equal(case2.reason, 'issue-open');

  // 3. issue-75-xxx 未合入 + Issue open -> 保留
  const case3 = evaluateBranchCleanup('issue-75-xxx', {
    isMerged: false,
    openPrHeads,
    issueStates,
    existingTags,
  });
  assert.equal(case3.eligible, false);
  assert.equal(case3.reason, 'not-merged');

  // 4. issue-99-open-pr 已合入 + Issue closed + 有 open PR -> 保留
  const case4 = evaluateBranchCleanup('issue-99-open-pr', {
    isMerged: true,
    openPrHeads,
    issueStates,
    existingTags,
  });
  assert.equal(case4.eligible, false);
  assert.equal(case4.reason, 'open-pr-exists');

  // 5. archive/68-r1-xxx / main / feat/other -> 即使已合入也绝对保留
  for (const protectedBranch of ['archive/68-r1-xxx', 'main', 'feat/other']) {
    const res = evaluateBranchCleanup(protectedBranch, {
      isMerged: true,
      openPrHeads,
      issueStates,
      existingTags,
    });
    assert.equal(res.eligible, false, protectedBranch);
    assert.equal(res.reason, 'ignored-pattern', protectedBranch);
  }

  // 6. release-v0.2.1 已合入 + Tag v0.2.1 存在 -> 删除；Tag 不存在 -> 保留
  const releaseOk = evaluateBranchCleanup('release-v0.2.1', {
    isMerged: true,
    openPrHeads,
    issueStates,
    existingTags,
  });
  assert.equal(releaseOk.eligible, true);
  assert.equal(releaseOk.reason, 'merged-tag-exists');

  const releaseNoTag = evaluateBranchCleanup('release-v0.2.2', {
    isMerged: true,
    openPrHeads,
    issueStates,
    existingTags,
  });
  assert.equal(releaseNoTag.eligible, false);
  assert.equal(releaseNoTag.reason, 'tag-missing');
});

test('runCleanup --dry-run 模式只输出计划删除列表而不执行删除，非 dry-run 执行 git push --delete', async () => {
  const remoteBranches = [
    'origin/HEAD',
    'origin/main',
    'origin/archive/68-r1-xxx',
    'origin/feat/other',
    'origin/issue-40-done',
    'origin/issue-74-open',
    'origin/issue-75-unmerged',
    'origin/issue-99-has-pr',
    'origin/release-v0.2.1',
    'origin/release-v0.2.2',
  ];
  const mergedSet = new Set([
    'main',
    'archive/68-r1-xxx',
    'feat/other',
    'issue-40-done',
    'issue-74-open',
    'issue-99-has-pr',
    'release-v0.2.1',
    'release-v0.2.2',
  ]);
  const issueMap = new Map([
    [40, 'closed'],
    [74, 'open'],
    [75, 'open'],
    [99, 'closed'],
  ]);

  function makeStubs() {
    const gitCalls = [];
    const logs = [];
    const execGit = args => {
      gitCalls.push(args);
      if (args[0] === 'for-each-ref' && args[2] === 'refs/remotes/origin') {
        return remoteBranches.join('\n');
      }
      if (args[0] === 'for-each-ref' && args[2] === 'refs/tags') {
        return 'v0.2.1\n';
      }
      if (args[0] === 'push' && args[1] === 'origin' && args[2] === '--delete') {
        return '';
      }
      throw new Error(`Unexpected git args: ${args.join(' ')}`);
    };
    const checkMerged = branch => mergedSet.has(branch);
    const fetchJson = async url => {
      if (url.includes('/pulls?state=open')) {
        return { status: 200, data: [{ head: { ref: 'issue-99-has-pr' } }] };
      }
      const m = /\/issues\/(\d+)$/.exec(url);
      if (m) {
        const state = issueMap.get(Number(m[1]));
        return state ? { status: 200, data: { state } } : { status: 404, data: null };
      }
      throw new Error(`Unexpected URL: ${url}`);
    };
    const logger = { log: msg => logs.push(msg) };
    return { gitCalls, logs, execGit, checkMerged, fetchJson, logger };
  }

  // Dry-run mode
  const dryStubs = makeStubs();
  const dryResult = await runCleanup({
    dryRun: true,
    repo: 'zhoujieh/miyoo-ux-canvas',
    token: 'test-token',
    ...dryStubs,
  });

  assert.deepEqual(
    dryResult.plannedDeletes.map(d => d.branch),
    ['issue-40-done', 'release-v0.2.1'],
  );
  assert.equal(dryResult.deleted.length, 0);
  assert.equal(
    dryStubs.gitCalls.some(args => args[0] === 'push' && args.includes('--delete')),
    false,
  );
  assert.equal(dryStubs.logs.length, 2);
  assert.ok(dryStubs.logs.every(line => line.startsWith('[dry-run]')));

  // Real mode
  const realStubs = makeStubs();
  const realResult = await runCleanup({
    dryRun: false,
    repo: 'zhoujieh/miyoo-ux-canvas',
    token: 'test-token',
    ...realStubs,
  });

  assert.deepEqual(
    realResult.deleted.map(d => d.branch),
    ['issue-40-done', 'release-v0.2.1'],
  );
  assert.deepEqual(
    realStubs.gitCalls.filter(args => args[0] === 'push'),
    [
      ['push', 'origin', '--delete', 'issue-40-done'],
      ['push', 'origin', '--delete', 'release-v0.2.1'],
    ],
  );
});

test('parseCliArgs 支持 --dry-run 与 DRY_RUN/CLEANUP_DRY_RUN 环境变量', () => {
  assert.deepEqual(parseCliArgs([], {}), { dryRun: false });
  assert.deepEqual(parseCliArgs(['--dry-run'], {}), { dryRun: true });
  assert.deepEqual(parseCliArgs([], { DRY_RUN: 'true' }), { dryRun: true });
  assert.deepEqual(parseCliArgs([], { CLEANUP_DRY_RUN: 'true' }), { dryRun: true });
  assert.deepEqual(parseCliArgs([], { DRY_RUN: 'false' }), { dryRun: false });
});
