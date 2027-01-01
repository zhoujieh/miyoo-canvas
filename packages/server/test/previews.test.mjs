import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import http from 'node:http';
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test, mock } from 'node:test';
import { boardSnapshot, createBoardSnapshots } from '../src/domains/proxy-snapshot/board-snapshots.mjs';
import { createPreviewHub, validPreviewId } from '../src/domains/kernel/previews.mjs';
import { frameSources, proxyRuntime } from '../src/domains/proxy-snapshot/proxy.mjs';
import { start } from '../src/server.mjs';

const example = new URL('./fixtures/schema-v0/canvas/', import.meta.url);
const protocolKey = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

function reqJson(app, pathname, { method = 'GET', headers = {}, body, rawPath = false } = {}) {
  const { port } = app.server.address();
  const host = new URL(app.origin).host;
  return new Promise((resolve, reject) => {
    const req = http.request({
      hostname: '127.0.0.1',
      port,
      path: rawPath ? pathname : '/' + app.slug + pathname,
      method,
      headers: {
        Host: host,
        ...(method !== 'GET' && !headers?.Origin && !headers?.['X-Miyoo-Control-Token'] && app.controlToken ? { 'X-Miyoo-Control-Token': app.controlToken } : {}),
        ...headers,
      },
    }, async res => {
      const chunks = [];
      for await (const chunk of res) chunks.push(chunk);
      const text = Buffer.concat(chunks).toString('utf8');
      let json = null;
      try { json = JSON.parse(text); } catch { /* 非 JSON。 */ }
      resolve({ status: res.statusCode, headers: res.headers, json, text });
    });
    req.on('error', reject);
    req.end(body);
  });
}

async function previewStream(app, t) {
  const { port } = app.server.address();
  const host = new URL(app.origin).host;
  const response = await new Promise((resolve, reject) => {
    const req = http.request({ hostname: '127.0.0.1', port, path: '/' + app.slug + '/api/events', headers: { Host: host } }, resolve);
    req.on('error', reject);
    req.end();
  });
  t.after(() => response.destroy());
  const timeout = setTimeout(() => response.destroy(new Error('预览 SSE 超时')), 5000).unref();
  t.after(() => clearTimeout(timeout));
  const iterator = response[Symbol.asyncIterator]();
  let buffer = '';
  return async function nextPreviews() {
    for (;;) {
      while (!buffer.includes('\n\n')) {
        const { value, done } = await iterator.next();
        assert.ok(!done, 'SSE 提前关闭');
        buffer += value;
      }
      const at = buffer.indexOf('\n\n');
      const frame = buffer.slice(0, at);
      buffer = buffer.slice(at + 2);
      if (frame.startsWith('event: previews\n')) {
        return JSON.parse(frame.split('data: ')[1]).previews;
      }
    }
  };
}

