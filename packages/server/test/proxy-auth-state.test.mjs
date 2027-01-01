import assert from 'node:assert/strict';
import http from 'node:http';
import test from 'node:test';
import { SCHEMA_VERSION } from '@miyoo/schema';
import { createLoginMonitor } from '../src/bridge/login-monitor.js';
import { loadCloudConfig } from '../src/domains/security-public/cloud-config.mjs';
import { proxyRequest, proxyRuntime } from '../src/domains/proxy-snapshot/proxy.mjs';
import {
  buildAuthStateConnectSrc,
  buildServiceLoginSummary,
  handleAuthStateRequest,
  shouldNotifyAuthChanged,
} from '../src/domains/proxy-snapshot/proxy-auth-state.mjs';
import { buildCanvasApiResponse } from '../src/domains/security-public/public-review-guard.mjs';

function createMockResponse() {
  let statusCode = null;
  let headers = {};
  let body = '';
  return {
    destroyed: false,
    headersSent: false,
    writeHead(code, h = {}) {
      statusCode = code;
      headers = { ...h };
      this.headersSent = true;
      return this;
    },
    end(chunk = '') {
      if (chunk) body += String(chunk);
    },
    snapshot() {
      return { statusCode, headers, body };
    },
  };
}

const baseService = {
  id: 'app',
  proxy: true,
  proxyOrigin: 'https://p--app--demo.canvas.example.com',
  loginPath: '/login',
  loggedInCookie: 'app_session_id',
  credentialMode: 'visitor-login',
};

const baseRuntime = {
  canvasOrigin: 'https://canvas.example.com',
};

test('[鉴权] proxy-auth-state：未授权公网请求 → 返回 401', () => {
  const res = createMockResponse();
  handleAuthStateRequest(
    { method: 'GET', headers: { cookie: 'app_session_id=top-secret-value' } },
    res,
    baseService,
    baseRuntime,
    { isPublicReview: true, publicSession: null },
  );
  const snap = res.snapshot();
  assert.equal(snap.statusCode, 401);
  assert.doesNotMatch(snap.body, /top-secret-value/);
  assert.doesNotMatch(snap.body, /app_session_id/);
});

test('[鉴权] proxy-auth-state：已授权探测 → 返回布尔且绝不泄露 Cookie 值或名称', () => {
  const resHit = createMockResponse();
  handleAuthStateRequest(
    {
      method: 'GET',
      headers: {
        origin: baseRuntime.canvasOrigin,
        cookie: 'captcha_tmp=123; app_session_id=super-secret-token-xyz',
      },
    },
    resHit,
    baseService,
    baseRuntime,
    { isPublicReview: true, publicSession: { role: 'viewer' } },
  );
  const hit = resHit.snapshot();
  assert.equal(hit.statusCode, 200);
  assert.deepEqual(JSON.parse(hit.body), { ok: true, hasLoginCookie: true });
  assert.equal(hit.headers['Access-Control-Allow-Origin'], baseRuntime.canvasOrigin);
  assert.equal(hit.headers['Access-Control-Allow-Credentials'], 'true');
  assert.equal(hit.headers.Vary, 'Origin');
  assert.doesNotMatch(hit.body, /super-secret-token-xyz|app_session_id|captcha_tmp/);

  const resMiss = createMockResponse();
  handleAuthStateRequest(
    { method: 'GET', headers: { cookie: 'captcha_tmp=only-captcha' } },
    resMiss,
    baseService,
    baseRuntime,
    { isPublicReview: true, publicSession: { role: 'viewer' } },
  );
  assert.deepEqual(JSON.parse(resMiss.snapshot().body), { ok: true, hasLoginCookie: false });
});

test('[鉴权] proxy-auth-state：未配 loggedInCookie 或 scenario-only → 返回 null', () => {
  const resNoCookie = createMockResponse();
  handleAuthStateRequest(
    { method: 'GET', headers: { cookie: 'app_session_id=abc' } },
    resNoCookie,
    { ...baseService, loggedInCookie: undefined },
    baseRuntime,
    { isPublicReview: true, publicSession: { role: 'viewer' } },
  );
  assert.deepEqual(JSON.parse(resNoCookie.snapshot().body), { ok: true, hasLoginCookie: null });

  const resScenario = createMockResponse();
  handleAuthStateRequest(
    { method: 'GET', headers: { cookie: 'app_session_id=abc' } },
    resScenario,
    { ...baseService, credentialMode: 'scenario-only' },
    baseRuntime,
    { isPublicReview: true, publicSession: { role: 'viewer' } },
  );
  assert.deepEqual(JSON.parse(resScenario.snapshot().body), { ok: true, hasLoginCookie: null });
});

