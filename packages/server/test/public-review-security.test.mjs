import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import http from 'node:http';
import net from 'node:net';
import { chmod, mkdtemp, mkdir, readdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { buildBoardProxyOrigin, flatServiceSubdomainLabel } from '@miyoo/schema/board-subdomain';
import { loadCloudConfig, lookupPublicOnly } from '../src/domains/security-public/cloud-config.mjs';
import { projectScope } from '../src/domains/kernel/project.mjs';
import { proxyUpgrade } from '../src/domains/proxy-snapshot/proxy.mjs';
import { acquirePublicProxyUpgrade } from '../src/domains/security-public/public-auth.mjs';
import { start } from '../src/server.mjs';
import { BLOCKED_PUBLIC_PROJECT_ROUTES } from './helpers/public-review-blocked-routes.mjs';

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

test('[鉴权] public-review 模式 Default-Deny 物理封堵 15+ 高危接口与 WebSocket Upgrade，并放行白名单与静态上游', async t => {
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
      { id: 'home', title: 'Home', 'x-agent-status': 'building', 'x-agent-owner': 'agent-secret', source: { kind: 'url', service: 'demo-static', path: '/' }, data: { mock: 'demo-mock' } },
      { id: 'mini-home', title: 'Mini', device: { kind: 'phone', w: 375, h: 812, top: 44, right: 0, bottom: 34, left: 0 }, 'x-agent-status': 'ready', source: { kind: 'miniapp', appId: 'wx123456', entryPath: '/pages/home/index', uiTree: { surfaceKind: 'miniapp', unit: 'rpx', nodes: [{ nodeId: 'btn-1', role: 'button', text: '下单', bounds: { x: 40, y: 100, w: 200, h: 64 }, sourceRef: { file: 'pages/home/index.wxml', line: 18 } }, { nodeId: 'btn-2', role: 'button', text: '胶囊碰撞', bounds: { x: 560, y: 96, w: 170, h: 64 }, sourceRef: { file: 'pages/home/index.wxml', line: 24 } }] } } },
    ],
    links: [
      { id: 'lnk-1', from: 'home', to: 'mini-home', anchor: { selector: '.cta', sourceHint: { file: 'src/Home.tsx', line: 12 }, sourceRef: { file: 'src/Home.tsx', line: 12 } } },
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
      'snapshot-asset': { max: 1, windowMs: 60_000 },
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
  for (const [method, subpath] of BLOCKED_PUBLIC_PROJECT_ROUTES) {
    const reqPath = `/demo${subpath}`;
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
  assert.doesNotMatch(canvasRes.body, /"sourceRef"|"sourceHint"|"x-agent-/);
  assert.equal(Object.hasOwn(canvasJson.canvas.scenes[0], 'x-agent-status'), false);
  assert.equal(Object.hasOwn(canvasJson.view.scenes[0], 'x-agent-status'), false);
  assert.equal(Object.hasOwn(canvasJson.canvas.scenes[1].source.uiTree.nodes[0], 'sourceRef'), false);
  assert.equal(Object.hasOwn(canvasJson.view.links[0].anchor, 'sourceHint'), false);
  const svcLabel = flatServiceSubdomainLabel('demo-static', 'demo');
  assert.equal(canvasJson.runtime.services[0].proxyOrigin, `https://${svcLabel}.canvas.example.com`);

  // 4) 代理子域 p-- 与 b-- 在 public-review 必须校验项目会话 Cookie；无 Cookie 返回 401，持有效 Cookie 放行
  const boardOrigin = buildBoardProxyOrigin(`https://${svcLabel}.canvas.example.com`, 'home');
  const boardHost = new URL(boardOrigin).host;
  const svcHost = `${svcLabel}.canvas.example.com`;
  const unauthSvc = await rawReq(app.port, { path: '/', headers: { Host: svcHost } });
  assert.equal(unauthSvc.status, 401);
  const unauthBoard = await rawReq(app.port, { path: '/orders/123', headers: { Host: boardHost } });
  assert.equal(unauthBoard.status, 401);

  const staticHtml = await rawReq(app.port, { path: '/orders/123', headers: { Host: boardHost, Cookie: cookie } });
  assert.equal(staticHtml.status, 200);
  assert.match(staticHtml.body, /STATIC_APP/);
  const mockedApi = await rawReq(app.port, { path: '/api/items', headers: { Host: boardHost, Cookie: cookie } });
  assert.equal(mockedApi.status, 200);
  assert.deepEqual(JSON.parse(mockedApi.body), { ok: true, items: [1, 2] });

  // 5) 未鉴权代理子域与主站 WebSocket Upgrade 在 public-review 模式一律被拒绝（401 / 物理断开）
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
  assert.match(wsClosed, /^HTTP\/1\.1 401 Unauthorized/);

  const mainWsClosed = await new Promise(resolve => {
    const socket = net.connect(app.port, '127.0.0.1', () => {
      socket.write(
        `GET /demo/api/events HTTP/1.1\r\nHost: ${mainHost}\r\nCookie: ${cookie}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n`,
      );
    });
    let received = '';
    socket.on('data', chunk => { received += chunk.toString('utf8'); });
    socket.on('close', () => resolve(received));
    socket.on('error', () => resolve(received));
  });
  assert.doesNotMatch(mainWsClosed, /101 Switching Protocols/);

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
  const pageHeaders = {
    Host: mainHost,
    Origin: mainOrigin,
    Referer: `${mainOrigin}/demo/`,
    'Sec-Fetch-Site': 'same-origin',
    'X-Miyoo-Page-Token': pageToken,
    Cookie: cookie,
  };
  const snapHeaders = { ...pageHeaders, 'X-Forwarded-For': '203.0.113.20', 'Content-Type': 'application/json' };
  for (let i = 0; i < 2; i++) {
    const r = await rawReq(app.port, {
      method: 'POST',
      path: '/demo/api/snapshot-image',
      headers: snapHeaders,
      body: JSON.stringify({ boardId: 'home', url: 'http://127.0.0.1/blocked.png' }),
    });
    assert.equal(r.status, 403);
  }
  const snapLimited = await rawReq(app.port, {
    method: 'POST', path: '/demo/api/snapshot-image', headers: snapHeaders,
    body: JSON.stringify({ boardId: 'home', url: 'https://cdn.example.com/a.png' }),
  });
  assert.equal(snapLimited.status, 429);

  // 7b) POST /demo/api/snapshot-asset 使用独立限流键 snapshot-asset（限额 1，第 2 次 429），不与图片计数互相挤占
  const assetCall = () => rawReq(app.port, {
    method: 'POST',
    path: '/demo/api/snapshot-asset',
    headers: snapHeaders,
    body: JSON.stringify({ boardId: 'home', url: 'http://127.0.0.1/blocked.css', kind: 'css' }),
  });
  assert.equal((await assetCall()).status, 403);
  assert.equal((await assetCall()).status, 429);

  // 7c) 多端只读接口 GET /api/native-surfaces 与 /api/miniapp-sandbox 公网放行并剥离源码引用，写接口仍 403
  const pubSurf = await rawReq(app.port, { path: '/demo/api/native-surfaces?boardId=mini-home', headers: pageHeaders });
  assert.equal(pubSurf.status, 200);
  assert.doesNotMatch(pubSurf.body, /"sourceRef"|"sourceHint"|\[CIRCULAR\]/);
  const pubMini = await rawReq(app.port, { path: '/demo/api/miniapp-sandbox?boardId=mini-home', headers: pageHeaders });
  assert.equal(pubMini.status, 200);
  assert.equal(JSON.parse(pubMini.body).capsuleCollisions.hasCollisions, true);
  for (const p of ['/demo/api/native-surfaces', '/demo/api/miniapp-sandbox', '/demo/api/mock-gateway']) {
    assert.equal((await rawReq(app.port, { method: 'POST', path: p, headers: snapHeaders, body: '{}' })).status, 403);
  }

  assert.equal(hostAdapterCalled, false);
  assert.equal(directCloseCalled, false);
});

test('[鉴权] MIYOO_CLOUD_CONFIG 文件加载与 lookupPublicOnly 拦截回环 DNS 解析', async t => {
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
  await chmod(cfgFile, 0o600);
  const loaded = await loadCloudConfig({}, { MIYOO_CLOUD_CONFIG: cfgFile });
  assert.equal(loaded.configured, true);
  assert.equal(loaded.projects.get('demo').upstreams.get('demo-static').staticRoot, path.join(tmp, 'dist'));
  assert.equal(loaded.projects.get('demo').upstreams.get('demo-remote').writePolicy, 'block');

  await assert.rejects(
    () => new Promise((resolve, reject) => lookupPublicOnly('localhost', {}, (err, addr) => (err ? reject(err) : resolve(addr)))),
    /受限内网或回环地址/,
  );
});

test('[隔离] public-review 启用按访客隔离 identityStore 防跨访客串号，且转发上游前严格剥离 MiYoo 内部 Cookie', async t => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'miyoo-pub-iso-'));
  t.after(() => rm(tmp, { recursive: true, force: true }));

  const receivedRequests = [];
  const upstream = http.createServer((req, res) => {
    receivedRequests.push({
      url: req.url,
      cookie: req.headers.cookie ?? null,
      authorization: req.headers.authorization ?? null,
    });
    if (req.url === '/login-a') {
      res.writeHead(200, {
        'Content-Type': 'application/json',
        'Set-Cookie': [
          'app_sid=secret-session-of-A; Path=/; HttpOnly',
          'miyoo_review_session_demo=forged-by-upstream; Path=/',
        ],
      });
      res.end(JSON.stringify({ user: 'A' }));
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      seenCookie: req.headers.cookie ?? null,
      seenAuth: req.headers.authorization ?? null,
    }));
  });
  await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => upstream.close(resolve)));
  const upstreamOrigin = `http://127.0.0.1:${upstream.address().port}`;

  const projectDir = path.join(tmp, 'proj');
  const otherDir = path.join(tmp, 'other-proj');
  const descDir = path.join(projectDir, 'canvas');
  const otherDescDir = path.join(otherDir, 'canvas');
  await mkdir(descDir, { recursive: true });
  await mkdir(otherDescDir, { recursive: true });
  await writeFile(path.join(descDir, 'canvas.json'), JSON.stringify({
    schema: 'miyoo/0',
    title: 'Isolation Demo',
    identities: [{ id: 'vip', name: 'VIP' }],
    scenes: [
      { id: 'home', title: 'Home', source: { kind: 'url', service: 'shop', path: '/home' } },
      { id: 'vip-board', title: 'VIP Board', source: { kind: 'url', service: 'shop', path: '/vip' }, data: { identity: 'vip' } },
    ],
  }, null, 2));
  await writeFile(path.join(otherDescDir, 'canvas.json'), JSON.stringify({
    schema: 'miyoo/0',
    title: 'Other Demo',
    scenes: [{ id: 'home', title: 'Home', source: { kind: 'url', url: 'https://example.com/' } }],
  }, null, 2));

  const app = await start({
    port: 0,
    lock: false,
    miyooHome: path.join(tmp, 'home'),
    serverMode: 'public-review',
    baseDomain: 'canvas.example.com',
    publicProtocol: 'https',
    cloudConfig: {
      sessionSecret: 'iso-test-secret-0123456789abcdef',
      projects: {
        demo: {
          projectDir,
          viewToken: 'view-tok',
          reviewToken: 'review-tok',
          upstreams: {
            shop: { type: 'remote', target: upstreamOrigin, writePolicy: 'block', allowPrivateTarget: true },
          },
        },
        other: {
          projectDir: otherDir,
          viewToken: 'other-view-tok',
        },
      },
    },
  });
  t.after(() => app.close());

  const mainHost = 'canvas.example.com';
  const mainOrigin = 'https://canvas.example.com';
  const login = async (slug, token) => {
    const res = await rawReq(app.port, {
      method: 'POST',
      path: `/${slug}/api/auth`,
      headers: { Host: mainHost, Origin: mainOrigin, 'Sec-Fetch-Site': 'same-origin', 'Content-Type': 'application/json' },
      body: JSON.stringify({ token }),
    });
    assert.equal(res.status, 200);
    return cookiePairHeader(res.headers['set-cookie']);
  };

  const cookieA = await login('demo', 'review-tok');
  const cookieB = await login('demo', 'view-tok');
  const cookieOther = await login('other', 'other-view-tok');

  // 触发项目加载建立 flatBoardRoutes
  const canvasRes = await rawReq(app.port, { path: '/demo/api/canvas', headers: { Host: mainHost, Cookie: cookieA } });
  assert.equal(canvasRes.status, 200);

  const svcLabel = flatServiceSubdomainLabel('shop', 'demo');
  const svcHost = `${svcLabel}.canvas.example.com`;
  const boardOrigin = buildBoardProxyOrigin(`https://${svcHost}`, 'vip-board');
  const boardHost = new URL(boardOrigin).host;

  // 1) 无 Cookie 或其他项目 Cookie 访问 p-- 与 b-- 一律返回 401
  assert.equal((await rawReq(app.port, { path: '/home', headers: { Host: svcHost } })).status, 401);
  assert.equal((await rawReq(app.port, { path: '/vip', headers: { Host: boardHost } })).status, 401);
  assert.equal((await rawReq(app.port, { path: '/home', headers: { Host: svcHost, Cookie: cookieOther } })).status, 401);
  assert.equal((await rawReq(app.port, { path: '/vip', headers: { Host: boardHost, Cookie: cookieOther } })).status, 401);
  assert.equal(receivedRequests.length, 0);

  // 2) 非场景身份 p-- 子域（credentialMode: none）：转发上游剥离 MiYoo 内部 Cookie、保留访客自身业务 Cookie/Auth，并过滤上游伪造内部 Set-Cookie
  const svcLoginRes = await rawReq(app.port, {
    path: '/login-a',
    headers: {
      Host: svcHost,
      Cookie: `${cookieA}; app_pref=dark`,
      Authorization: 'Bearer token-of-visitor-A',
    },
  });
  assert.equal(svcLoginRes.status, 200);
  const svcSetCookies = Array.isArray(svcLoginRes.headers['set-cookie']) ? svcLoginRes.headers['set-cookie'] : [svcLoginRes.headers['set-cookie']];
  assert.equal(svcSetCookies.length, 1);
  assert.match(svcSetCookies[0], /^app_sid=secret-session-of-A;/);
  assert.doesNotMatch(svcSetCookies.join('\n'), /miyoo_review_session/i);
  assert.equal(receivedRequests[0].cookie, 'app_pref=dark');
  assert.equal(receivedRequests[0].authorization, 'Bearer token-of-visitor-A');

  // 3) 绑定 data.identity 的 b-- 画板：启用按访客隔离 Jar 与 Set-Cookie Vault（剥离浏览器 Cookie/Auth，零下发业务 Set-Cookie，访客 A/B 互不串号）
  const boardLoginA = await rawReq(app.port, {
    path: '/login-a',
    headers: {
      Host: boardHost,
      Cookie: `${cookieA}; app_pref=dark`,
      Authorization: 'Bearer token-of-visitor-A',
    },
  });
  assert.equal(boardLoginA.status, 200);
  assert.equal(boardLoginA.headers['set-cookie'], undefined);
  assert.equal(receivedRequests[1].cookie, null);
  assert.equal(receivedRequests[1].authorization, null);

  // 访客 A 下一跳访问 b-- 画板收到自己的 Jar Cookie（不含上游伪造的 miyoo_review_session）
  const resA2 = await rawReq(app.port, {
    path: '/vip',
    headers: { Host: boardHost, Cookie: cookieA },
  });
  assert.equal(resA2.status, 200);
  assert.equal(JSON.parse(resA2.body).seenCookie, 'app_sid=secret-session-of-A');

  // 访客 B 访问同一个带 data.identity 的 b-- 画板：绝不会串到访客 A 的 app_sid，且浏览器自带 Cookie/Auth 被剥离
  const resB = await rawReq(app.port, {
    path: '/vip',
    headers: {
      Host: boardHost,
      Cookie: `${cookieB}; app_sid=session-of-B`,
      Authorization: 'Bearer token-of-visitor-B',
    },
  });
  assert.equal(resB.status, 200);
  const seenByUpstreamForB = JSON.parse(resB.body);
  assert.equal(seenByUpstreamForB.seenCookie, null);
  assert.equal(seenByUpstreamForB.seenAuth, null);
  assert.doesNotMatch(String(seenByUpstreamForB.seenCookie), /secret-session-of-A|miyoo_review_session|miyoo_reviewer_id/i);
});

