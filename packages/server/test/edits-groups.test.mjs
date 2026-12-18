import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { start } from '../src/server.mjs';

async function setupServer(t, canvas, layout = { schema: 'miyoo/0', nodes: {} }) {
  const dir = await mkdtemp(path.join(tmpdir(), 'miyoo-edits-groups-'));
  const project = path.join(dir, 'project');
  const runtime = path.join(dir, 'home');
  const canvasDir = path.join(project, 'canvas');
  await Promise.all([mkdir(canvasDir, { recursive: true }), mkdir(runtime, { recursive: true })]);
  await Promise.all([
    writeFile(path.join(canvasDir, 'canvas.json'), JSON.stringify(canvas, null, 2) + '\n'),
    writeFile(path.join(canvasDir, 'layout.json'), JSON.stringify(layout, null, 2) + '\n'),
  ]);
  const oldHome = process.env.MIYOO_HOME;
  process.env.MIYOO_HOME = runtime;
  let app;
  try {
    app = await start({ project, port: 0 });
  } finally {
    if (oldHome === undefined) delete process.env.MIYOO_HOME;
    else process.env.MIYOO_HOME = oldHome;
  }
  const { address, port } = app.server.address();
  t.after(async () => {
    app.server.closeAllConnections();
    await app.close();
    await rm(dir, { recursive: true, force: true });
  });

  function request(url, { method = 'GET', headers = {}, body } = {}) {
    return new Promise((resolve, reject) => {
      const payload = body === undefined ? undefined : JSON.stringify(body);
      const req = http.request({
        host: address,
        port,
        path: '/' + app.slug + url,
        method,
        headers: {
          Host: new URL(app.origin).host,
          Origin: app.origin,
          ...(payload ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) } : {}),
          ...headers,
        },
      }, res => {
        const chunks = [];
        res.on('data', chunk => chunks.push(chunk));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          resolve({ status: res.statusCode, body: text ? JSON.parse(text) : {} });
        });
      });
      req.on('error', reject);
      if (payload) req.write(payload);
      req.end();
    });
  }

  return {
    request,
    readCanvas: async () => JSON.parse(await readFile(path.join(canvasDir, 'canvas.json'), 'utf8')),
  };
}

test('服务端 PATCH /api/canvas 支持分组增删改、解散、恢复与画板改归属', async t => {
  const srv = await setupServer(t, {
    schema: 'miyoo/0',
    groups: [],
    scenes: [
      { id: 'b1', title: '首页', source: { kind: 'placeholder' } },
      { id: 'b2', title: '详情', source: { kind: 'placeholder' } },
    ],
    links: [{ id: 'l1', from: 'b1', to: 'b2' }],
  });

  const initial = await srv.request('/api/canvas');
  assert.equal(initial.status, 200);
  let etag = initial.body.etags.canvas;

  const patch = body => srv.request('/api/canvas', {
    method: 'PATCH',
    headers: { 'If-Match': `"${etag}"` },
    body,
  });

  // addGroup（包裹 b1）
  let res = await patch({ op: 'addGroup', group: { id: 'sec-1', title: '主流程', kind: 'flow' }, sceneIds: ['b1'] });
  assert.equal(res.status, 200);
  etag = res.body.etag;
  assert.equal((await srv.readCanvas()).groups[0].title, '主流程');
  assert.equal((await srv.readCanvas()).scenes[0].parent, 'sec-1');

  // 重复 ID 拒绝
  const dup = await patch({ op: 'addGroup', group: { id: 'sec-1', title: '重复' } });
  assert.equal(dup.status, 422);

  // updateGroup
  res = await patch({ op: 'updateGroup', id: 'sec-1', changes: { title: '核心流程', kind: null } });
  assert.equal(res.status, 200);
  etag = res.body.etag;
  assert.equal((await srv.readCanvas()).groups[0].title, '核心流程');
  assert.equal((await srv.readCanvas()).groups[0].kind, undefined);

  // reparentScenes（b2 移入 sec-1）
  res = await patch({ op: 'reparentScenes', items: [{ id: 'b2', parent: 'sec-1' }] });
  assert.equal(res.status, 200);
  etag = res.body.etag;
  assert.equal((await srv.readCanvas()).scenes[1].parent, 'sec-1');

  // deleteGroup（级联删除 b1/b2/l1）
  res = await patch({ op: 'deleteGroup', id: 'sec-1' });
  assert.equal(res.status, 200);
  etag = res.body.etag;
  const afterDelete = await srv.readCanvas();
  assert.equal(afterDelete.groups.length, 0);
  assert.equal(afterDelete.scenes.length, 0);
  assert.equal(afterDelete.links.length, 0);

  // restoreGroup
  res = await patch({
    op: 'restoreGroup',
    group: { index: 0, item: { id: 'sec-1', title: '核心流程' } },
    scenes: [
      { index: 0, item: { id: 'b1', parent: 'sec-1', title: '首页', source: { kind: 'placeholder' } } },
      { index: 1, item: { id: 'b2', parent: 'sec-1', title: '详情', source: { kind: 'placeholder' } } },
    ],
    links: [{ index: 0, item: { id: 'l1', from: 'b1', to: 'b2' } }],
  });
  assert.equal(res.status, 200);
  etag = res.body.etag;

  // dissolveGroup（保留画板，去除 parent）
  res = await patch({ op: 'dissolveGroup', id: 'sec-1' });
  assert.equal(res.status, 200);
  const afterDissolve = await srv.readCanvas();
  assert.equal(afterDissolve.groups.length, 0);
  assert.equal(afterDissolve.scenes.length, 2);
  assert.equal(afterDissolve.scenes[0].parent, undefined);
  assert.equal(afterDissolve.scenes[1].parent, undefined);
});

