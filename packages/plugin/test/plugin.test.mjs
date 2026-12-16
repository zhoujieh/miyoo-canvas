import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { resolvePluginRoot } from '../src/main.mjs';
import { categorizeReleaseNotes, loadPluginChangelog, parseChangelogEntries } from '../src/changelog-helper.mjs';
import { ensureServerForOpen, extractCliError } from '../src/canvas-open-helper.mjs';
import { isBuiltinExampleProject } from '@miyoo/server/control';

const pkgRoot = fileURLToPath(new URL('..', import.meta.url));
const repoRoot = fileURLToPath(new URL('../../..', import.meta.url));

test('resolvePluginRoot 同时兼容源码包路径与精简发布布局', async () => {
  const tmp = await mkdtemp(path.join(tmpdir(), 'miyoo-plugin-root-'));
  try {
    const releaseWorkerDir = path.join(tmp, 'release', 'worker');
    await mkdir(releaseWorkerDir, { recursive: true });
    await writeFile(path.join(tmp, 'release', 'orca-plugin.json'), '{}', 'utf8');
    assert.equal(resolvePluginRoot(releaseWorkerDir), path.join(tmp, 'release'));

    const monoSrcDir = path.join(tmp, 'mono', 'packages', 'plugin', 'src');
    await mkdir(monoSrcDir, { recursive: true });
    await writeFile(path.join(tmp, 'mono', 'orca-plugin.json'), '{}', 'utf8');
    assert.equal(resolvePluginRoot(monoSrcDir), path.join(tmp, 'mono'));

    assert.equal(resolvePluginRoot(path.join(pkgRoot, 'src')), repoRoot.replace(/\/$/, ''));
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test('packages/plugin 源码不再使用相对路径直连服务端内部文件', async () => {
  const mainSource = await readFile(path.join(pkgRoot, 'src', 'main.mjs'), 'utf8');
  assert.doesNotMatch(mainSource, /\.\.\/.*packages\/server\/src/);
  assert.match(mainSource, /from\s+['"]@miyoo\/server\/control['"]/);
  assert.match(mainSource, /from\s+['"]@miyoo\/server\/project-location['"]/);
  assert.match(mainSource, /from\s+['"]@miyoo\/server\/version['"]/);
});

test('构建后的 plugin/dist 产物可在无 node_modules 的隔离目录独立导入执行', async () => {
  const distMain = path.join(pkgRoot, 'dist', 'main.mjs');
  const distRunner = path.join(pkgRoot, 'dist', 'update-runner.mjs');
  const mainCode = await readFile(distMain, 'utf8');
  const runnerCode = await readFile(distRunner, 'utf8');

  for (const code of [mainCode, runnerCode]) {
    assert.doesNotMatch(code, /from\s+['"]@miyoo\//);
    assert.doesNotMatch(code, /from\s+['"]\.\.?\//);
  }

  const tmp = await mkdtemp(path.join(tmpdir(), 'miyoo-plugin-isolated-'));
  try {
    const workerDir = path.join(tmp, 'worker');
    await mkdir(workerDir, { recursive: true });
    await writeFile(path.join(tmp, 'orca-plugin.json'), '{}', 'utf8');
    await copyFile(distMain, path.join(workerDir, 'main.mjs'));
    await copyFile(distRunner, path.join(workerDir, 'update-runner.mjs'));

    const isolatedMainUrl = pathToFileURL(path.join(workerDir, 'main.mjs')).href;
    const out = execFileSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `import activate, { resolvePluginRoot, createServerController } from ${JSON.stringify(isolatedMainUrl)}; console.log(JSON.stringify({ hasActivate: typeof activate === 'function', hasController: typeof createServerController === 'function', root: resolvePluginRoot() }));`,
      ],
      { encoding: 'utf8', cwd: tmp },
    );
    const parsed = JSON.parse(out.trim());
    assert.equal(parsed.hasActivate, true);
    assert.equal(parsed.hasController, true);
    assert.equal(path.basename(parsed.root), path.basename(tmp));
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test('changelog-helper 正确解析 CHANGELOG 与 Release 正文并归类为新增功能与优化修复', async () => {
  const sampleMd = `# 版本更新记录

## [v0.3.3] - 2026-12-16

- 新增侧边栏原生组件与更新日志展示
- 修复精简发布包冷启动无示例导致服务无法启动的问题
- 升级提示：请重启本地画布服务

## [v0.3.2] - 2026-12-16

- 优化左下角多 Agent 头像叠放
- 恢复按 V 键直接进入元素编辑模式
`;
  const entries = parseChangelogEntries(sampleMd);
  assert.equal(entries.length, 2);
  assert.equal(entries[0].version, '0.3.3');
  assert.deepEqual(entries[0].features, ['新增侧边栏原生组件与更新日志展示']);
  assert.deepEqual(entries[0].fixes, ['修复精简发布包冷启动无示例导致服务无法启动的问题']);
  assert.deepEqual(entries[0].upgradeTips, ['请重启本地画布服务']);

  const remote = categorizeReleaseNotes('### 新增功能\n- 支持主题跟随\n### 优化与修复\n- 修复打开画布无提示');
  assert.deepEqual(remote.features, ['支持主题跟随']);
  assert.deepEqual(remote.fixes, ['修复打开画布无提示']);

  const loaded = await loadPluginChangelog(repoRoot, '0.3.2');
  assert.equal(loaded.current?.version, '0.3.2');
  assert.ok(loaded.history.length >= 1);
});

test('canvas-open-helper 在服务跳过或抛错时不吞错并返回明确中文错误', async () => {
  const skippedRes = await ensureServerForOpen({
    origin: 'http://127.0.0.1:0',
    fetchStatus: async () => null,
    controller: {
      ensureServerRunning: async () => ({ action: 'skipped', status: null }),
      refreshStatusBar: async () => null,
    },
  });
  assert.equal(skippedRes.ok, false);
  assert.match(skippedRes.error, /无法启动本地画布服务/);

  const throwRes = await ensureServerForOpen({
    origin: 'http://127.0.0.1:0',
    fetchStatus: async () => null,
    controller: {
      ensureServerRunning: async () => { throw new Error('EACCES'); },
      refreshStatusBar: async () => null,
    },
  });
  assert.equal(throwRes.ok, false);
  assert.match(throwRes.error, /EACCES/);

  assert.equal(extractCliError({ stderr: JSON.stringify({ error: { message: 'worktree not found' } }) }, 'fallback'), 'worktree not found');
  assert.equal(extractCliError({ stderr: 'plain error line\nsecond' }, 'fallback'), 'plain error line');
});

test('isBuiltinExampleProject 识别仓库与精简发布包内的 assets/starter-project', async () => {
  const repoStarter = path.join(repoRoot, 'assets', 'starter-project');
  assert.equal(await isBuiltinExampleProject(repoStarter, { pluginRoot: repoRoot }), true);

  const tmp = await mkdtemp(path.join(tmpdir(), 'miyoo-starter-marker-'));
  try {
    const releaseStarter = path.join(tmp, 'assets', 'starter-project');
    await mkdir(path.join(releaseStarter, 'canvas'), { recursive: true });
    await writeFile(path.join(tmp, 'orca-plugin.json'), JSON.stringify({ id: 'miyoo-ux-canvas' }), 'utf8');
    await writeFile(path.join(releaseStarter, 'canvas', 'canvas.json'), '{"schema":"miyoo/0"}', 'utf8');
    assert.equal(await isBuiltinExampleProject(releaseStarter), true);
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});
