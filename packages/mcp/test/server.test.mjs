import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { cp, lstat, mkdir, mkdtemp, readFile, rm, symlink, unlink, writeFile } from 'node:fs/promises';
import net from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { promisify } from 'node:util';
import { createCanvasTools, MAX_STDIN_LINE_BYTES } from '../src/server.mjs';
import { computeAutoPosition, DEVICE_PRESETS, resolveBoardSize } from '../src/layout-helper.mjs';
import { deviceGeometry, devicePresets } from '../../canvas/src/board/devices.mjs';
import { iconNames } from '../../canvas/src/ui/icon-names.mjs';
import { CANVAS_HOSTNAME, canvasOriginFor, LEGACY_CANVAS_HOSTNAME, stopRunningServer } from '../../server/src/control.mjs';
import { projectIdFor, resolveProjectLocation } from '../../server/src/project-location.mjs';
import { start } from '../../server/src/server.mjs';
import { RUNTIME_VERSION } from '../../server/src/version.mjs';

const execFileAsync = promisify(execFile);
const server = fileURLToPath(new URL('../src/server.mjs', import.meta.url));
const fixture = new URL('../../server/test/fixtures/schema-v0/', import.meta.url);
const readJson = async file => JSON.parse(await readFile(file, 'utf8'));

async function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(err => (err ? reject(err) : resolve(port)));
    });
  });
}

function cleanAnonEnv() {
  const next = { ...process.env };
  delete next.MIYOO_AGENT_ID;
  delete next.MIYOO_ORCA_SESSION_ID;
  delete next.ORCA_AGENT_SESSION_ID;
  delete next.ORCA_SESSION_ID;
  return next;
}

function launch(t, cli, env = cleanAnonEnv()) {
  const child = spawn(process.execPath, [server, ...cli], { env, stdio: ['pipe', 'pipe', 'pipe'] });
  const exited = once(child, 'exit');
  const pending = new Map();
  let serial = 0;
  let stderr = '';
  child.stderr.on('data', chunk => { stderr += chunk; });
  child.on('exit', code => {
    for (const { reject } of pending.values()) reject(new Error('MCP 退出 ' + code + ' ' + stderr));
    pending.clear();
  });
  createInterface({ input: child.stdout }).on('line', line => {
    const packet = JSON.parse(line);
    const reply = pending.get(packet.id);
    assert.ok(reply, '收到未请求的 MCP 响应');
    pending.delete(packet.id);
    reply.resolve(packet);
  });
  t.after(async () => {
    child.stdin.end();
    const [code] = await exited;
    assert.equal(code, 0, stderr);
  });
  async function rpc(method, params, badJson = false) {
    const id = badJson ? null : ++serial;
    const packet = { jsonrpc: '2.0', method, params, id };
    const result = new Promise((resolve, reject) => pending.set(id, { resolve, reject }));
    child.stdin.write((badJson ? '{' : JSON.stringify(packet)) + '\n');
    return result;
  }
  async function tool(name, args, { fail = false, raw = false } = {}) {
    const { result, error } = await rpc('tools/call', { name, arguments: args });
    assert.equal(error, undefined);
    assert.equal(Boolean(result.isError), fail, result.content[0].text);
    const text = result.content[0].text;
    if (fail || raw) return text;
    return JSON.parse(text);
  }
  return { rpc, tool, notification: method => child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method }) + '\n') };
}

async function eventReader(response) {
  const iterator = response.body.pipeThrough(new TextDecoderStream())[Symbol.asyncIterator]();
  let buffer = '';
  return async function nextPresence() {
    for (;;) {
      while (!buffer.includes('\n\n')) {
        const { done, value } = await iterator.next();
        assert.ok(!done, 'SSE 提前关闭');
        buffer += value;
      }
      const at = buffer.indexOf('\n\n');
      const message = buffer.slice(0, at);
      buffer = buffer.slice(at + 2);
      if (message.startsWith('event: presence\n')) return JSON.parse(message.split('data: ')[1]).agents;
    }
  };
}

