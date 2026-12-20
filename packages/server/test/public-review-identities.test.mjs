import assert from 'node:assert/strict';
import { createHash, createHmac } from 'node:crypto';
import http from 'node:http';
import { chmod, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { buildBoardProxyOrigin, flatServiceSubdomainLabel } from '@miyoo/schema/board-subdomain';
import { getPhishingHintCopy, installPhishingHint } from '../src/bridge/phishing-hint.js';
import { loadCloudConfig } from '../src/cloud-config.mjs';
import {
  applySetCookieToJar,
  createIdentityStore,
  credentialConfigHash,
  DEFAULT_IDENTITY_STORE_LIMITS,
  DEFAULT_VISITOR_KEY,
  summarizeIdentities,
} from '../src/identities.mjs';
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
} from '../src/public-auth.mjs';
import {
  checkPublicProxyWsWriteGate,
  isDeniedWritePath,
  normalizeDenyCheckPath,
  redactHeadersAndSecrets,
  resolvePublicPhishingMode,
} from '../src/public-proxy-policy.mjs';
import { createPublicWsRegistry } from '../src/public-ws-upgrade.mjs';
import { checkPublicProjectRoute } from '../src/public-review-guard.mjs';
import { createRateLimiter } from '../src/rate-limit.mjs';
import { start } from '../src/server.mjs';

function rawReq(port, { method = 'GET', path: reqPath, headers = {}, body = null } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path: reqPath, headers }, res => {
      const chunks = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('end', () => resolve({
        status: res.statusCode,
        headers: res.headers,
        body: Buffer.concat(chunks).toString('utf8'),
      }));
    });
    req.on('error', reject);
    if (body !== null) req.write(body);
    req.end();
  });
}

function cookiePairHeader(setCookieHeaders) {
  const list = Array.isArray(setCookieHeaders) ? setCookieHeaders : (setCookieHeaders ? [setCookieHeaders] : []);
  return list.map(item => item.split(';', 1)[0]).join('; ');
}

function deriveTestSigningKey(slug, projectConfig, globalSecret) {
  const material = [slug, projectConfig?.viewToken ?? '', projectConfig?.reviewToken ?? ''].join('\0');
  return createHmac('sha256', globalSecret).update(material, 'utf8').digest();
}

function signTestPayload(key, payload) {
  const body = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  const sig = createHmac('sha256', key).update(body, 'utf8').digest('base64url');
  return `${body}.${sig}`;
}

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

test('[隔离] createIdentityStore 多访客（A/B/C）Jar 与 boardStates 严格隔离，且本机 local 模式零回归', () => {
  const store = createIdentityStore({ sweepIntervalMs: 0 });
  const creds = {
    vip: {
      cookies: { sid: 'SEED_VIP', region: 'cn' },
      headers: { Authorization: 'Bearer vip-seed-token' },
    },
    normal: {
      cookies: { sid: 'SEED_NORMAL' },
    },
  };

  // A/B/C 三访客隔离
  const initA = store.prepareUpstream('vip', creds, 'visitor-a');
  const initB = store.prepareUpstream('vip', creds, 'visitor-b');
  const initC = store.prepareUpstream('vip', creds, 'visitor-c');
  assert.equal(initA.cookieHeader, 'sid=SEED_VIP; region=cn');
  assert.equal(initB.cookieHeader, 'sid=SEED_VIP; region=cn');
  assert.equal(initC.cookieHeader, 'sid=SEED_VIP; region=cn');

  // 上游仅对 A 刷新 Set-Cookie，B/C 不受任何影响
  assert.equal(store.recordSetCookies('vip', ['sid=A_NEW; Path=/; HttpOnly', 'csrf=tokA'], creds, 'visitor-a'), true);
  assert.equal(store.prepareUpstream('vip', creds, 'visitor-a').cookieHeader, 'sid=A_NEW; region=cn; csrf=tokA');
  assert.equal(store.prepareUpstream('vip', creds, 'visitor-b').cookieHeader, 'sid=SEED_VIP; region=cn');
  assert.equal(store.prepareUpstream('vip', creds, 'visitor-c').cookieHeader, 'sid=SEED_VIP; region=cn');
  assert.deepEqual(store.snapshotCookieNames('vip', 'visitor-a'), ['csrf', 'region', 'sid']);
  assert.deepEqual(store.snapshotCookieNames('vip', 'visitor-b'), ['region', 'sid']);

  // 各访客独立维护 boardStates，A 切换画板身份不触发 B 的存储清理
  store.observeBoardIdentity('board-1', 'normal', creds, 'visitor-a');
  store.observeBoardIdentity('board-1', 'normal', creds, 'visitor-b');
  store.observeBoardIdentity('board-1', 'vip', creds, 'visitor-a');
  assert.deepEqual(store.consumeBoardStorageReset('board-1', 'visitor-a'), {
    clearStorage: true,
    expireCookieNames: ['sid'],
  });
  assert.equal(store.consumeBoardStorageReset('board-1', 'visitor-b'), null);

  // 本机默认模式（省略 visitorKey -> 'local'）与旧签名 100% 兼容，与公网访客互不干扰
  const localPrep = store.prepareUpstream('vip', creds);
  assert.equal(localPrep.visitorKey, DEFAULT_VISITOR_KEY);
  assert.equal(localPrep.cookieHeader, 'sid=SEED_VIP; region=cn');
  store.recordSetCookies('vip', 'sid=LOCAL_ONLY', creds);
  assert.equal(store.prepareUpstream('vip', creds).cookieHeader, 'sid=LOCAL_ONLY; region=cn');
  assert.equal(store.prepareUpstream('vip', creds, 'visitor-b').cookieHeader, 'sid=SEED_VIP; region=cn');

  store.close();
  assert.equal(store.size(), 0);
});

