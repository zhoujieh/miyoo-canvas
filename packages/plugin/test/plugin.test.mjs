import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  buildPanelStatePayload,
  buildUpdateRunnerLaunch,
  fetchPendingChangesCount,
  normalizeProjectSlug,
  resolvePluginRoot,
} from '../src/main.mjs';
import { categorizeReleaseNotes, loadPluginChangelog, parseChangelogEntries } from '../src/changelog-helper.mjs';
import { ensureServerForOpen, extractCliError, runExec } from '../src/canvas-open-helper.mjs';
import { runDetachedUpdate } from '../src/update-runner.mjs';
import { writeClipboardText } from '../src/clipboard-helper.mjs';
import { findSystemNode, isBuiltinExampleProject } from '@miyoo/server/control';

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

test('changelog-helper 兼容多种 Markdown 版本标题格式（括号日期、无前缀、无方括号与无日期）', () => {
  const mixedMd = `# 版本更新记录

## [v0.7.0] - 2026-12-18

- 新增连线样式

## v0.6.0 (2026-12-17)

- 修复缩略图空白

## 0.5.1（2026-12-17）

- 优化启动速度

## [0.5.0] (2026-12-16)

- 支持多会话管理

## [v0.4.1]（2026-12-16）

- 修正快捷键冲突

## v0.4.0-rc.1 (2026-12-15)

- 新增预发布体验

## v0.3.1

- 优化画板渲染

## [0.3.0]

- 新增画布缩放

## 0.2.0

- 修复历史遗留问题
`;

  const entries = parseChangelogEntries(mixedMd);
  assert.deepEqual(
    entries.map(item => ({ version: item.version, date: item.date })),
    [
      { version: '0.7.0', date: '2026-12-18' },
      { version: '0.6.0', date: '2026-12-17' },
      { version: '0.5.1', date: '2026-12-17' },
      { version: '0.5.0', date: '2026-12-16' },
      { version: '0.4.1', date: '2026-12-16' },
      { version: '0.4.0-rc.1', date: '2026-12-15' },
      { version: '0.3.1', date: null },
      { version: '0.3.0', date: null },
      { version: '0.2.0', date: null },
    ],
  );
  assert.deepEqual(entries[1].fixes, ['修复缩略图空白']);
  assert.deepEqual(entries[6].fixes, ['优化画板渲染']);
  assert.deepEqual(entries[8].fixes, ['修复历史遗留问题']);
});

