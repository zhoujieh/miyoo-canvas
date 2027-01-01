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
import { cookiePairHeader, deriveTestSigningKey, rawReq, signTestPayload } from './helpers/public-review-harness.mjs';

test('[鉴权] 会话 v2 为 viewer/commenter 签入 128-bit sid 与 visitorKey，重登轮换 sid 且拒认无 j 的 v1 旧票据', () => {
  const cfg = { slug: 'demo', viewToken: 'view-tok-1', reviewToken: 'review-tok-1' };
  const secret = 'step1-session-secret-0123456789abcdef';
  const signingKey = deriveTestSigningKey('demo', cfg, secret);

  const viewerIssued = issueSessionCookie({
    slug: 'demo',
    role: 'viewer',
    matchedToken: cfg.viewToken,
    projectConfig: cfg,
    globalSecret: secret,
    cookieDomain: 'canvas.example.com',
    secure: true,
  });
  assert.match(viewerIssued.session.sid, /^[a-f0-9]{32}$/);
  assert.match(viewerIssued.session.visitorKey, /^[a-f0-9]{24}$/);
  assert.equal(viewerIssued.session.viewerAuthorId, null);

  const expectedViewFp = createHash('sha256').update(cfg.viewToken, 'utf8').digest('hex').slice(0, 12);
  assert.equal(
    viewerIssued.session.visitorKey,
    deriveVisitorKey(signingKey, 'demo', expectedViewFp, viewerIssued.session.sid),
  );

  const viewerVerified = verifySessionCookie(
    { headers: { cookie: cookiePairHeader(viewerIssued.cookieHeaders) } },
    { slug: 'demo', projectConfig: cfg, globalSecret: secret },
  );
  assert.equal(viewerVerified?.role, 'viewer');
  assert.equal(viewerVerified?.sid, viewerIssued.session.sid);
  assert.equal(viewerVerified?.visitorKey, viewerIssued.session.visitorKey);
  assert.equal(viewerVerified?.exp, viewerIssued.session.exp);

  // 重登/切换角色必须轮换新 sid 与新 visitorKey，防止会话固定，且 visitorKey 绝不等同于 viewerAuthorId
  const commenterIssued1 = issueSessionCookie({
    slug: 'demo',
    role: 'commenter',
    matchedToken: cfg.reviewToken,
    projectConfig: cfg,
    globalSecret: secret,
    cookieDomain: 'canvas.example.com',
    secure: true,
  });
  const commenterIssued2 = issueSessionCookie({
    slug: 'demo',
    role: 'commenter',
    matchedToken: cfg.reviewToken,
    projectConfig: cfg,
    globalSecret: secret,
    cookieDomain: 'canvas.example.com',
    secure: true,
    existingAnonSecret: commenterIssued1.session.anonSecret,
  });
  assert.match(commenterIssued1.session.sid, /^[a-f0-9]{32}$/);
  assert.match(commenterIssued1.session.visitorKey, /^[a-f0-9]{24}$/);
  assert.notEqual(commenterIssued1.session.sid, viewerIssued.session.sid);
  assert.notEqual(commenterIssued1.session.sid, commenterIssued2.session.sid);
  assert.notEqual(commenterIssued1.session.visitorKey, commenterIssued2.session.visitorKey);
  assert.notEqual(commenterIssued1.session.visitorKey, commenterIssued1.session.viewerAuthorId);
  assert.equal(commenterIssued1.session.viewerAuthorId, commenterIssued2.session.viewerAuthorId);

  // 即使使用真实签名密钥签发的 v1 旧票据或缺失/非法 j 的 v2 票据，均必须拒认
  const sessionCookieName = sessionCookieNameFor('demo');
  const legacyV1Raw = signTestPayload(signingKey, {
    v: 1,
    s: 'demo',
    r: 'viewer',
    f: expectedViewFp,
    exp: Date.now() + 60_000,
  });
  assert.equal(
    verifySessionCookie({ headers: { cookie: `${sessionCookieName}=${legacyV1Raw}` } }, { slug: 'demo', projectConfig: cfg, globalSecret: secret }),
    null,
  );

  const missingSidV2Raw = signTestPayload(signingKey, {
    v: 2,
    s: 'demo',
    r: 'viewer',
    f: expectedViewFp,
    exp: Date.now() + 60_000,
  });
  assert.equal(
    verifySessionCookie({ headers: { cookie: `${sessionCookieName}=${missingSidV2Raw}` } }, { slug: 'demo', projectConfig: cfg, globalSecret: secret }),
    null,
  );

  const malformedSidV2Raw = signTestPayload(signingKey, {
    v: 2,
    s: 'demo',
    r: 'viewer',
    f: expectedViewFp,
    j: 'not-a-valid-hex-sid',
    exp: Date.now() + 60_000,
  });
  assert.equal(
    verifySessionCookie({ headers: { cookie: `${sessionCookieName}=${malformedSidV2Raw}` } }, { slug: 'demo', projectConfig: cfg, globalSecret: secret }),
    null,
  );
});

