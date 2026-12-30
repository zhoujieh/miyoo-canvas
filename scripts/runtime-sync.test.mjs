import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { DEFAULT_SERVER_PORT } from '@miyoo/server/project-location';
import { RUNTIME_VERSION } from '@miyoo/server/version';
import { ensureRuntimeDropped } from '../packages/plugin/src/runtime-dropper.mjs';
import { compareSemver } from '../packages/plugin/src/update-helper.mjs';
import {
  collectRunningProjects,
  defaultVerifyGitSource,
  formatSummary,
  parseCliArgs,
  resolveLocalSyncVersion,
  runRuntimeSync,
} from './runtime-sync.mjs';

const repoRoot = fileURLToPath(new URL('../', import.meta.url));
const syncScript = path.join(repoRoot, 'scripts/runtime-sync.mjs');

function writeFile(filePath, content) {
  mkdirSync(path.dirname(filePath), { recursive: true });
  writeFileSync(filePath, content, 'utf8');
}

function createPluginDistFixture(rootDir, { version = '0.15.0', marker = 'v1' } = {}) {
  writeFile(path.join(rootDir, 'packages/mcp/dist/mcp-stdio.mjs'), `// mcp ${marker}\n`);
  writeFile(path.join(rootDir, 'packages/mcp/dist/guide.md'), `# guide ${marker}\n`);
  writeFile(path.join(rootDir, 'packages/mcp/dist/schema/canvas.schema.json'), `{"title":"${marker}"}\n`);
  writeFile(
    path.join(rootDir, 'packages/mcp/dist/runtime-manifest.json'),
    JSON.stringify({ version, requiredFiles: ['mcp-stdio.mjs', 'guide.md', 'server/server.mjs'] }, null, 2),
  );
  writeFile(path.join(rootDir, 'packages/server/dist/server.mjs'), `// server ${marker}\n`);
  writeFile(path.join(rootDir, 'packages/server/dist/bridge.js'), `// bridge ${marker}\n`);
  writeFile(path.join(rootDir, 'packages/server/dist/schema/canvas.schema.json'), `{"title":"${marker}"}\n`);
  writeFile(path.join(rootDir, 'packages/canvas/dist/index.html'), `<html>${marker}</html>\n`);
  writeFile(path.join(rootDir, 'packages/canvas/dist/workspace.js'), `console.log("${marker}");\n`);
  writeFile(path.join(rootDir, 'packages/canvas/dist/workspace.css'), `body{content:"${marker}"}\n`);
}

test('parseCliArgs 解析全部支持的参数并拦截隔离预览端口与非法值', () => {
  assert.deepEqual(parseCliArgs([]), {
    help: false,
    dryRun: false,
    build: true,
    restart: true,
    allowNonMain: false,
    port: DEFAULT_SERVER_PORT,
    json: false,
  });

  const parsed = parseCliArgs(['--dry-run', '--no-build', '--no-restart', '--allow-non-main', '--port', '49100', '--json']);
  assert.deepEqual(parsed, {
    help: false,
    dryRun: true,
    build: false,
    restart: false,
    allowNonMain: true,
    port: 49100,
    json: true,
  });

  assert.equal(parseCliArgs(['--port=49101']).port, 49101);
  assert.equal(parseCliArgs(['--help']).help, true);

  assert.throws(() => parseCliArgs(['--port', String(DEFAULT_SERVER_PORT + 1)]), /禁止对隔离开发预览端口/);
  assert.throws(() => parseCliArgs(['--port', '0']), /超出范围/);
  assert.throws(() => parseCliArgs(['--port', 'abc']), /参数无效/);
  assert.throws(() => parseCliArgs(['--unknown']), /不支持的参数/);
});

