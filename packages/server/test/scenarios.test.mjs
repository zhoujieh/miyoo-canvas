import assert from 'node:assert/strict';
import http from 'node:http';
import { cp, mkdir, mkdtemp, readdir, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { SCHEMA_VERSION } from '@miyoo/schema';
import { start } from '../src/server.mjs';
import { loadProject } from '../src/domains/kernel/project.mjs';
import { projectIdFor, resolveSafeLocalProfileDir } from '../src/domains/kernel/project-location.mjs';
import { sanitizeRecordedResponse } from '../src/domains/surfaces/mock-sanitizer.mjs';
import { applyDeepPatch, matchGlobPath, saveMockProfile } from '../src/domains/surfaces/mock-engine.mjs';

const exampleCanvas = new URL('./fixtures/schema-v0/canvas', import.meta.url);

const scenarioTokens = new Map();
function httpRequest(port, reqPath, { method = 'GET', headers = {}, body } = {}) {
  const lower = new Set(Object.keys(headers).map(k => k.toLowerCase()));
  const autoToken = method !== 'GET' && method !== 'HEAD' && !lower.has('x-miyoo-control-token') && !lower.has('x-miyoo-page-token') && !lower.has('sec-fetch-site') && (!lower.has('origin') || headers.Origin === `http://miyoo.localhost:${port}`) ? scenarioTokens.get(port) : null;
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: reqPath, method, agent: false, headers: { Connection: 'close', ...(autoToken ? { 'X-Miyoo-Control-Token': autoToken } : {}), ...headers } }, res => {
      const chunks = [];
      res.on('data', chunk => chunks.push(chunk));
      res.once('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') }));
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

  if (app.controlToken) scenarioTokens.set(app.port, app.controlToken);
  const canvasHost = `miyoo.localhost:${app.port}`;
  const serviceHost = `shop-web.shop.${canvasHost}`;
  const boardHost = boardId => `b--${boardId}.${serviceHost}`;

  return { dir, projectDir, profileDir, upstreamOrigin, app, canvasHost, serviceHost, boardHost };
}