test('[鉴权] createIdentityStore 四重硬上限（maxVisitors LRU / maxIdentitiesPerVisitor / maxCookiesPerJar / maxJarBytes）与 TTL 清扫', () => {
  let fakeNow = 1_000_000;
  const store = createIdentityStore({
    maxVisitors: 3,
    maxIdentitiesPerVisitor: 2,
    maxCookiesPerJar: 3,
    maxJarBytes: 64,
    idleTtlMs: 10_000,
    sweepIntervalMs: 0,
    now: () => fakeNow,
  });

  const creds = {
    id_a: { cookies: { sid: 'a1' } },
    id_b: { cookies: { sid: 'b1' } },
    id_c: { cookies: { sid: 'c1' } },
  };

  // 1) maxVisitors: 3 的 O(1) LRU 淘汰
  store.prepareUpstream('id_a', creds, 'v1');
  store.prepareUpstream('id_a', creds, 'v2');
  store.prepareUpstream('id_a', creds, 'v3');
  assert.equal(store.size(), 3);
  // 访问 v1 刷新其活跃度，此时 v2 成为最久未访问桶
  store.prepareUpstream('id_a', creds, 'v1');
  store.prepareUpstream('id_a', creds, 'v4');
  assert.equal(store.size(), 3);
  assert.equal(store.hasVisitor('v2'), false);
  assert.equal(store.hasVisitor('v1'), true);
  assert.equal(store.hasVisitor('v3'), true);
  assert.equal(store.hasVisitor('v4'), true);

  // 2) maxIdentitiesPerVisitor: 2 的单访客 Jar 上限
  store.prepareUpstream('id_b', creds, 'v1');
  store.prepareUpstream('id_a', creds, 'v1'); // 刷新 id_a，使 id_b 成为 LRU
  store.prepareUpstream('id_c', creds, 'v1');
  assert.deepEqual(store.snapshotCookieNames('id_b', 'v1'), []);
  assert.deepEqual(store.snapshotCookieNames('id_a', 'v1'), ['sid']);
  assert.deepEqual(store.snapshotCookieNames('id_c', 'v1'), ['sid']);

  // 3) maxCookiesPerJar: 3 与 maxJarBytes: 64 超限安全丢弃不崩进程
  assert.equal(store.recordSetCookies('id_a', ['c2=2', 'c3=3', 'c4=4', 'c5=5'], creds, 'v1'), true);
  assert.deepEqual(store.snapshotCookieNames('id_a', 'v1'), ['c2', 'c3', 'sid']);
  // 删除一个 Cookie 后释放名额，允许写入新 Cookie
  assert.equal(store.recordSetCookies('id_a', ['c3=; Max-Age=0', 'c4=4'], creds, 'v1'), true);
  assert.deepEqual(store.snapshotCookieNames('id_a', 'v1'), ['c2', 'c4', 'sid']);
  // 超大 Set-Cookie（无论新增还是覆盖已有键）安全丢弃且保留原有效 Cookie
  assert.equal(store.recordSetCookies('id_a', `huge=${'x'.repeat(20_000)}`, creds, 'v1'), false);
  assert.equal(store.recordSetCookies('id_a', `sid=${'y'.repeat(128)}`, creds, 'v1'), false);
  assert.equal(store.prepareUpstream('id_a', creds, 'v1').cookieHeader, 'sid=a1; c2=2; c4=4');
  const st = store.stats();
  assert.equal(st.visitors, 3);
  assert.ok(st.totalBytes <= 64 * st.totalJars);
  assert.equal(st.limits.maxVisitors, 3);
  assert.equal(st.limits.maxJarBytes, 64);

  // 4) idleTtlMs 过期清扫与 sessionExp 上限截断
  fakeNow += 4_000;
  store.prepareUpstream('id_a', creds, { visitorKey: 'v3', sessionExp: fakeNow + 2_000 }); // 2s 后随 sessionExp 过期
  fakeNow += 2_500; // 距 v1/v4 上次访问仅 6.5s，但 v3 已超 sessionExp
  assert.equal(store.sweep(), 1);
  assert.equal(store.hasVisitor('v3'), false);
  assert.equal(store.hasVisitor('v1'), true);
  fakeNow += 10_001; // 全部超过 idleTtlMs
  assert.equal(store.size(), 0);

  // 5) 确认默认值常量对齐设计规范
  assert.deepEqual(DEFAULT_IDENTITY_STORE_LIMITS, {
    maxVisitors: 256,
    maxIdentitiesPerVisitor: 16,
    maxCookiesPerJar: 64,
    maxJarBytes: 16384,
    idleTtlMs: 2 * 60 * 60 * 1000,
    sweepIntervalMs: 60_000,
  });

  // 6) applySetCookieToJar 直接调用带上限同样安全
  const directMap = new Map([['k1', 'v1']]);
  assert.equal(applySetCookieToJar(directMap, `big=${'z'.repeat(100)}`, { maxCookies: 4, maxBytes: 32 }), false);
  assert.deepEqual([...directMap.entries()], [['k1', 'v1']]);

  // 7) clear(identityId, scope) 与全量 clear() 生命周期验证
  store.prepareUpstream('id_a', creds, 'v10');
  store.prepareUpstream('id_b', creds, 'v10');
  store.prepareUpstream('id_a', creds, 'v11');
  store.clear('id_a', 'v10');
  assert.deepEqual(store.snapshotCookieNames('id_a', 'v10'), []);
  assert.deepEqual(store.snapshotCookieNames('id_b', 'v10'), ['sid']);
  assert.deepEqual(store.snapshotCookieNames('id_a', 'v11'), ['sid']);
  store.clear();
  assert.equal(store.size(), 0);

  store.close();
});