test('stdio MCP 协议与项目增量写入，并行 Presence 经真实 HTTP/SSE 广播', { timeout: 12000 }, async t => {
  const project = await mkdtemp(path.join(tmpdir(), 'miyoo-mcp-'));
  await cp(fixture, project, { recursive: true });
  const canvas = path.join(project, 'canvas/canvas.json');
  const layout = path.join(project, 'canvas/layout.json');
  const app = await start({ project, port: 0 });
  t.after(async () => {
    app.server.closeAllConnections();
    await app.close();
    await rm(project, { recursive: true, force: true });
  });
  const c = launch(t, ['--project', project, '--server', app.origin]);
  const initResult = (await c.rpc('initialize', { protocolVersion: '2025-03-26' })).result;
  assert.equal(initResult.protocolVersion, '2025-03-26');
  assert.deepEqual(initResult.capabilities, { tools: {}, prompts: {} });
  assert.deepEqual(initResult.serverInfo, { name: 'miyoo-canvas', version: RUNTIME_VERSION });
  assert.match(initResult.instructions, /miyoo_guide/);
  assert.match(initResult.instructions, /miyoo_init_project/);

  c.notification('notifications/initialized');
  assert.deepEqual((await c.rpc('ping')).result, {});
  assert.equal((await c.rpc('ping', null, true)).error.code, -32700);
  assert.equal((await c.rpc('unknown')).error.code, -32601);
  assert.equal((await c.rpc('tools/call', {})).error.code, -32602);
  assert.deepEqual((await c.rpc('tools/list')).result.tools.map(tool => tool.name), [
    'miyoo_guide',
    'miyoo_init_project',
    'miyoo_status',
    'miyoo_configure_service',
    'miyoo_manage_identity',
    'miyoo_upsert_mock',
    'miyoo_record_mock',
    'miyoo_get_state',
    'miyoo_upsert_board',
    'miyoo_upsert_link',
    'miyoo_remove',
    'miyoo_set_presence',
    'miyoo_clear_presence',
    'miyoo_register_preview',
    'miyoo_unregister_preview',
    'miyoo_get_changes',
    'miyoo_ack_changes',
    'miyoo_report_changes',
    'miyoo_report_feedback',
  ]);
  const prior = await c.tool('miyoo_get_state', {});
  assert.ok(prior.groups.length && prior.pages.length && prior.boards.length);
  const response = await fetch(app.origin + '/' + app.slug + '/api/events', { signal: AbortSignal.timeout(8000) });
  const next = await eventReader(response);
  assert.deepEqual(await next(), []);
  const boardId = 'generated-board';
  const upsert = { boardId, title: '实时新增', parent: 'checkout-flow', device: { w: 320, h: 640 },
    x: 21, y: -40, 'x-agent-status': 'building', agentId: 'mcp-alpha', agentName: 'Codex', label: '构建中' };
  const result = await c.tool('miyoo_upsert_board', upsert);
  assert.deepEqual(result.board.source, { kind: 'placeholder' });
  assert.deepEqual(result.position, { x: 21, y: -40 });
  assert.equal((await next())[0].agentId, 'mcp-alpha');
  const newDevice = { w: 360, h: 720 };
  const [updatedBoard] = await Promise.all([
    c.tool('miyoo_upsert_board', { boardId, title: '实时更新', device: newDevice, x: 88, 'x-agent-status': 'ready' }),
    c.tool('miyoo_upsert_board', { boardId: 'parallel-board', title: '另一块', x: 2100, y: 356 }),
  ]);
  assert.ok(
    updatedBoard.warnings?.some(item => item.code === 'POSITION_IGNORED' && item.level === 'warning'),
    JSON.stringify(updatedBoard),
  );
  await Promise.all([
    c.tool('miyoo_set_presence', { agentId: 'mcp-beta', name: 'Gemini', boardId, x: 0.1, y: 0.9 }),
    c.tool('miyoo_set_presence', { agentId: 'mcp-gamma', name: 'Claude', x: -210, y: 140 }),
  ]);
  assert.equal((await next()).length, 2);
  assert.deepEqual((await next()).map(agent => agent.agentId).sort(), ['mcp-alpha', 'mcp-beta', 'mcp-gamma']);
  await c.tool('miyoo_clear_presence', { agentId: 'mcp-beta' });
  assert.deepEqual((await next()).map(agent => agent.agentId), ['mcp-alpha', 'mcp-gamma']);
  const state = await c.tool('miyoo_get_state', {});
  assert.equal(state.boards.length, prior.boards.length + 2);
  assert.deepEqual(state.boards.find(board => board.id === boardId), {
    id: boardId, title: '实时更新', parent: 'checkout-flow', position: { x: 21, y: -40 },
    source: { kind: 'placeholder' }, device: newDevice, 'x-agent-status': 'ready',
  });
  assert.deepEqual((await readJson(layout)).nodes['parallel-board'], { x: 2100, y: 356 });
  const beforeInvalid = await Promise.all([readFile(canvas, 'utf8'), readFile(layout, 'utf8')]);
  assert.match(await c.tool('miyoo_upsert_board', { boardId, parent: 'missing-parent', x: 72 }, { fail: true }), /parent/);
  assert.match(await c.tool('miyoo_upsert_board', { boardId, device: { w: -1, h: 720 } }, { fail: true }), /device/);
  assert.deepEqual(await Promise.all([readFile(canvas, 'utf8'), readFile(layout, 'utf8')]), beforeInvalid);
  for (const content of beforeInvalid) assert.doesNotMatch(content, /mcp-(?:alpha|beta|gamma)|agentId|expiresAt/);
});

