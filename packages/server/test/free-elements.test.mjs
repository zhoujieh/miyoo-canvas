import assert from 'node:assert/strict';
import http from 'node:http';
import { existsSync } from 'node:fs';
import { cp, mkdtemp, readFile, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { start } from '../src/server.mjs';
import { fetchPageToken } from './helpers/fetch-page-token.mjs';

const example = new URL('./fixtures/schema-v0/canvas/', import.meta.url);
const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x00]);
const jpegBytes = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]);
const gifBytes = Buffer.from('GIF89a\x01\x00\x01\x00', 'latin1');
const webpBytes = Buffer.from('RIFF\x10\x00\x00\x00WEBP', 'latin1');

async function fixture(t) {
  const temp = await mkdtemp(path.join(tmpdir(), 'miyoo-server-el-'));
  const project = path.join(temp, 'project');
  const runtime = path.join(temp, 'home');
  const canvas = path.join(project, 'canvas');
  await cp(example, canvas, { recursive: true });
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
    await rm(temp, { recursive: true, force: true });
  });

  const pageToken = await fetchPageToken(app.origin, app.slug);
  function request(url, { method = 'GET', headers = {}, body } = {}) {
    return new Promise((resolve, reject) => {
      const req = http.request({
        host: address,
        port,
        path: '/' + app.slug + url,
        method,
        headers: {
          Host: new URL(app.origin).host,
          ...(method !== 'GET' && method !== 'HEAD' ? { 'Sec-Fetch-Site': 'same-origin', 'X-Miyoo-Page-Token': pageToken } : {}),
          ...headers,
        },
      }, res => {
        const chunks = [];
        res.on('data', chunk => chunks.push(chunk));
        res.on('end', () => {
          const buf = Buffer.concat(chunks);
          const text = buf.toString('utf8');
          let jsonBody = null;
          try { jsonBody = JSON.parse(text); } catch { /* non-json */ }
          resolve({ status: res.statusCode, headers: res.headers, body: jsonBody, buffer: buf });
        });
      });
      req.on('error', reject);
      if (body !== undefined) req.write(body);
      req.end();
    });
  }

  return { app, canvas, request };
}

test('[业务] POST /api/assets 写入项目 canvas/assets/ 并可通过 /assets/ 读取，拒绝非法请求', async t => {
  const { app, canvas, request } = await fixture(t);

  const badOrigin = await request('/api/assets', {
    method: 'POST',
    headers: { Origin: 'http://evil.example', 'Content-Type': 'image/png' },
    body: pngBytes,
  });
  assert.equal(badOrigin.status, 403);

  const badMime = await request('/api/assets', {
    method: 'POST',
    headers: { Origin: app.origin, 'Content-Type': 'text/plain' },
    body: 'hello',
  });
  assert.equal(badMime.status, 415);

  const badMagic = await request('/api/assets', {
    method: 'POST',
    headers: { Origin: app.origin, 'Content-Type': 'image/png' },
    body: Buffer.from('not-a-png'),
  });
  assert.equal(badMagic.status, 422);

  const ok = await request('/api/assets', {
    method: 'POST',
    headers: { Origin: app.origin, 'Content-Type': 'image/png' },
    body: pngBytes,
  });
  assert.equal(ok.status, 201);
  assert.match(ok.body.src, /^assets\/pasted-[a-f0-9-]+\.png$/);

  const diskBytes = await readFile(path.join(canvas, ok.body.src));
  assert.deepEqual(diskBytes, pngBytes);

  const served = await request('/' + ok.body.src);
  assert.equal(served.status, 200);
  assert.equal(served.headers['content-type'], 'image/png');
  assert.deepEqual(served.buffer, pngBytes);

  const headRes = await request('/' + ok.body.src, { method: 'HEAD' });
  assert.equal(headRes.status, 200);
  assert.equal(headRes.headers['content-type'], 'image/png');
  assert.equal(headRes.buffer.length, 0);
});

