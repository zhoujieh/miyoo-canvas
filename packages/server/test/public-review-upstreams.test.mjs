import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtemp, mkdir, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import {
  allowsUpstreamWrite,
  buildCloudProfile,
  loadCloudConfig,
  parseControlledRemoteTarget,
} from '../src/domains/security-public/cloud-config.mjs';
import {
  buildCanvasApiResponse,
  checkPublicProjectRoute,
  checkPublicRootRoute,
  LOCAL_CAPABILITIES,
  PUBLIC_COMMENTER_CAPABILITIES,
  PUBLIC_VIEWER_CAPABILITIES,
} from '../src/domains/security-public/public-review-guard.mjs';
import { BLOCKED_PUBLIC_PROJECT_ROUTES } from './helpers/public-review-blocked-routes.mjs';
import { proxyRequest, proxyRuntime } from '../src/domains/proxy-snapshot/proxy.mjs';
import { createFrameContexts } from '../src/domains/proxy-snapshot/frame-context.mjs';

function httpCall(port, { method = 'GET', path: reqPath = '/', headers = {}, body = null } = {}) {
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

test('[鉴权] cloud-config 校验远程上游 SSRF 护栏与 writePolicy 策略', async () => {
  // 私有/回环/元数据/内网域名默认一律拒绝
  for (const blocked of [
    'http://127.0.0.1:3000',
    'http://localhost:3000',
    'http://10.0.0.5:8080',
    'http://169.254.169.254',
    'http://192.168.1.10',
    'http://[::1]:3000',
    'http://[::ffff:127.0.0.1]:3000',
    'http://api.internal',
    'http://metadata.google.internal',
    'http://foo.localhost',
    'http://user:pass@staging.example.com',
    'https://staging.example.com/with-path',
  ]) {
    assert.equal(parseControlledRemoteTarget(blocked), null, `应拦截受限目标: ${blocked}`);
  }
  assert.ok(parseControlledRemoteTarget('https://staging.example.com'));
  assert.ok(parseControlledRemoteTarget('http://127.0.0.1:3000', { allowPrivateTarget: true }));

  await assert.rejects(
    () => loadCloudConfig({
      cloudConfig: {
        projects: {
          demo: {
            upstreams: {
              'shop-api': { type: 'remote', target: 'http://127.0.0.1:8080' },
            },
          },
        },
      },
    }),
    /SSRF/,
  );

  await assert.rejects(
    () => loadCloudConfig({
      cloudConfig: {
        projects: {
          demo: {
            upstreams: {
              'shop-api': { type: 'remote', target: 'https://staging.example.com', writePolicy: 'invalid-mode' },
            },
          },
        },
      },
    }),
    /writePolicy/,
  );

  // writePolicy 判定
  assert.equal(allowsUpstreamWrite({ writePolicy: 'block' }, '/api/orders'), false);
  assert.equal(allowsUpstreamWrite({ writePolicy: 'allow-all' }, '/api/orders'), true);
  const authSvc = { writePolicy: 'allow-auth', allowWritePaths: ['/api/auth/login', '/api/session/*'] };
  assert.equal(allowsUpstreamWrite(authSvc, '/api/auth/login'), true);
  assert.equal(allowsUpstreamWrite(authSvc, '/api/session/refresh'), true);
  assert.equal(allowsUpstreamWrite(authSvc, '/api/orders'), false);
  // 路径穿越与编码绕过变形一律稳定拦截
  for (const traversal of [
    '/api/auth/login/../admin',
    '/api/session/../orders',
    '/api/session/./refresh',
    '/api/session/%2e%2e/admin',
    '/api/session/%2E%2E/admin',
    '/api/session/%2f../admin',
    '/api/session/a%2fb',
    '/api/session//refresh',
    '/api/session\\..\\admin',
    '/api/session/%5c../admin',
    '/api/session/%252e%252e/admin',
    '/api/session/..;/admin',
    '/api/auth/login%00',
  ]) {
    assert.equal(allowsUpstreamWrite(authSvc, traversal), false, `allow-auth 必须拦截穿越变形: ${traversal}`);
  }
  assert.equal(allowsUpstreamWrite({ writePolicy: undefined }, '/api/orders'), true);
});

test('[鉴权] 远程上游写拦截置于 mock-engine 纯内存短路之后，不误杀 replace / 非 delay fault 表单 Mock', async t => {
  const upstreamHits = [];
  const upstream = http.createServer((req, res) => {
    upstreamHits.push({ method: req.method, url: req.url });
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ fromUpstream: true, method: req.method, url: req.url }));
  });
  await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => upstream.close(resolve)));
  const upstreamOrigin = `http://127.0.0.1:${upstream.address().port}`;

  const cfg = await loadCloudConfig({
    cloudConfig: {
      projects: {
        demo: {
          upstreams: {
            'shop-block': { type: 'remote', target: upstreamOrigin, writePolicy: 'block', allowPrivateTarget: true },
            'shop-auth': {
              type: 'remote',
              target: upstreamOrigin,
              writePolicy: 'allow-auth',
              allowWritePaths: ['/api/auth/login'],
              allowPrivateTarget: true,
            },
            'shop-all': { type: 'remote', target: upstreamOrigin, writePolicy: 'allow-all', allowPrivateTarget: true },
          },
        },
      },
    },
  });

  const mockProfile = {
    id: 'form-mock',
    rules: [
      { id: 'r-replace', match: { method: 'POST', path: '/api/form/submit' }, mode: 'replace', status: 201, body: { mocked: true } },
      { id: 'r-fault', match: { method: 'POST', path: '/api/form/error' }, mode: 'fault', fault: 'business-error', businessCode: 4001, businessMessage: '余额不足' },
      { id: 'r-delay', match: { method: 'POST', path: '/api/form/delay' }, mode: 'fault', fault: 'delay', delayMs: 5 },
      { id: 'r-patch', match: { method: 'POST', path: '/api/form/patch' }, mode: 'patch', patch: { extra: 1 } },
    ],
  };

  const routing = proxyRuntime(buildCloudProfile(cfg.projects.get('demo'), 'demo'), 'canvas.example.com', [], 'demo', {
    publicProtocol: 'https',
    flatSubdomains: true,
  });
  const frames = createFrameContexts();
  t.after(() => frames.close());

  const proxyServer = http.createServer((req, res) => {
    const svc = routing.services.get(req.headers.host);
    if (!svc) return res.writeHead(421).end('bad host');
    proxyRequest(req, res, svc, routing, { frames, mockProfile, isPc: true });
  });
  await new Promise(resolve => proxyServer.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => proxyServer.close(resolve)));
  const pPort = proxyServer.address().port;

  const blockHost = 'p--shop-block--demo.canvas.example.com';
  const blockOrigin = `https://${blockHost}`;
  const authHost = 'p--shop-auth--demo.canvas.example.com';
  const authOrigin = `https://${authHost}`;
  const allHost = 'p--shop-all--demo.canvas.example.com';
  const allOrigin = `https://${allHost}`;

  // 1) writePolicy='block' 下：replace 与非 delay fault 短路在内存完成，不被写拦截误杀，且上游 0 命中
  const replaceRes = await httpCall(pPort, {
    method: 'POST',
    path: '/api/form/submit',
    headers: { Host: blockHost, Origin: blockOrigin, 'Sec-Fetch-Site': 'same-origin', 'Content-Type': 'application/json' },
    body: '{"name":"a"}',
  });
  assert.equal(replaceRes.status, 201);
  assert.deepEqual(JSON.parse(replaceRes.body), { mocked: true });

  const faultRes = await httpCall(pPort, {
    method: 'POST',
    path: '/api/form/error',
    headers: { Host: blockHost, Origin: blockOrigin, 'Sec-Fetch-Site': 'same-origin' },
    body: '{}',
  });
  assert.equal(faultRes.status, 200);
  assert.equal(JSON.parse(faultRes.body).code, 4001);
  assert.equal(upstreamHits.length, 0);

  // 2) writePolicy='block' 下：无 mock、delay fault、patch 规则均需访问真实上游 -> 全部被 403 拦截
  for (const p of ['/api/orders/create', '/api/form/delay', '/api/form/patch']) {
    const blockedRes = await httpCall(pPort, {
      method: 'POST',
      path: p,
      headers: { Host: blockHost, Origin: blockOrigin, 'Sec-Fetch-Site': 'same-origin' },
      body: '{}',
    });
    assert.equal(blockedRes.status, 403, `block 策略应拦截 ${p}`);
    assert.equal(JSON.parse(blockedRes.body).code, 'UPSTREAM_WRITE_BLOCKED');
  }
  assert.equal(upstreamHits.length, 0);

  // 3) writePolicy='allow-auth' 仅放行显式登录路径，拦截其他写路径
  const loginRes = await httpCall(pPort, {
    method: 'POST',
    path: '/api/auth/login',
    headers: { Host: authHost, Origin: authOrigin, 'Sec-Fetch-Site': 'same-origin' },
    body: '{}',
  });
  assert.equal(loginRes.status, 200);
  assert.equal(JSON.parse(loginRes.body).fromUpstream, true);

  const deniedOrder = await httpCall(pPort, {
    method: 'POST',
    path: '/api/orders/delete',
    headers: { Host: authHost, Origin: authOrigin, 'Sec-Fetch-Site': 'same-origin' },
    body: '{}',
  });
  assert.equal(deniedOrder.status, 403);

  // 4) writePolicy='allow-all' 放行同源写请求，但跨站 Origin 仍被 403 拦截
  const allOk = await httpCall(pPort, {
    method: 'POST',
    path: '/api/orders/create',
    headers: { Host: allHost, Origin: allOrigin, 'Sec-Fetch-Site': 'same-origin' },
    body: '{}',
  });
  assert.equal(allOk.status, 200);
  const crossSiteDenied = await httpCall(pPort, {
    method: 'POST',
    path: '/api/orders/create',
    headers: { Host: allHost, Origin: 'https://evil.example.com', 'Sec-Fetch-Site': 'cross-site' },
    body: '{}',
  });
  assert.equal(crossSiteDenied.status, 403);
});

