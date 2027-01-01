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

test('[隔离] AC-01 / AC-02 / AC-04: A/B/C 三访客跨角色 Jar 隔离、__Host- 零下发浏览器与双向 Cookie 防火墙', async t => {
  const seen = [];
  const ctx = await createPublicCredTestApp(t, {
    upstreamHandler: (req, res) => {
      seen.push({
        url: req.url,
        cookie: req.headers.cookie ?? null,
        authorization: req.headers.authorization ?? null,
        tenant: req.headers['x-tenant'] ?? null,
        wafBypass: req.headers['x-staging-bypass-token'] ?? null,
      });
      if (req.url === '/rotate-a') {
        res.writeHead(200, {
          'Content-Type': 'application/json',
          'Set-Cookie': [
            'sid=A_NEW; Path=/; HttpOnly',
            '__Host-sess=secret_host_val; Secure; Path=/; HttpOnly',
            'refresh=tok_refresh_val; Path=/',
            'miyoo_review_session_demo=forged_by_upstream; Domain=.canvas.example.com; Path=/',
            '__Host-miyoo_fake=forged_host; Secure; Path=/',
          ],
        });
        res.end(JSON.stringify({ ok: true }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        cookie: req.headers.cookie ?? null,
        authorization: req.headers.authorization ?? null,
        tenant: req.headers['x-tenant'] ?? null,
        wafBypass: req.headers['x-staging-bypass-token'] ?? null,
      }));
    },
  });

  const cookieA = await ctx.login('review-tok-step2'); // commenter
  const cookieB = await ctx.login('view-tok-step2');   // viewer 1
  const cookieC = await ctx.login('view-tok-step2');   // viewer 2

  // AC-04 + AC-02: 访客 A 携带内部 Cookie、浏览器伪造 Cookie 和 Authorization 访问 b-- 画板
  const rotateA = await rawReq(ctx.app.port, {
    path: '/rotate-a',
    headers: {
      Host: ctx.boardHost,
      Cookie: `${cookieA}; evil_client=1`,
      Authorization: 'Bearer EVIL_CLIENT_AUTH',
      'X-Staging-Bypass-Token': 'forged-client-bypass',
    },
  });
  assert.equal(rotateA.status, 200);
  // AC-02: scenario-only 默认彻底删除发往浏览器的 Set-Cookie（含 __Host- 与普通业务 Cookie 及伪造 miyoo_*）
  assert.equal(rotateA.headers['set-cookie'], undefined);
  // AC-04: 上游收到的仅含服务端 VIP 种子凭据与固定受信头，0 字节内部/客户端脏 Cookie
  assert.equal(seen[0].cookie, 'sid=SEED_VIP');
  assert.equal(seen[0].authorization, 'Bearer VIP_SEED_BEARER');
  assert.equal(seen[0].tenant, 'staging-vip');
  assert.equal(seen[0].wafBypass, 'waf-bypass-secret-999');

  // AC-01 + AC-02: 访客 A 下一跳收到更新后的 sid=A_NEW、__Host-sess=secret_host_val 与 refresh=tok_refresh_val，且不含伪造 miyoo_*
  const nextA = JSON.parse((await rawReq(ctx.app.port, {
    path: '/vip',
    headers: { Host: ctx.boardHost, Cookie: `${cookieA}; evil_client=2` },
  })).body);
  assert.match(nextA.cookie, /\bsid=A_NEW\b/);
  assert.match(nextA.cookie, /__Host-sess=secret_host_val/);
  assert.match(nextA.cookie, /\brefresh=tok_refresh_val\b/);
  assert.doesNotMatch(nextA.cookie, /miyoo_|evil_client/i);

  // AC-01: 访客 B 与 C（两个独立 viewer）仍各自持有初始 SEED_VIP，绝不串到 A_NEW 或 __Host-sess
  for (const visitorCookie of [cookieB, cookieC]) {
    const body = JSON.parse((await rawReq(ctx.app.port, {
      path: '/vip',
      headers: { Host: ctx.boardHost, Cookie: visitorCookie },
    })).body);
    assert.equal(body.cookie, 'sid=SEED_VIP');
    assert.equal(body.authorization, 'Bearer VIP_SEED_BEARER');
  }

  // AC-01: p-- 服务子域按 defaultIdentity='guest' 隔离（A 写入 A_NEW 不影响 B/C）
  const pRotateA = await rawReq(ctx.app.port, {
    path: '/rotate-a',
    headers: { Host: ctx.svcHost, Cookie: cookieA },
  });
  assert.equal(pRotateA.status, 200);
  assert.equal(pRotateA.headers['set-cookie'], undefined);
  const pNextA = JSON.parse((await rawReq(ctx.app.port, {
    path: '/home',
    headers: { Host: ctx.svcHost, Cookie: cookieA },
  })).body);
  const pNextB = JSON.parse((await rawReq(ctx.app.port, {
    path: '/home',
    headers: { Host: ctx.svcHost, Cookie: cookieB },
  })).body);
  assert.match(pNextA.cookie, /\bsid=A_NEW\b/);
  assert.equal(pNextA.authorization, 'Bearer GUEST_SEED_BEARER');
  assert.equal(pNextB.cookie, 'sid=SEED_GUEST');
  assert.equal(pNextB.authorization, 'Bearer GUEST_SEED_BEARER');
});

