import assert from 'node:assert/strict';
import http from 'node:http';
import { cp, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { SCHEMA_VERSION } from '@miyoo/schema';
import { start } from '../src/server.mjs';
import { projectIdFor } from '../src/domains/kernel/project-location.mjs';
import { createMockHitTracker, saveMockProfile, validateMockProfileIssues } from '../src/domains/surfaces/mock-engine.mjs';
import { buildScenarioProxyContext, createMainCookieMirror } from '../src/domains/proxy-snapshot/proxy-scenarios.mjs';
import { buildCloudProfile, loadCloudConfig } from '../src/domains/security-public/cloud-config.mjs';
import { proxyRequest, proxyRuntime } from '../src/domains/proxy-snapshot/proxy.mjs';

const exampleCanvas = new URL('./fixtures/schema-v0/canvas', import.meta.url);

function httpRequest(port, reqPath, { method = 'GET', headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: reqPath, method, headers }, res => {
      const chunks = [];
      res.on('data', chunk => chunks.push(chunk));
      res.once('end', () => resolve({
        status: res.statusCode,
        headers: res.headers,
        body: Buffer.concat(chunks).toString('utf8'),
      }));
    });
    req.on('error', reject);
    req.end();
  });
}

async function createMockFixture(t, { services, scenes, handler, mocks = [] }) {
  const dir = await mkdtemp(path.join(tmpdir(), 'miyoo-mock-v2-'));
  const miyooHomeDir = path.join(dir, 'miyoo-home');
  const projectDir = path.join(dir, 'shop');
  const profileDir = path.join(dir, 'profile');
  await Promise.all([
    cp(exampleCanvas, path.join(projectDir, 'canvas'), { recursive: true }),
    mkdir(profileDir, { recursive: true }),
    mkdir(miyooHomeDir, { recursive: true }),
  ]);

  const upstream = http.createServer(handler);
  await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve));
  const upstreamOrigin = `http://127.0.0.1:${upstream.address().port}`;
  const projectId = projectIdFor(projectDir);

  await writeFile(path.join(projectDir, 'canvas', 'canvas.json'), JSON.stringify({
    schema: SCHEMA_VERSION,
    title: 'Mock 二期测试',
    identities: [{ id: 'vip', name: 'VIP' }],
    scenes,
  }, null, 2));

  for (const mock of mocks) {
    await saveMockProfile(path.join(projectDir, 'canvas'), { schema: SCHEMA_VERSION, ...mock });
  }

  await writeFile(path.join(profileDir, 'profile.json'), JSON.stringify({
    schema: SCHEMA_VERSION,
    id: projectId,
    slug: 'shop',
    services: services.map(svc => ({ ...svc, origin: upstreamOrigin })),
    identities: {
      vip: { cookies: { sid: 'vip-sid-001' } },
    },
  }, null, 2));

  const app = await start({ project: projectDir, profile: profileDir, port: 0, miyooHome: miyooHomeDir });
  t.after(async () => {
    app.server.closeAllConnections();
    upstream.closeAllConnections();
    await Promise.all([
      app.close(),
      new Promise(resolve => upstream.close(resolve)),
    ]);
    await rm(dir, { recursive: true, force: true });
  });

  const canvasHost = `miyoo.localhost:${app.port}`;
  const serviceHost = id => `${id}.shop.${canvasHost}`;
  const boardHost = (boardId, id = 'shop-web') => `b--${boardId}.${serviceHost(id)}`;

  return { dir, projectDir, app, serviceHost, boardHost };
}