test('[鉴权] 公网 /api/sync/annotations 仅接受独立 syncToken、支持 store 锁 CAS 冲突拒写，并联动清理墓碑对应 MP4', async t => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'miyoo-pub-sync-'));
  t.after(() => rm(tmp, { recursive: true, force: true }));

  const projectDir = path.join(tmp, 'proj');
  const descDir = path.join(projectDir, 'canvas');
  const miyooHome = path.join(tmp, 'home');
  await mkdir(descDir, { recursive: true });
  await writeFile(path.join(descDir, 'canvas.json'), JSON.stringify({
    schema: 'miyoo/0',
    title: 'Sync Demo',
    scenes: [{ id: 'home', title: 'Home', source: { kind: 'url', url: 'https://example.com/' } }],
  }, null, 2));

  const vidDeleted = '11111111-1111-4111-8111-111111111111';
  const vidKept = '22222222-2222-4222-8222-222222222222';
  await writeFile(path.join(descDir, 'annotations.json'), JSON.stringify({
    schema: 'miyoo/0',
    items: [
      {
        id: 'note-video-del',
        scene: 'home',
        point: { x: 0.2, y: 0.2 },
        text: '将删除的视频评论',
        status: 'open',
        'x-attachments': [{ id: vidDeleted, kind: 'video', name: 'del.mp4', mime: 'video/mp4' }],
      },
      {
        id: 'note-video-keep',
        scene: 'home',
        point: { x: 0.6, y: 0.6 },
        text: '保留的视频评论',
        status: 'open',
        'x-attachments': [{ id: vidKept, kind: 'video', name: 'keep.mp4', mime: 'video/mp4' }],
      },
    ],
  }, null, 2));

  // 在云端 review-media 目录放置两个 MP4 文件
  const scope = await projectScope(descDir, undefined);
  const mediaDir = path.join(miyooHome, 'review-media', scope);
  await mkdir(mediaDir, { recursive: true });
  await writeFile(path.join(mediaDir, `${vidDeleted}.mp4`), Buffer.from('mp4-del'));
  await writeFile(path.join(mediaDir, `${vidKept}.mp4`), Buffer.from('mp4-keep'));

  const app = await start({
    port: 0,
    lock: false,
    miyooHome,
    serverMode: 'public-review',
    baseDomain: 'canvas.example.com',
    publicProtocol: 'https',
    cloudConfig: {
      sessionSecret: 'sync-test-secret-0123456789abcdef',
      syncToken: 'sync-only-super-token-0123456789',
      projects: {
        demo: { projectDir, viewToken: 'view-tok', reviewToken: 'review-tok' },
      },
    },
  });
  t.after(() => app.close());

  const mainHost = 'canvas.example.com';
  const mainOrigin = 'https://canvas.example.com';

  // 1) 匿名、viewToken、reviewToken、浏览器 Origin 与会话 Cookie 均被拒绝
  assert.equal((await rawReq(app.port, { path: '/demo/api/sync/annotations', headers: { Host: mainHost } })).status, 401);
  assert.equal((await rawReq(app.port, { path: '/demo/api/sync/annotations', headers: { Host: mainHost, Authorization: 'Bearer view-tok' } })).status, 401);
  assert.equal((await rawReq(app.port, { path: '/demo/api/sync/annotations', headers: { Host: mainHost, Authorization: 'Bearer review-tok' } })).status, 401);
  assert.equal((await rawReq(app.port, { path: '/demo/api/sync/annotations', headers: { Host: mainHost, Origin: mainOrigin, Authorization: 'Bearer sync-only-super-token-0123456789' } })).status, 403);

  // 2) 合法 syncToken 拉取当前版本与 ETag
  const getRes = await rawReq(app.port, {
    path: '/demo/api/sync/annotations',
    headers: { Host: mainHost, Authorization: 'Bearer sync-only-super-token-0123456789' },
  });
  assert.equal(getRes.status, 200);
  const initialSync = JSON.parse(getRes.body);
  assert.ok(initialSync.etag);

  // 3) 模拟推送窗口内云端访客并发新增一条评论 -> 旧 ETag 的 PUT 必须返回 409 Conflict，新评论不丢
  const authRes = await rawReq(app.port, {
    method: 'POST',
    path: '/demo/api/auth',
    headers: { Host: mainHost, Origin: mainOrigin, 'Sec-Fetch-Site': 'same-origin', 'Content-Type': 'application/json' },
    body: JSON.stringify({ token: 'review-tok' }),
  });
  const reviewerCookie = cookiePairHeader(authRes.headers['set-cookie']);
  const htmlRes = await rawReq(app.port, { path: '/demo/', headers: { Host: mainHost, Cookie: reviewerCookie } });
  const pageToken = /<meta\s+name="miyoo-page-token"\s+content="([a-f0-9]{64})">/i.exec(htmlRes.body)?.[1];
  const addConcurrent = await rawReq(app.port, {
    method: 'PATCH',
    path: '/demo/api/annotations',
    headers: {
      Host: mainHost, Origin: mainOrigin, 'Sec-Fetch-Site': 'same-origin',
      'X-Miyoo-Page-Token': pageToken, 'Content-Type': 'application/json',
      'If-Match': `"${initialSync.etag}"`, Cookie: reviewerCookie,
    },
    body: JSON.stringify({ op: 'add', item: { id: 'note-concurrent', scene: 'home', point: { x: 0.4, y: 0.4 }, text: '并发新增评论' } }),
  });
  assert.equal(addConcurrent.status, 200);
  const latestEtag = JSON.parse(addConcurrent.body).etag;

  const stalePut = await rawReq(app.port, {
    method: 'PUT',
    path: '/demo/api/sync/annotations',
    headers: {
      Host: mainHost,
      Authorization: 'Bearer sync-only-super-token-0123456789',
      'Content-Type': 'application/json',
      'If-Match': `"${initialSync.etag}"`,
    },
    body: JSON.stringify({ data: initialSync.data }),
  });
  assert.equal(stalePut.status, 409);
  assert.equal(JSON.parse(stalePut.body).code, 'ETAG_CONFLICT');

  // 4) 拉取最新后携带删评墓碑推送删除 note-video-del -> 评论消失且云端对应 MP4 被物理删除，保留评论的 MP4 完好
  const afterConflict = JSON.parse((await rawReq(app.port, {
    path: '/demo/api/sync/annotations',
    headers: { Host: mainHost, Authorization: 'Bearer sync-only-super-token-0123456789' },
  })).body);
  assert.ok(afterConflict.data.items.some(item => item.id === 'note-concurrent'));
  const nextDoc = {
    schema: 'miyoo/0',
    items: afterConflict.data.items.filter(item => item.id !== 'note-video-del'),
    'x-deleted-annotations': [{ id: 'note-video-del', deletedAt: '2026-12-19T04:00:00.000Z' }],
  };
  const putOk = await rawReq(app.port, {
    method: 'PUT',
    path: '/demo/api/sync/annotations',
    headers: {
      Host: mainHost,
      Authorization: 'Bearer sync-only-super-token-0123456789',
      'Content-Type': 'application/json',
      'If-Match': `"${latestEtag}"`,
    },
    body: JSON.stringify({ data: nextDoc }),
  });
  assert.equal(putOk.status, 200);
  const savedItems = JSON.parse(putOk.body).data.items;
  assert.equal(savedItems.some(item => item.id === 'note-video-del'), false);
  assert.equal(savedItems.some(item => item.id === 'note-concurrent'), true);
  assert.deepEqual(await readdir(mediaDir), [`${vidKept}.mp4`]);
});

