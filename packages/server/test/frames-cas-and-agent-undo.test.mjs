import assert from 'node:assert/strict';
import http from 'node:http';
import { cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { createSceneModel } from '@miyoo/schema/layout';
import { start } from '../src/server.mjs';
import { checkPublicProjectRoute } from '../src/domains/security-public/public-review-guard.mjs';
import { buildAgentReversibleDelta } from '../src/domains/storage/agent-undo-delta.mjs';
import { closeAllLedgers, getPersistedStateRev } from '../src/domains/storage/sqlite-ledger.mjs';
import {
  commitPreparedFrames,
  prepareBatchFrameSources,
} from '../src/domains/surfaces/frames/frame-html-transaction.mjs';
import {
  createBuiltinFramesStaticService,
  resolveBuiltinStaticRequest,
} from '../src/domains/surfaces/frames/frame-static-service.mjs';
import { createHistoryEngine } from '../../canvas/src/history/history-engine.mjs';
import { createAgentOpCommand, createBoardMoveCommand } from '../../canvas/src/history/canvas-commands.mjs';

const fixture = new URL('./fixtures/schema-v0/', import.meta.url);

async function createTempProject() {
  const project = await mkdtemp(path.join(tmpdir(), 'miyoo-undo-srv-'));
  const miyooHome = await mkdtemp(path.join(tmpdir(), 'miyoo-undo-home-'));
  await cp(fixture, project, { recursive: true });
  await writeFile(path.join(project, 'canvas/canvas.json'), JSON.stringify({
    schema: 'miyoo/0',
    title: 'Agent 撤销测试',
    groups: [{ id: 'scene-main', title: '主场景', kind: 'free', nav: true }],
    pages: [],
    scenes: [
      { id: 'board-1', title: '主页面', parent: 'scene-main', device: 'iphone-14', source: { kind: 'placeholder' } },
    ],
    links: [],
  }, null, 2));
  await writeFile(path.join(project, 'canvas/layout.json'), JSON.stringify({
    schema: 'miyoo/0',
    nodes: { 'board-1': { x: 0, y: 0 } },
  }, null, 2));
  return { project, miyooHome };
}

async function fetchPageToken(origin, slug) {
  const url = new URL(`${origin}/${slug}/`);
  const html = await new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1',
      port: Number(url.port),
      path: url.pathname,
      method: 'GET',
      agent: false,
      headers: { Host: url.host, Connection: 'close', 'Sec-Fetch-Dest': 'document', 'Sec-Fetch-Mode': 'navigate', 'Sec-Fetch-Site': 'same-origin' },
    }, res => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    });
    req.on('error', reject);
    req.end();
  });
  const match = /<meta\s+name="miyoo-page-token"\s+content="([a-f0-9]{64})"/i.exec(html);
  assert.ok(match?.[1], '首页 HTML 应下发 miyoo-page-token');
  return match[1];
}

