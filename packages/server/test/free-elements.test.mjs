import assert from 'node:assert/strict';
import http from 'node:http';
import { cp, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { start } from '../src/server.mjs';

const example = new URL('./fixtures/schema-v0/canvas/', import.meta.url);
const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x00]);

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

  function request(url, { method = 'GET', headers = {}, body } = {}) {
    return new Promise((resolve, reject) => {
      const req = http.request({
        host: address,
        port,
        path: '/' + app.slug + url,
        method,
        headers: { Host: new URL(app.origin).host, ...headers },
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

test('POST /api/assets 写入项目 canvas/assets/ 并可通过 /assets/ 读取，拒绝非法请求', async t => {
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
});

test('PATCH /api/canvas 支持自由元素 addElement / updateElement / deleteElements / restoreElements 持久化', async t => {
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