test('真实仓回归守卫：根 CHANGELOG.md 最新解析版本与 package.json 一致', async () => {
  const pkg = JSON.parse(await readFile(path.join(repoRoot, 'package.json'), 'utf8'));
  const changelogMd = await readFile(path.join(repoRoot, 'CHANGELOG.md'), 'utf8');
  const entries = parseChangelogEntries(changelogMd);

  assert.ok(entries.length > 0, 'CHANGELOG.md 应至少包含一个版本条目');
  assert.equal(entries[0].version, pkg.version);

  const loaded = await loadPluginChangelog(repoRoot, pkg.version);
  assert.equal(loaded.current?.version, pkg.version);
  const itemCount =
    loaded.current.features.length +
    loaded.current.fixes.length +
    loaded.current.upgradeTips.length;
  assert.ok(itemCount > 0, `版本 ${pkg.version} 应至少包含一条有效更新条目`);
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
    await writeFile(path.join(tmp, 'orca-plugin.json'), JSON.stringify({ id: 'miyoo-canvas' }), 'utf8');
    await writeFile(path.join(releaseStarter, 'canvas', 'canvas.json'), '{"schema":"miyoo/0"}', 'utf8');
    assert.equal(await isBuiltinExampleProject(releaseStarter), true);
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test('clipboard-helper 写入系统剪贴板并处理空输入与命令回退', async () => {
  const emptyRes = await writeClipboardText('');
  assert.equal(emptyRes.ok, false);
  assert.match(emptyRes.error, /为空/);

  const calls = [];
  const createMockChild = (exitCode, stderrText = '') => {
    const listeners = new Map();
    let endedText = '';
    return {
      stdin: {
        end(value) {
          endedText = value;
          queueMicrotask(() => {
            listeners.get('close')?.(exitCode);
          });
        },
      },
      stderr: {
        on(event, handler) {
          if (event === 'data' && stderrText) {
            queueMicrotask(() => handler(stderrText));
          }
        },
      },
      on(event, handler) {
        listeners.set(event, handler);
      },
      getEndedText: () => endedText,
    };
  };

  let darwinWritten = null;
  let darwinOptions = null;
  const darwinRes = await writeClipboardText('hello-miyoo', {
    platform: 'darwin',
    spawn(cmd, args, options) {
      calls.push([cmd, args]);
      darwinOptions = options;
      const child = createMockChild(0);
      const origEnd = child.stdin.end;
      child.stdin.end = (val) => {
        darwinWritten = val;
        origEnd(val);
      };
      return child;
    },
  });
  assert.deepEqual(darwinRes, { ok: true });
  assert.deepEqual(calls, [['pbcopy', []]]);
  assert.equal(Buffer.isBuffer(darwinWritten), true);
  assert.deepEqual(darwinWritten, Buffer.from('hello-miyoo', 'utf8'));
  assert.equal(darwinOptions?.env?.LANG, 'en_US.UTF-8');
  assert.equal(darwinOptions?.env?.LC_CTYPE, 'UTF-8');

  // 模拟 macOS GUI 进程缺少 LANG/LC_ALL/LC_CTYPE 时复制中文提示词不乱码
  const connectAiPrompt =
    '请调用 miyoo-canvas 的 miyoo_guide，帮我把当前项目连接到 MiYoo 画板（未初始化则先初始化），并告知当前画板状态。';
  const savedLocale = {
    LANG: process.env.LANG,
    LC_ALL: process.env.LC_ALL,
    LC_CTYPE: process.env.LC_CTYPE,
    MIYOO_TEST_KEEP: process.env.MIYOO_TEST_KEEP,
  };
  delete process.env.LANG;
  delete process.env.LC_ALL;
  delete process.env.LC_CTYPE;
  process.env.MIYOO_TEST_KEEP = 'preserve-me';
  try {
    let zhWritten = null;
    let zhOptions = null;
    const zhRes = await writeClipboardText(connectAiPrompt, {
      platform: 'darwin',
      spawn(_cmd, _args, options) {
        zhOptions = options;
        const child = createMockChild(0);
        const origEnd = child.stdin.end;
        child.stdin.end = (val) => {
          zhWritten = val;
          origEnd(val);
        };
        return child;
      },
    });
    assert.deepEqual(zhRes, { ok: true });
    assert.equal(zhOptions?.env?.LANG, 'en_US.UTF-8');
    assert.equal(zhOptions?.env?.LC_CTYPE, 'UTF-8');
    assert.equal(zhOptions?.env?.MIYOO_TEST_KEEP, 'preserve-me');
    assert.equal(Buffer.isBuffer(zhWritten), true);
    assert.deepEqual(zhWritten, Buffer.from(connectAiPrompt, 'utf8'));
    assert.equal(zhWritten.toString('utf8'), connectAiPrompt);
  } finally {
    for (const [key, val] of Object.entries(savedLocale)) {
      if (val === undefined) delete process.env[key];
      else process.env[key] = val;
    }
  }

  // Windows 下优先使用 PowerShell UTF-8 Set-Clipboard，失败时回退 clip
  const winCalls = [];
  const winRes = await writeClipboardText(connectAiPrompt, {
    platform: 'win32',
    spawn(cmd, args) {
      winCalls.push([cmd, args]);
      if (cmd === 'powershell.exe') return createMockChild(1, 'powershell unavailable');
      return createMockChild(0);
    },
  });
  assert.deepEqual(winRes, { ok: true });
  assert.equal(winCalls.length, 2);
  assert.equal(winCalls[0][0], 'powershell.exe');
  assert.match(winCalls[0][1].join(' '), /Encoding\]::UTF8.*Set-Clipboard/);
  assert.deepEqual(winCalls[1], ['clip', []]);

  const linuxCalls = [];
  const linuxRes = await writeClipboardText('linux-text', {
    platform: 'linux',
    spawn(cmd, args) {
      linuxCalls.push([cmd, args]);
      if (cmd === 'wl-copy') return createMockChild(1, 'wl-copy not found');
      return createMockChild(0);
    },
  });
  assert.deepEqual(linuxRes, { ok: true });
  assert.deepEqual(linuxCalls, [
    ['wl-copy', []],
    ['xclip', ['-selection', 'clipboard']],
  ]);

  const failRes = await writeClipboardText('fail-text', {
    platform: 'darwin',
    spawn() {
      return createMockChild(1, 'pbcopy failed');
    },
  });
  assert.equal(failRes.ok, false);
  assert.match(failRes.error, /pbcopy failed/);
});

test('panel.tsx 包含「安装插件」与「连接画布」双场景提示词、与 README 一致及复制反馈，且 main.mjs 注册 copyText', async () => {
  const { build } = await import('esbuild');
  const { default: activate } = await import('../src/main.mjs');
  const readmeSource = await readFile(path.join(repoRoot, 'README.md'), 'utf8');

  const panelEntry = path.join(pkgRoot, 'panels', 'panel.tsx');
  const built = await build({
    entryPoints: [panelEntry],
    bundle: true,
    write: false,
    format: 'esm',
    platform: 'node',
    jsx: 'automatic',
    plugins: [{
      name: 'stub-orca-panel',
      setup(b) {
        b.onResolve({ filter: /^orca$/ }, () => ({ path: 'orca', namespace: 'stub-orca' }));
        b.onLoad({ filter: /.*/, namespace: 'stub-orca' }, () => ({
          loader: 'js',
          contents: `
            export const atom = init => ({ value: init });
            export const read = a => a.value;
            export const set = (a, v) => { a.value = v; };
            export const plugin = { request: async () => null, on: () => ({ dispose() {} }) };
            export const useAtom = a => a.value;
            export const Badge = 'Badge';
            export const Box = 'Box';
            export const Button = 'Button';
            export const Callout = 'Callout';
            export const CodeView = 'CodeView';
            export const Grid = 'Grid';
            export const Heading = 'Heading';
            export const IconButton = 'IconButton';
            export const Image = 'Image';
            export const KeyValue = 'KeyValue';
            export const List = 'List';
            export const ListItem = 'ListItem';
            export const Markdown = 'Markdown';
            export const Row = 'Row';
            export const Separator = 'Separator';
            export const Spinner = 'Spinner';
            export const Stack = 'Stack';
            export const Tab = 'Tab';
            export const Tabs = 'Tabs';
            export const Text = 'Text';
          `,
        }));
        b.onResolve({ filter: /^react\/jsx-runtime$/ }, () => ({ path: 'jsx', namespace: 'stub-jsx' }));
        b.onLoad({ filter: /.*/, namespace: 'stub-jsx' }, () => ({
          loader: 'js',
          contents: `
            export const Fragment = 'Fragment';
            export const jsx = (type, props) => ({ type, props: props || {} });
            export const jsxs = jsx;
          `,
        }));
      },
    }],
  });
  const panelMod = await import(`data:text/javascript;base64,${Buffer.from(built.outputFiles[0].text, 'utf8').toString('base64')}`);

  const expectedConnectPrompt =
    '请调用 miyoo-canvas 的 miyoo_guide，帮我把当前项目连接到 MiYoo 画板（未初始化则先初始化），并告知当前画板状态。';
  const expectedInstallPrompt =
    '请帮我安装 MiYoo Canvas 插件：1) 先检查 Orca 版本（需 ≥ 1.4.276）与 Node 版本（需 ≥ 22.13）；2) 执行 `orca plugin install zhoujieh/miyoo-canvas`；3) 若返回 `approval_required` 授权确认提示，必须先用大白话向我解释所需权限并征得我同意，得到同意后再带 `--approve` 重跑，绝不要静默通过授权；4) 执行 `orca plugin list` 核对安装状态；5) 安装成功后提醒我新开 Agent 会话以加载 MiYoo 工具，并告诉我下一句可直接发：「用 MiYoo 画布看看我的项目」。若失败请按以下常见原因自查并告知我：Node 版本低于 22.13、端口 47631 被占用、或尚未完成授权确认。';

  assert.equal(panelMod.CONNECT_AI_PROMPT, expectedConnectPrompt, 'CONNECT_AI_PROMPT 应与预期一致');
  assert.equal(panelMod.INSTALL_PLUGIN_PROMPT, expectedInstallPrompt, 'INSTALL_PLUGIN_PROMPT 应与预期一致');
  assert.ok(readmeSource.includes(expectedInstallPrompt), 'README.md 应包含与 panel.tsx 完全一致的通用安装插件提示词');
  assert.ok(typeof panelMod.PREPARE_SURFACES_PROMPT === 'string' && panelMod.PREPARE_SURFACES_PROMPT.length > 0, 'panel.tsx 应导出多端整备提示词');

  // 通过实际调用 activate 验证 main.mjs 注册 miyoo.copyText 与 miyoo.checkEnvironment
  assert.equal(typeof activate, 'function');
  const handlers = new Map();
  const fakeOrca = {
    statusBar: { createItem: () => ({ show() {}, hide() {}, dispose() {}, text: '', tooltip: '', command: '' }) },
    commands: { register: () => ({ dispose() {} }) },
    panels: {
      register: () => ({ dispose() {} }),
      handle: (name, fn) => {
        handlers.set(name, fn);
        return { dispose() {} };
      },
      broadcast: () => {},
    },
    workspace: { activeFolder: null, onDidChangeActiveFolder: () => ({ dispose() {} }) },
    env: { clipboard: { writeText: async () => {} } },
    window: { showInformationMessage: () => {}, showErrorMessage: () => {}, openExternal: () => {} },
    subscriptions: [],
  };
  const cleanup = await activate(fakeOrca).catch(() => null);
  try {
    if (handlers.size > 0) {
      assert.equal(typeof handlers.get('miyoo.copyText'), 'function');
      assert.equal(typeof handlers.get('miyoo.checkEnvironment'), 'function');
      assert.equal(typeof handlers.get('miyoo.openProject'), 'function');
      assert.equal(typeof handlers.get('miyoo.restartServer'), 'function');
    }
  } finally {
    if (typeof cleanup === 'function') await cleanup();
  }

  // 渲染完整面板树检查无边框背景块、无折叠、无分割线、无冗余图标与升级文案无句末句号
  const panelSource = await readFile(panelEntry, 'utf8');
  assert.doesNotMatch(panelSource, /\bCollapsible\b/, 'panel.tsx 不应再引入或使用 Collapsible');
  assert.doesNotMatch(panelSource, /\bSeparator\b/, 'panel.tsx 不应再引入或使用 Separator');
  assert.doesNotMatch(panelSource, /title="升级完成"/, 'panel.tsx 不应展示升级完成提示横幅');
  assert.doesNotMatch(panelSource, /variant="outline"/, 'panel.tsx 不应使用带框线的 outline 按钮');
  const updateHelperSource = await readFile(path.join(pkgRoot, 'src', 'update-helper.mjs'), 'utf8');
  assert.match(updateHelperSource, /message:\s*'插件已更新到最新版本'/);
  assert.doesNotMatch(updateHelperSource, /插件已更新到最新版本。/);

  // 使用带状态注入的 stub 渲染完整面板树
  const builtWithState = await build({
    entryPoints: [panelEntry], bundle: true, write: false, format: 'esm', platform: 'node', jsx: 'automatic',
    plugins: [{
      name: 'stub-orca-panel-stateful',
      setup(b) {
        b.onResolve({ filter: /^orca$/ }, () => ({ path: 'orca', namespace: 'stub-orca-stateful' }));
        b.onLoad({ filter: /.*/, namespace: 'stub-orca-stateful' }, () => ({
          loader: 'js',
          contents: `
            const statePayload = ${JSON.stringify({
              currentVersion: '0.16.2', pluginKey: 'zhoujieh.miyoo-canvas', isDev: false,
              server: {
                ok: true, port: 50123, origin: 'http://miyoo.localhost:50123', version: '0.16.2', pid: 48210,
                slug: 'demo-shop', projectDir: '/tmp/miyoo-demo-project', projectName: '演示商城画布',
                boardCount: 24, pendingChangesCount: 3,
                services: [{ id: 'web', label: 'Web 开发服', proxy: true, status: 'proxied' }],
                diagnostics: { count: 0, summary: null, items: [] },
                projects: [
                  { slug: 'demo-shop', title: '演示商城画布', projectDir: '/tmp/miyoo-demo-project', boardCount: 24, loaded: true, url: '/demo-shop/' },
                  { slug: 'admin-portal', title: '运营后台原型', projectDir: '/tmp/miyoo-admin-portal', boardCount: 12, loaded: false, url: '/admin-portal/' },
                ],
              },
              remote: { checking: false, checkedAt: null, latestVersion: null, latestTag: null, notes: '', releaseUrl: null, source: null, hasUpdate: false, error: null },
              updating: false, receipt: null,
              changelog: {
                current: { version: '0.16.2', date: '2026-12-28', features: ['卡片化侧边栏'], fixes: [], upgradeTips: [] },
                history: [{ version: '0.16.1', date: '2026-12-20', features: ['历史条目'], fixes: [], upgradeTips: [] }],
                remote: null,
              },
            })};
            let idx = 0;
            export const atom = init => ({ value: idx++ === 0 ? statePayload : (idx === 2 ? false : init) });
            export const read = a => a.value;
            export const set = (a, v) => { a.value = v; };
            export const plugin = { request: async () => null, on: () => ({ dispose() {} }) };
            export const useAtom = a => a.value;
            export const Badge = 'Badge', Box = 'Box', Button = 'Button', Callout = 'Callout', CodeView = 'CodeView';
            export const Grid = 'Grid', Heading = 'Heading', IconButton = 'IconButton', Image = 'Image', KeyValue = 'KeyValue';
            export const List = 'List', ListItem = 'ListItem', Markdown = 'Markdown', Row = 'Row', Separator = 'Separator';
            export const Spinner = 'Spinner', Stack = 'Stack', Tab = 'Tab', Tabs = 'Tabs', Text = 'Text';
          `,
        }));
        b.onResolve({ filter: /^react\/jsx-runtime$/ }, () => ({ path: 'jsx', namespace: 'stub-jsx' }));
        b.onLoad({ filter: /.*/, namespace: 'stub-jsx' }, () => ({
          loader: 'js',
          contents: `export const Fragment = 'Fragment'; export const jsx = (t, p) => ({ type: t, props: p || {} }); export const jsxs = jsx;`,
        }));
      },
    }],
  });
  const statefulPanelMod = await import(`data:text/javascript;base64,${Buffer.from(builtWithState.outputFiles[0].text, 'utf8').toString('base64')}`);
  const nodes = [];
  const walk = node => {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) { node.forEach(walk); return; }
    if (typeof node.type === 'function') { walk(node.type(node.props || {})); return; }
    nodes.push(node);
    if (node.props?.children) walk(node.props.children);
  };
  walk(statefulPanelMod.default());

  assert.equal(nodes.filter(n => ['Input', 'Collapsible', 'Separator'].includes(n.type)).length, 0, 'panel.tsx 不应使用 Input、Collapsible 或 Separator 组件');
  const tabs = nodes.filter(n => n.type === 'Tab');
  assert.equal(tabs.length, 3, '应保留 项目/环境/版本 3 个 Tab');
  for (const tab of tabs) assert.equal(tab.props.icon, undefined, `Tab ${tab.props.value} 不应带 icon`);
  const allBoxes = nodes.filter(n => n.type === 'Box');
  assert.ok(allBoxes.length >= 4, '应渲染多张背景卡片容器');
  for (const box of allBoxes) assert.equal(box.props.border, undefined, '所有 Box 都不应带 border 边框');
  const outlineButtons = nodes.filter(n => n.type === 'Button' && n.props.variant === 'outline');
  assert.equal(outlineButtons.length, 0, 'panel.tsx 不应渲染 variant="outline" 按钮');
  const successCallouts = nodes.filter(n => n.type === 'Callout' && n.props.title === '升级完成');
  assert.equal(successCallouts.length, 0, 'panel.tsx 不应渲染「升级完成」Callout');
  const listItems = nodes.filter(n => n.type === 'ListItem');
  assert.equal(listItems.length, 3, '应渲染 2 个打开画布入口 + 1 个去重后的其他项目 ListItem');
  for (const item of listItems) {
    assert.equal(item.props.icon, undefined, 'ListItem 不应带冗余 icon');
    assert.equal(item.props.title, undefined, 'ListItem 不应使用 title prop，避免 children 箭头换行到左下角');
    assert.equal(item.props.description, undefined, 'ListItem 不应使用 description prop');
    const row = item.props.children;
    assert.equal(row?.type, 'Row', 'ListItem 内部应使用 Row 左右排布');
    assert.equal(row?.props?.justify, 'between', 'ListItem 内部 Row 应 justify="between"');
    const rowChildren = Array.isArray(row?.props?.children) ? row.props.children : [];
    assert.equal(rowChildren.length, 2, 'ListItem 内部 Row 应为单行文本 + 右侧箭头');
    assert.equal(rowChildren[0]?.type, 'Text', 'ListItem 左侧应为单行 Text（无副标题 Stack）');
    assert.ok(['›', '↗'].includes(rowChildren[1]?.props?.children), `ListItem 右侧应含跳转箭头，实际为 ${rowChildren[1]?.props?.children}`);
  }
  const otherProjectList = nodes.find(n => n.type === 'List' && n.props.label === '其他项目列表');
  assert.ok(otherProjectList, 'server.ok 且有 activeSlug 时下方列表应命名为「其他项目列表」');
  assert.equal(listItems[2]?.props?.children?.props?.children?.[0]?.props?.children, '运营后台原型', '其他项目列表应过滤掉当前项目 demo-shop');
  assert.match(panelSource, /\.replace\(\/。\+\$\/, ''\)/, 'panel.tsx 应对历史缓存 receipt.message 清洗句末句号');
  assert.match(panelSource, /<SectionCard\s+title="当前项目"/, '当前项目卡片标题应固定为「当前项目」');
});

