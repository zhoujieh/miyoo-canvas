import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { start } from '../src/server.mjs';
import { fetchPageToken } from './helpers/fetch-page-token.mjs';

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

  const pageToken = await fetchPageToken(app.origin, app.slug);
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
          ...(method !== 'GET' ? { 'Sec-Fetch-Site': 'same-origin', 'X-Miyoo-Page-Token': pageToken } : {}),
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

test('[业务] 服务端 PATCH /api/canvas 支持分组增删改、解散、恢复与画板改归属', async t => {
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

test('[撤销] MCP 默认创建的 free 类型分组支持改类型、解散与撤销恢复且仍拒绝非法类型', async t => {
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

test('[业务] 场景下子 Section 支持 addGroup(parent/nav)、dissolveGroup 回退父场景与 deleteGroup 级联清理，且拒绝非法 parent', async t => {
  const srv = await setupServer(t, {
    schema: 'miyoo/0',
    groups: [{ id: 'scene-a', title: '主场景', kind: 'flow' }],
    scenes: [
      { id: 'b1', parent: 'scene-a', title: '首页', source: { kind: 'placeholder' } },
      { id: 'b2', parent: 'scene-a', title: '详情', source: { kind: 'placeholder' } },
    ],
  });
  let etag = (await srv.request('/api/canvas')).body.etags.canvas;
  const patch = body => srv.request('/api/canvas', {
    method: 'PATCH',
    headers: { 'If-Match': `"${etag}"` },
    body,
  });

  // 1) 在 scene-a 下新建子 Section（kind: section, nav: false, parent: scene-a）包裹 b1
  let res = await patch({
    op: 'addGroup',
    group: { id: 'sub-sec', title: '子区块', kind: 'section', nav: false, parent: 'scene-a' },
    sceneIds: ['b1'],
  });
  assert.equal(res.status, 200);
  etag = res.body.etag;
  let canvas = await srv.readCanvas();
  assert.deepEqual(canvas.groups.find(g => g.id === 'sub-sec'), {
    id: 'sub-sec', title: '子区块', kind: 'section', nav: false, parent: 'scene-a',
  });
  assert.equal(canvas.scenes.find(s => s.id === 'b1').parent, 'sub-sec');

  // 2) 非法嵌套均返回 422
  assert.equal((await patch({ op: 'addGroup', group: { id: 'bad-1', kind: 'flow', parent: 'scene-a' } })).status, 422);
  assert.equal((await patch({ op: 'addGroup', group: { id: 'bad-2', kind: 'section', parent: 'sub-sec' } })).status, 422);
  assert.equal((await patch({ op: 'addGroup', group: { id: 'bad-3', kind: 'section', parent: 'missing' } })).status, 422);
  assert.equal((await patch({ op: 'updateGroup', id: 'scene-a', changes: { kind: 'section' } })).status, 422);
  assert.equal((await patch({ op: 'updateGroup', id: 'sub-sec', changes: { nav: 'no' } })).status, 422);

  // 3) 解散 sub-sec：保留 scene-a，并将 b1.parent 还原为 scene-a
  res = await patch({ op: 'dissolveGroup', id: 'sub-sec' });
  assert.equal(res.status, 200);
  etag = res.body.etag;
  canvas = await srv.readCanvas();
  assert.deepEqual(canvas.groups.map(g => g.id), ['scene-a']);
  assert.equal(canvas.scenes.find(s => s.id === 'b1').parent, 'scene-a');

  // 4) 撤销恢复 sub-sec
  res = await patch({
    op: 'addGroup',
    index: 1,
    group: { id: 'sub-sec', title: '子区块', kind: 'section', nav: false, parent: 'scene-a' },
    sceneIds: ['b1'],
  });
  assert.equal(res.status, 200);
  etag = res.body.etag;

  // 5) 删除父场景 scene-a：级联清理子 Section 与画板，不留悬空 parent
  res = await patch({ op: 'deleteGroup', id: 'scene-a' });
  assert.equal(res.status, 200);
  canvas = await srv.readCanvas();
  assert.deepEqual(canvas.groups, []);
  assert.deepEqual(canvas.scenes, []);
});

test('[持久化] reorderGroups：重排顶层场景顺序并保留未列入 Section 的槽位（#160）', async t => {
  const srv = await setupServer(t, {
    schema: 'miyoo/0',
    groups: [
      { id: 'scene-a', title: '场景 A', kind: 'free', nav: true },
      { id: 'sub-sec', title: '子区块', kind: 'section', nav: false, parent: 'scene-a' },
      { id: 'scene-b', title: '场景 B', kind: 'free', nav: true },
      { id: 'scene-c', title: '场景 C', kind: 'free', nav: true },
    ],
    scenes: [],
    links: [],
  });
  let etag = (await srv.request('/api/canvas')).body.etags.canvas;
  const patch = body => srv.request('/api/canvas', {
    method: 'PATCH',
    headers: { 'If-Match': `"${etag}"` },
    body,
  });

  assert.equal((await patch({ op: 'reorderGroups', ids: ['scene-a', 'scene-a'] })).status, 422);
  assert.equal((await patch({ op: 'reorderGroups', ids: ['scene-a', 'missing'] })).status, 422);
  assert.equal((await patch({ op: 'reorderGroups', ids: [] })).status, 422);

  const res = await patch({ op: 'reorderGroups', ids: ['scene-c', 'scene-a', 'scene-b'] });
  assert.equal(res.status, 200);
  etag = res.body.etag;
  const canvas = await srv.readCanvas();
  assert.deepEqual(canvas.groups.map(g => g.id), ['scene-c', 'sub-sec', 'scene-a', 'scene-b']);
});

test('[持久化] deleteGroup 与 restoreGroup：完整级联清理并恢复子 Section、画板与自由元素（#170）', async t => {
  const srv = await setupServer(t, {
    schema: 'miyoo/0',
    groups: [
      { id: 'scene-a', title: '场景 A', kind: 'free', nav: true },
      { id: 'sub-sec', title: '子区块', kind: 'section', nav: false, parent: 'scene-a' },
      { id: 'scene-b', title: '场景 B', kind: 'free', nav: true },
    ],
    scenes: [
      { id: 'b-a', parent: 'sub-sec', title: '板 A', source: { kind: 'placeholder' } },
    ],
    elements: [
      { id: 'el-a', kind: 'text', scene: 'scene-a', text: 'A 便签' },
      { id: 'el-sub', kind: 'text', scene: 'sub-sec', text: '子区块便签' },
      { id: 'el-b', kind: 'text', scene: 'scene-b', text: 'B 便签' },
    ],
    links: [],
  });
  let etag = (await srv.request('/api/canvas')).body.etags.canvas;
  const patch = body => srv.request('/api/canvas', {
    method: 'PATCH',
    headers: { 'If-Match': `"${etag}"` },
    body,
  });

  let res = await patch({ op: 'deleteGroup', id: 'scene-a' });
  assert.equal(res.status, 200);
  etag = res.body.etag;
  let canvas = await srv.readCanvas();
  assert.deepEqual(canvas.groups.map(g => g.id), ['scene-b']);
  assert.deepEqual(canvas.scenes, []);
  assert.deepEqual(canvas.elements.map(e => e.id), ['el-b']);

  res = await patch({
    op: 'restoreGroup',
    group: { index: 0, item: { id: 'scene-a', title: '场景 A', kind: 'free', nav: true } },
    subGroups: [{ index: 1, item: { id: 'sub-sec', title: '子区块', kind: 'section', nav: false, parent: 'scene-a' } }],
    scenes: [{ index: 0, item: { id: 'b-a', parent: 'sub-sec', title: '板 A', source: { kind: 'placeholder' } } }],
    elements: [
      { index: 0, item: { id: 'el-a', kind: 'text', scene: 'scene-a', text: 'A 便签' } },
      { index: 1, item: { id: 'el-sub', kind: 'text', scene: 'sub-sec', text: '子区块便签' } },
    ],
  });
  assert.equal(res.status, 200);
  canvas = await srv.readCanvas();
  assert.deepEqual(canvas.groups.map(g => g.id), ['scene-a', 'sub-sec', 'scene-b']);
  assert.deepEqual(canvas.scenes.map(s => s.id), ['b-a']);
  assert.deepEqual(canvas.elements.map(e => e.id), ['el-a', 'el-sub', 'el-b']);
});

test('[持久化] updateGroupsCategory / deleteGroups / restoreGroups：原子重命名、整组级联删除与恢复（#160）', async t => {
  const srv = await setupServer(t, {
    schema: 'miyoo/0',
    groups: [
      { id: 'scene-a', title: '场景 A', kind: 'free', nav: true },
      { id: 'scene-b', title: '场景 B', kind: 'free', nav: true },
      { id: 'sub-sec', title: '子区块', kind: 'section', nav: false, parent: 'scene-a' },
      { id: 'scene-c', title: '场景 C', kind: 'free', nav: true, category: '管理' },
    ],
    scenes: [
      { id: 'b-a', parent: 'sub-sec', title: '板 A', source: { kind: 'placeholder' } },
      { id: 'b-b', parent: 'scene-b', title: '板 B', source: { kind: 'placeholder' } },
    ],
    elements: [
      { id: 'el-a', kind: 'text', scene: 'scene-a', text: 'A 便签' },
      { id: 'el-c', kind: 'text', scene: 'scene-c', text: 'C 便签' },
    ],
    links: [],
  });
  let etag = (await srv.request('/api/canvas')).body.etags.canvas;
  const patch = body => srv.request('/api/canvas', {
    method: 'PATCH',
    headers: { 'If-Match': `"${etag}"` },
    body,
  });

  // 1) 非法 category 拒绝（空白、带首尾空格、Section）
  assert.equal((await patch({ op: 'updateGroupsCategory', items: [{ id: 'scene-a', category: '   ' }] })).status, 422);
  assert.equal((await patch({ op: 'updateGroupsCategory', items: [{ id: 'scene-a', category: ' 流程 ' }] })).status, 422);
  assert.equal((await patch({ op: 'updateGroupsCategory', items: [{ id: 'sub-sec', category: '非法' }] })).status, 422);

  // 2) 将未分类虚拟组批量改名为「核心流程」，再还原为 null（删除键）
  let res = await patch({
    op: 'updateGroupsCategory',
    items: [
      { id: 'scene-a', category: '核心流程' },
      { id: 'scene-b', category: '核心流程' },
    ],
  });
  assert.equal(res.status, 200);
  etag = res.body.etag;
  let canvas = await srv.readCanvas();
  assert.equal(canvas.groups.find(g => g.id === 'scene-a').category, '核心流程');
  assert.equal(canvas.groups.find(g => g.id === 'scene-b').category, '核心流程');

  res = await patch({
    op: 'updateGroupsCategory',
    items: [
      { id: 'scene-a', category: null },
      { id: 'scene-b', category: null },
    ],
  });
  assert.equal(res.status, 200);
  etag = res.body.etag;
  canvas = await srv.readCanvas();
  assert.equal(Object.hasOwn(canvas.groups.find(g => g.id === 'scene-a'), 'category'), false);

  // 3) 整组删除 scene-a + scene-b：级联清理 sub-sec、b-a、b-b、el-a，保留 scene-c 与 el-c
  res = await patch({ op: 'deleteGroups', ids: ['scene-a', 'scene-b'] });
  assert.equal(res.status, 200);
  etag = res.body.etag;
  canvas = await srv.readCanvas();
  assert.deepEqual(canvas.groups.map(g => g.id), ['scene-c']);
  assert.deepEqual(canvas.scenes, []);
  assert.deepEqual(canvas.elements.map(e => e.id), ['el-c']);

  // 4) restoreGroups 原样恢复全部节点与顺序
  res = await patch({
    op: 'restoreGroups',
    groups: [
      { index: 0, item: { id: 'scene-a', title: '场景 A', kind: 'free', nav: true } },
      { index: 1, item: { id: 'scene-b', title: '场景 B', kind: 'free', nav: true } },
      { index: 2, item: { id: 'sub-sec', title: '子区块', kind: 'section', nav: false, parent: 'scene-a' } },
    ],
    scenes: [
      { index: 0, item: { id: 'b-a', parent: 'sub-sec', title: '板 A', source: { kind: 'placeholder' } } },
      { index: 1, item: { id: 'b-b', parent: 'scene-b', title: '板 B', source: { kind: 'placeholder' } } },
    ],
    elements: [
      { index: 0, item: { id: 'el-a', kind: 'text', scene: 'scene-a', text: 'A 便签' } },
    ],
  });
  assert.equal(res.status, 200);
  canvas = await srv.readCanvas();
  assert.deepEqual(canvas.groups.map(g => g.id), ['scene-a', 'scene-b', 'sub-sec', 'scene-c']);
  assert.deepEqual(canvas.scenes.map(s => s.id), ['b-a', 'b-b']);
  assert.deepEqual(canvas.elements.map(e => e.id), ['el-a', 'el-c']);
});

test('[持久化] moveSceneToCategory 与 P2 收口：跨分组原子移动及转 Section 清除遗留 category（#160）', async t => {
  const srv = await setupServer(t, {
    schema: 'miyoo/0',
    groups: [
      { id: 'scene-a', title: '场景 A', kind: 'free', nav: true, category: '前台' },
      { id: 'scene-b', title: '场景 B', kind: 'free', nav: true, category: '后台' },
      { id: 'scene-c', title: '场景 C', kind: 'free', nav: true },
    ],
    scenes: [],
    links: [],
  });
  let etag = (await srv.request('/api/canvas')).body.etags.canvas;
  const patch = body => srv.request('/api/canvas', {
    method: 'PATCH',
    headers: { 'If-Match': `"${etag}"` },
    body,
  });

  // 跨分组移动 scene-a 到「后台」末尾
  let res = await patch({ op: 'moveSceneToCategory', id: 'scene-a', category: '后台', ids: ['scene-b', 'scene-a', 'scene-c'] });
  assert.equal(res.status, 200);
  etag = res.body.etag;
  let canvas = await srv.readCanvas();
  assert.deepEqual(canvas.groups.map(g => g.id), ['scene-b', 'scene-a', 'scene-c']);
  assert.equal(canvas.groups.find(g => g.id === 'scene-a').category, '后台');

  // 移入未分类默认组清空 category
  res = await patch({ op: 'moveSceneToCategory', id: 'scene-a', category: null, ids: ['scene-b', 'scene-c', 'scene-a'] });
  assert.equal(res.status, 200);
  etag = res.body.etag;
  canvas = await srv.readCanvas();
  assert.equal(Object.hasOwn(canvas.groups.find(g => g.id === 'scene-a'), 'category'), false);
  assert.deepEqual(canvas.groups.map(g => g.id), ['scene-b', 'scene-c', 'scene-a']);

  // P2：将带 category 的场景转为 section 时主动清除遗留 category
  res = await patch({ op: 'updateGroup', id: 'scene-b', changes: { kind: 'section', nav: false } });
  assert.equal(res.status, 200);
  canvas = await srv.readCanvas();
  assert.equal(canvas.groups.find(g => g.id === 'scene-b').kind, 'section');
  assert.equal(Object.hasOwn(canvas.groups.find(g => g.id === 'scene-b'), 'category'), false);
});

test('[持久化] updateGroup：接受 lucide 全量别名图标，非法图标返回通俗提示', async t => {
  const srv = await setupServer(t, {
    schema: 'miyoo/0',
    groups: [{ id: 'scene-a', title: '相册', kind: 'flow' }],
    pages: [],
    scenes: [],
    links: [],
  });
  let etag = (await srv.request('/api/canvas')).body.etags.canvas;
  const patch = body => srv.request('/api/canvas', {
    method: 'PATCH',
    headers: { 'If-Match': `"${etag}"` },
    body,
  });

  for (const icon of ['Album', 'AlertCircle']) {
    const okRes = await patch({ op: 'updateGroup', id: 'scene-a', changes: { navIcon: icon } });
    assert.equal(okRes.status, 200, `应接受图标 ${icon}`);
    etag = okRes.body.etag;
    assert.equal((await srv.readCanvas()).groups[0].navIcon, icon);
  }

  const badRes = await patch({ op: 'updateGroup', id: 'scene-a', changes: { navIcon: 'NotARealGlyph' } });
  assert.equal(badRes.status, 422);
  const message = badRes.body.diagnostics?.[0]?.message ?? '';
  assert.equal(message, '不支持该场景图标，请重新选择或恢复默认');
  assert.equal(message.includes('null'), false);
});
