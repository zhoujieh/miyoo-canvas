import assert from 'node:assert/strict';
import { cp, lstat, mkdir, mkdtemp, readFile, rm, symlink, unlink, writeFile } from 'node:fs/promises';
import net from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { computeAutoPosition } from '../src/layout-helper.mjs';
import { stopRunningServer } from '../../server/src/domains/kernel/control.mjs';
import { start } from '../../server/src/server.mjs';
import { RUNTIME_VERSION } from '../../server/src/domains/kernel/version.mjs';
import { getFreePort, readJson } from './helpers/test-utils.mjs';
import { cleanAnonEnv, eventReader, launch, schemaV0Fixture as fixture } from './helpers/mcp-server-harness.mjs';

test('[MCP] stdio MCP 协议与项目增量写入，并行 Presence 经真实 HTTP/SSE 广播', { timeout: 12000 }, async t => {
  const project = await mkdtemp(path.join(tmpdir(), 'miyoo-mcp-'));
  const miyooHome = await mkdtemp(path.join(tmpdir(), 'miyoo-home-mcp-'));
  await cp(fixture, project, { recursive: true });
  const canvas = path.join(project, 'canvas/canvas.json');
  const layout = path.join(project, 'canvas/layout.json');
  const app = await start({ project, port: 0, lock: true, miyooHome });
  t.after(async () => {
    app.server.closeAllConnections();
    await app.close();
    await Promise.all([
      rm(project, { recursive: true, force: true }),
      rm(miyooHome, { recursive: true, force: true }),
    ]);
  });
  const c = launch(t, ['--project', project, '--server', app.origin], { ...cleanAnonEnv(), MIYOO_HOME: miyooHome });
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
    'miyoo_upsert_board', 'miyoo_plan_boards', 'miyoo_arrange_section',
    'miyoo_upsert_link', 'miyoo_batch_mutate', 'miyoo_capture_surface', 'miyoo_doctor',
    'miyoo_remove',
    'miyoo_set_presence',
    'miyoo_clear_presence',
    'miyoo_register_preview',
    'miyoo_unregister_preview',
    'miyoo_get_changes',
    'miyoo_ack_changes',
    'miyoo_report_changes', 'miyoo_report_feedback', 'miyoo_ask_user', 'miyoo_get_requirement_board', 'miyoo_upsert_requirement_board', 'miyoo_upsert_metrics_snapshot',
    'miyoo_get_component_library', 'miyoo_upsert_component_library', 'miyoo_import_figma',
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

test('[MCP] MIYOO_PROJECT 与 MIYOO_SERVER 配置下，服务离线仍保存画板并创建缺省布局', { timeout: 6000 }, async t => {
  const project = await mkdtemp(path.join(tmpdir(), 'miyoo-mcp-offline-'));
  const miyooHome = await mkdtemp(path.join(tmpdir(), 'miyoo-home-offline-'));
  t.after(() => Promise.all([
    rm(project, { recursive: true, force: true }),
    rm(miyooHome, { recursive: true, force: true }),
  ]));
  await cp(fixture, project, { recursive: true });
  const file = path.join(project, 'canvas/layout.json');
  await unlink(file);
  const app = await start({ project, port: 0, lock: true, miyooHome });
  await app.close();
  const c = launch(t, [], { ...process.env, MIYOO_HOME: miyooHome, MIYOO_PROJECT: project, MIYOO_SERVER: app.origin });
  const result = await c.tool('miyoo_upsert_board', { boardId: 'offline-board', x: 15, agentId: 'offline' });
  assert.equal(result.board.id, 'offline-board');
  assert.deepEqual((await readJson(file)).nodes['offline-board'], { x: 15, y: 0 });
  assert.match(await c.tool('miyoo_set_presence', { agentId: 'offline', name: 'Codex' }, { fail: true }), /fetch failed/);
});

test('[MCP] miyoo_guide 与 MCP prompts/list & prompts/get 返回完整规则与参数校验', { timeout: 6000 }, async t => {
  const project = await mkdtemp(path.join(tmpdir(), 'miyoo-mcp-guide-'));
  const miyooHome = await mkdtemp(path.join(tmpdir(), 'miyoo-home-guide-'));
  t.after(() => Promise.all([
    rm(project, { recursive: true, force: true }),
    rm(miyooHome, { recursive: true, force: true }),
  ]));
  await cp(fixture, project, { recursive: true });
  const c = launch(t, ['--project', project, '--server', 'http://miyoo.localhost:49998'], { ...cleanAnonEnv(), MIYOO_HOME: miyooHome });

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

test('[MCP] miyoo_init_project 端口推断、需确认、幂等、路径安全与服务切换', { timeout: 12000 }, async t => {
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

test('[MCP] miyoo_upsert_board 自动摆放、并发不重叠、连线与级联删除保护', { timeout: 10000 }, async t => {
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

test('[MCP] miyoo_register_preview / miyoo_unregister_preview、preview 绑定与解绑、多进程并发重算不重叠', { timeout: 15000 }, async t => {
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
