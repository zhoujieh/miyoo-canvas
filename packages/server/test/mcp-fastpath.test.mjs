import assert from 'node:assert/strict';
import { cp, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { createRequire, syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { SCHEMA_VERSION } from '@miyoo/schema';
import { readServerLock } from '../src/domains/kernel/control.mjs';
import { handleMcpFastpath } from '../src/domains/kernel/mcp-fastpath.mjs';
import { createOrcaDirectManager } from '../src/domains/agents-host/orca-direct.mjs';
import { start } from '../src/server.mjs';
import { closeAllLedgers, listOpLog } from '../src/domains/storage/sqlite-ledger.mjs';
import { listThreadTurns } from '../src/domains/storage/thread-store.mjs';

const require = createRequire(import.meta.url);
const cjsFsPromises = require('node:fs/promises');
const fixture = new URL('./fixtures/schema-v0/', import.meta.url);

async function readSseUntil(reader, predicate, timeoutMs = 2000) {
  let acc = '';
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const remaining = Math.max(20, deadline - Date.now());
    const chunk = await Promise.race([
      reader.read(),
      new Promise((_, rej) => setTimeout(() => rej(new Error('等待 SSE 帧超时')), remaining)),
    ]);
    if (chunk.done) break;
    acc += chunk.value ?? '';
    if (predicate(acc)) return acc;
  }
  throw new Error(`未收到预期 SSE 帧，已收到：${acc.slice(0, 300)}`);
}

async function makeLargeFixture(boardCount = 150, sceneCount = 15) {
  const project = await mkdtemp(path.join(tmpdir(), 'miyoo-fp-proj-'));
  const miyooHome = await mkdtemp(path.join(tmpdir(), 'miyoo-fp-home-'));
  const profileDir = await mkdtemp(path.join(tmpdir(), 'miyoo-fp-prof-'));
  await cp(fixture, project, { recursive: true });
  await writeFile(path.join(profileDir, 'profile.json'), JSON.stringify({ schema: 'miyoo/0', id: 'proj-fp-test', services: [] }, null, 2));
  const groups = Array.from({ length: sceneCount }, (_, i) => ({
    id: `scene-${String(i).padStart(2, '0')}`,
    title: `场景 ${i}`,
    kind: 'free',
    nav: true,
  }));
  const kinds = ['url', 'miniapp', 'native-app', 'image', 'placeholder'];
  const scenes = Array.from({ length: boardCount }, (_, i) => {
    const kind = kinds[i % kinds.length];
    let source;
    if (kind === 'url') source = { kind: 'url', url: `https://example.com/p/${i}` };
    else if (kind === 'miniapp') source = { kind: 'miniapp', appId: 'wx123', entryPath: `/pages/p${i}/index` };
    else if (kind === 'native-app') source = { kind: 'native-app', platform: 'ios', route: `/screen/${i}` };
    else if (kind === 'image') source = { kind: 'image', src: `assets/b-${i}.png` };
    else source = { kind: 'placeholder', reason: `待开发 ${i}` };
    return {
      id: `board-${String(i).padStart(3, '0')}`,
      title: `画板 ${i}`,
      parent: groups[i % sceneCount].id,
      device: 'iphone-14',
      source,
      context: { host: 'app-ios', orientation: 'portrait', safeArea: { top: 47, bottom: 34 } },
    };
  });
  const links = Array.from({ length: 120 }, (_, i) => ({
    id: `lnk-${String(i).padStart(3, '0')}`,
    from: scenes[i % boardCount].id,
    to: scenes[(i + 1) % boardCount].id,
    kind: 'navigate',
    label: `跳转 ${i}`,
  }));
  await writeFile(
    path.join(project, 'canvas/canvas.json'),
    JSON.stringify({ schema: 'miyoo/0', title: '多端压测项目', groups, pages: [], scenes, links }, null, 2),
  );
  const nodes = Object.fromEntries(scenes.map((s, i) => [s.id, { x: (i % 5) * 550, y: Math.floor(i / 5) * 960 }]));
  await writeFile(path.join(project, 'canvas/layout.json'), JSON.stringify({ schema: 'miyoo/0', nodes }, null, 2));
  return { project, miyooHome, profileDir };
}

test('[安全] /api/mcp-fastpath 拦截公网评审、非法方法、伪造令牌与跨站请求', async t => {
  const pubRes = await handleMcpFastpath(
    { method: 'POST', headers: {} },
    { origin: 'http://miyoo.localhost:1234', isPublicReview: true },
  );
  assert.equal(pubRes.status, 403);
  assert.equal(pubRes.body.code, 'PUBLIC_FORBIDDEN');

  const getRes = await handleMcpFastpath(
    { method: 'GET', headers: {} },
    { origin: 'http://miyoo.localhost:1234', isPublicReview: false },
  );
  assert.equal(getRes.status, 405);

  const badCtrl = await handleMcpFastpath(
    { method: 'POST', headers: { 'x-miyoo-control-token': 'bad' } },
    { origin: 'http://miyoo.localhost:1234', verifyControlToken: () => false },
  );
  assert.equal(badCtrl.status, 403);
  assert.equal(badCtrl.body.code, 'CONTROL_TOKEN_INVALID');

  const badAgent = await handleMcpFastpath(
    { method: 'POST', headers: { 'x-miyoo-agent-token': 'bad' } },
    { origin: 'http://miyoo.localhost:1234', verifyAgentToken: () => null },
  );
  assert.equal(badAgent.status, 403);
  assert.equal(badAgent.body.code, 'AGENT_TOKEN_INVALID');

  const crossOrigin = await handleMcpFastpath(
    { method: 'POST', headers: { origin: 'https://evil.example', 'x-miyoo-control-token': 'ok' } },
    { origin: 'http://miyoo.localhost:1234', verifyControlToken: () => true },
  );
  assert.equal(crossOrigin.status, 403);
  assert.equal(crossOrigin.body.code, 'ORIGIN_FORBIDDEN');

  const crossSite = await handleMcpFastpath(
    { method: 'POST', headers: { 'sec-fetch-site': 'cross-site' }, socket: { remoteAddress: '127.0.0.1' } },
    { origin: 'http://miyoo.localhost:1234' },
  );
  assert.equal(crossSite.status, 403);

  // [T2-P1-6] 无令牌回退分支：无浏览器头的裸本地进程（无 ControlToken / AgentToken）必须 403，缺或错 PageToken 同源请求同样 403
  const rtWithPageToken = { verifyPageToken: tok => tok === 'page-tok-ok' };
  const cliLoopback = await handleMcpFastpath(
    { method: 'POST', headers: {}, socket: { remoteAddress: '127.0.0.1' } },
    { origin: 'http://miyoo.localhost:1234', rt: rtWithPageToken, readJsonBody: async () => ({}) },
  );
  assert.equal(cliLoopback.status, 403);
  assert.equal(cliLoopback.body.code, 'LOCAL_TOKEN_REQUIRED');

  const sameOriginNoPageTok = await handleMcpFastpath(
    {
      method: 'POST',
      headers: { 'sec-fetch-site': 'same-origin', origin: 'http://miyoo.localhost:1234' },
      socket: { remoteAddress: '127.0.0.1' },
    },
    { origin: 'http://miyoo.localhost:1234', rt: rtWithPageToken, readJsonBody: async () => ({}) },
  );
  assert.equal(sameOriginNoPageTok.status, 403);
  assert.equal(sameOriginNoPageTok.body.code, 'PAGE_TOKEN_INVALID');

  const sameOriginBadPageTok = await handleMcpFastpath(
    {
      method: 'POST',
      headers: { referer: 'http://miyoo.localhost:1234/demo/', 'x-miyoo-page-token': 'forged' },
      socket: { remoteAddress: '127.0.0.1' },
    },
    { origin: 'http://miyoo.localhost:1234', rt: rtWithPageToken, readJsonBody: async () => ({}) },
  );
  assert.equal(sameOriginBadPageTok.status, 403);
  assert.equal(sameOriginBadPageTok.body.code, 'PAGE_TOKEN_INVALID');

  const sameOriginValidPageTok = await handleMcpFastpath(
    {
      method: 'POST',
      headers: { 'sec-fetch-site': 'same-origin', 'x-miyoo-page-token': 'page-tok-ok' },
      socket: { remoteAddress: '127.0.0.1' },
    },
    { origin: 'http://miyoo.localhost:1234', rt: rtWithPageToken, readJsonBody: async () => ({}) },
  );
  assert.equal(sameOriginValidPageTok.status, 400);
  assert.equal(sameOriginValidPageTok.body.code, 'INVALID_ACTION');
});

test('[直通] 150 板渐进式 get_state(summary/scene/full) 与单事务 batch_mutate（0ms SSE + SQLite op_log + 原子回滚）', { timeout: 15000 }, async t => {
  const { project, miyooHome, profileDir } = await makeLargeFixture(150, 15);
  const app = await start({ project, profile: profileDir, port: 0, lock: true, miyooHome });
  t.after(async () => {
    await app.close();
    closeAllLedgers();
    await rm(project, { recursive: true, force: true });
    await rm(miyooHome, { recursive: true, force: true });
    await rm(profileDir, { recursive: true, force: true });
  });
  const lock = await readServerLock(app.port, miyooHome);
  const url = `${app.origin}/${app.slug}/api/mcp-fastpath`;
  const post = async body => {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Miyoo-Control-Token': lock.token },
      body: JSON.stringify(body),
    });
    return { status: res.status, json: await res.json() };
  };

  // 1) summary / scene / full 体积与多端计数校验
  const fullRes = await post({ action: 'get_state' });
  const summaryRes = await post({ action: 'get_state', scope: 'summary' });
  const sceneRes = await post({ action: 'get_state', scope: 'scene', sceneId: 'scene-00' });
  assert.equal(fullRes.status, 200, JSON.stringify(fullRes.json));
  assert.equal(summaryRes.status, 200, JSON.stringify(summaryRes.json));
  assert.equal(sceneRes.status, 200, JSON.stringify(sceneRes.json));

  const fullBytes = Buffer.byteLength(JSON.stringify(fullRes.json), 'utf8');
  const summaryBytes = Buffer.byteLength(JSON.stringify(summaryRes.json), 'utf8');
  assert.ok(summaryBytes < 4096, `150 板 summary 应 < 4KB，实际 ${summaryBytes} B`);
  assert.ok(fullBytes / summaryBytes >= 15, `summary 应大幅缩减体积，full=${fullBytes}, summary=${summaryBytes}`);
  assert.deepEqual(summaryRes.json.surfaceCounts, { web: 30, miniapp: 30, 'native-app': 30, image: 30, placeholder: 30 });
  assert.equal(summaryRes.json.boardCount, 150);
  assert.equal(summaryRes.json.linkCount, 120);
  assert.equal(sceneRes.json.boards.length, 10);
  assert.equal(fullRes.json.boards.length, 150);
  assert.equal(fullRes.json.fastpath, true);
  assert.equal(fullRes.json.summary.boardCount, 150);

  // 2) 建立 SSE 监听，验证 batch_mutate 0ms 直推 + 10 板 15 线含 miniapp/native-app uiTree
  const sseRes = await fetch(`${app.origin}/${app.slug}/api/events`);
  const reader = sseRes.body.pipeThrough(new TextDecoderStream()).getReader();
  t.after(() => reader.cancel().catch(() => {}));
  // 完整排空初始握手快照帧（直至末尾 safe-area-status 事件）
  await readSseUntil(reader, text => text.includes('event: safe-area-status\n'));

  const ops = [
    { tool: 'miyoo_upsert_section', args: { sectionId: 'sec-batch', title: '批量分区', parent: 'scene-00' } },
    ...Array.from({ length: 10 }, (_, i) => {
      const source = i === 0
        ? {
            kind: 'miniapp', appId: 'wx-demo', entryPath: '/pages/home/index',
            uiTree: { surfaceKind: 'miniapp', unit: 'rpx', nodes: [{ nodeId: 'btn-1', role: 'button', text: '提交', bounds: { x: 20, y: 100, w: 200, h: 80 } }] },
          }
        : i === 1
          ? {
              kind: 'native-app', platform: 'ios', route: '/checkout',
              uiTree: { surfaceKind: 'native-app', platform: 'ios', unit: 'pt', nodes: [{ nodeId: 'cta-1', role: 'button', text: '支付', bounds: { x: 16, y: 500, w: 343, h: 48 } }] },
            }
          : { kind: 'placeholder', reason: `批量页 ${i}` };
      return {
        tool: 'miyoo_upsert_board',
        args: { boardId: `fp-b-${String(i).padStart(2, '0')}`, title: `批量页 ${i}`, parent: 'sec-batch', device: 'iphone-14', source },
      };
    }),
    ...Array.from({ length: 15 }, (_, i) => ({
      tool: 'miyoo_upsert_link',
      args: {
        linkId: `fp-l-${String(i).padStart(2, '0')}`,
        from: `fp-b-${String(i % 10).padStart(2, '0')}`,
        to: `fp-b-${String((i + 1 + Math.floor(i / 10)) % 10).padStart(2, '0')}`,
        kind: 'navigate',
        label: `线 ${i}`,
      },
    })),
  ];

  const t0 = performance.now();
  const batRes = await post({ action: 'batch_mutate', ops, agentId: 'mcp-bench-agent' });
  const elapsedMs = performance.now() - t0;
  assert.equal(batRes.status, 200, JSON.stringify(batRes.json));
  assert.equal(batRes.json.fastpath, true);
  assert.deepEqual(batRes.json.applied, { sections: 1, boards: 10, links: 15, removed: 0 });
  assert.ok(elapsedMs < 500, `batch_mutate 应快速完成，实际 ${elapsedMs.toFixed(1)}ms`);

  // 验证 SSE 增量包含 mutation batch_mutate（无 fs-watch 抢跑帧）
  const sseText = await readSseUntil(reader, text => text.includes('batch_mutate'));
  assert.match(sseText, /batch_mutate/);
  assert.doesNotMatch(sseText, /"source":"fs-watch"/);

  // 验证 SQLite op_log 记录了 actorKind='agent'
  const logs = listOpLog({ projectDir: project, profileDir, actorKind: 'agent', limit: 20 });
  const batchLog = logs.find(entry => entry.opType === 'batch_mutate');
  assert.ok(batchLog, 'SQLite op_log 应记录 batch_mutate');
  assert.equal(batchLog.actorId, 'mcp-bench-agent');
  assert.equal(batchLog.footprint.boardIds.length, 10);
  assert.equal(batchLog.footprint.linkIds.length, 15);

  // 3) 非法 uiTree（重复 nodeId）应整体回滚，不修改磁盘 canvas.json
  const beforeCanvasRaw = await readFile(path.join(project, 'canvas/canvas.json'), 'utf8');
  const badRes = await post({
    action: 'batch_mutate',
    ops: [
      { tool: 'miyoo_upsert_board', args: { boardId: 'should-rollback', title: '应回滚' } },
      {
        tool: 'miyoo_upsert_board',
        args: {
          boardId: 'bad-tree-board',
          source: {
            kind: 'miniapp', entryPath: '/pages/bad/index',
            uiTree: { nodes: [{ nodeId: 'dup', bounds: { x: 0, y: 0, w: 10, h: 10 } }, { nodeId: 'dup', bounds: { x: 0, y: 0, w: 10, h: 10 } }] },
          },
        },
      },
    ],
  });
  assert.equal(badRes.status, 400);
  assert.equal(badRes.json.code, 'INVALID_UI_TREE');
  assert.equal(await readFile(path.join(project, 'canvas/canvas.json'), 'utf8'), beforeCanvasRaw);
});