const WS_PROTOCOL_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

function openWsUpgrade(port, { path: reqPath = '/ws', headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const key = 'dGhlIHNhbXBsZSBub25jZQ==';
    const req = http.request({
      hostname: '127.0.0.1',
      port,
      method: 'GET',
      path: reqPath,
      headers: {
        Connection: 'Upgrade',
        Upgrade: 'websocket',
        'Sec-WebSocket-Key': key,
        'Sec-WebSocket-Version': '13',
        ...headers,
      },
    });
    req.on('upgrade', (res, socket, head) => resolve({ kind: 'upgrade', status: res.statusCode, res, socket, head }));
    req.on('response', res => {
      const chunks = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('end', () => resolve({ kind: 'response', status: res.statusCode, body: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', err => resolve({ kind: 'closed', error: err }));
    req.end();
  });
}

function attachEchoWsUpstream(server, recordedUpgrades) {
  const sockets = new Set();
  server.on('upgrade', (req, socket) => {
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
    socket.on('end', () => socket.destroy());
    socket.on('error', () => socket.destroy());
    recordedUpgrades.push({
      url: req.url,
      host: req.headers.host ?? null,
      origin: req.headers.origin ?? null,
      cookie: req.headers.cookie ?? null,
    });
    const accept = createHash('sha1').update((req.headers['sec-websocket-key'] ?? '') + WS_PROTOCOL_GUID).digest('base64');
    socket.write(
      'HTTP/1.1 101 Switching Protocols\r\n' +
      'Connection: Upgrade\r\n' +
      'Upgrade: websocket\r\n' +
      `Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
    );
    socket.on('data', chunk => {
      if (!socket.destroyed) socket.write(Buffer.concat([Buffer.from('echo:'), chunk]));
    });
  });
  return () => {
    for (const s of sockets) s.destroy();
    server.closeAllConnections?.();
    return new Promise(resolve => server.close(resolve));
  };
}

test('[鉴权] public-review 模式下经 p-- 代理子域完成完整业务登录、表单/写接口提交与 WebSocket 双向收发（writePolicy: allow-all）', async t => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'miyoo-pub-e2e-ops-'));
  t.after(() => rm(tmp, { recursive: true, force: true }));

  const seenHttp = [];
  const seenWs = [];
  const upstream = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', chunk => chunks.push(chunk));
    req.on('end', () => {
      const bodyText = Buffer.concat(chunks).toString('utf8');
      seenHttp.push({
        method: req.method,
        url: req.url,
        host: req.headers.host ?? null,
        origin: req.headers.origin ?? null,
        referer: req.headers.referer ?? null,
        cookie: req.headers.cookie ?? null,
        body: bodyText,
      });
      const upstreamOrigin = `http://127.0.0.1:${upstream.address().port}`;
      if (req.method === 'POST' && req.url === '/api/login') {
        res.writeHead(302, {
          Location: `${upstreamOrigin}/dashboard?welcome=1`,
          'Set-Cookie': 'biz_sid=u100; Domain=.staging.example.com; Path=/; HttpOnly',
          'Content-Type': 'text/html; charset=utf-8',
        });
        res.end('Redirecting...');
        return;
      }
      if (req.method === 'GET' && req.url.startsWith('/dashboard')) {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(`<!doctype html><html><head></head><body>DASHBOARD_OK:${req.headers.cookie ?? ''}</body></html>`);
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({
        ok: true,
        method: req.method,
        url: req.url,
        cookie: req.headers.cookie ?? null,
        body: bodyText,
      }));
    });
  });
  const closeUpstream = attachEchoWsUpstream(upstream, seenWs);
  await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve));
  t.after(closeUpstream);
  const upstreamPort = upstream.address().port;
  const upstreamOrigin = `http://127.0.0.1:${upstreamPort}`;

  const projectDir = path.join(tmp, 'proj');
  const descDir = path.join(projectDir, 'canvas');
  await mkdir(descDir, { recursive: true });
  await writeFile(path.join(descDir, 'canvas.json'), JSON.stringify({
    schema: 'miyoo/0',
    title: 'Full Ops Demo',
    scenes: [{ id: 'home', title: 'Home', source: { kind: 'url', service: 'app', path: '/dashboard' } }],
  }, null, 2));

  const app = await start({
    port: 0,
    lock: false,
    miyooHome: path.join(tmp, 'home'),
    serverMode: 'public-review',
    baseDomain: 'canvas.example.com',
    publicProtocol: 'https',
    cloudConfig: {
      sessionSecret: 'full-ops-secret-0123456789abcdef',
      projects: {
        demo: {
          projectDir,
          viewToken: 'view-tok',
          reviewToken: 'review-tok',
          upstreams: {
            app: { type: 'remote', target: upstreamOrigin, writePolicy: 'allow-all', allowPrivateTarget: true },
          },
        },
      },
    },
  });
  t.after(() => app.close());

  const mainHost = 'canvas.example.com';
  const mainOrigin = 'https://canvas.example.com';
  const svcHost = `${flatServiceSubdomainLabel('app', 'demo')}.canvas.example.com`;
  const svcOrigin = `https://${svcHost}`;

  // 1) 即使仅持 viewToken（只读画布访客）也可在被代理业务页面完成登录、表单提交与 WS 实时通信
  const authRes = await rawReq(app.port, {
    method: 'POST',
    path: '/demo/api/auth',
    headers: { Host: mainHost, Origin: mainOrigin, 'Sec-Fetch-Site': 'same-origin', 'Content-Type': 'application/json' },
    body: JSON.stringify({ token: 'view-tok' }),
  });
  assert.equal(authRes.status, 200);
  const viewerCookie = cookiePairHeader(authRes.headers['set-cookie']);

  // 2) 业务登录表单 POST -> 302 Location 改写为代理子域 + Set-Cookie 剥离 Domain 并补齐 Secure
  const loginRes = await rawReq(app.port, {
    method: 'POST',
    path: '/api/login',
    headers: {
      Host: svcHost,
      Origin: svcOrigin,
      Referer: `${svcOrigin}/login`,
      'Sec-Fetch-Site': 'same-origin',
      'Content-Type': 'application/x-www-form-urlencoded',
      Cookie: viewerCookie,
    },
    body: 'user=alice&pass=demo',
  });
  assert.equal(loginRes.status, 302);
  assert.equal(loginRes.headers.location, `${svcOrigin}/dashboard?welcome=1`);
  const bizSetCookies = Array.isArray(loginRes.headers['set-cookie']) ? loginRes.headers['set-cookie'] : [loginRes.headers['set-cookie']];
  assert.deepEqual(bizSetCookies, ['biz_sid=u100; Path=/; HttpOnly; Secure']);
  assert.equal(seenHttp[0].host, `127.0.0.1:${upstreamPort}`);
  assert.equal(seenHttp[0].origin, upstreamOrigin);
  assert.equal(seenHttp[0].referer, `${upstreamOrigin}/login`);
  assert.equal(seenHttp[0].cookie, null);
  assert.equal(seenHttp[0].body, 'user=alice&pass=demo');

  // 3) 跟随 302 跳转访问 /dashboard：保留业务 biz_sid，剥离 MiYoo 评审会话 Cookie
  const dashRes = await rawReq(app.port, {
    path: '/dashboard?welcome=1',
    headers: { Host: svcHost, Cookie: `${viewerCookie}; biz_sid=u100` },
  });
  assert.equal(dashRes.status, 200);
  assert.match(dashRes.body, /DASHBOARD_OK:biz_sid=u100/);
  assert.doesNotMatch(dashRes.body, /miyoo_review_session|miyoo_reviewer_id/i);

  // 4) 表单与接口 POST / PUT / PATCH / DELETE 全部放行并透传请求体与业务 Cookie
  for (const [method, reqPath, payload] of [
    ['POST', '/api/orders', JSON.stringify({ sku: 'A1', qty: 2 })],
    ['PUT', '/api/profile', JSON.stringify({ nick: 'Alice' })],
    ['PATCH', '/api/item/1', JSON.stringify({ done: true })],
    ['DELETE', '/api/item/1', ''],
  ]) {
    const r = await rawReq(app.port, {
      method,
      path: reqPath,
      headers: {
        Host: svcHost,
        Origin: svcOrigin,
        'Sec-Fetch-Site': 'same-origin',
        'Content-Type': 'application/json',
        Cookie: `${viewerCookie}; biz_sid=u100`,
      },
      body: payload,
    });
    assert.equal(r.status, 200, `${method} ${reqPath} 应放行`);
    const parsed = JSON.parse(r.body);
    assert.equal(parsed.method, method);
    assert.equal(parsed.cookie, 'biz_sid=u100');
    assert.equal(parsed.body, payload);
  }

  // 5) 经 p-- 代理子域建立 WebSocket 连接并完成双向收发（使用 commenter 双内部 Cookie 验证严格剥离）
  const commenterAuth = await rawReq(app.port, {
    method: 'POST',
    path: '/demo/api/auth',
    headers: { Host: mainHost, Origin: mainOrigin, 'Sec-Fetch-Site': 'same-origin', 'Content-Type': 'application/json' },
    body: JSON.stringify({ token: 'review-tok' }),
  });
  assert.equal(commenterAuth.status, 200);
  const commenterCookie = cookiePairHeader(commenterAuth.headers['set-cookie']);
  assert.match(commenterCookie, /miyoo_review_session_demo=/);
  assert.match(commenterCookie, /miyoo_reviewer_id_demo=/);

  const ws = await openWsUpgrade(app.port, {
    path: '/ws?room=live',
    headers: {
      Host: svcHost,
      Origin: svcOrigin,
      'Sec-Fetch-Site': 'same-origin',
      Cookie: `${commenterCookie}; biz_sid=u100`,
    },
  });
  assert.equal(ws.kind, 'upgrade');
  assert.equal(ws.status, 101);
  t.after(() => ws.socket.destroy());

  assert.equal(seenWs.length, 1);
  assert.equal(seenWs[0].url, '/ws?room=live');
  assert.equal(seenWs[0].host, `127.0.0.1:${upstreamPort}`);
  assert.equal(seenWs[0].origin, upstreamOrigin);
  assert.equal(seenWs[0].cookie, 'biz_sid=u100');
  assert.doesNotMatch(String(seenWs[0].cookie), /miyoo_review_session|miyoo_reviewer_id/i);

  const echoed = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('WS 双向回声超时')), 3000);
    ws.socket.once('data', chunk => {
      clearTimeout(timer);
      resolve(chunk.toString('utf8'));
    });
    ws.socket.write('hello-public-ws');
  });
  assert.equal(echoed, 'echo:hello-public-ws');
});