test('[隔离] main-cookie-mirror：主域捕获 Cookie 与 Set-Cookie，支持过期删除且隔离画板优先覆盖', async t => {
  const f = await createMockFixture(t, {
    services: [{ id: 'shop-web' }],
    scenes: [
      { id: 'mock-only', title: '仅Mock', source: { kind: 'url', service: 'shop-web', path: '/' }, data: { mock: 'm1' } },
      { id: 'with-identity', title: '带身份', source: { kind: 'url', service: 'shop-web', path: '/' }, data: { identity: 'vip', mock: 'm1' } },
    ],
    mocks: [
      { id: 'm1', name: 'm1', rules: [{ match: { path: '/api/mocked' }, mode: 'replace', body: { ok: true } }] },
    ],
    handler: (req, res) => {
      if (req.url === '/api/login') {
        res.writeHead(200, {
          'Content-Type': 'application/json',
          'Set-Cookie': ['token=from-main; Path=/; HttpOnly', 'temp=old; Path=/'],
        });
        return res.end('{"ok":true}');
      }
      if (req.url === '/api/logout-temp') {
        res.writeHead(200, {
          'Content-Type': 'application/json',
          'Set-Cookie': ['temp=; Path=/; Max-Age=0', 'expired=gone; Path=/; Expires=Thu, 01 Jan 1970 00:00:00 GMT'],
        });
        return res.end('{"ok":true}');
      }
      if (req.url === '/api/board-set') {
        res.writeHead(200, {
          'Content-Type': 'application/json',
          'Set-Cookie': ['token=from-board-resp; Path=/'],
        });
        return res.end('{"ok":true}');
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ cookie: req.headers.cookie ?? '' }));
    },
  });

  // 主预览域请求 Cookie 与响应 Set-Cookie 被记录
  await httpRequest(f.app.port, '/api/login', {
    headers: { Host: f.serviceHost('shop-web'), Cookie: 'from_req=abc; shared=main' },
  });

  // 仅挂 data.mock 的画板自动继承主域 Cookie，画板自有 Cookie 优先覆盖
  const inherited = JSON.parse((await httpRequest(f.app.port, '/api/me', {
    headers: { Host: f.boardHost('mock-only'), Cookie: 'shared=board; board_only=1' },
  })).body);
  assert.match(inherited.cookie, /token=from-main/);
  assert.match(inherited.cookie, /from_req=abc/);
  assert.match(inherited.cookie, /temp=old/);
  assert.match(inherited.cookie, /shared=board/);
  assert.match(inherited.cookie, /board_only=1/);
  assert.doesNotMatch(inherited.cookie, /shared=main/);

  // 隔离画板的 Set-Cookie 不会反向污染主域镜像
  await httpRequest(f.app.port, '/api/board-set', { headers: { Host: f.boardHost('mock-only') } });
  const afterBoardSet = JSON.parse((await httpRequest(f.app.port, '/api/me', {
    headers: { Host: f.boardHost('mock-only') },
  })).body);
  assert.match(afterBoardSet.cookie, /token=from-main/);
  assert.doesNotMatch(afterBoardSet.cookie, /from-board-resp/);

  // 主域 Max-Age=0 删除后，mock 画板不再继承被删 Cookie
  await httpRequest(f.app.port, '/api/logout-temp', { headers: { Host: f.serviceHost('shop-web') } });
  const afterDelete = JSON.parse((await httpRequest(f.app.port, '/api/me', {
    headers: { Host: f.boardHost('mock-only') },
  })).body);
  assert.match(afterDelete.cookie, /token=from-main/);
  assert.doesNotMatch(afterDelete.cookie, /temp=old/);
  assert.doesNotMatch(afterDelete.cookie, /expired=gone/);

  // 显式绑定 data.identity 的画板绝不继承主域 Cookie
  const identityRes = JSON.parse((await httpRequest(f.app.port, '/api/me', {
    headers: { Host: f.boardHost('with-identity') },
  })).body);
  assert.equal(identityRes.cookie, 'sid=vip-sid-001');
});