test('[鉴权] AC-03: exposeCookieNames 双提交 CSRF 白名单仅放行指定 Cookie（Host-only + Secure），主会话 Cookie 仅留服务端 Jar', async t => {
  const ctx = await createPublicCredTestApp(t, {
    cloudProjectOverride: {
      shopUpstream: { exposeCookieNames: ['XSRF-TOKEN'] },
    },
    upstreamHandler: (req, res) => {
      if (req.url === '/csrf') {
        res.writeHead(200, {
          'Content-Type': 'application/json',
          'Set-Cookie': [
            'sid=secret_session_from_upstream; Domain=.staging.com; HttpOnly',
            'XSRF-TOKEN=abc; Domain=.staging.com',
            'miyoo_review_session_demo=forged; Domain=.canvas.example.com',
          ],
        });
        res.end(JSON.stringify({ ok: true }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ cookie: req.headers.cookie ?? null, xsrfHeader: req.headers['x-xsrf-token'] ?? null }));
    },
  });

  const cookieA = await ctx.login('view-tok-step2');
  const csrfRes = await rawReq(ctx.app.port, {
    path: '/csrf',
    headers: { Host: ctx.boardHost, Cookie: cookieA },
  });
  assert.equal(csrfRes.status, 200);
  assert.deepEqual(csrfRes.headers['set-cookie'], ['XSRF-TOKEN=abc; Path=/; Secure']);

  // 下一跳提交写请求携带 X-XSRF-TOKEN，服务端 Jar 自动拼装 sid=secret_session_from_upstream 与 XSRF-TOKEN=abc
  const postRes = await rawReq(ctx.app.port, {
    method: 'POST',
    path: '/api/cart/add',
    headers: {
      Host: ctx.boardHost,
      Origin: ctx.boardOrigin,
      'Sec-Fetch-Site': 'same-origin',
      Cookie: `${cookieA}; XSRF-TOKEN=abc`,
      'X-XSRF-TOKEN': 'abc',
    },
    body: '{}',
  });
  assert.equal(postRes.status, 200);
  const body = JSON.parse(postRes.body);
  assert.match(body.cookie, /\bsid=secret_session_from_upstream\b/);
  assert.match(body.cookie, /\bXSRF-TOKEN=abc\b/);
  assert.equal(body.xsrfHeader, 'abc');
});

test('[鉴权] AC-06: scenario-only 下业务写放行，登出/登录/改密及编码/矩阵参数/穿越变形一律 403 SCENARIO_AUTH_PROTECTED', async t => {
  const upstreamWrites = [];
  const ctx = await createPublicCredTestApp(t, {
    cloudProjectOverride: {
      shopUpstream: { denyWritePaths: ['/api/custom/destroy'] },
    },
    upstreamHandler: (req, res) => {
      if (req.method !== 'GET') upstreamWrites.push(req.url);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, url: req.url }));
    },
  });

  const commenterCookie = await ctx.login('review-tok-step2');
  const viewerCookie = await ctx.login('view-tok-step2');

  // 正常业务写请求放行
  const okCart = await rawReq(ctx.app.port, {
    method: 'POST',
    path: '/api/cart/add',
    headers: { Host: ctx.boardHost, Origin: ctx.boardOrigin, 'Sec-Fetch-Site': 'same-origin', Cookie: commenterCookie },
    body: '{"sku":"1"}',
  });
  assert.equal(okCart.status, 200);
  assert.deepEqual(upstreamWrites, ['/api/cart/add']);

  // 各类敏感路径及编码/矩阵参数/穿越变形，无论 commenter 还是 viewer 一律 403 SCENARIO_AUTH_PROTECTED 且 0 上游命中
  const blockedPaths = [
    '/api/logout',
    '/auth/login',
    '/api/user/password',
    '/api/%6cogout',
    '/api/logout;v=1',
    '/api/user;jsessionid=xyz/password;foo=bar',
    '/api/%2e%2e/logout',
    '/api/custom/destroy',
  ];
  for (const cookie of [commenterCookie, viewerCookie]) {
    for (const p of blockedPaths) {
      const res = await rawReq(ctx.app.port, {
        method: 'POST',
        path: p,
        headers: { Host: ctx.boardHost, Origin: ctx.boardOrigin, 'Sec-Fetch-Site': 'same-origin', Cookie: cookie },
        body: '{}',
      });
      assert.equal(res.status, 403, `应拦截 ${p}`);
      assert.equal(JSON.parse(res.body).code, 'SCENARIO_AUTH_PROTECTED', `错误码应为 SCENARIO_AUTH_PROTECTED: ${p}`);
    }
  }
  assert.deepEqual(upstreamWrites, ['/api/cart/add'], '被拦截写请求绝不可到达上游');
});