test('collectRunningProjects 合并主项目与已登记项目并去重补全字段', () => {
  const projects = collectRunningProjects({
    projectDir: '/tmp/proj-a',
    profileDir: '/tmp/profile-a',
    slug: 'alpha',
    projects: [
      { projectDir: '/tmp/proj-a', title: 'Alpha Title', slug: 'alpha' },
      { projectDir: '/tmp/proj-b', profileDir: '/tmp/profile-b', slug: 'beta', title: 'Beta Title' },
    ],
  });
  assert.deepEqual(projects, [
    { projectDir: '/tmp/proj-a', profileDir: '/tmp/profile-a', slug: 'alpha', title: 'Alpha Title' },
    { projectDir: '/tmp/proj-b', profileDir: '/tmp/profile-b', slug: 'beta', title: 'Beta Title' },
  ]);
});

test('ensureRuntimeDropped 支持 force 强制重落盘并按需写入 source/commit 且不改 version', async () => {
  const tempHome = mkdtempSync(path.join(tmpdir(), 'miyoo-drop-force-'));
  const pluginDir = mkdtempSync(path.join(tmpdir(), 'miyoo-plugin-fixture-'));
  const prevHome = process.env.MIYOO_HOME;
  process.env.MIYOO_HOME = tempHome;
  try {
    createPluginDistFixture(pluginDir, { version: '0.15.0', marker: 'first' });
    const first = await ensureRuntimeDropped(pluginDir);
    assert.equal(first.updated, true);
    const firstRelease = readlinkSync(path.join(tempHome, 'runtime', 'current'));
    const firstVersion = JSON.parse(readFileSync(path.join(tempHome, 'runtime', 'version.json'), 'utf8'));
    assert.equal(firstVersion.version, '0.15.0');
    assert.equal(firstVersion.source, undefined);
    assert.equal(firstVersion.commit, undefined);

    // Same version without force skips update
    createPluginDistFixture(pluginDir, { version: '0.15.0', marker: 'second' });
    const skipped = await ensureRuntimeDropped(pluginDir);
    assert.equal(skipped.updated, false);
    assert.match(readFileSync(path.join(tempHome, 'runtime', 'canvas-dist', 'index.html'), 'utf8'), /first/);

    // Same version with force replaces release and records source/commit
    const forced = await ensureRuntimeDropped(pluginDir, {
      force: true,
      source: 'local-main',
      commit: 'abc1234',
    });
    assert.equal(forced.updated, true);
    const secondRelease = readlinkSync(path.join(tempHome, 'runtime', 'current'));
    assert.notEqual(secondRelease, firstRelease);
    assert.match(readFileSync(path.join(tempHome, 'runtime', 'canvas-dist', 'index.html'), 'utf8'), /second/);
    const forcedVersion = JSON.parse(readFileSync(path.join(tempHome, 'runtime', 'version.json'), 'utf8'));
    assert.equal(forcedVersion.version, '0.15.0');
    assert.equal(forcedVersion.source, 'local-main');
    assert.equal(forcedVersion.commit, 'abc1234');
  } finally {
    if (prevHome === undefined) delete process.env.MIYOO_HOME;
    else process.env.MIYOO_HOME = prevHome;
    rmSync(tempHome, { recursive: true, force: true });
    rmSync(pluginDir, { recursive: true, force: true });
  }
});

test('runRuntimeSync --dry-run 只输出计划，不触发构建、落盘或重启', async () => {
  const calls = [];
  const res = await runRuntimeSync({
    rootDir: '/tmp/fake-repo',
    port: 49200,
    build: true,
    restart: true,
    dryRun: true,
    deps: {
      canvasOriginFor: port => `http://miyoo.localhost:${port}`,
      runtimeDir: () => '/tmp/fake-miyoo/runtime',
      fetchServerStatus: async () => ({
        ok: true,
        pid: 1234,
        projectDir: '/tmp/proj-a',
        profileDir: '/tmp/prof-a',
        slug: 'alpha',
        projects: [
          { projectDir: '/tmp/proj-a', profileDir: '/tmp/prof-a', slug: 'alpha', title: 'Alpha' },
          { projectDir: '/tmp/proj-b', profileDir: null, slug: 'beta', title: 'Beta' },
        ],
      }),
      readServerLock: async () => ({ pid: 1234, port: 49200 }),
      getShortSha: () => 'deadbeef',
      runBuild: () => calls.push('build'),
      ensureRuntimeDropped: async () => calls.push('drop'),
      stopRunningServer: async () => calls.push('stop'),
      ensureProjectServer: async () => calls.push('start'),
    },
  });

  assert.equal(res.dryRun, true);
  assert.equal(res.wasRunning, true);
  assert.equal(res.shouldRestart, true);
  assert.equal(res.projects.length, 2);
  assert.equal(res.commit, 'deadbeef');
  assert.deepEqual(calls, []);
  assert.match(formatSummary(res), /\[DRY-RUN\]/);
});