test('[观察器] orca-direct 流式观察器：无活跃 SSE 客户端零调用，有客户端时按游标增量切片写 SQLite', async t => {
  const project = await mkdtemp(path.join(tmpdir(), 'miyoo-obs-proj-'));
  const profileDir = await mkdtemp(path.join(tmpdir(), 'miyoo-obs-prof-'));
  t.after(async () => {
    closeAllLedgers();
    await rm(project, { recursive: true, force: true });
    await rm(profileDir, { recursive: true, force: true });
  });

  // 场景 1：无活跃 SSE 客户端 → readSession 零调用
  let readCallsIdle = 0;
  const manager = createOrcaDirectManager();
  await manager.executeWaitAndSettle({
    projectReal: project,
    profileDir,
    projectId: 'proj-obs',
    changesFile: path.join(project, 'canvas/changes.json'),
    annotationsFile: path.join(project, 'canvas/annotations.json'),
    batchId: 'batch-idle',
    sessionId: 'sess-1',
    requestId: 'req-1',
    hasActiveSseClients: () => false,
    onObserverUpdate: () => { throw new Error('无 SSE 客户端时不应触发回调'); },
    adapter: {
      readSession: async () => { readCallsIdle += 1; return { ok: true, raw: { messages: [] } }; },
      waitForRequest: async () => {
        await new Promise(r => setTimeout(r, 80));
        return { ok: false, state: 'refused' };
      },
    },
    retryAtomicChanges: async () => null,
    readOptionalDoc: async () => ({ data: { batches: [{ batchId: 'batch-idle', status: 'notified', frozenItems: [] }], items: [] } }),
    syncCommentResolutions: d => d,
    restoreItemFromNotSentBatch: x => x,
    readDeliveryReceipt: async () => null,
    saveDeliveryReceipt: async () => null,
  });
  assert.equal(readCallsIdle, 0);

  // 场景 2：有活跃客户端且有增量消息 → 写入 SQLite thread-store（status: streaming）
  const updates = [];
  let seq = 0;
  const msgSet = [
    [{ id: 'm1', role: 'assistant', kind: 'message', text: '第一段' }],
    [{ id: 'm1', role: 'assistant', kind: 'message', text: '第一段' }, { id: 'm2', role: 'assistant', kind: 'message', text: '第二段' }],
  ];
  // 临时用短退避测试不等待 2s
  let resolveWait;
  const waitDone = new Promise(r => { resolveWait = r; });
  const runPromise = manager.executeWaitAndSettle({
    projectReal: project,
    profileDir,
    projectId: 'proj-obs',
    changesFile: path.join(project, 'canvas/changes.json'),
    annotationsFile: path.join(project, 'canvas/annotations.json'),
    batchId: 'batch-stream',
    turnId: 'turn-stream-1',
    sessionId: 'sess-2',
    requestId: 'req-2',
    hasActiveSseClients: () => true,
    onObserverUpdate: evt => {
      updates.push(evt);
      resolveWait?.({ ok: false, state: 'refused' });
      resolveWait = null;
    },
    adapter: {
      readSession: async () => {
        const list = msgSet[Math.min(seq, msgSet.length - 1)];
        seq += 1;
        return { ok: true, raw: { messages: list } };
      },
      waitForRequest: () => waitDone,
    },
    retryAtomicChanges: async () => null,
    readOptionalDoc: async () => ({ data: { batches: [{ batchId: 'batch-stream', status: 'notified', frozenItems: [] }], items: [] } }),
    syncCommentResolutions: d => d,
    restoreItemFromNotSentBatch: x => x,
    readDeliveryReceipt: async () => null,
    saveDeliveryReceipt: async () => null,
  });
  await runPromise;
  assert.ok(updates.length >= 1);
  assert.equal(updates[0].status, 'streaming');
  assert.equal(updates[0].text, '第一段');
  const turns = await listThreadTurns({ projectDir: project, profileDir, sessionId: 'sess-2' });
  assert.ok(turns.some(turn => turn.turnId === 'turn-stream-1' && turn.status === 'streaming'));
});

