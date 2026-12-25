import assert from 'node:assert/strict';
import { cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { readServerLock } from '../src/control.mjs';
import { handleMcpFastpath } from '../src/mcp-fastpath.mjs';
import { createOrcaDirectManager } from '../src/orca-direct.mjs';
import { start } from '../src/server.mjs';
import { closeAllLedgers, listOpLog } from '../src/sqlite-ledger.mjs';
import { listThreadTurns } from '../src/thread-store.mjs';

const fixture = new URL('./fixtures/schema-v0/', import.meta.url);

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
  // 跳过首帧
  await reader.read();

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

  // 验证 SSE 收到 delta 推送
  const sseChunk = await Promise.race([
    reader.read(),
    new Promise((_, rej) => setTimeout(() => rej(new Error('未收到 SSE 直推')), 2000)),
  ]);
  assert.match(sseChunk.value ?? '', /batch_mutate/);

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