test('[隔离] 多画板子域按身份严格隔离 Cookie 与认证头，防父域串号且凭据不入仓', async t => {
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

test('[代理] 代理层接口模拟支持 replace / patch / fault（慢网、断网、HTTP 错误、业务错误）且不改写页面', async t => {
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

test('[鉴权] 脱敏录制自动剥离敏感头与敏感字段（支持主动回环录制与近期代理流量录制）', async t => {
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

test('[业务] applyDeepPatch 防止原型污染且支持深层覆盖与 unset', () => {
  const real = { a: 1, nested: { keep: true, replace: 'old', drop: 'x' }, list: [1, 2] };
  const patchPayload = JSON.parse('{"nested":{"replace":"new","nil":null},"list":[3],"__proto__":{"polluted":true}}');
  const result = applyDeepPatch(real, patchPayload, ['nested.drop']);
  assert.deepEqual(result, { a: 1, nested: { keep: true, replace: 'new', nil: null }, list: [3] });
  assert.equal(({}).polluted, undefined);
});

test('[鉴权] sanitizeRecordedResponse 清洗非 JSON 文本中的 Bearer / Cookie 敏感片段', () => {
  const cleaned = sanitizeRecordedResponse({
    status: 200,
    headers: { 'content-type': 'text/plain', 'set-cookie': 'a=1', authorization: 'Bearer abcdef123456' },
    body: 'debug Authorization: Bearer abcdef123456; Cookie: sid=xyz',
  });
  assert.equal(cleaned.headers['set-cookie'], undefined);
  assert.equal(cleaned.headers.authorization, undefined);
  assert.doesNotMatch(cleaned.body, /abcdef123456|sid=xyz/);
});

test('[业务] P0-1: profile 路径祖先 realpath 防护拒绝符号链接穿越与 /tmp 别名，loadProject 拦截整个 projectDir', async t => {
  const rawBase = await mkdtemp(path.join(tmpdir(), 'miyoo-p01-'));
  const baseReal = await realpath(rawBase);
  const projectDir = path.join(baseReal, 'repo');
  const outsideDir = path.join(baseReal, 'outside');
  await Promise.all([
    cp(exampleCanvas, path.join(projectDir, 'canvas'), { recursive: true }),
    mkdir(outsideDir, { recursive: true }),
  ]);
  t.after(() => rm(baseReal, { recursive: true, force: true }));

  // 1) 外部父级符号链接指向仓库内部 + 尚不存在的子目录 -> 403 拒绝
  const linkIntoRepo = path.join(outsideDir, 'link-to-repo');
  await symlink(projectDir, linkIntoRepo);
  await assert.rejects(
    () => resolveSafeLocalProfileDir(projectDir, path.join(linkIntoRepo, 'nested', 'profile')),
    err => err.status === 403 && /安全边界拒绝/.test(err.message),
  );

  // 2) 仓库内符号链接指向外部 + 子目录 -> 403 拒绝
  const linkOut = path.join(projectDir, 'link-out');
  await symlink(outsideDir, linkOut);
  await assert.rejects(
    () => resolveSafeLocalProfileDir(projectDir, path.join(linkOut, 'sneaky')),
    err => err.status === 403 && /安全边界拒绝/.test(err.message),
  );

  // 3) 末端目录本身为符号链接（即使指向外部） -> 400 拒绝
  const linkToOutside = path.join(outsideDir, 'link-outside');
  const realTarget = path.join(outsideDir, 'real-profile');
  await mkdir(realTarget, { recursive: true });
  await symlink(realTarget, linkToOutside);
  await assert.rejects(
    () => resolveSafeLocalProfileDir(projectDir, linkToOutside),
    err => err.status === 400 && /符号链接/.test(err.message),
  );

  // 4) macOS /tmp -> /private/tmp 路径别名（使用真实 /tmp 临时目录实测）
  const tmpRaw = await mkdtemp(path.join('/tmp', 'miyoo-tmp-alias-'));
  const tmpReal = await realpath(tmpRaw);
  const tmpProject = path.join(tmpReal, 'proj');
  await cp(exampleCanvas, path.join(tmpProject, 'canvas'), { recursive: true });
  t.after(() => rm(tmpReal, { recursive: true, force: true }));

  const aliasIntoRepo = path.join('/tmp', path.basename(tmpReal), 'proj', 'sub-profile');
  await assert.rejects(
    () => resolveSafeLocalProfileDir(tmpProject, aliasIntoRepo),
    err => err.status === 403 && /安全边界拒绝/.test(err.message),
  );
  const aliasOutside = path.join('/tmp', path.basename(tmpReal), 'safe-profile');
  const safeRes = await resolveSafeLocalProfileDir(tmpProject, aliasOutside);
  assert.equal(safeRes.profileDir, path.join(tmpReal, 'safe-profile'));

  // 5) project.mjs loadProject 拦截位于 projectDir 任意子目录（不仅是 canvas/）的 profileDir
  const inRepoProfile = path.join(projectDir, 'local-profile');
  await mkdir(inRepoProfile, { recursive: true });
  await writeFile(path.join(inRepoProfile, 'profile.json'), JSON.stringify({
    schema: SCHEMA_VERSION,
    id: projectIdFor(projectDir),
    services: [],
  }));
  const loaded = await loadProject(projectDir, inRepoProfile);
  assert.ok(
    loaded.diagnostics.some(item => item.code === 'PROFILE_IN_REPO' && item.level === 'error'),
    `预期拦截仓库内 profileDir，实际诊断：${JSON.stringify(loaded.diagnostics)}`,
  );

  // 6) project.mjs loadProject 拦截 profile.json / overrides.json 文件级符号链接（指向仓内）
  const safeSymlinkHost = path.join(outsideDir, 'symlink-file-host');
  await mkdir(safeSymlinkHost, { recursive: true });
  const repoSecretProfile = path.join(projectDir, 'hidden-profile.json');
  const repoSecretOverrides = path.join(projectDir, 'hidden-overrides.json');
  await writeFile(repoSecretProfile, JSON.stringify({
    schema: SCHEMA_VERSION,
    id: projectIdFor(projectDir),
    services: [],
    identities: { leaked: { cookies: { sid: 'repo-symlink-secret' } } },
  }));
  await writeFile(repoSecretOverrides, JSON.stringify({ schema: SCHEMA_VERSION }));
  await symlink(repoSecretProfile, path.join(safeSymlinkHost, 'profile.json'));
  await symlink(repoSecretOverrides, path.join(safeSymlinkHost, 'overrides.json'));
  const loadedSymlinkFiles = await loadProject(projectDir, safeSymlinkHost);
  assert.ok(
    loadedSymlinkFiles.diagnostics.some(item => item.code === 'PROFILE_IN_REPO' && item.level === 'error' && item.path === '/profile.json'),
    `预期拦截符号链接 profile.json，实际诊断：${JSON.stringify(loadedSymlinkFiles.diagnostics)}`,
  );
  assert.ok(
    loadedSymlinkFiles.diagnostics.some(item => item.code === 'PROFILE_IN_REPO' && item.level === 'error' && item.path === '/overrides.json'),
    `预期拦截符号链接 overrides.json，实际诊断：${JSON.stringify(loadedSymlinkFiles.diagnostics)}`,
  );

  // 7) scenarios-api.mjs GET /api/identities 与 POST /api/mocks/record 读路径拦截文件级符号链接
  const { handleScenariosRequest } = await import('../src/domains/proxy-snapshot/scenarios-api.mjs');
  const apiGet = await handleScenariosRequest(
    { method: 'GET', headers: { host: '127.0.0.1:47631', 'sec-fetch-site': 'same-origin' } },
    {
      subpath: '/api/identities',
      origin: 'http://127.0.0.1:47631',
      meta: { projectId: projectIdFor(projectDir), projectDir, slug: 'shop' },
      descDir: path.join(projectDir, 'canvas'),
      profileDir: safeSymlinkHost,
      load: async () => ({ canvas: { schema: SCHEMA_VERSION, identities: [{ id: 'leaked', name: 'Leaked' }] } }),
    },
  );
  assert.equal(apiGet.status, 200);
  assert.equal(apiGet.body.identities[0].configured, false);
  assert.doesNotMatch(JSON.stringify(apiGet.body), /repo-symlink-secret/);
});

test('[鉴权] P0-2: canvas/mocks 响应体与 patch 凭据拦截为 CREDENTIAL_IN_REPO，不误杀 Basic account 与已脱敏占位', async t => {
  const f = await createScenarioFixture(t, (_req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end('{}');
  });

  // 1) 通过 PUT API 写入含凭据键或凭据值的 body/patch/headers 被 422 拒绝
  const leakBody = await httpRequest(f.app.port, '/shop/api/mocks/leak-body', {
    method: 'PUT',
    headers: { Host: f.canvasHost, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      name: '含敏感字段',
      rules: [{ match: { path: '/api/u' }, mode: 'replace', body: { data: { xApiKey: 'k-secret', sessionId: 's-1' } } }],
    }),
  });
  assert.equal(leakBody.status, 422);

  const leakHeaderVal = await httpRequest(f.app.port, '/shop/api/mocks/leak-hdr', {
    method: 'PUT',
    headers: { Host: f.canvasHost, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      name: '含敏感头值',
      rules: [{ match: { path: '/api/u' }, mode: 'replace', headers: { 'X-Debug': 'Basic YWRtaW46c2VjcmV0' }, body: {} }],
    }),
  });
  assert.equal(leakHeaderVal.status, 422);

  // 2) 普通英文 "Basic account" / "basic layout" 与已脱敏 "[REDACTED]" 正常通过
  const safeMock = await httpRequest(f.app.port, '/shop/api/mocks/safe-basic', {
    method: 'PUT',
    headers: { Host: f.canvasHost, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      name: 'Basic account plan',
      description: 'Use basic layout for starter tier',
      rules: [{
        match: { path: '/api/plan' },
        mode: 'replace',
        body: { title: 'Basic account', layout: 'basic layout', password: '[REDACTED]', accessToken: '' },
      }],
    }),
  });
  assert.equal(safeMock.status, 200);

  // 3) 绕过 API 直接落盘含凭据的 mocks JSON 时，loadProject 报 CREDENTIAL_IN_REPO error 阻断加载
  await mkdir(path.join(f.projectDir, 'canvas', 'mocks'), { recursive: true });
  await writeFile(path.join(f.projectDir, 'canvas', 'mocks', 'disk-leak.json'), JSON.stringify({
    schema: SCHEMA_VERSION,
    id: 'disk-leak',
    name: '磁盘泄密',
    rules: [{ match: { path: '/api/u' }, mode: 'patch', patch: { data: { accessToken: 'raw-token-leak' } } }],
  }));
  const loaded = await loadProject(f.projectDir, f.profileDir);
  assert.ok(
    loaded.diagnostics.some(item => item.code === 'CREDENTIAL_IN_REPO' && item.level === 'error' && item.path.startsWith('/mocks/disk-leak.json')),
    `预期报 CREDENTIAL_IN_REPO，实际：${JSON.stringify(loaded.diagnostics)}`,
  );
});

test('[鉴权] P0-3: mock-sanitizer 完整脱敏 session / sessionKey / jsessionid / connect.sid / loginPwd / pwd / sid / phpsessid 变体', () => {
  const cleaned = sanitizeRecordedResponse({
    status: 200,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'x-session': 'raw-h-session',
      'x-session-key': 'raw-h-skey',
      'x-sid': 'raw-h-sid',
      jsessionid: 'RAW_JSESS_1',
      phpsessid: 'RAW_PHPSESS_1',
      'connect.sid': 's%3Araw-connect-sid',
      'x-trace-id': 'trace-keep-1',
    },
    body: {
      title: 'Basic account',
      subtitle: 'basic layout',
      session: 'raw-session-val',
      sessionKey: 'raw-session-key-val',
      jsessionid: 'raw-jsessionid-val',
      'connect.sid': 'raw-connect-sid-val',
      loginPwd: 'raw-login-pwd',
      pwd: 'raw-pwd',
      sid: 'raw-sid',
      phpsessid: 'raw-phpsessid',
      url: 'https://example.com/app?connect.sid=q-csid&loginPwd=q-pwd&phpsessid=q-php&sessionKey=q-skey&tab=home',
      rawNote: 'JSESSIONID=inline-j; connect.sid=inline-c; Basic YWRtaW46c2VjcmV0; Basic account',
      headerSampleA: 'Cookie: a=1; sid=secret-cookie-tail',
      headerSampleB: 'Set-Cookie: sid=secret-set-cookie; Path=/; HttpOnly',
      inlineSemicolon: 'a=1; sid=inline-sid-secret; session=inline-session-secret; pwd=inline-pwd-secret',
      noteA: 'session=leading-session-secret',
      noteB: 'pwd=leading-pwd-secret',
    },
  });

  assert.equal(cleaned.headers['x-session'], undefined);
  assert.equal(cleaned.headers['x-session-key'], undefined);
  assert.equal(cleaned.headers['x-sid'], undefined);
  assert.equal(cleaned.headers.jsessionid, undefined);
  assert.equal(cleaned.headers.phpsessid, undefined);
  assert.equal(cleaned.headers['connect.sid'], undefined);
  assert.equal(cleaned.headers['x-trace-id'], 'trace-keep-1');

  assert.equal(cleaned.body.title, 'Basic account');
  assert.equal(cleaned.body.subtitle, 'basic layout');
  for (const key of ['session', 'sessionKey', 'jsessionid', 'connect.sid', 'loginPwd', 'pwd', 'sid', 'phpsessid']) {
    assert.equal(cleaned.body[key], '[REDACTED]', `字段 ${key} 应脱敏`);
  }
  const serialized = JSON.stringify(cleaned);
  for (const secret of [
    'raw-h-session', 'raw-h-skey', 'raw-h-sid', 'RAW_JSESS_1', 'RAW_PHPSESS_1', 'raw-connect-sid',
    'raw-session-val', 'raw-session-key-val', 'raw-jsessionid-val', 'raw-connect-sid-val',
    'raw-login-pwd', 'raw-pwd', 'raw-sid', 'raw-phpsessid',
    'q-csid', 'q-pwd', 'q-php', 'q-skey', 'inline-j', 'inline-c', 'YWRtaW46c2VjcmV0',
    'secret-cookie-tail', 'secret-set-cookie', 'inline-sid-secret', 'inline-session-secret',
    'inline-pwd-secret', 'leading-session-secret', 'leading-pwd-secret',
  ]) {
    assert.ok(!serialized.includes(secret), `脱敏结果不得残留：${secret}`);
  }
  assert.match(cleaned.body.url, /tab=home/);
  assert.match(cleaned.body.rawNote, /Basic account/);
  assert.equal(cleaned.body.headerSampleA, 'Cookie: [REDACTED]');
  assert.equal(cleaned.body.headerSampleB, 'Set-Cookie: [REDACTED]');
  assert.equal(cleaned.body.inlineSemicolon, 'a=1; sid=[REDACTED]; session=[REDACTED]; pwd=[REDACTED]');
  assert.equal(cleaned.body.noteA, 'session=[REDACTED]');
  assert.equal(cleaned.body.noteB, 'pwd=[REDACTED]');
});

test('[鉴权] S1: 同板切换身份剥离旧 Authorization/跨身份头并下发子域存储清理头与 Host-only 过期 Cookie', async t => {
  const f = await createScenarioFixture(t, (req, res) => {
    if (req.url === '/api/me') {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      return res.end(JSON.stringify({
        cookie: req.headers.cookie ?? '',
        authorization: req.headers.authorization ?? '',
        tier: req.headers['x-user-tier'] ?? '',
      }));
    }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end('<!doctype html><html><body>ok</body></html>');
  });

  // 1) 首次以 vip 身份访问 home-vip，不触发 Clear-Site-Data
  const firstHtml = await httpRequest(f.app.port, '/', {
    headers: { Host: f.boardHost('home-vip') },
  });
  assert.equal(firstHtml.status, 200);
  assert.equal(firstHtml.headers['clear-site-data'], undefined);

  // 2) 将同一块画板 home-vip 的身份从 vip 切换为 guest
  const canvasPath = path.join(f.projectDir, 'canvas', 'canvas.json');
  const doc = JSON.parse(await readFile(canvasPath, 'utf8'));
  const targetScene = doc.scenes.find(s => s.id === 'home-vip');
  targetScene.data.identity = 'guest';
  await writeFile(canvasPath, JSON.stringify(doc, null, 2));

  // 3) 即使浏览器/页面仍残留旧 Authorization 与 X-User-Tier，切换为 guest 后发往上游时必须全部剥离
  const afterSwitchApi = await httpRequest(f.app.port, '/api/me', {
    headers: {
      Host: f.boardHost('home-vip'),
      Authorization: 'Bearer stale-vip-token',
      'X-User-Tier': 'vip',
      Cookie: 'sid=stale-cookie',
    },
  });
  const mePayload = JSON.parse(afterSwitchApi.body);
  assert.equal(mePayload.authorization, '');
  assert.equal(mePayload.tier, '');
  assert.equal(mePayload.cookie, '');

  // 4) 切换后的首份 HTML 响应携带 Clear-Site-Data: "storage" 与旧 Host-only Cookie 过期指令（无 Domain）
  const afterSwitchHtml = await httpRequest(f.app.port, '/', {
    headers: { Host: f.boardHost('home-vip') },
  });
  assert.equal(afterSwitchHtml.status, 200);
  assert.equal(afterSwitchHtml.headers['clear-site-data'], '"storage"');
  const setCookies = afterSwitchHtml.headers['set-cookie'] ?? [];
  assert.ok(setCookies.some(c => /^sid=; Path=\/; Max-Age=0$/.test(c)), `应过期旧 Host-only sid，实际：${JSON.stringify(setCookies)}`);
  assert.ok(setCookies.some(c => /^tier=; Path=\/; Max-Age=0$/.test(c)), `应过期旧 Host-only tier，实际：${JSON.stringify(setCookies)}`);

  // 5) 同一身份再次刷新不再重复下发 Clear-Site-Data
  const secondHtml = await httpRequest(f.app.port, '/', {
    headers: { Host: f.boardHost('home-vip') },
  });
  assert.equal(secondHtml.headers['clear-site-data'], undefined);
});

test('[隔离] S2: 录制请求过滤逐跳头且未隔离画板支持 fromRecent 录制而不串读隔离画板流量', async t => {
  let seenRecordHeaders = null;
  const f = await createScenarioFixture(t, (req, res) => {
    if (req.url === '/api/hop-check') {
      seenRecordHeaders = { ...req.headers };
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      return res.end(JSON.stringify({ ok: true }));
    }
    if (req.url === '/api/unisolated-feed') {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      return res.end(JSON.stringify({ feed: ['default-item'] }));
    }
    if (req.url === '/api/vip-only') {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      return res.end(JSON.stringify({ secret: 'vip-only-data' }));
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end('{}');
  });

  // 1) 主动录制时过滤 hop-by-hop headers（含 connection/keep-alive/transfer-encoding/upgrade/proxy-* 及 connection 指定头）
  const hopRec = await httpRequest(f.app.port, '/shop/api/mocks/record', {
    method: 'POST',
    headers: { Host: f.canvasHost, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      mockId: 'hop-test',
      serviceId: 'shop-web',
      path: '/api/hop-check',
      fromRecent: false,
      requestHeaders: {
        Connection: 'keep-alive, X-Custom-Hop',
        'Keep-Alive': 'timeout=5',
        'Transfer-Encoding': 'chunked',
        Upgrade: 'websocket',
        'Proxy-Connection': 'keep-alive',
        'Proxy-Authorization': 'Basic YWRtaW46c2VjcmV0',
        'Proxy-Custom': 'drop-me',
        'X-Custom-Hop': 'drop-by-connection',
        'X-Safe-Header': 'keep-me',
      },
    }),
  });
  assert.equal(hopRec.status, 200);
  assert.equal(seenRecordHeaders['keep-alive'], undefined);
  assert.equal(seenRecordHeaders['transfer-encoding'], undefined);
  assert.equal(seenRecordHeaders.upgrade, undefined);
  assert.equal(seenRecordHeaders['proxy-connection'], undefined);
  assert.equal(seenRecordHeaders['proxy-authorization'], undefined);
  assert.equal(seenRecordHeaders['proxy-custom'], undefined);
  assert.equal(seenRecordHeaders['x-custom-hop'], undefined);
  assert.equal(seenRecordHeaders['x-safe-header'], 'keep-me');

  // 2) 未隔离画板 home-default 经默认服务子域访问 /api/unisolated-feed 后，fromRecent=true 可成功命中
  const unisolatedCall = await httpRequest(f.app.port, '/api/unisolated-feed', {
    headers: { Host: f.serviceHost },
  });
  assert.equal(unisolatedCall.status, 200);

  const recUnisolated = await httpRequest(f.app.port, '/shop/api/mocks/record', {
    method: 'POST',
    headers: { Host: f.canvasHost, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      mockId: 'unisolated-mock',
      boardId: 'home-default',
      path: '/api/unisolated-feed',
      fromRecent: true,
    }),
  });
  assert.equal(recUnisolated.status, 200);
  assert.deepEqual(JSON.parse(recUnisolated.body).rule.body, { feed: ['default-item'] });

  // 3) 隔离画板 home-vip 访问 /api/vip-only，未隔离画板 home-default fromRecent=true 不得串读
  const vipCall = await httpRequest(f.app.port, '/api/vip-only', {
    headers: { Host: f.boardHost('home-vip') },
  });
  assert.equal(vipCall.status, 200);

  const crossBoardMiss = await httpRequest(f.app.port, '/shop/api/mocks/record', {
    method: 'POST',
    headers: { Host: f.canvasHost, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      mockId: 'cross-miss',
      boardId: 'home-default',
      path: '/api/vip-only',
      fromRecent: true,
    }),
  });
  assert.equal(crossBoardMiss.status, 404);
});

