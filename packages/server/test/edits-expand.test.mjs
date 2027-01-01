import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { start } from '../src/server.mjs';
import { fetchPageToken } from './helpers/fetch-page-token.mjs';

async function setupServer(t) {
  const dir = await mkdtemp(path.join(tmpdir(), 'miyoo-edits-expand-'));
  const project = path.join(dir, 'project');
  const runtime = path.join(dir, 'home');
  const canvasDir = path.join(project, 'canvas');
  await Promise.all([mkdir(canvasDir, { recursive: true }), mkdir(runtime, { recursive: true })]);
  const canvas = {
    schema: 'miyoo/0',
    groups: [{ id: 'flow-main', title: '主流程', kind: 'flow' }],
    scenes: [
      {
        id: 'review-order',
        parent: 'flow-main',
        title: '订单页',
        source: { kind: 'url', url: 'http://127.0.0.1:4100/review' },
        device: 'iphone-16-pro',
      },
    ],
    links: [],
  };
  await Promise.all([
    writeFile(path.join(canvasDir, 'canvas.json'), JSON.stringify(canvas, null, 2) + '\n'),
    writeFile(path.join(canvasDir, 'layout.json'), JSON.stringify({ schema: 'miyoo/0', nodes: {} }, null, 2) + '\n'),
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
        res.on('error', reject);
      });
      req.on('error', reject);
      if (payload) req.write(payload);
      req.end();
    });
  }

  const get = async () => {
    const res = await request('/api/canvas');
    assert.equal(res.status, 200);
    return res.body;
  };
  const send = (etag, body) => request('/api/canvas', {
    method: 'PATCH',
    headers: { 'If-Match': `"${etag}"` },
    body,
  });
  return { get, send };
}

test('[业务] addScene 支持 placeholder 占位画板与 x-agent-status，拒绝非法状态与混带 url/service/path', async t => {
  const { get, send } = await setupServer(t);
  const initial = await get();
  const baseScene = initial.canvas.scenes[0];

  const placeholderAdded = await send(initial.etags.canvas, {
    op: 'addScene',
    scene: {
      id: 'placeholder-next',
      title: '新页面',
      source: { kind: 'placeholder', reason: 'AI 正在生成新页面…' },
      'x-agent-status': 'building',
      device: baseScene.device,
    },
    link: {
      id: 'link-placeholder-next',
      from: baseScene.id,
      to: 'placeholder-next',
      label: '去新页面',
      anchor: { selector: '#next-btn', text: '去新页面', route: '/review' },
    },
  });
  assert.equal(placeholderAdded.status, 200);
  const createdPlaceholder = placeholderAdded.body.data.scenes.find(item => item.id === 'placeholder-next');
  assert.deepEqual(createdPlaceholder?.source, { kind: 'placeholder', reason: 'AI 正在生成新页面…' });
  assert.equal(createdPlaceholder?.['x-agent-status'], 'building');

  const placeholderReady = await send(placeholderAdded.body.etag, {
    op: 'addScene',
    scene: { id: 'placeholder-ready', title: '就绪占位', source: { kind: 'placeholder' }, 'x-agent-status': 'ready' },
  });
  assert.equal(placeholderReady.status, 200);

  const placeholderInterrupted = await send(placeholderReady.body.etag, {
    op: 'addScene',
    scene: { id: 'placeholder-paused', title: '中断占位', source: { kind: 'placeholder' }, 'x-agent-status': 'interrupted' },
  });
  assert.equal(placeholderInterrupted.status, 200);

  const frameAdded = await send(placeholderInterrupted.body.etag, {
    op: 'addScene',
    scene: {
      id: 'frame-manual-1',
      title: 'Frame 1',
      device: 'iphone-se',
      source: { kind: 'frame', frameId: 'frame-manual-1', path: 'frames/frame-manual-1.html', origin: 'manual' },
    },
  });
  assert.equal(frameAdded.status, 200);

  for (const invalidScene of [
    { id: 'bad-status', title: '非法状态', source: { kind: 'placeholder' }, 'x-agent-status': 'unknown' },
    { id: 'null-status', title: '空状态', source: { kind: 'placeholder' }, 'x-agent-status': null },
    { id: 'mix-url', title: '混带 url', source: { kind: 'placeholder', url: 'http://127.0.0.1:4100/x' } },
    { id: 'mix-service', title: '混带 service', source: { kind: 'placeholder', service: 'shop' } },
    { id: 'mix-path', title: '混带 path', source: { kind: 'placeholder', path: '/x' } },
    { id: 'bad-reason', title: '非法 reason', source: { kind: 'placeholder', reason: 123 } },
    { id: 'bad-frame-id', title: '非法 frameId', source: { kind: 'frame', frameId: '../escape', path: 'frames/../escape.html' } },
    { id: 'bad-frame-path', title: '路径不匹配', source: { kind: 'frame', frameId: 'frame-ok1', path: 'frames/frame-other.html' } },
    { id: 'blocked-miniapp', title: '未开放 miniapp', source: { kind: 'miniapp', entryPath: '/pages/index' } },
    { id: 'blocked-native', title: '未开放 native-app', source: { kind: 'native-app', platform: 'ios', bundleId: 'com.demo.app' } },
    { id: 'blocked-image', title: '未开放 image', source: { kind: 'image', src: 'assets/demo.png' } },
  ]) {
    const res = await send(frameAdded.body.etag, { op: 'addScene', scene: invalidScene });
    assert.equal(res.status, 422, `应拒绝 ${invalidScene.id}`);
  }
});