test('[鉴权] AC-05: parseCookieCandidates 与全候选验签彻底免疫前置同名脏 Cookie 投毒（含端到端 API 与重登）', async t => {
  const cfg = { slug: 'demo', viewToken: 'view-tok-ac05', reviewToken: 'review-tok-ac05' };
  const secret = 'ac05-secret-0123456789abcdef0123';
  const sessionName = sessionCookieNameFor('demo');
  const reviewerName = reviewerCookieNameFor('demo');

  assert.deepEqual(
    parseCookieCandidates(`${sessionName}=dirty1; other=1; ${sessionName}=dirty2; ${sessionName}=valid3`, sessionName),
    ['dirty1', 'dirty2', 'valid3'],
  );

  const issued = issueSessionCookie({
    slug: 'demo',
    role: 'commenter',
    matchedToken: cfg.reviewToken,
    projectConfig: cfg,
    globalSecret: secret,
    cookieDomain: 'canvas.example.com',
    secure: true,
  });
  const [validSessionPair, validReviewerPair] = issued.cookieHeaders.map(c => c.split(';', 1)[0]);
  const signingKey = deriveTestSigningKey('demo', cfg, secret);
  const reviewFp = createHash('sha256').update(cfg.reviewToken, 'utf8').digest('hex').slice(0, 12);
  const expiredValidSig = signTestPayload(signingKey, {
    v: 2,
    s: 'demo',
    r: 'commenter',
    f: reviewFp,
    j: '0123456789abcdef0123456789abcdef',
    exp: Date.now() - 10_000,
  });

  // 模拟 b-- 子域恶意 JS 前置同名脏 Cookie + 过期旧票据在真实 HttpOnly Cookie 之前
  const tossedCookieHeader = [
    `${sessionName}=forged_on_subpath`,
    `${sessionName}=${expiredValidSig}`,
    validSessionPair,
    `${reviewerName}=forged_reviewer_id`,
    `${reviewerName}=ZmFrZQ.badsig`,
    validReviewerPair,
  ].join('; ');

  const verified = verifySessionCookie(
    { headers: { cookie: tossedCookieHeader } },
    { slug: 'demo', projectConfig: cfg, globalSecret: secret },
  );
  assert.equal(verified?.role, 'commenter');
  assert.equal(verified?.sid, issued.session.sid);
  assert.equal(verified?.visitorKey, issued.session.visitorKey);
  assert.equal(verified?.viewerAuthorId, issued.session.viewerAuthorId);

  // 端到端 HTTP 验证：/demo/api/canvas 与重登 POST /demo/api/auth 在同名脏 Cookie 投毒下仍保持真实身份
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'miyoo-ac05-'));
  t.after(() => rm(tmp, { recursive: true, force: true }));
  const projectDir = path.join(tmp, 'proj');
  await mkdir(path.join(projectDir, 'canvas'), { recursive: true });
  await writeFile(path.join(projectDir, 'canvas', 'canvas.json'), JSON.stringify({
    schema: 'miyoo/0',
    title: 'AC-05 Demo',
    scenes: [{ id: 'home', title: 'Home', source: { kind: 'url', url: 'https://example.com/' } }],
  }, null, 2));
  await writeFile(path.join(projectDir, 'canvas', 'annotations.json'), JSON.stringify({
    schema: 'miyoo/0',
    items: [],
  }, null, 2));

  const app = await start({
    port: 0,
    lock: false,
    miyooHome: path.join(tmp, 'home'),
    serverMode: 'public-review',
    baseDomain: 'canvas.example.com',
    publicProtocol: 'https',
    cloudConfig: {
      sessionSecret: secret,
      projects: { demo: { projectDir, viewToken: cfg.viewToken, reviewToken: cfg.reviewToken } },
    },
  });
  t.after(() => app.close());

  const loginRes = await rawReq(app.port, {
    method: 'POST',
    path: '/demo/api/auth',
    headers: {
      Host: 'canvas.example.com',
      Origin: 'https://canvas.example.com',
      'Sec-Fetch-Site': 'same-origin',
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ token: cfg.reviewToken }),
  });
  assert.equal(loginRes.status, 200);
  const loginBody = JSON.parse(loginRes.body);
  const realPairs = loginRes.headers['set-cookie'].map(c => c.split(';', 1)[0]);
  const httpTossedCookie = [
    `${sessionName}=forged_on_subpath`,
    realPairs[0],
    `${reviewerName}=forged_id`,
    realPairs[1],
  ].join('; ');

  const canvasRes = await rawReq(app.port, {
    method: 'GET',
    path: '/demo/api/canvas',
    headers: { Host: 'canvas.example.com', Cookie: httpTossedCookie },
  });
  assert.equal(canvasRes.status, 200);
  const canvasBody = JSON.parse(canvasRes.body);
  assert.equal(canvasBody.runtime.viewerAuthorId, loginBody.viewerAuthorId);

  // 同名脏 Cookie 投毒下，评论写入仍通过真实会话鉴权并精确归属到真实 viewerAuthorId
  const pageRes = await rawReq(app.port, {
    method: 'GET',
    path: '/demo/',
    headers: { Host: 'canvas.example.com', Cookie: httpTossedCookie },
  });
  assert.equal(pageRes.status, 200);
  const pageToken = /<meta\s+name="miyoo-page-token"\s+content="([a-f0-9]{64})">/i.exec(pageRes.body)?.[1];
  assert.ok(pageToken, '应注入页面令牌');
  const patchRes = await rawReq(app.port, {
    method: 'PATCH',
    path: '/demo/api/annotations',
    headers: {
      Host: 'canvas.example.com',
      Origin: 'https://canvas.example.com',
      'Sec-Fetch-Site': 'same-origin',
      'X-Miyoo-Page-Token': pageToken,
      'If-Match': `"${canvasBody.etags.annotations}"`,
      'Content-Type': 'application/json',
      Cookie: httpTossedCookie,
    },
    body: JSON.stringify({
      op: 'add',
      item: {
        id: 'ann-ac05-1',
        scene: 'home',
        point: { x: 0.2, y: 0.2 },
        text: 'AC-05 投毒回归批注',
        author: '访客A',
        createdAt: '2026-12-19T01:00:00.000Z',
        'x-reviewer-id': 'anon-ffffffffffff',
      },
    }),
  });
  assert.equal(patchRes.status, 200);
  const afterCanvas = await rawReq(app.port, {
    method: 'GET',
    path: '/demo/api/canvas',
    headers: { Host: 'canvas.example.com', Cookie: httpTossedCookie },
  });
  const createdAnn = JSON.parse(afterCanvas.body).annotations?.items?.find(item => item.id === 'ann-ac05-1');
  assert.equal(createdAnn?.['x-reviewer-id'], loginBody.viewerAuthorId);

  // 重登时即使前面塞了脏 miyoo_reviewer_id_demo，verifyExistingAnonSecret 仍应采信真实合法归属 Cookie
  const reloginRes = await rawReq(app.port, {
    method: 'POST',
    path: '/demo/api/auth',
    headers: {
      Host: 'canvas.example.com',
      Origin: 'https://canvas.example.com',
      'Sec-Fetch-Site': 'same-origin',
      'Content-Type': 'application/json',
      Cookie: httpTossedCookie,
    },
    body: JSON.stringify({ token: cfg.reviewToken }),
  });
  assert.equal(reloginRes.status, 200);
  assert.equal(JSON.parse(reloginRes.body).viewerAuthorId, loginBody.viewerAuthorId);
});

