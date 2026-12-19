import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { buildBoardProxyOrigin, flatServiceSubdomainLabel } from '@miyoo/schema/board-subdomain';
import { loadCloudConfig, lookupPublicOnly } from '../src/cloud-config.mjs';
import { start } from '../src/server.mjs';

function rawReq(port, { method = 'GET', path: reqPath = '/', headers = {}, body = null } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ hostname: '127.0.0.1', port, method, path: reqPath, headers }, res => {
      const chunks = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('end', () => resolve({
        status: res.statusCode,
        headers: res.headers,
        body: Buffer.concat(chunks).toString('utf8'),
      }));
    });
    req.on('error', reject);
    if (body !== null) req.write(body);
    req.end();
  });
}

function cookiePairHeader(setCookies) {
  const list = Array.isArray(setCookies) ? setCookies : (setCookies ? [setCookies] : []);
  return list.map(item => item.split(';', 1)[0]).join('; ');
}

test('public-review 模式 Default-Deny 物理封堵 15+ 高危接口与 WebSocket Upgrade，并放行白名单与静态上游', async t => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'miyoo-pub-sec-'));
  t.after(() => rm(tmp, { recursive: true, force: true }));

  const projectDir = path.join(tmp, 'demo-proj');
  const descDir = path.join(projectDir, 'canvas');
  const assetsDir = path.join(descDir, 'assets');
  const mocksDir = path.join(descDir, 'mocks');
  const staticDir = path.join(tmp, 'static-dist');
  const miyooHome = path.join(tmp, 'home');
  await mkdir(assetsDir, { recursive: true });
  await mkdir(mocksDir, { recursive: true });
  await mkdir(staticDir, { recursive: true });

  await writeFile(path.join(assetsDir, 'sample.txt'), 'ASSET_OK');
  await writeFile(path.join(staticDir, 'index.html'), '<!doctype html><html><head></head><body>STATIC_APP</body></html>');
  await writeFile(path.join(mocksDir, 'demo-mock.json'), JSON.stringify({
    schema: 'miyoo/0',
    id: 'demo-mock',
    name: 'Demo Mock',
    rules: [
      { id: 'r1', match: { method: 'GET', path: '/api/items' }, mode: 'replace', status: 200, body: { ok: true, items: [1, 2] } },
    ],
  }, null, 2));
  await writeFile(path.join(descDir, 'canvas.json'), JSON.stringify({
    schema: 'miyoo/0',
    title: 'Security Demo',
    scenes: [
      { id: 'home', title: 'Home', source: { kind: 'url', service: 'demo-static', path: '/' }, data: { mock: 'demo-mock' } },
    ],
  }, null, 2));

  let hostAdapterCalled = false;
  const fakeHostAdapter = {
    async listSessions() { hostAdapterCalled = true; return []; },
  };
  let directCloseCalled = false;
  const fakeDirectManager = {
    close() { directCloseCalled = true; },
  };

  const app = await start({
    port: 0,
    lock: false,
    miyooHome,
    serverMode: 'public-review',
    baseDomain: 'canvas.example.com',
    publicProtocol: 'https',
    hostAdapter: fakeHostAdapter,
    directManager: fakeDirectManager,
    rateLimits: {
      sseConcurrent: 2,
      'snapshot-image': { max: 2, windowMs: 60_000 },
    },
    cloudConfig: {
      sessionSecret: 'test-session-secret-0123456789',
      projects: {
        demo: {
          projectDir,
          viewToken: 'view-secret-token',
          reviewToken: 'review-secret-token',
          upstreams: {
            'demo-static': { type: 'static', root: staticDir, spaFallback: true },
          },
        },
      },
    },
  });
  t.after(() => app.close());

  const mainHost = 'canvas.example.com';
  const mainOrigin = 'https://canvas.example.com';

  // 先以 reviewToken 换取最高公网会话 Cookie，确认即使持最高公网权限也无法触碰任何非白名单高危接口
  const authRes = await rawReq(app.port, {
    method: 'POST',
    path: '/demo/api/auth',
    headers: {
      Host: mainHost,
      Origin: mainOrigin,
      'Sec-Fetch-Site': 'same-origin',
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ token: 'review-secret-token' }),
  });
  assert.equal(authRes.status, 200);
  const cookie = cookiePairHeader(authRes.headers['set-cookie']);

  // 1) 根路径与全局控制面全部物理封堵（403/404）
  for (const [method, reqPath] of [
    ['GET', '/'],
    ['GET', '/api/projects'],
    ['POST', '/api/projects/register'],
    ['GET', '/api/status'],
    ['POST', '/api/shutdown'],
    ['POST', '/api/frame-context'],
    ['GET', '/api/anything'],
  ]) {
    const res = await rawReq(app.port, {
      method,
      path: reqPath,
      headers: { Host: mainHost, Origin: mainOrigin, Cookie: cookie },
    });
    assert.ok(res.status === 403 || res.status === 404, `根路径高危接口应返回 403/404: ${method} ${reqPath} -> ${res.status}`);
  }

  // 2) 项目内 15+ 高危接口全部物理封堵（403/404）
  for (const [method, reqPath] of [
    ['GET', '/demo/api/status'],
    ['GET', '/demo/api/previews'],
    ['POST', '/demo/api/previews'],
    ['POST', '/demo/api/open-external'],
    ['GET', '/demo/api/agents'],
    ['POST', '/demo/api/agents/launch'],
    ['GET', '/demo/api/presence'],
    ['POST', '/demo/api/presence'],
    ['GET', '/demo/api/changes'],
    ['POST', '/demo/api/changes'],
    ['GET', '/demo/api/identities'],
    ['POST', '/demo/api/identities'],
    ['GET', '/demo/api/mocks'],
    ['POST', '/demo/api/mocks'],
    ['POST', '/demo/api/boards/home/connect-proxy'],
    ['POST', '/demo/api/assets'],
    ['POST', '/demo/api/assets/cleanup'],
    ['POST', '/demo/api/layout/restore'],
    ['PATCH', '/demo/api/canvas'],
    ['PATCH', '/demo/api/layout'],
    ['GET', '/demo/api/board-snapshot?scene=home'],
  ]) {
    const res = await rawReq(app.port, {
      method,
      path: reqPath,
      headers: {
        Host: mainHost,
        Origin: mainOrigin,
        Cookie: cookie,
        'Content-Type': 'application/json',
      },
      body: method === 'GET' ? null : '{}',
    });
    assert.ok(res.status === 403 || res.status === 404, `项目高危接口应返回 403/404: ${method} ${reqPath} -> ${res.status}`);
  }

  // 3) 白名单放行面：/demo/api/canvas 脱敏不含任何宿主机绝对路径，且下发单层扁平服务代理地址
  const canvasRes = await rawReq(app.port, {
    path: '/demo/api/canvas',
    headers: { Host: mainHost, Cookie: cookie },
  });
  assert.equal(canvasRes.status, 200);
  assert.doesNotMatch(canvasRes.body, new RegExp(tmp.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  const canvasJson = JSON.parse(canvasRes.body);
  assert.equal(canvasJson.runtime.serverMode, 'public-review');
  assert.equal(canvasJson.layoutExternalChange, null);
  const svcLabel = flatServiceSubdomainLabel('demo-static', 'demo');
  assert.equal(canvasJson.runtime.services[0].proxyOrigin, `https://${svcLabel}.canvas.example.com`);

  // 4) 静态上游与画板隔离 b--<hash12> + mock 端到端通过 server.mjs 正常工作
  const boardOrigin = buildBoardProxyOrigin(`https://${svcLabel}.canvas.example.com`, 'home');
  const boardHost = new URL(boardOrigin).host;
  const staticHtml = await rawReq(app.port, { path: '/orders/123', headers: { Host: boardHost } });
  assert.equal(staticHtml.status, 200);
  assert.match(staticHtml.body, /STATIC_APP/);
  const mockedApi = await rawReq(app.port, { path: '/api/items', headers: { Host: boardHost } });
  assert.equal(mockedApi.status, 200);
  assert.deepEqual(JSON.parse(mockedApi.body), { ok: true, items: [1, 2] });

  // 5) 代理 WebSocket Upgrade 在 public-review 模式物理断开
  const wsClosed = await new Promise(resolve => {
    const socket = net.connect(app.port, '127.0.0.1', () => {
      socket.write(
        `GET /ws HTTP/1.1\r\nHost: ${svcLabel}.canvas.example.com\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n`,
      );
    });
    let received = '';
    socket.on('data', chunk => { received += chunk.toString('utf8'); });
    socket.on('close', () => resolve(received));
    socket.on('error', () => resolve(received));
  });
  assert.doesNotMatch(wsClosed, /101 Switching Protocols/);

  // 6) SSE /api/events 不泄露内部事件，且实施单 IP 并发连接上限（第 3 条返回 429）
  const openSse = () => new Promise((resolve, reject) => {
    const req = http.request({
      hostname: '127.0.0.1',
      port: app.port,
      path: '/demo/api/events',
      headers: { Host: mainHost, Cookie: cookie, 'X-Forwarded-For': '203.0.113.10' },
    }, res => {
      let chunk = '';
      res.once('data', d => {
        chunk += d.toString('utf8');
        resolve({ status: res.statusCode, chunk, close: () => req.destroy() });
      });
      if (res.statusCode !== 200) {
        const parts = [];
        res.on('data', d => parts.push(d));
        res.on('end', () => resolve({ status: res.statusCode, chunk: Buffer.concat(parts).toString('utf8'), close: () => {} }));
      }
    });
    req.on('error', reject);
    req.end();
  });
  const sse1 = await openSse();
  const sse2 = await openSse();
  t.after(() => { sse1.close(); sse2.close(); });
  assert.equal(sse1.status, 200);
  assert.doesNotMatch(sse1.chunk, /event:\s*(?:agents|presence|previews|layout-external-change)/);
  assert.equal(sse2.status, 200);
  const sse3 = await openSse();
  assert.equal(sse3.status, 429);

  // 7) POST /demo/api/snapshot-image 叠加单 IP 速率限制（限额 2，第 3 次返回 429）
  const htmlRes = await rawReq(app.port, { path: '/demo/', headers: { Host: mainHost, Cookie: cookie } });
  const pageToken = /<meta\s+name="miyoo-page-token"\s+content="([a-f0-9]{64})">/i.exec(htmlRes.body)?.[1];
  assert.ok(pageToken);
  for (let i = 0; i < 2; i++) {
    const r = await rawReq(app.port, {
      method: 'POST',
      path: '/demo/api/snapshot-image',
      headers: {
        Host: mainHost,
        Origin: mainOrigin,
        Referer: `${mainOrigin}/demo/`,
        'Sec-Fetch-Site': 'same-origin',
        'X-Miyoo-Page-Token': pageToken,
        'X-Forwarded-For': '203.0.113.20',
        'Content-Type': 'application/json',
        Cookie: cookie,
      },
      body: JSON.stringify({ boardId: 'home', url: 'http://127.0.0.1/blocked.png' }),
    });
    assert.equal(r.status, 403);
  }
  const snapLimited = await rawReq(app.port, {
    method: 'POST',
    path: '/demo/api/snapshot-image',
    headers: {
      Host: mainHost,
      Origin: mainOrigin,
      Referer: `${mainOrigin}/demo/`,
      'Sec-Fetch-Site': 'same-origin',
      'X-Miyoo-Page-Token': pageToken,
      'X-Forwarded-For': '203.0.113.20',
      'Content-Type': 'application/json',
      Cookie: cookie,
    },
    body: JSON.stringify({ boardId: 'home', url: 'https://cdn.example.com/a.png' }),
  });
  assert.equal(snapLimited.status, 429);

  assert.equal(hostAdapterCalled, false);
  assert.equal(directCloseCalled, false);
});

