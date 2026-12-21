import assert from 'node:assert/strict';
import test from 'node:test';
import { loadCloudConfig } from '../src/cloud-config.mjs';
import { proxyRuntime } from '../src/proxy.mjs';
import { buildServiceLoginSummary, handleAuthStateRequest } from '../src/proxy-auth-state.mjs';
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
});

test('[隔离] cloud-config 与 runtime.services：校验字段且 scenario-only 绝不透出登录入口', async () => {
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
          },
        },
      },
    },
  });
  const appSvc = validCfg.projects.get('demo').upstreams.get('app');
  const lockedSvc = validCfg.projects.get('demo').upstreams.get('locked');
  assert.deepEqual(buildServiceLoginSummary(appSvc), { loginPath: '/login', hasLoggedInCookieCheck: true });
  assert.deepEqual(buildServiceLoginSummary(lockedSvc), {});

  const routing = proxyRuntime(
    { schema: 'miyoo/0', id: 'demo', slug: 'demo', services: [appSvc, lockedSvc] },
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
  assert.equal(apiPayload.runtime.services[0].loginPath, '/login');
  assert.equal(apiPayload.runtime.services[0].hasLoggedInCookieCheck, true);
  assert.equal('loggedInCookie' in apiPayload.runtime.services[0], false);
  assert.equal('loginPath' in apiPayload.runtime.services[1], false);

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