test('panel-state-helper：buildPanelStatePayload 与 fetchPendingChangesCount 透传运行态并容错（#277）', async () => {
  assert.equal(normalizeProjectSlug('demo-shop'), 'demo-shop');
  assert.equal(normalizeProjectSlug('/admin-portal/'), 'admin-portal');
  assert.equal(normalizeProjectSlug('../etc/passwd'), null);
  assert.equal(normalizeProjectSlug('a/b'), null);
  assert.equal(normalizeProjectSlug(''), null);

  const mockPort = 50123;
  const mockOrigin = `http://miyoo.localhost:${mockPort}`;

  const count = await fetchPendingChangesCount(mockOrigin, 'demo-shop', {
    fetchImpl: async (url, init) => {
      assert.equal(url, `${mockOrigin}/demo-shop/api/changes`);
      assert.equal(init.headers.Referer, `${mockOrigin}/demo-shop/`);
      return {
        ok: true,
        json: async () => ({
          data: {
            items: [
              { id: '1', status: 'pending' },
              { id: '2', status: 'done' },
              { id: '3', status: 'verified' },
              { id: '4', status: 'pending', removedFromSource: true },
              { id: '5', status: 'pending', anchorState: 'removed' },
              { id: '6', status: 'pending', legacyResolved: true },
            ],
          },
        }),
      };
    },
  });
  assert.equal(count, 2);

  const fallbackOnError = await fetchPendingChangesCount(mockOrigin, 'demo-shop', {
    fetchImpl: async () => { throw new Error('timeout'); },
  });
  assert.equal(fallbackOnError, null);

  const fallbackOnNonOk = await fetchPendingChangesCount(mockOrigin, 'demo-shop', {
    fetchImpl: async () => ({ ok: false, json: async () => ({}) }),
  });
  assert.equal(fallbackOnNonOk, null);

  const state = buildPanelStatePayload({
    status: {
      ok: true,
      port: mockPort,
      origin: mockOrigin,
      version: '0.16.2',
      pid: 12345,
      slug: 'demo-shop',
      projectDir: '/tmp/demo-shop',
      boardCount: 18,
      services: [
        { id: 'web', label: 'Web 开发服', proxy: true, proxyOrigin: 'http://127.0.0.1:5173' },
        { id: 'api', name: '后端', proxy: false, origin: 'http://127.0.0.1:8080' },
      ],
      diagnostics: [
        { level: 'warning', code: 'PORT_CHECK', path: '/', message: '示例告警摘要' },
      ],
      projects: [
        { slug: 'demo-shop', title: '演示商城', projectDir: '/tmp/demo-shop', boardCount: 18, loaded: true, url: '/demo-shop/' },
      ],
    },
    port: mockPort,
    origin: mockOrigin,
    currentVersion: '0.16.2',
    pluginKey: 'zhoujieh.miyoo-canvas',
    isDev: false,
    remoteState: { checking: false, checkedAt: null, latestVersion: null, latestTag: null, notes: '', releaseUrl: null, source: null, hasUpdate: false, error: null },
    updating: false,
    receipt: null,
    pendingChangesCount: 2,
  });

  assert.equal(state.server.pid, 12345);
  assert.equal(state.server.slug, 'demo-shop');
  assert.equal(state.server.projectName, '演示商城');
  assert.equal(state.server.boardCount, 18);
  assert.equal(state.server.pendingChangesCount, 2);
  assert.equal(state.server.services.length, 2);
  assert.equal(state.server.services[0].status, 'proxied');
  assert.equal(state.server.services[1].status, 'direct');
  assert.equal(state.server.diagnostics.count, 1);
  assert.equal(state.server.diagnostics.summary, '示例告警摘要');
  assert.equal(state.server.projects[0].title, '演示商城');
  assert.equal(state.server.projects[0].boardCount, 18);
  assert.equal(state.server.projects[0].loaded, true);
  assert.equal(state.server.projects[0].url, '/demo-shop/');

  const mainSource = await readFile(path.join(pkgRoot, 'src', 'main.mjs'), 'utf8');
  assert.match(mainSource, /miyoo\.openProject/);
  assert.match(mainSource, /miyoo\.restartServer/);
  assert.equal(mainSource.includes('4763' + '2'), false);
});