test('[鉴权] createIdentityStore 定时惰性清扫与 close() 清理定时器', async () => {
  let fakeNow = 2_000_000;
  const store = createIdentityStore({
    idleTtlMs: 500,
    sweepIntervalMs: 25,
    now: () => fakeNow,
  });
  try {
    const creds = { vip: { cookies: { sid: 's1' } } };
    store.prepareUpstream('vip', creds, 'v-timer');
    assert.equal(store.hasVisitor('v-timer'), true);
    fakeNow += 1_000;
    await new Promise(resolve => setTimeout(resolve, 60));
    assert.equal(store.hasVisitor('v-timer'), false);
    assert.equal(store.size(), 0);
  } finally {
    store.close();
  }
});

test('[鉴权] summarizeIdentities publicSafe 零泄密：仅输出白名单字段并用 HMAC 派生 configHash', () => {
  const canvasIdentities = [
    { id: 'vip', name: 'VIP 测试号', description: '内部备注不应下发公网', isDefault: true, note: 'secret-note' },
    { id: 'empty', name: '未配置号' },
  ];
  const profileIdentities = {
    vip: {
      cookies: { __Host_sess: 'super-secret-cookie', refresh: 'tok-999' },
      headers: { Authorization: 'Bearer super-secret-bearer', 'X-Api-Key': 'k-123' },
      updatedAt: '2026-12-19T00:00:00.000Z',
      note: 'do-not-leak',
    },
  };
  const hmacKey = 'public-session-secret-hmac-key-0123456789';
  const rawHash = credentialConfigHash(profileIdentities.vip);
  const expectedHmacHash = createHmac('sha256', hmacKey).update(rawHash, 'utf8').digest('hex').slice(0, 16);

  const publicSummary = summarizeIdentities(canvasIdentities, profileIdentities, {
    publicSafe: true,
    hmacKey,
  });
  assert.deepEqual(publicSummary, [
    {
      id: 'vip',
      name: 'VIP 测试号',
      isDefault: true,
      configured: true,
      configHash: expectedHmacHash,
    },
    {
      id: 'empty',
      name: '未配置号',
      isDefault: false,
      configured: false,
    },
  ]);

  const serialized = JSON.stringify(publicSummary);
  assert.notEqual(publicSummary[0].configHash, rawHash);
  for (const forbidden of [
    'super-secret-cookie',
    'super-secret-bearer',
    'tok-999',
    '__Host_sess',
    'authorization',
    'x-api-key',
    'cookieNames',
    'headerNames',
    'updatedAt',
    'do-not-leak',
    'secret-note',
    'description',
    rawHash,
  ]) {
    assert.equal(serialized.includes(forbidden), false, `publicSafe 摘要不得包含敏感内容: ${forbidden}`);
  }

  // 防御性 fail-closed：publicSafe=true 但未传 hmacKey 时，绝不回退泄露裸 SHA-256 rawHash
  const withoutKey = summarizeIdentities(canvasIdentities, profileIdentities, { publicSafe: true });
  assert.equal(Object.hasOwn(withoutKey[0], 'configHash'), false);
  assert.equal(withoutKey[0].configured, true);

  // 本机默认模式零回归：保留 cookieNames / headerNames / updatedAt / description / 原始 configHash
  const localSummary = summarizeIdentities(canvasIdentities, profileIdentities);
  assert.equal(localSummary[0].configHash, rawHash);
  assert.deepEqual(localSummary[0].cookieNames, ['__Host_sess', 'refresh']);
  assert.deepEqual(localSummary[0].headerNames, ['authorization', 'x-api-key']);
  assert.equal(localSummary[0].updatedAt, '2026-12-19T00:00:00.000Z');
  assert.equal(localSummary[0].description, '内部备注不应下发公网');
});