test('[Server] Frame API If-Match CAS 冲突 409 与正常 200、ETag 头与 op_log 审计', { timeout: 15000 }, async t => {
  const { project, miyooHome } = await createTempProject();
  const app = await start({ project, port: 0, lock: true, miyooHome });
  t.after(async () => {
    await app.close().catch(() => {});
    closeAllLedgers();
    await rm(project, { recursive: true, force: true });
    await rm(miyooHome, { recursive: true, force: true });
  });

  const slug = app.slug;
  const pageToken = await fetchPageToken(app.origin, slug);
  const headers = {
    'content-type': 'application/json',
    origin: app.origin,
    'x-miyoo-page-token': pageToken,
  };

  // 1) POST /api/frames 返回 etag + ETag 头
  const createRes = await fetch(`${app.origin}/${slug}/api/frames`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ frameId: 'frame-cas-demo', title: 'CAS Demo' }),
  });
  assert.equal(createRes.status, 201);
  const created = await createRes.json();
  assert.equal(created.ok, true);
  assert.ok(typeof created.etag === 'string' && created.etag.startsWith('W/"'));
  assert.equal(createRes.headers.get('etag'), created.etag);

  // 2) PATCH 带最新 If-Match 成功返回 200 并更新 ETag
  const patchOkRes = await fetch(`${app.origin}/${slug}/api/frames/frame-cas-demo`, {
    method: 'PATCH',
    headers: { ...headers, 'if-match': created.etag },
    body: JSON.stringify({ ops: [{ nodeId: 'root', styles: { 'background-color': '#f5f5f5' } }] }),
  });
  assert.equal(patchOkRes.status, 200);
  const patched = await patchOkRes.json();
  assert.equal(patched.ok, true);
  assert.notEqual(patched.etag, created.etag);
  assert.equal(patchOkRes.headers.get('etag'), patched.etag);

  // 3) PATCH 带过期 If-Match 返回 409 FRAME_ETAG_CONFLICT 且带当前最新 ETag
  const conflictRes = await fetch(`${app.origin}/${slug}/api/frames/frame-cas-demo`, {
    method: 'PATCH',
    headers: { ...headers, 'if-match': created.etag },
    body: JSON.stringify({ ops: [{ nodeId: 'root', styles: { 'background-color': '#000000' } }] }),
  });
  assert.equal(conflictRes.status, 409);
  const conflictBody = await conflictRes.json();
  assert.equal(conflictBody.code, 'FRAME_ETAG_CONFLICT');
  assert.equal(conflictBody.etag, patched.etag);
  assert.equal(conflictRes.headers.get('etag'), patched.etag);

  // 4) 未携带 If-Match 保持向后兼容正常写入
  const compatRes = await fetch(`${app.origin}/${slug}/api/frames/frame-cas-demo`, {
    method: 'PATCH',
    headers,
    body: JSON.stringify({ ops: [{ nodeId: 'root', styles: { opacity: '0.9' } }] }),
  });
  assert.equal(compatRes.status, 200);

  // 5) DELETE /api/frames/:frameId 正常删除并记入 op_log
  const delRes = await fetch(`${app.origin}/${slug}/api/frames/frame-cas-demo`, {
    method: 'DELETE',
    headers,
  });
  assert.equal(delRes.status, 200);
  const delBody = await delRes.json();
  assert.equal(delBody.deleted, true);

  const opLogRes = await fetch(`${app.origin}/${slug}/api/op-log?sinceRev=0`, {
    headers: { origin: app.origin },
  });
  assert.equal(opLogRes.status, 200);
  const opLogBody = await opLogRes.json();
  const frameOps = opLogBody.items.filter(item => item.doc === 'frame').map(item => item.opType);
  assert.deepEqual(frameOps, ['frame_create', 'frame_patch', 'frame_patch', 'frame_delete']);
});

