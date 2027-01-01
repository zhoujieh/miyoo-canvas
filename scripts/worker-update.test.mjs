import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  checkRemoteLatestVersion,
  compareSemver,
  formatLegacyPluginMigrationMessage,
  formatStatusBarState,
  isLegacyPluginKey,
  isNewerVersion,
  normalizeUpdateReceipt,
  parseGithubReleasePayload,
  parseLsRemoteTags,
  parseOrcaPluginList,
  parseOrcaUpdateOutput,
  parseSemver,
  resolveUpdatePrecheck,
} from '../packages/plugin/src/update-helper.mjs';
import { runExec } from '../packages/plugin/src/main.mjs';
import { isBuiltinExampleProject } from '../packages/server/src/domains/kernel/control.mjs';

const runnerScript = fileURLToPath(new URL('../packages/plugin/src/update-runner.mjs', import.meta.url));

test('SemVer 解析与版本大小比较', () => {
  assert.deepEqual(parseSemver('v0.2.3')?.version, '0.2.3');
  assert.equal(parseSemver('invalid'), null);
  assert.equal(compareSemver('v0.10.0', '0.2.9'), 1);
  assert.equal(compareSemver('0.2.3', '0.2.3-beta.1'), 1);
  assert.equal(compareSemver('0.2.3-beta.2', '0.2.3-beta.1'), 1);
  assert.equal(isNewerVersion('v0.2.3', '0.2.2'), true);
  assert.equal(isNewerVersion('0.2.2', '0.2.2'), false);
  assert.equal(isNewerVersion('0.2.1', '0.2.2'), false);
});

test('GitHub Release 与 git ls-remote Tag 解析及静默降级', async () => {
  const release = parseGithubReleasePayload({
    tag_name: 'v0.2.3',
    body: '### 更新内容\n- 状态栏提示',
    html_url: 'https://github.com/zhoujieh/miyoo-canvas/releases/tag/v0.2.3',
    published_at: '2026-12-15T00:00:00Z',
  });
  assert.equal(release?.version, '0.2.3');
  assert.equal(release?.source, 'github-release');
  assert.equal(parseGithubReleasePayload({ tag_name: 'v0.3.0', draft: true }), null);

  const tagInfo = parseLsRemoteTags([
    '1111\trefs/tags/v0.2.1',
    '2222\trefs/tags/v0.2.3^{}',
    '3333\trefs/tags/v0.2.2',
    '4444\trefs/tags/v0.3.0-rc.1',
  ].join('\n'));
  assert.equal(tagInfo?.version, '0.2.3');
  assert.equal(tagInfo?.source, 'git-tags');

  // 1) GitHub Release 成功
  const res1 = await checkRemoteLatestVersion({
    currentVersion: '0.2.2',
    fetchImpl: async () => ({
      ok: true,
      json: async () => ({ tag_name: 'v0.2.3', body: '新增更新面板' }),
    }),
  });
  assert.equal(res1.ok, true);
  assert.equal(res1.hasUpdate, true);
  assert.equal(res1.source, 'github-release');

  // 2) GitHub API 限流失败后自动回退 git ls-remote
  let capturedEnv = null;
  const res2 = await checkRemoteLatestVersion({
    currentVersion: '0.2.2',
    fetchImpl: async () => ({ ok: false, status: 403 }),
    execImpl: async (_cmd, _args, opts) => {
      capturedEnv = opts?.env;
      return { ok: true, stdout: 'aaaa\trefs/tags/v0.2.4\n' };
    },
  });
  assert.equal(capturedEnv?.GIT_TERMINAL_PROMPT, '0');
  assert.equal(res2.ok, true);
  assert.equal(res2.version, '0.2.4');
  assert.equal(res2.hasUpdate, true);
  assert.equal(res2.source, 'git-tags');

  // 3) 双通道失败时静默降级不抛异常
  const res3 = await checkRemoteLatestVersion({
    currentVersion: '0.2.2',
    fetchImpl: async () => {
      throw new Error('network down');
    },
    execImpl: async () => ({ ok: false, stderr: 'fatal: unable to access' }),
  });
  assert.equal(res3.ok, false);
});