async function createPublicCredTestApp(t, { upstreamHandler, cloudProjectOverride = {}, rateLimits, identityStoreLimits } = {}) {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'miyoo-ac-cred-'));
  t.after(() => rm(tmp, { recursive: true, force: true }));

  const upstream = http.createServer(upstreamHandler);
  await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => upstream.close(resolve)));
  const upstreamOrigin = `http://127.0.0.1:${upstream.address().port}`;

  const projectDir = path.join(tmp, 'proj');
  const descDir = path.join(projectDir, 'canvas');
  await mkdir(descDir, { recursive: true });
  await writeFile(path.join(descDir, 'canvas.json'), JSON.stringify({
    schema: 'miyoo/0',
    title: 'Credential Firewall Demo',
    identities: [
      { id: 'vip', name: 'VIP 测试号', description: '内部备注不应外泄', isDefault: true },
      { id: 'guest', name: '访客默认号' },
    ],
    scenes: [
      { id: 'home', title: 'Home', source: { kind: 'url', service: 'shop', path: '/home' } },
      { id: 'vip-board', title: 'VIP Board', source: { kind: 'url', service: 'shop', path: '/vip' }, data: { identity: 'vip' } },
    ],
  }, null, 2));

  const sessionSecret = 'step2-session-secret-0123456789abcdef';
  const baseProject = {
    projectDir,
    viewToken: 'view-tok-step2',
    reviewToken: 'review-tok-step2',
    identities: {
      vip: {
        cookies: { sid: 'SEED_VIP' },
        headers: { Authorization: 'Bearer VIP_SEED_BEARER', 'X-Tenant': 'staging-vip' },
      },
      guest: {
        cookies: { sid: 'SEED_GUEST' },
        headers: { Authorization: 'Bearer GUEST_SEED_BEARER' },
      },
    },
    upstreams: {
      shop: {
        type: 'remote',
        target: upstreamOrigin,
        writePolicy: 'allow-all',
        credentialMode: 'scenario-only',
        defaultIdentity: 'guest',
        allowPrivateTarget: true,
        headers: { 'X-Staging-Bypass-Token': 'waf-bypass-secret-999' },
        ...(cloudProjectOverride.shopUpstream ?? {}),
      },
    },
    ...(cloudProjectOverride.project ?? {}),
  };

  const app = await start({
    port: 0,
    lock: false,
    miyooHome: path.join(tmp, 'home'),
    serverMode: 'public-review',
    baseDomain: 'canvas.example.com',
    publicProtocol: 'https',
    rateLimits,
    identityStoreLimits,
    cloudConfig: {
      sessionSecret,
      projects: { demo: baseProject },
    },
  });
  t.after(() => app.close());

  const mainHost = 'canvas.example.com';
  const mainOrigin = 'https://canvas.example.com';
  const svcHost = `${flatServiceSubdomainLabel('shop', 'demo')}.canvas.example.com`;
  const svcOrigin = `https://${svcHost}`;
  const boardOrigin = buildBoardProxyOrigin(svcOrigin, 'vip-board');
  const boardHost = new URL(boardOrigin).host;

  const login = async token => {
    const res = await rawReq(app.port, {
      method: 'POST',
      path: '/demo/api/auth',
      headers: { Host: mainHost, Origin: mainOrigin, 'Sec-Fetch-Site': 'same-origin', 'Content-Type': 'application/json' },
      body: JSON.stringify({ token }),
    });
    assert.equal(res.status, 200);
    return cookiePairHeader(res.headers['set-cookie']);
  };

  // 触发项目加载，确保 b-- flatBoardRoutes 建立索引
  const bootCookie = await login('view-tok-step2');
  const bootCanvas = await rawReq(app.port, { path: '/demo/api/canvas', headers: { Host: mainHost, Cookie: bootCookie } });
  assert.equal(bootCanvas.status, 200);

  return { app, tmp, projectDir, sessionSecret, mainHost, mainOrigin, svcHost, svcOrigin, boardHost, boardOrigin, login };
}