test('runRuntimeSync 强制落盘并按主项目+已登记项目顺序平滑重启与复核状态', async () => {
  const calls = [];
  let statusChecks = 0;
  const res = await runRuntimeSync({
    rootDir: '/tmp/fake-repo',
    port: 49201,
    build: true,
    restart: true,
    dryRun: false,
    deps: {
      canvasOriginFor: port => `http://miyoo.localhost:${port}`,
      runtimeDir: () => '/tmp/fake-miyoo/runtime',
      fetchServerStatus: async () => {
        statusChecks += 1;
        if (statusChecks === 1) {
          return {
            ok: true,
            pid: 1001,
            projectDir: '/tmp/proj-a',
            profileDir: '/tmp/prof-a',
            slug: 'alpha',
            projects: [
              { projectDir: '/tmp/proj-a', profileDir: '/tmp/prof-a', slug: 'alpha', title: 'Alpha' },
              { projectDir: '/tmp/proj-b', profileDir: '/tmp/prof-b', slug: 'beta', title: 'Beta' },
            ],
          };
        }
        return { ok: true, pid: 2002, version: '0.15.0' };
      },
      readServerLock: async () => ({ pid: 1001, port: 49201, token: 'tok' }),
      getShortSha: () => 'cafebabe',
      runBuild: () => calls.push({ step: 'build' }),
      ensureRuntimeDropped: async (root, opts) => {
        calls.push({ step: 'drop', root, opts });
        return { runtime: '/tmp/fake-miyoo/runtime', updated: true, version: '0.15.0', release: '0.15.0-tok' };
      },
      stopRunningServer: async args => {
        calls.push({ step: 'stop', port: args.port });
        return true;
      },
      ensureProjectServer: async args => {
        calls.push({
          step: 'start',
          projectDir: args.projectDir,
          profileDir: args.profileDir,
          slug: args.slug,
          title: args.title,
          port: args.port,
          serverScript: args.serverScript,
          canvasDist: args.canvasDist,
        });
        return { action: 'started' };
      },
    },
  });

  assert.equal(res.restarted, true);
  assert.deepEqual(res.verifiedStatus, { ok: true, pid: 2002, version: '0.15.0' });
  assert.deepEqual(calls.map(c => c.step), ['build', 'drop', 'stop', 'start', 'start']);
  assert.deepEqual(calls[1].opts, {
    version: resolveLocalSyncVersion(RUNTIME_VERSION, 'cafebabe'),
    force: true,
    source: 'local-main',
    commit: 'cafebabe',
  });
  assert.equal(calls[3].slug, 'alpha');
  assert.equal(calls[3].serverScript, path.join('/tmp/fake-miyoo/runtime', 'server', 'server.mjs'));
  assert.equal(calls[3].canvasDist, path.join('/tmp/fake-miyoo/runtime', 'canvas-dist'));
  assert.equal(calls[4].slug, 'beta');
  assert.equal(calls[4].profileDir, '/tmp/prof-b');
});

test('CLI --help 正常退出并输出用法', () => {
  const out = execFileSync(process.execPath, [syncScript, '--help'], { encoding: 'utf8' });
  assert.match(out, /runtime:sync/);
});