test('[隔离] public-review 代理 WebSocket 安全边界：未鉴权/跨项目/跨源/主站拒连、b-- 隔离与单 IP 并发限流释放', async t => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'miyoo-pub-ws-sec-'));
  t.after(() => rm(tmp, { recursive: true, force: true }));

  const seenWs = [];
  const upstream = http.createServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/plain' }).end('ok');
  });
  const closeUpstream = attachEchoWsUpstream(upstream, seenWs);
  await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve));
  t.after(closeUpstream);
  const upstreamPort = upstream.address().port;
  const upstreamOrigin = `http://127.0.0.1:${upstreamPort}`;

  const projectDir = path.join(tmp, 'proj');
  const otherDir = path.join(tmp, 'other');
  await mkdir(path.join(projectDir, 'canvas'), { recursive: true });
  await mkdir(path.join(otherDir, 'canvas'), { recursive: true });
  await writeFile(path.join(projectDir, 'canvas', 'canvas.json'), JSON.stringify({
    schema: 'miyoo/0',
    title: 'WS Sec Demo',
    identities: [{ id: 'vip', name: 'VIP' }],
    scenes: [
      { id: 'home', title: 'Home', source: { kind: 'url', service: 'app', path: '/' } },
      { id: 'vip-board', title: 'VIP Board', source: { kind: 'url', service: 'app', path: '/vip' }, data: { identity: 'vip' } },
    ],
  }, null, 2));
  await writeFile(path.join(otherDir, 'canvas', 'canvas.json'), JSON.stringify({
    schema: 'miyoo/0',
    title: 'Other',
    scenes: [{ id: 'home', title: 'Home', source: { kind: 'url', url: 'https://example.com/' } }],
  }, null, 2));

  const app = await start({
    port: 0,
    lock: false,
    miyooHome: path.join(tmp, 'home'),
    serverMode: 'public-review',
    baseDomain: 'canvas.example.com',
    publicProtocol: 'https',
    rateLimits: { wsConcurrent: 2 },
    cloudConfig: {
      sessionSecret: 'ws-sec-secret-0123456789abcdef',
      projects: {
        demo: {
          projectDir,
          viewToken: 'demo-view',
          reviewToken: 'demo-review',
          upstreams: {
            app: { type: 'remote', target: upstreamOrigin, writePolicy: 'allow-all', allowPrivateTarget: true },
          },
        },
        other: {
          projectDir: otherDir,
          viewToken: 'other-view',
        },
      },
    },
  });
  t.after(() => app.close());

  const mainHost = 'canvas.example.com';
  const mainOrigin = 'https://canvas.example.com';
  const login = async (slug, token) => {
    const res = await rawReq(app.port, {
      method: 'POST',
      path: `/${slug}/api/auth`,
      headers: { Host: mainHost, Origin: mainOrigin, 'Sec-Fetch-Site': 'same-origin', 'Content-Type': 'application/json' },
      body: JSON.stringify({ token }),
    });
    assert.equal(res.status, 200);
    return cookiePairHeader(res.headers['set-cookie']);
  };

  const demoCookie = await login('demo', 'demo-review');
  const otherCookie = await login('other', 'other-view');

  const svcHost = `${flatServiceSubdomainLabel('app', 'demo')}.canvas.example.com`;
  const svcOrigin = `https://${svcHost}`;
  const boardOrigin = buildBoardProxyOrigin(svcOrigin, 'vip-board');
  const boardHost = new URL(boardOrigin).host;

  // 1) 未带 Cookie、伪造 Cookie 或跨项目 Cookie 发起 p-- / b-- Upgrade 一律返回 401，绝不触达上游
  for (const targetHost of [svcHost, boardHost]) {
    const noCookie = await openWsUpgrade(app.port, { headers: { Host: targetHost, Origin: `https://${targetHost}` } });
    assert.equal(noCookie.kind, 'response');
    assert.equal(noCookie.status, 401);

    const badCookie = await openWsUpgrade(app.port, {
      headers: { Host: targetHost, Origin: `https://${targetHost}`, Cookie: 'miyoo_review_session_demo=tampered.sig' },
    });
    assert.equal(badCookie.kind, 'response');
    assert.equal(badCookie.status, 401);

    const wrongProject = await openWsUpgrade(app.port, {
      headers: { Host: targetHost, Origin: `https://${targetHost}`, Cookie: otherCookie },
    });
    assert.equal(wrongProject.kind, 'response');
    assert.equal(wrongProject.status, 401);
  }
  assert.equal(seenWs.length, 0);

  // 2) 主站 Upgrade 即使持有效 commenter Cookie 仍一律物理拒绝
  const mainUpgrade = await openWsUpgrade(app.port, {
    path: '/demo/api/events',
    headers: { Host: mainHost, Origin: mainOrigin, Cookie: demoCookie },
  });
  assert.notEqual(mainUpgrade.kind, 'upgrade');
  assert.equal(seenWs.length, 0);

  // 3) 跨源 Origin 发起代理 WS Upgrade 被拒绝 403
  const crossOriginWs = await openWsUpgrade(app.port, {
    headers: { Host: svcHost, Origin: 'https://evil.example.com', Cookie: demoCookie },
  });
  assert.equal(crossOriginWs.kind, 'response');
  assert.equal(crossOriginWs.status, 403);
  assert.equal(seenWs.length, 0);

  // 4) 合法会话访问带 data.identity 的 b-- 画板子域 WS：启用场景隔离 Jar，剥离浏览器与内部 Cookie 并双向收发
  const boardWs = await openWsUpgrade(app.port, {
    path: '/live',
    headers: {
      Host: boardHost,
      Origin: boardOrigin,
      Cookie: `${demoCookie}; visitor_tok=v-alpha`,
      'X-Forwarded-For': '203.0.113.50',
    },
  });
  assert.equal(boardWs.kind, 'upgrade');
  assert.equal(boardWs.status, 101);
  t.after(() => boardWs.socket.destroy());
  assert.equal(seenWs.length, 1);
  assert.equal(seenWs[0].host, `127.0.0.1:${upstreamPort}`);
  assert.equal(seenWs[0].origin, upstreamOrigin);
  assert.equal(seenWs[0].cookie, null);

  const boardEcho = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('b-- WS 回声超时')), 3000);
    boardWs.socket.once('data', chunk => {
      clearTimeout(timer);
      resolve(chunk.toString('utf8'));
    });
    boardWs.socket.write('ping-board');
  });
  assert.equal(boardEcho, 'echo:ping-board');

  // 5) 单 IP 并发 WS 上限（wsConcurrent=2）：第 2 条成功且仅含内部 Cookie 时上游收不到 Cookie 头；第 3 条返回 429，另一 IP 不受影响，断连后名额立即释放
  const ws2 = await openWsUpgrade(app.port, {
    headers: { Host: svcHost, Origin: svcOrigin, Cookie: demoCookie, 'X-Forwarded-For': '203.0.113.50' },
  });
  assert.equal(ws2.kind, 'upgrade');
  t.after(() => ws2.socket.destroy());
  assert.equal(seenWs.length, 2);
  assert.equal(seenWs[1].cookie, null);

  const ws3Limited = await openWsUpgrade(app.port, {
    headers: { Host: svcHost, Origin: svcOrigin, Cookie: demoCookie, 'X-Forwarded-For': '203.0.113.50' },
  });
  assert.equal(ws3Limited.kind, 'response');
  assert.equal(ws3Limited.status, 429);

  const otherIpWs = await openWsUpgrade(app.port, {
    headers: { Host: svcHost, Origin: svcOrigin, Cookie: demoCookie, 'X-Forwarded-For': '203.0.113.51' },
  });
  assert.equal(otherIpWs.kind, 'upgrade');
  t.after(() => otherIpWs.socket.destroy());

  // 断开第 1 条连接并等待关闭传播后，原 IP 再次建连应恢复成功
  const closedPromise = new Promise(resolve => boardWs.socket.once('close', resolve));
  boardWs.socket.destroy();
  await closedPromise;
  await new Promise(resolve => setTimeout(resolve, 40));

  const wsAfterRelease = await openWsUpgrade(app.port, {
    headers: { Host: svcHost, Origin: svcOrigin, Cookie: demoCookie, 'X-Forwarded-For': '203.0.113.50' },
  });
  assert.equal(wsAfterRelease.kind, 'upgrade');
  assert.equal(wsAfterRelease.status, 101);
  t.after(() => wsAfterRelease.socket.destroy());
});

