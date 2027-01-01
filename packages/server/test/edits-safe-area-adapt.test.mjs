import assert from 'node:assert/strict';
import http from 'node:http';
import { cp, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { start } from '../src/server.mjs';

const example = new URL('./fixtures/schema-v0/canvas/', import.meta.url);
const scene = 'review-order';

test('[业务] edits：context.safeAreaAdapt 校验 422 拦截、合法写入与 null 清除', async t => {
  const temp = await mkdtemp(path.join(tmpdir(), 'miyoo-server-adapt-'));
  const project = path.join(temp, 'project');
  const runtime = path.join(temp, 'home');
  await cp(example, path.join(project, 'canvas'), { recursive: true });
  const app = await start({ project, port: 0, miyooHome: runtime });
  t.after(async () => {
    app.server.closeAllConnections();
    await app.close();
    await rm(temp, { recursive: true, force: true });
  });
  const { address, port } = app.server.address();
  const host = new URL(app.origin).host;
  const req = (method, url, headers = {}, body = undefined) => new Promise((resolve, reject) => {
    const r = http.request({ host: address, port, path: '/' + app.slug + url, method, headers: { Host: host, Origin: app.origin, ...(method !== 'GET' ? { 'X-Miyoo-Control-Token': app.controlToken } : {}), ...headers } }, res => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(Buffer.concat(chunks).toString()) }));
    });
    r.on('error', reject);
    if (body) r.end(body);
    else r.end();
  });

  const initial = await req('GET', '/api/canvas');
  let etag = initial.body.etag ?? initial.body.etags?.canvas;

  for (const bad of [
    { css: '@import "evil.css";' },
    { css: '.a { background: url(https://evil.example/x.png); }' },
    { rules: [{ selector: '.a{bad}', edge: 'top', mode: 'padding' }] },
    { rules: [{ selector: '.a', edge: 'top', mode: 'invalid' }] },
  ]) {
    const payload = JSON.stringify({ scene, changes: { context: { safeAreaAdapt: bad } } });
    const res = await req('PATCH', '/api/canvas', { 'Content-Type': 'application/json', 'If-Match': `"${etag}"` }, payload);
    assert.equal(res.status, 422, JSON.stringify(bad));
  }

  const okPayload = JSON.stringify({
    scene,
    changes: {
      context: {
        safeAreaMode: 'cover',
        safeAreaAdapt: { rules: [{ selector: '.nav', edge: 'top', mode: 'padding', base: 8 }] },
      },
    },
  });
  const okRes = await req('PATCH', '/api/canvas', { 'Content-Type': 'application/json', 'If-Match': `"${etag}"` }, okPayload);
  assert.equal(okRes.status, 200);
  etag = okRes.body.etag;
  const s1 = okRes.body.data.scenes.find(item => item.id === scene);
  assert.deepEqual(s1.context.safeAreaAdapt, { rules: [{ selector: '.nav', edge: 'top', mode: 'padding', base: 8 }] });

  const clearRes = await req('PATCH', '/api/canvas', { 'Content-Type': 'application/json', 'If-Match': `"${etag}"` }, JSON.stringify({ scene, changes: { context: { safeAreaAdapt: null } } }));
  assert.equal(clearRes.status, 200);
  const s2 = clearRes.body.data.scenes.find(item => item.id === scene);
  assert.equal(s2.context.safeAreaAdapt, undefined);
});
