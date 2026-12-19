import assert from 'node:assert/strict';
import http from 'node:http';
import { cp, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { SCHEMA_VERSION } from '@miyoo/schema';
import { start } from '../src/server.mjs';
import { projectIdFor } from '../src/project-location.mjs';
import { sanitizeRecordedResponse } from '../src/mock-sanitizer.mjs';
import { applyDeepPatch } from '../src/mock-engine.mjs';

const exampleCanvas = new URL('./fixtures/schema-v0/canvas', import.meta.url);

function httpRequest(port, reqPath, { method = 'GET', headers = {}, body } = {}) {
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
    if (body !== undefined) req.write(body);
    req.end();
  });
}

async function createScenarioFixture(t, handler) {
  const dir = await mkdtemp(path.join(tmpdir(), 'miyoo-scenarios-'));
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
  const canvasDoc = {
    schema: SCHEMA_VERSION,
    title: '场景测试项目',
    identities: [
      { id: 'normal', name: '普通用户', description: '默认普通会员', isDefault: true },
      { id: 'vip', name: 'VIP 会员', description: '高权益账号' },
      { id: 'guest', name: '未登录', description: '游客态' },
    ],
    scenes: [
      { id: 'home-default', title: '默认首页', source: { kind: 'url', service: 'shop-web', path: '/' } },
      { id: 'home-normal', title: '普通首页', source: { kind: 'url', service: 'shop-web', path: '/' }, data: { identity: 'normal' } },
      { id: 'home-vip', title: 'VIP 首页', source: { kind: 'url', service: 'shop-web', path: '/' }, data: { identity: 'vip' } },
      { id: 'home-guest', title: '游客首页', source: { kind: 'url', service: 'shop-web', path: '/' }, data: { identity: 'guest' } },
      { id: 'home-mocked', title: '模拟首页', source: { kind: 'url', service: 'shop-web', path: '/' }, data: { identity: 'vip', mock: 'cart-scenarios' } },
    ],
  };
  await writeFile(path.join(projectDir, 'canvas', 'canvas.json'), JSON.stringify(canvasDoc, null, 2));

  const profileDoc = {
    schema: SCHEMA_VERSION,
    id: projectId,
    slug: 'shop',
    services: [{ id: 'shop-web', origin: upstreamOrigin }],
    identities: {
      normal: {
        cookies: { sid: 'normal-sid-001', role: 'member' },
        headers: { Authorization: 'Bearer normal-secret-token' },
      },
      vip: {
        cookies: 'sid=vip-sid-999; tier=black',
        headers: { Authorization: 'Bearer vip-secret-token', 'X-User-Tier': 'vip' },
      },
    },
  };
  await writeFile(path.join(profileDir, 'profile.json'), JSON.stringify(profileDoc, null, 2));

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
  const serviceHost = `shop-web.shop.${canvasHost}`;
  const boardHost = boardId => `b--${boardId}.${serviceHost}`;

  return { dir, projectDir, profileDir, upstreamOrigin, app, canvasHost, serviceHost, boardHost };
}