test('[鉴权] AC-08: viewerWritePolicy=block 下 viewer 仅可 GET、非安全写请求返回 403，commenter 正常写', async t => {
  const upstreamHits = [];
  const ctx = await createPublicCredTestApp(t, {
    cloudProjectOverride: {
      shopUpstream: { viewerWritePolicy: 'block' },
    },
    upstreamHandler: (req, res) => {
      upstreamHits.push({ method: req.method, url: req.url, cookie: req.headers.cookie ?? null });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, method: req.method }));
    },
  });

  const viewerCookie = await ctx.login('view-tok-step2');
  const commenterCookie = await ctx.login('review-tok-step2');

  // viewer GET 正常携带场景号渲染
  const viewerGet = await rawReq(ctx.app.port, {
    path: '/vip',
    headers: { Host: ctx.boardHost, Cookie: viewerCookie },
  });
  assert.equal(viewerGet.status, 200);
  assert.equal(upstreamHits[0].cookie, 'sid=SEED_VIP');

  // viewer POST / PUT / DELETE 全部 403 VIEWER_WRITE_BLOCKED
  for (const method of ['POST', 'PUT', 'PATCH', 'DELETE']) {
    const res = await rawReq(ctx.app.port, {
      method,
      path: '/api/orders',
      headers: { Host: ctx.boardHost, Origin: ctx.boardOrigin, 'Sec-Fetch-Site': 'same-origin', Cookie: viewerCookie },
      body: method === 'DELETE' ? null : '{}',
    });
    assert.equal(res.status, 403, `viewer ${method} 应被拒绝`);
    assert.equal(JSON.parse(res.body).code, 'VIEWER_WRITE_BLOCKED');
  }
  assert.equal(upstreamHits.length, 1);

  // commenter POST 正常放行
  const commenterPost = await rawReq(ctx.app.port, {
    method: 'POST',
    path: '/api/orders',
    headers: { Host: ctx.boardHost, Origin: ctx.boardOrigin, 'Sec-Fetch-Site': 'same-origin', Cookie: commenterCookie },
    body: '{"qty":1}',
  });
  assert.equal(commenterPost.status, 200);
  assert.equal(upstreamHits.length, 2);

  // 供 Step 3 WS 复用的角色写门控钩子校验
  assert.equal(checkPublicProxyWsWriteGate({ service: { writePolicy: 'allow-all', viewerWritePolicy: 'block' }, role: 'viewer' }).allowed, false);
  assert.equal(checkPublicProxyWsWriteGate({ service: { writePolicy: 'allow-all', viewerWritePolicy: 'block' }, role: 'commenter' }).allowed, true);
});