test('[鉴权] 云端静态上游托管支持 SPA fallback、桥注入、Mock 组合、路径穿越与符号链接越界拦截', async t => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'miyoo-static-up-'));
  t.after(() => rm(tmp, { recursive: true, force: true }));

  const staticRoot = path.join(tmp, 'dist');
  const outsideFile = path.join(tmp, 'secret.txt');
  await mkdir(path.join(staticRoot, 'assets'), { recursive: true });
  await writeFile(outsideFile, 'TOP-SECRET');
  await writeFile(path.join(staticRoot, 'index.html'), '<!doctype html><html><head></head><body>SPA_INDEX</body></html>');
  await writeFile(path.join(staticRoot, 'assets', 'app.js'), 'console.log("ok");');
  await writeFile(path.join(staticRoot, 'assets', 'style.css'), '.box{padding-top:env(safe-area-inset-top);}');
  await writeFile(path.join(staticRoot, '.env'), 'SECRET=1');
  await symlink(outsideFile, path.join(staticRoot, 'escape.txt'));

  const cfg = await loadCloudConfig({
    cloudConfig: {
      projects: {
        demo: {
          upstreams: {
            'demo-static': { type: 'static', root: staticRoot, spaFallback: true },
            'strict-static': { type: 'static', root: staticRoot, spaFallback: false },
          },
        },
      },
    },
  });

  const routing = proxyRuntime(buildCloudProfile(cfg.projects.get('demo'), 'demo'), 'canvas.example.com', [], 'demo', {
    publicProtocol: 'https',
    flatSubdomains: true,
  });
  const frames = createFrameContexts();
  t.after(() => frames.close());

  const mockProfile = {
    id: 'static-api',
    rules: [
      { id: 'r1', match: { method: 'GET', path: '/api/products' }, mode: 'replace', status: 200, body: { items: ['shoe'] } },
      { id: 'r2', match: { method: 'POST', path: '/api/cart' }, mode: 'replace', status: 200, body: { added: true } },
    ],
  };

  const proxyServer = http.createServer((req, res) => {
    const svc = routing.services.get(req.headers.host);
    if (!svc) return res.writeHead(421).end('bad host');
    proxyRequest(req, res, svc, routing, { frames, mockProfile, isPc: false, safeArea: { top: 44, right: 0, bottom: 0, left: 0 } });
  });
  await new Promise(resolve => proxyServer.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => proxyServer.close(resolve)));
  const pPort = proxyServer.address().port;
  const host = 'p--demo-static--demo.canvas.example.com';
  const strictHost = 'p--strict-static--demo.canvas.example.com';

  // 1) 根路径与 SPA 子路由回退至 index.html 并自动注入桥脚本
  const rootRes = await httpCall(pPort, { path: '/', headers: { Host: host } });
  assert.equal(rootRes.status, 200);
  assert.match(rootRes.body, /SPA_INDEX/);
  assert.match(rootRes.body, /\/__miyoo\/bridge\.js/);

  const spaRes = await httpCall(pPort, { path: '/products/detail/42', headers: { Host: host } });
  assert.equal(spaRes.status, 200);
  assert.match(spaRes.body, /SPA_INDEX/);

  // 2) 静态 JS/CSS 正确返回，CSS 走安全区改写，缺失静态资源不误回退 index.html
  const jsRes = await httpCall(pPort, { path: '/assets/app.js', headers: { Host: host } });
  assert.equal(jsRes.status, 200);
  assert.match(jsRes.headers['content-type'], /javascript/);
  assert.equal(jsRes.body, 'console.log("ok");');

  const cssRes = await httpCall(pPort, { path: '/assets/style.css', headers: { Host: host } });
  assert.equal(cssRes.status, 200);
  assert.match(cssRes.body, /var\(--miyoo-safe-top/);

  const missingJs = await httpCall(pPort, { path: '/assets/missing.js', headers: { Host: host } });
  assert.equal(missingJs.status, 404);

  const strictMissing = await httpCall(pPort, { path: '/products/detail/42', headers: { Host: strictHost } });
  assert.equal(strictMissing.status, 404);

  // 3) 配合 mocks/*.json 零后端演示 GET/POST 交互，未匹配写请求被 403 拦下
  const mockGet = await httpCall(pPort, { path: '/api/products', headers: { Host: host } });
  assert.equal(mockGet.status, 200);
  assert.deepEqual(JSON.parse(mockGet.body), { items: ['shoe'] });

  const mockPost = await httpCall(pPort, {
    method: 'POST',
    path: '/api/cart',
    headers: { Host: host, Origin: `https://${host}`, 'Sec-Fetch-Site': 'same-origin' },
    body: '{}',
  });
  assert.equal(mockPost.status, 200);
  assert.deepEqual(JSON.parse(mockPost.body), { added: true });

  const unmockedPost = await httpCall(pPort, {
    method: 'POST',
    path: '/api/other',
    headers: { Host: host, Origin: `https://${host}`, 'Sec-Fetch-Site': 'same-origin' },
    body: '{}',
  });
  assert.equal(unmockedPost.status, 403);

  // 4) 路径穿越、点文件与符号链接逃逸全部拦截
  for (const badPath of ['/../secret.txt', '/%2e%2e/secret.txt', '/assets/../../secret.txt', '/.env']) {
    const res = await httpCall(pPort, { path: badPath, headers: { Host: host } });
    assert.ok(res.status === 400 || res.status === 403, `应拦截非法路径 ${badPath}，实际 ${res.status}`);
    assert.doesNotMatch(res.body, /TOP-SECRET|SECRET=1/);
  }
  const symlinkRes = await httpCall(pPort, { path: '/escape.txt', headers: { Host: host } });
  assert.equal(symlinkRes.status, 403);
  assert.doesNotMatch(symlinkRes.body, /TOP-SECRET/);
});