test('[鉴权] proxy-auth-state：跨源 CORS 仅精确放行画布主源，拒绝第三方 Origin 与非 GET', () => {
  const evilRes = createMockResponse();
  handleAuthStateRequest(
    { method: 'GET', headers: { origin: 'https://evil.example.com' } },
    evilRes,
    baseService,
    baseRuntime,
    { isPublicReview: false },
  );
  assert.equal(evilRes.snapshot().statusCode, 403);

  const preflightOk = createMockResponse();
  handleAuthStateRequest(
    { method: 'OPTIONS', headers: { origin: baseRuntime.canvasOrigin } },
    preflightOk,
    baseService,
    baseRuntime,
    { isPublicReview: true, publicSession: { role: 'viewer' } },
  );
  assert.equal(preflightOk.snapshot().statusCode, 204);
  assert.equal(preflightOk.snapshot().headers['Access-Control-Allow-Origin'], baseRuntime.canvasOrigin);
  assert.equal(preflightOk.snapshot().headers['Access-Control-Allow-Credentials'], 'true');

  const postRes = createMockResponse();
  handleAuthStateRequest(
    { method: 'POST', headers: {} },
    postRes,
    baseService,
    baseRuntime,
    { isPublicReview: false },
  );
  assert.equal(postRes.snapshot().statusCode, 405);

  const crossSiteNoOrigin = createMockResponse();
  handleAuthStateRequest(
    { method: 'GET', headers: { 'sec-fetch-site': 'cross-site' } },
    crossSiteNoOrigin,
    baseService,
    baseRuntime,
    { isPublicReview: false },
  );
  assert.equal(crossSiteNoOrigin.snapshot().statusCode, 403);

  const crossSiteOptions = createMockResponse();
  handleAuthStateRequest(
    { method: 'OPTIONS', headers: { 'sec-fetch-site': 'cross-site' } },
    crossSiteOptions,
    baseService,
    baseRuntime,
    { isPublicReview: false },
  );
  assert.equal(crossSiteOptions.snapshot().statusCode, 403);
});