test('MIYOO_PROJECT 与 MIYOO_SERVER 配置下，服务离线仍保存画板并创建缺省布局', { timeout: 6000 }, async t => {
  const project = await mkdtemp(path.join(tmpdir(), 'miyoo-mcp-offline-'));
  t.after(() => rm(project, { recursive: true, force: true }));
  await cp(fixture, project, { recursive: true });
  const file = path.join(project, 'canvas/layout.json');
  await unlink(file);
  const app = await start({ project, port: 0 });
  await app.close();
  const c = launch(t, [], { ...process.env, MIYOO_PROJECT: project, MIYOO_SERVER: app.origin });
  const result = await c.tool('miyoo_upsert_board', { boardId: 'offline-board', x: 15, agentId: 'offline' });
  assert.equal(result.board.id, 'offline-board');
  assert.deepEqual((await readJson(file)).nodes['offline-board'], { x: 15, y: 0 });
  assert.match(await c.tool('miyoo_set_presence', { agentId: 'offline', name: 'Codex' }, { fail: true }), /fetch failed/);
});

test('miyoo_guide 与 MCP prompts/list & prompts/get 返回完整规则与参数校验', { timeout: 6000 }, async t => {
  const project = await mkdtemp(path.join(tmpdir(), 'miyoo-mcp-guide-'));
  t.after(() => rm(project, { recursive: true, force: true }));
  await cp(fixture, project, { recursive: true });
  const c = launch(t, ['--project', project, '--server', 'http://miyoo.localhost:49998']);

  const guide = await c.tool('miyoo_guide', {}, { raw: true });
  for (const pattern of [
    /分组.*页面.*场景/,
    /已有页面/,
    /占位板/,
    /building/,
    /ready/,
    /禁止一次铺满/,
    /phone-small/,
    /tablet/,
    /desktop-wide/,
    /不要.*手机/,
    /160/,
    /120/,
    /after/,
    /所属容器（Section）的实际宽度/,
    /连线来源画板右侧/,
    /miyoo_get_state/,
    /miyoo_status/,
  ]) {
    assert.match(guide, pattern);
  }

  const listReply = (await c.rpc('prompts/list')).result;
  assert.deepEqual(listReply.prompts.map(item => item.name), ['init', 'add']);

  const initPrompt = (await c.rpc('prompts/get', { name: 'init', arguments: {} })).result;
  assert.equal(initPrompt.messages[0].role, 'user');
  assert.match(initPrompt.messages[0].content.text, /miyoo_init_project/);

  const addPrompt = (await c.rpc('prompts/get', { name: 'add', arguments: { feature: '结账与支付确认页' } })).result;
  assert.match(addPrompt.messages[0].content.text, /结账与支付确认页/);

  assert.equal((await c.rpc('prompts/get', { name: 'add', arguments: {} })).error.code, -32602);
  assert.equal((await c.rpc('prompts/get', { name: 'missing', arguments: {} })).error.code, -32602);
});