test('底栏状态栏格式化覆盖运行中最新、有新版与未运行状态', () => {
  const upToDate = formatStatusBarState({
    status: { ok: true, version: '0.2.2' },
    port: 47631,
    label: 'demo-shop',
    currentVersion: '0.2.2',
    latestVersion: '0.2.2',
    hasUpdate: false,
  });
  assert.equal(upToDate.text, 'MiYoo');
  assert.equal(upToDate.tone, 'success');
  assert.equal(upToDate.tooltip, 'MiYoo v0.2.2 · 运行中（demo-shop）· 点击查看状态或检查更新');
  assert.equal('icon' in upToDate, false, 'formatStatusBarState 不应覆盖底栏 edit 图标');

  const withUpdate = formatStatusBarState({
    status: { ok: true, version: '0.2.2' },
    port: 47631,
    label: 'demo-shop',
    currentVersion: '0.2.2',
    latestVersion: '0.2.3',
    hasUpdate: true,
  });
  assert.equal(withUpdate.text, 'MiYoo · 有新版');
  assert.equal(withUpdate.tone, 'accent');
  assert.equal(withUpdate.tooltip, '发现新版本 v0.2.3（当前 v0.2.2）· 点击查看更新内容或一键更新');
  assert.equal('icon' in withUpdate, false, 'formatStatusBarState 不应覆盖底栏 edit 图标');

  const stopped = formatStatusBarState({
    status: { ok: false },
    port: 47631,
    currentVersion: '0.2.2',
  });
  assert.equal(stopped.text, 'MiYoo');
  assert.equal(stopped.tone, 'warning');
  assert.equal(stopped.tooltip, 'MiYoo 未运行（端口 47631）· 点击打开面板启动');
  assert.equal('icon' in stopped, false, 'formatStatusBarState 不应覆盖底栏 edit 图标');

  const stoppedWithUpdate = formatStatusBarState({
    status: { ok: false },
    port: 47631,
    currentVersion: '0.2.2',
    latestVersion: '0.2.3',
    hasUpdate: true,
  });
  assert.match(stoppedWithUpdate.tooltip, /MiYoo 未运行（端口 47631）· 点击打开面板启动/);
  assert.match(stoppedWithUpdate.tooltip, /v0\.2\.3/);
});

test('orca plugin list 与 orca plugin update 输出及 exit 3 授权解析', () => {
  const listOut = JSON.stringify({
    ok: true,
    result: {
      plugins: [
        { pluginKey: 'stablyai.theme', isDev: false },
        { pluginKey: 'zhoujieh.miyoo-canvas', isDev: true, version: '0.2.2' },
      ],
    },
  });
  const matched = parseOrcaPluginList(listOut);
  assert.equal(matched?.pluginKey, 'zhoujieh.miyoo-canvas');
  assert.equal(matched?.isDev, true);

  const okRes = parseOrcaUpdateOutput({
    code: 0,
    stdout: JSON.stringify({ ok: true, result: { version: '0.2.3' } }),
  });
  assert.equal(okRes.ok, true);
  assert.equal(okRes.status, 'succeeded');

  const approvalRes = parseOrcaUpdateOutput({
    code: 3,
    pluginKey: 'zhoujieh.miyoo-canvas',
    stdout: JSON.stringify({
      ok: false,
      error: {
        code: 'approval_required',
        message: 'Plugin update requires approval',
        data: {
          fingerprint: 'ap1-deadbeef',
          command: 'orca plugin update zhoujieh.miyoo-canvas --approve ap1-deadbeef',
          capabilities: ['workspace:read'],
        },
      },
    }),
  });
  assert.equal(approvalRes.ok, false);
  assert.equal(approvalRes.status, 'approval_required');
  assert.equal(approvalRes.approval.fingerprint, 'ap1-deadbeef');
  assert.equal(
    approvalRes.approval.command,
    'orca plugin update zhoujieh.miyoo-canvas --approve ap1-deadbeef',
  );

  const staleRes = parseOrcaUpdateOutput({
    code: 3,
    pluginKey: 'zhoujieh.miyoo-canvas',
    stdout: JSON.stringify({
      ok: false,
      error: {
        code: 'approval_stale',
        data: { consentFingerprint: 'sha256-xyz' },
      },
    }),
  });
  assert.equal(staleRes.status, 'approval_required');
  assert.equal(staleRes.approval.command, 'orca plugin update zhoujieh.miyoo-canvas --approve sha256-xyz');
});