test('[MCP] /api/mcp-fastpath：batch_mutate 递归级联删除子分区/页面/孙画板与 view.focus，且 layout 冲突重试与失败原子回滚', { timeout: 15000 }, async t => {
  // 注：钩子内实等 45ms（> 25ms fs.watch 防抖）用于确定性验证跨 await 写入无 fs-watch 抢跑双推
  const project = await realpath(await mkdtemp(path.join(tmpdir(), 'miyoo-fp-cas-proj-')));
  const miyooHome = await realpath(await mkdtemp(path.join(tmpdir(), 'miyoo-fp-cas-home-')));
  const profileDir = await realpath(await mkdtemp(path.join(tmpdir(), 'miyoo-fp-cas-prof-')));
  await cp(fixture, project, { recursive: true });
  await writeFile(path.join(profileDir, 'profile.json'), JSON.stringify({ schema: SCHEMA_VERSION, id: 'proj-fp-cas', services: [] }, null, 2));

  const canvasFile = path.join(project, 'canvas/canvas.json');
  const layoutFile = path.join(project, 'canvas/layout.json');
  await writeFile(canvasFile, JSON.stringify({
    schema: SCHEMA_VERSION,
    title: '级联与冲突测试',
    groups: [
      { id: 'scene-del', title: '待删场景', kind: 'free', nav: true },
      { id: 'sec-child', title: '子分区', kind: 'section', parent: 'scene-del' },
      { id: 'scene-keep', title: '保留场景', kind: 'free', nav: true },
    ],
    pages: [
      { id: 'page-child', title: '子页面', parent: 'scene-del' },
      { id: 'page-grand', title: '孙页面', parent: 'page-child' },
    ],
    scenes: [
      { id: 'b-in-sec', title: '孙画板A', parent: 'sec-child', source: { kind: 'placeholder' } },
      { id: 'b-in-page', title: '曾孙画板B', parent: 'page-grand', source: { kind: 'placeholder' } },
      { id: 'b-keep', title: '保留画板', parent: 'scene-keep', source: { kind: 'placeholder' } },
    ],
    links: [
      { id: 'lnk-sec', from: 'b-in-sec', to: 'b-keep', kind: 'navigate' },
      { id: 'lnk-page', from: 'b-keep', to: 'b-in-page', kind: 'navigate' },
    ],
  }, null, 2) + '\n');
  await writeFile(layoutFile, JSON.stringify({
    schema: SCHEMA_VERSION,
    nodes: {
      'scene-del': { x: 0, y: 0, w: 1200, h: 900 },
      'sec-child': { x: 40, y: 60, w: 500, h: 700 },
      'page-child': { x: 600, y: 60 },
      'page-grand': { x: 620, y: 120 },
      'b-in-sec': { x: 80, y: 120 },
      'b-in-page': { x: 640, y: 180 },
      'scene-keep': { x: 1400, y: 0, w: 800, h: 900 },
      'b-keep': { x: 100, y: 100 },
    },
    view: { focus: 'b-in-page', zoom: 0.85 },
  }, null, 2) + '\n');

  const origRename = cjsFsPromises.rename;
  let hookMode = 'conflict-and-slow';
  let injectedConflict = false;
  cjsFsPromises.rename = async (src, dest) => {
    const destStr = String(dest);
    if (hookMode === 'fail-layout' && destStr === layoutFile) {
      throw Object.assign(new Error('模拟 layout 落盘失败'), { code: 'ENOSPC' });
    }
    const res = await origRename.call(cjsFsPromises, src, dest);
    if (hookMode === 'conflict-and-slow' && !injectedConflict && destStr === canvasFile) {
      injectedConflict = true;
      const curLayout = JSON.parse(await readFile(layoutFile, 'utf8'));
      curLayout.nodes['b-keep'] = { x: 4321, y: 8765 };
      await writeFile(layoutFile, JSON.stringify(curLayout, null, 2) + '\n', 'utf8');
      await new Promise(resolve => setTimeout(resolve, 45));
    }
    return res;
  };
  syncBuiltinESMExports();

  const app = await start({ project, profile: profileDir, port: 0, lock: true, miyooHome });
  t.after(async () => {
    cjsFsPromises.rename = origRename;
    syncBuiltinESMExports();
    await app.close();
    closeAllLedgers();
    await rm(project, { recursive: true, force: true });
    await rm(miyooHome, { recursive: true, force: true });
    await rm(profileDir, { recursive: true, force: true });
  });

  const lock = await readServerLock(app.port, miyooHome);
  const url = `${app.origin}/${app.slug}/api/mcp-fastpath`;
  const post = async body => {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Miyoo-Control-Token': lock.token },
      body: JSON.stringify(body),
    });
    return { status: res.status, json: await res.json() };
  };

  const sseRes = await fetch(`${app.origin}/${app.slug}/api/events`);
  const reader = sseRes.body.pipeThrough(new TextDecoderStream()).getReader();
  t.after(() => reader.cancel().catch(() => {}));
  await readSseUntil(reader, text => text.includes('event: safe-area-status\n'));

  const okRes = await post({
    action: 'batch_mutate',
    ops: [
      { tool: 'miyoo_remove', args: { id: 'scene-del', cascade: true } },
      { tool: 'miyoo_upsert_board', args: { boardId: 'b-added', title: '新增板', parent: 'scene-keep', x: 320, y: 480 } },
    ],
  });
  assert.equal(okRes.status, 200, JSON.stringify(okRes.json));
  assert.equal(injectedConflict, true);
  assert.equal(okRes.json.warnings, undefined);

  const sseFrames = await readSseUntil(reader, text => (text.match(/^data: /gm) ?? []).length >= 2);
  assert.doesNotMatch(sseFrames, /"source":"fs-watch"/);
  assert.match(sseFrames, /"op":"batch_mutate"/);

  const afterCanvas = JSON.parse(await readFile(canvasFile, 'utf8'));
  const afterLayout = JSON.parse(await readFile(layoutFile, 'utf8'));
  assert.deepEqual(afterCanvas.groups.map(g => g.id), ['scene-keep']);
  assert.deepEqual(afterCanvas.pages, []);
  assert.deepEqual(afterCanvas.scenes.map(s => s.id), ['b-keep', 'b-added']);
  assert.deepEqual(afterCanvas.links, []);
  for (const deletedId of ['scene-del', 'sec-child', 'page-child', 'page-grand', 'b-in-sec', 'b-in-page']) {
    assert.equal(Object.hasOwn(afterLayout.nodes, deletedId), false, `${deletedId} 布局节点应被级联清理`);
  }
  assert.equal(afterLayout.view.focus, undefined);
  assert.equal(afterLayout.view.zoom, 0.85);
  assert.deepEqual(afterLayout.nodes['b-keep'], { x: 4321, y: 8765 });
  assert.deepEqual(afterLayout.nodes['b-added'], { x: 320, y: 480 });

  // 验证 layout.json 不可恢复失败时 canvas.json 原子回滚，不留半写脏状态
  const snapshotCanvas = JSON.parse(await readFile(canvasFile, 'utf8'));
  hookMode = 'fail-layout';
  const failRes = await post({
    action: 'batch_mutate',
    ops: [{ tool: 'miyoo_upsert_board', args: { boardId: 'b-orphan', parent: 'scene-keep', x: 50, y: 60 } }],
  });
  assert.equal(failRes.status, 500);
  assert.deepEqual(JSON.parse(await readFile(canvasFile, 'utf8')), snapshotCanvas);
});
