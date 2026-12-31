import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import http from 'node:http';
import { cp, mkdtemp, readFile, readdir, rename, rm, stat, symlink, unlink, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { crc32 } from 'node:zlib';
import { start } from '../src/server.mjs';
import { fetchPageToken } from './helpers/fetch-page-token.mjs';

const example = new URL('./fixtures/schema-v0/canvas/', import.meta.url);
const scene = 'review-order';
const boardTitle = title => ({ scene, changes: { title } });

async function fixture(t) {
  const temp = await mkdtemp(path.join(tmpdir(), 'miyoo-server-'));
  const project = path.join(temp, 'project');
  const runtime = path.join(temp, 'home');
  const canvas = path.join(project, 'canvas');
  await cp(example, canvas, { recursive: true });
  const oldHome = process.env.MIYOO_HOME;
  process.env.MIYOO_HOME = runtime;
  let app;
  try { app = await start({ project, port: 0 }); }
  finally {
    if (oldHome === undefined) delete process.env.MIYOO_HOME;
    else process.env.MIYOO_HOME = oldHome;
  }
  const { address, port } = app.server.address();
  assert.equal(address, '127.0.0.1');
  t.after(async () => {
    app.server.closeAllConnections();
    await app.close();
    await rm(temp, { recursive: true, force: true });
  });
  const file = name => path.join(canvas, name + '.json');
  function request(url, { method = 'GET', headers, body, rawPath = false } = {}) {
    const targetPath = (rawPath || url.startsWith('/ui/')) ? url : '/' + app.slug + url;
    return new Promise((resolve, reject) => {
    const req = http.request({ host: address, port, path: targetPath, method,
      headers: Object.fromEntries(Object.entries({ Host: new URL(app.origin).host, ...headers }).filter(([, value]) => value !== undefined)),
    }, res => {
        const chunks = [];
        res.on('data', chunk => chunks.push(chunk));
        res.on('end', () => {
          const bytes = Buffer.concat(chunks);
          const raw = bytes.toString();
          resolve({ status: res.statusCode, body: res.headers['content-type']?.includes('json') ? JSON.parse(raw) : raw,
            ...(url.startsWith('/api/annotations/media') && { bytes, headers: res.headers }) });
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
  const pageToken = await fetchPageToken(app.origin, app.slug);
  const send = (name, etag, body, headers, raw) => request('/api/' + name, { method: 'PATCH', headers: { Origin: app.origin, 'Sec-Fetch-Site': 'same-origin', 'X-Miyoo-Page-Token': pageToken, 'Content-Type': 'application/json', 'If-Match': '"' + (etag ?? 'missing') + '"', ...headers },
    body: raw ?? JSON.stringify(body),
  });
  return { ...app, request, get, send, file, canvas, project, runtime };
}

test('[业务] 成功的画板和布局 PATCH 合成光标，失败的写入不广播', async t => {
  const { get, send, request, file } = await fixture(t);
  const { etags } = await get();
  const headers = { 'X-Miyoo-Agent': 'agent:edit', 'X-Miyoo-Agent-Name': encodeURIComponent('Codex · 首页'),
    'X-Miyoo-Agent-Action': 'generating', 'X-Miyoo-Agent-Color': '#345abc' };
  const agents = async () => (await request('/api/presence')).body.agents;
  const failed = await send('canvas', etags.canvas, { scene, changes: { 'x-agent-status': 'unknown' } }, headers);
  assert.equal(failed.status, 422);
  assert.deepEqual(await agents(), []);
  assert.equal((await send('canvas', etags.canvas, { scene, changes: { 'x-agent-status': 'building' } }, headers)).status, 200);
  const [agent] = await agents();
  assert.deepEqual({ ...agent, expiresAt: undefined }, {
    agentId: 'agent:edit', name: 'Codex · 首页', color: '#345abc', boardId: scene, action: 'generating', ttlMs: 30000,
    expiresAt: undefined,
  });
  assert.equal((await send('layout', etags.layout, {
    nodes: { 'checkout-flow': { x: 3 }, [scene]: { x: 50, y: 5 } },
  }, { 'X-Miyoo-Agent': 'agent:layout' })).status, 200);
  assert.equal((await agents()).find(agent => agent.agentId === 'agent:layout').boardId, scene);
  for (const name of ['canvas', 'layout']) assert.doesNotMatch(await readFile(file(name), 'utf8'), /agentId|agent:edit|agent:layout/);
});

test('[鉴权] 写入校验 Host、Origin、媒体类型、大小、路径与令牌', async t => {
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

test('[业务] 局部写按字节保护未知字段，校验失败保持原文件与目录', async t => {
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
  const actualRaw = await readFile(file('canvas'), 'utf8');
  assert.notEqual(intended, source); assert.equal(/"projectUuid"/.test(source) ? actualRaw : actualRaw.replace(/,\n  "projectUuid": "[0-9a-f-]{36}"\n\}\n$/, '\n}\n'), intended);
  assert.deepEqual(await readdir(canvas), beforeFiles);
});

test('[业务] 两个写者竞争同一文件，只有一个成功，冲突返回最新数据', async t => {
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

test('[业务] 布局节点局部合并保留其他键；缺省标注文件只允许创建一次', async t => {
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

test('[持久化] 外部原子替换触发 SSE 且 etag 与 GET 一致', async t => {
  const { file, get, origin, slug } = await fixture(t);
  const response = await fetch(origin + '/' + slug + '/api/events', { signal: AbortSignal.timeout(2000) });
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

test('[业务] 已存在的错误不阻断写入，仅拒绝新增的路径与代码组合；GET 继续报错', async t => {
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

test('[业务] 新增、编辑和回复都拒绝空文本，历史空文本仍可单独更新状态', async t => {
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

test('[业务] 设备对象仅接收正尺寸和扩展键，预设名仅用于场景', async t => {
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

const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jwD8AAAAASUVORK5CYII=', 'base64');
function image(bytes = png, mime = 'image/png') {
  return { id: randomUUID(), kind: 'image', name: '测试\n图片', mime, width: 1, height: 1,
    dataUrl: 'data:' + mime + ';base64,' + bytes.toString('base64') };
}

const reply = (id, text, attachments) => ({
  id, text, author: '评论者', createdAt: '2026-12-09T00:00:00.000Z',
  ...(attachments && { 'x-attachments': attachments }),
});

test('[业务] 仅改指定回复的文本或删除该回复，保留其他条目的原始字节', async t => {
  const { get, send, file } = await fixture(t);
  const first = { ...reply('first-reply', '原文'), 'x-extra': { keep: [100] } };
  const second = reply('second-reply', '带图', [image()]);
  const third = reply('third-reply', '请保留');
  const raw = JSON.stringify({ schema: 'miyoo/0', items: [
    { id: 'note-one', scene, point: { x: 0.1, y: 0.2 }, text: '主评论', 'x-replies': [first, second, third] },
  ] }).replace('"keep":[100]', '"keep" : [ 1e2 ]');
  await writeFile(file('annotations'), raw);
  const edit = (text, replyId = 'first-reply', id = 'note-one') => ({ op: 'editReply', id, replyId, text });
  const patchNote = async body => send('annotations', (await get()).etags.annotations, body);
  for (const op of [edit('', 'first-reply'), edit('新文', 'gone-reply'), edit('新文', 'first-reply', 'gone-note'),
    { op: 'deleteReply', id: 'note-one', replyId: 'gone-reply' }]) {
    const result = await patchNote(op);
    assert.equal(result.status, 422);
    assert.equal(result.body.diagnostics[0].code, op.text === '' ? 'PATCH_INVALID' : 'PATCH_TARGET_MISSING');
  }
  assert.equal(await readFile(file('annotations'), 'utf8'), raw);
  assert.equal((await patchNote(edit('改后'))).status, 200);
  const edited = raw.replace('"原文"', '"改后"');
  assert.equal(await readFile(file('annotations'), 'utf8'), edited);
  assert.equal((await patchNote(edit('', second.id))).status, 200);
  assert.equal(await readFile(file('annotations'), 'utf8'), edited.replace('"带图"', '""'));
  assert.equal((await patchNote({ op: 'deleteReply', id: 'note-one', replyId: second.id })).status, 200);
  const afterDeleteRaw = await readFile(file('annotations'), 'utf8');
  assert.match(afterDeleteRaw, /"keep" : \[ 1e2 \]/);
  assert.ok(!afterDeleteRaw.includes(second.id) || afterDeleteRaw.includes('"x-deleted-replies"'));
  const afterDelete = JSON.parse(afterDeleteRaw);
  assert.deepEqual(afterDelete.items[0]['x-replies'].map(r => r.id), ['first-reply', 'third-reply']);
  assert.equal(afterDelete['x-deleted-replies']?.length, 1);
  assert.equal(afterDelete['x-deleted-replies'][0].annotationId, 'note-one');
  assert.equal(afterDelete['x-deleted-replies'][0].replyId, second.id);
  assert.ok(Number.isFinite(Date.parse(afterDelete['x-deleted-replies'][0].deletedAt)));
});

test('[业务] PNG 与 JPEG 校验真实头、申报尺寸、编码、大小及附件数量', async t => {
  const { get, send } = await fixture(t);
  const id = 'check-total';
  const addReply = async attachments => send('annotations', (await get()).etags.annotations,
    { op: 'reply', id, reply: reply('image-reply', '', attachments) });
  const tooWide = Buffer.from(png);
  tooWide.writeUInt32BE(1921, 16);
  tooWide.writeUInt32BE(crc32(tooWide.subarray(12, 29)), 29);
  const forgedHeader = Buffer.from(png);
  forgedHeader[28] = 1;
  const mismatch = { ...image(), width: 2 };
  const wrongMime = { ...image(), mime: 'image/jpeg' };
  const invalidB64 = image();
  invalidB64.dataUrl += '\n';
  const large = Buffer.concat([png, Buffer.alloc(1024 ** 2)]);
  const one = image();
  for (const invalid of [[], [image(Buffer.from('伪造'))], [image(forgedHeader)], [{ ...image(tooWide), width: 1921 }],
    [mismatch], [wrongMime], [invalidB64],
    [image(large)], [one, one], Array.from({ length: 5 }, () => image()), [{ ...image(), name: '\n' }],
    [{ ...image(), id: '11111111-1111-1111-1111-111111111111' }]]) {
    assert.equal((await addReply(invalid)).status, 422);
  }
  // 1 × 1 JPEG generated by the browser canvas encoder.
  const jpeg = Buffer.from([
    '/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAMCAgICAgMCAgIDAwMDBAYEBAQEBAgGBgUGCQgKCgkICQkKDA8M',
    'CgsOCwkJDRENDg8QEBEQCgwSExIQEw8QEBD/2wBDAQMDAwQDBAgEBAgQCwkLEBAQEBAQEBAQEBAQEBAQEBAQ',
    'EBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBD/wAARCAABAAEDASIAAhEBAxEB/8QAFQABAQAAAAAA',
    'AAAAAAAAAAAAAAn/xAAUEAEAAAAAAAAAAAAAAAAAAAAA/8QAFAEBAAAAAAAAAAAAAAAAAAAAAP/EABQRAQAA',
    'AAAAAAAAAAAAAAAAAAD/2gAMAwEAAhEDEQA/AJVAA//Z',
  ].join(''), 'base64');
  const result = await addReply([image(), image(jpeg, 'image/jpeg')]);
  assert.equal(result.status, 200);
  const stored = result.body.data.items.find(item => item.id === id)['x-replies'][0];
  assert.equal(stored.text, '');
  assert.deepEqual(stored['x-attachments'].map(({ name, width, height, mime }) => [name, width, height, mime]), [
    ['测试图片', 1, 1, 'image/png'], ['测试图片', 1, 1, 'image/jpeg'],
  ]);

  const nearLimit = Buffer.concat([png, Buffer.alloc(1024 ** 2 - png.length)]);
  const next = await send('annotations', result.body.etag, {
    op: 'reply', id, reply: reply('four-images', '', Array.from({ length: 4 }, () => image(nearLimit))),
  });
  assert.equal(next.status, 200);
  assert.equal((await send('annotations', next.body.etag, {}, { 'Content-Length': 6 * 1024 ** 2 + 1 })).status, 413);
  assert.equal((await send('layout', (await get()).etags.layout, {}, { 'Content-Length': 1024 ** 2 + 1 })).status, 413);
});

function box(type, contents) {
  const header = Buffer.alloc(8);
  header.writeUInt32BE(contents.length + 8);
  header.write(type, 4);
  return Buffer.concat([header, contents]);
}

const minimalMP4 = () => Buffer.concat([
  box('ftyp', Buffer.from('isom\0\0\0\0')), box('moov', box('free', Buffer.alloc(0))), box('mdat', Buffer.of(1)),
]);

test('[鉴权] MP4 同源上传、引用鉴权、范围流式播放、共享引用与孤立文件清理', async t => {
  const { canvas, get, origin, request, runtime, send } = await fixture(t);
  const id = randomUUID();
  const mp4 = minimalMP4();
  const url = '/api/annotations/media?id=' + id;
  const upload = (body = mp4, headers, videoId = id, extra = {}) => request('/api/annotations/media?id=' + videoId, {
    method: 'POST', headers: { Origin: origin, 'Content-Type': 'video/mp4', ...headers }, body, ...extra,
  });
  const { scope } = await get();
  const dir = path.join(runtime, 'review-media', scope);
  const file = path.join(dir, id + '.mp4');
  const projectFiles = await readdir(canvas);
  assert.equal((await upload(mp4, { Host: 'localhost' })).status, 421);
  assert.equal((await upload(mp4, { Host: 'demo--web.' + new URL(origin).host }, id, { rawPath: true })).status, 421);
  assert.equal((await upload(mp4, { Origin: undefined })).status, 403);
  assert.equal((await upload(mp4, { Origin: 'http://external.invalid' })).status, 403);
  assert.equal((await upload(mp4, { 'Content-Type': 'application/octet-stream' })).status, 415);
  assert.equal((await upload(Buffer.from('fake'))).status, 400);
  assert.equal((await upload(mp4.subarray(0, 24))).status, 400);
  assert.equal((await upload(Buffer.alloc(0))).status, 400);
  assert.equal((await upload(mp4, {}, 'not-a-uuid')).status, 400);
  assert.equal((await upload(Buffer.alloc(0), { 'Content-Length': 25 * 1024 ** 2 + 1 })).status, 413);
  assert.deepEqual((await Promise.all([upload(), upload()])).map(response => response.status), [200, 200]);
  const changed = Buffer.from(mp4);
  changed[changed.length - 1] = 2;
  assert.equal((await upload(changed)).status, 409);
  assert.equal((await stat(file)).mode & 0o777, 0o600);
  assert.deepEqual(await readFile(file), mp4);
  assert.deepEqual(await readdir(canvas), projectFiles);
  assert.equal((await request(url)).status, 404);
  assert.equal((await request(url, { method: 'HEAD' })).status, 404);

  const note = 'check-total';
  const video = { id, kind: 'video', name: 'a\\b/\nc.mp4', mime: 'video/mp4' };
  const patchNote = async body => send('annotations', (await get()).etags.annotations, body);
  const bind = (replyId, attachments) => patchNote({ op: 'reply', id: note, reply: reply(replyId, '', attachments) });
  assert.equal((await bind('not-uploaded', [{ ...video, id: randomUUID() }])).status, 422);
  const bound = await bind('first-video', [video]);
  assert.equal(bound.status, 200);
  assert.deepEqual(bound.body.data.items.find(item => item.id === note)['x-replies'][0]['x-attachments'],
    [{ ...video, name: 'abc.mp4' }]);
  assert.equal((await bind('second-video', [video])).status, 200);

  const full = await request(url);
  assert.equal(full.status, 200);
  assert.deepEqual(full.bytes, mp4);
  assert.equal(full.headers['cache-control'], 'private, no-store');
  assert.equal(full.headers['x-content-type-options'], 'nosniff');
  assert.equal(full.headers['content-type'], 'video/mp4');
  const partial = await request(url, { headers: { Range: 'bytes=0-15' } });
  assert.equal(partial.status, 206);
  assert.equal(partial.headers['accept-ranges'], 'bytes');
  assert.equal(partial.headers['content-range'], 'bytes 0-15/' + mp4.length);
  assert.deepEqual(partial.bytes, mp4.subarray(0, 16));
  const head = await request(url, { method: 'HEAD', headers: { Range: 'bytes=-5' } });
  assert.equal(head.status, 206);
  assert.equal(head.headers['content-length'], '5');
  assert.equal(head.bytes.length, 0);
  for (const Range of ['bytes=999-', 'bytes=9-0', 'bytes=-0', 'bytes=-', 'bytes=0-1,3-4', 'nonsense']) {
    const invalid = await request(url, { headers: { Range } });
    assert.equal(invalid.status, 416);
    assert.equal(invalid.headers['content-range'], 'bytes */' + mp4.length);
  }
  assert.equal((await request(url, { headers: { Host: 'localhost' } })).status, 421);

  const orphan = randomUUID(), recent = randomUUID();
  assert.equal((await upload(mp4, {}, orphan)).status, 200);
  assert.equal((await upload(mp4, {}, recent)).status, 200);
  const orphanFile = path.join(dir, orphan + '.mp4');
  const temp = path.join(dir, orphan + '.mp4.' + randomUUID() + '.tmp');
  await writeFile(temp, mp4);
  await Promise.all([utimes(orphanFile, 1, 1), utimes(temp, 1, 1)]);
  assert.equal((await patchNote({ op: 'deleteReply', id: note, replyId: 'first-video' })).status, 200);
  assert.deepEqual((await readdir(dir)).sort(), [id + '.mp4', recent + '.mp4'].sort());
  assert.equal((await request(url)).status, 200);
  assert.equal((await patchNote({ op: 'deleteReply', id: note, replyId: 'second-video' })).status, 200);
  assert.deepEqual((await readdir(dir)).sort(), [id + '.mp4', recent + '.mp4'].sort());
  assert.equal((await request(url)).status, 404);

  assert.equal((await bind('third-video', [{ ...video, id: recent }])).status, 200);
  assert.equal((await patchNote({ op: 'delete', id: note })).status, 200);
  assert.equal((await request('/api/annotations/media?action=cleanup', { method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/json' }, body: JSON.stringify({ targetIds: [id, recent], protectedIds: [] }) })).status, 200);
  assert.deepEqual([await readdir(dir), await readdir(canvas)], [[], projectFiles]);
});

test('[业务] context 字段支持部分合并、null 删除及横竖屏与状态栏色校验', async t => {
  const { get, send, file } = await fixture(t);
  const { etags } = await get();
  const raw = await readFile(file('canvas'), 'utf8');
  for (const bad of ['landscape', { statusBarColor: 'red' }, { orientation: 1 }, { safeArea: { top: -1 } }]) {
    const res = await send('canvas', etags.canvas, { scene, changes: { context: bad } });
    assert.equal(res.status, 422, JSON.stringify(bad));
  }
  assert.equal(await readFile(file('canvas'), 'utf8'), raw);

  const firstPatch = await send('canvas', etags.canvas, {
    scene,
    changes: { context: { orientation: 'landscape', statusBarColor: '#1A2B3C', safeArea: { top: 0, right: 47 } } },
  });
  assert.equal(firstPatch.status, 200);
  const s1 = firstPatch.body.data.scenes.find(item => item.id === scene);
  assert.equal(s1.context.orientation, 'landscape');
  assert.equal(s1.context.statusBarColor, '#1A2B3C');
  assert.deepEqual(s1.context.safeArea, { top: 0, bottom: 16, right: 47 });

  const delPatch = await send('canvas', firstPatch.body.etag, {
    scene,
    changes: { context: { statusBarColor: null, safeArea: { right: null, top: null, bottom: null } } },
  });
  assert.equal(delPatch.status, 200);
  const s2 = delPatch.body.data.scenes.find(item => item.id === scene);
  assert.equal(s2.context.orientation, 'landscape');
  assert.equal(s2.context.statusBarColor, undefined);
  assert.equal(s2.context.safeArea, undefined);

  for (const bad of [
    { navigation: 'drawer' },
    { safeAreaMode: 'page' },
    { tabBar: { items: [{ id: 'a', label: 'A', icon: 'User' }] } },
    { tabBar: { items: [{ id: 'a', label: '', icon: 'User' }, { id: 'b', label: 'B', icon: 'User' }] } },
  ]) {
    const res = await send('canvas', delPatch.body.etag, { scene, changes: { context: bad } });
    assert.equal(res.status, 422, JSON.stringify(bad));
  }

  const tabPatch = await send('canvas', delPatch.body.etag, {
    scene,
    changes: {
      context: {
        host: 'app-ios', navigation: 'stack', safeAreaMode: 'inset',
        tabBar: {
          active: 'home',
          items: [
            { id: 'home', label: '首页', icon: 'LayoutGrid', path: '/home' },
            { id: 'me', label: '我的', icon: 'User' },
          ],
        },
      },
    },
  });
  assert.equal(tabPatch.status, 200);
  const s3 = tabPatch.body.data.scenes.find(item => item.id === scene);
  assert.equal(s3.context.host, 'app-ios');
  assert.equal(s3.context.navigation, 'stack');
  assert.equal(s3.context.safeAreaMode, 'inset');
  assert.equal(s3.context.tabBar.items.length, 2);

  const clearTabPatch = await send('canvas', tabPatch.body.etag, {
    scene,
    changes: { context: { tabBar: null, navigation: null, safeAreaMode: null } },
  });
  assert.equal(clearTabPatch.status, 200);
  const s4 = clearTabPatch.body.data.scenes.find(item => item.id === scene);
  assert.equal(s4.context.tabBar, undefined);
  assert.equal(s4.context.navigation, undefined);
  assert.equal(s4.context.safeAreaMode, undefined);
});

test('[业务] canvas.defaults 支持设置全局默认设备与方向，并可与单板跟随恢复原子提交', async t => {
  const { get, send } = await fixture(t);
  const { etags } = await get();

  for (const bad of [
    { defaults: { orientation: 'sideways' } },
    { defaults: { device: { w: 0, h: 800 } } },
    { defaults: { unknown: true } },
    { defaults: { device: 'iphone-14' }, changes: { title: 'x' } },
  ]) {
    const res = await send('canvas', etags.canvas, bad);
    assert.equal(res.status, 422, JSON.stringify(bad));
  }

  // 仅更新 defaults，保留原有 defaults.theme
  const d1 = await send('canvas', etags.canvas, {
    defaults: { device: 'iphone-16-pro', orientation: 'landscape' },
  });
  assert.equal(d1.status, 200);
  assert.deepEqual(d1.body.data.defaults, { device: 'iphone-16-pro', theme: 'light', orientation: 'landscape' });

  // 原子设置 defaults 并清除当前画板独立覆盖使其恢复跟随
  const d2 = await send('canvas', d1.body.etag, {
    defaults: { device: { w: 480, h: 960 }, orientation: null },
    scene,
    changes: { device: null, context: { orientation: null } },
  });
  assert.equal(d2.status, 200);
  assert.deepEqual(d2.body.data.defaults, { device: { w: 480, h: 960 }, theme: 'light' });
  const updatedScene = d2.body.data.scenes.find(item => item.id === scene);
  assert.equal(updatedScene.device, undefined);
  assert.equal(updatedScene.context.orientation, undefined);

  // 清空 defaults.device 后保留原有 defaults.theme
  const d3 = await send('canvas', d2.body.etag, {
    defaults: { device: null },
  });
  assert.equal(d3.status, 200);
  assert.deepEqual(d3.body.data.defaults, { theme: 'light' });
});

test('[业务] canvas 支持批量更新画板设备、批量删除画板及连线并完整恢复原始顺序', async t => {
  const { get, send, file } = await fixture(t);
  const initial = await get();
  const initialRaw = await readFile(file('canvas'), 'utf8');
  const firstTwo = initial.canvas.scenes.slice(0, 2).map(item => item.id);
  assert.equal(firstTwo.length, 2);

  // 批量修改不允许重复场景或不存在目标，校验失败保持原文件不变
  for (const bad of [
    { scenes: [] },
    { scenes: [{ scene: firstTwo[0], changes: { device: 'tablet' } }, { scene: firstTwo[0], changes: { device: 'desktop' } }] },
    { scenes: [{ scene: firstTwo[0], changes: { device: 'tablet' } }, { scene: 'missing-board', changes: { device: 'desktop' } }] },
    { op: 'deleteScenes', ids: ['missing-board'] },
    { op: 'deleteScenes', ids: [] },
    { op: 'unknown' },
  ]) {
    const res = await send('canvas', initial.etags.canvas, bad);
    assert.equal(res.status, 422, JSON.stringify(bad));
  }
  assert.equal(await readFile(file('canvas'), 'utf8'), initialRaw);

  // 批量更新多个画板设备
  const batchUpdate = await send('canvas', initial.etags.canvas, {
    scenes: firstTwo.map(id => ({ scene: id, changes: { device: 'ipad-air-11' } })),
  });
  assert.equal(batchUpdate.status, 200);
  for (const id of firstTwo) {
    assert.equal(batchUpdate.body.data.scenes.find(item => item.id === id).device, 'ipad-air-11');
  }

  // 批量删除前记录带索引的原始场景与关联连线
  const snapshotBeforeDelete = batchUpdate.body.data;
  const deletedSet = new Set(firstTwo);
  const removedScenes = snapshotBeforeDelete.scenes
    .map((item, index) => ({ item, index }))
    .filter(({ item }) => deletedSet.has(item.id));
  const removedLinks = (snapshotBeforeDelete.links ?? [])
    .map((item, index) => ({ item, index }))
    .filter(({ item }) => deletedSet.has(item.from) || deletedSet.has(item.to));
  assert.ok(removedLinks.length > 0, '测试示例应包含关联连线以便验证连带清理与恢复');

  const afterDelete = await send('canvas', batchUpdate.body.etag, {
    op: 'deleteScenes',
    ids: firstTwo,
  });
  assert.equal(afterDelete.status, 200);
  assert.equal(afterDelete.body.data.scenes.some(item => deletedSet.has(item.id)), false);
  assert.equal((afterDelete.body.data.links ?? []).some(link => deletedSet.has(link.from) || deletedSet.has(link.to)), false);

  // 重复恢复已存在的目标或非法格式应拒绝
  const remainingId = afterDelete.body.data.scenes[0].id;
  const dupRestore = await send('canvas', afterDelete.body.etag, {
    op: 'restoreScenes',
    scenes: [{ item: { id: remainingId, title: 'dup', source: { kind: 'placeholder' } }, index: 0 }],
  });
  assert.equal(dupRestore.status, 422);

  // 恢复被删除的场景与关联连线（保持原始位置顺序）
  const afterRestore = await send('canvas', afterDelete.body.etag, {
    op: 'restoreScenes',
    scenes: removedScenes,
    links: removedLinks,
  });
  assert.equal(afterRestore.status, 200);
  assert.deepEqual(afterRestore.body.data.scenes.map(item => item.id), snapshotBeforeDelete.scenes.map(item => item.id));
  assert.deepEqual(afterRestore.body.data.links.map(item => item.id), snapshotBeforeDelete.links.map(item => item.id));
});

test('画板 PATCH 支持自定义圆角（含 0 与 null 恢复默认），负数或非数字拒绝', async t => {
  const { get, send } = await fixture(t);
  const res0 = await send('canvas', (await get()).etags.canvas, { scene, changes: { radius: 0 } });
  assert.equal(res0.status, 200);
  assert.equal(res0.body.data.scenes.find(item => item.id === scene).radius, 0);

  const resReset = await send('canvas', res0.body.etag, { scene, changes: { radius: null } });
  assert.equal(resReset.status, 200);
  assert.equal(Object.hasOwn(resReset.body.data.scenes.find(item => item.id === scene), 'radius'), false);

  const badNeg = await send('canvas', resReset.body.etag, { scene, changes: { radius: -4 } });
  assert.equal(badNeg.status, 422);

  const badStr = await send('canvas', resReset.body.etag, { scene, changes: { radius: '10px' } });
  assert.equal(badStr.status, 422);
});

test('[业务] 连线 PATCH 支持 label/labelPosition 编辑、清空与 deleteLinks/restoreLinks 闭环', async t => {
  const { get, send } = await fixture(t);
  const initial = await get();
  const link = initial.canvas.links[0];
  assert.ok(link?.id, '示例应包含连线');

  const updated = await send('canvas', initial.etags.canvas, {
    link: link.id,
    changes: { label: '确认下单', labelPosition: 0.25 },
  });
  assert.equal(updated.status, 200);
  const afterUpdate = updated.body.data.links.find(item => item.id === link.id);
  assert.equal(afterUpdate.label, '确认下单');
  assert.equal(afterUpdate.labelPosition, 0.25);

  const badPos = await send('canvas', updated.body.etag, {
    link: link.id,
    changes: { labelPosition: 1.5 },
  });
  assert.equal(badPos.status, 422);

  const cleared = await send('canvas', updated.body.etag, {
    link: link.id,
    changes: { label: null, labelPosition: null },
  });
  assert.equal(cleared.status, 200);
  const afterClear = cleared.body.data.links.find(item => item.id === link.id);
  assert.equal(Object.hasOwn(afterClear, 'label'), false);
  assert.equal(Object.hasOwn(afterClear, 'labelPosition'), false);

  const linkIndex = cleared.body.data.links.findIndex(item => item.id === link.id);
  const removed = await send('canvas', cleared.body.etag, {
    op: 'deleteLinks',
    ids: [link.id],
  });
  assert.equal(removed.status, 200);
  assert.equal(removed.body.data.links.some(item => item.id === link.id), false);

  const restored = await send('canvas', removed.body.etag, {
    op: 'restoreLinks',
    links: [{ index: linkIndex, item: afterClear }],
  });
  assert.equal(restored.status, 200);
  assert.equal(restored.body.data.links[linkIndex].id, link.id);
});

test('[业务] 画布 PATCH 支持 addScene（含原子附带锚点连线）与 addLink，并校验 ID 唯一与端点合法性', async t => {
  const { get, send } = await fixture(t);
  const initial = await get();
  const baseScene = initial.canvas.scenes.find(item => item.id === scene);
  assert.ok(baseScene, '示例应包含基础画板');

  // 1. 原子新增画板并从当前画板元素建立锚点连线
  const added = await send('canvas', initial.etags.canvas, {
    op: 'addScene',
    scene: {
      id: 'expanded-detail',
      title: '商品详情',
      source: { ...baseScene.source, path: '/detail?id=9' },
      device: baseScene.device,
    },
    link: {
      id: 'link-expanded-detail',
      from: scene,
      to: 'expanded-detail',
      label: '查看详情',
      anchor: { selector: '#go-detail', text: '查看详情' },
    },
  });
  assert.equal(added.status, 200);
  assert.ok(added.body.data.scenes.some(item => item.id === 'expanded-detail'));
  const createdLink = added.body.data.links.find(item => item.id === 'link-expanded-detail');
  assert.equal(createdLink?.from, scene);
  assert.equal(createdLink?.to, 'expanded-detail');
  assert.equal(createdLink?.anchor?.selector, '#go-detail');

  // 2. 单独新增锚点连线（addLink）
  const linked = await send('canvas', added.body.etag, {
    op: 'addLink',
    link: {
      id: 'link-back-home',
      from: 'expanded-detail',
      to: scene,
      anchor: { selector: '#back-home', point: { x: 0.2, y: 0.1 } },
    },
  });
  assert.equal(linked.status, 200);
  assert.ok(linked.body.data.links.some(item => item.id === 'link-back-home'));

  // 3. 拒绝重复 ID、自连、缺失端点与非法协议 URL
  const dupScene = await send('canvas', linked.body.etag, {
    op: 'addScene',
    scene: { id: 'expanded-detail', title: '重复', source: { ...baseScene.source, path: '/x' } },
  });
  assert.equal(dupScene.status, 422);

  const selfLink = await send('canvas', linked.body.etag, {
    op: 'addLink',
    link: { id: 'link-self', from: scene, to: scene },
  });
  assert.equal(selfLink.status, 422);

  const missingTo = await send('canvas', linked.body.etag, {
    op: 'addLink',
    link: { id: 'link-dangling', from: scene, to: 'nonexistent-board' },
  });
  assert.equal(missingTo.status, 422);

  const unsafeSource = await send('canvas', linked.body.etag, {
    op: 'addScene',
    scene: { id: 'unsafe-board', title: '危险', source: { kind: 'url', url: 'javascript:alert(1)' } },
  });
  assert.equal(unsafeSource.status, 422);

  const doubleSlashPath = await send('canvas', linked.body.etag, {
    op: 'addScene',
    scene: { id: 'slash-board', title: '混淆', source: { ...baseScene.source, path: '//evil.com/x' } },
  });
  assert.equal(doubleSlashPath.status, 422);

  const backslashPath = await send('canvas', linked.body.etag, {
    op: 'addScene',
    scene: { id: 'bslash-board', title: '混淆', source: { ...baseScene.source, path: '/\\evil.com' } },
  });
  assert.equal(backslashPath.status, 422);
});