test('脱离式 update-runner 正确执行并落盘成功与 exit 3 授权回执', async t => {
  const tmp = await mkdtemp(path.join(tmpdir(), 'miyoo-update-runner-'));
  t.after(async () => {
    await rm(tmp, { recursive: true, force: true });
  });

  const binDir = path.join(tmp, 'bin');
  const fakeOrca = path.join(binDir, 'orca');
  const receiptOk = path.join(tmp, 'receipt-ok.json');
  const receiptApproval = path.join(tmp, 'receipt-approval.json');

  await chmod(tmp, 0o755);
  await import('node:fs/promises').then(fs => fs.mkdir(binDir, { recursive: true }));
  await writeFile(
    fakeOrca,
    `#!/bin/sh
if [ "$MOCK_EXIT" = "3" ]; then
  echo '{"ok":false,"error":{"code":"approval_required","message":"需要批准","data":{"fingerprint":"ap1-test","command":"orca plugin update zhoujieh.miyoo-canvas --approve ap1-test"}}}'
  exit 3
fi
echo '{"ok":true,"result":{"version":"0.2.3"}}'
exit 0
`,
    'utf8',
  );
  await chmod(fakeOrca, 0o755);

  const run1 = spawn(
    process.execPath,
    [runnerScript, '--plugin-key', 'zhoujieh.miyoo-canvas', '--receipt', receiptOk, '--from', '0.2.2', '--target', '0.2.3'],
    { env: { ...process.env, PATH: `${binDir}:${process.env.PATH}`, MOCK_EXIT: '0' } },
  );
  const [code1] = await once(run1, 'exit');
  assert.equal(code1, 0);
  const data1 = JSON.parse(await readFile(receiptOk, 'utf8'));
  assert.equal(data1.status, 'succeeded');
  assert.equal(data1.targetVersion, '0.2.3');

  const run2 = spawn(
    process.execPath,
    [runnerScript, '--plugin-key', 'zhoujieh.miyoo-canvas', '--receipt', receiptApproval, '--from', '0.2.2', '--target', '0.2.3'],
    { env: { ...process.env, PATH: `${binDir}:${process.env.PATH}`, MOCK_EXIT: '3' } },
  );
  const [code2] = await once(run2, 'exit');
  assert.equal(code2, 0);
  const data2 = JSON.parse(await readFile(receiptApproval, 'utf8'));
  assert.equal(data2.status, 'approval_required');
  assert.equal(data2.approval.fingerprint, 'ap1-test');
});

test('长输出 (>5000 字符) 不被截断且双插件并存时优先匹配 ORCA_PLUGIN_KEY', async t => {
  const padding = 'x'.repeat(5500);
  const longListJson = JSON.stringify({
    ok: true,
    result: {
      plugins: [
        { pluginKey: 'stablyai.long-plugin', description: padding, isDev: false },
        { pluginKey: 'zhoujieh.miyoo-canvas', isDev: false, version: '0.2.2' },
        { pluginKey: 'local.miyoo-canvas', isDev: true, version: '0.2.2' },
      ],
    },
  });
  assert.ok(longListJson.length > 5000);

  const tmp = await mkdtemp(path.join(tmpdir(), 'miyoo-long-exec-'));
  t.after(async () => {
    await rm(tmp, { recursive: true, force: true });
  });
  const jsonFile = path.join(tmp, 'list.json');
  await writeFile(jsonFile, longListJson, 'utf8');

  const res = await runExec(process.execPath, ['-e', `console.log(require('fs').readFileSync(${JSON.stringify(jsonFile)}, 'utf8'))`], {
    maxOutputBytes: null,
  });
  assert.equal(res.ok, true);
  assert.ok(res.stdout.length > 5000);

  const devMatched = parseOrcaPluginList(res.stdout, { preferredKey: 'local.miyoo-canvas' });
  assert.equal(devMatched?.pluginKey, 'local.miyoo-canvas');
  assert.equal(devMatched?.isDev, true);

  const defaultMatched = parseOrcaPluginList(res.stdout);
  assert.equal(defaultMatched?.pluginKey, 'zhoujieh.miyoo-canvas');
  assert.equal(defaultMatched?.isDev, false);
});