test('[Server+History] Agent fastpath 变更可单独撤销并保留人类拖拽结果，人类 Cmd+Z 仅撤人类拖拽', { timeout: 15000 }, async t => {
  assert.deepEqual(checkPublicProjectRoute('GET', '/api/op-log'), { allowed: false, status: 403 });

  const { project, miyooHome } = await createTempProject();
  const app = await start({ project, port: 0, lock: true, miyooHome });
  t.after(async () => {
    await app.close().catch(() => {});
    closeAllLedgers();
    await rm(project, { recursive: true, force: true });
    await rm(miyooHome, { recursive: true, force: true });
  });

  const slug = app.slug;
  const pageToken = await fetchPageToken(app.origin, slug);
  const localHeaders = {
    'content-type': 'application/json',
    origin: app.origin,
    'x-miyoo-page-token': pageToken,
  };

  let snapshotData = await fetch(`${app.origin}/${slug}/api/canvas`).then(r => r.json());
  const refreshSnapshot = async () => {
    snapshotData = await fetch(`${app.origin}/${slug}/api/canvas`).then(r => r.json());
    return snapshotData;
  };
  const getSnapshot = () => ({ data: snapshotData, etags: snapshotData.etags ?? {} });

  const patchDocument = Object.assign(
    async (docName, body, etag) => {
      const res = await fetch(`${app.origin}/${slug}/api/${docName}`, {
        method: 'PATCH',
        headers: { ...localHeaders, ...(etag !== undefined ? { 'if-match': `"${etag ?? 'missing'}"` } : {}) },
        body: JSON.stringify(body),
      });
      const payload = await res.json();
      if (res.ok) await refreshSnapshot();
      return { ...payload, ok: res.ok, status: res.status };
    },
    {
      fetchLatestEtag: async docName => (await refreshSnapshot()).etags?.[docName] ?? null,
      withDeferredRefresh: async fn => fn(),
    },
  );

  const engine = createHistoryEngine({ getSnapshot });

  // 1) Agent 通过 mcp-fastpath 新增画板 board-2 并放置到 (520, 0)
  const fpRes = await fetch(`${app.origin}/${slug}/api/mcp-fastpath`, {
    method: 'POST',
    headers: localHeaders,
    body: JSON.stringify({
      action: 'upsert_board',
      boardId: 'board-2',
      title: 'AI 新建画板',
      parent: 'scene-main',
      x: 520,
      y: 0,
      source: { kind: 'placeholder' },
    }),
  });
  assert.equal(fpRes.status, 200);
  await refreshSnapshot();
  assert.equal(snapshotData.canvas.scenes.length, 2);

  // 拉取 /api/op-log?actorKind=agent 构造可逆 Agent 命令入栈
  const opLogBody = await fetch(`${app.origin}/${slug}/api/op-log?sinceRev=0&actorKind=agent`, {
    headers: { origin: app.origin },
  }).then(r => r.json());
  assert.equal(opLogBody.ok, true);
  const agentOp = opLogBody.items.find(item => item.opType === 'upsert_board' && item.command?.undoDelta);
  assert.ok(agentOp, 'op_log 应记录带 undoDelta 的 Agent 操作');

  const agentCmd = createAgentOpCommand({ op: agentOp, patchDocument });
  assert.ok(agentCmd);
  engine.push(agentCmd, { actorKind: 'agent' });
  assert.equal(engine.getState().agentStepCount, 1);

  // 2) 人类拖拽另一画板 board-1 从 (0, 0) 到 (180, 90)
  const dragRes = await patchDocument('layout', { nodes: { 'board-1': { x: 180, y: 90 } } }, snapshotData.etags.layout);
  assert.equal(dragRes.ok, true);
  const humanCmd = createBoardMoveCommand({
    entry: { kind: 'move', id: 'board-1', parent: 'scene-main', before: { x: 0, y: 0 }, after: { x: 180, y: 90 } },
    sceneScopeId: 'scene-main',
    patchDocument,
    getModel: () => createSceneModel(snapshotData.canvas, snapshotData.layout, {}),
  });
  engine.push(humanCmd, { actorKind: 'human' });
  assert.equal(engine.getState().agentStepCount, 1);
  assert.equal(engine.getState().humanStepCount, 1);

  // 3) 点击「撤销 AI 改动」：精确撤回 board-2，同时保留人类对 board-1 的拖拽结果
  const undoAgentRes = await engine.undo({ actorKind: 'agent' });
  assert.equal(undoAgentRes.ok, true);
  assert.equal(engine.getState().agentStepCount, 0);
  assert.equal(engine.getState().humanStepCount, 1);

  const canvasDiskAfterAgentUndo = JSON.parse(await readFile(path.join(project, 'canvas/canvas.json'), 'utf8'));
  const layoutDiskAfterAgentUndo = JSON.parse(await readFile(path.join(project, 'canvas/layout.json'), 'utf8'));
  assert.deepEqual(canvasDiskAfterAgentUndo.scenes.map(s => s.id), ['board-1']);
  assert.deepEqual(layoutDiskAfterAgentUndo.nodes['board-1'], { x: 180, y: 90 });
  assert.equal(layoutDiskAfterAgentUndo.nodes['board-2'], undefined);

  // 4) 人类按 Cmd+Z：仅撤回人类自己的拖拽，board-1 回到 (0, 0)
  const undoHumanRes = await engine.undo();
  assert.equal(undoHumanRes.ok, true);
  assert.equal(engine.getState().humanStepCount, 0);
  const layoutDiskAfterHumanUndo = JSON.parse(await readFile(path.join(project, 'canvas/layout.json'), 'utf8'));
  assert.deepEqual(layoutDiskAfterHumanUndo.nodes['board-1'], { x: 0, y: 0 });

  // 5) 冲突守卫：若人类修改了 Agent 新建的画板，撤销 AI 改动应检出足迹冲突而不覆盖人类修改
  const fpRes2 = await fetch(`${app.origin}/${slug}/api/mcp-fastpath`, {
    method: 'POST',
    headers: localHeaders,
    body: JSON.stringify({
      action: 'upsert_board',
      boardId: 'board-3',
      title: 'AI 初稿',
      parent: 'scene-main',
      x: 520,
      y: 0,
      source: { kind: 'placeholder' },
    }),
  });
  assert.equal(fpRes2.status, 200);
  await refreshSnapshot();
  const opLog2 = await fetch(`${app.origin}/${slug}/api/op-log?sinceRev=${agentOp.rev}&actorKind=agent`, {
    headers: { origin: app.origin },
  }).then(r => r.json());
  const agentOp2 = opLog2.items.find(item => item.footprint?.boardIds?.includes('board-3'));
  assert.ok(agentOp2);
  engine.push(createAgentOpCommand({ op: agentOp2, patchDocument }), { actorKind: 'agent' });
  const humanEditRes = await patchDocument('canvas', { scene: 'board-3', changes: { title: '人类定稿' } }, snapshotData.etags.canvas);
  assert.equal(humanEditRes.ok, true);
  const conflictUndo = await engine.undo({ actorKind: 'agent' });
  assert.equal(conflictUndo.ok, false);
  assert.equal(conflictUndo.reason, 'conflict');
  const finalCanvas = JSON.parse(await readFile(path.join(project, 'canvas/canvas.json'), 'utf8'));
  assert.equal(finalCanvas.scenes.find(s => s.id === 'board-3')?.title, '人类定稿');
});

