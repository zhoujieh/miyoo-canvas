import assert from 'node:assert/strict';
import http from 'node:http';
import { cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { createSceneModel } from '@miyoo/schema/layout';
import { start } from '../src/server.mjs';
import { checkPublicProjectRoute } from '../src/domains/security-public/public-review-guard.mjs';
import { closeAllLedgers } from '../src/domains/storage/sqlite-ledger.mjs';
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