test('[业务] createPreviewHub 校验、自动生成 ID、续期、TTL 过期与注销', t => {
  mock.timers.enable({ apis: ['Date', 'setInterval'] });
  t.after(() => mock.timers.reset());

  const updates = [];
  const hub = createPreviewHub(state => updates.push(state.previews), { pruneIntervalMs: 1000 });
  t.after(() => hub.close());

  const routing = proxyRuntime({
    schema: 'miyoo/0',
    id: 'demo',
    services: [
      { id: 'shop-web', origin: 'http://127.0.0.1:5173' },
      { id: 'direct', proxy: false, origin: 'http://127.0.0.1:4321' },
    ],
  }, 'miyoo.localhost:47631');
  const context = { host: 'miyoo.localhost:47631', routing };

  assert.equal(validPreviewId('p23b'), true);
  assert.equal(validPreviewId('a1-b2'), true);
  for (const badId of ['a', 'x'.repeat(31), 'xn--bad', 'a--b', 'Upper', 'a_b', '-lead', 'tail-']) {
    assert.equal(validPreviewId(badId), false, badId);
  }

  // 省略 previewId 自动生成安全 ID，默认 TTL 60s。
  const auto = hub.upsert({
    serviceId: 'shop-web',
    origin: 'http://127.0.0.1:5174',
    agentName: 'Codex',
    label: 'feat-a',
  }, context);
  assert.equal(validPreviewId(auto.previewId), true);
  assert.equal(auto.proxyOrigin, `http://${auto.previewId}.shop-web.demo.miyoo.localhost:47631`);
  assert.equal(auto.expiresAt, 60_000);

  // 非法字段、非回环、未知/直连服务、超范围 TTL 均返回 400。
  for (const bad of [
    { serviceId: 'unknown', origin: 'http://127.0.0.1:5174' },
    { serviceId: 'direct', origin: 'http://127.0.0.1:5174' },
    { serviceId: 'shop-web', origin: 'http://example.com:5174' },
    { serviceId: 'shop-web', origin: 'ftp://127.0.0.1:5174' },
    { serviceId: 'shop-web', origin: 'http://127.0.0.1:5174/path' },
    { serviceId: 'shop-web', origin: 'http://user:pass@127.0.0.1:5174' },
    { serviceId: 'shop-web', origin: 'http://127.0.0.1:5174', previewId: 'xn--evil' },
    { serviceId: 'shop-web', origin: 'http://127.0.0.1:5174', previewId: 'a--b' },
    { serviceId: 'shop-web', origin: 'http://127.0.0.1:5174', ttlMs: 4999 },
    { serviceId: 'shop-web', origin: 'http://127.0.0.1:5174', ttlMs: 300_001 },
    { serviceId: 'shop-web', origin: 'http://127.0.0.1:5174', agentName: '   ' },
    { serviceId: 'shop-web', origin: 'http://127.0.0.1:5174', extra: 1 },
  ]) {
    assert.throws(() => hub.upsert(bad, context), { status: 400 });
  }

  // 支持 localhost 与 [::1] 与 https，并支持显式 ID 心跳续期。
  const p2 = hub.upsert({
    previewId: 'wt-b',
    serviceId: 'shop-web',
    origin: 'http://[::1]:5175',
    agentName: 'Gemini',
    label: 'wt-b',
    ttlMs: 5000,
  }, context);
  assert.equal(p2.proxyOrigin, 'http://wt-b.shop-web.demo.miyoo.localhost:47631');
  mock.timers.tick(3000);
  hub.upsert({
    previewId: 'wt-b',
    serviceId: 'shop-web',
    origin: 'https://localhost:5176',
    agentName: 'Gemini',
    label: 'wt-b',
    ttlMs: 5000,
  }, context);
  mock.timers.tick(3000);
  assert.equal(hub.active().some(item => item.previewId === 'wt-b'), true, '续期后在 t=6000 仍存活');

  // 不再续期后超过 TTL 自动过期下线并广播。
  mock.timers.tick(3000);
  assert.equal(hub.active().some(item => item.previewId === 'wt-b'), false);
  assert.equal(updates.at(-1).some(item => item.previewId === 'wt-b'), false);

  // 主动注销剩余预览。
  assert.equal(hub.remove(auto.previewId), true);
  assert.equal(hub.remove(auto.previewId), false);
  assert.deepEqual(hub.active(), []);
});