test('MIYOO_CLOUD_CONFIG 文件加载与 lookupPublicOnly 拦截回环 DNS 解析', async t => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'miyoo-cloud-cfg-'));
  t.after(() => rm(tmp, { recursive: true, force: true }));
  const cfgFile = path.join(tmp, 'cloud-config.json');
  await writeFile(cfgFile, JSON.stringify({
    projects: {
      demo: {
        viewToken: 'v-tok',
        reviewToken: 'r-tok',
        upstreams: {
          'demo-static': { type: 'static', root: './dist', spaFallback: true },
          'demo-remote': { type: 'remote', target: 'https://staging.example.com', writePolicy: 'block' },
        },
      },
    },
  }));
  const loaded = await loadCloudConfig({}, { MIYOO_CLOUD_CONFIG: cfgFile });
  assert.equal(loaded.configured, true);
  assert.equal(loaded.projects.get('demo').upstreams.get('demo-static').staticRoot, path.join(tmp, 'dist'));
  assert.equal(loaded.projects.get('demo').upstreams.get('demo-remote').writePolicy, 'block');

  await assert.rejects(
    () => new Promise((resolve, reject) => lookupPublicOnly('localhost', {}, (err, addr) => (err ? reject(err) : resolve(addr)))),
    /受限内网或回环地址/,
  );
});