test('多画板子域按身份严格隔离 Cookie 与认证头，防父域串号且凭据不入仓', async t => {
  const f = await createScenarioFixture(t, (req, res) => {
    if (req.url === '/api/me') {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      return res.end(JSON.stringify({
        cookie: req.headers.cookie ?? '',
        authorization: req.headers.authorization ?? '',
        tier: req.headers['x-user-tier'] ?? '',
      }));
    }
    if (req.url === '/api/renew') {
      res.writeHead(200, {
        'Content-Type': 'application/json; charset=utf-8',
        'Set-Cookie': ['sid=vip-sid-renewed; Domain=miyoo.localhost; Path=/; HttpOnly'],
      });
      return res.end(JSON.stringify({ renewed: true }));
    }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end('<!doctype html><html><body>ok</body></html>');
  });

  // 1) 未配置身份与模拟的默认画板走原有服务子域，透传浏览器 Cookie（零回归）
  const defaultRes = await httpRequest(f.app.port, '/api/me', {
    headers: { Host: f.serviceHost, Cookie: 'browser_sid=default_browser_cookie' },
  });
  assert.equal(defaultRes.status, 200);
  assert.equal(JSON.parse(defaultRes.body).cookie, 'browser_sid=default_browser_cookie');

  // 2) normal / vip / guest 画板各自携带隔离身份，即使浏览器发来父域 Cookie 也绝不串号
  const normalRes = await httpRequest(f.app.port, '/api/me', {
    headers: { Host: f.boardHost('home-normal'), Cookie: 'browser_sid=leaked_from_parent' },
  });
  const normalPayload = JSON.parse(normalRes.body);
  assert.match(normalPayload.cookie, /sid=normal-sid-001/);
  assert.doesNotMatch(normalPayload.cookie, /leaked_from_parent/);
  assert.equal(normalPayload.authorization, 'Bearer normal-secret-token');

  const vipRes = await httpRequest(f.app.port, '/api/me', {
    headers: { Host: f.boardHost('home-vip'), Cookie: 'browser_sid=leaked_from_parent' },
  });
  const vipPayload = JSON.parse(vipRes.body);
  assert.match(vipPayload.cookie, /sid=vip-sid-999/);
  assert.match(vipPayload.cookie, /tier=black/);
  assert.doesNotMatch(vipPayload.cookie, /leaked_from_parent/);
  assert.equal(vipPayload.authorization, 'Bearer vip-secret-token');
  assert.equal(vipPayload.tier, 'vip');

  const guestRes = await httpRequest(f.app.port, '/api/me', {
    headers: { Host: f.boardHost('home-guest'), Cookie: 'browser_sid=leaked_from_parent' },
  });
  const guestPayload = JSON.parse(guestRes.body);
  assert.equal(guestPayload.cookie, '');
  assert.equal(guestPayload.authorization, '');

  // 3) vip 上游返回 Set-Cookie：剥离 Domain 为 Host-only，并同步至 vip 隔离 Jar，不影响 normal/guest
  const renewRes = await httpRequest(f.app.port, '/api/renew', {
    headers: { Host: f.boardHost('home-vip') },
  });
  assert.equal(renewRes.status, 200);
  const setCookies = renewRes.headers['set-cookie'] ?? [];
  assert.equal(setCookies.length, 1);
  assert.doesNotMatch(setCookies[0], /Domain=/i, '绑定身份的画板响应 Set-Cookie 不得携带 Domain 属性');

  const vipAfterRenew = JSON.parse((await httpRequest(f.app.port, '/api/me', {
    headers: { Host: f.boardHost('home-vip') },
  })).body);
  assert.match(vipAfterRenew.cookie, /sid=vip-sid-renewed/);

  const normalAfterRenew = JSON.parse((await httpRequest(f.app.port, '/api/me', {
    headers: { Host: f.boardHost('home-normal') },
  })).body);
  assert.match(normalAfterRenew.cookie, /sid=normal-sid-001/);

  // 4) 不存在的画板子域返回 421，不误放行
  const missingBoard = await httpRequest(f.app.port, '/api/me', {
    headers: { Host: f.boardHost('does-not-exist') },
  });
  assert.equal(missingBoard.status, 421);

  // 5) /api/canvas 与 /api/identities 严格脱敏，绝不回传明文凭据
  const canvasApi = await httpRequest(f.app.port, '/shop/api/canvas', {
    headers: { Host: f.canvasHost },
  });
  assert.equal(canvasApi.status, 200);
  assert.doesNotMatch(canvasApi.body, /vip-secret-token|vip-sid-999|normal-secret-token/);
  const canvasJson = JSON.parse(canvasApi.body);
  const vipSummary = canvasJson.runtime.identities.find(item => item.id === 'vip');
  assert.equal(vipSummary.configured, true);
  assert.deepEqual(vipSummary.cookieNames, ['sid', 'tier']);
  assert.deepEqual(vipSummary.headerNames, ['authorization', 'x-user-tier']);

  // 6) 通过 API 更新本机凭据：只写本机 profile.json，绝不写入项目仓库
  const credPut = await httpRequest(f.app.port, '/shop/api/identities/guest/credentials', {
    method: 'PUT',
    headers: { Host: f.canvasHost, 'Content-Type': 'application/json' },
    body: JSON.stringify({ cookies: { temp_guest: 'g-777' }, headers: { 'X-Guest-Key': 'local-only-key' } }),
  });
  assert.equal(credPut.status, 200);
  assert.doesNotMatch(credPut.body, /g-777|local-only-key/);

  const repoCanvasText = await readFile(path.join(f.projectDir, 'canvas', 'canvas.json'), 'utf8');
  assert.doesNotMatch(repoCanvasText, /g-777|local-only-key|vip-secret-token/);
  const localProfileText = await readFile(path.join(f.profileDir, 'profile.json'), 'utf8');
  assert.match(localProfileText, /temp_guest/);

  // 尝试往元数据接口塞凭据会被拒绝
  const rejectMetaCred = await httpRequest(f.app.port, '/shop/api/identities', {
    method: 'POST',
    headers: { Host: f.canvasHost, 'Content-Type': 'application/json' },
    body: JSON.stringify({ id: 'bad-id', name: '非法', cookies: { sid: 'leak' } }),
  });
  assert.equal(rejectMetaCred.status, 422);
});