test('[隔离] cloud-config 与 runtime.services：排除 scenario-only、defaultIdentity 与 static 上游登录入口', async () => {
  const validCfg = await loadCloudConfig({
    cloudConfig: {
      sessionSecret: 'a-very-strong-test-secret-value-1234',
      projects: {
        demo: {
          viewToken: 'view-tok-123456',
          reviewToken: 'review-tok-123456',
          upstreams: {
            app: {
              type: 'remote',
              target: 'https://staging.example.com',
              credentialMode: 'visitor-login',
              loginPath: '/login',
              loggedInCookie: 'sid',
            },
            locked: {
              type: 'remote',
              target: 'https://locked.example.com',
              credentialMode: 'scenario-only',
              loginPath: '/login',
              loggedInCookie: 'sid',
            },
            preset: {
              type: 'remote',
              target: 'https://preset.example.com',
              credentialMode: 'none',
              defaultIdentity: 'tester',
              loginPath: '/login',
              loggedInCookie: 'sid',
            },
            staticdocs: {
              type: 'static',
              root: './dist',
              loginPath: '/login',
              loggedInCookie: 'sid',
            },
          },
        },
      },
    },
  });
  const appSvc = validCfg.projects.get('demo').upstreams.get('app');
  const lockedSvc = validCfg.projects.get('demo').upstreams.get('locked');
  const presetSvc = validCfg.projects.get('demo').upstreams.get('preset');
  const staticSvc = validCfg.projects.get('demo').upstreams.get('staticdocs');
  assert.deepEqual(buildServiceLoginSummary(appSvc), { loginPath: '/login', hasLoggedInCookieCheck: true });
  assert.deepEqual(buildServiceLoginSummary(lockedSvc), {});
  assert.deepEqual(buildServiceLoginSummary(presetSvc), {});
  assert.deepEqual(buildServiceLoginSummary(staticSvc), {});
  assert.equal('loginPath' in presetSvc, false);
  assert.equal('loggedInCookie' in presetSvc, false);
  assert.equal('loginPath' in staticSvc, false);
  assert.equal('loggedInCookie' in staticSvc, false);

  const routing = proxyRuntime(
    { schema: SCHEMA_VERSION, id: 'demo', slug: 'demo', services: [appSvc, lockedSvc, presetSvc, staticSvc] },
    'canvas.example.com',
    [],
    'demo',
    { publicProtocol: 'https', flatSubdomains: true, isPublicReview: true },
  );
  const apiPayload = buildCanvasApiResponse({
    data: { canvas: { scenes: [] } },
    routing,
    meta: { slug: 'demo', title: 'Demo' },
    isPublicReview: true,
    session: { role: 'viewer', viewerAuthorId: 'anon-1' },
    sessionSecret: 'a-very-strong-test-secret-value-1234',
  });
  const byId = new Map(apiPayload.runtime.services.map(item => [item.id, item]));
  assert.equal(byId.get('app').loginPath, '/login');
  assert.equal(byId.get('app').hasLoggedInCookieCheck, true);
  assert.equal('loggedInCookie' in byId.get('app'), false);
  assert.equal('loginPath' in byId.get('locked'), false);
  assert.equal('loginPath' in byId.get('preset'), false);
  assert.equal('loginPath' in byId.get('staticdocs'), false);

  await assert.rejects(
    () => loadCloudConfig({
      cloudConfig: {
        sessionSecret: 'a-very-strong-test-secret-value-1234',
        projects: {
          demo: {
            viewToken: 'view-tok-123456',
            reviewToken: 'review-tok-123456',
            upstreams: {
              app: { type: 'remote', target: 'https://staging.example.com', loginPath: 'https://evil.example/login' },
            },
          },
        },
      },
    }),
    /loginPath/,
  );

  await assert.rejects(
    () => loadCloudConfig({
      cloudConfig: {
        sessionSecret: 'a-very-strong-test-secret-value-1234',
        projects: {
          demo: {
            viewToken: 'view-tok-123456',
            reviewToken: 'review-tok-123456',
            upstreams: {
              app: { type: 'remote', target: 'https://staging.example.com', loginPath: '/login', loggedInCookie: '__host-miyoo_sid' },
            },
          },
        },
      },
    }),
    /loggedInCookie/,
  );
});

test('[业务] login-monitor：readyState 为 complete 晚挂载时 → 立即补报路由与登录态', async t => {
  const prevWindow = globalThis.window;
  const prevDocument = globalThis.document;
  const prevLocation = globalThis.location;
  const prevFetch = globalThis.fetch;
  const prevHistory = globalThis.history;
  t.after(() => {
    globalThis.window = prevWindow;
    globalThis.document = prevDocument;
    globalThis.location = prevLocation;
    globalThis.fetch = prevFetch;
    globalThis.history = prevHistory;
  });

  const posted = [];
  const fetched = [];
  let resolveAuthState;
  const authStatePosted = new Promise(resolve => { resolveAuthState = resolve; });
  const parentWin = {
    postMessage: (msg, origin) => {
      posted.push({ msg, origin });
      if (msg?.type === 'auth-state') resolveAuthState();
    },
  };
  const fakeWin = {
    parent: parentWin,
    top: parentWin,
    addEventListener: () => {},
    fetch: async url => {
      fetched.push(url);
      return { ok: true, json: async () => ({ ok: true, hasLoginCookie: false }) };
    },
  };
  globalThis.window = fakeWin;
  globalThis.document = { readyState: 'complete' };
  globalThis.location = { href: 'https://p--app--demo.canvas.example.com/login', origin: 'https://p--app--demo.canvas.example.com', pathname: '/login', search: '', hash: '' };
  globalThis.fetch = fakeWin.fetch;
  globalThis.history = {};

  createLoginMonitor(
    { later: () => 0, unlater: () => {}, loadError: null },
    { canvasOrigin: 'https://canvas.example.com', binding: undefined },
  );
  await authStatePosted;

  assert.deepEqual(fetched, ['/__miyoo/auth-state']);
  assert.ok(posted.some(entry => entry.msg.type === 'login-route' && entry.msg.route === '/login'));
  assert.ok(posted.some(entry => entry.msg.type === 'auth-state' && entry.msg.hasLoginCookie === false));
});