test('[Server] Frame batch_mutate 校验失败原子零写脏、GET /api/frames/:frameId 与静态 ETag、frame SSE 广播', { timeout: 15000 }, async t => {
  const { project, miyooHome } = await createTempProject();
  const app = await start({ project, port: 0, lock: true, miyooHome });
  t.after(async () => {
    await app.close().catch(() => {});
    closeAllLedgers();
    await rm(project, { recursive: true, force: true });
    await rm(miyooHome, { recursive: true, force: true });
  });

  const slug = app.slug;
  const pageToken = await fetchPageToken(app.origin, slug);
  const localHeaders = {
    'content-type': 'application/json',
    origin: app.origin,
    'x-miyoo-control-token': app.controlToken,
  };
  const browserHeaders = {
    'content-type': 'application/json',
    origin: app.origin,
    'sec-fetch-site': 'same-origin',
    'x-miyoo-page-token': pageToken,
  };

  // 1) 公网路由策略继续物理禁止 GET/POST/PATCH/DELETE /api/frames
  assert.equal(checkPublicProjectRoute('GET', '/api/frames/frame-a').allowed, false);
  assert.equal(checkPublicProjectRoute('PATCH', '/api/frames/frame-a').allowed, false);

  // 2) 先创建一个已有 Frame 画板
  const v1Html = '<!DOCTYPE html><html><head><style id="miyoo-frame-overrides" data-miyoo-json="{}"></style></head><body><div data-miyoo-node="root">V1</div></body></html>';
  const createRes = await fetch(`${app.origin}/${slug}/api/mcp-fastpath`, {
    method: 'POST',
    headers: localHeaders,
    body: JSON.stringify({
      action: 'upsert_board',
      boardId: 'board-frame-1',
      title: 'Frame V1',
      parent: 'scene-main',
      x: 420,
      y: 0,
      source: { kind: 'frame', frameId: 'frame-atomic-1', html: v1Html },
    }),
  });
  assert.equal(createRes.status, 200);
  const createBody = await createRes.json();
  assert.ok(typeof createBody.frameEtag === 'string' && createBody.frameEtag.startsWith('W/"'));

  // 3) GET /api/frames/:frameId 与 GET /api/canvas 均透出一致的 frameEtag，静态服务 resolveBuiltinStaticRequest 亦返回 ETag 头
  const getFrameRes = await fetch(`${app.origin}/${slug}/api/frames/frame-atomic-1`, { headers: browserHeaders });
  assert.equal(getFrameRes.status, 200);
  assert.equal(getFrameRes.headers.get('etag'), createBody.frameEtag);
  const getFrameBody = await getFrameRes.json();
  assert.equal(getFrameBody.etag, createBody.frameEtag);
  assert.equal(getFrameBody.html, v1Html);

  const canvasRes = await fetch(`${app.origin}/${slug}/api/canvas`);
  assert.equal(canvasRes.status, 200);
  const canvasPayload = await canvasRes.json();
  assert.equal(canvasPayload.frameEtags?.['frame-atomic-1'], createBody.frameEtag);

  const staticSvc = createBuiltinFramesStaticService(path.join(project, 'canvas'));
  const staticResolved = await resolveBuiltinStaticRequest(staticSvc, '/frames/frame-atomic-1.html');
  assert.equal(staticResolved.ok, true);
  if (staticResolved.ok) assert.equal(staticResolved.headers.etag, createBody.frameEtag);

  // 4) batch_mutate 前序 op 改写已有 Frame + 新建 Frame，后序 op 校验失败 → 磁盘零写脏（已有帧保持 V1，新建帧不存在）
  const dirtyHtml = '<!DOCTYPE html><html><body><div data-miyoo-node="root">DIRTY</div></body></html>';
  const failBatchRes = await fetch(`${app.origin}/${slug}/api/mcp-fastpath`, {
    method: 'POST',
    headers: localHeaders,
    body: JSON.stringify({
      action: 'batch_mutate',
      ops: [
        { tool: 'upsert_board', args: { boardId: 'board-frame-1', title: 'Dirty', parent: 'scene-main', source: { kind: 'frame', frameId: 'frame-atomic-1', html: dirtyHtml } } },
        { tool: 'upsert_board', args: { boardId: 'board-frame-2', title: 'New', parent: 'scene-main', source: { kind: 'frame', frameId: 'frame-atomic-new', html: dirtyHtml } } },
        { tool: 'upsert_link', args: { from: 'nonexistent-board-x', to: 'nonexistent-board-y' } },
      ],
    }),
  });
  assert.notEqual(failBatchRes.status, 200);
  const afterFailV1 = await readFile(path.join(project, 'canvas/frames/frame-atomic-1.html'), 'utf8');
  assert.equal(afterFailV1, v1Html, 'batch_mutate 失败后已有 Frame HTML 必须保持原样');
  await assert.rejects(() => readFile(path.join(project, 'canvas/frames/frame-atomic-new.html'), 'utf8'));

  // 5) commitPreparedFrames 多帧写盘中途失败（第 2 帧 ETag 冲突）→ 第 1 帧新建被逆序删除回滚
  const descDir = path.join(project, 'canvas');
  const prepared = await prepareBatchFrameSources(descDir, [
    { tool: 'upsert_board', args: { boardId: 'b-rb1', source: { kind: 'frame', frameId: 'frame-rb-new', html: dirtyHtml } } },
    { tool: 'upsert_board', args: { boardId: 'board-frame-1', source: { kind: 'frame', frameId: 'frame-atomic-1', html: dirtyHtml, expectedEtag: createBody.frameEtag } } },
  ]);
  // 模拟准备后磁盘发生并发更新导致第 2 帧提交期 ETag 冲突
  await writeFile(path.join(descDir, 'frames/frame-atomic-1.html'), `${v1Html}\n<!-- ext -->`, 'utf8');
  await assert.rejects(
    () => commitPreparedFrames(descDir, prepared.pendingFrames, { projectDir: project }),
    err => err.status === 409 && err.code === 'FRAME_ETAG_CONFLICT',
  );
  await assert.rejects(() => readFile(path.join(descDir, 'frames/frame-rb-new.html'), 'utf8'), '第 1 帧新建文件必须被逆序删除回滚');
  // 恢复 v1Html 供后续验证
  await writeFile(path.join(descDir, 'frames/frame-atomic-1.html'), v1Html, 'utf8');

  // 6) 订阅真实 SSE 流，确认 MCP fastpath 写 Frame 广播 event: frame（含 frameId/etag/action）
  const sseEvents = [];
  const sseDone = new Promise((resolve, reject) => {
    const url = new URL(`${app.origin}/${slug}/api/events`);
    const req = http.get({
      host: '127.0.0.1',
      port: Number(url.port),
      path: url.pathname,
      headers: { Host: url.host },
    }, res => {
      let buf = '';
      res.on('data', chunk => {
        buf += chunk.toString('utf8');
        const frames = buf.split('\n\n');
        buf = frames.pop() ?? '';
        for (const raw of frames) {
          if (raw.includes('event: frame')) {
            const dataLine = raw.split('\n').find(l => l.startsWith('data: '));
            if (dataLine) sseEvents.push(JSON.parse(dataLine.slice(6)));
            req.destroy();
            resolve(undefined);
          }
        }
      });
    });
    req.on('error', err => { if (sseEvents.length > 0) resolve(undefined); else reject(err); });
    setTimeout(() => { req.destroy(); resolve(undefined); }, 4000);
  });

  await new Promise(r => setTimeout(r, 80));
  const v2Html = '<!DOCTYPE html><html><head><style id="miyoo-frame-overrides" data-miyoo-json="{}"></style></head><body><div data-miyoo-node="root">V2</div></body></html>';
  const updRes = await fetch(`${app.origin}/${slug}/api/mcp-fastpath`, {
    method: 'POST',
    headers: localHeaders,
    body: JSON.stringify({
      action: 'upsert_board',
      boardId: 'board-frame-1',
      title: 'Frame V1',
      parent: 'scene-main',
      source: { kind: 'frame', frameId: 'frame-atomic-1', html: v2Html },
    }),
  });
  assert.equal(updRes.status, 200);
  await sseDone;
  assert.ok(sseEvents.some(ev => ev.frameId === 'frame-atomic-1' && ev.action === 'updated' && typeof ev.etag === 'string'));
});