test('[隔离] main-cookie-mirror：公网模式、defaultIdentity 与 shareCookies=false 禁用继承', () => {
  const mirror = createMainCookieMirror();
  mirror.observeRequestCookie('shop-web', 'sid=main-secret');

  const board = { id: 'mock-only' };
  const baseRouting = { mocks: new Map([['m1', { id: 'm1', rules: [] }]]), profileIdentities: {} };

  const pubCtx = buildScenarioProxyContext({
    resolved: { board, mockId: 'm1', service: { id: 'shop-web', shareCookies: true } },
    routing: baseRouting,
    mainCookieMirror: mirror,
    isPublicReview: true,
  });
  assert.equal(pubCtx.mergeInheritedCookies, null);

  const pubMainCtx = buildScenarioProxyContext({
    resolved: { board: null, service: { id: 'shop-web', shareCookies: true } },
    routing: baseRouting,
    mainCookieMirror: mirror,
    isPublicReview: true,
  });
  assert.equal(pubMainCtx.observeMainRequestCookie, null);
  assert.equal(pubMainCtx.recordSetCookies, null);

  const defaultIdCtx = buildScenarioProxyContext({
    resolved: { board, mockId: 'm1', service: { id: 'shop-web', shareCookies: true, defaultIdentity: 'vip' } },
    routing: baseRouting,
    mainCookieMirror: mirror,
    isPublicReview: false,
  });
  assert.equal(defaultIdCtx.mergeInheritedCookies, null);

  const noShareCtx = buildScenarioProxyContext({
    resolved: { board, mockId: 'm1', service: { id: 'shop-web', shareCookies: false } },
    routing: baseRouting,
    mainCookieMirror: mirror,
    isPublicReview: false,
  });
  assert.equal(noShareCtx.mergeInheritedCookies, null);

  const noShareMainCtx = buildScenarioProxyContext({
    resolved: { board: null, service: { id: 'shop-web', shareCookies: false } },
    routing: baseRouting,
    mainCookieMirror: mirror,
    isPublicReview: false,
  });
  assert.equal(noShareMainCtx.observeMainRequestCookie, null);
  assert.equal(noShareMainCtx.recordSetCookies, null);
});

test('[业务] mock-engine：校验 skipFirst 与 times 仅接受合法整数', () => {
  const base = { schema: SCHEMA_VERSION, id: 'm1', rules: [{ match: { path: '/api/a' }, mode: 'replace', body: {} }] };
  assert.deepEqual(validateMockProfileIssues({ ...base, rules: [{ ...base.rules[0], skipFirst: 0, times: 1 }] }), []);
  assert.ok(validateMockProfileIssues({ ...base, rules: [{ ...base.rules[0], skipFirst: -1 }] }).length > 0);
  assert.ok(validateMockProfileIssues({ ...base, rules: [{ ...base.rules[0], skipFirst: 1.5 }] }).length > 0);
  assert.ok(validateMockProfileIssues({ ...base, rules: [{ ...base.rules[0], skipFirst: '1' }] }).length > 0);
  assert.ok(validateMockProfileIssues({ ...base, rules: [{ ...base.rules[0], times: 0 }] }).length > 0);
  assert.ok(validateMockProfileIssues({ ...base, rules: [{ ...base.rules[0], times: -2 }] }).length > 0);
  assert.ok(validateMockProfileIssues({ ...base, rules: [{ ...base.rules[0], times: 2.2 }] }).length > 0);
});

test('[业务] mock-engine：skipFirst + times 按次数生效并在主文档刷新与 ETag 变更时清零', async t => {
  let upstreamSeq = 0;
  const f = await createMockFixture(t, {
    services: [{ id: 'shop-web' }],
    scenes: [
      { id: 'counted', title: '计数画板', source: { kind: 'url', service: 'shop-web', path: '/' }, data: { mock: 'm-count' } },
    ],
    mocks: [
      {
        id: 'm-count',
        name: '计数方案',
        rules: [
          { id: 'limited', match: { path: '/api/step' }, mode: 'replace', skipFirst: 1, times: 2, body: { source: 'mock' } },
          { id: 'always', match: { path: '/api/always' }, mode: 'replace', body: { source: 'always-mock' } },
        ],
      },
    ],
    handler: (req, res) => {
      if (req.url === '/') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        return res.end('<!doctype html><html><body>page</body></html>');
      }
      upstreamSeq += 1;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ source: 'upstream', seq: upstreamSeq }));
    },
  });

  const host = f.boardHost('counted');
  const hit = async p => JSON.parse((await httpRequest(f.app.port, p, { headers: { Host: host } })).body);

  // skipFirst: 1, times: 2 → 第 1 次真实，第 2/3 次 mock，第 4 次真实
  assert.equal((await hit('/api/step')).source, 'upstream');
  assert.equal((await hit('/api/step')).source, 'mock');
  assert.equal((await hit('/api/step')).source, 'mock');
  assert.equal((await hit('/api/step')).source, 'upstream');
  // 未设置 skipFirst/times 的规则不受影响
  assert.equal((await hit('/api/always')).source, 'always-mock');
  assert.equal((await hit('/api/always')).source, 'always-mock');

  // 重新加载主 HTML 文档 → 自动清零重置
  const htmlRes = await httpRequest(f.app.port, '/', {
    headers: { Host: host, 'Sec-Fetch-Dest': 'document', Accept: 'text/html' },
  });
  assert.equal(htmlRes.status, 200);
  assert.equal((await hit('/api/step')).source, 'upstream');
  assert.equal((await hit('/api/step')).source, 'mock');

  // 项目 mock 配置变更（ETag 变更）→ 自动清零重置
  await saveMockProfile(path.join(f.projectDir, 'canvas'), {
    schema: SCHEMA_VERSION,
    id: 'm-count',
    name: '计数方案-更新',
    rules: [
      { id: 'limited', match: { path: '/api/step' }, mode: 'replace', skipFirst: 1, times: 1, body: { source: 'mock-v2' } },
    ],
  });
  assert.equal((await hit('/api/step')).source, 'upstream');
  assert.equal((await hit('/api/step')).source, 'mock-v2');
  assert.equal((await hit('/api/step')).source, 'upstream');
});

