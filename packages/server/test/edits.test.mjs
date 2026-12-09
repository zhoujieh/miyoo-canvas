import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import http from 'node:http';
import { cp, mkdtemp, readFile, readdir, rename, rm, symlink, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { start } from '../server.mjs';

const example = new URL('../../../examples/schema-v0/canvas/', import.meta.url);
const scene = 'review-order';
const boardTitle = title => ({ scene, changes: { title } });

async function fixture(t) {
  const project = await mkdtemp(path.join(tmpdir(), 'miyoo-server-'));
  const canvas = path.join(project, 'canvas');
  await cp(example, canvas, { recursive: true });
  const app = await start({ project, port: 0 });
  const { address, port } = app.server.address();
  assert.equal(address, '127.0.0.1');
  t.after(async () => {
    app.server.closeAllConnections();
    await app.close();
    await rm(project, { recursive: true, force: true });
  });
  const file = name => path.join(canvas, name + '.json');
  function request(url, { method = 'GET', headers, body } = {}) {
    return new Promise((resolve, reject) => {
    const req = http.request({ host: address, port, path: url, method,
      headers: Object.fromEntries(Object.entries({ Host: new URL(app.origin).host, ...headers }).filter(([, value]) => value !== undefined)),
    }, res => {
        const chunks = [];
        res.on('data', chunk => chunks.push(chunk));
        res.on('end', () => {
          const raw = Buffer.concat(chunks).toString();
          resolve({ status: res.statusCode, body: res.headers['content-type']?.includes('json') ? JSON.parse(raw) : raw });
        });
        res.on('error', reject);
      });
      req.on('error', reject);
      if (Array.isArray(body)) {
        for (const chunk of body) req.write(chunk);
        req.end();
      } else req.end(body);
    });
  }
  async function get() {
    const { status, body } = await request('/api/canvas');
    assert.equal(status, 200);
    return body;
  }
  const send = (name, etag, body, headers, raw) => request('/api/' + name, {
    method: 'PATCH',
    headers: { Origin: app.origin, 'Content-Type': 'application/json', 'If-Match': '"' + (etag ?? 'missing') + '"', ...headers },
    body: raw ?? JSON.stringify(body),
  });
  return { ...app, request, get, send, file, canvas, project };
}

test('写入校验 Host、Origin、媒体类型、大小、路径与令牌', async t => {
  const { get, send, file, project, canvas } = await fixture(t);
  const { etags } = await get();
  const prior = await readFile(file('canvas'));
  const headers = { 'Content-Length': 1024 ** 2 + 1 };
  for (const [name, values, status, raw] of [
    ['canvas', { Host: 'localhost' }, 421],
    ['canvas', { Origin: undefined }, 403],
    ['canvas', { Origin: 'http://external.invalid' }, 403],
    ['canvas', { 'Content-Type': 'application/x-www-form-urlencoded' }, 415],
    ['canvas', headers, 413],
    ['canvas', {}, 413, [Buffer.alloc(1024 ** 2), Buffer.from('x')]],
    ['canvas', { 'If-Match': undefined }, 428],
    ['canvas', { 'If-Match': '*' }, 428],
    ['canvas', { 'If-Match': 'W/"' + etags.canvas + '"' }, 428],
    ['canvas', { 'If-Match': 'invalid' }, 428],
    ['canvas', {}, 422, '{'],
    ['profile', {}, 403],
    ['overrides', {}, 403],
    ['%2e%2e%2fcanvas', {}, 403],
  ]) {
    const result = await send(name, etags.canvas, boardTitle('校验'), values, raw);
    assert.equal(result.status, status, JSON.stringify([name, values, result]));
    if (status === 428) {
      assert.equal(result.body.code, 'ETAG_REQUIRED');
      assert.equal(result.body.diagnostics[0].code, 'ETAG_REQUIRED');
    }
  }
  assert.deepEqual(await readFile(file('canvas')), prior);
  const outside = path.join(project, 'outside.json');
  await rename(file('canvas'), outside);
  await symlink(outside, file('canvas'));
  assert.equal((await send('canvas', etags.canvas, boardTitle('校验'))).status, 403);
  assert.deepEqual(await readFile(outside), prior);
  await rename(canvas, path.join(project, 'other'));
  await symlink(path.join(project, 'other'), canvas);
  assert.equal((await send('layout', etags.layout, { nodes: {} })).status, 403);
});

test('局部写按字节保护未知字段，校验失败保持原文件与目录', async t => {
  const { get, send, file, canvas } = await fixture(t);
  const raw = await readFile(file('canvas'), 'utf8');
  const source = raw.replace('"title": "确认订单"', '"x-meta" : [ 1e2, "保留" ],\n      "title": "确认订单"');
  assert.notEqual(source, raw);
  await writeFile(file('canvas'), source);
  const { etags } = await get();
  const beforeFiles = await readdir(canvas);
  const invalid = await send('canvas', etags.canvas, { scene, changes: { device: { w: -1, h: 2 } } });
  assert.equal(invalid.status, 422);
  assert.ok(invalid.body.diagnostics.some(item => item.path.endsWith('/device/w')));
  assert.equal((await send('canvas', etags.canvas, { scene, changes: { source: {} } })).status, 422);
  assert.equal(await readFile(file('canvas'), 'utf8'), source);
  assert.deepEqual(await readdir(canvas), beforeFiles);
  const result = await send('canvas', etags.canvas, boardTitle('新标题'));
  assert.equal(result.status, 200);
  const sceneTitle = JSON.stringify((await get()).canvas.scenes.find(item => item.id === scene).title);
  assert.equal(sceneTitle, '"新标题"');
  const intended = source.replace(/("id": "review-order"[\s\S]*?"title":) "确认订单"/, '$1 "新标题"');
  assert.notEqual(intended, source);
  assert.equal(await readFile(file('canvas'), 'utf8'), intended);
  assert.deepEqual(await readdir(canvas), beforeFiles);
});

test('两个写者竞争同一文件，只有一个成功，冲突返回最新数据', async t => {
  const { get, send, file, canvas } = await fixture(t);
  const { etags } = await get();
  const beforeFiles = await readdir(canvas);
  const results = await Promise.all(['写者甲', '写者乙'].map(title => send('canvas', etags.canvas, boardTitle(title))));
  const success = results.find(result => result.status === 200);
  const conflict = results.find(result => result.status === 409);
  assert.ok(success && conflict);
  assert.equal(conflict.body.code, 'ETAG_CONFLICT');
  assert.equal(conflict.body.etag, success.body.etag);
  assert.deepEqual(conflict.body.data, success.body.data);
  assert.equal((await get()).etags.canvas, success.body.etag);
  assert.deepEqual(JSON.parse(await readFile(file('canvas'), 'utf8')), success.body.data);
  assert.deepEqual(await readdir(canvas), beforeFiles);
});

test('布局节点局部合并保留其他键；缺省标注文件只允许创建一次', async t => {
  const { get, send, file } = await fixture(t);
  const raw = '{"schema":"miyoo/0", "nodes": {"review-order": {"x": 1, "y": 2, "x-extra": [ 2 ]}, "retry-retired": {"x":7,"y":8}}, "view": {"x":0}, "x-data": { "keep": 2 }}';
  await writeFile(file('layout'), raw);
  await unlink(file('annotations'));
  const { etags } = await get();
  assert.equal(etags.annotations, null);
  assert.equal((await send('layout', etags.layout, { nodes: { [scene]: { x: 9 } } })).status, 200);
  assert.equal(await readFile(file('layout'), 'utf8'), raw.replace('"x": 1', '"x": 9'));
  const annotation = id => ({ op: 'add', item: { id, scene, point: { x: 0.1, y: 0.2 }, text: '第一条' } });
  const replies = await Promise.all(['first', 'second'].map(id => send('annotations', null, annotation(id))));
  assert.deepEqual(replies.map(r => r.status).sort(), [200, 409]);
  assert.equal((await get()).annotations.items.length, 1);
  const conflict = await send('annotations', null, annotation('third'));
  const success = replies.find(result => result.status === 200);
  assert.deepEqual(conflict, { status: 409, body: { code: 'ETAG_CONFLICT', data: success.body.data, etag: success.body.etag } });
});

test('外部原子替换触发 SSE 且 etag 与 GET 一致', async t => {
  const { file, get, origin } = await fixture(t);
  const response = await fetch(origin + '/api/events', { signal: AbortSignal.timeout(2000) });
  assert.equal(response.status, 200);
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
  try {
    assert.match((await reader.read()).value, /^data: /);
    const { etags } = await get();
    const current = await readFile(file('canvas'), 'utf8');
    const started = performance.now();
    await writeFile(file('canvas') + '.tmp', current + '\n');
    await rename(file('canvas') + '.tmp', file('canvas'));
    const updated = (await get()).etags.canvas;
    assert.notEqual(updated, etags.canvas);
    let buffer = '';
    while (!buffer.includes(updated)) buffer += (await reader.read()).value;
    assert.ok(performance.now() - started < 2000);
  } finally {
    await reader.cancel();
  }
});

const comment = (fields = {}) => ({ id: 'new-note', scene, point: { x: 0, y: 1 }, text: '有效评论', ...fields });

test('已存在的错误不阻断写入，仅拒绝新增的路径与代码组合；GET 继续报错', async t => {
  const { get, request, send, file } = await fixture(t);
  const { etags } = await get();
  const raw = '{"schema":"miyoo/0","nodes":{"review-order":{"x":"bad","y":2}}}';
  await writeFile(file('layout'), raw);
  const layoutTag = createHash('sha256').update(raw).digest('hex');
  const result = await send('annotations', etags.annotations, { op: 'add', item: comment() });
  assert.equal(result.status, 200);
  assert.ok(result.body.data.items.some(item => item.id === 'new-note'));
  assert.equal(await readFile(file('layout'), 'utf8'), raw);
  const invalid = await send('layout', layoutTag, { nodes: { [scene]: { y: 'bad' } } });
  assert.equal(invalid.status, 422);
  assert.deepEqual(invalid.body.diagnostics.map(issue => issue.path), ['/layout.json/nodes/review-order/y']);
  assert.equal(await readFile(file('layout'), 'utf8'), raw);
  const getBroken = await request('/api/canvas');
  assert.equal(getBroken.status, 422);
  assert.ok(getBroken.body.diagnostics.some(issue => issue.path === '/layout.json/nodes/review-order/x'));
  assert.equal((await send('layout', layoutTag, { nodes: { [scene]: { x: 0 } } })).status, 200);
  assert.ok((await get()).annotations.items.some(item => item.id === 'new-note'));
});

test('新增、编辑和回复都拒绝空文本，历史空文本仍可单独更新状态', async t => {
  const { get, send, file } = await fixture(t);
  const name = 'annotations';
  const id = 'check-total';
  const raw = (await readFile(file(name), 'utf8')).replace('确认运费已计入应付金额', '');
  await writeFile(file(name), raw);
  const { etags } = await get();
  for (const text of ['', ' \n\t\u3000', null, undefined, 42]) {
    for (const body of [
      { op: 'add', item: comment({ text }) },
      { op: 'update', id, changes: { text } },
      { op: 'reply', id, reply: { id: 'new-reply', text, author: '我', createdAt: '2026-12-09T12:00:00Z' } },
    ]) {
      // 缺省 text 的 update 是空补丁，状态修改也不必提供 text。
      if (body.op === 'update' && text === undefined) continue;
      const result = await send(name, etags[name], body);
      assert.equal(result.status, 422);
      assert.ok(result.body.diagnostics.some(issue => issue.code === 'PATCH_INVALID' && issue.path.endsWith('/text')));
    }
  }
  assert.equal(await readFile(file(name), 'utf8'), raw);
  const status = await send(name, etags[name], { op: 'update', id, changes: { status: 'resolved' } });
  assert.equal(status.status, 200);
  assert.equal(await readFile(file(name), 'utf8'), raw.replace('"status": "open"', '"status": "resolved"'));
  const added = await send(name, status.body.etag, { op: 'add', item: comment({ text: ' 有内容 ' }) });
  assert.equal(added.status, 200);
  assert.equal(added.body.data.items.at(-1).text, ' 有内容 ');
});

test('设备对象仅接收正尺寸和扩展键，预设名仅用于场景', async t => {
  const { get, send, file } = await fixture(t);
  const { etags } = await get();
  const devicePatch = device => ({ scene, changes: { device } });
  const raw = await readFile(file('canvas'), 'utf8');
  for (const device of [{ w: 1, h: 2, unknown: true }, { w: 0, h: 2 }, { w: 1, h: '2' }, {}, '', []]) {
    const result = await send('canvas', etags.canvas, devicePatch(device));
    assert.equal(result.status, 422, JSON.stringify(device));
    assert.ok(result.body.diagnostics.some(issue => issue.path.includes('/device')));
  }
  assert.equal(await readFile(file('canvas'), 'utf8'), raw);
  const custom = await send('canvas', etags.canvas, devicePatch({ w: 10, h: 20, 'x-detail': '保留' }));
  assert.equal(custom.status, 200);
  const partial = await send('canvas', custom.body.etag, devicePatch({ h: 30 }));
  assert.equal(partial.status, 200);
  assert.deepEqual(partial.body.data.scenes.find(item => item.id === scene).device, { w: 10, h: 30, 'x-detail': '保留' });
  assert.equal((await send('canvas', partial.body.etag, devicePatch('my-preset'))).status, 200);

  const notes = await readFile(file('annotations'), 'utf8');
  for (const device of ['phone', null, { w: 2 }, { w: 1, h: 2, unknown: true }, { w: 1, h: 0 }]) {
    const result = await send('annotations', etags.annotations, { op: 'add', item: comment({ device }) });
    assert.equal(result.status, 422, JSON.stringify(device));
    assert.ok(result.body.diagnostics.some(issue => issue.path.includes('/device')));
  }
  assert.equal(await readFile(file('annotations'), 'utf8'), notes);
  const snapshot = { w: 1, h: 2, 'x-detail': '保留' };
  const added = await send('annotations', etags.annotations, { op: 'add', item: comment({ device: snapshot }) });
  assert.equal(added.status, 200);
  assert.deepEqual(added.body.data.items.at(-1).device, snapshot);
});