test('代理层接口模拟支持 replace / patch / fault（慢网、断网、HTTP 错误、业务错误）且不改写页面', async t => {
  const f = await createScenarioFixture(t, (req, res) => {
    if (req.url === '/api/profile') {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      return res.end(JSON.stringify({
        code: 0,
        data: { id: 'u1', name: '真实用户', isVip: false, legacy: 'remove-me', stats: { orders: 12, points: 50 } },
      }));
    }
    if (req.url === '/api/slow') {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      return res.end(JSON.stringify({ ok: true, source: 'upstream' }));
    }
    if (req.url === '/api/passthrough') {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      return res.end(JSON.stringify({ ok: true, passthrough: true }));
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ url: req.url }));
  });

  // 写入模拟方案到 canvas/mocks/cart-scenarios.json
  const putMock = await httpRequest(f.app.port, '/shop/api/mocks/cart-scenarios', {
    method: 'PUT',
    headers: { Host: f.canvasHost, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      name: '购物车全场景模拟',
      rules: [
        {
          id: 'replace-cart',
          match: { method: 'GET', path: '/api/cart' },
          mode: 'replace',
          status: 200,
          body: { code: 0, data: { items: [], mocked: true } },
        },
        {
          id: 'patch-profile',
          match: { method: 'GET', path: '/api/profile' },
          mode: 'patch',
          patch: { data: { isVip: true, avatar: null, stats: { points: 9999 } } },
          unset: ['data.legacy'],
        },
        {
          id: 'fault-delay',
          match: { method: 'GET', path: '/api/slow' },
          mode: 'fault',
          fault: 'delay',
          delayMs: 120,
        },
        {
          id: 'fault-disconnect',
          match: { method: 'GET', path: '/api/offline' },
          mode: 'fault',
          fault: 'disconnect',
        },
        {
          id: 'fault-http',
          match: { method: 'GET', path: '/api/server-down' },
          mode: 'fault',
          fault: 'http-error',
          status: 503,
          body: { error: 'SERVICE_UNAVAILABLE' },
        },
        {
          id: 'fault-biz',
          match: { method: 'GET', path: '/api/balance' },
          mode: 'fault',
          fault: 'business-error',
          businessCode: 40001,
          businessMessage: '余额不足',
        },
      ],
    }),
  });
  assert.equal(putMock.status, 200);

  // 1) replace 模式：整包替换
  const replaced = await httpRequest(f.app.port, '/api/cart', {
    headers: { Host: f.boardHost('home-mocked') },
  });
  assert.equal(replaced.status, 200);
  assert.equal(replaced.headers['x-miyoo-mock'], 'cart-scenarios/replace-cart');
  assert.deepEqual(JSON.parse(replaced.body), { code: 0, data: { items: [], mocked: true } });

  // 2) patch 模式：在真实响应上深层覆盖指定字段，保留未改字段、保留 null、支持 unset
  const patched = await httpRequest(f.app.port, '/api/profile', {
    headers: { Host: f.boardHost('home-mocked') },
  });
  assert.equal(patched.status, 200);
  assert.equal(patched.headers['x-miyoo-mock'], 'cart-scenarios/patch-profile');
  assert.deepEqual(JSON.parse(patched.body), {
    code: 0,
    data: { id: 'u1', name: '真实用户', isVip: true, avatar: null, stats: { orders: 12, points: 9999 } },
  });

  // 未挂模拟方案的画板仍然拿到未修改的真实响应
  const realProfile = await httpRequest(f.app.port, '/api/profile', {
    headers: { Host: f.boardHost('home-vip') },
  });
  assert.equal(JSON.parse(realProfile.body).data.isVip, false);
  assert.equal(realProfile.headers['x-miyoo-mock'], undefined);

  // 3) fault: delay（慢网）
  const t0 = performance.now();
  const delayed = await httpRequest(f.app.port, '/api/slow', {
    headers: { Host: f.boardHost('home-mocked') },
  });
  const elapsed = performance.now() - t0;
  assert.equal(delayed.status, 200);
  assert.ok(elapsed >= 100, `慢网延迟应 >= 100ms，实际 ${elapsed.toFixed(1)}ms`);
  assert.equal(delayed.headers['x-miyoo-mock'], 'cart-scenarios/fault-delay');
  assert.equal(JSON.parse(delayed.body).source, 'upstream');

  // 4) fault: disconnect（断网）
  await assert.rejects(
    () => httpRequest(f.app.port, '/api/offline', { headers: { Host: f.boardHost('home-mocked') } }),
    error => Boolean(error?.code),
  );

  // 5) fault: http-error（HTTP 错误码）
  const httpErr = await httpRequest(f.app.port, '/api/server-down', {
    headers: { Host: f.boardHost('home-mocked') },
  });
  assert.equal(httpErr.status, 503);
  assert.equal(JSON.parse(httpErr.body).error, 'SERVICE_UNAVAILABLE');

  // 6) fault: business-error（业务错误码）
  const bizErr = await httpRequest(f.app.port, '/api/balance', {
    headers: { Host: f.boardHost('home-mocked') },
  });
  assert.equal(bizErr.status, 200);
  assert.deepEqual(JSON.parse(bizErr.body), { code: 40001, message: '余额不足', data: null });

  // 7) 未命中规则的接口透传真实上游
  const passthrough = await httpRequest(f.app.port, '/api/passthrough', {
    headers: { Host: f.boardHost('home-mocked') },
  });
  assert.equal(passthrough.status, 200);
  assert.equal(passthrough.headers['x-miyoo-mock'], undefined);
  assert.equal(JSON.parse(passthrough.body).passthrough, true);

  // 8) 拒绝包含敏感头（Set-Cookie / Authorization）的模拟规则
  const badMock = await httpRequest(f.app.port, '/shop/api/mocks/bad-mock', {
    method: 'PUT',
    headers: { Host: f.canvasHost, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      name: '非法',
      rules: [{ match: { path: '/api/x' }, mode: 'replace', headers: { 'Set-Cookie': 'sid=leak' }, body: {} }],
    }),
  });
  assert.equal(badMock.status, 422);
});

