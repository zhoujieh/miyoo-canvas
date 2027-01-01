import assert from 'node:assert/strict';
import http from 'node:http';
import { chmod, mkdtemp, mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { loadCloudConfig } from '../src/domains/security-public/cloud-config.mjs';
import { isValidSlug } from '../src/domains/kernel/project-location.mjs';
import { ADMIN_SESSION_COOKIE_NAME } from '../src/domains/security-public/public-admin.mjs';
import { start } from '../src/server.mjs';

function rawReq(port, { method = 'GET', path: reqPath = '/', headers = {}, body = null } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ hostname: '127.0.0.1', port, method, path: reqPath, headers }, res => {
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

function cookiePairHeader(setCookies) {
  const list = Array.isArray(setCookies) ? setCookies : (setCookies ? [setCookies] : []);
  return list.map(item => item.split(';', 1)[0]).join('; ');
}

async function createProjectFixture(rootDir, name, title, annotationsDoc = null) {
  const projectDir = path.join(rootDir, name);
  const descDir = path.join(projectDir, 'canvas');
  await mkdir(descDir, { recursive: true });
  await writeFile(path.join(descDir, 'canvas.json'), JSON.stringify({
    schema: 'miyoo/0',
    title,
    scenes: [
      { id: 'home', title: 'Home', source: { kind: 'url', url: 'https://example.com/' } },
      { id: 'detail', title: 'Detail', source: { kind: 'url', url: 'https://example.com/detail' } },
    ],
  }, null, 2));
  if (annotationsDoc) {
    await writeFile(path.join(descDir, 'annotations.json'), JSON.stringify(annotationsDoc, null, 2));
  }
  return projectDir;
}

test('[管理台] 未配置管理员口令时，管理路由与 API 默认物理拒绝', async t => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'miyoo-pub-admin-off-'));
  t.after(() => rm(tmp, { recursive: true, force: true }));

  const demoDir = await createProjectFixture(tmp, 'demo', 'Closed Admin Demo');
  const app = await start({
    port: 0,
    lock: false,
    miyooHome: path.join(tmp, 'home'),
    serverMode: 'public-review',
    baseDomain: 'canvas.example.com',
    publicProtocol: 'https',
    cloudConfig: {
      sessionSecret: 'test-session-secret-0123456789abcdef',
      projects: {
        demo: {
          projectDir: demoDir,
          viewToken: 'view-secret-token-1',
          reviewToken: 'review-secret-token-1',
        },
      },
    },
  });
  t.after(() => app.close());

  const hostHeaders = { Host: 'canvas.example.com' };
  const originHeaders = { Host: 'canvas.example.com', Origin: 'https://canvas.example.com', 'Content-Type': 'application/json' };

  const rootRes = await rawReq(app.port, { path: '/', headers: hostHeaders });
  assert.equal(rootRes.status, 404);

  const adminPageRes = await rawReq(app.port, { path: '/admin', headers: hostHeaders });
  assert.equal(adminPageRes.status, 404);

  const overviewRes = await rawReq(app.port, { path: '/api/admin/overview', headers: hostHeaders });
  assert.equal(overviewRes.status, 403);

  const authRes = await rawReq(app.port, {
    method: 'POST',
    path: '/api/admin/auth',
    headers: originHeaders,
    body: JSON.stringify({ token: 'anything' }),
  });
  assert.equal(authRes.status, 403);

  const resetRes = await rawReq(app.port, {
    method: 'POST',
    path: '/api/admin/projects/demo/reset-token',
    headers: originHeaders,
    body: JSON.stringify({ target: 'both' }),
  });
  assert.equal(resetRes.status, 403);
});