test('[Server+History] AI 仅改 Frame HTML 可生成 undoDelta 并完整撤销/重做，且服务重启后 state_rev 单调递增', { timeout: 15000 }, async t => {
  const { project, miyooHome } = await createTempProject();
  let app = await start({ project, port: 0, lock: true, miyooHome });
  t.after(async () => {
    await app?.close().catch(() => {});
    closeAllLedgers();
    await rm(project, { recursive: true, force: true });
    await rm(miyooHome, { recursive: true, force: true });
  });

  // 1) buildAgentReversibleDelta 纯 Frame HTML 差异校验与截断保护
  const pureFrameDelta = buildAgentReversibleDelta({
    priorCanvas: { scenes: [] },
    nextCanvas: { scenes: [] },
    priorLayout: { nodes: {} },
    nextLayout: { nodes: {} },
    frameDiffs: [{ frameId: 'frame-only', path: 'frames/frame-only.html', beforeHtml: '<div>A</div>', afterHtml: '<div>B</div>' }],
  });
  assert.ok(pureFrameDelta && !pureFrameDelta.truncated);
  assert.deepEqual(pureFrameDelta.frames, [{ frameId: 'frame-only', path: 'frames/frame-only.html', beforeHtml: '<div>A</div>', afterHtml: '<div>B</div>' }]);
  const truncatedDelta = buildAgentReversibleDelta({
    frameDiffs: [{ frameId: 'frame-big', beforeHtml: 'a', afterHtml: 'x'.repeat(200) }],
    maxBytes: 64,
  });
  assert.equal(truncatedDelta?.truncated, true);

  const slug = app.slug;
  const pageToken = await fetchPageToken(app.origin, slug);
  const localHeaders = {
    'content-type': 'application/json',
    origin: app.origin,
    'x-miyoo-control-token': app.controlToken,
  };
  const browserHeaders = {
    'content-type': 'application/json',
    origin: app.origin,
    'sec-fetch-site': 'same-origin',
    'x-miyoo-page-token': pageToken,
  };

  // 2) 创建初始 Frame 画板
  const htmlV1 = '<!DOCTYPE html><html><head><style id="miyoo-frame-overrides" data-miyoo-json="{}"></style></head><body><div data-miyoo-node="root">OLD</div></body></html>';
  const htmlV2 = '<!DOCTYPE html><html><head><style id="miyoo-frame-overrides" data-miyoo-json="{}"></style></head><body><div data-miyoo-node="root">NEW</div></body></html>';
  const createBoardRes = await fetch(`${app.origin}/${slug}/api/mcp-fastpath`, {
    method: 'POST',
    headers: localHeaders,
    body: JSON.stringify({
      action: 'upsert_board',
      boardId: 'board-frame-undo',
      title: 'Frame Undo',
      parent: 'scene-main',
      x: 420,
      y: 0,
      source: { kind: 'frame', frameId: 'frame-undo-1', html: htmlV1 },
    }),
  });
  assert.equal(createBoardRes.status, 200);

  const beforeOpLog = await fetch(`${app.origin}/${slug}/api/op-log?sinceRev=0&actorKind=agent`, {
    headers: { origin: app.origin },
  }).then(r => r.json());
  const baselineRev = beforeOpLog.rev;

  // 3) AI 仅修改既有 Frame HTML（canvas.json 与 layout.json 均无差异）
  const htmlOnlyRes = await fetch(`${app.origin}/${slug}/api/mcp-fastpath`, {
    method: 'POST',
    headers: localHeaders,
    body: JSON.stringify({
      action: 'upsert_board',
      boardId: 'board-frame-undo',
      title: 'Frame Undo',
      parent: 'scene-main',
      source: { kind: 'frame', frameId: 'frame-undo-1', html: htmlV2 },
    }),
  });
  assert.equal(htmlOnlyRes.status, 200);
  assert.equal(await readFile(path.join(project, 'canvas/frames/frame-undo-1.html'), 'utf8'), htmlV2);

  const opLogAfter = await fetch(`${app.origin}/${slug}/api/op-log?sinceRev=${baselineRev}&actorKind=agent`, {
    headers: { origin: app.origin },
  }).then(r => r.json());
  const htmlOnlyOp = opLogAfter.items.find(item => item.command?.undoDelta?.frames?.some(f => f.frameId === 'frame-undo-1'));
  assert.ok(htmlOnlyOp, '纯 Frame HTML 改动必须产出含 frames 的 undoDelta');
  assert.equal(htmlOnlyOp.command.undoDelta.collections, undefined);
  assert.equal(htmlOnlyOp.command.undoDelta.layout, undefined);

  // 4) 通过 createAgentOpCommand + historyEngine 撤销与重做 Frame HTML
  const canvasData = await fetch(`${app.origin}/${slug}/api/canvas`).then(r => r.json());
  const engine = createHistoryEngine({ getSnapshot: () => ({ data: canvasData, etags: canvasData.etags }) });
  const cmd = createAgentOpCommand({
    op: htmlOnlyOp,
    patchDocument: async () => ({ ok: true }),
    restoreFrame: async (frameId, html) => {
      const r = await fetch(`${app.origin}/${slug}/api/frames/${encodeURIComponent(frameId)}`, {
        method: 'PATCH',
        headers: browserHeaders,
        body: JSON.stringify({ op: 'restore_html', html }),
      });
      const body = await r.json();
      if (!r.ok) throw Object.assign(new Error(body.message || 'restore failed'), { status: r.status });
      return body;
    },
  });
  assert.ok(cmd);
  assert.ok(cmd.assetSrcs.includes('frames/frame-undo-1.html'));
  engine.push(cmd, { actorKind: 'agent' });

  const undoRes = await engine.undo({ actorKind: 'agent' });
  assert.equal(undoRes.ok, true);
  assert.equal(await readFile(path.join(project, 'canvas/frames/frame-undo-1.html'), 'utf8'), htmlV1);

  const redoRes = await engine.redo({ actorKind: 'agent' });
  assert.equal(redoRes.ok, true);
  assert.equal(await readFile(path.join(project, 'canvas/frames/frame-undo-1.html'), 'utf8'), htmlV2);

  // 5) 服务重启后 state_rev 持久化单调递增不回退
  const revBeforeRestart = (await fetch(`${app.origin}/${slug}/api/op-log?sinceRev=0`, {
    headers: { origin: app.origin },
  }).then(r => r.json())).rev;
  assert.ok(revBeforeRestart > 0);
  await app.close();
  closeAllLedgers();

  app = await start({ project, port: 0, lock: true, miyooHome });
  const revAfterRestart = (await fetch(`${app.origin}/${app.slug}/api/op-log?sinceRev=0`, {
    headers: { origin: app.origin },
  }).then(r => r.json())).rev;
  assert.ok(revAfterRestart >= revBeforeRestart, `重启后 rev (${revAfterRestart}) 不得低于重启前 (${revBeforeRestart})`);
  assert.ok(getPersistedStateRev({ projectDir: project, profileDir: app.profileDir ?? null }) >= 0);
});
