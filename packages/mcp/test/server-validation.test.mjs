import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { cp, lstat, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { test } from 'node:test';
import { promisify } from 'node:util';
import { createCanvasTools, MAX_STDIN_LINE_BYTES } from '../src/server.mjs';
import { computeAutoPosition, DEVICE_PRESETS, resolveBoardSize } from '../src/layout-helper.mjs';
import { deviceGeometry, devicePresets } from '../../canvas/src/board/devices.mjs';
import { iconNames } from '../../canvas/src/ui/icon-names.mjs';
import { CANVAS_HOSTNAME, canvasOriginFor, LEGACY_CANVAS_HOSTNAME } from '../../server/src/domains/kernel/control.mjs';
import { projectIdFor, resolveProjectLocation } from '../../server/src/domains/kernel/project-location.mjs';
import { getFreePort, readJson } from './helpers/test-utils.mjs';
import { cleanAnonEnv, launch, mcpServerPath as server, schemaV0Fixture as fixture } from './helpers/mcp-server-harness.mjs';
import { loadBundledModule } from '../../canvas/test/helpers/esbuild-test-helper.mjs';

const execFileAsync = promisify(execFile);

test('[MCP] Git 工作树写回主检出目录且 projectId 一致；非 Git 与裸仓带提示回退', { timeout: 12000 }, async t => {
  const tmp = await mkdtemp(path.join(tmpdir(), 'miyoo-worktree-'));
  const miyooHome = path.join(tmp, 'miyoo-home');
  const mainRepo = path.join(tmp, 'main-repo');
  const wtDir = path.join(tmp, 'wt-feature');
  const nonGitDir = path.join(tmp, 'plain-dir');
  const bareDir = path.join(tmp, 'bare.git');
  t.after(() => rm(tmp, { recursive: true, force: true }));

  await mkdir(mainRepo, { recursive: true });
  await mkdir(nonGitDir, { recursive: true });
  await mkdir(bareDir, { recursive: true });

  await execFileAsync('git', ['init', '-b', 'main'], { cwd: mainRepo });
  await execFileAsync('git', ['config', 'user.email', 'test@example.com'], { cwd: mainRepo });
  await execFileAsync('git', ['config', 'user.name', 'Test'], { cwd: mainRepo });
  await writeFile(path.join(mainRepo, 'README.md'), '# demo\n');
  await execFileAsync('git', ['add', 'README.md'], { cwd: mainRepo });
  await execFileAsync('git', ['commit', '-m', 'init'], { cwd: mainRepo });
  await execFileAsync('git', ['worktree', 'add', '-b', 'feat', wtDir], { cwd: mainRepo });
  await execFileAsync('git', ['init', '--bare'], { cwd: bareDir });

  const fromMain = await resolveProjectLocation(mainRepo);
  const fromWt = await resolveProjectLocation(wtDir);
  assert.equal(fromMain.root, fromWt.root);
  assert.equal(fromMain.isWorktree, false);
  assert.equal(fromWt.isWorktree, true);
  assert.equal(projectIdFor(fromMain.root), projectIdFor(fromWt.root));

  const fromPlain = await resolveProjectLocation(nonGitDir);
  assert.equal(fromPlain.isGit, false);
  assert.match(fromPlain.notice, /不是 Git 仓库/);

  const fromBare = await resolveProjectLocation(bareDir);
  assert.equal(fromBare.isGit, false);
  assert.match(fromBare.notice, /裸仓/);

  // 在工作树里运行 MCP：写入仍落在主检出目录 mainRepo/canvas/，不在 wtDir/canvas/。
  const cWt = launch(t, ['--project', wtDir, '--server', 'http://miyoo.localhost:49996'], {
    ...process.env,
    MIYOO_HOME: miyooHome,
  });
  const initWt = await cWt.tool('miyoo_init_project', { startServer: false, serviceOrigin: 'http://127.0.0.1:3000' });
  assert.equal(initWt.isWorktree, true);
  assert.equal(initWt.projectDir, fromMain.root);
  assert.equal(initWt.projectId, projectIdFor(fromMain.root));
  await cWt.tool('miyoo_upsert_board', { boardId: 'wt-board', title: '工作树看板', parent: 'wt-group', parentTitle: '工作树组' });

  const mainCanvas = await readJson(path.join(mainRepo, 'canvas/canvas.json'));
  assert.equal(mainCanvas.scenes.length, 1);
  assert.equal(mainCanvas.scenes[0].id, 'wt-board');
  await assert.rejects(lstat(path.join(wtDir, 'canvas')), { code: 'ENOENT' });
});

test('[MCP] miyoo_upsert_link 支持 anchor 校验、字段级增量合并、移除与 guide 说明', { timeout: 8000 }, async t => {
  const tmp = await mkdtemp(path.join(tmpdir(), 'miyoo-mcp-anchor-'));
  const project = path.join(tmp, 'proj');
  await mkdir(project, { recursive: true });
  t.after(() => rm(tmp, { recursive: true, force: true }));

  const c = launch(t, ['--project', project, '--server', 'http://miyoo.localhost:49994'], {
    ...process.env,
    MIYOO_HOME: path.join(tmp, 'miyoo-home'),
  });
  await c.tool('miyoo_init_project', { startServer: false, serviceId: 'web', serviceOrigin: 'http://127.0.0.1:5173' });

  const upsertTool = (await c.rpc('tools/list')).result.tools.find(item => item.name === 'miyoo_upsert_link');
  assert.ok(upsertTool.inputSchema.properties.anchor);

  await c.tool('miyoo_upsert_board', { boardId: 'page-a', title: '页面 A', parent: 'g1', parentTitle: '流程' });
  await c.tool('miyoo_upsert_board', { boardId: 'page-b', title: '页面 B', parent: 'g1' });

  const created = await c.tool('miyoo_upsert_link', {
    linkId: 'go-b',
    from: 'page-a',
    to: 'page-b',
    label: '下一步',
    anchor: { selector: '[data-testid="next"]', side: 'top', route: '/a' },
  });
  assert.deepEqual(created.link.anchor, { selector: '[data-testid="next"]', side: 'top', route: '/a' });

  // 增量更新只改传入的 anchor 字段，其余字段与已有绑定保持不变。
  const merged = await c.tool('miyoo_upsert_link', {
    from: 'page-a',
    to: 'page-b',
    anchor: { side: 'bottom', point: { x: 0.5, y: 0.8 } },
  });
  assert.equal(merged.link.id, 'go-b');
  assert.deepEqual(merged.link.anchor, {
    selector: '[data-testid="next"]',
    side: 'bottom',
    route: '/a',
    point: { x: 0.5, y: 0.8 },
  });

  // 省略 anchor 更新 label 时保留既有 anchor。
  const relabeled = await c.tool('miyoo_upsert_link', {
    linkId: 'go-b',
    from: 'page-a',
    to: 'page-b',
    label: '去结账',
  });
  assert.deepEqual(relabeled.link.anchor, merged.link.anchor);

  const state = await c.tool('miyoo_get_state', {});
  assert.deepEqual(state.links.find(item => item.id === 'go-b').anchor, merged.link.anchor);

  // 传 null 移除 anchor。
  const cleared = await c.tool('miyoo_upsert_link', {
    linkId: 'go-b',
    from: 'page-a',
    to: 'page-b',
    anchor: null,
  });
  assert.equal(cleared.link.anchor, undefined);

  // 非法 anchor（越界 point、非法 side、未知字段、空对象、空白 selector）均被拒绝。
  for (const bad of [
    {},
    { side: 'diagonal' },
    { point: { x: 1.5, y: 0.2 } },
    { point: { x: 0.5 } },
    { extra: 'bad' },
    { selector: '   ' },
  ]) {
    await c.tool('miyoo_upsert_link', { from: 'page-a', to: 'page-b', anchor: bad }, { fail: true });
  }
});

test('[MCP] MCP 输入上限：各工具字段边界、码点精算、5 MiB 载荷快拒与 stdin 1 MiB 单行丢弃恢复', { timeout: 12000 }, async t => {
  const tmp = await mkdtemp(path.join(tmpdir(), 'miyoo-mcp-limits-'));
  const miyooHome = path.join(tmp, 'miyoo-home');
  const project = path.join(tmp, 'proj');
  await mkdir(project, { recursive: true });
  const prevHome = process.env.MIYOO_HOME;
  process.env.MIYOO_HOME = miyooHome;

  t.after(async () => {
    if (prevHome === undefined) delete process.env.MIYOO_HOME;
    else process.env.MIYOO_HOME = prevHome;
    await rm(tmp, { recursive: true, force: true });
  });

  const c = launch(t, ['--project', project, '--server', 'http://miyoo.localhost:49993'], {
    ...process.env,
    MIYOO_HOME: miyooHome,
  });

  // 1) miyoo_init_project 字段边界：title(120), project(260), canvasDir(64), serviceId(30), serviceOrigin/serviceUrl(512), services(16 项 / 4 KiB 单项).
  const okId30 = 'a'.repeat(30);
  const badId31 = 'a'.repeat(31);
  const okOrigin512 = 'http://' + 'a'.repeat(512 - 7);
  const badOrigin513 = okOrigin512 + 'a';

  await c.tool('miyoo_init_project', {
    title: 'a'.repeat(120),
    project: '.',
    canvasDir: 'canvas',
    serviceId: okId30,
    services: [{
      id: okId30,
      origin: 'http://127.0.0.1:5173',
      label: '标'.repeat(80),
      command: 'c'.repeat(512),
    }],
    startServer: false,
  });
  // serviceOrigin 512 字符在未初始化项目上通过 MCP 长度校验（由后续 URL/来源校验拦截），513 字符直接被 MCP 输入校验拦截。
  const projectOriginTest = path.join(tmp, 'proj-origin');
  await mkdir(projectOriginTest, { recursive: true });
  const cOrigin = launch(t, ['--project', projectOriginTest, '--server', 'http://miyoo.localhost:49993'], {
    ...process.env,
    MIYOO_HOME: miyooHome,
  });
  assert.match(await cOrigin.tool('miyoo_init_project', { serviceOrigin: okOrigin512, startServer: false }, { fail: true }), /非回环服务来源/);
  assert.match(await c.tool('miyoo_init_project', { serviceOrigin: badOrigin513, startServer: false }, { fail: true }), /工具参数无效：serviceOrigin/);
  assert.match(await c.tool('miyoo_init_project', { serviceUrl: badOrigin513, startServer: false }, { fail: true }), /工具参数无效：serviceUrl/);
  assert.match(await c.tool('miyoo_init_project', { title: 'a'.repeat(121), startServer: false }, { fail: true }), /工具参数无效：title/);
  assert.match(await c.tool('miyoo_init_project', { project: 'a'.repeat(261), startServer: false }, { fail: true }), /工具参数无效：project/);
  assert.match(await c.tool('miyoo_init_project', { canvasDir: 'a'.repeat(65), startServer: false }, { fail: true }), /工具参数无效：canvasDir/);
  assert.match(await c.tool('miyoo_init_project', { serviceId: badId31, startServer: false }, { fail: true }), /工具参数无效：serviceId/);

  // services 数组上限：16 项内合法，17 项或深嵌套/超长字段拒绝。
  const tooManyServices = Array.from({ length: 17 }, (_, i) => ({
    id: `svc-${i + 1}`,
    origin: `http://127.0.0.1:${5200 + i}`,
  }));
  await c.tool('miyoo_init_project', { services: tooManyServices, startServer: false }, { fail: true });
  await c.tool('miyoo_init_project', {
    services: [{ id: 'web', origin: 'http://127.0.0.1:5173', command: 'c'.repeat(513) }],
    startServer: false,
  }, { fail: true });
  await c.tool('miyoo_init_project', {
    services: [{ id: 'web', origin: 'http://127.0.0.1:5173', deep: { a: { b: { c: { d: { e: { f: 1 } } } } } } }],
    startServer: false,
  }, { fail: true });

  // 2) miyoo_upsert_board 字段边界：boardId/parent(64), title/parentTitle(120, 含代理对码点), label(80), agentId(64), agentName(40), source, device.
  const okBoard64 = 'b' + 'a'.repeat(63);
  const badBoard65 = 'b' + 'a'.repeat(64);
  const emojiTitle120 = '😀'.repeat(120);
  const emojiTitle121 = '😀'.repeat(121);

  await c.tool('miyoo_upsert_board', {
    boardId: okBoard64,
    title: emojiTitle120,
    parent: 'g' + 'p'.repeat(63),
    parentTitle: '父'.repeat(120),
    parentKind: 'flow',
    label: '标'.repeat(80),
    agentId: 'x'.repeat(64),
    agentName: '名'.repeat(40),
    device: 'p'.repeat(40),
    source: { kind: 'placeholder', reason: 'r'.repeat(1024) },
  });
  await c.tool('miyoo_upsert_board', {
    boardId: 'board-two',
    title: '第二块',
    parent: 'g' + 'p'.repeat(63),
    device: { w: 390, h: 844 },
  });

  await c.tool('miyoo_upsert_board', { boardId: badBoard65, title: 'x' }, { fail: true });
  await c.tool('miyoo_upsert_board', { boardId: okBoard64, title: emojiTitle121 }, { fail: true });
  await c.tool('miyoo_upsert_board', { boardId: 'b2', parent: badBoard65 }, { fail: true });
  await c.tool('miyoo_upsert_board', { boardId: 'b2', parent: 'g2', parentTitle: 'a'.repeat(121) }, { fail: true });
  await c.tool('miyoo_upsert_board', { boardId: 'b2', label: 'a'.repeat(81) }, { fail: true });
  await c.tool('miyoo_upsert_board', { boardId: 'b2', agentId: 'a'.repeat(65) }, { fail: true });
  await c.tool('miyoo_upsert_board', { boardId: 'b2', agentName: 'a'.repeat(41) }, { fail: true });
  await c.tool('miyoo_upsert_board', { boardId: 'b2', device: 'a'.repeat(41) }, { fail: true });
  await c.tool('miyoo_upsert_board', { boardId: 'b2', device: { w: 390, h: 844, extra: { deep: 1 } } }, { fail: true });
  await c.tool('miyoo_upsert_board', { boardId: 'b2', source: { kind: 'placeholder', reason: 'r'.repeat(1025) } }, { fail: true });
  await c.tool('miyoo_upsert_board', {
    boardId: 'b2',
    source: { kind: 'placeholder', nested: { a: { b: { c: { d: 1 } } } } },
  }, { fail: true });
  const bigPropsSource = Object.fromEntries(Array.from({ length: 17 }, (_, i) => [`k${i}`, 'v']));
  await c.tool('miyoo_upsert_board', { boardId: 'b2', source: { kind: 'placeholder', ...bigPropsSource } }, { fail: true });

  // 3) miyoo_upsert_link & anchor & miyoo_remove & prompts/get 字段边界。
  await c.tool('miyoo_upsert_link', {
    linkId: 'l' + 'k'.repeat(63),
    from: okBoard64,
    to: 'board-two',
    label: '线'.repeat(80),
    anchor: {
      selector: 'a'.repeat(512),
      text: '文'.repeat(200),
      route: '/' + 'r'.repeat(511),
      side: 'right',
    },
  });
  await c.tool('miyoo_upsert_link', { linkId: 'l' + 'k'.repeat(64), from: okBoard64, to: 'board-two' }, { fail: true });
  await c.tool('miyoo_upsert_link', { from: okBoard64, to: 'board-two', label: '线'.repeat(81) }, { fail: true });
  await c.tool('miyoo_upsert_link', { from: okBoard64, to: 'board-two', anchor: { selector: 'a'.repeat(513) } }, { fail: true });
  await c.tool('miyoo_upsert_link', { from: okBoard64, to: 'board-two', anchor: { text: '文'.repeat(201) } }, { fail: true });
  await c.tool('miyoo_upsert_link', { from: okBoard64, to: 'board-two', anchor: { route: '/' + 'r'.repeat(512) } }, { fail: true });
  await c.tool('miyoo_remove', { id: badBoard65 }, { fail: true });
  await c.tool('miyoo_remove', { id: 'l' + 'k'.repeat(63) });

  assert.equal((await c.rpc('prompts/get', { name: 'add', arguments: { feature: 'f'.repeat(2000) } })).error, undefined);
  assert.equal((await c.rpc('prompts/get', { name: 'add', arguments: { feature: 'f'.repeat(2001) } })).error.code, -32602);

  // 4) 5 MiB 超大载荷被线性算法快拒，内存与耗时可控。
  const call = createCanvasTools({ project, server: 'http://miyoo.localhost:49993' });
  const hugeTitle = 't'.repeat(5 * 1024 * 1024);
  const hugeSource = { kind: 'placeholder', reason: 's'.repeat(5 * 1024 * 1024) };
  const t0 = performance.now();
  await assert.rejects(call('miyoo_upsert_board', { boardId: 'huge', title: hugeTitle }), /title/);
  await assert.rejects(call('miyoo_upsert_board', { boardId: 'huge', source: hugeSource }), /source/);
  assert.ok(performance.now() - t0 < 200, '5 MiB 载荷应在 200ms 内快速拒绝');

  // 5) stdin 单行 1 MiB 上限：刚好 1 MiB 通过；超限返回 JSON-RPC 错误且丢弃，后续合法请求继续正常应答。
  const rawProc = spawn(process.execPath, [server, '--project', project, '--server', 'http://miyoo.localhost:49993'], {
    env: { ...process.env, MIYOO_HOME: miyooHome },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const replies = [];
  const rawExited = once(rawProc, 'exit');
  createInterface({ input: rawProc.stdout }).on('line', line => replies.push(JSON.parse(line)));
  t.after(async () => {
    rawProc.stdin.end();
    await rawExited;
  });

  // 刚好 MAX_STDIN_LINE_BYTES (1 MiB) 的合法 ping 行（含空白填充）。
  const exactPrefix = '{"jsonrpc":"2.0","id":1,"method":"ping"';
  const exactPad = ' '.repeat(MAX_STDIN_LINE_BYTES - exactPrefix.length - 1);
  const exactLine = exactPrefix + exactPad + '}';
  assert.equal(Buffer.byteLength(exactLine, 'utf8'), MAX_STDIN_LINE_BYTES);
  rawProc.stdin.write(exactLine + '\n');

  // 超限 1 字节的畸形/超大行，紧跟一条合法请求。
  const overLine = 'x'.repeat(MAX_STDIN_LINE_BYTES + 1);
  rawProc.stdin.write(overLine + '\n');
  rawProc.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'ping' }) + '\n');
  rawProc.stdin.end();

  const [rawCode] = await rawExited;
  assert.equal(rawCode, 0, '超限单行不得导致 MCP 进程崩溃退出');
  assert.equal(replies.length, 3);
  assert.deepEqual(replies[0], { jsonrpc: '2.0', id: 1, result: {} });
  assert.equal(replies[1].id, null);
  assert.equal(replies[1].error.code, -32600);
  assert.deepEqual(replies[2], { jsonrpc: '2.0', id: 2, result: {} });
});