test('miyoo_init_project 端口推断、需确认、幂等、路径安全与服务切换', { timeout: 12000 }, async t => {
  const tmp = await mkdtemp(path.join(tmpdir(), 'miyoo-mcp-init-'));
  const miyooHome = path.join(tmp, 'miyoo-home');
  const appWithPkg = path.join(tmp, 'vite-app');
  const appBare = path.join(tmp, 'bare-app');
  const outsideTarget = path.join(tmp, 'outside-secret');
  const port = await getFreePort();
  const origin = `http://miyoo.localhost:${port}`;

  await mkdir(appWithPkg, { recursive: true });
  await mkdir(appBare, { recursive: true });
  await mkdir(outsideTarget, { recursive: true });
  await writeFile(path.join(appWithPkg, 'package.json'), JSON.stringify({
    name: 'vite-app',
    scripts: { dev: 'vite --port 5175' },
  }));

  t.after(async () => {
    await stopRunningServer({ origin }).catch(() => {});
    await rm(tmp, { recursive: true, force: true });
  });

  const env = { ...process.env, MIYOO_HOME: miyooHome, MIYOO_IDLE_MS: '60000' };
  const c1 = launch(t, ['--project', appWithPkg, '--server', origin], env);

  // 路径安全负例不得写入工作区外。
  assert.match(await c1.tool('miyoo_init_project', { project: '../outside-secret', startServer: false }, { fail: true }), /\.\./);
  assert.match(await c1.tool('miyoo_init_project', { project: '/etc', startServer: false }, { fail: true }), /绝对路径/);
  assert.match(await c1.tool('miyoo_init_project', { canvasDir: 'other', startServer: false }, { fail: true }), /canvas/);
  await symlink(outsideTarget, path.join(appBare, 'canvas'));
  assert.match(await c1.tool('miyoo_init_project', { project: '../bare-app', startServer: false }, { fail: true }), /\.\./);
  const cBare = launch(t, ['--project', appBare, '--server', origin], env);
  assert.match(await cBare.tool('miyoo_init_project', { startServer: false }, { fail: true }), /符号链接/);
  await unlink(path.join(appBare, 'canvas'));

  // 首次初始化推断端口并拉起服务。
  const first = await c1.tool('miyoo_init_project', { startServer: true });
  assert.equal(first.ok, true);
  assert.equal(first.slug, 'vite-app');
  assert.equal(first.url, origin + '/vite-app/');
  assert.deepEqual(first.created, { profile: true, canvas: true, layout: true });
  assert.equal(first.inferredService.origin, 'http://127.0.0.1:5175');
  assert.deepEqual(first.needsConfirmation, []);
  assert.equal(first.server.action, 'started');

  const status1 = await c1.tool('miyoo_status', {});
  assert.equal(status1.server.running, true);
  assert.equal(status1.server.matchesCurrentProject, true);
  assert.equal(status1.boardCount, 0);
  assert.deepEqual(status1.diagnostics, []);

  // 验证项目内不含 profile.json 且与 MIYOO_HOME 分离。
  await assert.rejects(lstat(path.join(appWithPkg, 'canvas/profile.json')), { code: 'ENOENT' });
  const files = [
    path.join(appWithPkg, 'canvas/canvas.json'),
    path.join(appWithPkg, 'canvas/layout.json'),
    path.join(first.profileDir, 'profile.json'),
  ];
  const beforeBytes = await Promise.all(files.map(file => readFile(file, 'utf8')));

  // 重复初始化幂等，不覆盖已有文件字节。
  const second = await c1.tool('miyoo_init_project', { startServer: true });
  assert.deepEqual(second.created, { profile: false, canvas: false, layout: false });
  assert.equal(second.server.action, 'running');
  assert.deepEqual(await Promise.all(files.map(file => readFile(file, 'utf8'))), beforeBytes);

  // 无 package.json 时提示需确认，且初始化第二个项目时不重启、不顶掉原项目，两项目同时可用。
  const secondProj = await cBare.tool('miyoo_init_project', { startServer: true });
  assert.equal(secondProj.needsConfirmation.length, 1);
  assert.equal(secondProj.server.action, 'running');
  assert.equal(secondProj.server.status.pid, first.server.status.pid);
  assert.deepEqual(await Promise.all(files.map(file => readFile(file, 'utf8'))), beforeBytes);
  const bareStatus = await cBare.tool('miyoo_status', {});
  assert.equal(bareStatus.server.matchesCurrentProject, true);
  const firstStatusAfterSecondInit = await c1.tool('miyoo_status', {});
  assert.equal(firstStatusAfterSecondInit.server.matchesCurrentProject, true);
});