test('MCP 默认创建的 free 类型分组支持改类型、解散与撤销恢复且仍拒绝非法类型', async t => {
  const srv = await setupServer(t, {
    schema: 'miyoo/0',
    groups: [{ id: 'sec-free', title: '自由分组', kind: 'free' }],
    scenes: [
      { id: 'b1', parent: 'sec-free', title: '首页', source: { kind: 'placeholder' } },
    ],
  });

  const initial = await srv.request('/api/canvas');
  assert.equal(initial.status, 200);
  let etag = initial.body.etags.canvas;

  const patch = body => srv.request('/api/canvas', {
    method: 'PATCH',
    headers: { 'If-Match': `"${etag}"` },
    body,
  });

  // 改类型后再撤销回 free（模拟 ⌘Z）
  let res = await patch({ op: 'updateGroup', id: 'sec-free', changes: { kind: 'flow' } });
  assert.equal(res.status, 200);
  etag = res.body.etag;
  assert.equal((await srv.readCanvas()).groups[0].kind, 'flow');

  res = await patch({ op: 'updateGroup', id: 'sec-free', changes: { kind: 'free' } });
  assert.equal(res.status, 200);
  etag = res.body.etag;
  assert.equal((await srv.readCanvas()).groups[0].kind, 'free');

  // 解散 free 分组后再通过 addGroup 撤销恢复（模拟 ⌘Z）
  res = await patch({ op: 'dissolveGroup', id: 'sec-free' });
  assert.equal(res.status, 200);
  etag = res.body.etag;
  assert.equal((await srv.readCanvas()).groups.length, 0);

  res = await patch({
    op: 'addGroup',
    index: 0,
    group: { id: 'sec-free', title: '自由分组', kind: 'free' },
    sceneIds: ['b1'],
  });
  assert.equal(res.status, 200);
  etag = res.body.etag;
  const restored = await srv.readCanvas();
  assert.equal(restored.groups.length, 1);
  assert.deepEqual(restored.groups[0], { id: 'sec-free', title: '自由分组', kind: 'free' });
  assert.equal(restored.scenes[0].parent, 'sec-free');

  // 纯画布容器 section 类型支持增删改且不报错
  res = await patch({ op: 'addGroup', group: { id: 'sec-canvas', title: '画布容器', kind: 'section' } });
  assert.equal(res.status, 200);
  etag = res.body.etag;
  assert.equal((await srv.readCanvas()).groups.find(g => g.id === 'sec-canvas')?.kind, 'section');

  // 非法类型仍返回 422
  const invalidAdd = await patch({ op: 'addGroup', group: { id: 'sec-bad', title: '非法', kind: 'unknown' } });
  assert.equal(invalidAdd.status, 422);
  const invalidUpdate = await patch({ op: 'updateGroup', id: 'sec-free', changes: { kind: 'unknown' } });
  assert.equal(invalidUpdate.status, 422);

  // 圆角 radius 支持 0..64 持久化与 null 清空，非法值返回 422
  res = await patch({ op: 'updateGroup', id: 'sec-free', changes: { radius: 36 } });
  assert.equal(res.status, 200);
  etag = res.body.etag;
  assert.equal((await srv.readCanvas()).groups[0].radius, 36);

  res = await patch({ op: 'updateGroup', id: 'sec-free', changes: { radius: null } });
  assert.equal(res.status, 200);
  etag = res.body.etag;
  assert.equal((await srv.readCanvas()).groups[0].radius, undefined);

  const negRadius = await patch({ op: 'updateGroup', id: 'sec-free', changes: { radius: -1 } });
  assert.equal(negRadius.status, 422);
  const bigRadius = await patch({ op: 'updateGroup', id: 'sec-free', changes: { radius: 65 } });
  assert.equal(bigRadius.status, 422);
});