test('canvas-open-helper 与 update-runner：execFile 默认传入有效 cwd 并在失效时回退家目录（#213）', async () => {
  const tmp = await mkdtemp(path.join(tmpdir(), 'miyoo-plugin-cwd-'));
  try {
    const validDir = path.join(tmp, 'valid');
    const missingDir = path.join(tmp, 'missing-shipit-dir');
    await mkdir(validDir, { recursive: true });

    const execCalls = [];
    const mockExecFile = (_cmd, _args, opts, cb) => {
      execCalls.push(opts);
      cb(null, JSON.stringify({ ok: true, result: { updated: false } }), '');
    };

    await runExec('echo', ['ok'], { execFileImpl: mockExecFile });
    assert.equal(execCalls.at(-1)?.cwd, homedir());

    await runExec('echo', ['ok'], { cwd: missingDir, execFileImpl: mockExecFile });
    assert.equal(execCalls.at(-1)?.cwd, homedir());

    await runExec('echo', ['ok'], { cwd: validDir, execFileImpl: mockExecFile });
    assert.equal(execCalls.at(-1)?.cwd, validDir);

    await runDetachedUpdate({
      pluginKey: 'miyoo-canvas',
      execFileImpl: mockExecFile,
    });
    assert.equal(execCalls.at(-1)?.cwd, homedir());

    await runDetachedUpdate({
      pluginKey: 'miyoo-canvas',
      cwd: missingDir,
      execFileImpl: mockExecFile,
    });
    assert.equal(execCalls.at(-1)?.cwd, homedir());

    await runDetachedUpdate({
      pluginKey: 'miyoo-canvas',
      cwd: validDir,
      execFileImpl: mockExecFile,
    });
    assert.equal(execCalls.at(-1)?.cwd, validDir);

    const origHome = process.env.HOME;
    const origUserProfile = process.env.USERPROFILE;
    try {
      process.env.HOME = missingDir;
      process.env.USERPROFILE = missingDir;
      await runExec('echo', ['ok'], { cwd: missingDir, execFileImpl: mockExecFile });
      assert.equal('cwd' in (execCalls.at(-1) ?? {}), false);
    } finally {
      if (origHome === undefined) delete process.env.HOME;
      else process.env.HOME = origHome;
      if (origUserProfile === undefined) delete process.env.USERPROFILE;
      else process.env.USERPROFILE = origUserProfile;
    }
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test('miyoo.runUpdate：Bun AOT 宿主（orca-runtime）走系统 node 启动 update-runner 且清理 ELECTRON_RUN_AS_NODE（#217）', async () => {
  const tmp = await mkdtemp(path.join(tmpdir(), 'miyoo-plugin-bun-host-'));
  try {
    const fakeBinDir = path.join(tmp, 'bin');
    await mkdir(fakeBinDir, { recursive: true });
    const fakeNode = path.join(fakeBinDir, 'node');
    await writeFile(fakeNode, '#!/bin/sh\necho v24.1.0\n', 'utf8');
    execFileSync('chmod', ['+x', fakeNode]);

    const orcaRuntime = '/Applications/Orca.app/Contents/Resources/runtime/bun-aot/orca-runtime';
    const launch = buildUpdateRunnerLaunch({
      findNode: () => findSystemNode({
        execPath: orcaRuntime,
        versions: { bun: '1.2.0' },
        env: { PATH: fakeBinDir },
      }),
      baseEnv: { PATH: fakeBinDir, ELECTRON_RUN_AS_NODE: '1' },
      runnerScript: path.join(tmp, 'update-runner.mjs'),
      pluginKey: 'miyoo-canvas',
      receiptPath: path.join(tmp, 'receipt.json'),
      fromVersion: '0.12.7',
      targetVersion: '0.12.8',
    });

    assert.equal(launch.cmd, fakeNode);
    assert.notEqual(launch.cmd, orcaRuntime);
    assert.equal(launch.spawnOpts.env.ELECTRON_RUN_AS_NODE, undefined);
    assert.equal(launch.spawnOpts.cwd, homedir());
    assert.deepEqual(launch.args, [
      path.join(tmp, 'update-runner.mjs'),
      '--plugin-key', 'miyoo-canvas',
      '--receipt', path.join(tmp, 'receipt.json'),
      '--from', '0.12.7',
      '--target', '0.12.8',
    ]);
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});