test('[鉴权] public-review-guard Default-Deny 白名单与能力门控契约严格一致', () => {
  // 根路径白名单
  assert.equal(checkPublicRootRoute('GET', '/ui/workspace.js').allowed, true);
  assert.equal(checkPublicRootRoute('GET', '/demo/').allowed, true);
  assert.equal(checkPublicRootRoute('GET', '/').allowed, false);
  assert.equal(checkPublicRootRoute('GET', '/api/projects').status, 403);
  assert.equal(checkPublicRootRoute('POST', '/api/projects/register').status, 403);
  assert.equal(checkPublicRootRoute('GET', '/api/status').status, 403);
  assert.equal(checkPublicRootRoute('POST', '/api/shutdown').status, 403);
  assert.equal(checkPublicRootRoute('POST', '/api/frame-context').status, 403);

  // 项目内白名单与 15+ 高危接口封堵
  assert.equal(checkPublicProjectRoute('GET', '/').allowed, true);
  assert.equal(checkPublicProjectRoute('GET', '/assets/logo.png').allowed, true);
  assert.equal(checkPublicProjectRoute('GET', '/api/canvas').allowed, true);
  assert.equal(checkPublicProjectRoute('GET', '/api/events').allowed, true);
  assert.equal(checkPublicProjectRoute('POST', '/api/frame-context').allowed, true);
  assert.equal(checkPublicProjectRoute('GET', '/api/annotations/media').allowed, true);
  assert.equal(checkPublicProjectRoute('HEAD', '/api/annotations/media').allowed, true);
  assert.equal(checkPublicProjectRoute('POST', '/api/annotations/media').auth, 'write');
  assert.equal(checkPublicProjectRoute('POST', '/api/snapshot-image').allowed, true);
  assert.equal(checkPublicProjectRoute('POST', '/api/snapshot-image').auth, 'view');
  assert.equal(checkPublicProjectRoute('PATCH', '/api/annotations').auth, 'write');
  assert.equal(checkPublicProjectRoute('GET', '/api/sync/annotations').auth, 'sync');
  assert.equal(checkPublicProjectRoute('PUT', '/api/sync/annotations').auth, 'sync');

  for (const [method, subpath] of BLOCKED_PUBLIC_PROJECT_ROUTES) {
    const res = checkPublicProjectRoute(method, subpath.split('?')[0]);
    assert.equal(res.allowed, false, `高危接口应被拒绝: ${method} ${subpath}`);
    assert.ok(res.status === 403 || res.status === 404);
  }

  // 共享契约：runtime.serverMode / capabilities / viewerAuthorId 与宿主机路径脱敏
  const localResp = buildCanvasApiResponse({
    data: { canvas: { scenes: [] }, diagnostics: [] },
    routing: null,
    meta: { slug: 'demo', title: 'Demo', projectDir: '/srv/secret/demo' },
    isPublicReview: false,
  });
  assert.equal(localResp.runtime.serverMode, 'local');
  assert.deepEqual(localResp.runtime.capabilities, [...LOCAL_CAPABILITIES]);
  assert.equal(localResp.runtime.viewerAuthorId, null);
  assert.equal(localResp.runtime.viewerScope, null);

  const viewerResp = buildCanvasApiResponse({
    data: { canvas: { scenes: [] }, diagnostics: [{ level: 'warning', path: '/', message: '读取 /srv/secret/demo/canvas 异常' }] },
    routing: null,
    meta: { slug: 'demo', title: 'Demo', projectDir: '/srv/secret/demo', profileDir: '/srv/secret/profile' },
    isPublicReview: true,
    session: { role: 'viewer', viewerAuthorId: null, visitorKey: 'vk-secret-viewer-a' },
  });
  assert.equal(viewerResp.runtime.serverMode, 'public-review');
  assert.deepEqual(viewerResp.runtime.capabilities, [...PUBLIC_VIEWER_CAPABILITIES]);
  assert.equal(viewerResp.runtime.viewerAuthorId, null);
  assert.match(viewerResp.runtime.viewerScope ?? '', /^[0-9a-f]{16}$/);
  assert.doesNotMatch(JSON.stringify(viewerResp), /\/srv\/secret|vk-secret-viewer-a/);

  const viewerRespB = buildCanvasApiResponse({
    data: { canvas: { scenes: [] }, diagnostics: [] },
    routing: null,
    meta: { slug: 'demo', title: 'Demo', projectDir: '/srv/secret/demo' },
    isPublicReview: true,
    session: { role: 'viewer', viewerAuthorId: null, visitorKey: 'vk-secret-viewer-b' },
  });
  assert.match(viewerRespB.runtime.viewerScope ?? '', /^[0-9a-f]{16}$/);
  assert.notEqual(viewerRespB.runtime.viewerScope, viewerResp.runtime.viewerScope);

  const commenterResp = buildCanvasApiResponse({
    data: { canvas: { scenes: [] }, diagnostics: [] },
    routing: null,
    meta: { slug: 'demo', title: 'Demo', projectDir: '/srv/secret/demo' },
    isPublicReview: true,
    session: { role: 'commenter', viewerAuthorId: 'anon-0123456789ab', visitorKey: 'vk-commenter-1' },
  });
  const commenterReloginResp = buildCanvasApiResponse({
    data: { canvas: { scenes: [] }, diagnostics: [] },
    routing: null,
    meta: { slug: 'demo', title: 'Demo', projectDir: '/srv/secret/demo' },
    isPublicReview: true,
    session: { role: 'commenter', viewerAuthorId: 'anon-0123456789ab', visitorKey: 'vk-commenter-2' },
  });
  assert.deepEqual(commenterResp.runtime.capabilities, [...PUBLIC_COMMENTER_CAPABILITIES]);
  assert.equal(commenterResp.runtime.viewerAuthorId, 'anon-0123456789ab');
  assert.match(commenterResp.runtime.viewerScope ?? '', /^[0-9a-f]{16}$/);
  assert.notEqual(commenterResp.runtime.viewerScope, commenterReloginResp.runtime.viewerScope);
  assert.doesNotMatch(JSON.stringify(commenterResp), /vk-commenter-1/);
});