test('[持久化] PATCH /api/canvas 支持自由元素 addElement / updateElement / deleteElements / restoreElements 持久化', async t => {
  const { app, request } = await fixture(t);
  const initial = await request('/api/canvas');
  assert.equal(initial.status, 200);
  let canvasEtag = initial.body.etags.canvas;

  const addRes = await request('/api/canvas', {
    method: 'PATCH',
    headers: {
      Origin: app.origin,
      'Content-Type': 'application/json',
      'If-Match': `"${canvasEtag}"`,
    },
    body: JSON.stringify({
      op: 'addElement',
      element: { id: 'txt-demo1', kind: 'text', text: '初始备注' },
    }),
  });
  assert.equal(addRes.status, 200);
  assert.equal(addRes.body.data.elements.length, 1);
  canvasEtag = addRes.body.etag;

  const updateRes = await request('/api/canvas', {
    method: 'PATCH',
    headers: {
      Origin: app.origin,
      'Content-Type': 'application/json',
      'If-Match': `"${canvasEtag}"`,
    },
    body: JSON.stringify({
      op: 'updateElement',
      id: 'txt-demo1',
      changes: { text: '修改后备注' },
    }),
  });
  assert.equal(updateRes.status, 200);
  assert.equal(updateRes.body.data.elements[0].text, '修改后备注');
  canvasEtag = updateRes.body.etag;

  const delRes = await request('/api/canvas', {
    method: 'PATCH',
    headers: {
      Origin: app.origin,
      'Content-Type': 'application/json',
      'If-Match': `"${canvasEtag}"`,
    },
    body: JSON.stringify({ op: 'deleteElements', ids: ['txt-demo1'] }),
  });
  assert.equal(delRes.status, 200);
  assert.equal(delRes.body.data.elements.length, 0);
  canvasEtag = delRes.body.etag;

  const restoreRes = await request('/api/canvas', {
    method: 'PATCH',
    headers: {
      Origin: app.origin,
      'Content-Type': 'application/json',
      'If-Match': `"${canvasEtag}"`,
    },
    body: JSON.stringify({
      op: 'restoreElements',
      elements: [{ index: 0, item: { id: 'txt-demo1', kind: 'text', text: '修改后备注' } }],
    }),
  });
  assert.equal(restoreRes.status, 200);
  assert.equal(restoreRes.body.data.elements[0].text, '修改后备注');
});

test('[业务] POST /api/assets 校验安全边界、JPEG/GIF/WebP 成功及大小/符号链接/SVG 拦截', async t => {
  const { app, canvas, request } = await fixture(t);

  const missingOrigin = await request('/api/assets', {
    method: 'POST',
    headers: { 'Content-Type': 'image/png' },
    body: pngBytes,
  });
  assert.equal(missingOrigin.status, 403);

  const crossSite = await request('/api/assets', {
    method: 'POST',
    headers: { Origin: app.origin, 'Sec-Fetch-Site': 'cross-site', 'Content-Type': 'image/png' },
    body: pngBytes,
  });
  assert.equal(crossSite.status, 403);

  const svgReject = await request('/api/assets', {
    method: 'POST',
    headers: { Origin: app.origin, 'Content-Type': 'image/svg+xml' },
    body: Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>'),
  });
  assert.equal(svgReject.status, 415);

  const tooBig = await request('/api/assets', {
    method: 'POST',
    headers: { Origin: app.origin, 'Content-Type': 'image/png' },
    body: Buffer.alloc(10 * 1024 * 1024 + 1),
  });
  assert.equal(tooBig.status, 413);

  for (const [mime, bytes, ext] of [
    ['image/jpeg', jpegBytes, 'jpg'],
    ['image/gif', gifBytes, 'gif'],
    ['image/webp', webpBytes, 'webp'],
  ]) {
    const res = await request('/api/assets', {
      method: 'POST',
      headers: { Origin: app.origin, 'Content-Type': mime },
      body: bytes,
    });
    assert.equal(res.status, 201, `${mime} 应上传成功`);
    assert.match(res.body.src, new RegExp(`^assets/pasted-[a-f0-9-]+\\.${ext}$`));
  }

  const assetsPath = path.join(canvas, 'assets');
  await rm(assetsPath, { recursive: true, force: true });
  await symlink('/tmp', assetsPath);
  const symlinkRes = await request('/api/assets', {
    method: 'POST',
    headers: { Origin: app.origin, 'Content-Type': 'image/png' },
    body: pngBytes,
  });
  assert.ok(symlinkRes.status >= 400 && symlinkRes.status < 500, 'assets 为符号链接时应拒绝写入');
});