test('[鉴权] G1 云端凭据装载：POSIX 0600/0400 与禁软链硬校验、$ENV 注入、credentialsFile 与策略冲突 fail-fast', async t => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'miyoo-g1-cfg-'));
  t.after(() => rm(tmp, { recursive: true, force: true }));

  const credFile = path.join(tmp, 'credentials.json');
  await writeFile(credFile, JSON.stringify({
    identities: {
      vip: {
        cookies: { sid: '$ENV:VIP_SID_COOKIE' },
        headers: { Authorization: '$ENV:VIP_AUTH_HEADER' },
      },
    },
  }));
  await chmod(credFile, 0o644);

  const cfgFile = path.join(tmp, 'cloud-config.json');
  await writeFile(cfgFile, JSON.stringify({
    sessionSecret: '$ENV:CLOUD_SESSION_SECRET',
    projects: {
      demo: {
        viewToken: '$ENV:DEMO_VIEW_TOKEN',
        reviewToken: '$ENV:DEMO_REVIEW_TOKEN',
        credentialsFile: './credentials.json',
        upstreams: {
          shop: {
            type: 'remote',
            target: 'https://staging.example.com',
            writePolicy: 'allow-all',
            credentialMode: 'scenario-only',
            defaultIdentity: 'vip',
            viewerWritePolicy: 'block',
            denyWritePaths: ['/api/custom/destroy'],
            exposeCookieNames: ['XSRF-TOKEN'],
            headers: { 'X-Staging-Bypass': '$ENV:STAGING_WAF_BYPASS' },
          },
        },
      },
    },
  }));
  await chmod(cfgFile, 0o644);

  const validEnv = {
    MIYOO_CLOUD_CONFIG: cfgFile,
    CLOUD_SESSION_SECRET: 'g1-secret-0123456789abcdef',
    DEMO_VIEW_TOKEN: 'v-env-tok',
    DEMO_REVIEW_TOKEN: 'r-env-tok',
    VIP_SID_COOKIE: 'vip-cookie-from-env',
    VIP_AUTH_HEADER: 'Bearer vip-token-from-env',
    STAGING_WAF_BYPASS: 'waf-token-from-env',
  };

  // 1) 0644 权限的 cloud-config.json 必须 fail-fast 报错
  if (process.platform !== 'win32') {
    await assert.rejects(() => loadCloudConfig({}, validEnv), /文件权限过宽/);
    await chmod(cfgFile, 0o600);
    // 2) cloud-config 为 0600 但 credentialsFile 为 0644 同样 fail-fast
    await assert.rejects(() => loadCloudConfig({}, validEnv), /文件权限过宽/);
    await chmod(credFile, 0o400);
  } else {
    await chmod(cfgFile, 0o600);
    await chmod(credFile, 0o400);
  }

  // 3) 软链加载 MIYOO_CLOUD_CONFIG 或 credentialsFile 均直接拒绝
  const linkCfg = path.join(tmp, 'link-config.json');
  await symlink(cfgFile, linkCfg);
  await assert.rejects(() => loadCloudConfig({}, { ...validEnv, MIYOO_CLOUD_CONFIG: linkCfg }), /符号链接/);

  // 4) 0600 + 0400 + 完整 $ENV 正常加载
  const loaded = await loadCloudConfig({}, validEnv);
  assert.equal(loaded.sessionSecret, 'g1-secret-0123456789abcdef');
  const demo = loaded.projects.get('demo');
  assert.equal(demo.viewToken, 'v-env-tok');
  assert.equal(demo.identities.vip.cookies.sid, 'vip-cookie-from-env');
  assert.equal(demo.identities.vip.headers.authorization, 'Bearer vip-token-from-env');
  const shop = demo.upstreams.get('shop');
  assert.equal(shop.credentialMode, 'scenario-only');
  assert.equal(shop.defaultIdentity, 'vip');
  assert.equal(shop.viewerWritePolicy, 'block');
  assert.deepEqual(shop.denyWritePaths, ['/api/custom/destroy']);
  assert.deepEqual(shop.exposeCookieNames, ['XSRF-TOKEN']);
  assert.deepEqual(shop.upstreamHeaders, [['x-staging-bypass', 'waf-token-from-env']]);

  // 5) 缺失或空字符串 $ENV 变量 fail-fast
  await assert.rejects(
    () => loadCloudConfig({}, { ...validEnv, VIP_SID_COOKIE: '' }),
    /VIP_SID_COOKIE.*未定义或为空/,
  );
  await assert.rejects(
    () => loadCloudConfig({}, { ...validEnv, STAGING_WAF_BYPASS: undefined }),
    /STAGING_WAF_BYPASS.*未定义或为空/,
  );

  // 6) defaultIdentity + credentialMode='visitor-login' 冲突报错
  await assert.rejects(
    () => loadCloudConfig({
      cloudConfig: {
        projects: {
          demo: {
            upstreams: {
              shop: {
                type: 'remote',
                target: 'https://staging.example.com',
                credentialMode: 'visitor-login',
                defaultIdentity: 'vip',
              },
            },
          },
        },
      },
    }),
    /defaultIdentity.*visitor-login/,
  );

  // 7) 禁止头黑名单与 \r\n\0 防请求走私（identities.headers 与 upstreams.headers）
  for (const badHeaders of [
    { Host: 'evil.example' },
    { Cookie: 'a=1' },
    { 'Set-Cookie': 'a=1' },
    { 'Transfer-Encoding': 'chunked' },
    { 'Proxy-Custom': 'x' },
    { 'X-Inject': 'ok\r\nEvil: 1' },
  ]) {
    await assert.rejects(
      () => loadCloudConfig({
        cloudConfig: {
          projects: {
            demo: {
              upstreams: { shop: { type: 'remote', target: 'https://staging.example.com', headers: badHeaders } },
            },
          },
        },
      }),
      /不允许或非法的请求头/,
    );
    await assert.rejects(
      () => loadCloudConfig({
        cloudConfig: {
          projects: {
            demo: {
              identities: { vip: { headers: badHeaders } },
            },
          },
        },
      }),
      /不允许或非法的请求头/,
    );
  }

  // 8) exposeCookieNames 禁止声明内部 miyoo_* Cookie
  await assert.rejects(
    () => loadCloudConfig({
      cloudConfig: {
        projects: {
          demo: {
            upstreams: {
              shop: {
                type: 'remote',
                target: 'https://staging.example.com',
                exposeCookieNames: ['miyoo_review_session_demo'],
              },
            },
          },
        },
      },
    }),
    /exposeCookieNames/,
  );
});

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