test('[鉴权] proxy-auth-state：buildAuthStateConnectSrc 精确放行配齐 loginPath 与 loggedInCookie 的代理源', () => {
  const routing = {
    summary: {
      services: [
        { id: 'shop', proxy: true, proxyOrigin: 'https://p--shop--demo.canvas.example.com', loginPath: '/login', hasLoggedInCookieCheck: true },
        { id: 'dup', proxy: true, proxyOrigin: 'https://p--shop--demo.canvas.example.com/', loginPath: '/login', hasLoggedInCookieCheck: true },
        { id: 'no-cookie', proxy: true, proxyOrigin: 'https://p--nocookie--demo.canvas.example.com', loginPath: '/login', hasLoggedInCookieCheck: false },
        { id: 'direct', proxy: false, proxyOrigin: 'https://p--direct--demo.canvas.example.com', loginPath: '/login', hasLoggedInCookieCheck: true },
        { id: 'locked', proxy: true, proxyOrigin: 'https://p--locked--demo.canvas.example.com', loginPath: '/login', hasLoggedInCookieCheck: true, credentialMode: 'scenario-only' },
        { id: 'wildcard', proxy: true, proxyOrigin: 'https://*.canvas.example.com', loginPath: '/login', hasLoggedInCookieCheck: true },
      ],
    },
  };
  assert.equal(buildAuthStateConnectSrc(routing), "'self' https://p--shop--demo.canvas.example.com");
  assert.equal(buildAuthStateConnectSrc(null), null);
  assert.equal(buildAuthStateConnectSrc({ summary: { services: [{ id: 'no-cookie', proxy: true, proxyOrigin: 'https://p--nc.example.com', loginPath: '/login', hasLoggedInCookieCheck: false }] } }), null);
});