test('[管理台] 管理员鉴权隔离、防爆破限流、登出撤销与访客越权拦截', async t => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'miyoo-pub-admin-auth-'));
  t.after(() => rm(tmp, { recursive: true, force: true }));

  const demoDir = await createProjectFixture(tmp, 'demo', 'Auth Test Demo', {
    schema: 'miyoo/0',
    items: [
      { id: 'n1', scene: 'home', text: '需要调整按钮间距', author: 'VisitorA', status: 'open', createdAt: '2026-12-20T01:00:00.000Z' },
    ],
  });
  const adminToken = 'super-admin-token-9876543210';

  const app = await start({
    port: 0,
    lock: false,
    miyooHome: path.join(tmp, 'home'),
    serverMode: 'public-review',
    baseDomain: 'canvas.example.com',
    publicProtocol: 'https',
    rateLimits: { adminAuth: { max: 4, windowMs: 60_000 } },
    cloudConfig: {
      sessionSecret: 'test-session-secret-0123456789abcdef',
      adminToken,
      projects: {
        demo: {
          projectDir: demoDir,
          viewToken: 'view-secret-token-a',
          reviewToken: 'review-secret-token-a',
        },
      },
    },
  });
  t.after(() => app.close());

  const origin = 'https://canvas.example.com';
  const hostHeaders = { Host: 'canvas.example.com' };
  const postHeaders = { Host: 'canvas.example.com', Origin: origin, 'Content-Type': 'application/json' };

  // HTML 入口返回严格 CSP nonce，不泄露项目信息或评论
  const pageRes = await rawReq(app.port, { path: '/', headers: hostHeaders });
  assert.equal(pageRes.status, 200);
  assert.match(pageRes.headers['content-type'], /text\/html/);
  assert.match(pageRes.headers['content-security-policy'], /script-src 'nonce-/);
  assert.ok(!pageRes.body.includes('需要调整按钮间距'));
  assert.ok(!pageRes.body.includes('view-secret-token-a'));

  const adminAliasRes = await rawReq(app.port, { path: '/admin', headers: hostHeaders });
  assert.equal(adminAliasRes.status, 200);

  // 未登录访问管理 API 一律 401 且不泄露任何敏感信息
  const unauthOverview = await rawReq(app.port, { path: '/api/admin/overview', headers: hostHeaders });
  assert.equal(unauthOverview.status, 401);
  assert.ok(!unauthOverview.body.includes('demo'));
  assert.ok(!unauthOverview.body.includes('需要调整按钮间距'));
  assert.ok(!unauthOverview.body.includes(tmp));

  // 普通访客会话不能访问任何 /api/admin/* 接口
  const visitorLogin = await rawReq(app.port, {
    method: 'POST',
    path: '/demo/api/auth',
    headers: postHeaders,
    body: JSON.stringify({ token: 'review-secret-token-a' }),
  });
  assert.equal(visitorLogin.status, 200);
  const visitorCookie = cookiePairHeader(visitorLogin.headers['set-cookie']);

  const visitorOverview = await rawReq(app.port, {
    path: '/api/admin/overview',
    headers: { ...hostHeaders, Cookie: visitorCookie },
  });
  assert.equal(visitorOverview.status, 401);

  const visitorReset = await rawReq(app.port, {
    method: 'POST',
    path: '/api/admin/projects/demo/reset-token',
    headers: { ...postHeaders, Cookie: visitorCookie },
    body: JSON.stringify({ target: 'both' }),
  });
  assert.equal(visitorReset.status, 401);

  // 跨站提交被拒绝
  const csrfRes = await rawReq(app.port, {
    method: 'POST',
    path: '/api/admin/auth',
    headers: { Host: 'canvas.example.com', Origin: 'https://evil.example.com', 'Content-Type': 'application/json' },
    body: JSON.stringify({ token: adminToken }),
  });
  assert.equal(csrfRes.status, 403);

  // 错误口令返回 401
  const badLogin = await rawReq(app.port, {
    method: 'POST',
    path: '/api/admin/auth',
    headers: postHeaders,
    body: JSON.stringify({ token: 'wrong-admin-token' }),
  });
  assert.equal(badLogin.status, 401);

  // 正确口令下发隔离 Host-only HttpOnly SameSite=Strict Secure Cookie
  const okLogin = await rawReq(app.port, {
    method: 'POST',
    path: '/api/admin/auth',
    headers: postHeaders,
    body: JSON.stringify({ token: adminToken }),
  });
  assert.equal(okLogin.status, 200);
  const setCookie = String(okLogin.headers['set-cookie'] ?? '');
  assert.ok(setCookie.includes(`${ADMIN_SESSION_COOKIE_NAME}=`));
  assert.ok(setCookie.includes('Path=/api/admin'));
  assert.ok(setCookie.includes('HttpOnly'));
  assert.ok(setCookie.includes('SameSite=Strict'));
  assert.ok(setCookie.includes('Secure'));
  assert.ok(!/Domain=/i.test(setCookie));
  const adminCookie = cookiePairHeader(okLogin.headers['set-cookie']);

  // 管理员 Cookie 不能当作普通访客 Cookie 访问项目数据
  const adminAsVisitor = await rawReq(app.port, {
    path: '/demo/api/canvas',
    headers: { ...hostHeaders, Cookie: adminCookie },
  });
  assert.equal(adminAsVisitor.status, 401);

  // 登出后原管理员 Cookie 立即失效
  const logoutRes = await rawReq(app.port, {
    method: 'POST',
    path: '/api/admin/auth/logout',
    headers: { ...postHeaders, Cookie: adminCookie },
  });
  assert.equal(logoutRes.status, 200);
  const logoutSetCookie = String(logoutRes.headers['set-cookie'] ?? '');
  assert.ok(logoutSetCookie.includes('Path=/api/admin'));
  assert.match(logoutSetCookie, /Max-Age=0/);

  const afterLogout = await rawReq(app.port, {
    path: '/api/admin/overview',
    headers: { ...hostHeaders, Cookie: adminCookie },
  });
  assert.equal(afterLogout.status, 401);

  // 超出 adminAuth 限流阈值后返回 429
  const limitedRes = await rawReq(app.port, {
    method: 'POST',
    path: '/api/admin/auth',
    headers: postHeaders,
    body: JSON.stringify({ token: adminToken }),
  });
  assert.equal(limitedRes.status, 429);
  assert.ok(limitedRes.headers['retry-after']);
});

