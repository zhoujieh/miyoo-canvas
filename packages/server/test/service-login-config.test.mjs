import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtemp, mkdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { SCHEMA_VERSION } from '@miyoo/schema';
import { start as startServer } from '../src/server.mjs';
import { profileDirFor, projectIdFor } from '../src/domains/kernel/project-location.mjs';
import { handleServiceLoginConfigRequest } from '../src/domains/proxy-snapshot/service-login-config.mjs';
import { fetchPageToken } from './helpers/fetch-page-token.mjs';

function rawRequest(origin, targetPath, { method = 'POST', headers = {}, body = '' } = {}) {
  const url = new URL(origin);
  return new Promise((resolve, reject) => {
    const req = http.request({
      hostname: url.hostname,
      port: url.port,
      method,
      path: targetPath,
      headers: {
        Host: url.host,
        ...headers,
      },
    }, res => {
      const chunks = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try { json = JSON.parse(text); } catch { /* non-json */ }
        resolve({ status: res.statusCode, headers: res.headers, text, json });
      });
    });
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}

async function setupServerFixture(t, services) {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'miyoo-login-cfg-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const projectDir = path.join(root, 'demo-app');
  const miyooHomeDir = path.join(root, 'miyoo-home');
  const descDir = path.join(projectDir, 'canvas');
  await mkdir(descDir, { recursive: true });
  await mkdir(miyooHomeDir, { recursive: true });
  await writeFile(path.join(descDir, 'canvas.json'), JSON.stringify({
    schema: SCHEMA_VERSION,
    title: 'Demo App',
    groups: [],
    pages: [],
    scenes: [],
    links: [],
  }, null, 2) + '\n');

  const projectId = projectIdFor(projectDir);
  const profileDir = profileDirFor(projectId, miyooHomeDir);
  const profileFile = path.join(profileDir, 'profile.json');
  await mkdir(profileDir, { recursive: true });
  await writeFile(profileFile, JSON.stringify({
    schema: SCHEMA_VERSION,
    id: projectId,
    slug: 'demo-app',
    name: 'Demo App',
    codeRoot: projectDir,
    services,
  }, null, 2) + '\n');

  const app = await startServer({
    project: projectDir,
    profile: profileDir,
    port: 0,
    miyooHome: miyooHomeDir,
  });
  t.after(() => {
    app.server.closeAllConnections?.();
    return app.close();
  });

  const pageToken = await fetchPageToken(app.origin, app.slug);
  assert.ok(pageToken, '首页应签发 miyoo-page-token');

  return { app, root, projectDir, projectId, profileDir, profileFile, pageToken };
}