test('normalizeUpdateReceipt 正确收敛刚重启成功态、过期回执与超时运行态', () => {
  const now = 1_700_000_000_000;
  // 1) 刚重启完成的新版本保留 succeeded 回执
  const freshSuccess = normalizeUpdateReceipt(
    { status: 'succeeded', fromVersion: '0.2.2', targetVersion: '0.2.3', finishedAt: now - 5000 },
    { currentVersion: '0.2.3', hasUpdate: false, now },
  );
  assert.equal(freshSuccess?.status, 'succeeded');

  // 2) 超过 24 小时的历史回执自动收敛隐藏
  const expiredSuccess = normalizeUpdateReceipt(
    { status: 'succeeded', fromVersion: '0.2.2', targetVersion: '0.2.3', finishedAt: now - 25 * 60 * 60 * 1000 },
    { currentVersion: '0.2.3', hasUpdate: false, now },
  );
  assert.equal(expiredSuccess, null);

  // 3) 已升级过且后续又发现更新版本时，隐藏旧的成功回执
  const supersededSuccess = normalizeUpdateReceipt(
    { status: 'succeeded', fromVersion: '0.2.2', targetVersion: '0.2.3', finishedAt: now - 1000 },
    { currentVersion: '0.2.3', hasUpdate: true, now },
  );
  assert.equal(supersededSuccess, null);

  // 4) 运行中超过 3 分钟转为超时失败
  const timedOut = normalizeUpdateReceipt(
    { status: 'running', startedAt: now - 4 * 60 * 1000 },
    { currentVersion: '0.2.2', now },
  );
  assert.equal(timedOut?.status, 'failed');
  assert.equal(timedOut?.code, 'timeout');

  // 5) 授权后已升级到目标版本，隐藏旧 approval_required
  const resolvedApproval = normalizeUpdateReceipt(
    { status: 'approval_required', targetVersion: '0.2.3', finishedAt: now - 1000 },
    { currentVersion: '0.2.3', now },
  );
  assert.equal(resolvedApproval, null);
});