test('[管理台] 项目概览聚合、上游健康摘要与口令重置原子持久化及旧会话即时失效', async t => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'miyoo-pub-admin-ops-'));
  t.after(() => rm(tmp, { recursive: true, force: true }));

  const staticDir = path.join(tmp, 'static-app');
  await mkdir(staticDir, { recursive: true });
  await writeFile(path.join(staticDir, 'index.html'), '<!doctype html><html><body>ok</body></html>');

  const mediaDir = path.join(tmp, 'home', 'review-media', 'demo');
  const syncDir = path.join(tmp, 'home', 'sync-state');
  await mkdir(mediaDir, { recursive: true });
  await mkdir(syncDir, { recursive: true });
  await writeFile(path.join(mediaDir, 'clip.mp4'), Buffer.alloc(128, 1));
  await writeFile(path.join(syncDir, 'demo.json'), JSON.stringify({ ok: true }));

  const demoDir = await createProjectFixture(tmp, 'demo', 'Ops Demo', {
    schema: 'miyoo/0',
    items: [
      {
        id: 'c1',
        scene: 'home',
        text: '首条未解决评论',
        author: 'Reviewer1',
        status: 'open',
        createdAt: '2026-12-20T01:00:00.000Z',
        replies: [
          { id: 'r1', text: '最新追评内容', author: 'Reviewer2', createdAt: '2026-12-21T02:00:00.000Z' },
        ],
      },
      {
        id: 'c2',
        scene: 'detail',
        text: '已解决评论',
        author: 'Reviewer3',
        status: 'resolved',
        createdAt: '2026-12-19T01:00:00.000Z',
      },
    ],
  });

  const configPath = path.join(tmp, 'cloud-config.json');
  const adminToken = 'ops-admin-token-0123456789';
  const initialViewToken = 'initial-view-token-1111';
  const initialReviewToken = 'initial-review-token-2222';
  await writeFile(configPath, JSON.stringify({
    sessionSecret: 'ops-session-secret-0123456789abcdef',
    adminToken,
    projects: {
      demo: {
        projectDir: demoDir,
        viewToken: initialViewToken,
        reviewToken: initialReviewToken,
        upstreams: {
          web: { type: 'static', root: staticDir, label: '前端静态站' },
        },
      },
    },
  }, null, 2));
  await chmod(configPath, 0o600);

  const app = await start({
    port: 0,
    lock: false,
    miyooHome: path.join(tmp, 'home'),
    serverMode: 'public-review',
    baseDomain: 'canvas.example.com',
    publicProtocol: 'https',
    cloudConfig: configPath,
  });
  t.after(() => app.close());

  const origin = 'https://canvas.example.com';
  const hostHeaders = { Host: 'canvas.example.com' };
  const postHeaders = { Host: 'canvas.example.com', Origin: origin, 'Content-Type': 'application/json' };

  // 先建立只读访客与评论访客会话
  const viewLogin = await rawReq(app.port, {
    method: 'POST',
    path: '/demo/api/auth',
    headers: postHeaders,
    body: JSON.stringify({ token: initialViewToken }),
  });
  assert.equal(viewLogin.status, 200);
  const viewCookie = cookiePairHeader(viewLogin.headers['set-cookie']);

  const reviewLogin = await rawReq(app.port, {
    method: 'POST',
    path: '/demo/api/auth',
    headers: postHeaders,
    body: JSON.stringify({ token: initialReviewToken }),
  });
  assert.equal(reviewLogin.status, 200);
  const reviewCookie = cookiePairHeader(reviewLogin.headers['set-cookie']);

  // 管理员登录并拉取概览
  const adminLogin = await rawReq(app.port, {
    method: 'POST',
    path: '/api/admin/auth',
    headers: postHeaders,
    body: JSON.stringify({ token: adminToken }),
  });
  assert.equal(adminLogin.status, 200);
  const adminCookie = cookiePairHeader(adminLogin.headers['set-cookie']);

  const overviewRes = await rawReq(app.port, {
    path: '/api/admin/overview',
    headers: { ...hostHeaders, Cookie: adminCookie },
  });
  assert.equal(overviewRes.status, 200);
  const overview = JSON.parse(overviewRes.body);
  assert.equal(overview.ok, true);
  assert.equal(overview.configPersisted, true);
  assert.ok(overview.version);
  assert.ok(typeof overview.uptimeSec === 'number');
  assert.ok(overview.memory.rssBytes > 0);
  assert.equal(overview.storage.mediaFileCount, 1);
  assert.equal(overview.storage.mediaTotalBytes, 128);
  assert.ok(overview.storage.lastBackupAt);
  assert.ok(!overviewRes.body.includes(tmp), '概览响应严禁泄露本机路径');

  assert.equal(overview.projects.length, 1);
  const demo = overview.projects[0];
  assert.equal(demo.slug, 'demo');
  assert.equal(demo.title, 'Ops Demo');
  assert.equal(demo.boardCount, 2);
  assert.equal(demo.openCommentCount, 1);
  assert.equal(demo.totalCommentCount, 2);
  assert.equal(demo.latestComment.text, '最新追评内容');
  assert.equal(demo.upstreams.length, 1);
  assert.equal(demo.upstreams[0].status, 'static');
  assert.equal(demo.shareUrls.viewUrl, `${origin}/demo/?token=${initialViewToken}`);
  assert.equal(demo.shareUrls.reviewUrl, `${origin}/demo/?token=${initialReviewToken}`);

  // 参数校验
  const badTarget = await rawReq(app.port, {
    method: 'POST',
    path: '/api/admin/projects/demo/reset-token',
    headers: { ...postHeaders, Cookie: adminCookie },
    body: JSON.stringify({ target: 'invalid' }),
  });
  assert.equal(badTarget.status, 400);

  const missingSlug = await rawReq(app.port, {
    method: 'POST',
    path: '/api/admin/projects/not-exists/reset-token',
    headers: { ...postHeaders, Cookie: adminCookie },
    body: JSON.stringify({ target: 'both' }),
  });
  assert.equal(missingSlug.status, 404);

  // 仅重置 view 口令：旧 view 口令与旧只读/评论会话立即失效（签名密钥绑定双口令），新 view 口令与原 review 口令可用
  const resetViewRes = await rawReq(app.port, {
    method: 'POST',
    path: '/api/admin/projects/demo/reset-token',
    headers: { ...postHeaders, Cookie: adminCookie },
    body: JSON.stringify({ target: 'view' }),
  });
  assert.equal(resetViewRes.status, 200);
  const resetView = JSON.parse(resetViewRes.body);
  assert.equal(resetView.persisted, true);
  assert.ok(resetView.shareUrls.viewUrl);
  assert.notEqual(resetView.shareUrls.viewUrl, `${origin}/demo/?token=${initialViewToken}`);
  assert.equal(resetView.shareUrls.reviewUrl, `${origin}/demo/?token=${initialReviewToken}`);

  const diskCfg = JSON.parse(await readFile(configPath, 'utf8'));
  assert.notEqual(diskCfg.projects.demo.viewToken, initialViewToken);
  assert.equal(diskCfg.projects.demo.reviewToken, initialReviewToken);
  if (process.platform !== 'win32') {
    const info = await stat(configPath);
    assert.equal(info.mode & 0o077, 0);
  }

  // 旧 view 会话立即失效
  const oldViewCanvas = await rawReq(app.port, {
    path: '/demo/api/canvas',
    headers: { ...hostHeaders, Cookie: viewCookie },
  });
  assert.equal(oldViewCanvas.status, 401);

  // 旧 review 会话也因签名密钥轮换立即失效
  const oldReviewCanvas = await rawReq(app.port, {
    path: '/demo/api/canvas',
    headers: { ...hostHeaders, Cookie: reviewCookie },
  });
  assert.equal(oldReviewCanvas.status, 401);

  // 旧 viewToken 不能再登录
  const oldViewLogin = await rawReq(app.port, {
    method: 'POST',
    path: '/demo/api/auth',
    headers: postHeaders,
    body: JSON.stringify({ token: initialViewToken }),
  });
  assert.equal(oldViewLogin.status, 401);

  // 新 viewToken 可正常登录
  const newViewLogin = await rawReq(app.port, {
    method: 'POST',
    path: '/demo/api/auth',
    headers: postHeaders,
    body: JSON.stringify({ token: diskCfg.projects.demo.viewToken }),
  });
  assert.equal(newViewLogin.status, 200);

  // 全部重置
  const resetBothRes = await rawReq(app.port, {
    method: 'POST',
    path: '/api/admin/projects/demo/reset-token',
    headers: { ...postHeaders, Cookie: adminCookie },
    body: JSON.stringify({ target: 'both' }),
  });
  assert.equal(resetBothRes.status, 200);
  const diskCfg2 = JSON.parse(await readFile(configPath, 'utf8'));
  assert.notEqual(diskCfg2.projects.demo.viewToken, diskCfg.projects.demo.viewToken);
  assert.notEqual(diskCfg2.projects.demo.reviewToken, initialReviewToken);

  const oldReviewLogin = await rawReq(app.port, {
    method: 'POST',
    path: '/demo/api/auth',
    headers: postHeaders,
    body: JSON.stringify({ token: initialReviewToken }),
  });
  assert.equal(oldReviewLogin.status, 401);
});