test('[代理] proxy-auth-state：追踪/CSRF/同值 Set-Cookie 不触发 onAuthChanged，命中 loggedInCookie 才触发且 b-- 隔离板仅失效自身（#198）', async t => {
  const svcWithLogin = { id: 'shop-web', loggedInCookie: 'sid', shareCookies: true };
  // 1) 规则单测：_ga / CSRF / 无关 Cookie / 同值续期均不触发，真实值或存活态变更才触发
  assert.equal(shouldNotifyAuthChanged({ setCookies: ['_ga=GA1.2.123; Path=/'], service: svcWithLogin }), false);
  assert.equal(shouldNotifyAuthChanged({ setCookies: ['csrf_token=xyz; Path=/'], service: { id: 'shop-web' } }), false);
  assert.equal(shouldNotifyAuthChanged({ setCookies: ['_ga=GA1.2.999; Path=/'], service: { id: 'shop-web' } }), false);
  assert.equal(shouldNotifyAuthChanged({ setCookies: ['sid=v1; Path=/'], requestCookieHeader: 'sid=v1', service: svcWithLogin }), false);
  assert.equal(shouldNotifyAuthChanged({ setCookies: ['sid=v1; Path=/', '_ga=new; Path=/'], requestCookieHeader: 'sid=v1', service: svcWithLogin, observedChanged: true }), false);
  assert.equal(shouldNotifyAuthChanged({ setCookies: ['sid=v2; Path=/'], requestCookieHeader: 'sid=v1', service: svcWithLogin }), true);
  assert.equal(shouldNotifyAuthChanged({ setCookies: ['sid=; Max-Age=0; Path=/'], requestCookieHeader: 'sid=v1', service: svcWithLogin }), true);
  assert.equal(shouldNotifyAuthChanged({ setCookies: ['sid=; Max-Age=0; Path=/'], requestCookieHeader: '', service: svcWithLogin }), false);
  assert.equal(shouldNotifyAuthChanged({ setCookies: ['token=abc; Path=/'], requestCookieHeader: '', service: { id: 'shop-web' }, observedChanged: false }), false);

  // 2) 代理端到端：主预览域与 b-- 隔离板 Set-Cookie 行为验证
  const upstream = http.createServer((req, res) => {
    if (req.url === '/track') return res.writeHead(200, { 'Set-Cookie': ['_ga=GA1.2.1; Path=/', 'csrf_token=tok1; Path=/'] }).end('ok');
    if (req.url === '/renew') return res.writeHead(200, { 'Set-Cookie': 'sid=v1; Path=/' }).end('ok');
    if (req.url === '/login') return res.writeHead(200, { 'Set-Cookie': 'sid=v2; Path=/' }).end('ok');
    res.writeHead(404).end();
  });
  await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => upstream.close(resolve)));

  const calls = [];
  let currentMode = 'shared';
  const baseService = {
    id: 'shop-web',
    origin: 'http://127.0.0.1:' + upstream.address().port,
    proxyOrigin: 'http://shop-web.demo.localhost:47699',
    loggedInCookie: 'sid',
    shareCookies: true,
  };
  const isolatedService = { ...baseService, proxyOrigin: 'http://b--vip.shop-web.demo.localhost:47699' };
  const runtime = { canvasOrigin: 'http://localhost:47699', policy: {} };
  const proxyServer = http.createServer((req, res) => {
    const isIso = currentMode === 'isolated';
    proxyRequest(req, res, isIso ? isolatedService : baseService, runtime, {
      boardId: isIso ? 'vip-board' : '',
      isIsolatedBoardSubdomain: isIso,
      onAuthChanged: (serviceId, includeShared, meta) => calls.push({ serviceId, includeShared, meta }),
    });
  });
  await new Promise(resolve => proxyServer.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => proxyServer.close(resolve)));

  const hit = (reqPath, cookie = '') => new Promise((resolve, reject) => {
    const r = http.request({
      host: '127.0.0.1',
      port: proxyServer.address().port,
      path: reqPath,
      headers: cookie ? { Cookie: cookie } : {},
    }, res => {
      res.resume();
      res.on('end', () => resolve(res.statusCode));
    });
    r.on('error', reject);
    r.end();
  });

  await hit('/track');
  await hit('/renew', 'sid=v1');
  assert.equal(calls.length, 0, '_ga/CSRF 与同值续期不应触发 onAuthChanged');

  await hit('/login', 'sid=v1');
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0], { serviceId: 'shop-web', includeShared: true, meta: undefined });

  currentMode = 'isolated';
  await hit('/login', 'sid=v1');
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[1], {
    serviceId: 'shop-web',
    includeShared: false,
    meta: { boardId: 'vip-board', isolatedBoardId: 'vip-board' },
  });
});

