import assert from 'node:assert/strict';
import { createHash, createHmac } from 'node:crypto';
import http from 'node:http';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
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

test('会话 v2 为 viewer/commenter 签入 128-bit sid 与 visitorKey，重登轮换 sid 且拒认无 j 的 v1 旧票据', () => {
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

test('AC-05: parseCookieCandidates 与全候选验签彻底免疫前置同名脏 Cookie 投毒（含端到端 API 与重登）', async t => {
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

test('内部 Cookie 识别收紧为 /^(?:__(?:host|secure)-)?miyoo_/i 并全覆盖剥离与入站过滤', () => {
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

test('POST /<slug>/api/auth/logout 白名单放行、清 Cookie、驱逐 visitorKey 桶且旧会话立即失效', async t => {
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

test('createIdentityStore 多访客（A/B/C）Jar 与 boardStates 严格隔离，且本机 local 模式零回归', () => {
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

test('createIdentityStore 四重硬上限（maxVisitors LRU / maxIdentitiesPerVisitor / maxCookiesPerJar / maxJarBytes）与 TTL 清扫', () => {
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

test('createIdentityStore 定时惰性清扫与 close() 清理定时器', async () => {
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

test('summarizeIdentities publicSafe 零泄密：仅输出白名单字段并用 HMAC 派生 configHash', () => {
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