test('[鉴权] AC-09: 端到端登出清桶、口令轮换 401、maxVisitors LRU 驱逐与 maxJarBytes 超大 Set-Cookie 丢弃', async t => {
  const ctx = await createPublicCredTestApp(t, {
    identityStoreLimits: { maxVisitors: 3, maxJarBytes: 48 },
    upstreamHandler: (req, res) => {
      if (req.url === '/set-v1') {
        res.writeHead(200, { 'Content-Type': 'application/json', 'Set-Cookie': 'sid=V1_NEW; Path=/' });
        res.end('{}');
        return;
      }
      if (req.url === '/set-huge') {
        res.writeHead(200, { 'Content-Type': 'application/json', 'Set-Cookie': `huge=${'x'.repeat(200)}; Path=/` });
        res.end('{}');
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ cookie: req.headers.cookie ?? null }));
    },
  });

  // 1) maxVisitors=3 LRU 驱逐：v1 改写 sid=V1_NEW，再由 v2/v3/v4 依次访问后 v1 被淘汰，重访自动回滚为 SEED_VIP
  const c1 = await ctx.login('view-tok-step2');
  const c2 = await ctx.login('view-tok-step2');
  const c3 = await ctx.login('view-tok-step2');
  const c4 = await ctx.login('view-tok-step2');

  await rawReq(ctx.app.port, { path: '/set-v1', headers: { Host: ctx.boardHost, Cookie: c1 } });
  const c1Before = JSON.parse((await rawReq(ctx.app.port, { path: '/vip', headers: { Host: ctx.boardHost, Cookie: c1 } })).body);
  assert.equal(c1Before.cookie, 'sid=V1_NEW');

  // 超大 Set-Cookie 被安全丢弃不崩进程
  const hugeRes = await rawReq(ctx.app.port, { path: '/set-huge', headers: { Host: ctx.boardHost, Cookie: c1 } });
  assert.equal(hugeRes.status, 200);
  const c1AfterHuge = JSON.parse((await rawReq(ctx.app.port, { path: '/vip', headers: { Host: ctx.boardHost, Cookie: c1 } })).body);
  assert.equal(c1AfterHuge.cookie, 'sid=V1_NEW');

  for (const ck of [c2, c3, c4]) {
    await rawReq(ctx.app.port, { path: '/vip', headers: { Host: ctx.boardHost, Cookie: ck } });
  }
  const c1Evicted = JSON.parse((await rawReq(ctx.app.port, { path: '/vip', headers: { Host: ctx.boardHost, Cookie: c1 } })).body);
  assert.equal(c1Evicted.cookie, 'sid=SEED_VIP');

  // 2) 登出立即清桶且旧会话失效（401）
  await rawReq(ctx.app.port, { path: '/set-v1', headers: { Host: ctx.boardHost, Cookie: c2 } });
  const logoutRes = await rawReq(ctx.app.port, {
    method: 'POST',
    path: '/demo/api/auth/logout',
    headers: { Host: ctx.mainHost, Origin: ctx.mainOrigin, 'Sec-Fetch-Site': 'same-origin', Cookie: c2 },
  });
  assert.equal(logoutRes.status, 200);
  const afterLogoutProxy = await rawReq(ctx.app.port, { path: '/vip', headers: { Host: ctx.boardHost, Cookie: c2 } });
  assert.equal(afterLogoutProxy.status, 401);

  // 3) 口令轮换后重启服务，旧会话立即 401
  const rotatedApp = await start({
    port: 0,
    lock: false,
    miyooHome: path.join(ctx.tmp, 'home-rotated'),
    serverMode: 'public-review',
    baseDomain: 'canvas.example.com',
    publicProtocol: 'https',
    cloudConfig: {
      sessionSecret: ctx.sessionSecret,
      projects: {
        demo: { projectDir: ctx.projectDir, viewToken: 'view-tok-rotated', reviewToken: 'review-tok-rotated' },
      },
    },
  });
  t.after(() => rotatedApp.close());
  const rotatedRes = await rawReq(rotatedApp.port, { path: '/demo/api/canvas', headers: { Host: ctx.mainHost, Cookie: c3 } });
  assert.equal(rotatedRes.status, 401);
});