test('旧插件 ID（miyoo-ux-canvas）平滑兼容匹配、迁移指引与脱离式失败提示', async t => {
  // 1) 新旧并存时优先命中新版 miyoo-canvas
  const bothList = JSON.stringify({
    ok: true,
    result: {
      plugins: [
        { pluginKey: 'zhoujieh.miyoo-ux-canvas', isDev: false, version: '0.12.8' },
        { pluginKey: 'local.miyoo-canvas', isDev: true, version: '0.13.0' },
      ],
    },
  });
  assert.equal(parseOrcaPluginList(bothList)?.pluginKey, 'local.miyoo-canvas');

  const bothWithDefault = JSON.stringify({
    ok: true,
    result: {
      plugins: [
        { pluginKey: 'zhoujieh.miyoo-ux-canvas', isDev: false, version: '0.12.8' },
        { pluginKey: 'zhoujieh.miyoo-canvas', isDev: false, version: '0.13.0' },
      ],
    },
  });
  assert.equal(parseOrcaPluginList(bothWithDefault)?.pluginKey, 'zhoujieh.miyoo-canvas');

  // 2) 仅装旧版时平滑兜底识别 zhoujieh.miyoo-ux-canvas / local.miyoo-ux-canvas
  const legacyOnly = JSON.stringify({
    ok: true,
    result: {
      plugins: [
        { pluginKey: 'stablyai.theme', isDev: false },
        { pluginKey: 'zhoujieh.miyoo-ux-canvas', isDev: false, version: '0.12.8' },
      ],
    },
  });
  assert.equal(parseOrcaPluginList(legacyOnly)?.pluginKey, 'zhoujieh.miyoo-ux-canvas');

  const legacyLocalOnly = JSON.stringify({
    ok: true,
    result: {
      plugins: [
        { pluginKey: 'local.miyoo-ux-canvas', isDev: true, version: '0.12.8' },
      ],
    },
  });
  assert.equal(parseOrcaPluginList(legacyLocalOnly)?.pluginKey, 'local.miyoo-ux-canvas');

  // 3) 自定义 pluginId 时不误匹配旧版 miyoo-ux-canvas
  assert.equal(parseOrcaPluginList(legacyOnly, { pluginId: 'other-plugin' }), null);

  // 4) 旧版 Key 判定与更新前置检查
  assert.equal(isLegacyPluginKey('zhoujieh.miyoo-ux-canvas'), true);
  assert.equal(isLegacyPluginKey('local.miyoo-ux-canvas'), true);
  assert.equal(isLegacyPluginKey('miyoo-ux-canvas'), true);
  assert.equal(isLegacyPluginKey('zhoujieh.miyoo-canvas'), false);
  assert.equal(isLegacyPluginKey('local.miyoo-canvas'), false);

  assert.equal(resolveUpdatePrecheck({ pluginKey: 'zhoujieh.miyoo-canvas', isDev: false }), null);
  assert.equal(resolveUpdatePrecheck({ pluginKey: 'zhoujieh.miyoo-canvas', isDev: true })?.status, 'dev_plugin');

  const renamedReceipt = resolveUpdatePrecheck({
    pluginKey: 'zhoujieh.miyoo-ux-canvas',
    isDev: false,
    fromVersion: '0.12.8',
    targetVersion: '0.13.0',
  });
  assert.equal(renamedReceipt?.status, 'failed');
  assert.equal(renamedReceipt?.code, 'plugin_renamed');
  assert.equal(renamedReceipt?.migrationCommand, 'orca plugin install zhoujieh/miyoo-canvas && orca plugin remove zhoujieh.miyoo-ux-canvas');
  assert.match(renamedReceipt?.message ?? '', /~\/\.miyoo\/projects\//);
  assert.match(formatLegacyPluginMigrationMessage('local.miyoo-ux-canvas'), /orca plugin remove local\.miyoo-ux-canvas/);

  // 5) 脱离式 update-runner 遇到旧版 Key 更新失败时补充 plugin_renamed 迁移指引
  const tmp = await mkdtemp(path.join(tmpdir(), 'miyoo-update-legacy-'));
  t.after(async () => {
    await rm(tmp, { recursive: true, force: true });
  });
  const binDir = path.join(tmp, 'bin');
  const fakeOrca = path.join(binDir, 'orca');
  const receiptPath = path.join(tmp, 'receipt-legacy.json');
  await import('node:fs/promises').then(fs => fs.mkdir(binDir, { recursive: true }));
  await writeFile(
    fakeOrca,
    '#!/bin/sh\necho \'{"ok":false,"error":{"code":"id_mismatch","message":"Plugin ID changed"}}\'\nexit 1\n',
    'utf8',
  );
  await chmod(fakeOrca, 0o755);

  const proc = spawn(
    process.execPath,
    [runnerScript, '--plugin-key', 'zhoujieh.miyoo-ux-canvas', '--receipt', receiptPath, '--from', '0.12.8', '--target', '0.13.0'],
    { env: { ...process.env, PATH: `${binDir}:${process.env.PATH}` } },
  );
  const [exitCode] = await once(proc, 'exit');
  assert.equal(exitCode, 0);
  const receipt = JSON.parse(await readFile(receiptPath, 'utf8'));
  assert.equal(receipt.status, 'failed');
  assert.equal(receipt.code, 'plugin_renamed');
  assert.match(receipt.message, /orca plugin install zhoujieh\/miyoo-canvas/);
  assert.match(receipt.message, /Plugin ID changed/);

  // 6) server control 仍识别旧版插件目录与旧版 orca-plugin.json 自带示例
  const legacyPluginDir = path.join(tmp, 'plugins', 'zhoujieh.miyoo-ux-canvas', 'v1');
  const legacyExample = path.join(legacyPluginDir, 'examples', 'schema-v0');
  const legacyCustomRoot = path.join(tmp, 'custom-legacy');
  const legacyCustomExample = path.join(legacyCustomRoot, 'examples', 'schema-v0');
  await mkdir(legacyExample, { recursive: true });
  await mkdir(legacyCustomExample, { recursive: true });
  await writeFile(path.join(legacyCustomRoot, 'orca-plugin.json'), JSON.stringify({ id: 'miyoo-ux-canvas' }), 'utf8');
  assert.equal(await isBuiltinExampleProject(legacyExample, { pluginRoot: path.join(tmp, 'new-plugin') }), true);
  assert.equal(await isBuiltinExampleProject(legacyCustomExample, { pluginRoot: path.join(tmp, 'new-plugin') }), true);
});

function computeSubpathSignedArea(subpath) {
  const tokens = subpath.match(/[MCZ]|-?\d+(?:\.\d+)?/g) ?? [];
  const evalCubic = (p0, p1, p2, p3, t) => {
    const mt = 1 - t;
    return [
      mt * mt * mt * p0[0] + 3 * mt * mt * t * p1[0] + 3 * mt * t * t * p2[0] + t * t * t * p3[0],
      mt * mt * mt * p0[1] + 3 * mt * mt * t * p1[1] + 3 * mt * t * t * p2[1] + t * t * t * p3[1],
    ];
  };
  let idx = 0;
  let cur = [0, 0];
  const pts = [];
  while (idx < tokens.length) {
    const t = tokens[idx++];
    if (t === 'M') {
      cur = [Number(tokens[idx++]), Number(tokens[idx++])];
      pts.push(cur);
    } else if (t === 'C') {
      const c1 = [Number(tokens[idx++]), Number(tokens[idx++])];
      const c2 = [Number(tokens[idx++]), Number(tokens[idx++])];
      const p3 = [Number(tokens[idx++]), Number(tokens[idx++])];
      for (let k = 1; k <= 8; k++) pts.push(evalCubic(cur, c1, c2, p3, k / 8));
      cur = p3;
    }
  }
  let area = 0;
  for (let i = 0; i < pts.length; i++) {
    const [x1, y1] = pts[i];
    const [x2, y2] = pts[(i + 1) % pts.length];
    area += x1 * y2 - x2 * y1;
  }
  return area / 2;
}

test('orca-plugin.json 图标配置符合规范且品牌 SVG 绕向支持 nonzero 镂空', async () => {
  const manifestPath = fileURLToPath(new URL('../orca-plugin.json', import.meta.url));
  const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));

  assert.equal(manifest.icon, 'assets/icon-512.png');
  assert.equal(manifest.contributes?.statusBarItems?.[0]?.icon, 'edit');

  const panelIcon = manifest.contributes?.panels?.[0]?.icon;
  assert.equal(typeof panelIcon, 'object');
  assert.equal(panelIcon.viewBox, '0 0 24 24');
  assert.equal(panelIcon.mode, 'fill');
  assert.equal(typeof panelIcon.path, 'string');
  assert.ok(panelIcon.path.startsWith('M'), 'path 必须以 M 开头');
  assert.ok(panelIcon.path.length <= 4096, `path 长度 (${panelIcon.path.length}) 不能超过 4096`);

  const subpaths = panelIcon.path.split(/(?=M)/).map(s => s.trim()).filter(Boolean);
  assert.equal(subpaths.length, 4, '应包含外轮廓、两个内孔与右上斜笔共 4 条子路径');
  const areas = subpaths.map(computeSubpathSignedArea);
  assert.ok(areas[0] > 0, '外轮廓应为正有向面积');
  assert.ok(areas[1] < 0, '左内孔应与外轮廓绕向相反');
  assert.ok(areas[2] < 0, '右内孔应与外轮廓绕向相反');
  assert.ok(areas[3] > 0, '右上斜笔应与外轮廓绕向一致');
});