test('[鉴权] service-login-config：安全边界全矩阵与 0ms 热生效', async t => {
  const f = await setupServerFixture(t, [
    { id: 'web', origin: 'http://127.0.0.1:5173', label: 'Web', proxy: true },
    { id: 'direct', origin: 'http://127.0.0.1:5174', proxy: false },
    { id: 'locked', origin: 'http://127.0.0.1:5175', credentialMode: 'scenario-only' },
    { id: 'seeded', origin: 'http://127.0.0.1:5176', defaultIdentity: 'tester' },
  ]);
  const endpoint = `/${f.app.slug}/api/services/web/login-config`;
  const authHeaders = {
    Origin: f.app.origin,
    'Sec-Fetch-Site': 'same-origin',
    'Content-Type': 'application/json',
    'X-Miyoo-Page-Token': f.pageToken,
  };

  // 1) 公网评审模式 handler 二次拦截
  const publicRes = await handleServiceLoginConfigRequest(
    { method: 'POST', headers: authHeaders },
    { subpath: '/api/services/web/login-config', origin: f.app.origin, meta: { projectDir: f.projectDir }, isPublicReview: true },
  );
  assert.equal(publicRes.status, 403);
  assert.equal(publicRes.body.code, 'PUBLIC_ROUTE_FORBIDDEN');

  // 2) 非主域代理子域 Host -> 421
  const proxyHostRes = await rawRequest(f.app.origin, endpoint, {
    headers: {
      ...authHeaders,
      Host: `web.${f.app.slug}.miyoo.localhost:${f.app.port}`,
    },
    body: JSON.stringify({ loginPath: '/login' }),
  });
  assert.equal(proxyHostRes.status, 421);

  // 3) 错方法 -> 405
  const methodRes = await rawRequest(f.app.origin, endpoint, { method: 'GET', headers: { Origin: f.app.origin } });
  assert.equal(methodRes.status, 405);

  // 4) 缺/错 pageToken -> 403
  assert.equal((await rawRequest(f.app.origin, endpoint, {
    headers: { Origin: f.app.origin, 'Sec-Fetch-Site': 'same-origin', 'Content-Type': 'application/json' },
    body: JSON.stringify({ loginPath: '/login' }),
  })).status, 403);
  assert.equal((await rawRequest(f.app.origin, endpoint, {
    headers: { ...authHeaders, 'X-Miyoo-Page-Token': 'bad-token' },
    body: JSON.stringify({ loginPath: '/login' }),
  })).status, 403);

  // 5) Agent 头禁止 -> 403
  for (const agentHeader of ['X-Miyoo-Agent', 'X-Miyoo-Mcp', 'X-Miyoo-Agent-Token']) {
    const res = await rawRequest(f.app.origin, endpoint, {
      headers: { ...authHeaders, [agentHeader]: '1' },
      body: JSON.stringify({ loginPath: '/login' }),
    });
    assert.equal(res.status, 403, agentHeader);
    assert.equal(res.json.code, 'AGENT_HEADER_FORBIDDEN');
  }

  // 6) 跨站 Origin / Sec-Fetch-Site -> 403
  assert.equal((await rawRequest(f.app.origin, endpoint, {
    headers: { ...authHeaders, Origin: 'https://evil.example' },
    body: JSON.stringify({ loginPath: '/login' }),
  })).status, 403);
  assert.equal((await rawRequest(f.app.origin, endpoint, {
    headers: { ...authHeaders, 'Sec-Fetch-Site': 'cross-site' },
    body: JSON.stringify({ loginPath: '/login' }),
  })).status, 403);

  // 7) 未知服务与不可登录服务拒绝
  assert.equal((await rawRequest(f.app.origin, `/${f.app.slug}/api/services/unknown/login-config`, {
    headers: authHeaders,
    body: JSON.stringify({ loginPath: '/login' }),
  })).status, 404);
  for (const svcId of ['direct', 'locked', 'seeded']) {
    const res = await rawRequest(f.app.origin, `/${f.app.slug}/api/services/${svcId}/login-config`, {
      headers: authHeaders,
      body: JSON.stringify({ loginPath: '/login' }),
    });
    assert.equal(res.status, 409, svcId);
  }

  // 8) 未知字段、原型键、超大请求体 -> 422 / 413
  assert.equal((await rawRequest(f.app.origin, endpoint, {
    headers: authHeaders,
    body: JSON.stringify({ origin: 'http://127.0.0.1:9999' }),
  })).status, 422);
  assert.equal((await rawRequest(f.app.origin, endpoint, {
    headers: authHeaders,
    body: '{"__proto__":{"polluted":true},"loginPath":"/login"}',
  })).status, 422);
  assert.equal((await rawRequest(f.app.origin, endpoint, {
    headers: authHeaders,
    body: JSON.stringify({ loginPath: '/' + 'a'.repeat(5000) }),
  })).status, 413);

  // 9) 非法 loginPath / 编码绕过 / hash 片段敏感参数 / 非法 loggedInCookie / 裸 JWT / ghp_ 令牌 -> 422
  for (const badPath of [
    'https://evil.example/login', '//evil.example/login', '/login?access_token=abc123', '/login?apiKey=xyz',
    '/login?%74oken=x', '/login?access%5Ftoken=x', '/cb#access_token=x',
    '/static/index.html#/login?auth=1', '/login?jsessionid=1',
  ]) {
    const res = await rawRequest(f.app.origin, endpoint, {
      headers: authHeaders,
      body: JSON.stringify({ loginPath: badPath }),
    });
    assert.equal(res.status, 422, badPath);
  }
  const safeHashRes = await rawRequest(f.app.origin, endpoint, {
    headers: authHeaders,
    body: JSON.stringify({ loginPath: '/static/index.html#/password_login?from=canvas' }),
  });
  assert.equal(safeHashRes.status, 200, '正常含 password_login 路由名不得误拦');
  const fakeJwt = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abcDEF123456';
  for (const badCookie of ['__Host-miyoo_sid', 'miyoo_session', fakeJwt, 'ghp_123456789012345678901234567890123456']) {
    const res = await rawRequest(f.app.origin, endpoint, {
      headers: authHeaders,
      body: JSON.stringify({ loggedInCookie: badCookie }),
    });
    assert.equal(res.status, 422, badCookie);
  }

  // 10) 合法保存：响应体脱敏（不含 loggedInCookie 原名与完整 service 对象），profile.json 热生效
  const saveRes = await rawRequest(f.app.origin, endpoint, {
    headers: authHeaders,
    body: JSON.stringify({ loginPath: '/#/login', loggedInCookie: 'app_session_id' }),
  });
  assert.equal(saveRes.status, 200);
  assert.deepEqual(saveRes.json, {
    ok: true,
    serviceId: 'web',
    loginPath: '/#/login',
    hasLoggedInCookieCheck: true,
  });
  assert.equal(saveRes.text.includes('app_session_id'), false, '响应体严禁泄露 Cookie 原名');
  assert.equal('service' in saveRes.json, false);

  const savedProfile = JSON.parse(await readFile(f.profileFile, 'utf8'));
  const webCfg = savedProfile.services.find(s => s.id === 'web');
  assert.equal(webCfg.loginPath, '/#/login');
  assert.equal(webCfg.loggedInCookie, 'app_session_id');
  assert.equal(webCfg.origin, 'http://127.0.0.1:5173');
  assert.equal(webCfg.label, 'Web');

  const statusRes = await rawRequest(f.app.origin, `/${f.app.slug}/api/status`, {
    method: 'GET',
    headers: { Origin: f.app.origin },
  });
  assert.equal(statusRes.status, 200);
  const statusWeb = statusRes.json.services.find(s => s.id === 'web');
  assert.equal(statusWeb.loginPath, '/#/login');
  assert.equal(statusWeb.hasLoggedInCookieCheck, true);
  assert.equal('loggedInCookie' in statusWeb, false);

  // 11) 传 null 清除字段
  const clearRes = await rawRequest(f.app.origin, endpoint, {
    headers: authHeaders,
    body: JSON.stringify({ loginPath: null, loggedInCookie: null }),
  });
  assert.equal(clearRes.status, 200);
  assert.deepEqual(clearRes.json, { ok: true, serviceId: 'web' });
  const clearedProfile = JSON.parse(await readFile(f.profileFile, 'utf8'));
  const clearedWeb = clearedProfile.services.find(s => s.id === 'web');
  assert.equal('loginPath' in clearedWeb, false);
  assert.equal('loggedInCookie' in clearedWeb, false);

  // 12) 仅保存 loggedInCookie（无 loginPath）应立即反映 hasLoggedInCookieCheck: true 且不泄露原名
  const cookieOnlyRes = await rawRequest(f.app.origin, endpoint, {
    headers: authHeaders,
    body: JSON.stringify({ loggedInCookie: 'app_session_id' }),
  });
  assert.equal(cookieOnlyRes.status, 200);
  assert.deepEqual(cookieOnlyRes.json, { ok: true, serviceId: 'web', hasLoggedInCookieCheck: true });
  assert.equal(cookieOnlyRes.text.includes('app_session_id'), false);

  // 13) handler 仅触发 1 次通知并包裹 withInternalWrite（防止 SSE 双推送）
  const calls = [];
  const dedupRes = await handleServiceLoginConfigRequest(
    {
      method: 'POST',
      headers: {
        origin: f.app.origin,
        'sec-fetch-site': 'same-origin',
        'content-type': 'application/json',
        'x-miyoo-page-token': f.pageToken,
      },
      async *[Symbol.asyncIterator]() { yield Buffer.from(JSON.stringify({ loginPath: '/signin' })); },
    },
    {
      subpath: '/api/services/web/login-config',
      origin: f.app.origin,
      meta: { projectDir: f.projectDir },
      profileDir: f.profileDir,
      verifyPageToken: tok => tok === f.pageToken,
      rt: {
        events: {
          withInternalWrite: async (docs, fn) => { calls.push(['internal', docs]); return await fn(); },
          notifyMutation: payload => { calls.push(['notify', payload.doc]); },
        },
      },
      onMutated: payload => { calls.push(['onMutated', payload.doc]); },
    },
  );
  assert.equal(dedupRes.status, 200);
  assert.deepEqual(calls, [['internal', ['profile']], ['onMutated', 'profile']]);
});