test('miyoo_upsert_board 自动摆放、并发不重叠、连线与级联删除保护', { timeout: 10000 }, async t => {
  const tmp = await mkdtemp(path.join(tmpdir(), 'miyoo-mcp-layout-'));
  const miyooHome = path.join(tmp, 'miyoo-home');
  const project = path.join(tmp, 'proj');
  await mkdir(project, { recursive: true });
  t.after(() => rm(tmp, { recursive: true, force: true }));

  const env = { ...process.env, MIYOO_HOME: miyooHome };
  const c = launch(t, ['--project', project, '--server', 'http://miyoo.localhost:49997'], env);
  await c.tool('miyoo_init_project', { startServer: false, serviceOrigin: 'http://127.0.0.1:5173' });

  // 1) 同组并发新增多块板：自动创建父分组、从左到右沿最近新增兄弟依次排开不重叠（无固定 2400 截断）。
  const [b1, b2, b3, b4] = await Promise.all([
    c.tool('miyoo_upsert_board', { boardId: 'p1', title: '步骤1', parent: 'checkout', parentTitle: '结账流', parentKind: 'flow', device: 'tablet' }),
    c.tool('miyoo_upsert_board', { boardId: 'p2', title: '步骤2', parent: 'checkout', device: 'tablet' }),
    c.tool('miyoo_upsert_board', { boardId: 'p3', title: '步骤3', parent: 'checkout', device: 'tablet' }),
    c.tool('miyoo_upsert_board', { boardId: 'p4', title: '步骤4', parent: 'checkout', device: 'tablet' }),
  ]);
  const stepX = 768 + 160;
  assert.deepEqual(b1.position, { x: 0, y: 0 });
  assert.deepEqual(b2.position, { x: stepX, y: 0 });
  assert.deepEqual(b3.position, { x: stepX * 2, y: 0 });
  assert.deepEqual(b4.position, { x: stepX * 3, y: 0 });

  // 验证直接调用 computeAutoPosition：若有入边指向新板，优先放源板右侧不重叠位置，且有阻挡时自动避让。
  const linkedPos = computeAutoPosition({
    canvas: {
      groups: [{ id: 'g1', title: 'G1', kind: 'free' }],
      pages: [],
      scenes: [
        { id: 'src', parent: 'g1', source: { kind: 'placeholder' }, device: 'phone' },
      ],
      links: [{ id: 'l1', from: 'src', to: 'dst', kind: 'navigate' }],
    },
    layout: { nodes: { src: { x: 100, y: 200 } } },
    boardId: 'dst',
    parent: 'g1',
    w: 390,
    h: 844,
  });
  assert.deepEqual(linkedPos, { x: 100 + 390 + 160, y: 200 });

  const avoidedPos = computeAutoPosition({
    canvas: {
      groups: [{ id: 'g1', title: 'G1', kind: 'free' }],
      pages: [],
      scenes: [
        { id: 'src', parent: 'g1', source: { kind: 'placeholder' }, device: 'phone' },
        { id: 'blocker', parent: 'g1', source: { kind: 'placeholder' }, device: 'phone' },
      ],
      links: [{ id: 'l1', from: 'src', to: 'dst', kind: 'navigate' }],
    },
    layout: { nodes: { src: { x: 100, y: 200 }, blocker: { x: 100 + 390 + 160, y: 200 } } },
    boardId: 'dst',
    parent: 'g1',
    w: 390,
    h: 844,
  });
  assert.deepEqual(avoidedPos, { x: 100 + 390 + 160, y: 200 + 844 + 44 + 120 });

  // 2) 新增与更新连线。
  const linkRes = await c.tool('miyoo_upsert_link', { from: 'p1', to: 'p2', kind: 'navigate', label: '下一步' });
  assert.equal(linkRes.link.from, 'p1');
  assert.equal(linkRes.link.to, 'p2');
  assert.equal(linkRes.link.label, '下一步');

  // 3) 删除分组默认拒绝；传 cascade: true 后级联清理分组、子板、连线与 layout。
  assert.match(await c.tool('miyoo_remove', { id: 'checkout' }, { fail: true }), /cascade/);
  const rmRes = await c.tool('miyoo_remove', { id: 'checkout', cascade: true });
  assert.equal(rmRes.removed.id, 'checkout');
  const after = await c.tool('miyoo_get_state', {});
  assert.deepEqual(after.groups, []);
  assert.deepEqual(after.boards, []);
  assert.deepEqual(after.links, []);
  assert.deepEqual((await readJson(path.join(project, 'canvas/layout.json'))).nodes, {});
});