test('[持久化] S3: mocks 原子写入无残留临时文件、Glob 防 ReDoS、POST 短路模拟排空请求流保持 Keep-Alive 复用正常', async t => {
  const f = await createScenarioFixture(t, (req, res) => {
    if (req.url === '/api/passthrough') {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      return res.end(JSON.stringify({ alive: true }));
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end('{}');
  });

  // 1) Glob 匹配防 ReDoS
  assert.equal(matchGlobPath('/api/users/42/orders', '/api/users/*/orders'), true);
  assert.equal(matchGlobPath('/api/users/42/profile', '/api/users/*/orders'), false);
  const redosPattern = '/' + 'a*'.repeat(40) + 'b';
  const redosInput = '/' + 'a'.repeat(100);
  const t0 = performance.now();
  assert.equal(matchGlobPath(redosInput, redosPattern), false);
  assert.ok(performance.now() - t0 < 50, '对抗性 Glob 匹配必须在 50ms 内完成');

  // 2) 原子写入 canvas/mocks/cart-scenarios.json 无 .tmp 残留
  await saveMockProfile(path.join(f.projectDir, 'canvas'), {
    schema: SCHEMA_VERSION,
    id: 'cart-scenarios',
    name: 'POST 短路测试',
    rules: [
      {
        id: 'post-submit',
        match: { method: 'POST', path: '/api/submit' },
        mode: 'replace',
        status: 200,
        body: { ok: true, mocked: true },
      },
    ],
  });
  const mockFiles = await readdir(path.join(f.projectDir, 'canvas', 'mocks'));
  assert.deepEqual(mockFiles.filter(name => name.endsWith('.tmp')), []);

  // 3) 同一 Keep-Alive 单连接上先发带大请求体的 POST 命中短路模拟，再紧接发 GET 验证连接无残留错位
  const agent = new http.Agent({ keepAlive: true, maxSockets: 1 });
  t.after(() => agent.destroy());
  const keepAliveReq = (reqPath, { method = 'GET', headers = {}, body } = {}) => new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port: f.app.port, path: reqPath, method, headers, agent }, res => {
      const chunks = [];
      res.on('data', chunk => chunks.push(chunk));
      res.once('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', reject);
    if (body !== undefined) req.write(body);
    req.end();
  });

  const boardOrigin = `http://${f.boardHost('home-mocked')}`;
  const largeBody = JSON.stringify({ payload: 'x'.repeat(16 * 1024) });
  const postRes = await keepAliveReq('/api/submit', {
    method: 'POST',
    headers: {
      Host: f.boardHost('home-mocked'),
      Origin: boardOrigin,
      'Content-Type': 'application/json',
      'Content-Length': String(Buffer.byteLength(largeBody)),
    },
    body: largeBody,
  });
  assert.equal(postRes.status, 200);
  assert.equal(JSON.parse(postRes.body).mocked, true);

  const nextGet = await keepAliveReq('/api/passthrough', {
    method: 'GET',
    headers: { Host: f.boardHost('home-mocked') },
  });
  assert.equal(nextGet.status, 200);
  assert.equal(JSON.parse(nextGet.body).alive, true);
});
