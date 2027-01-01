import assert from 'node:assert/strict';
import { createHash, createHmac } from 'node:crypto';
import http from 'node:http';
import { chmod, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { buildBoardProxyOrigin, flatServiceSubdomainLabel } from '@miyoo/schema/board-subdomain';
import { getPhishingHintCopy, installPhishingHint } from '../src/bridge/phishing-hint.js';
import { loadCloudConfig } from '../src/domains/security-public/cloud-config.mjs';
import {
  applySetCookieToJar,
  createIdentityStore,
  credentialConfigHash,
  DEFAULT_IDENTITY_STORE_LIMITS,
  DEFAULT_VISITOR_KEY,
  summarizeIdentities,
} from '../src/domains/security-public/identities.mjs';
import {
  buildLogoutCookieHeaders,
  deriveVisitorKey,
  enforcePublicProjectAccess,
  filterUpstreamSetCookies,
  isInternalMiyooCookieName,
  issueSessionCookie,
  parseCookieCandidates,
  reviewerCookieNameFor,
  sessionCookieNameFor,
  stripInternalMiyooCookies,
  verifySessionCookie,
} from '../src/domains/security-public/public-auth.mjs';
import {
  checkPublicProxyWsWriteGate,
  isDeniedWritePath,
  normalizeDenyCheckPath,
  redactHeadersAndSecrets,
  resolvePublicPhishingMode,
} from '../src/domains/security-public/public-proxy-policy.mjs';
import { createPublicWsRegistry } from '../src/domains/security-public/public-ws-upgrade.mjs';
import { checkPublicProjectRoute } from '../src/domains/security-public/public-review-guard.mjs';
import { createRateLimiter } from '../src/domains/security-public/rate-limit.mjs';
import { start } from '../src/server.mjs';
import { cookiePairHeader, createFakeDom, createPublicCredTestApp, deriveTestSigningKey, openWsUpgrade, rawReq, signTestPayload } from './helpers/public-review-harness.mjs';

test('[隔离] AC-07: 公网 WS 五步门控（401 / CSWSH 403 / viewerWritePolicy 403 / 429 / 隔离 Jar 注入 / 101 Set-Cookie Vault / 登出与轮换断连）', async t => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'miyoo-ac07-ws-'));
  t.after(() => rm(tmp, { recursive: true, force: true }));

  const seenHttp = [];
  const seenWs = [];
  const wsSockets = new Set();
  const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
  const upstream = http.createServer((req, res) => {
    seenHttp.push({ url: req.url, cookie: req.headers.cookie ?? null, auth: req.headers.authorization ?? null });
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ cookie: req.headers.cookie ?? null, auth: req.headers.authorization ?? null }));
  });
  upstream.on('upgrade', (req, socket) => {
    wsSockets.add(socket);
    socket.once('close', () => wsSockets.delete(socket));
    socket.on('end', () => socket.destroy());
    socket.on('error', () => socket.destroy());
    seenWs.push({
      url: req.url,
      cookie: req.headers.cookie ?? null,
      auth: req.headers.authorization ?? null,
      tenant: req.headers['x-tenant'] ?? null,
      origin: req.headers.origin ?? null,
    });
    const accept = createHash('sha1').update((req.headers['sec-websocket-key'] ?? '') + WS_GUID).digest('base64');
    const setCookies = req.url === '/ws-strict'
      ? ['sid=WS_STRICT_SESSION; Path=/; HttpOnly']
      : [
          'sid=WS_NEW_SESSION; Path=/; HttpOnly; Domain=.staging.example.com',
          'XSRF-TOKEN=ws-csrf-ok; Path=/; Domain=.staging.example.com',
          'miyoo_review_session_demo=forged; Domain=.canvas.example.com',
        ];
    socket.write([
      'HTTP/1.1 101 Switching Protocols',
      'Connection: Upgrade',
      'Upgrade: websocket',
      `Sec-WebSocket-Accept: ${accept}`,
      ...setCookies.map(c => `Set-Cookie: ${c}`),
      '',
      '',
    ].join('\r\n'));
    socket.on('data', chunk => {
      if (!socket.destroyed) socket.write(Buffer.concat([Buffer.from('echo:'), chunk]));
    });
  });
  await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    for (const s of wsSockets) s.destroy();
    upstream.closeAllConnections?.();
    return new Promise(resolve => upstream.close(resolve));
  });
  const upstreamOrigin = `http://127.0.0.1:${upstream.address().port}`;

  const projectDir = path.join(tmp, 'proj');
  const otherDir = path.join(tmp, 'other');
  await mkdir(path.join(projectDir, 'canvas'), { recursive: true });
  await mkdir(path.join(otherDir, 'canvas'), { recursive: true });
  await writeFile(path.join(projectDir, 'canvas', 'canvas.json'), JSON.stringify({
    schema: 'miyoo/0',
    title: 'AC-07 WS',
    identities: [{ id: 'vip', name: 'VIP', isDefault: true }],
    scenes: [
      { id: 'vip-board', title: 'VIP Board', source: { kind: 'url', service: 'shop', path: '/vip' }, data: { identity: 'vip' } },
      { id: 'strict-board', title: 'Strict', source: { kind: 'url', service: 'strict', path: '/s' }, data: { identity: 'vip' } },
      { id: 'blocked-board', title: 'Blocked', source: { kind: 'url', service: 'blocked', path: '/b' } },
    ],
  }, null, 2));
  await writeFile(path.join(otherDir, 'canvas', 'canvas.json'), JSON.stringify({
    schema: 'miyoo/0',
    title: 'Other',
    scenes: [{ id: 'home', title: 'Home', source: { kind: 'url', url: 'https://example.com/' } }],
  }, null, 2));

  const sessionSecret = 'ac07-ws-secret-0123456789abcdef';
  const app = await start({
    port: 0,
    lock: false,
    miyooHome: path.join(tmp, 'home'),
    serverMode: 'public-review',
    baseDomain: 'canvas.example.com',
    publicProtocol: 'https',
    rateLimits: { wsConcurrent: 2 },
    cloudConfig: {
      sessionSecret,
      projects: {
        demo: {
          projectDir,
          viewToken: 'ac07-view',
          reviewToken: 'ac07-review',
          identities: {
            vip: {
              cookies: { sid: 'SEED_VIP' },
              headers: { Authorization: 'Bearer VIP_WS_TOKEN', 'X-Tenant': 'staging-vip' },
            },
          },
          upstreams: {
            shop: {
              type: 'remote',
              target: upstreamOrigin,
              writePolicy: 'allow-all',
              credentialMode: 'scenario-only',
              defaultIdentity: 'vip',
              exposeCookieNames: ['XSRF-TOKEN'],
              allowPrivateTarget: true,
            },
            strict: {
              type: 'remote',
              target: upstreamOrigin,
              writePolicy: 'allow-all',
              viewerWritePolicy: 'block',
              credentialMode: 'scenario-only',
              defaultIdentity: 'vip',
              allowPrivateTarget: true,
            },
            blocked: {
              type: 'remote',
              target: upstreamOrigin,
              writePolicy: 'block',
              allowPrivateTarget: true,
            },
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
    const list = Array.isArray(res.headers['set-cookie']) ? res.headers['set-cookie'] : [res.headers['set-cookie']];
    return list.map(item => item.split(';', 1)[0]).join('; ');
  };

  const cookieA = await login('demo', 'ac07-review');
  const cookieStrict = await login('demo', 'ac07-review');
  const cookieB = await login('demo', 'ac07-view');
  const otherCookie = await login('other', 'other-view');

  const shopOrigin = `https://${flatServiceSubdomainLabel('shop', 'demo')}.canvas.example.com`;
  const boardOrigin = buildBoardProxyOrigin(shopOrigin, 'vip-board');
  const boardHost = new URL(boardOrigin).host;
  const strictOrigin = `https://${flatServiceSubdomainLabel('strict', 'demo')}.canvas.example.com`;
  const strictHost = new URL(strictOrigin).host;
  const blockedOrigin = `https://${flatServiceSubdomainLabel('blocked', 'demo')}.canvas.example.com`;
  const blockedHost = new URL(blockedOrigin).host;

  // 1) 无会话 / 他项目 Cookie -> 401
  assert.equal((await openWsUpgrade(app.port, { headers: { Host: boardHost, Origin: boardOrigin } })).status, 401);
  assert.equal((await openWsUpgrade(app.port, { headers: { Host: boardHost, Origin: boardOrigin, Cookie: otherCookie } })).status, 401);

  // 2) 跨源 Origin / 主站 Origin / 缺失 Origin -> 403（防 CSWSH）
  for (const badOrigin of ['https://evil.example', mainOrigin, undefined]) {
    const headers = { Host: boardHost, Cookie: cookieA };
    if (badOrigin !== undefined) headers.Origin = badOrigin;
    const res = await openWsUpgrade(app.port, { headers });
    assert.equal(res.kind, 'response');
    assert.equal(res.status, 403);
  }
  assert.equal(seenWs.length, 0);

  // 3) viewerWritePolicy: "block" 下 viewer -> 403，commenter -> 101；writePolicy: "block" -> 403
  assert.equal((await openWsUpgrade(app.port, { headers: { Host: strictHost, Origin: strictOrigin, Cookie: cookieB } })).status, 403);
  assert.equal((await openWsUpgrade(app.port, { headers: { Host: blockedHost, Origin: blockedOrigin, Cookie: cookieA } })).status, 403);
  const strictCommenterWs = await openWsUpgrade(app.port, {
    path: '/ws-strict',
    headers: { Host: strictHost, Origin: strictOrigin, Cookie: cookieStrict, 'X-Forwarded-For': '198.51.100.71' },
  });
  assert.equal(strictCommenterWs.kind, 'upgrade');
  assert.equal(strictCommenterWs.status, 101);
  strictCommenterWs.socket.destroy();
  await new Promise(resolve => setTimeout(resolve, 30));

  // 4) 合法同源 Origin -> 101；上游收到访客专属隔离 Jar Cookie/Header 且无 miyoo_* / 浏览器脏 Cookie；
  //    101 Set-Cookie 被 Vault 收入 Jar，浏览器仅收到白名单 exposeCookieNames（Host-only + Secure）
  const wsA = await openWsUpgrade(app.port, {
    headers: {
      Host: boardHost,
      Origin: boardOrigin,
      Cookie: `${cookieA}; evil_client=1`,
      'X-Forwarded-For': '198.51.100.70',
    },
  });
  assert.equal(wsA.kind, 'upgrade');
  assert.equal(wsA.status, 101);
  t.after(() => wsA.socket.destroy());

  const upstreamWsA = seenWs.at(-1);
  assert.equal(upstreamWsA.cookie, 'sid=SEED_VIP');
  assert.equal(upstreamWsA.auth, 'Bearer VIP_WS_TOKEN');
  assert.equal(upstreamWsA.tenant, 'staging-vip');
  assert.equal(upstreamWsA.origin, upstreamOrigin);

  const clientSetCookies = [wsA.res.headers['set-cookie']].flat().filter(Boolean);
  assert.equal(clientSetCookies.length, 1);
  assert.match(clientSetCookies[0], /^XSRF-TOKEN=ws-csrf-ok;/);
  assert.match(clientSetCookies[0], /;\s*Secure\b/i);
  assert.doesNotMatch(clientSetCookies[0], /Domain=/i);
  assert.doesNotMatch(clientSetCookies.join('\n'), /sid=|WS_NEW_SESSION|miyoo_/i);

  // 验证 101 Set-Cookie 已被写入访客 A 的隔离 Jar，而访客 B 仍保持 SEED_VIP
  const httpA = await rawReq(app.port, { path: '/vip', headers: { Host: boardHost, Cookie: cookieA } });
  const httpB = await rawReq(app.port, { path: '/vip', headers: { Host: boardHost, Cookie: cookieB } });
  assert.equal(JSON.parse(httpA.body).cookie, 'sid=WS_NEW_SESSION; XSRF-TOKEN=ws-csrf-ok');
  assert.equal(JSON.parse(httpB.body).cookie, 'sid=SEED_VIP');
  assert.ok(seenHttp.length >= 2);

  // 5) 单 IP wsConcurrent=2 超限返回 429
  const ws2 = await openWsUpgrade(app.port, {
    headers: { Host: boardHost, Origin: boardOrigin, Cookie: cookieB, 'X-Forwarded-For': '198.51.100.70' },
  });
  assert.equal(ws2.kind, 'upgrade');
  t.after(() => ws2.socket.destroy());
  const wsLimited = await openWsUpgrade(app.port, {
    headers: { Host: boardHost, Origin: boardOrigin, Cookie: cookieB, 'X-Forwarded-For': '198.51.100.70' },
  });
  assert.equal(wsLimited.kind, 'response');
  assert.equal(wsLimited.status, 429);

  // 6) 主动登出立即断开该访客存量公网 WS（不影响另一访客 WS）
  const wsAClosed = new Promise(resolve => wsA.socket.once('close', resolve));
  const logoutRes = await rawReq(app.port, {
    method: 'POST',
    path: '/demo/api/auth/logout',
    headers: { Host: mainHost, Origin: mainOrigin, 'Sec-Fetch-Site': 'same-origin', Cookie: cookieA },
  });
  assert.equal(logoutRes.status, 200);
  await wsAClosed;
  assert.equal(ws2.socket.destroyed, false);

  // 7) wsRegistry 口令轮换清理：仅断开 token 摘要失配的旧连接
  const reg = createPublicWsRegistry();
  let destroyedOld = false;
  let destroyedCurrent = false;
  const fakeOld = { destroyed: false, once() {}, destroy() { destroyedOld = true; this.destroyed = true; } };
  const fakeCurrent = { destroyed: false, once() {}, destroy() { destroyedCurrent = true; this.destroyed = true; } };
  reg.track(fakeOld, { slug: 'demo', visitorKey: 'v1', projectConfig: { viewToken: 'old-v', reviewToken: 'old-r' } });
  reg.track(fakeCurrent, { slug: 'demo', visitorKey: 'v2', projectConfig: { viewToken: 'new-v', reviewToken: 'new-r' } });
  assert.equal(reg.disconnectStale('demo', { viewToken: 'new-v', reviewToken: 'new-r' }), 1);
  assert.equal(destroyedOld, true);
  assert.equal(destroyedCurrent, false);
});

test('[鉴权] 防钓鱼轻提示：本机模式零注入零提示，公网模式按 credentialMode 展示常驻条与密码框聚焦提示', async t => {
  // 1) 模式解析与文案单测
  assert.equal(resolvePublicPhishingMode({ isPublicReview: false, service: { credentialMode: 'visitor-login' }, isScenarioOnly: false }), null);
  assert.equal(resolvePublicPhishingMode({ isPublicReview: true, service: { credentialMode: 'scenario-only' }, isScenarioOnly: true }), 'scenario-only');
  assert.equal(resolvePublicPhishingMode({ isPublicReview: true, service: { credentialMode: 'visitor-login' }, isScenarioOnly: true }), 'scenario-only');
  assert.equal(resolvePublicPhishingMode({ isPublicReview: true, service: { credentialMode: 'visitor-login' }, isScenarioOnly: false }), 'visitor-login');
  assert.equal(resolvePublicPhishingMode({ isPublicReview: true, service: { credentialMode: 'none' }, isScenarioOnly: false }), 'none');
  assert.equal(getPhishingHintCopy(null), null);
  assert.equal(getPhishingHintCopy(''), null);

  // 2) 本机模式（空 mode）在 DOM 中完全不挂载节点也不注册监听
  const localDom = createFakeDom();
  const localHandle = installPhishingHint(localDom, '');
  assert.equal(localHandle.installed, false);
  assert.equal(localDom.findBanner(), null);
  assert.equal(localDom.findToast(), null);
  assert.equal(localDom.listenerCount(), 0);

  // 3) scenario-only：无顶部常驻条，聚焦 <input type="password"> 显示预配测试号轻提示，失焦隐藏
  const scenarioDom = createFakeDom();
  const scenarioHandle = installPhishingHint(scenarioDom, 'scenario-only');
  assert.equal(scenarioHandle.installed, true);
  assert.equal(scenarioDom.findBanner(), null);
  scenarioDom.dispatch('focusin', { target: { tagName: 'INPUT', type: 'text' } }, true);
  assert.equal(scenarioDom.findToast(), null);
  const pwdTarget = { tagName: 'INPUT', type: 'password' };
  scenarioDom.dispatch('focusin', { target: pwdTarget }, true);
  assert.equal(scenarioDom.findToast()?.textContent, '已预配测试号，请勿输入真实密码');
  scenarioDom.dispatch('focusout', { target: pwdTarget }, true);
  assert.equal(scenarioDom.findToast()?.style.display, 'none');
  scenarioHandle.destroy();

  // 4) visitor-login：常驻顶部轻提示条 + 聚焦密码框提示
  const visitorDom = createFakeDom();
  const visitorHandle = installPhishingHint(visitorDom, 'visitor-login');
  assert.equal(visitorHandle.installed, true);
  assert.equal(visitorDom.findBanner()?.textContent, '公网评审代理中，请勿输入真实密码');
  visitorDom.dispatch('focusin', { target: pwdTarget }, true);
  assert.equal(visitorDom.findToast()?.textContent, '公网评审代理中，请勿输入真实密码');
  visitorHandle.destroy();
  assert.equal(visitorDom.findBanner(), null);

  // 5) 端到端 HTML 注入核对：公网下带 data-miyoo-phishing-mode，本机下零属性注入
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'miyoo-phishing-e2e-'));
  t.after(() => rm(tmp, { recursive: true, force: true }));
  const htmlUpstream = http.createServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end('<!doctype html><html><head></head><body><input type="password"></body></html>');
  });
  await new Promise(resolve => htmlUpstream.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => htmlUpstream.close(resolve)));
  const upstreamOrigin = `http://127.0.0.1:${htmlUpstream.address().port}`;

  const projectDir = path.join(tmp, 'proj');
  const profileDir = path.join(tmp, 'profile');
  await mkdir(path.join(projectDir, 'canvas'), { recursive: true });
  await mkdir(profileDir, { recursive: true });
  await writeFile(path.join(projectDir, 'canvas', 'canvas.json'), JSON.stringify({
    schema: 'miyoo/0',
    title: 'Phishing Hint',
    identities: [{ id: 'vip', name: 'VIP' }],
    scenes: [
      { id: 'scen', title: 'Scenario', source: { kind: 'url', service: 'scen', path: '/' }, data: { identity: 'vip' } },
      { id: 'vis', title: 'Visitor', source: { kind: 'url', service: 'vis', path: '/' } },
    ],
  }, null, 2));
  await writeFile(path.join(profileDir, 'profile.json'), JSON.stringify({
    schema: 'miyoo/0',
    id: 'local-phish',
    services: [{ id: 'scen', origin: upstreamOrigin }],
  }, null, 2));

  const pubApp = await start({
    port: 0,
    lock: false,
    miyooHome: path.join(tmp, 'pub-home'),
    serverMode: 'public-review',
    baseDomain: 'canvas.example.com',
    publicProtocol: 'https',
    cloudConfig: {
      sessionSecret: 'phishing-hint-secret-0123456789ab',
      projects: {
        demo: {
          projectDir,
          viewToken: 'phish-view',
          identities: { vip: { cookies: { sid: 's1' } } },
          upstreams: {
            scen: { type: 'remote', target: upstreamOrigin, credentialMode: 'scenario-only', defaultIdentity: 'vip', allowPrivateTarget: true },
            vis: { type: 'remote', target: upstreamOrigin, credentialMode: 'visitor-login', allowPrivateTarget: true },
          },
        },
      },
    },
  });
  t.after(() => pubApp.close());

  const loginRes = await rawReq(pubApp.port, {
    method: 'POST',
    path: '/demo/api/auth',
    headers: { Host: 'canvas.example.com', Origin: 'https://canvas.example.com', 'Sec-Fetch-Site': 'same-origin', 'Content-Type': 'application/json' },
    body: JSON.stringify({ token: 'phish-view' }),
  });
  const cookie = [loginRes.headers['set-cookie']].flat().map(item => item.split(';', 1)[0]).join('; ');
  const scenHtml = await rawReq(pubApp.port, { path: '/', headers: { Host: `${flatServiceSubdomainLabel('scen', 'demo')}.canvas.example.com`, Cookie: cookie } });
  const visHtml = await rawReq(pubApp.port, { path: '/', headers: { Host: `${flatServiceSubdomainLabel('vis', 'demo')}.canvas.example.com`, Cookie: cookie } });
  assert.match(scenHtml.body, /data-miyoo-phishing-mode="scenario-only"/);
  assert.match(visHtml.body, /data-miyoo-phishing-mode="visitor-login"/);

  const localApp = await start({
    port: 0,
    lock: false,
    miyooHome: path.join(tmp, 'local-home'),
    project: projectDir,
    profile: profileDir,
  });
  t.after(() => localApp.close());
  const localCanvas = await rawReq(localApp.port, {
    path: `/${localApp.slug}/api/canvas`,
    headers: { Host: new URL(localApp.origin).host },
  });
  assert.equal(localCanvas.status, 200);
  const localScen = JSON.parse(localCanvas.body).runtime.services.find(s => s.id === 'scen');
  const localHost = new URL(localScen.proxyOrigin).host;
  const localHtml = await rawReq(localApp.port, { path: '/', headers: { Host: localHost } });
  assert.equal(localHtml.status, 200);
  assert.doesNotMatch(localHtml.body, /data-miyoo-phishing-mode/);
});