test('[业务] PATCH 校验自由元素负例、updateElement text:null 拦截、layout w/h 及原子 deleteMixed', async t => {
  const { app, request } = await fixture(t);
  const initial = await request('/api/canvas');
  let canvasEtag = initial.body.etags.canvas;
  const layoutEtag = initial.body.etags.layout;

  const patch = (url, body, etag) => request(url, {
    method: 'PATCH',
    headers: { Origin: app.origin, 'Content-Type': 'application/json', 'If-Match': `"${etag}"` },
    body: JSON.stringify(body),
  });

  assert.equal((await patch('/api/canvas', { op: 'addElement', element: { id: 'el-k', kind: 'shape' } }, canvasEtag)).status, 422);
  assert.equal((await patch('/api/canvas', { op: 'addElement', element: { id: 'el-f', kind: 'text', text: 'a', fontSize: 4 } }, canvasEtag)).status, 422);
  assert.equal((await patch('/api/canvas', { op: 'addElement', element: { id: 'el-nw', kind: 'image', src: 'assets/a.png', naturalWidth: -5 } }, canvasEtag)).status, 422);
  assert.equal((await patch('/api/canvas', { op: 'addElement', element: { id: 'el-long', kind: 'text', text: 'x'.repeat(20001) } }, canvasEtag)).status, 422);
  assert.equal((await patch('/api/layout', { nodes: { 'el-x': { x: 0, y: 0, w: 0, h: -1 } } }, layoutEtag)).status, 422);

  const added = await patch('/api/canvas', { op: 'addElement', element: { id: 'el-t1', kind: 'text', text: 'hi' } }, canvasEtag);
  assert.equal(added.status, 200);
  canvasEtag = added.body.etag;

  assert.equal((await patch('/api/canvas', { op: 'updateElement', id: 'el-t1', changes: { text: null } }, canvasEtag)).status, 422);
  assert.equal((await patch('/api/canvas', { op: 'updateElement', id: 'el-t1', changes: { text: 'x'.repeat(20001) } }, canvasEtag)).status, 422);

  const existingSceneId = initial.body.canvas.scenes[0].id;
  const partialFail = await patch('/api/canvas', {
    op: 'deleteMixed',
    sceneIds: [existingSceneId],
    elementIds: ['missing-el'],
  }, canvasEtag);
  assert.equal(partialFail.status, 422);
  const afterFail = await request('/api/canvas');
  assert.ok(afterFail.body.canvas.scenes.some(s => s.id === existingSceneId), '失败不得删除画板');
  assert.equal(afterFail.body.canvas.elements.length, 1, '失败不得删除元素');
});

test('[撤销] POST /api/assets/cleanup 清理无引用孤儿图片，同时保护画布仍在引用或处于撤销栈中的图片', async t => {
  const { app, canvas, request } = await fixture(t);

  const up1 = await request('/api/assets', {
    method: 'POST',
    headers: { Origin: app.origin, 'Content-Type': 'image/png' },
    body: pngBytes,
  });
  const up2 = await request('/api/assets', {
    method: 'POST',
    headers: { Origin: app.origin, 'Content-Type': 'image/png' },
    body: pngBytes,
  });
  assert.equal(up1.status, 201);
  assert.equal(up2.status, 201);

  const initial = await request('/api/canvas');
  let canvasEtag = initial.body.etags.canvas;

  // up1 添加到画布并保持引用
  const add1 = await request('/api/canvas', {
    method: 'PATCH',
    headers: { Origin: app.origin, 'Content-Type': 'application/json', 'If-Match': `"${canvasEtag}"` },
    body: JSON.stringify({
      op: 'addElement',
      element: { id: 'img-keep', kind: 'image', src: up1.body.src, naturalWidth: 10, naturalHeight: 10 },
    }),
  });
  assert.equal(add1.status, 200);

  // up2 不在画布中，但仍在撤销栈（protectedSrcs）中：不得清理
  const protectedCleanup = await request('/api/assets/cleanup', {
    method: 'POST',
    headers: { Origin: app.origin, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      targetSrcs: [up1.body.src, up2.body.src, '../canvas.json'],
      protectedSrcs: [up2.body.src],
    }),
  });
  assert.equal(protectedCleanup.status, 200);
  assert.deepEqual(protectedCleanup.body.removed, []);
  assert.equal(existsSync(path.join(canvas, up1.body.src)), true);
  assert.equal(existsSync(path.join(canvas, up2.body.src)), true);

  // up2 移出撤销栈后执行清理：仅删除 up2，保留仍在引用的 up1
  const actualCleanup = await request('/api/assets/cleanup', {
    method: 'POST',
    headers: { Origin: app.origin, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      targetSrcs: [up1.body.src, up2.body.src],
      protectedSrcs: [],
    }),
  });
  assert.equal(actualCleanup.status, 200);
  assert.deepEqual(actualCleanup.body.removed, [up2.body.src]);
  assert.equal(existsSync(path.join(canvas, up1.body.src)), true);
  assert.equal(existsSync(path.join(canvas, up2.body.src)), false);
});