test('[鉴权] AC-10: /<slug>/api/canvas 零凭据泄密、0644 配置启动 fail-fast、代理频控与日志脱敏', async t => {
  const ctx = await createPublicCredTestApp(t, {
    rateLimits: {
      proxyTotal: { max: 4, windowMs: 60_000 },
      proxyWrite: { max: 1, windowMs: 60_000 },
    },
    upstreamHandler: (req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
    },
  });

  const cookie = await ctx.login('review-tok-step2');

  // 1) /<slug>/api/canvas 下发 publicSafe runtime.identities（HMAC 派生 configHash，零泄密）
  const canvasRes = await rawReq(ctx.app.port, {
    path: '/demo/api/canvas',
    headers: { Host: ctx.mainHost, Cookie: cookie },
  });
  assert.equal(canvasRes.status, 200);
  const canvasBody = canvasRes.body;
  const parsed = JSON.parse(canvasBody);
  const vip = parsed.runtime.identities.find(item => item.id === 'vip');
  const rawVipHash = credentialConfigHash({
    cookies: { sid: 'SEED_VIP' },
    headers: { Authorization: 'Bearer VIP_SEED_BEARER', 'X-Tenant': 'staging-vip' },
  });
  const expectedHmac = createHmac('sha256', ctx.sessionSecret).update(rawVipHash, 'utf8').digest('hex').slice(0, 16);
  assert.deepEqual(vip, {
    id: 'vip',
    name: 'VIP 测试号',
    isDefault: true,
    configured: true,
    configHash: expectedHmac,
  });
  for (const secret of [
    'SEED_VIP',
    'SEED_GUEST',
    'VIP_SEED_BEARER',
    'GUEST_SEED_BEARER',
    'staging-vip',
    'waf-bypass-secret-999',
    'cookieNames',
    'headerNames',
    'updatedAt',
    rawVipHash,
  ]) {
    assert.equal(canvasBody.includes(secret), false, `/api/canvas 不得泄露: ${secret}`);
  }

  // 2) 单 IP 代理写频控（proxyWrite=1）与总频控（proxyTotal=4）
  const write1 = await rawReq(ctx.app.port, {
    method: 'POST',
    path: '/api/cart/add',
    headers: { Host: ctx.boardHost, Origin: ctx.boardOrigin, 'Sec-Fetch-Site': 'same-origin', Cookie: cookie, 'X-Forwarded-For': '198.51.100.20' },
    body: '{}',
  });
  assert.equal(write1.status, 200);
  const write2 = await rawReq(ctx.app.port, {
    method: 'POST',
    path: '/api/cart/add',
    headers: { Host: ctx.boardHost, Origin: ctx.boardOrigin, 'Sec-Fetch-Site': 'same-origin', Cookie: cookie, 'X-Forwarded-For': '198.51.100.20' },
    body: '{}',
  });
  assert.equal(write2.status, 429);
  assert.equal(JSON.parse(write2.body).code, 'RATE_LIMITED');
  assert.ok(Number(write2.headers['retry-after']) >= 1);

  for (let i = 0; i < 2; i += 1) {
    const g = await rawReq(ctx.app.port, {
      path: '/vip',
      headers: { Host: ctx.boardHost, Cookie: cookie, 'X-Forwarded-For': '198.51.100.20' },
    });
    assert.equal(g.status, 200);
  }
  const totalBlocked = await rawReq(ctx.app.port, {
    path: '/vip',
    headers: { Host: ctx.boardHost, Cookie: cookie, 'X-Forwarded-For': '198.51.100.20' },
  });
  assert.equal(totalBlocked.status, 429);

  // 3) 0644 权限 cloud-config.json 在 public-review 启动时 fail-fast 报错
  if (process.platform !== 'win32') {
    const insecureCfg = path.join(ctx.tmp, 'insecure-cloud-config.json');
    await writeFile(insecureCfg, JSON.stringify({
      sessionSecret: 'fail-fast-secret-0123456789abcdef',
      projects: { demo: { projectDir: ctx.projectDir, viewToken: 'v1' } },
    }));
    await chmod(insecureCfg, 0o644);
    await assert.rejects(
      () => start({
        port: 0,
        lock: false,
        miyooHome: path.join(ctx.tmp, 'home-fail'),
        serverMode: 'public-review',
        baseDomain: 'canvas.example.com',
        publicProtocol: 'https',
        cloudConfig: insecureCfg,
      }),
      /文件权限过宽/,
    );
  }

  // 4) redactHeadersAndSecrets 脱敏字符串与头对象
  const redactedStr = redactHeadersAndSecrets(
    'upstream failed: Cookie: sid=secret123; Authorization: Bearer my-secret-jwt-val https://admin:pass@staging.example.com',
  );
  assert.equal(redactedStr.includes('secret123'), false);
  assert.equal(redactedStr.includes('my-secret-jwt-val'), false);
  assert.equal(redactedStr.includes('admin:pass'), false);
  const redactedObj = redactHeadersAndSecrets({
    cookie: 'sid=secret',
    authorization: 'Bearer tok123456',
    host: 'staging.example.com',
  });
  assert.equal(redactedObj.cookie, '[REDACTED]');
  assert.equal(redactedObj.authorization, '[REDACTED]');
  assert.equal(redactedObj.host, 'staging.example.com');
});