test('[代理] 预览 HTTP/SSE、二级子域反代与写策略继承、拒绝回退主预览与快照解析', { timeout: 10000 }, async t => {
  const base = await mkdtemp(path.join(tmpdir(), 'miyoo-previews-'));
  const project = path.join(base, 'project');
  const desc = path.join(project, 'canvas');
  const profileDir = path.join(base, 'profile');
  await Promise.all([cp(example, desc, { recursive: true }), mkdir(profileDir)]);

  const makeUpstream = tag => http.createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    if (req.method === 'POST') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ tag, method: req.method, path: url.pathname, origin: req.headers.origin }));
    }
    if (url.pathname === '/redirect') {
      res.writeHead(302, { Location: '/next?from=' + tag });
      return res.end();
    }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end('<!doctype html><html><head></head><body><h1>' + tag + '</h1><p>' + url.searchParams.get('theme') + '</p></body></html>');
  });

  const mainUpstream = makeUpstream('MAIN');
  const previewUpstream = makeUpstream('PREVIEW-A');
  mainUpstream.on('upgrade', (_req, socket) => socket.destroy());
  previewUpstream.on('upgrade', (req, socket) => {
    const accept = createHash('sha1').update(req.headers['sec-websocket-key'] + protocolKey).digest('base64');
    socket.on('end', () => socket.destroy());
    socket.write('HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Accept: ' + accept + '\r\n\r\n');
    socket.once('data', data => {
      const mask = data.subarray(2, 6);
      const msg = data.subarray(6).map((b, i) => b ^ mask[i % 4]);
      socket.write(Buffer.concat([Buffer.from([0x81, msg.length]), msg]));
    });
  });

  await Promise.all([
    new Promise(resolve => mainUpstream.listen(0, '127.0.0.1', resolve)),
    new Promise(resolve => previewUpstream.listen(0, '127.0.0.1', resolve)),
  ]);
  const mainOrigin = 'http://127.0.0.1:' + mainUpstream.address().port;
  const previewOrigin = 'http://127.0.0.1:' + previewUpstream.address().port;

  const profile = {
    schema: 'miyoo/0',
    id: 'demo',
    slug: 'demo',
    services: [{
      id: 'shop-web',
      origin: mainOrigin,
      themeVia: 'query',
      themeParam: 'theme',
      originAgentCluster: true,
      writes: {
        mode: 'allow',
        allow: [{ method: 'POST', path: '/api/save', match: 'exact' }],
      },
    }],
  };
  await writeFile(path.join(profileDir, 'profile.json'), JSON.stringify(profile));

  const app = await start({ project, profile: profileDir, port: 0 });
  const canvasBefore = await readFile(path.join(desc, 'canvas.json'), 'utf8');
  const profileBefore = await readFile(path.join(profileDir, 'profile.json'), 'utf8');
  t.after(async () => {
    app.server.closeAllConnections();
    mainUpstream.closeAllConnections();
    previewUpstream.closeAllConnections();
    await Promise.all([
      app.close(),
      new Promise(resolve => mainUpstream.close(resolve)),
      new Promise(resolve => previewUpstream.close(resolve)),
    ]);
    await rm(base, { recursive: true, force: true });
  });

  const nextPreviews = await previewStream(app, t);
  assert.deepEqual(await nextPreviews(), []);

  // Host / Origin 安全拦截。
  const canvasHost = new URL(app.origin).host;
  const mainProxyHost = 'shop-web.demo.' + canvasHost;
  assert.equal((await reqJson(app, '/api/previews', { headers: { Host: 'localhost' } })).status, 421);
  assert.equal((await reqJson(app, '/api/previews', { headers: { Host: mainProxyHost }, rawPath: true })).status, 421);
  assert.equal((await reqJson(app, '/api/previews', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: 'http://outside.invalid' },
    body: JSON.stringify({ previewId: 'wt-a', serviceId: 'shop-web', origin: previewOrigin }),
  })).status, 403);
  assert.equal((await reqJson(app, '/api/previews/wt-a', {
    method: 'DELETE',
    headers: { Origin: 'http://' + mainProxyHost },
  })).status, 403);

  // 未登记预览返回 503，绝不回退主预览。
  const { port } = app.server.address();
  const proxyGet = (host, pathAndQuery = '/') => new Promise((resolve, reject) => {
    const req = http.request({ hostname: '127.0.0.1', port, path: pathAndQuery, headers: { Host: host } }, async res => {
      const chunks = [];
      for await (const c of res) chunks.push(c);
      resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') });
    });
    req.on('error', reject);
    req.end();
  });
  const unreg = await proxyGet('wt-a.' + mainProxyHost);
  assert.equal(unreg.status, 503);
  assert.doesNotMatch(unreg.body, /MAIN/);

  // 登记预览，检查 suggestedPort、SSE 广播、/api/canvas runtime、CSP frameSources。
  const reg = await reqJson(app, '/api/previews', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      previewId: 'wt-a',
      serviceId: 'shop-web',
      origin: previewOrigin,
      agentName: 'Codex',
      label: 'p23b',
      ttlMs: 30_000,
    }),
  });
  assert.equal(reg.status, 200);
  assert.equal(reg.json.ok, true);
  assert.equal(reg.json.preview.previewId, 'wt-a');
  assert.equal(reg.json.preview.proxyOrigin, 'http://wt-a.shop-web.demo.' + canvasHost);
  assert.ok(Number.isInteger(reg.json.suggestedPort) && reg.json.suggestedPort > 0);
  assert.equal((await nextPreviews())[0].previewId, 'wt-a');

  const canvasRes = await reqJson(app, '/api/canvas');
  assert.equal(canvasRes.status, 200);
  assert.equal(canvasRes.json.runtime.previews.length, 1);
  assert.equal(canvasRes.json.runtime.previews[0].previewId, 'wt-a');

  const htmlRes = await reqJson(app, '/');
  assert.equal(htmlRes.status, 200);
  assert.match(htmlRes.headers['content-security-policy'], new RegExp('wt-a\\.shop-web\\.demo\\.miyoo\\.localhost:' + port));

  // 二级子域转发至预览上游，主预览仍转发至主上游；Location 与 Origin-Agent-Cluster 继承。
  const previewProxyHost = 'wt-a.' + mainProxyHost;
  const mainPage = await proxyGet(mainProxyHost, '/?theme=light');
  assert.equal(mainPage.status, 200);
  assert.match(mainPage.body, /MAIN/);

  const prevPage = await proxyGet(previewProxyHost, '/?theme=dark');
  assert.equal(prevPage.status, 200);
  assert.match(prevPage.body, /PREVIEW-A/);
  assert.equal(prevPage.headers['origin-agent-cluster'], '?1');
  const redir = await proxyGet(previewProxyHost, '/redirect');
  assert.equal(redir.status, 302);
  assert.equal(redir.headers.location, 'http://' + previewProxyHost + '/next?from=PREVIEW-A');

  // 写请求同源边界按预览自身 proxyOrigin 校验：放行自身同源写请求（忽略旧 writes.allow 限制），拒绝其他来源。
  const postProxy = (host, originHeader, reqPath, method = 'POST') => new Promise((resolve, reject) => {
    const body = method === 'DELETE' ? '' : 'ok';
    const req = http.request({
      hostname: '127.0.0.1',
      port,
      path: reqPath,
      method,
      headers: {
        Host: host,
        ...(body && { 'Content-Length': Buffer.byteLength(body) }),
        ...(originHeader && { Origin: originHeader }),
      },
    }, async res => {
      const chunks = [];
      for await (const c of res) chunks.push(c);
      resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString('utf8') });
    });
    req.on('error', reject);
    req.end(body);
  });
  assert.equal((await postProxy(previewProxyHost, 'http://' + previewProxyHost, '/api/save')).status, 200);
  assert.equal((await postProxy(previewProxyHost, 'http://' + previewProxyHost, '/api/other')).status, 200);
  assert.equal((await postProxy(previewProxyHost, 'http://' + previewProxyHost, '/api/other', 'DELETE')).status, 200);
  assert.equal((await postProxy(previewProxyHost, 'http://' + mainProxyHost, '/api/save')).status, 403);
  assert.equal((await postProxy(previewProxyHost, 'http://outside.invalid', '/api/save')).status, 403);
  assert.equal((await postProxy(previewProxyHost, undefined, '/api/save')).status, 403);

  // WebSocket 升级转发到预览上游，并拒绝未登记预览升级。
  const wsKey = Buffer.alloc(16, 2).toString('base64');
  const connectWs = host => new Promise((resolve, reject) => {
    const req = http.get({
      hostname: '127.0.0.1',
      port,
      path: '/hmr',
      headers: {
        Host: host, Origin: 'http://' + host, Connection: 'Upgrade', Upgrade: 'websocket',
        'Sec-WebSocket-Key': wsKey, 'Sec-WebSocket-Version': '13',
      },
    });
    req.on('upgrade', (res, socket) => resolve({ res, socket }));
    req.on('response', res => { res.resume(); reject(new Error('HTTP ' + res.statusCode)); });
    req.on('error', reject);
  });
  await assert.rejects(connectWs('missing.' + mainProxyHost), { code: 'ECONNRESET' });
  const ws = await connectWs(previewProxyHost);
  try {
    assert.equal(ws.res.statusCode, 101);
    const mask = Buffer.from([1, 2, 3, 4]);
    const msg = Buffer.from('ping');
    const echoed = once(ws.socket, 'data');
    ws.socket.write(Buffer.concat([Buffer.from([0x81, 0x80 | msg.length]), mask, msg.map((b, i) => b ^ mask[i % 4])]));
    assert.deepEqual((await echoed)[0], Buffer.concat([Buffer.from([0x81, msg.length]), msg]));
  } finally {
    ws.socket.destroy();
  }

  // 快照接口：绑定 x-preview 时解析到预览源，并在不同端口重登后更新缓存键；下线返回 503。
  const rendered = [];
  const snaps = createBoardSnapshots({ render: async input => {
    rendered.push(input.url);
    return Buffer.from('img-' + rendered.length);
  } });
  t.after(() => snaps.close());
  const snapLoad = (xPreview, prevList) => () => ({
    canvas: { scenes: [{ id: 'b1', theme: 'light', device: { w: 360, h: 640 }, 'x-preview': xPreview, source: { kind: 'url', service: 'shop-web', path: '/p' } }] },
    routing: proxyRuntime(profile, canvasHost, prevList),
    etags: { canvas: 'e1' },
    layout: {},
    devices: {},
  });
  const snapReq = { method: 'POST', headers: { origin: app.origin, 'sec-fetch-site': 'same-origin' } };
  const snapOk = await boardSnapshot(snapReq, new URL('/api/board-snapshot?id=b1', app.origin), app.origin,
    snapLoad('wt-a', [reg.json.preview]), snaps);
  assert.equal(snapOk.status, 200);
  assert.equal(rendered[0], 'http://' + previewProxyHost + '/p?theme=light');

  const snapOff = await boardSnapshot(snapReq, new URL('/api/board-snapshot?id=b1', app.origin), app.origin,
    snapLoad('wt-a', []), snaps);
  assert.equal(snapOff.status, 503);

  // 主动注销预览后 SSE 广播空列表，二级子域立刻返回 503（不回退主预览），且文件未落盘污染。
  const delRes = await reqJson(app, '/api/previews/wt-a', { method: 'DELETE' });
  assert.equal(delRes.status, 200);
  assert.equal(delRes.json.removed, true);
  assert.deepEqual(await nextPreviews(), []);
  assert.equal((await proxyGet(previewProxyHost)).status, 503);
  assert.equal(frameSources({ view: { scenes: [] } }, proxyRuntime(profile, canvasHost, [])), 'http://' + mainProxyHost);
  assert.equal(await readFile(path.join(desc, 'canvas.json'), 'utf8'), canvasBefore);
  assert.equal(await readFile(path.join(profileDir, 'profile.json'), 'utf8'), profileBefore);
});