test('#297 runRuntimeSync Git 守卫拦截 linked worktree / 非 main 分支并允许 --allow-non-main 如实标记 source', async () => {
  const baseDeps = {
    canvasOriginFor: port => `http://miyoo.localhost:${port}`,
    runtimeDir: () => '/tmp/fake-miyoo/runtime',
    fetchServerStatus: async () => null,
    readServerLock: async () => null,
    getShortSha: () => '1234567',
    runBuild: () => {},
    ensureRuntimeDropped: async (_root, opts) => ({
      runtime: '/tmp/fake-miyoo/runtime',
      updated: true,
      version: '0.17.0',
      release: `0.17.0-${opts.source}`,
    }),
  };

  // 1) 反向：linked worktree 拦截（即使 allowNonMain: true）
  await assert.rejects(
    () => runRuntimeSync({
      rootDir: '/tmp/fake-worktree',
      port: 49210,
      build: false,
      allowNonMain: true,
      deps: {
        ...baseDeps,
        verifyGitSource: () => {
          throw new Error('禁止在 linked git worktree 子工作区执行 runtime:sync；请改用 npm run preview');
        },
      },
    }),
    /linked git worktree.*npm run preview/,
  );

  // 2) 反向：非 main 分支默认拦截
  await assert.rejects(
    () => runRuntimeSync({
      rootDir: '/tmp/fake-repo',
      port: 49210,
      build: false,
      allowNonMain: false,
      deps: {
        ...baseDeps,
        verifyGitSource: (_root, { allowNonMain }) => {
          if (!allowNonMain) throw new Error('禁止在非 main 分支（当前：feat/demo）执行 runtime:sync');
          return { branch: 'feat/demo', isMain: false, isWorktree: false, source: 'local-branch:feat/demo' };
        },
      },
    }),
    /非 main 分支/,
  );

  // 3) 正向：allowNonMain 放行且 source 如实记录 local-branch:<branch>（不伪造 local-main）
  let droppedOpts = null;
  const res = await runRuntimeSync({
    rootDir: '/tmp/fake-repo',
    port: 49210,
    build: false,
    allowNonMain: true,
    deps: {
      ...baseDeps,
      verifyGitSource: () => ({
        branch: 'feat/demo',
        isMain: false,
        isWorktree: false,
        source: 'local-branch:feat/demo',
      }),
      ensureRuntimeDropped: async (_root, opts) => {
        droppedOpts = opts;
        return { runtime: '/tmp/fake-miyoo/runtime', updated: true, version: '0.17.0', release: '0.17.0-r' };
      },
    },
  });
  assert.equal(res.source, 'local-branch:feat/demo');
  assert.equal(droppedOpts.source, 'local-branch:feat/demo');

  // 4) 真实 Git 仓库验证 defaultVerifyGitSource（main / 非 main / linked worktree）
  const tmpGit = mkdtempSync(path.join(tmpdir(), 'miyoo-sync-git-guard-'));
  const mainRepo = path.join(tmpGit, 'repo');
  const linkedWt = path.join(tmpGit, 'wt');
  try {
    mkdirSync(mainRepo, { recursive: true });
    execFileSync('git', ['init', '-b', 'main'], { cwd: mainRepo });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: mainRepo });
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: mainRepo });
    writeFileSync(path.join(mainRepo, 'README.md'), 'hi\n', 'utf8');
    execFileSync('git', ['add', 'README.md'], { cwd: mainRepo });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: mainRepo });

    assert.equal(defaultVerifyGitSource(mainRepo).source, 'local-main');

    execFileSync('git', ['checkout', '-b', 'feat/guard-check'], { cwd: mainRepo });
    assert.throws(() => defaultVerifyGitSource(mainRepo), /非 main 分支/);
    assert.equal(
      defaultVerifyGitSource(mainRepo, { allowNonMain: true }).source,
      'local-branch:feat/guard-check',
    );

    execFileSync('git', ['checkout', 'main'], { cwd: mainRepo });
    execFileSync('git', ['worktree', 'add', '-b', 'feat/wt-check', linkedWt], { cwd: mainRepo });
    assert.throws(() => defaultVerifyGitSource(linkedWt), /linked git worktree/);
    assert.throws(() => defaultVerifyGitSource(linkedWt, { allowNonMain: true }), /linked git worktree/);
  } finally {
    rmSync(tmpGit, { recursive: true, force: true });
  }
});