test('[MCP] MCP 默认使用 miyoo.localhost、拒绝旧域名主机并原样透传显式 MIYOO_SERVER', { timeout: 10000 }, async t => {
  const tmp = await mkdtemp(path.join(tmpdir(), 'miyoo-mcp-host-'));
  const miyooHome = path.join(tmp, 'miyoo-home');
  const project = path.join(tmp, 'proj');
  await mkdir(project, { recursive: true });
  t.after(() => rm(tmp, { recursive: true, force: true }));

  // 1) createCanvasTools 默认不允许旧域名主机。
  assert.throws(
    () => createCanvasTools({ project, server: `http://${LEGACY_CANVAS_HOSTNAME}:49993` }),
    /画布服务必须使用无凭据的本机 HTTP\(S\) 地址/,
  );

  // 2) 未传 --server 与 MIYOO_SERVER 时默认指向 miyoo.localhost:<MIYOO_PORT>。
  const defaultPort = await getFreePort();
  const cDefault = launch(t, ['--project', project], {
    ...process.env,
    MIYOO_HOME: miyooHome,
    MIYOO_PORT: String(defaultPort),
  });
  const initDefault = await cDefault.tool('miyoo_init_project', { startServer: false, serviceOrigin: 'http://127.0.0.1:5173' });
  assert.equal(initDefault.url, `${canvasOriginFor(defaultPort)}/${initDefault.slug}/`);
  assert.equal(initDefault.url, `http://${CANVAS_HOSTNAME}:${defaultPort}/${initDefault.slug}/`);

  // 3) 显式设置 MIYOO_SERVER（如 127.0.0.1 或旧域名）原样使用，不被静默替换；旧域名在 createCanvasTools 校验时直接报错。
  const explicitPort = await getFreePort();
  const cLoopback = launch(t, ['--project', project], {
    ...process.env,
    MIYOO_HOME: miyooHome,
    MIYOO_SERVER: `http://127.0.0.1:${explicitPort}`,
  });
  const statusLoopback = await cLoopback.tool('miyoo_status', {});
  assert.equal(statusLoopback.server.origin, `http://127.0.0.1:${explicitPort}`);

  const legacyProc = spawn(process.execPath, [server, '--project', project], {
    env: { ...process.env, MIYOO_HOME: miyooHome, MIYOO_SERVER: `http://${LEGACY_CANVAS_HOSTNAME}:${explicitPort}` },
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  let legacyErr = '';
  legacyProc.stderr.on('data', chunk => { legacyErr += chunk; });
  const [legacyCode] = await once(legacyProc, 'exit');
  assert.equal(legacyCode, 1);
  assert.match(legacyErr, /画布服务必须使用无凭据的本机 HTTP\(S\) 地址/);
});

test('[MCP] MCP 设备预设、图标键名与 guide.md/schema 保持同步', async t => {
  assert.deepEqual(Object.keys(DEVICE_PRESETS), Object.keys(devicePresets));
  const { icons } = await loadBundledModule('src/ui/icons.jsx', { shimReactDom: true, jsx: 'automatic' });
  assert.deepEqual([...iconNames].sort(), Object.keys(icons).sort(), 'icon-names.mjs 必须与 icons.jsx 保持 1:1 同步');

  const project = await mkdtemp(path.join(tmpdir(), 'miyoo-mcp-sync-'));
  const miyooHome = await mkdtemp(path.join(tmpdir(), 'miyoo-home-sync-'));
  await cp(fixture, project, { recursive: true });
  t.after(() => Promise.all([
    rm(project, { recursive: true, force: true }),
    rm(miyooHome, { recursive: true, force: true }),
  ]));

  const c = launch(t, ['--project', project, '--server', canvasOriginFor(49994)], { ...cleanAnonEnv(), MIYOO_HOME: miyooHome });
  const listed = await c.rpc('tools/list', {});
  const upsertTool = listed.result.tools.find(item => item.name === 'miyoo_upsert_board');
  assert.ok(upsertTool);
  const deviceDesc = upsertTool.inputSchema.properties.device.description;
  const contextDesc = upsertTool.inputSchema.properties.context.description;
  for (const id of Object.keys(devicePresets)) {
    assert.ok(deviceDesc.includes(id), `device 描述缺少预设 ${id}`);
  }
  for (const icon of iconNames) {
    assert.ok(contextDesc.includes(icon), `context 描述缺少图标 ${icon}`);
  }
});

test('[鉴权] miyoo_upsert_board 支持 context 合并/删键/白名单校验及横屏布局尺寸互换', async t => {
  const project = await mkdtemp(path.join(tmpdir(), 'miyoo-mcp-ctx-'));
  const miyooHome = await mkdtemp(path.join(tmpdir(), 'miyoo-home-ctx-'));
  await cp(fixture, project, { recursive: true });
  t.after(() => Promise.all([
    rm(project, { recursive: true, force: true }),
    rm(miyooHome, { recursive: true, force: true }),
  ]));

  const c = launch(t, ['--project', project, '--server', canvasOriginFor(49995)], { ...cleanAnonEnv(), MIYOO_HOME: miyooHome });
  const res1 = await c.tool('miyoo_upsert_board', {
    boardId: 'app-home',
    title: 'App 首页',
    device: 'iphone-15-pro',
    context: {
      orientation: 'landscape',
      host: 'app-ios',
      navigation: 'stack',
      statusBarColor: '#112233',
      safeArea: { top: 0, bottom: 21 },
      tabBar: {
        items: [
          { id: 'home', label: '首页', icon: 'LayoutGrid', path: '/home' },
          { id: 'bag', label: '购物袋', icon: 'ShoppingBag', path: '/bag' },
        ],
        active: 'home',
      },
      'x-custom': 'yes',
    },
  });
  assert.equal(res1.board.device, 'iphone-15-pro');
  assert.equal(res1.board.context.orientation, 'landscape');
  assert.equal(res1.board.context.host, 'app-ios');
  assert.deepEqual(resolveBoardSize(res1.board, {}, undefined), { w: 852, h: 393 });

  // 合并更新：只传 statusBarColor 与 safeArea.top: null，其余保留；随后整键传 null 清除。
  const res2 = await c.tool('miyoo_upsert_board', {
    boardId: 'app-home',
    context: { statusBarColor: null, safeArea: { top: null } },
  });
  assert.equal(res2.board.context.host, 'app-ios');
  assert.equal(res2.board.context.statusBarColor, undefined);
  assert.deepEqual(res2.board.context.safeArea, { bottom: 21 });

  const state = await c.tool('miyoo_get_state', {});
  const appBoard = state.boards.find(item => item.id === 'app-home');
  assert.equal(appBoard.device, 'iphone-15-pro');
  assert.equal(appBoard.context.host, 'app-ios');

  // 非法字段（非白名单且非 x-*）与非法 orientation 均拒绝。
  await c.tool('miyoo_upsert_board', {
    boardId: 'app-home',
    context: { unknownField: 1 },
  }, { fail: true });
  await c.tool('miyoo_upsert_board', {
    boardId: 'app-home',
    context: { orientation: 'upside-down' },
  }, { fail: true });

  // context: null 清除整个 context。
  const res3 = await c.tool('miyoo_upsert_board', { boardId: 'app-home', context: null });
  assert.equal(res3.board.context, undefined);
});

test('[MCP] Duo 内屏与外屏在未设方向、显式横屏、显式竖屏下 MCP 与画布尺寸一致且相邻排布不重叠', async t => {
  const cases = [
    { device: 'iphone-duo-unfolded', orientation: undefined, expected: { w: 951, h: 669 } },
    { device: 'iphone-duo-unfolded', orientation: 'landscape', expected: { w: 951, h: 669 } },
    { device: 'iphone-duo-unfolded', orientation: 'portrait', expected: { w: 669, h: 951 } },
    { device: 'iphone-duo-outer', orientation: undefined, expected: { w: 466, h: 678 } },
    { device: 'iphone-duo-outer', orientation: 'portrait', expected: { w: 466, h: 678 } },
    { device: 'iphone-duo-outer', orientation: 'landscape', expected: { w: 678, h: 466 } },
  ];

  for (const { device, orientation, expected } of cases) {
    const board = orientation ? { device, context: { orientation } } : { device };
    const mcpSize = resolveBoardSize(board, {}, undefined);
    const canvasGeo = deviceGeometry(board, undefined, {}, undefined);
    assert.deepEqual(mcpSize, expected, `${device} (${orientation ?? 'unset'}) MCP 尺寸不符`);
    assert.deepEqual({ w: canvasGeo.w, h: canvasGeo.h }, expected, `${device} (${orientation ?? 'unset'}) 画布尺寸不符`);
  }

  const project = await mkdtemp(path.join(tmpdir(), 'miyoo-mcp-duo-layout-'));
  const miyooHome = await mkdtemp(path.join(tmpdir(), 'miyoo-home-duo-'));
  await cp(fixture, project, { recursive: true });
  t.after(() => Promise.all([
    rm(project, { recursive: true, force: true }),
    rm(miyooHome, { recursive: true, force: true }),
  ]));

  const c = launch(t, ['--project', project, '--server', canvasOriginFor(49996)], { ...cleanAnonEnv(), MIYOO_HOME: miyooHome });
  const parent = 'duo-group';
  const created = [];
  for (let i = 0; i < cases.length; i++) {
    const { device, orientation, expected } = cases[i];
    const boardId = `duo-${i}`;
    const res = await c.tool('miyoo_upsert_board', {
      boardId,
      title: `Duo ${i}`,
      parent,
      parentTitle: 'Duo 分组',
      device,
      ...(orientation ? { context: { orientation } } : {}),
    });
    assert.deepEqual(resolveBoardSize(res.board, {}, undefined), expected);
    const geo = deviceGeometry(res.board, undefined, {}, undefined);
    assert.deepEqual({ w: geo.w, h: geo.h }, expected);
    created.push({ id: boardId, ...expected });
  }

  const state = await c.tool('miyoo_get_state', {});
  const rects = created.map(item => {
    const found = state.boards.find(b => b.id === item.id);
    assert.ok(
      found?.position && Number.isFinite(found.position.x) && Number.isFinite(found.position.y),
      `缺少画板 ${item.id} 坐标`,
    );
    return { id: item.id, x: found.position.x, y: found.position.y, w: item.w, h: item.h };
  });

  // 校验首个画板与相邻画板间距及所有画板均无重叠（含 44px 标题带）。
  assert.equal(rects[0].x, 0);
  assert.equal(rects[0].y, 0);
  assert.equal(rects[1].x, rects[0].x + 951 + 160);
  assert.equal(rects[1].y, 0);
  for (let i = 0; i < rects.length; i++) {
    for (let j = i + 1; j < rects.length; j++) {
      const a = rects[i];
      const b = rects[j];
      const overlap = a.x < b.x + b.w &&
        a.x + a.w > b.x &&
        a.y < b.y + b.h + 44 &&
        a.y + a.h + 44 > b.y;
      assert.equal(overlap, false, `${a.id} 与 ${b.id} 发生重叠`);
    }
  }
});

test('[MCP] MCP resolveBoardSize 继承 canvas.defaults 设备与方向，computeAutoPosition 处理较高遮挡分支不重叠', () => {
  const canvas = {
    defaults: { device: 'iphone-16-pro', orientation: 'landscape' },
    groups: [{ id: 'g', kind: 'flow', title: '流程' }],
    scenes: [
      { id: 'root', parent: 'g' },
      { id: 'tall-branch', parent: 'g', device: { w: 390, h: 1300 } },
    ],
    links: [
      { id: 'l1', from: 'root', to: 'tall-branch' },
      { id: 'l2', from: 'root', to: 'branch-2' },
    ],
  };
  assert.deepEqual(resolveBoardSize({ id: 'new-board' }, canvas, undefined), { w: 874, h: 402 });
  assert.deepEqual(resolveBoardSize({ id: 'custom-board', device: 'iphone-14' }, canvas, undefined), { w: 390, h: 844 });

  const pos = computeAutoPosition({
    canvas,
    layout: { nodes: { root: { x: 0, y: 0 }, 'tall-branch': { x: 874 + 160, y: 0 } } },
    boardId: 'branch-2',
    parent: 'g',
    w: 874,
    h: 402,
  });
  assert.deepEqual(pos, { x: 874 + 160, y: 1300 + 44 + 120 });
});

test('[MCP] miyoo_upsert_board 自动规整已登记服务 URL 并透出直连/未登记/跨站 app-* warnings', async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'miyoo-mcp-url-'));
  const home = await mkdtemp(path.join(tmpdir(), 'miyoo-home-url-'));
  t.after(() => Promise.all([rm(dir, { recursive: true, force: true }), rm(home, { recursive: true, force: true })]));

  const port = await getFreePort();
  const c = launch(t, ['--project', dir, '--server', `http://miyoo.localhost:${port}`], { ...cleanAnonEnv(), MIYOO_HOME: home });
  await c.tool('miyoo_init_project', {
    title: 'URL 规整测试',
    slug: 'url-norm',
    serviceOrigin: 'http://127.0.0.1:5173',
    serviceId: 'web',
    startServer: false,
  });

  // 1) source.url 命中本机 profile 已登记代理服务时，自动规整为 { kind: 'url', service, path }（保留 pathname + search + hash）。
  const normalized = await c.tool('miyoo_upsert_board', {
    boardId: 'checkout-confirm',
    title: '结算确认',
    source: { kind: 'url', url: 'http://127.0.0.1:5173/checkout/step-2?coupon=vip&tab=pay#summary' },
  });
  assert.deepEqual(normalized.board.source, {
    kind: 'url',
    service: 'web',
    path: '/checkout/step-2?coupon=vip&tab=pay#summary',
  });
  assert.ok(
    normalized.warnings?.some(item => item.code === 'SOURCE_URL_MATCHES_SERVICE' && item.level === 'warning' && item.message.includes('web')),
    JSON.stringify(normalized),
  );

  // 2) 未登记本机回环地址返回 SOURCE_DIRECT_URL warning，提示无桥直连与一键接入代理方式。
  const unregisteredLoopback = await c.tool('miyoo_upsert_board', {
    boardId: 'local-admin',
    title: '未登记管理端',
    source: { kind: 'url', url: 'http://localhost:4173/admin?view=all' },
  });
  assert.deepEqual(unregisteredLoopback.board.source, {
    kind: 'url',
    url: 'http://localhost:4173/admin?view=all',
  });
  assert.ok(
    unregisteredLoopback.warnings?.some(item =>
      item.code === 'SOURCE_DIRECT_URL' &&
      item.level === 'warning' &&
      item.message.includes('无桥直连') &&
      item.message.includes('一键接入代理'),
    ),
    JSON.stringify(unregisteredLoopback),
  );

  // 3) 外部跨站 URL + context.host: 'app-*' 透出 SOURCE_DIRECT_URL、DIRECT_LOSES_LAX_COOKIES 与 APP_HOST_WITHOUT_BRIDGE。
  const externalApp = await c.tool('miyoo_upsert_board', {
    boardId: 'ext-app-page',
    title: '外部 App 页面',
    source: { kind: 'url', url: 'https://example.invalid/landing?from=ads' },
    context: { host: 'app-ios' },
  });
  const extCodes = new Set((externalApp.warnings ?? []).map(item => item.code));
  assert.ok(extCodes.has('SOURCE_DIRECT_URL'), JSON.stringify(externalApp));
  assert.ok(extCodes.has('DIRECT_LOSES_LAX_COOKIES'), JSON.stringify(externalApp));
  assert.ok(extCodes.has('APP_HOST_WITHOUT_BRIDGE'), JSON.stringify(externalApp));

  // 4) 引用 profile 中未登记的 service 时透出 SERVICE_UNREGISTERED。
  const missingService = await c.tool('miyoo_upsert_board', {
    boardId: 'ghost-svc-page',
    title: '未登记服务引用',
    source: { kind: 'url', service: 'missing-svc', path: '/' },
  });
  assert.ok(
    missingService.warnings?.some(item => item.code === 'SERVICE_UNREGISTERED' && item.level === 'warning'),
    JSON.stringify(missingService),
  );

  // 5) miyoo_upsert_board 支持 radius: 0 呈现直角及传 null 恢复默认。
  const sharpBoard = await c.tool('miyoo_upsert_board', {
    boardId: 'poster-sharp',
    title: '直角海报',
    device: { w: 600, h: 900 },
    radius: 0,
  });
  assert.equal(sharpBoard.board.radius, 0);
  const resetBoard = await c.tool('miyoo_upsert_board', {
    boardId: 'poster-sharp',
    radius: null,
  });
  assert.equal(Object.hasOwn(resetBoard.board, 'radius'), false);
});