test('miyoo_register_preview / miyoo_unregister_preview、preview 绑定与解绑、多进程并发重算不重叠', { timeout: 15000 }, async t => {
  const tmp = await mkdtemp(path.join(tmpdir(), 'miyoo-mcp-preview-'));
  const miyooHome = path.join(tmp, 'miyoo-home');
  const project = path.join(tmp, 'proj');
  await mkdir(project, { recursive: true });
  const env = { ...process.env, MIYOO_HOME: miyooHome };

  const port = await getFreePort();
  const origin = `http://miyoo.localhost:${port}`;
  const c1 = launch(t, ['--project', project, '--server', origin], env);
  const c2 = launch(t, ['--project', project, '--server', origin], env);

  const initRes = await c1.tool('miyoo_init_project', {
    startServer: true,
    services: [{ id: 'web', origin: 'http://127.0.0.1:5173', shareCookies: false }],
  });
  const initCanvasRes = await fetch(new URL('api/canvas', initRes.url).href);
  assert.equal(initCanvasRes.status, 200);
  const initCanvas = await initCanvasRes.json();
  assert.equal(initCanvas.runtime.services[0].shareCookies, false);
  t.after(async () => {
    await stopRunningServer({ origin }).catch(() => {});
    await rm(tmp, { recursive: true, force: true });
  });

  // 1) 登记与注销预览。
  const reg = await c1.tool('miyoo_register_preview', {
    serviceId: 'web',
    origin: 'http://127.0.0.1:5174',
    agentName: 'Codex',
    label: 'feat-a',
    previewId: 'feat-a',
    ttlMs: 30_000,
  });
  assert.equal(reg.ok, true);
  assert.equal(reg.previewId, 'feat-a');
  assert.match(reg.proxyOrigin, new RegExp('^http://feat-a\\.web\\.[a-z0-9-]+\\.miyoo\\.localhost:' + port + '$'));
  assert.ok(Number.isInteger(reg.suggestedPort) && reg.suggestedPort > 0);
  assert.ok(reg.expiresAt > Date.now());

  await assert.rejects(c1.tool('miyoo_register_preview', {
    serviceId: 'web',
    origin: 'http://example.com:5174',
  }), /回环/);

  // 2) miyoo_upsert_board 绑定 preview / 省略保留 / null 解绑。
  await c1.tool('miyoo_upsert_board', {
    boardId: 'prev-board',
    title: '预览板',
    parent: 'g1',
    parentTitle: '分组1',
    source: { kind: 'url', service: 'web', path: '/' },
    preview: 'feat-a',
  });
  let state = await c1.tool('miyoo_get_state', {});
  assert.equal(state.boards.find(b => b.id === 'prev-board')['x-preview'], 'feat-a');

  await c1.tool('miyoo_upsert_board', { boardId: 'prev-board', title: '预览板更新' });
  state = await c1.tool('miyoo_get_state', {});
  assert.equal(state.boards.find(b => b.id === 'prev-board')['x-preview'], 'feat-a');

  await c1.tool('miyoo_upsert_board', { boardId: 'prev-board', preview: null });
  state = await c1.tool('miyoo_get_state', {});
  assert.equal(state.boards.find(b => b.id === 'prev-board')['x-preview'], undefined);

  const unreg = await c1.tool('miyoo_unregister_preview', { previewId: 'feat-a' });
  assert.equal(unreg.ok, true);
  assert.equal(unreg.removed, true);

  // 3) 两个独立 MCP 进程并发新增画板（省略坐标），验证 ETAG_CONFLICT 重试后位置重算且不重叠。
  const [r1, r2] = await Promise.all([
    c1.tool('miyoo_upsert_board', { boardId: 'race-a', title: '并发A', parent: 'race-group', parentTitle: '并发组', device: 'phone' }),
    c2.tool('miyoo_upsert_board', { boardId: 'race-b', title: '并发B', parent: 'race-group', parentTitle: '并发组', device: 'phone' }),
  ]);
  const finalState = await c1.tool('miyoo_get_state', {});
  const a = finalState.boards.find(b => b.id === 'race-a');
  const b = finalState.boards.find(b => b.id === 'race-b');
  assert.ok(a && b && a.position && b.position, '两块板及坐标均已写入');
  assert.deepEqual(r1.position, a.position);
  assert.deepEqual(r2.position, b.position);
  const overlaps = (p1, p2) =>
    p1.x < p2.x + 390 && p1.x + 390 > p2.x &&
    p1.y < p2.y + 844 + 44 && p1.y + 844 + 44 > p2.y;
  assert.equal(overlaps(a.position, b.position), false, `并发双写坐标不得重叠: ${JSON.stringify([a.position, b.position])}`);
});

