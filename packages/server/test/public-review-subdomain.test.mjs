import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import {
  buildBoardProxyOrigin,
  flatBoardSubdomainLabel,
  flatServiceSubdomainLabel,
} from '@miyoo/schema/board-subdomain';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { start } from '../src/server.mjs';
import { proxyRuntime, rewriteSetCookie } from '../src/domains/proxy-snapshot/proxy.mjs';
import { parsePublicPort, resolveServerNetworkConfig } from '../src/domains/security-public/public-host.mjs';

function rawHttpRequest(port, { method = 'GET', path: reqPath = '/', headers = {}, body = null } = {}) {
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

test('[鉴权] resolveServerNetworkConfig 支持反向代理默认端口省略（:443 / :80）与单层扁平子域匹配', () => {
  const httpsNet = resolveServerNetworkConfig({}, {
    MIYOO_BASE_DOMAIN: 'canvas.example.com',
    MIYOO_PUBLIC_PROTOCOL: 'https',
    MIYOO_BIND_HOST: '0.0.0.0',
  });
  assert.equal(httpsNet.baseDomain, 'canvas.example.com');
  assert.equal(httpsNet.publicProtocol, 'https');
  assert.equal(httpsNet.bindHost, '0.0.0.0');
  assert.equal(httpsNet.useFlatSubdomains, true);

  const bound = httpsNet.bind(47631);
  assert.equal(bound.host, 'canvas.example.com');
  assert.equal(bound.origin, 'https://canvas.example.com');
  assert.equal(bound.matchHost('canvas.example.com').kind, 'main');
  assert.equal(bound.matchHost('canvas.example.com:443').kind, 'main');
  assert.equal(bound.matchHost('canvas.example.com:443').canonicalHost, 'canvas.example.com');
  assert.equal(bound.matchHost('CANVAS.EXAMPLE.COM:443').kind, 'invalid');
  assert.equal(bound.matchHost('canvas.example.com.').kind, 'invalid');
  assert.equal(bound.matchHost('canvas.example.com:47631').kind, 'invalid');
  assert.equal(bound.matchHost('canvas.example.com:80').kind, 'invalid');

  // 单层服务代理子域与画板隔离代理子域均匹配，多级子域与 www/docs 被拒绝
  const svcMatch = bound.matchHost('p--shop-web--demo.canvas.example.com');
  assert.equal(svcMatch.kind, 'flat-service');
  assert.equal(svcMatch.serviceId, 'shop-web');
  assert.equal(svcMatch.slug, 'demo');
  assert.equal(svcMatch.canonicalHost, 'p--shop-web--demo.canvas.example.com');
  assert.equal(bound.matchHost('p--shop-web--demo.canvas.example.com:443').canonicalHost, 'p--shop-web--demo.canvas.example.com');

  const boardLabel = flatBoardSubdomainLabel('shop-web', 'demo', 'home-vip');
  const boardMatch = bound.matchHost(`${boardLabel}.canvas.example.com`);
  assert.equal(boardMatch.kind, 'flat-board');
  assert.equal(boardMatch.label, boardLabel);

  assert.equal(bound.matchHost('www.canvas.example.com').kind, 'invalid');
  assert.equal(bound.matchHost('docs.canvas.example.com').kind, 'invalid');
  assert.equal(bound.matchHost('shop-web.demo.canvas.example.com').kind, 'invalid');
  assert.equal(bound.matchHost(`b--home.p--shop-web--demo.canvas.example.com`).kind, 'invalid');

  // HTTP 反向代理省略 :80
  const httpNet = resolveServerNetworkConfig({
    baseDomain: 'review.example.com',
    publicProtocol: 'http',
  });
  const httpBound = httpNet.bind(47631);
  assert.equal(httpBound.host, 'review.example.com');
  assert.equal(httpBound.origin, 'http://review.example.com');
  assert.equal(httpBound.matchHost('review.example.com').kind, 'main');
  assert.equal(httpBound.matchHost('review.example.com:80').kind, 'main');
  assert.equal(httpBound.matchHost('review.example.com:443').kind, 'invalid');
});

test('[鉴权] MIYOO_PUBLIC_PORT 与 --public-port：优先级与 1–65535 非法值校验', () => {
  // 环境变量生效
  const envNet = resolveServerNetworkConfig({}, {
    MIYOO_BASE_DOMAIN: 'canvas.example.com',
    MIYOO_PUBLIC_PROTOCOL: 'https',
    MIYOO_PUBLIC_PORT: '8443',
  });
  assert.equal(envNet.publicPort, 8443);
  assert.equal(envNet.bind(47631).origin, 'https://canvas.example.com:8443');

  // 显式参数（对应 CLI --public-port）优先于环境变量
  const optNet = resolveServerNetworkConfig({ publicPort: '9443' }, {
    MIYOO_BASE_DOMAIN: 'canvas.example.com',
    MIYOO_PUBLIC_PROTOCOL: 'https',
    MIYOO_PUBLIC_PORT: '8443',
  });
  assert.equal(optNet.publicPort, 9443);
  assert.equal(optNet.bind(47631).origin, 'https://canvas.example.com:9443');

  // 非法值拒绝
  for (const bad of ['0', '65536', '-1', 'abc', '3000.5', '']) {
    assert.throws(() => parsePublicPort(bad, '--public-port'), /--public-port 无效/);
  }
  assert.throws(
    () => resolveServerNetworkConfig({}, { MIYOO_PUBLIC_PORT: '70000' }),
    /MIYOO_PUBLIC_PORT 无效/,
  );

  // CLI 子进程非法 --public-port 明确报错退出
  const serverEntry = fileURLToPath(new URL('../src/server.mjs', import.meta.url));
  const res = spawnSync(process.execPath, [serverEntry, '--public-port', '99999'], { encoding: 'utf8' });
  assert.equal(res.status, 1);
  assert.match(res.stderr, /--public-port 无效/);
});

test('[鉴权] rewriteSetCookie 在 HTTPS 模式下自动补齐 Secure 且避免重复添加', () => {
  assert.equal(
    rewriteSetCookie('sid=abc; Path=/; HttpOnly', null, { secure: true }),
    'sid=abc; Path=/; HttpOnly; Secure',
  );
  assert.equal(
    rewriteSetCookie('sid=abc; Domain=staging.example.com; Path=/; HttpOnly', null, { secure: true }),
    'sid=abc; Path=/; HttpOnly; Secure',
  );
  assert.equal(
    rewriteSetCookie('sid=abc; Path=/; Secure; HttpOnly', null, { secure: true }),
    'sid=abc; Path=/; Secure; HttpOnly',
  );
  assert.equal(
    rewriteSetCookie('sid=abc; Path=/; secure; HttpOnly', null, { secure: true }),
    'sid=abc; Path=/; secure; HttpOnly',
  );
  assert.equal(
    rewriteSetCookie('sid=abc; Path=/; HttpOnly', null, { secure: false }),
    'sid=abc; Path=/; HttpOnly',
  );
});

test('[隔离] 公网 HTTPS 基域 + 单层扁平子域代理端到端：服务级 p--、画板隔离 b--<hash12> 与 Set-Cookie Secure', async t => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'miyoo-flat-sub-'));
  t.after(() => rm(tmp, { recursive: true, force: true }));

  const projectDir = path.join(tmp, 'demo-proj');
  const descDir = path.join(projectDir, 'canvas');
  const profileDir = path.join(tmp, 'profile');
  const miyooHome = path.join(tmp, 'home');
  await mkdir(descDir, { recursive: true });
  await mkdir(profileDir, { recursive: true });

  const upstream = http.createServer((req, res) => {
    res.writeHead(200, {
      'Content-Type': 'text/html; charset=utf-8',
      'Set-Cookie': ['sid=v1; Domain=127.0.0.1; Path=/; HttpOnly', 'csrf=v2; Path=/; Secure'],
    });
    res.end(`<!doctype html><html><head></head><body>UPSTREAM:${req.url}:${req.headers.origin ?? ''}</body></html>`);
  });
  await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => upstream.close(resolve)));
  const upstreamOrigin = `http://127.0.0.1:${upstream.address().port}`;

  await writeFile(path.join(descDir, 'canvas.json'), JSON.stringify({
    schema: 'miyoo/0',
    title: 'Flat Demo',
    scenes: [
      { id: 'home', title: 'Home', source: { kind: 'url', service: 'shop-web', path: '/home' } },
      { id: 'home-vip', title: 'VIP', source: { kind: 'url', service: 'shop-web', path: '/vip' }, data: { identity: 'vip' } },
    ],
  }, null, 2));
  await writeFile(path.join(profileDir, 'profile.json'), JSON.stringify({
    schema: 'miyoo/0',
    id: 'demo-proj',
    slug: 'demo',
    services: [{ id: 'shop-web', origin: upstreamOrigin }],
  }, null, 2));

  const app = await start({
    project: projectDir,
    profile: profileDir,
    port: 0,
    lock: false,
    miyooHome,
    baseDomain: 'canvas.example.com',
    publicProtocol: 'https',
  });
  t.after(() => app.close());

  assert.equal(app.origin, 'https://canvas.example.com');

  // 1) 主画布省略 :443 或显式 :443 均合法，/api/canvas 下发单层扁平 proxyOrigin
  const canvasRes = await rawHttpRequest(app.port, {
    path: '/demo/api/canvas',
    headers: { Host: 'canvas.example.com' },
  });
  assert.equal(canvasRes.status, 200);
  const canvasData = JSON.parse(canvasRes.body);
  const serviceLabel = flatServiceSubdomainLabel('shop-web', 'demo');
  assert.equal(canvasData.runtime.services[0].proxyOrigin, `https://${serviceLabel}.canvas.example.com`);
  assert.equal(canvasData.runtime.services[0].shareCookies, false);

  const canvasRes443 = await rawHttpRequest(app.port, {
    path: '/demo/api/canvas',
    headers: { Host: 'canvas.example.com:443' },
  });
  assert.equal(canvasRes443.status, 200);

  // 2) 服务级单层代理 p--shop-web--demo.canvas.example.com 正常转发并补齐 Secure + 剥离 Domain（Host-only）
  const svcRes = await rawHttpRequest(app.port, {
    path: '/home',
    headers: { Host: `${serviceLabel}.canvas.example.com` },
  });
  assert.equal(svcRes.status, 200);
  assert.match(svcRes.body, /UPSTREAM:\/home/);
  assert.match(svcRes.body, /data-miyoo-canvas-origin="https:\/\/canvas\.example\.com"/);
  assert.deepEqual(svcRes.headers['set-cookie'], [
    'sid=v1; Path=/; HttpOnly; Secure',
    'csrf=v2; Path=/; Secure',
  ]);

  // 3) 画板隔离单层代理 b--<hash12>.canvas.example.com 通过内存 Map O(1) 路由并强制 Host-only + Secure
  const boardOrigin = buildBoardProxyOrigin(`https://${serviceLabel}.canvas.example.com`, 'home-vip');
  const boardHost = new URL(boardOrigin).host;
  assert.match(boardHost, /^b--[0-9a-f]{12}\.canvas\.example\.com$/);
  const boardRes = await rawHttpRequest(app.port, {
    path: '/vip',
    headers: { Host: boardHost },
  });
  assert.equal(boardRes.status, 200);
  assert.match(boardRes.body, /UPSTREAM:\/vip/);
  assert.deepEqual(boardRes.headers['set-cookie'], [
    'sid=v1; Path=/; HttpOnly; Secure',
    'csrf=v2; Path=/; Secure',
  ]);

  // 4) 主 HTML CSP frame-src 包含服务级和画板隔离级单层 https 来源
  const htmlRes = await rawHttpRequest(app.port, {
    path: '/demo/',
    headers: { Host: 'canvas.example.com' },
  });
  assert.equal(htmlRes.status, 200);
  assert.match(htmlRes.headers['content-security-policy'], new RegExp(`https://${serviceLabel}\\.canvas\\.example\\.com:443`));
  assert.match(htmlRes.headers['content-security-policy'], new RegExp(`https://${boardHost.replaceAll('.', '\\.')}:443`));

  // 5) 多级子域与 www/docs 被拒绝 421
  const badRes = await rawHttpRequest(app.port, {
    path: '/home',
    headers: { Host: 'shop-web.demo.canvas.example.com' },
  });
  assert.equal(badRes.status, 421);
});

test('[鉴权] proxyRuntime 单层扁平模式默认不共享跨子域 Cookie', () => {
  const routing = proxyRuntime(
    { id: 'demo', slug: 'demo', services: [{ id: 'web', origin: 'http://127.0.0.1:3000' }] },
    'canvas.example.com',
    [],
    'demo',
    { publicProtocol: 'https', flatSubdomains: true },
  );
  assert.equal(routing.canvasOrigin, 'https://canvas.example.com');
  assert.equal(routing.projectCookieDomain, null);
  const svc = routing.services.get('p--web--demo.canvas.example.com');
  assert.ok(svc);
  assert.equal(svc.proxyOrigin, 'https://p--web--demo.canvas.example.com');
  assert.equal(svc.cookieDomain, null);
  assert.equal(svc.secureCookie, true);
});