test('[鉴权] P1-01/P2-01/P2-02 回归: WS 写门控对齐、降级重登清旧会话与存量 WS、矩阵空段 fail-closed', async t => {
  // 1) P2-02: 纯矩阵参数空段 fail-closed（直接返回 null 并触发 deny 拦截）
  assert.equal(normalizeDenyCheckPath('/api/;v=1/custom/destroy'), null);
  assert.equal(normalizeDenyCheckPath('/api/;v=1/'), null);
  assert.equal(normalizeDenyCheckPath('/api/;v=1'), null);
  assert.equal(normalizeDenyCheckPath('/api/logout;v=1'), '/api/logout');
  assert.equal(isDeniedWritePath('/api/;v=1/custom/destroy', ['/api/other']), true);

  // 2) P1-01 单测: allow-auth + viewerWritePolicy=inherit、未传 pathname、denyWritePaths 与穿越变形
  const allowAuthSvc = {
    writePolicy: 'allow-auth',
    viewerWritePolicy: 'inherit',
    allowWritePaths: ['/ws/auth', '/ws/live/*'],
    denyWritePaths: ['/ws/admin'],
  };
  assert.equal(checkPublicProxyWsWriteGate({ service: allowAuthSvc, pathname: '/ws/other', role: 'viewer' }).allowed, false);
  assert.equal(checkPublicProxyWsWriteGate({ service: allowAuthSvc, pathname: '/ws/other', role: 'viewer' }).code, 'VIEWER_WRITE_BLOCKED');
  assert.equal(checkPublicProxyWsWriteGate({ service: allowAuthSvc, role: 'viewer' }).allowed, false);
  assert.equal(checkPublicProxyWsWriteGate({ service: allowAuthSvc, pathname: '/ws/other', role: 'commenter' }).allowed, false);
  assert.equal(checkPublicProxyWsWriteGate({ service: allowAuthSvc, pathname: '/ws/other', role: 'commenter' }).code, 'UPSTREAM_WRITE_BLOCKED');
  assert.equal(checkPublicProxyWsWriteGate({ service: allowAuthSvc, pathname: '/ws/auth', role: 'viewer' }).allowed, true);
  assert.equal(checkPublicProxyWsWriteGate({ service: allowAuthSvc, pathname: '/ws/live/room', role: 'viewer' }).allowed, true);
  assert.equal(checkPublicProxyWsWriteGate({ service: allowAuthSvc, pathname: '/ws/admin', role: 'commenter' }).allowed, false);
  assert.equal(checkPublicProxyWsWriteGate({ service: allowAuthSvc, pathname: '/ws/admin', role: 'commenter' }).code, 'SCENARIO_AUTH_PROTECTED');
  assert.equal(checkPublicProxyWsWriteGate({ service: allowAuthSvc, pathname: '/ws/%2e%2e/auth', role: 'commenter' }).allowed, false);
  assert.equal(checkPublicProxyWsWriteGate({ service: allowAuthSvc, pathname: '/ws/%2e%2e/auth', role: 'commenter' }).code, 'SCENARIO_AUTH_PROTECTED');
  assert.equal(checkPublicProxyWsWriteGate({ service: { writePolicy: 'allow-all' }, pathname: '/ws/%2e%2e/secret', role: 'commenter' }).allowed, false);
  assert.equal(checkPublicProxyWsWriteGate({ service: { writePolicy: 'allow-all' }, pathname: '/ws/login', role: 'commenter', isScenarioOnly: true }).code, 'SCENARIO_AUTH_PROTECTED');

  // 3) P2-01 单测: POST /api/auth 与 GET /?token= 降级重登时吊销旧会话并触发 onLogout 清理旧 visitorKey
  const cfg = { slug: 'demo', viewToken: 'view-reg', reviewToken: 'review-reg' };
  const secret = 'regression-session-secret-0123456789';
  const evicted = [];
  const rateLimiter = createRateLimiter();
  const callAuth = async ({ method, subpath, rawSearch = '', cookie = '', body = null }) => {
    let status = 0;
    let headers = {};
    let payload = null;
    const req = {
      method,
      headers: {
        origin: 'https://canvas.example.com',
        'sec-fetch-site': 'same-origin',
        ...(cookie ? { cookie } : {}),
        ...(body !== null ? { 'content-type': 'application/json' } : {}),
      },
      socket: { remoteAddress: '127.0.0.1' },
      iterator: async function* () {
        if (body !== null) yield Buffer.from(body, 'utf8');
      },
    };
    const res = {
      writeHead(code, h) { status = code; headers = h; },
      end(data) { payload = data; },
    };
    await enforcePublicProjectAccess({
      request: req,
      response: res,
      slug: 'demo',
      subpath,
      rawSearch,
      projectConfig: cfg,
      globalSecret: secret,
      cookieDomain: 'canvas.example.com',
      origin: 'https://canvas.example.com',
      secure: true,
      rateLimiter,
      onLogout: key => evicted.push(key),
      send: (_res, code, text, h = {}) => { status = code; payload = text; headers = h; },
      json: (_res, code, data, h = {}) => { status = code; payload = data; headers = h; },
    });
    return { status, headers, payload };
  };

  const commenter1 = issueSessionCookie({
    slug: 'demo', role: 'commenter', matchedToken: cfg.reviewToken, projectConfig: cfg, globalSecret: secret, cookieDomain: 'canvas.example.com', secure: true,
  });
  const postSwitch = await callAuth({
    method: 'POST',
    subpath: '/api/auth',
    cookie: cookiePairHeader(commenter1.cookieHeaders),
    body: JSON.stringify({ token: cfg.viewToken }),
  });
  assert.equal(postSwitch.status, 200);
  assert.equal(postSwitch.payload.role, 'viewer');
  assert.deepEqual(evicted, [commenter1.session.visitorKey]);
  assert.equal(verifySessionCookie({ headers: { cookie: cookiePairHeader(commenter1.cookieHeaders) } }, { slug: 'demo', projectConfig: cfg, globalSecret: secret }), null);

  const commenter2 = issueSessionCookie({
    slug: 'demo', role: 'commenter', matchedToken: cfg.reviewToken, projectConfig: cfg, globalSecret: secret, cookieDomain: 'canvas.example.com', secure: true,
  });
  const getSwitch = await callAuth({
    method: 'GET',
    subpath: '/',
    rawSearch: `token=${cfg.viewToken}`,
    cookie: cookiePairHeader(commenter2.cookieHeaders),
  });
  assert.equal(getSwitch.status, 302);
  assert.deepEqual(evicted, [commenter1.session.visitorKey, commenter2.session.visitorKey]);
  assert.equal(verifySessionCookie({ headers: { cookie: cookiePairHeader(commenter2.cookieHeaders) } }, { slug: 'demo', projectConfig: cfg, globalSecret: secret }), null);

  // 4) 端到端回归: WS allow-auth 继承 / denyWritePaths / %2e%2e 403 / 降级重登断开存量 WS 并清空旧 Jar 桶 / 矩阵空段 HTTP 403
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'miyoo-sec-reg-'));
  t.after(() => rm(tmp, { recursive: true, force: true }));
  const wsSockets = new Set();
  const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
  const upstream = http.createServer((req, res) => {
    if (req.url === '/mutate-jar') {
      res.writeHead(200, { 'Content-Type': 'application/json', 'Set-Cookie': 'sid=MUTATED; Path=/' });
      res.end('{}');
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true, url: req.url, cookie: req.headers.cookie ?? null }));
  });
  upstream.on('upgrade', (req, socket) => {
    wsSockets.add(socket);
    socket.once('close', () => wsSockets.delete(socket));
    socket.on('error', () => socket.destroy());
    const accept = createHash('sha1').update((req.headers['sec-websocket-key'] ?? '') + WS_GUID).digest('base64');
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
  });
  await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    for (const s of wsSockets) s.destroy();
    upstream.closeAllConnections?.();
    return new Promise(resolve => upstream.close(resolve));
  });
  const upstreamOrigin = `http://127.0.0.1:${upstream.address().port}`;
  const projectDir = path.join(tmp, 'proj');
  await mkdir(path.join(projectDir, 'canvas'), { recursive: true });
  await writeFile(path.join(projectDir, 'canvas', 'canvas.json'), JSON.stringify({
    schema: 'miyoo/0',
    title: 'Security Reg',
    identities: [{ id: 'vip', name: 'VIP', isDefault: true }],
    scenes: [
      { id: 'auth-board', title: 'Auth WS', source: { kind: 'url', service: 'authws', path: '/' }, data: { identity: 'vip' } },
      { id: 'open-board', title: 'Open WS', source: { kind: 'url', service: 'openws', path: '/' }, data: { identity: 'vip' } },
    ],
  }, null, 2));

  const app = await start({
    port: 0,
    lock: false,
    miyooHome: path.join(tmp, 'home'),
    serverMode: 'public-review',
    baseDomain: 'canvas.example.com',
    publicProtocol: 'https',
    cloudConfig: {
      sessionSecret: 'sec-reg-e2e-secret-0123456789abc',
      projects: {
        demo: {
          projectDir,
          viewToken: 'reg-view',
          reviewToken: 'reg-review',
          identities: { vip: { cookies: { sid: 'SEED_VIP' } } },
          upstreams: {
            authws: {
              type: 'remote',
              target: upstreamOrigin,
              writePolicy: 'allow-auth',
              viewerWritePolicy: 'inherit',
              allowWritePaths: ['/ws/auth'],
              denyWritePaths: ['/ws/admin'],
              credentialMode: 'scenario-only',
              defaultIdentity: 'vip',
              allowPrivateTarget: true,
            },
            openws: {
              type: 'remote',
              target: upstreamOrigin,
              writePolicy: 'allow-all',
              denyWritePaths: ['/api/custom/destroy'],
              credentialMode: 'scenario-only',
              defaultIdentity: 'vip',
              allowPrivateTarget: true,
            },
          },
        },
      },
    },
  });
  t.after(() => app.close());

  const mainHost = 'canvas.example.com';
  const mainOrigin = 'https://canvas.example.com';
  const loginReq = async (token, existingCookie = '') => {
    const res = await rawReq(app.port, {
      method: 'POST',
      path: '/demo/api/auth',
      headers: {
        Host: mainHost,
        Origin: mainOrigin,
        'Sec-Fetch-Site': 'same-origin',
        'Content-Type': 'application/json',
        ...(existingCookie ? { Cookie: existingCookie } : {}),
      },
      body: JSON.stringify({ token }),
    });
    assert.equal(res.status, 200);
    return cookiePairHeader(res.headers['set-cookie']);
  };

  const commenterCookie = await loginReq('reg-review');
  const viewerCookie = await loginReq('reg-view');
  const authOrigin = `https://${flatServiceSubdomainLabel('authws', 'demo')}.canvas.example.com`;
  const authHost = new URL(authOrigin).host;
  const openOrigin = `https://${flatServiceSubdomainLabel('openws', 'demo')}.canvas.example.com`;
  const openHost = new URL(openOrigin).host;

  // allow-auth + inherit: 未命中 403，命中 101，denyWritePaths 与 %2e%2e 403，非法路径 400
  assert.equal((await openWsUpgrade(app.port, { path: '/ws/other', headers: { Host: authHost, Origin: authOrigin, Cookie: viewerCookie } })).status, 403);
  const allowedViewerWs = await openWsUpgrade(app.port, { path: '/ws/auth', headers: { Host: authHost, Origin: authOrigin, Cookie: viewerCookie } });
  assert.equal(allowedViewerWs.kind, 'upgrade');
  assert.equal(allowedViewerWs.status, 101);
  allowedViewerWs.socket.destroy();

  assert.equal((await openWsUpgrade(app.port, { path: '/ws/admin', headers: { Host: authHost, Origin: authOrigin, Cookie: commenterCookie } })).status, 403);
  assert.equal((await openWsUpgrade(app.port, { path: '/ws/%2e%2e/auth', headers: { Host: authHost, Origin: authOrigin, Cookie: commenterCookie } })).status, 403);
  assert.equal((await openWsUpgrade(app.port, { path: '/ws/login', headers: { Host: openHost, Origin: openOrigin, Cookie: commenterCookie } })).status, 403);
  assert.equal((await openWsUpgrade(app.port, { path: '//evil/ws', headers: { Host: openHost, Origin: openOrigin, Cookie: commenterCookie } })).status, 400);

  // HTTP 纯矩阵参数空段拦截 403 SCENARIO_AUTH_PROTECTED
  const matrixRes = await rawReq(app.port, {
    method: 'POST',
    path: '/api/;v=1/custom/destroy',
    headers: { Host: openHost, Origin: openOrigin, 'Sec-Fetch-Site': 'same-origin', Cookie: commenterCookie },
    body: '{}',
  });
  assert.equal(matrixRes.status, 403);
  assert.equal(JSON.parse(matrixRes.body).code, 'SCENARIO_AUTH_PROTECTED');

  // commenter 改写 Jar 并建立存量 WS，随后同浏览器携带旧 Cookie 降级重登为 viewer：存量 WS 断开、旧会话 401、新会话 Jar 重置回 SEED_VIP
  await rawReq(app.port, { path: '/mutate-jar', headers: { Host: openHost, Cookie: commenterCookie } });
  const liveCommenterWs = await openWsUpgrade(app.port, { path: '/ws/live', headers: { Host: openHost, Origin: openOrigin, Cookie: commenterCookie } });
  assert.equal(liveCommenterWs.kind, 'upgrade');
  t.after(() => liveCommenterWs.socket.destroy());
  const wsClosed = new Promise(resolve => liveCommenterWs.socket.once('close', resolve));

  const downgradedCookie = await loginReq('reg-view', commenterCookie);
  await wsClosed;
  assert.equal((await rawReq(app.port, { path: '/check', headers: { Host: openHost, Cookie: commenterCookie } })).status, 401);
  const afterDowngrade = JSON.parse((await rawReq(app.port, { path: '/check', headers: { Host: openHost, Cookie: downgradedCookie } })).body);
  assert.equal(afterDowngrade.cookie, 'sid=SEED_VIP');
});