test('[鉴权] 内部 Cookie 识别收紧为 /^(?:__(?:host|secure)-)?miyoo_/i 并全覆盖剥离与入站过滤', () => {
  for (const name of [
    'miyoo_review_session_demo',
    'miyoo_reviewer_id_demo',
    'MIYOO_INTERNAL',
    '__Host-miyoo_review_session_demo',
    '__Secure-miyoo_reviewer_id_demo',
    '__HOST-MIYOO_TOKEN',
  ]) {
    assert.equal(isInternalMiyooCookieName(name), true, `应识别为内部 Cookie: ${name}`);
  }
  for (const name of ['', 'miyoo', 'app_sid', 'my_miyoo_sid', '__Host-app_sid']) {
    assert.equal(isInternalMiyooCookieName(name), false, `不应误伤普通 Cookie: ${name}`);
  }

  const cleaned = stripInternalMiyooCookies(
    'miyoo_review_session_demo=a; __Host-miyoo_x=b; __Secure-miyoo_y=c; app_sid=keep1; theme=dark',
  );
  assert.equal(cleaned, 'app_sid=keep1; theme=dark');

  const filtered = filterUpstreamSetCookies([
    'miyoo_review_session_demo=evil; Path=/',
    '__Host-miyoo_fake=evil; Secure; Path=/',
    '__Secure-miyoo_fake=evil; Secure; Path=/',
    'app_sid=ok; Path=/; HttpOnly',
  ]);
  assert.deepEqual(filtered, ['app_sid=ok; Path=/; HttpOnly']);
});