test('Git 工作树写回主检出目录且 projectId 一致；非 Git 与裸仓带提示回退', { timeout: 12000 }, async t => {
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

test('miyoo_upsert_link 支持 anchor 校验、字段级增量合并、移除与 guide 说明', { timeout: 8000 }, async t => {
  const tmp = await mkdtemp(path.join(tmpdir(), 'miyoo-mcp-anchor-'));
  const project = path.join(tmp, 'proj');
  await mkdir(project, { recursive: true });
  t.after(() => rm(tmp, { recursive: true, force: true }));

  const c = launch(t, ['--project', project, '--server', 'http://miyoo.localhost:49994'], {
    ...process.env,
    MIYOO_HOME: path.join(tmp, 'miyoo-home'),
  });
  await c.tool('miyoo_init_project', { startServer: false, serviceId: 'web', serviceOrigin: 'http://127.0.0.1:5173' });

  const guide = await c.tool('miyoo_guide', {}, { raw: true });
  assert.match(guide, /anchor/);
  assert.match(guide, /data-\*/);
  assert.match(guide, /selector/);
  assert.match(guide, /side/);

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

test('MCP 输入上限：各工具字段边界、码点精算、5 MiB 载荷快拒与 stdin 1 MiB 单行丢弃恢复', { timeout: 12000 }, async t => {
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

test('MCP 默认使用 miyoo.localhost、拒绝旧域名主机并原样透传显式 MIYOO_SERVER', { timeout: 10000 }, async t => {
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

test('MCP 设备预设、图标键名与 guide.md/schema 保持同步', async t => {
  assert.deepEqual(Object.keys(DEVICE_PRESETS), Object.keys(devicePresets));
  const iconsSource = await readFile(new URL('../../canvas/src/ui/icons.jsx', import.meta.url), 'utf8');
  const start = iconsSource.indexOf('export const icons = Object.freeze({');
  const end = iconsSource.indexOf('});', start);
  assert.ok(start >= 0 && end > start, '未找到 icons.jsx 的导出表');
  const jsxKeys = iconsSource
    .slice(start + 'export const icons = Object.freeze({'.length, end)
    .split(',')
    .map(part => part.trim())
    .filter(Boolean)
    .map(part => part.split(':')[0].trim());
  assert.deepEqual([...iconNames].sort(), [...new Set(jsxKeys)].sort(), 'icon-names.mjs 必须与 icons.jsx 保持 1:1 同步');

  const project = await mkdtemp(path.join(tmpdir(), 'miyoo-mcp-sync-'));
  await cp(fixture, project, { recursive: true });
  t.after(() => rm(project, { recursive: true, force: true }));

  const c = launch(t, ['--project', project, '--server', canvasOriginFor(49994)]);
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

  const guideFromTool = await c.tool('miyoo_guide', {}, { raw: true });
  const guideFromDisk = await readFile(new URL('../guide.md', import.meta.url), 'utf8');
  assert.equal(guideFromTool, guideFromDisk);
  for (const [id, preset] of Object.entries(devicePresets)) {
    assert.ok(guideFromDisk.includes(id), `guide.md 缺少预设 ${id}`);
    assert.ok(guideFromDisk.includes(`${preset.w}×${preset.h}`), `guide.md 缺少预设尺寸 ${id} (${preset.w}×${preset.h})`);
  }
  assert.ok(!guideFromDisk.includes('不支持横竖屏切换'), 'guide.md 不应再写 Duo 不支持横竖屏切换');
  assert.ok(!guideFromDisk.includes('不支持切换方向'), 'guide.md 不应再写 Duo 不支持切换方向');
  assert.ok(guideFromDisk.includes('`iphone-duo-unfolded` 默认 `landscape`'), 'guide.md 应写明 iphone-duo-unfolded 默认横屏例外');
  assert.ok(guideFromDisk.includes('同一 Section / 同一场景内建连线'), 'guide.md 应写明仅在同一 Section / 同一场景内建连线');
  assert.ok(guideFromDisk.includes('3 级按需识别与启用指引'), 'guide.md 应包含设计系统 3 级按需识别与启用指引');
  assert.ok(guideFromDisk.includes('@zhoujieh/miyoo-design'), 'guide.md 应指引按需使用 @zhoujieh/miyoo-design');
  assert.ok(guideFromDisk.includes('--zh --dense --json'), 'guide.md 应说明项目内 CLI 支持 --zh --dense --json');
  for (const icon of iconNames) {
    assert.ok(guideFromDisk.includes(`\`${icon}\``), `guide.md 缺少 tabBar 图标 ${icon}`);
  }
});

test('miyoo_upsert_board 支持 context 合并/删键/白名单校验及横屏布局尺寸互换', async t => {
  const project = await mkdtemp(path.join(tmpdir(), 'miyoo-mcp-ctx-'));
  await cp(fixture, project, { recursive: true });
  t.after(() => rm(project, { recursive: true, force: true }));

  const c = launch(t, ['--project', project, '--server', canvasOriginFor(49995)]);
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

test('Duo 内屏与外屏在未设方向、显式横屏、显式竖屏下 MCP 与画布尺寸一致且相邻排布不重叠', async t => {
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
  await cp(fixture, project, { recursive: true });
  t.after(() => rm(project, { recursive: true, force: true }));

  const c = launch(t, ['--project', project, '--server', canvasOriginFor(49996)]);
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

test('MCP resolveBoardSize 继承 canvas.defaults 设备与方向，computeAutoPosition 处理较高遮挡分支不重叠', () => {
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

test('miyoo_upsert_board 自动规整已登记服务 URL 并透出直连/未登记/跨站 app-* warnings', async t => {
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