function openWsUpgrade(port, { path: reqPath = '/ws', headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1',
      port,
      method: 'GET',
      path: reqPath,
      headers: {
        Connection: 'Upgrade',
        Upgrade: 'websocket',
        'Sec-WebSocket-Key': 'dGhlIHNhbXBsZSBub25jZQ==',
        'Sec-WebSocket-Version': '13',
        ...headers,
      },
    });
    req.on('response', res => {
      const chunks = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('end', () => resolve({
        kind: 'response',
        status: res.statusCode,
        headers: res.headers,
        body: Buffer.concat(chunks).toString('utf8'),
      }));
    });
    req.on('upgrade', (res, socket, head) => resolve({ kind: 'upgrade', status: res.statusCode, res, socket, head }));
    req.on('error', reject);
    req.end();
  });
}

function createFakeDom({ readyState = 'complete', hasBody = true } = {}) {
  const listeners = new Map();
  const makeNode = (tagName = 'div') => {
    const attrs = new Map();
    const children = [];
    const styleMap = new Map();
    const node = {
      tagName: tagName.toUpperCase(),
      localName: tagName.toLowerCase(),
      textContent: '',
      children,
      parentNode: null,
      style: {
        setProperty(k, v) { styleMap.set(k, v); },
        getPropertyValue(k) { return styleMap.get(k) ?? ''; },
        get display() { return styleMap.get('display') ?? ''; },
        set display(v) { styleMap.set('display', v); },
      },
      setAttribute(k, v) { attrs.set(k, String(v)); },
      getAttribute(k) { return attrs.has(k) ? attrs.get(k) : null; },
      hasAttribute(k) { return attrs.has(k); },
      removeAttribute(k) { attrs.delete(k); },
      appendChild(child) {
        child.parentNode = node;
        children.push(child);
        return child;
      },
      remove() {
        if (!node.parentNode) return;
        const idx = node.parentNode.children.indexOf(node);
        if (idx >= 0) node.parentNode.children.splice(idx, 1);
        node.parentNode = null;
      },
      querySelectorByAttr(attr) {
        if (attrs.has(attr)) return node;
        for (const child of children) {
          const hit = child.querySelectorByAttr(attr);
          if (hit) return hit;
        }
        return null;
      },
    };
    return node;
  };
  const documentElement = makeNode('html');
  const body = hasBody ? makeNode('body') : null;
  if (body) documentElement.appendChild(body);
  return {
    readyState,
    documentElement,
    body,
    createElement: tag => makeNode(tag),
    addEventListener(type, fn, capture = false) {
      const key = `${type}:${Boolean(capture)}`;
      if (!listeners.has(key)) listeners.set(key, []);
      listeners.get(key).push(fn);
    },
    removeEventListener(type, fn, capture = false) {
      const key = `${type}:${Boolean(capture)}`;
      const list = listeners.get(key);
      if (!list) return;
      const idx = list.indexOf(fn);
      if (idx >= 0) list.splice(idx, 1);
    },
    dispatch(type, event, capture = false) {
      const key = `${type}:${Boolean(capture)}`;
      for (const fn of [...(listeners.get(key) ?? [])]) fn(event);
    },
    findBanner() {
      return documentElement.querySelectorByAttr('data-miyoo-phishing-banner');
    },
    findToast() {
      return documentElement.querySelectorByAttr('data-miyoo-phishing-toast');
    },
    listenerCount() {
      let total = 0;
      for (const list of listeners.values()) total += list.length;
      return total;
    },
  };
}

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
