import assert from 'node:assert/strict';
import test from 'node:test';
import { SCHEMA_VERSION } from '@miyoo/schema';
import { installLoginMonitor } from '../src/bridge/login-monitor.js';
import { loadCloudConfig } from '../src/cloud-config.mjs';
import { proxyRuntime } from '../src/proxy.mjs';
import { buildAuthStateConnectSrc, buildServiceLoginSummary, handleAuthStateRequest } from '../src/proxy-auth-state.mjs';
import { buildCanvasApiResponse } from '../src/public-review-guard.mjs';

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

  installLoginMonitor({
    canvasOrigin: 'https://canvas.example.com',
    later: () => 0,
    unlater: () => {},
    binding: undefined,
    loadError: null,
  });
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