test('[鉴权] POST /<slug>/api/auth/logout 白名单放行、清 Cookie、驱逐 visitorKey 桶且旧会话立即失效', async t => {
  assert.deepEqual(checkPublicProjectRoute('POST', '/api/auth/logout'), {
    allowed: true,
    auth: 'logout',
    rateKey: 'auth',
  });
  assert.deepEqual(checkPublicProjectRoute('GET', '/api/auth/logout'), {
    allowed: false,
    status: 405,
    allow: 'POST',
  });

  const cfg = { slug: 'demo', viewToken: 'view-logout', reviewToken: 'review-logout' };
  const secret = 'logout-test-secret-0123456789abc';
  const store = createIdentityStore({ sweepIntervalMs: 0 });
  t.after(() => store.close());
  const creds = { vip: { cookies: { sid: 'seed-vip' } } };

  const issuedA = issueSessionCookie({
    slug: 'demo',
    role: 'commenter',
    matchedToken: cfg.reviewToken,
    projectConfig: cfg,
    globalSecret: secret,
    cookieDomain: 'canvas.example.com',
    secure: true,
  });
  const issuedB = issueSessionCookie({
    slug: 'demo',
    role: 'viewer',
    matchedToken: cfg.viewToken,
    projectConfig: cfg,
    globalSecret: secret,
    cookieDomain: 'canvas.example.com',
    secure: true,
  });

  store.recordSetCookies('vip', 'sid=visitor-a-live', creds, issuedA.session.visitorKey);
  store.recordSetCookies('vip', 'sid=visitor-b-live', creds, issuedB.session.visitorKey);
  assert.equal(store.size(), 2);

  const rateLimiter = createRateLimiter();
  const invokeLogout = async ({ origin = 'https://canvas.example.com', fetchSite = 'same-origin', cookie = '' }) => {
    let status = 0;
    let respHeaders = {};
    let body = null;
    const result = await enforcePublicProjectAccess({
      request: {
        method: 'POST',
        headers: {
          origin,
          ...(fetchSite !== null ? { 'sec-fetch-site': fetchSite } : {}),
          ...(cookie ? { cookie } : {}),
        },
        socket: { remoteAddress: '127.0.0.1' },
      },
      response: {},
      slug: 'demo',
      subpath: '/api/auth/logout',
      rawSearch: '',
      projectConfig: cfg,
      globalSecret: secret,
      cookieDomain: 'canvas.example.com',
      origin: 'https://canvas.example.com',
      secure: true,
      rateLimiter,
      onLogout: key => store.evictVisitor(key),
      send: (_res, code, text, headers = {}) => {
        status = code;
        body = text;
        respHeaders = headers;
      },
      json: (_res, code, data, headers = {}) => {
        status = code;
        body = data;
        respHeaders = headers;
      },
    });
    return { result, status, headers: respHeaders, body };
  };

  // 1) 跨站 Origin 禁止登出（防 CSRF），不驱逐桶、不吊销会话
  const crossOrigin = await invokeLogout({
    origin: 'https://evil.example',
    fetchSite: 'cross-site',
    cookie: cookiePairHeader(issuedA.cookieHeaders),
  });
  assert.equal(crossOrigin.status, 403);
  assert.equal(crossOrigin.body?.code, 'ORIGIN_FORBIDDEN');
  assert.equal(store.hasVisitor(issuedA.session.visitorKey), true);

  // 2) 同源登出：返回 200、下发 Max-Age=0 清两条内部 Cookie、精准驱逐 A 的内存桶（不影响 B）
  const logoutRes = await invokeLogout({
    cookie: cookiePairHeader(issuedA.cookieHeaders),
  });
  assert.equal(logoutRes.result.handled, true);
  assert.equal(logoutRes.status, 200);
  assert.deepEqual(logoutRes.body, { ok: true });
  assert.deepEqual(
    logoutRes.headers['Set-Cookie'],
    buildLogoutCookieHeaders({ slug: 'demo', cookieDomain: 'canvas.example.com', secure: true }),
  );
  assert.equal(logoutRes.headers['Set-Cookie'].length, 2);
  assert.match(logoutRes.headers['Set-Cookie'][0], /miyoo_review_session_demo=;.*Domain=\.canvas\.example\.com.*HttpOnly.*Secure.*Max-Age=0/);
  assert.match(logoutRes.headers['Set-Cookie'][1], /miyoo_reviewer_id_demo=;.*Domain=\.canvas\.example\.com.*HttpOnly.*Secure.*Max-Age=0/);
  assert.equal(store.hasVisitor(issuedA.session.visitorKey), false);
  assert.equal(store.hasVisitor(issuedB.session.visitorKey), true);
  assert.equal(store.size(), 1);

  // 3) 登出后重放旧会话 Cookie 必须立即失效（返回 null）
  assert.equal(
    verifySessionCookie(
      { headers: { cookie: cookiePairHeader(issuedA.cookieHeaders) } },
      { slug: 'demo', projectConfig: cfg, globalSecret: secret },
    ),
    null,
  );
  // B 的会话与 Jar 完好不受影响
  assert.equal(
    verifySessionCookie(
      { headers: { cookie: cookiePairHeader(issuedB.cookieHeaders) } },
      { slug: 'demo', projectConfig: cfg, globalSecret: secret },
    )?.visitorKey,
    issuedB.session.visitorKey,
  );

  // 4) 端到端 server 集成：登录后再调 POST /demo/api/auth/logout，旧 Cookie 调 /api/canvas 返回 401
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'miyoo-logout-'));
  t.after(() => rm(tmp, { recursive: true, force: true }));
  const projectDir = path.join(tmp, 'proj');
  await mkdir(path.join(projectDir, 'canvas'), { recursive: true });
  await writeFile(path.join(projectDir, 'canvas', 'canvas.json'), JSON.stringify({
    schema: 'miyoo/0',
    title: 'Logout Demo',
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
      sessionSecret: secret,
      projects: { demo: { projectDir, viewToken: cfg.viewToken, reviewToken: cfg.reviewToken } },
    },
  });
  t.after(() => app.close());

  const login = await rawReq(app.port, {
    method: 'POST',
    path: '/demo/api/auth',
    headers: {
      Host: 'canvas.example.com',
      Origin: 'https://canvas.example.com',
      'Sec-Fetch-Site': 'same-origin',
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ token: cfg.viewToken }),
  });
  assert.equal(login.status, 200);
  const oldCookie = cookiePairHeader(login.headers['set-cookie']);

  const beforeLogout = await rawReq(app.port, {
    method: 'GET',
    path: '/demo/api/canvas',
    headers: { Host: 'canvas.example.com', Cookie: oldCookie },
  });
  assert.equal(beforeLogout.status, 200);

  const httpLogout = await rawReq(app.port, {
    method: 'POST',
    path: '/demo/api/auth/logout',
    headers: {
      Host: 'canvas.example.com',
      Origin: 'https://canvas.example.com',
      'Sec-Fetch-Site': 'same-origin',
      Cookie: oldCookie,
    },
  });
  assert.equal(httpLogout.status, 200);
  assert.equal(httpLogout.headers['set-cookie']?.length, 2);
  assert.match(httpLogout.headers['set-cookie'].join('\n'), /Max-Age=0/);

  const afterLogout = await rawReq(app.port, {
    method: 'GET',
    path: '/demo/api/canvas',
    headers: { Host: 'canvas.example.com', Cookie: oldCookie },
  });
  assert.equal(afterLogout.status, 401);
});
