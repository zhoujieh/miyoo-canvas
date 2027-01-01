import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  findBranchWorktree,
  formatSummary,
  getUnexpectedDirtyFiles,
  hasChangelogVersion,
  parseCliArgs,
  parsePorcelainStatusZ,
  parseWorktreeList,
  runPrepareStage,
  runPublishStage,
  runReleasePublish,
  validateChangelogSection,
} from './release-publish.mjs';

const repoRoot = fileURLToPath(new URL('../', import.meta.url));
const publishScript = path.join(repoRoot, 'scripts/release-publish.mjs');

function git(cwd, args) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trimEnd();
}

function writeJson(filePath, data) {
  mkdirSync(path.dirname(filePath), { recursive: true });
  writeFileSync(filePath, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
}

function readJson(filePath) {
  return JSON.parse(readFileSync(filePath, 'utf8'));
}

function createVersionFixture(rootDir, version = '1.0.0') {
  const pkgFiles = [
    ['package.json', { name: 'fixture', version, workspaces: ['packages/schema', 'packages/canvas', 'packages/server', 'packages/mcp', 'packages/plugin'] }],
    ['packages/schema/package.json', { name: '@miyoo/schema', version }],
    ['packages/canvas/package.json', { name: '@miyoo/canvas', version }],
    ['packages/server/package.json', { name: '@miyoo/server', version, dependencies: { '@miyoo/schema': version } }],
    ['packages/mcp/package.json', { name: '@miyoo/mcp', version, dependencies: { '@miyoo/schema': version } }],
    ['packages/plugin/package.json', { name: '@miyoo/plugin', version, dependencies: { '@miyoo/server': version } }],
    ['orca-plugin.json', { id: 'miyoo-canvas', version }],
    ['apps/site/package.json', { name: '@miyoo/canvas-site', version }],
  ];
  for (const [rel, data] of pkgFiles) {
    writeJson(path.join(rootDir, rel), data);
  }
  mkdirSync(path.join(rootDir, 'packages/server/src/domains/kernel'), { recursive: true });
  writeFileSync(
    path.join(rootDir, 'packages/server/src/domains/kernel/version.mjs'),
    `export const RUNTIME_VERSION = '${version}';\n`,
    'utf8',
  );
  writeJson(path.join(rootDir, 'package-lock.json'), {
    name: 'fixture',
    version,
    lockfileVersion: 3,
    packages: {
      '': { name: 'fixture', version },
      'packages/schema': { version },
      'packages/canvas': { version },
      'packages/server': { version, dependencies: { '@miyoo/schema': version } },
      'packages/mcp': { version, dependencies: { '@miyoo/schema': version } },
      'packages/plugin': { version, dependencies: { '@miyoo/server': version } },
    },
  });
  writeFileSync(path.join(rootDir, 'CHANGELOG.md'), `# Changelog\n\n## v${version}\n\n- init\n`, 'utf8');
  mkdirSync(path.join(rootDir, 'docs/release'), { recursive: true });
  writeFileSync(path.join(rootDir, 'docs/release/未发布变更.md'), '# 未发布变更\n', 'utf8');
}

function createIsolatedGitEnv() {
  const baseDir = mkdtempSync(path.join(tmpdir(), 'miyoo-release-pub-'));
  const remoteDir = path.join(baseDir, 'remote.git');
  const workDir = path.join(baseDir, 'repo');

  mkdirSync(remoteDir, { recursive: true });
  git(remoteDir, ['init', '--bare', '-b', 'main']);

  mkdirSync(workDir, { recursive: true });
  git(workDir, ['init', '-b', 'main']);
  git(workDir, ['config', 'user.name', 'Test Bot']);
  git(workDir, ['config', 'user.email', 'test@example.com']);
  git(workDir, ['remote', 'add', 'origin', remoteDir]);

  createVersionFixture(workDir, '1.0.0');
  git(workDir, ['add', '-A']);
  git(workDir, ['commit', '-m', 'chore: init fixture']);
  git(workDir, ['push', '-u', 'origin', 'main']);

  return {
    baseDir,
    remoteDir,
    workDir,
    cleanup() {
      rmSync(baseDir, { recursive: true, force: true });
    },
  };
}

function makeFakeReleaseBranch({ rootDir, branch }) {
  const version = readJson(path.join(rootDir, 'package.json')).version;
  const message = `release: ${version}`;
  let existing = null;
  try {
    existing = git(rootDir, ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}^{commit}`]).trim() || null;
  } catch {
    existing = null;
  }
  if (existing && git(rootDir, ['log', '-1', '--format=%s', existing]).trim() === message) {
    return { ok: true, branch, commitSha: existing, version };
  }
  const tree = git(rootDir, ['rev-parse', 'HEAD^{tree}']).trim();
  const commitSha = git(rootDir, ['commit-tree', tree, '-m', message]).trim();
  git(rootDir, ['update-ref', `refs/heads/${branch}`, commitSha]);
  return { ok: true, branch, commitSha, version };
}

test('parseCliArgs 解析全部支持的参数并校验非法输入', () => {
  assert.deepEqual(parseCliArgs(['--help']), {
    help: true,
    version: null,
    stage: 'all',
    from: null,
    push: true,
    pushMain: true,
    dryRun: false,
    json: false,
    rootDir: path.resolve(repoRoot),
  });

  const parsed = parseCliArgs([
    '0.10.2',
    '--stage=prepare',
    '--from', 'version/v0.10.2',
    '--no-push',
    '--no-main-push',
    '--dry-run',
    '--json',
    '--root', 'tmp-dir',
  ]);
  assert.equal(parsed.version, '0.10.2');
  assert.equal(parsed.stage, 'prepare');
  assert.equal(parsed.from, 'version/v0.10.2');
  assert.equal(parsed.push, false);
  assert.equal(parsed.pushMain, false);
  assert.equal(parsed.dryRun, true);
  assert.equal(parsed.json, true);
  assert.equal(parsed.rootDir, path.resolve('tmp-dir'));

  assert.throws(() => parseCliArgs(['v0.10.2']), /非法版本号/);
  assert.throws(() => parseCliArgs(['0.10.2', '--stage', 'invalid']), /不支持的阶段/);
  assert.throws(() => parseCliArgs(['0.10.2', '--unknown']), /不支持的参数/);
  assert.throws(() => parseCliArgs([]), /用法/);
});

test('hasChangelogVersion 严格匹配目标版本标题', () => {
  assert.equal(hasChangelogVersion('## 0.10.2\n- fix', '0.10.2'), true);
  assert.equal(hasChangelogVersion('## v0.10.2 - 2026-12-19\n- fix', '0.10.2'), true);
  assert.equal(hasChangelogVersion('## [0.10.2] 2026-12-19\n- fix', '0.10.2'), true);
  assert.equal(hasChangelogVersion('## [v0.10.2]\n- fix', '0.10.2'), true);
  assert.equal(hasChangelogVersion('## 0.10.20\n- fix', '0.10.2'), false);
  assert.equal(hasChangelogVersion('### 0.10.2\n- fix', '0.10.2'), false);
  assert.equal(hasChangelogVersion('## v0.10.1\n- fix', '0.10.2'), false);
});

test('parsePorcelainStatusZ 与 getUnexpectedDirtyFiles 正确放行日志并拦截源码改动', () => {
  const statusOut = ' M CHANGELOG.md\0 M docs/release/未发布变更.md\0R  new.js\0old.js\0?? extra.txt\0';
  const files = parsePorcelainStatusZ(statusOut);
  assert.deepEqual(files, ['CHANGELOG.md', 'docs/release/未发布变更.md', 'new.js', 'extra.txt']);
  assert.deepEqual(getUnexpectedDirtyFiles(files), ['new.js', 'extra.txt']);
  assert.deepEqual(getUnexpectedDirtyFiles(['CHANGELOG.md', 'docs/release/未发布变更.md']), []);
});

test('parseWorktreeList 与 findBranchWorktree 检测其他 worktree 占用 main', () => {
  const sample = [
    'worktree /tmp/repo-main',
    'HEAD 1111111111111111111111111111111111111111',
    'branch refs/heads/main',
    '',
    'worktree /tmp/repo-feat',
    'HEAD 2222222222222222222222222222222222222222',
    'branch refs/heads/version/v1.0.1',
    '',
  ].join('\n');
  const worktrees = parseWorktreeList(sample);
  assert.equal(worktrees.length, 2);
  assert.equal(findBranchWorktree(worktrees, 'main', '/tmp/repo-feat')?.path, '/tmp/repo-main');
  assert.equal(findBranchWorktree(worktrees, 'main', '/tmp/repo-main'), null);
});

test('prepare 阶段：拦截脏源码/缺日志、支持 dry-run、真实提交推送与幂等复用', () => {
  const env = createIsolatedGitEnv();
  try {
    git(env.workDir, ['checkout', '-b', 'version/v1.0.1']);

    // Missing CHANGELOG heading
    assert.throws(
      () => runPrepareStage({ version: '1.0.1', rootDir: env.workDir, dryRun: true }),
      /CHANGELOG\.md 缺少目标版本标题/,
    );

    // Unexpected dirty business file
    writeFileSync(path.join(env.workDir, 'CHANGELOG.md'), '# Changelog\n\n## v1.0.1\n\n### 优化与修复\n\n- **测试发布**：验证流程（#1）。\n', 'utf8');
    writeFileSync(path.join(env.workDir, 'src.js'), 'export const a = 1;\n', 'utf8');
    assert.throws(
      () => runPrepareStage({ version: '1.0.1', rootDir: env.workDir, dryRun: true }),
      /未预期的改动.*src\.js/,
    );
    rmSync(path.join(env.workDir, 'src.js'));

    // Dry-run does not bump or commit
    const dryRes = runPrepareStage({ version: '1.0.1', rootDir: env.workDir, dryRun: true });
    assert.equal(dryRes.dryRun, true);
    assert.equal(readJson(path.join(env.workDir, 'package.json')).version, '1.0.0');

    // Real prepare with mocked command runner
    const ranCommands = [];
    const prepRes = runPrepareStage({
      version: '1.0.1',
      rootDir: env.workDir,
      runCommand: (_cwd, cmd, args) => ranCommands.push(`${cmd} ${args.join(' ')}`),
    });
    assert.equal(prepRes.committed, true);
    assert.equal(readJson(path.join(env.workDir, 'package.json')).version, '1.0.1');
    assert.deepEqual(ranCommands, [
      'npm run build',
      'npm test',
      'npm run lint:full',
      'npm run check:coverage',
      'npm run check:conventions:dist',
    ]);
    assert.equal(git(env.workDir, ['log', '-1', '--format=%s']).trim(), 'release: prepare v1.0.1');
    assert.equal(
      git(env.remoteDir, ['rev-parse', 'refs/heads/version/v1.0.1']).trim(),
      prepRes.commitSha,
    );
    assert.ok(formatSummary(prepRes).split('\n').length <= 10);

    // Idempotent second prepare reuses HEAD
    const rerun = runPrepareStage({
      version: '1.0.1',
      rootDir: env.workDir,
      push: false,
      runCommand: () => {},
    });
    assert.equal(rerun.committed, false);
    assert.equal(rerun.commitSha, prepRes.commitSha);
  } finally {
    env.cleanup();
  }
});

test('publish 阶段：拦截非 main/脏区、--from 非快进合并、Tag 幂等与冲突、冲突自动 abort', () => {
  const env = createIsolatedGitEnv();
  try {
    // Must be on main
    git(env.workDir, ['checkout', '-b', 'version/v1.0.1']);
    writeFileSync(path.join(env.workDir, 'CHANGELOG.md'), '# Changelog\n\n## v1.0.1\n\n### 优化与修复\n\n- **测试发布**：验证流程（#1）。\n', 'utf8');
    runPrepareStage({
      version: '1.0.1',
      rootDir: env.workDir,
      runCommand: () => {},
    });
    assert.throws(
      () => runPublishStage({ version: '1.0.1', rootDir: env.workDir, push: false }),
      /必须在 main 分支运行/,
    );

    // Switch to main and reject dirty workspace
    git(env.workDir, ['checkout', 'main']);
    writeFileSync(path.join(env.workDir, 'dirty.txt'), 'x', 'utf8');
    assert.throws(
      () => runPublishStage({ version: '1.0.1', rootDir: env.workDir, push: false }),
      /工作区不干净/,
    );
    rmSync(path.join(env.workDir, 'dirty.txt'));

    // Dry-run publish with --from succeeds before merge
    const dryPub = runPublishStage({
      version: '1.0.1',
      rootDir: env.workDir,
      from: 'version/v1.0.1',
      dryRun: true,
    });
    assert.equal(dryPub.dryRun, true);
    assert.equal(readJson(path.join(env.workDir, 'package.json')).version, '1.0.0');

    // Real publish --from merges non-ff, tags, builds release branch, pushes all three refs
    const pubRes = runPublishStage({
      version: '1.0.1',
      rootDir: env.workDir,
      from: 'version/v1.0.1',
      runCommand: () => {},
      buildBranch: makeFakeReleaseBranch,
    });
    assert.equal(pubRes.merged, true);
    assert.equal(pubRes.tagName, 'v1.0.1');
    assert.equal(pubRes.tagReused, false);
    assert.equal(git(env.workDir, ['log', '-1', '--format=%s']).trim(), 'Merge version/v1.0.1: release v1.0.1');
    assert.notEqual(pubRes.releaseCommitSha, pubRes.commitSha);
    assert.equal(git(env.remoteDir, ['rev-parse', 'refs/heads/main']).trim(), pubRes.commitSha);
    assert.equal(git(env.remoteDir, ['rev-parse', 'refs/tags/v1.0.1']).trim(), pubRes.releaseCommitSha);
    assert.notEqual(git(env.remoteDir, ['rev-parse', 'refs/tags/v1.0.1']).trim(), pubRes.commitSha);
    assert.equal(git(env.remoteDir, ['rev-parse', 'refs/heads/release']).trim(), pubRes.releaseCommitSha);
    assert.ok(formatSummary(pubRes).split('\n').length <= 10);

    // Idempotent tag reuse when pointing to the same release commit
    const pubAgain = runPublishStage({
      version: '1.0.1',
      rootDir: env.workDir,
      push: false,
      runCommand: () => {},
      buildBranch: makeFakeReleaseBranch,
    });
    assert.equal(pubAgain.tagReused, true);

    // Tag pointing to main HEAD fails
    git(env.workDir, ['tag', '-f', 'v1.0.1', pubRes.commitSha]);
    assert.throws(
      () => runPublishStage({
        version: '1.0.1',
        rootDir: env.workDir,
        push: false,
        runCommand: () => {},
        buildBranch: makeFakeReleaseBranch,
      }),
      /指向其他提交/,
    );

    // Tag pointing to different commit fails
    const initialCommit = git(env.workDir, ['rev-list', '--max-parents=0', 'HEAD']).trim();
    git(env.workDir, ['tag', '-f', 'v1.0.1', initialCommit]);
    assert.throws(
      () => runPublishStage({ version: '1.0.1', rootDir: env.workDir, push: false, runCommand: () => {} }),
      /指向其他提交/,
    );
    git(env.workDir, ['tag', '-f', 'v1.0.1', pubRes.releaseCommitSha]);

    // Merge conflict aborts cleanly
    git(env.workDir, ['checkout', '-b', 'conflict-branch', initialCommit]);
    writeFileSync(path.join(env.workDir, 'CHANGELOG.md'), '# conflict A\n', 'utf8');
    git(env.workDir, ['add', 'CHANGELOG.md']);
    git(env.workDir, ['commit', '-m', 'conflict A']);
    git(env.workDir, ['checkout', 'main']);
    assert.throws(
      () => runPublishStage({
        version: '1.0.1',
        rootDir: env.workDir,
        from: 'conflict-branch',
        push: false,
        runCommand: () => {},
      }),
      /已中止合并/,
    );
    assert.equal(existsSync(path.join(env.workDir, '.git/MERGE_HEAD')), false);
    assert.equal(git(env.workDir, ['status', '--porcelain']).trim(), '');
  } finally {
    env.cleanup();
  }
});

test('all 模式：main 被其他 worktree 占用时 fail-fast 提示两步命令；未占用时自动合入发布', () => {
  const env = createIsolatedGitEnv();
  const extraWorktree = path.join(env.baseDir, 'wt-version');
  try {
    // Occupied main in another worktree
    git(env.workDir, ['worktree', 'add', '-b', 'version/v1.0.1', extraWorktree, 'main']);
    writeFileSync(path.join(extraWorktree, 'CHANGELOG.md'), '# Changelog\n\n## v1.0.1\n\n### 优化与修复\n\n- **测试发布**：验证流程（#1）。\n', 'utf8');
    assert.throws(
      () => runReleasePublish({ version: '1.0.1', stage: 'all', rootDir: extraWorktree, dryRun: true }),
      err => {
        assert.match(err.message, /--stage prepare/);
        assert.match(err.message, /--stage publish --from version\/v1\.0\.1/);
        return true;
      },
    );
    git(env.workDir, ['worktree', 'remove', '--force', extraWorktree]);
    git(env.workDir, ['branch', '-D', 'version/v1.0.1']);

    // Unoccupied main: prepare -> checkout main -> publish --from
    git(env.workDir, ['checkout', '-b', 'version/v1.0.1']);
    writeFileSync(path.join(env.workDir, 'CHANGELOG.md'), '# Changelog\n\n## v1.0.1\n\n### 优化与修复\n\n- **测试发布**：验证流程（#1）。\n', 'utf8');
    const allRes = runReleasePublish({
      version: '1.0.1',
      stage: 'all',
      rootDir: env.workDir,
      runCommand: () => {},
      buildBranch: makeFakeReleaseBranch,
    });
    assert.equal(allRes.branch, 'main');
    assert.equal(allRes.from, 'version/v1.0.1');
    assert.equal(allRes.publish.tagName, 'v1.0.1');
    assert.notEqual(allRes.publish.releaseCommitSha, allRes.publish.commitSha);
    assert.equal(git(env.remoteDir, ['rev-parse', 'refs/tags/v1.0.1']).trim(), allRes.publish.releaseCommitSha);
    assert.notEqual(git(env.remoteDir, ['rev-parse', 'refs/tags/v1.0.1']).trim(), allRes.publish.commitSha);
    assert.equal(readJson(path.join(env.workDir, 'package.json')).version, '1.0.1');
    assert.ok(formatSummary(allRes).split('\n').length <= 10);
  } finally {
    env.cleanup();
  }
});

test('validateChangelogSection 校验分组、8 条上限与单条 35 字正文上限，并兼容仓库当前 v0.12.8', () => {
  const realChangelog = readFileSync(path.join(repoRoot, 'CHANGELOG.md'), 'utf8');
  assert.deepEqual(validateChangelogSection(realChangelog, '0.12.8'), []);

  const missingGroup = '## v1.2.3\n\n- **标题**：没有分组\n';
  assert.ok(validateChangelogSection(missingGroup, '1.2.3').some(e => e.includes('### 新增功能')));

  const tooMany = [
    '## v1.2.3',
    '### 优化与修复',
    ...Array.from({ length: 9 }, (_, i) => `- **项${i + 1}**：简洁描述（#${i + 1}）。`),
  ].join('\n');
  assert.ok(validateChangelogSection(tooMany, '1.2.3').some(e => e.includes('总条目数超出上限：9 条')));

  const tooLong = [
    '## v1.2.3',
    '### 新增功能',
    `- **长项**：${'字'.repeat(36)}（#99）。`,
  ].join('\n');
  assert.ok(validateChangelogSection(tooLong, '1.2.3').some(e => e.includes('超过 35 字上限（36 字）')));

  const ok = [
    '## v1.2.3',
    '### 新增功能',
    `- **刚好**：${'字'.repeat(35)}（#99）。`,
  ].join('\n');
  assert.deepEqual(validateChangelogSection(ok, '1.2.3'), []);
});