test('[管理台] 保留 slug admin 拒绝与 adminToken 启动弱口令/占位符 fail-fast 校验', async () => {
  assert.equal(isValidSlug('admin'), false);
  await assert.rejects(
    () => loadCloudConfig({
      cloudConfig: {
        sessionSecret: 'test-session-secret-0123456789abcdef',
        adminToken: 'valid-admin-token-0123456789',
        projects: {
          admin: { viewToken: 'view-secret-token-1' },
        },
      },
    }, {}),
    /非法项目 slug/,
  );

  for (const badToken of ['short', '<YOUR_ADMIN_TOKEN>', 'REPLACE_WITH_ADMIN_TOKEN_1234']) {
    await assert.rejects(
      () => loadCloudConfig({
        cloudConfig: {
          sessionSecret: 'test-session-secret-0123456789abcdef',
          adminToken: badToken,
          projects: {},
        },
      }, {}),
      /adminToken/,
    );
    await assert.rejects(
      () => loadCloudConfig({}, { MIYOO_PUBLIC_ADMIN_TOKEN: badToken }),
      /adminToken/,
    );
  }
});

test('[管理台] 只读项目 reset-token 不得静默生成 reviewToken，且重置时断开活跃 SSE 连接', async t => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'miyoo-pub-admin-readonly-'));
  t.after(() => rm(tmp, { recursive: true, force: true }));

  const demoDir = await createProjectFixture(tmp, 'readonly', 'Readonly Demo');
  const configPath = path.join(tmp, 'cloud-config.json');
  const adminToken = 'readonly-admin-token-0123456789';
  const initialViewToken = 'readonly-view-token-1111';
  await writeFile(configPath, JSON.stringify({
    sessionSecret: 'readonly-session-secret-0123456789abcdef',
    adminToken,
    projects: {
      readonly: {
        projectDir: demoDir,
        viewToken: initialViewToken,
      },
    },
  }, null, 2));
  await chmod(configPath, 0o600);

  const app = await start({
    port: 0,
    lock: false,
    miyooHome: path.join(tmp, 'home'),
    serverMode: 'public-review',
    baseDomain: 'canvas.example.com',
    publicProtocol: 'https',
    cloudConfig: configPath,
  });
  t.after(() => app.close());

  const origin = 'https://canvas.example.com';
  const hostHeaders = { Host: 'canvas.example.com' };
  const postHeaders = { Host: 'canvas.example.com', Origin: origin, 'Content-Type': 'application/json' };

  const adminLogin = await rawReq(app.port, {
    method: 'POST',
    path: '/api/admin/auth',
    headers: postHeaders,
    body: JSON.stringify({ token: adminToken }),
  });
  assert.equal(adminLogin.status, 200);
  const adminCookie = cookiePairHeader(adminLogin.headers['set-cookie']);

  // 只读项目不允许单独重置未配置的 reviewToken
  const resetReviewRes = await rawReq(app.port, {
    method: 'POST',
    path: '/api/admin/projects/readonly/reset-token',
    headers: { ...postHeaders, Cookie: adminCookie },
    body: JSON.stringify({ target: 'review' }),
  });
  assert.equal(resetReviewRes.status, 400);
  assert.equal(JSON.parse(resetReviewRes.body).code, 'TOKEN_NOT_CONFIGURED');

  // 建立只读访客会话与活跃 SSE 连接
  const viewLogin = await rawReq(app.port, {
    method: 'POST',
    path: '/readonly/api/auth',
    headers: postHeaders,
    body: JSON.stringify({ token: initialViewToken }),
  });
  assert.equal(viewLogin.status, 200);
  const viewCookie = cookiePairHeader(viewLogin.headers['set-cookie']);

  const sseClosed = await new Promise((resolve, reject) => {
    const req = http.request({
      hostname: '127.0.0.1',
      port: app.port,
      method: 'GET',
      path: '/readonly/api/events',
      headers: { ...hostHeaders, Cookie: viewCookie },
    }, res => {
      assert.equal(res.statusCode, 200);
      res.once('end', () => resolve(true));
      res.resume();
      // SSE 建立后立即触发 target='both' 重置
      void rawReq(app.port, {
        method: 'POST',
        path: '/api/admin/projects/readonly/reset-token',
        headers: { ...postHeaders, Cookie: adminCookie },
        body: JSON.stringify({ target: 'both' }),
      }).then(resetBothRes => {
        try {
          assert.equal(resetBothRes.status, 200);
          const payload = JSON.parse(resetBothRes.body);
          assert.equal(payload.tokens.hasViewToken, true);
          assert.equal(payload.tokens.hasReviewToken, false);
          assert.equal(payload.shareUrls.reviewUrl, null);
        } catch (err) {
          req.destroy(err);
        }
      }, err => req.destroy(err));
    });
    req.on('error', reject);
    req.end();
  });
  assert.equal(sseClosed, true);

  // 磁盘配置不得被静默写入 reviewToken
  const diskCfg = JSON.parse(await readFile(configPath, 'utf8'));
  assert.notEqual(diskCfg.projects.readonly.viewToken, initialViewToken);
  assert.equal(Object.hasOwn(diskCfg.projects.readonly, 'reviewToken'), false);
});