test('[鉴权] public-review 代理 WS 并发名额防半开泄漏：早到 FIN（P1-1）与上游非 101 拒绝（P1-2）均释放名额', async t => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'miyoo-pub-ws-leak-'));
  t.after(() => rm(tmp, { recursive: true, force: true }));

  const seenWs = [];
  let non101Count = 0;
  const upstream = http.createServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/plain' }).end('ok');
  });
  const echoSockets = new Set();
  upstream.on('upgrade', (req, socket) => {
    echoSockets.add(socket);
    socket.once('close', () => echoSockets.delete(socket));
    socket.on('end', () => socket.destroy());
    socket.on('error', () => socket.destroy());
    if (req.url === '/reject') {
      non101Count += 1;
      socket.end('HTTP/1.1 404 Not Found\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
      return;
    }
    seenWs.push({ url: req.url });
    const accept = createHash('sha1').update((req.headers['sec-websocket-key'] ?? '') + WS_PROTOCOL_GUID).digest('base64');
    socket.write(
      'HTTP/1.1 101 Switching Protocols\r\n'
      + 'Connection: Upgrade\r\n'
      + 'Upgrade: websocket\r\n'
      + `Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
    );
    socket.on('data', chunk => {
      if (!socket.destroyed) socket.write(Buffer.concat([Buffer.from('echo:'), chunk]));
    });
  });
  const closeUpstream = () => {
    for (const s of echoSockets) s.destroy();
    upstream.closeAllConnections?.();
    return new Promise(resolve => upstream.close(resolve));
  };
  await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve));
  t.after(closeUpstream);
  const upstreamPort = upstream.address().port;
  const upstreamOrigin = `http://127.0.0.1:${upstreamPort}`;

  // 同步守卫单测：readableEnded / !writable 的半开 socket 不得扣减名额或连接上游
  for (const state of [{ readableEnded: true, writable: true }, { readableEnded: false, writable: false }]) {
    let destroyed = false;
    let acquiredCalled = false;
    const fakeSocket = {
      destroyed: false,
      readableEnded: state.readableEnded,
      writable: state.writable,
      destroy() { destroyed = true; this.destroyed = true; },
      once() {},
      on() {},
    };
    const release = acquirePublicProxyUpgrade({
      request: { headers: { origin: 'https://p.example.com' } },
      socket: fakeSocket,
      expectedOrigin: 'https://p.example.com',
      rateLimiter: { acquireWs() { acquiredCalled = true; return { allowed: true, release() {} }; } },
    });
    assert.equal(release, null);
    assert.equal(destroyed, true);
    assert.equal(acquiredCalled, false);

    let proxyDestroyed = false;
    const fakeClient = {
      destroyed: false,
      readableEnded: state.readableEnded,
      writable: state.writable,
      destroy() { proxyDestroyed = true; this.destroyed = true; },
      on() {},
    };
    proxyUpgrade(
      { method: 'GET', url: '/ws', headers: { upgrade: 'websocket', host: 'p.example.com' } },
      fakeClient,
      Buffer.alloc(0),
      { id: 'app', origin: upstreamOrigin, proxyOrigin: 'https://p.example.com' },
      null,
    );
    assert.equal(proxyDestroyed, true);
  }
  assert.equal(seenWs.length, 0);

  const projectDir = path.join(tmp, 'proj');
  await mkdir(path.join(projectDir, 'canvas'), { recursive: true });
  await writeFile(path.join(projectDir, 'canvas', 'canvas.json'), JSON.stringify({
    schema: 'miyoo/0',
    title: 'WS Leak Guard',
    scenes: [{ id: 'home', title: 'Home', source: { kind: 'url', service: 'app', path: '/' } }],
  }, null, 2));

  const app = await start({
    port: 0,
    lock: false,
    miyooHome: path.join(tmp, 'home'),
    serverMode: 'public-review',
    baseDomain: 'canvas.example.com',
    publicProtocol: 'https',
    rateLimits: { wsConcurrent: 1 },
    cloudConfig: {
      sessionSecret: 'ws-leak-secret-0123456789abcdef',
      projects: {
        demo: {
          projectDir,
          viewToken: 'demo-view',
          reviewToken: 'demo-review',
          upstreams: {
            app: { type: 'remote', target: upstreamOrigin, writePolicy: 'allow-all', allowPrivateTarget: true },
          },
        },
      },
    },
  });
  t.after(() => app.close());

  const mainHost = 'canvas.example.com';
  const mainOrigin = 'https://canvas.example.com';
  const authRes = await rawReq(app.port, {
    method: 'POST',
    path: '/demo/api/auth',
    headers: { Host: mainHost, Origin: mainOrigin, 'Sec-Fetch-Site': 'same-origin', 'Content-Type': 'application/json' },
    body: JSON.stringify({ token: 'demo-view' }),
  });
  assert.equal(authRes.status, 200);
  const demoCookie = cookiePairHeader(authRes.headers['set-cookie']);

  const svcHost = `${flatServiceSubdomainLabel('app', 'demo')}.canvas.example.com`;
  const svcOrigin = `https://${svcHost}`;

  // P1-1 端到端：wsConcurrent=1 时，客户端发 Upgrade 后立即发 FIN（半开）多次，后续同 IP 合法 WS 不得被 429 阻塞
  const p11Ip = '203.0.113.80';
  for (let i = 0; i < 3; i += 1) {
    await new Promise((resolve, reject) => {
      const sock = net.connect(app.port, '127.0.0.1');
      sock.once('error', () => resolve());
      sock.once('close', resolve);
      sock.once('connect', () => {
        sock.write(
          'GET /ws HTTP/1.1\r\n'
          + `Host: ${svcHost}\r\n`
          + `Origin: ${svcOrigin}\r\n`
          + `Cookie: ${demoCookie}\r\n`
          + `X-Forwarded-For: ${p11Ip}\r\n`
          + 'Connection: Upgrade\r\n'
          + 'Upgrade: websocket\r\n'
          + 'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n'
          + 'Sec-WebSocket-Version: 13\r\n\r\n',
        );
        sock.end();
      });
      setTimeout(() => { sock.destroy(); reject(new Error('早到 FIN 连接未及时关闭')); }, 2000).unref();
    });
  }
  await new Promise(resolve => setTimeout(resolve, 40));

  const wsAfterEarlyFin = await openWsUpgrade(app.port, {
    headers: { Host: svcHost, Origin: svcOrigin, Cookie: demoCookie, 'X-Forwarded-For': p11Ip },
  });
  assert.equal(wsAfterEarlyFin.kind, 'upgrade');
  assert.equal(wsAfterEarlyFin.status, 101);
  wsAfterEarlyFin.socket.destroy();
  await new Promise(resolve => setTimeout(resolve, 40));

  // P1-2 端到端：wsConcurrent=1 时，上游返回 404（非 101）且客户端保持半开不发 FIN，服务端销毁 socket 后同 IP 合法 WS 不得被 429 阻塞
  const p12Ip = '203.0.113.81';
  const raw404 = await new Promise((resolve, reject) => {
    const sock = net.connect({ port: app.port, host: '127.0.0.1', allowHalfOpen: true });
    let data = '';
    const timer = setTimeout(() => {
      sock.destroy();
      reject(new Error('上游非 101 拒绝后半开客户端未在预期时间内收到响应'));
    }, 2000);
    sock.on('data', chunk => { data += chunk.toString('utf8'); });
    sock.once('error', () => { clearTimeout(timer); resolve(data); });
    sock.once('end', () => {
      clearTimeout(timer);
      // 故意不调用 sock.end()/sock.destroy()，保持客户端半开直到测试结束
      t.after(() => sock.destroy());
      resolve(data);
    });
    sock.once('connect', () => {
      sock.write(
        'GET /reject HTTP/1.1\r\n'
        + `Host: ${svcHost}\r\n`
        + `Origin: ${svcOrigin}\r\n`
        + `Cookie: ${demoCookie}\r\n`
        + `X-Forwarded-For: ${p12Ip}\r\n`
        + 'Connection: Upgrade\r\n'
        + 'Upgrade: websocket\r\n'
        + 'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n'
        + 'Sec-WebSocket-Version: 13\r\n\r\n',
      );
    });
  });
  assert.match(raw404, /^HTTP\/1\.1 404 Upgrade Rejected\r\n/);
  assert.equal(non101Count, 1);
  // 等待服务端回调/兜底销毁完成并触发名额释放
  await new Promise(resolve => setTimeout(resolve, 60));

  const wsAfterNon101 = await openWsUpgrade(app.port, {
    headers: { Host: svcHost, Origin: svcOrigin, Cookie: demoCookie, 'X-Forwarded-For': p12Ip },
  });
  assert.equal(wsAfterNon101.kind, 'upgrade');
  assert.equal(wsAfterNon101.status, 101);
  t.after(() => wsAfterNon101.socket.destroy());
});