test('#297 ensureRuntimeDropped 非 force 高版本防倒退、linked worktree 拦截、无 .git 正式插件放行', async () => {
  const tempHome = mkdtempSync(path.join(tmpdir(), 'miyoo-drop-guard-'));
  const pluginDir = mkdtempSync(path.join(tmpdir(), 'miyoo-plugin-guard-'));
  const prevHome = process.env.MIYOO_HOME;
  process.env.MIYOO_HOME = tempHome;
  try {
    // 1) 无 .git 的正式安装版插件正常落盘 0.17.0
    createPluginDistFixture(pluginDir, { version: '0.17.0', marker: 'v17' });
    const first = await ensureRuntimeDropped(pluginDir);
    assert.equal(first.updated, true);
    assert.equal(first.version, '0.17.0');

    // 2) 非 force 时低版本 0.16.3 不得倒退覆盖已安装的 0.17.0
    createPluginDistFixture(pluginDir, { version: '0.16.3', marker: 'v16' });
    const downgraded = await ensureRuntimeDropped(pluginDir);
    assert.equal(downgraded.updated, false);
    assert.equal(downgraded.version, '0.17.0');
    assert.equal(downgraded.skippedReason, 'older-version');
    const verAfterDowngrade = JSON.parse(readFileSync(path.join(tempHome, 'runtime', 'version.json'), 'utf8'));
    assert.equal(verAfterDowngrade.version, '0.17.0');

    // 3) 非 force 时 linked worktree（pluginRoot/.git 为普通文件）即使版本号更高也不得覆盖已安装 runtime
    createPluginDistFixture(pluginDir, { version: '0.18.0', marker: 'v18-wt' });
    writeFileSync(path.join(pluginDir, '.git'), 'gitdir: /fake/main/.git/worktrees/wt\n', 'utf8');
    const fromWt = await ensureRuntimeDropped(pluginDir);
    assert.equal(fromWt.updated, false);
    assert.equal(fromWt.version, '0.17.0');
    assert.equal(fromWt.skippedReason, 'linked-worktree');
    const verAfterWt = JSON.parse(readFileSync(path.join(tempHome, 'runtime', 'version.json'), 'utf8'));
    assert.equal(verAfterWt.version, '0.17.0');

    // 4) 移除 .git（模拟无 .git 正式插件）后，更高版本 0.18.0 正常放行升级
    rmSync(path.join(pluginDir, '.git'), { force: true });
    const upgraded = await ensureRuntimeDropped(pluginDir);
    assert.equal(upgraded.updated, true);
    assert.equal(upgraded.version, '0.18.0');
    const verAfterUpgrade = JSON.parse(readFileSync(path.join(tempHome, 'runtime', 'version.json'), 'utf8'));
    assert.equal(verAfterUpgrade.version, '0.18.0');
  } finally {
    if (prevHome === undefined) delete process.env.MIYOO_HOME;
    else process.env.MIYOO_HOME = prevHome;
    rmSync(tempHome, { recursive: true, force: true });
    rmSync(pluginDir, { recursive: true, force: true });
  }
});

test('resolveLocalSyncVersion 生成兼容旧插件防回滚且不阻挡未来正式版的 SemVer', () => {
  const syncVer = resolveLocalSyncVersion('0.17.0', 'abc12345');
  assert.equal(syncVer, '0.17.1-local.abc12345');
  assert.ok(compareSemver(syncVer, '0.17.0') > 0);
  assert.ok(compareSemver(syncVer, '0.17.1') < 0);
  assert.ok(compareSemver(syncVer, '0.18.0') < 0);
});