test('[业务] mock-engine：静态上游服务刷新画板 HTML 主文档时重置 skipFirst/times 计数（#190）', async t => {
  const staticDir = await mkdtemp(path.join(tmpdir(), 'miyoo-static-mock-'));
  await writeFile(path.join(staticDir, 'index.html'), '<!doctype html><html><body>STATIC_PAGE</body></html>');
  await writeFile(path.join(staticDir, 'data.json'), JSON.stringify({ source: 'static-file' }));

  const cfg = await loadCloudConfig({
    cloudConfig: {
      projects: {
        demo: {
          upstreams: {
            'static-web': { type: 'static', root: staticDir, spaFallback: true },
          },
        },
      },
    },
  });
  const routing = proxyRuntime(buildCloudProfile(cfg.projects.get('demo'), 'demo'), 'canvas.example.com', [], 'demo', {
    publicProtocol: 'https',
    flatSubdomains: true,
  });
  const mockProfile = {
    id: 'm-static',
    rules: [
      { id: 'once', match: { path: '/data.json' }, mode: 'replace', skipFirst: 1, times: 1, body: { source: 'mock' } },
    ],
  };
  const mockHitTracker = createMockHitTracker();
  const boardId = 'static-counted';
  const proxyServer = http.createServer((req, res) => {
    const svc = routing.services.get(req.headers.host);
    if (!svc) return res.writeHead(421).end('bad host');
    proxyRequest(req, res, svc, routing, {
      boardId,
      mockProfile,
      mockHitTracker,
      resetMockHits: () => mockHitTracker.resetBoard(boardId),
      isPc: false,
      safeArea: { top: 0, right: 0, bottom: 0, left: 0 },
    });
  });
  await new Promise(resolve => proxyServer.listen(0, '127.0.0.1', resolve));
  const port = proxyServer.address().port;
  t.after(async () => {
    proxyServer.closeAllConnections();
    await new Promise(resolve => proxyServer.close(resolve));
    await rm(staticDir, { recursive: true, force: true });
  });

  const host = [...routing.services.keys()][0];
  const hit = async p => JSON.parse((await httpRequest(port, p, { headers: { Host: host } })).body);

  // skipFirst: 1, times: 1 → 第 1 次读静态文件，第 2 次命中 mock，第 3 次回到静态文件
  assert.equal((await hit('/data.json')).source, 'static-file');
  assert.equal((await hit('/data.json')).source, 'mock');
  assert.equal((await hit('/data.json')).source, 'static-file');

  // 非主文档请求（XHR 拉 HTML）不触发重置
  await httpRequest(port, '/', {
    headers: { Host: host, 'X-Requested-With': 'XMLHttpRequest' },
  });
  assert.equal((await hit('/data.json')).source, 'static-file');

  // 刷新画板 HTML 主文档（iframe/document 导航）→ 自动清零计数重新按 skipFirst/times 生效
  const htmlRes = await httpRequest(port, '/', {
    headers: { Host: host, 'Sec-Fetch-Dest': 'iframe', Accept: 'text/html' },
  });
  assert.equal(htmlRes.status, 200);
  assert.equal((await hit('/data.json')).source, 'static-file');
  assert.equal((await hit('/data.json')).source, 'mock');
  assert.equal((await hit('/data.json')).source, 'static-file');
});