test('publish 阶段：--no-main-push 仅推送 tag 和 release 分支，不推 main', () => {
  const env = createIsolatedGitEnv();
  try {
    const dryRes = runPublishStage({
      version: '1.0.0',
      rootDir: env.workDir,
      push: true,
      pushMain: false,
      dryRun: true,
    });
    assert.equal(dryRes.pushMain, false);
    assert.ok(dryRes.plan.includes('git push origin v1.0.0 release'));
    assert.ok(!dryRes.plan.some(step => step.includes('git push origin main')));

    const gitCalls = [];
    const realGit = (cwd, args) => {
      gitCalls.push(args);
      return execFileSync('git', args, {
        cwd,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    };

    const pubRes = runPublishStage({
      version: '1.0.0',
      rootDir: env.workDir,
      push: true,
      pushMain: false,
      runGit: realGit,
      runCommand: () => {},
      buildBranch: makeFakeReleaseBranch,
    });
    assert.equal(pubRes.pushMain, false);
    const pushCall = gitCalls.find(args => args[0] === 'push');
    assert.deepEqual(pushCall, ['push', 'origin', 'v1.0.0', 'release']);
    assert.equal(git(env.remoteDir, ['rev-parse', 'refs/tags/v1.0.0']).trim(), pubRes.releaseCommitSha);
    assert.equal(git(env.remoteDir, ['rev-parse', 'refs/heads/release']).trim(), pubRes.releaseCommitSha);
  } finally {
    env.cleanup();
  }
});

test('CLI --help 正常退出并输出用法', () => {
  const out = execFileSync(process.execPath, [publishScript, '--help'], { encoding: 'utf8' });
  assert.match(out, /release:publish/);
});