test('[鉴权] proxy-auth-state：buildAuthStateConnectSrc 本机/公网双模式与 configHash 登录字段联动', () => {
  const localRouting = proxyRuntime(
    {
      schema: SCHEMA_VERSION,
      id: 'demo',
      slug: 'demo',
      services: [
        { id: 'unconfigured', origin: 'http://127.0.0.1:5173', proxy: true },
        { id: 'configured', origin: 'http://127.0.0.1:5174', proxy: true, loginPath: '/login', loggedInCookie: 'sid' },
        { id: 'direct', origin: 'http://127.0.0.1:5175', proxy: false },
        { id: 'locked', origin: 'http://127.0.0.1:5176', credentialMode: 'scenario-only' },
        { id: 'seeded', origin: 'http://127.0.0.1:5177', defaultIdentity: 'tester' },
      ],
    },
    'miyoo.localhost:47699',
    [],
    'demo',
  );
  const byId = new Map(localRouting.summary.services.map(s => [s.id, s]));
  assert.equal(byId.get('unconfigured').visitorAuthCapable, true);
  assert.equal(byId.get('configured').visitorAuthCapable, true);
  assert.equal(byId.get('direct').visitorAuthCapable, false);
  assert.equal(byId.get('locked').visitorAuthCapable, false);
  assert.equal(byId.get('seeded').visitorAuthCapable, false);

  assert.equal(
    buildAuthStateConnectSrc(localRouting, { isPublicReview: false }),
    `'self' ${byId.get('unconfigured').proxyOrigin} ${byId.get('configured').proxyOrigin}`,
  );
  assert.equal(
    buildAuthStateConnectSrc(localRouting, { isPublicReview: true }),
    `'self' ${byId.get('configured').proxyOrigin}`,
  );
  assert.equal(
    buildAuthStateConnectSrc(localRouting),
    `'self' ${byId.get('configured').proxyOrigin}`,
    '省略 options 时默认 fail-closed',
  );

  // 公网评审响应绝不透出 visitorAuthCapable
  const publicApi = buildCanvasApiResponse({
    data: { canvas: { scenes: [] } },
    routing: localRouting,
    meta: { slug: 'demo', title: 'Demo' },
    isPublicReview: true,
    session: { role: 'viewer', viewerAuthorId: 'anon-1' },
    sessionSecret: 'a-very-strong-test-secret-value-1234',
  });
  for (const svc of publicApi.runtime.services) {
    assert.equal('visitorAuthCapable' in svc, false, '公网评审模式不得透出 visitorAuthCapable');
  }

  // configHash 须随 loginPath 与 loggedInCookie 变化
  const hashOf = overrides => proxyRuntime(
    {
      schema: SCHEMA_VERSION,
      id: 'demo',
      slug: 'demo',
      services: [{ id: 'app', origin: 'http://127.0.0.1:5173', ...overrides }],
    },
    'miyoo.localhost:47699',
    [],
    'demo',
  ).summary.services[0].configHash;
  const h0 = hashOf({});
  const h1 = hashOf({ loginPath: '/login' });
  const h2 = hashOf({ loginPath: '/login', loggedInCookie: 'sid' });
  assert.notEqual(h0, h1);
  assert.notEqual(h1, h2);
});

test('[鉴权] proxy-auth-state：仅配 loggedInCookie 未配 loginPath 时本机生效、公网仍返 null', () => {
  const cookieOnly = { id: 'app', proxy: true, loggedInCookie: 'sid' };
  assert.deepEqual(buildServiceLoginSummary(cookieOnly), { hasLoggedInCookieCheck: true });
  assert.deepEqual(buildServiceLoginSummary({ ...cookieOnly, proxy: false }), {});
  assert.deepEqual(buildServiceLoginSummary({ ...cookieOnly, upstreamType: 'static' }), {});
  assert.deepEqual(buildServiceLoginSummary({ ...cookieOnly, credentialMode: 'scenario-only' }), {});
  assert.deepEqual(buildServiceLoginSummary({ ...cookieOnly, defaultIdentity: 'tester' }), {});

  const localRes = createMockResponse();
  handleAuthStateRequest({ method: 'GET', headers: { cookie: 'sid=abc' } }, localRes, cookieOnly, baseRuntime, { isPublicReview: false });
  assert.deepEqual(JSON.parse(localRes.snapshot().body), { ok: true, hasLoginCookie: true });

  const localMiss = createMockResponse();
  handleAuthStateRequest({ method: 'GET', headers: { cookie: 'other=1' } }, localMiss, cookieOnly, baseRuntime, { isPublicReview: false });
  assert.deepEqual(JSON.parse(localMiss.snapshot().body), { ok: true, hasLoginCookie: false });

  const publicRes = createMockResponse();
  handleAuthStateRequest({ method: 'GET', headers: { cookie: 'sid=abc' } }, publicRes, cookieOnly, baseRuntime, { isPublicReview: true, publicSession: { role: 'viewer' } });
  assert.deepEqual(JSON.parse(publicRes.snapshot().body), { ok: true, hasLoginCookie: null });

  const routing = proxyRuntime(
    { schema: SCHEMA_VERSION, id: 'demo', slug: 'demo', services: [{ id: 'app', origin: 'http://127.0.0.1:5173', loggedInCookie: 'sid' }] },
    'miyoo.localhost:47699', [], 'demo',
  );
  const publicApi = buildCanvasApiResponse({
    data: { canvas: { scenes: [] } }, routing, meta: { slug: 'demo', title: 'Demo' },
    isPublicReview: true, session: { role: 'viewer', viewerAuthorId: 'anon-1' }, sessionSecret: 'a-very-strong-test-secret-value-1234',
  });
  assert.equal('hasLoggedInCookieCheck' in publicApi.runtime.services[0], false);
});