test('脱敏录制自动剥离敏感头与敏感字段（支持主动回环录制与近期代理流量录制）', async t => {
  const jwt = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c';
  const f = await createScenarioFixture(t, (req, res) => {
    res.writeHead(200, {
      'Content-Type': 'application/json; charset=utf-8',
      'Set-Cookie': ['session_id=raw-session-secret; HttpOnly; Path=/'],
      Authorization: 'Bearer raw-header-secret',
      'X-Api-Key': 'raw-api-key-secret',
      'X-Trace-Id': 'trace-safe-001',
    });
    res.end(JSON.stringify({
      code: 0,
      data: {
        user: '小雅',
        seenCookie: req.headers.cookie ?? '',
        password: 'plain-password-123',
        accessToken: 'raw-access-token',
        nested: {
          jwtValue: jwt,
          callbackUrl: 'https://alice:hunter2@example.com/cb?access_token=abc123&tab=1',
          authText: 'Bearer inline-secret-token',
        },
      },
    }));
  });

  // 1) 主动回环录制（带 vip 本机身份，凭据仅在服务端使用，落盘底稿完全脱敏）
  const recordLive = await httpRequest(f.app.port, '/shop/api/mocks/record', {
    method: 'POST',
    headers: { Host: f.canvasHost, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      mockId: 'recorded-user',
      name: '用户接口底稿',
      serviceId: 'shop-web',
      identityId: 'vip',
      path: '/api/user',
      fromRecent: false,
    }),
  });
  assert.equal(recordLive.status, 200);
  const recJson = JSON.parse(recordLive.body);
  assert.equal(recJson.relativePath, 'canvas/mocks/recorded-user.json');
  assert.ok(recJson.redactedFields.includes('headers.set-cookie'));
  assert.ok(recJson.redactedFields.includes('headers.authorization'));
  assert.ok(recJson.redactedFields.includes('body.data.password'));
  assert.ok(recJson.redactedFields.includes('body.data.accessToken'));

  const diskText = await readFile(path.join(f.projectDir, 'canvas', 'mocks', 'recorded-user.json'), 'utf8');
  for (const secret of [
    'raw-session-secret',
    'raw-header-secret',
    'raw-api-key-secret',
    'plain-password-123',
    'raw-access-token',
    jwt,
    'hunter2',
    'abc123',
    'inline-secret-token',
  ]) {
    assert.ok(!diskText.includes(secret), `脱敏底稿严禁残留敏感值：${secret}`);
  }
  const diskDoc = JSON.parse(diskText);
  assert.equal(diskDoc.rules[0].body.data.user, '小雅');
  assert.equal(diskDoc.rules[0].body.data.password, '[REDACTED]');
  assert.equal(diskDoc.rules[0].body.data.accessToken, '[REDACTED]');
  assert.equal(diskDoc.rules[0].headers['set-cookie'], undefined);
  assert.equal(diskDoc.rules[0].headers.authorization, undefined);
  assert.equal(diskDoc.rules[0].headers['x-trace-id'], 'trace-safe-001');

  // 2) 代理流量旁路采集 -> 从近期流量脱敏录制
  const liveProxyCall = await httpRequest(f.app.port, '/api/recent-test', {
    headers: { Host: f.boardHost('home-vip') },
  });
  assert.equal(liveProxyCall.status, 200);

  const recordRecent = await httpRequest(f.app.port, '/shop/api/mocks/record', {
    method: 'POST',
    headers: { Host: f.canvasHost, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      mockId: 'recorded-recent',
      boardId: 'home-vip',
      path: '/api/recent-test',
      fromRecent: true,
    }),
  });
  assert.equal(recordRecent.status, 200);
  const recentDisk = await readFile(path.join(f.projectDir, 'canvas', 'mocks', 'recorded-recent.json'), 'utf8');
  assert.doesNotMatch(recentDisk, /raw-session-secret|plain-password-123|raw-access-token/);
  const files = await readdir(path.join(f.projectDir, 'canvas', 'mocks'));
  assert.ok(files.includes('recorded-recent.json'));
});

test('applyDeepPatch 防止原型污染且支持深层覆盖与 unset', () => {
  const real = { a: 1, nested: { keep: true, replace: 'old', drop: 'x' }, list: [1, 2] };
  const patchPayload = JSON.parse('{"nested":{"replace":"new","nil":null},"list":[3],"__proto__":{"polluted":true}}');
  const result = applyDeepPatch(real, patchPayload, ['nested.drop']);
  assert.deepEqual(result, { a: 1, nested: { keep: true, replace: 'new', nil: null }, list: [3] });
  assert.equal(({}).polluted, undefined);
});

test('sanitizeRecordedResponse 清洗非 JSON 文本中的 Bearer / Cookie 敏感片段', () => {
  const cleaned = sanitizeRecordedResponse({
    status: 200,
    headers: { 'content-type': 'text/plain', 'set-cookie': 'a=1', authorization: 'Bearer abcdef123456' },
    body: 'debug Authorization: Bearer abcdef123456; Cookie: sid=xyz',
  });
  assert.equal(cleaned.headers['set-cookie'], undefined);
  assert.equal(cleaned.headers.authorization, undefined);
  assert.doesNotMatch(cleaned.body, /abcdef123456|sid=xyz/);
});
