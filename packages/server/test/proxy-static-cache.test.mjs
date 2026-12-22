import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtemp, cp, writeFile, mkdir, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { gzipSync, gunzipSync } from 'node:zlib';
import { SCHEMA_VERSION } from '@miyoo/schema';
import { start } from '../src/server.mjs';
import { isStaticCacheablePath, mergeVaryHeader, proxyRequest } from '../src/proxy.mjs';

const example = fileURLToPath(new URL('./fixtures/schema-v0/canvas/', import.meta.url));

async function createProxyFixture(t, handler) {
  const upstream = http.createServer(handler);
  await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve));
  const origin = 'http://127.0.0.1:' + upstream.address().port;
  const base = await mkdtemp(path.join(os.tmpdir(), 'miyoo-proxy-cache-'));
  const project = path.join(base, 'project');
  const desc = path.join(project, 'canvas');
  const profileDir = path.join(base, 'profile');
  await Promise.all([cp(example, desc, { recursive: true }), mkdir(profileDir, { recursive: true })]);
  const service = { id: 'shop-web', origin, proxy: true };
  const profile = { schema: SCHEMA_VERSION, id: 'demo', services: [service] };
  const writeProfile = () => writeFile(path.join(profileDir, 'profile.json'), JSON.stringify(profile));
  await writeProfile();
  const prevHome = process.env.MIYOO_HOME;
  process.env.MIYOO_HOME = path.join(base, 'home');
  const app = await start({ project, profile: profileDir, port: 0 });
  t.after(async () => {
    if (prevHome === undefined) delete process.env.MIYOO_HOME;
    else process.env.MIYOO_HOME = prevHome;
    app.server.closeAllConnections();
    upstream.closeAllConnections();
    await Promise.all([app.close(), new Promise(resolve => upstream.close(resolve))]);
    await rm(base, { recursive: true, force: true });
  });
  const canvasHost = new URL(app.origin).host;
  const host = `shop-web.${app.slug}.${canvasHost}`;
  const req = (reqPath, { method = 'GET', headers = {} } = {}) => new Promise((resolve, reject) => {
    const r = http.request({
      host: '127.0.0.1',
      port: app.server.address().port,
      path: reqPath,
      method,
      headers: { Host: host, ...headers },
    }, res => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
    });
    r.on('error', reject);
    r.end();
  });
  return { app, desc, service, profile, writeProfile, host, req };
}

test('[代理] proxy：静态 JS/字体/图片透传压缩与条件缓存，304 显式返回 no-cache 与 Vary（#198）', async t => {
  const seen = new Map();
  const jsPayload = 'console.log("miyoo-bundle");'.repeat(40);
  const jsGzip = gzipSync(jsPayload);
  const f = await createProxyFixture(t, (req, res) => {
    seen.set(req.url, { ...req.headers });
    if (req.url === '/assets/app.js') {
      if (req.headers['if-none-match'] === '"js-v1"') {
        return res.writeHead(304, {
          ETag: '"js-v1"',
          'Last-Modified': 'Mon, 01 Jan 2026 00:00:00 GMT',
          Vary: 'Accept-Encoding',
        }).end();
      }
      return res.writeHead(200, {
        'Content-Type': 'text/javascript; charset=utf-8',
        'Content-Encoding': 'gzip',
        'Cache-Control': 'public, max-age=31536000',
        ETag: '"js-v1"',
        'Last-Modified': 'Mon, 01 Jan 2026 00:00:00 GMT',
        Vary: 'Origin',
      }).end(jsGzip);
    }
    if (req.url === '/fonts/inter.woff2') {
      return res.writeHead(200, {
        'Content-Type': 'font/woff2',
        ETag: '"font-v1"',
      }).end(Buffer.from('woff2-bytes'));
    }
    if (req.url === '/img/logo.png') {
      return res.writeHead(200, {
        'Content-Type': 'image/png',
        ETag: '"png-v1"',
      }).end(Buffer.from('png-bytes'));
    }
    res.writeHead(404).end();
  });

  const js200 = await f.req('/assets/app.js', { headers: { 'Accept-Encoding': 'gzip, deflate, br' } });
  assert.equal(seen.get('/assets/app.js')['accept-encoding'], 'gzip, deflate, br');
  assert.equal(js200.status, 200);
  assert.equal(js200.headers['content-encoding'], 'gzip');
  assert.equal(js200.headers['cache-control'], 'no-cache');
  assert.equal(js200.headers.etag, '"js-v1"');
  assert.equal(js200.headers['last-modified'], 'Mon, 01 Jan 2026 00:00:00 GMT');
  assert.equal(js200.headers.vary, 'Origin, Accept-Encoding, Cookie');
  assert.equal(gunzipSync(js200.body).toString('utf8'), jsPayload);

  const js304 = await f.req('/assets/app.js', {
    headers: { 'Accept-Encoding': 'gzip, deflate, br', 'If-None-Match': '"js-v1"' },
  });
  assert.equal(seen.get('/assets/app.js')['if-none-match'], '"js-v1"');
  assert.equal(js304.status, 304);
  assert.equal(js304.headers['cache-control'], 'no-cache');
  assert.equal(js304.headers.etag, '"js-v1"');
  assert.equal(js304.headers.vary, 'Accept-Encoding, Cookie');

  const font = await f.req('/fonts/inter.woff2', { headers: { 'Accept-Encoding': 'br, gzip' } });
  assert.equal(seen.get('/fonts/inter.woff2')['accept-encoding'], 'br, gzip');
  assert.equal(font.headers['cache-control'], 'no-cache');
  assert.equal(font.headers.etag, '"font-v1"');
  assert.equal(font.headers.vary, 'Accept-Encoding, Cookie');

  const img = await f.req('/img/logo.png', { headers: { 'Accept-Encoding': 'gzip' } });
  assert.equal(img.headers['cache-control'], 'no-cache');
  assert.equal(img.headers.etag, '"png-v1"');
  assert.equal(img.headers.vary, 'Accept-Encoding, Cookie');
});

test('[代理] proxy：HMR、HTML、JSON API 与开启安全区改写的 CSS 保持 no-store 与 identity（#198）', async t => {
  const seen = new Map();
  const f = await createProxyFixture(t, (req, res) => {
    seen.set(req.url, { ...req.headers });
    if (req.url === '/index.html') {
      return res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', ETag: '"h1"' }).end('<html><body>hi</body></html>');
    }
    if (req.url === '/api/items' || req.url === '/data.json') {
      return res.writeHead(200, { 'Content-Type': 'application/json', ETag: '"j1"' }).end('{"ok":true}');
    }
    if (req.url === '/assets/style.css') {
      return res.writeHead(200, {
        'Content-Type': 'text/css; charset=utf-8',
        ETag: '"c1"',
        'Last-Modified': 'Mon, 01 Jan 2026 00:00:00 GMT',
      }).end('.box{padding-top:env(safe-area-inset-top)}');
    }
    res.writeHead(200, { 'Content-Type': 'text/javascript', ETag: '"hmr1"' }).end('/* hmr */');
  });

  const condHeaders = {
    'Accept-Encoding': 'gzip, deflate, br',
    'If-None-Match': '"v0"',
    'If-Modified-Since': 'Mon, 01 Jan 2026 00:00:00 GMT',
  };

  for (const hmrPath of ['/main.1234.hot-update.js', '/@vite/client', '/__webpack_hmr']) {
    const res = await f.req(hmrPath, { headers: condHeaders });
    assert.equal(seen.get(hmrPath)['accept-encoding'], 'identity', `${hmrPath} 必须强制 identity`);
    assert.equal(seen.get(hmrPath)['if-none-match'], undefined, `${hmrPath} 必须剥离 If-None-Match`);
    assert.equal(res.headers['cache-control'], 'no-store');
    assert.equal(res.headers.etag, undefined);
  }

  for (const nonCachePath of ['/index.html', '/api/items', '/data.json']) {
    const res = await f.req(nonCachePath, { headers: condHeaders });
    assert.equal(seen.get(nonCachePath)['accept-encoding'], 'identity', `${nonCachePath} 必须强制 identity`);
    assert.equal(seen.get(nonCachePath)['if-none-match'], undefined);
    assert.equal(res.headers['cache-control'], 'no-store');
    assert.equal(res.headers.etag, undefined);
  }

  // 开启 safeAreaRewrite 时，CSS 必须走缓冲改写且保持 no-store、剥离条件头与 ETag。
  const cssRewritten = await f.req('/assets/style.css', { headers: condHeaders });
  assert.equal(seen.get('/assets/style.css')['accept-encoding'], 'identity');
  assert.equal(seen.get('/assets/style.css')['if-none-match'], undefined);
  assert.equal(cssRewritten.headers['cache-control'], 'no-store');
  assert.equal(cssRewritten.headers.etag, undefined);
  assert.match(cssRewritten.body.toString('utf8'), /var\(--miyoo-safe-top, 0px\)/);

  // 关闭 safeAreaRewrite 后，CSS 不再改写，可走条件缓存与压缩透传。
  f.service.safeAreaRewrite = false;
  await f.writeProfile();
  const cssCached = await f.req('/assets/style.css', { headers: condHeaders });
  assert.equal(seen.get('/assets/style.css')['accept-encoding'], 'gzip, deflate, br');
  assert.equal(seen.get('/assets/style.css')['if-none-match'], '"v0"');
  assert.equal(cssCached.headers['cache-control'], 'no-cache');
  assert.equal(cssCached.headers.etag, '"c1"');
  assert.equal(cssCached.headers.vary, 'Accept-Encoding, Cookie');
  assert.match(cssCached.body.toString('utf8'), /env\(safe-area-inset-top\)/);
});

test('[代理] proxy：命中 Mock 规则的静态资源禁用缓存透传并保持 no-store（#198）', async t => {
  const seen = [];
  const upstream = http.createServer((req, res) => {
    seen.push({ url: req.url, headers: { ...req.headers } });
    res.writeHead(200, { 'Content-Type': 'text/javascript', ETag: '"m1"' }).end('window.__ok=1;');
  });
  await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => upstream.close(resolve)));
  const upstreamOrigin = 'http://127.0.0.1:' + upstream.address().port;

  const service = {
    id: 'shop-web',
    origin: upstreamOrigin,
    proxyOrigin: 'http://shop-web.demo.localhost:47631',
    safeAreaRewrite: false,
  };
  const runtime = { canvasOrigin: 'http://localhost:47631', policy: {} };
  const mockProfile = {
    id: 'mock-slow',
    rules: [{
      id: 'rule-js',
      enabled: true,
      match: { method: 'GET', path: '/assets/mocked.js' },
      mode: 'fault',
      fault: 'delay',
      delayMs: 5,
    }],
  };

  const proxyServer = http.createServer((req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    proxyRequest(req, res, service, runtime, { mockProfile, boardId: 'b1' });
  });
  await new Promise(resolve => proxyServer.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => proxyServer.close(resolve)));

  const res = await new Promise((resolve, reject) => {
    const r = http.request({
      host: '127.0.0.1',
      port: proxyServer.address().port,
      path: '/assets/mocked.js',
      headers: { 'Accept-Encoding': 'gzip, br', 'If-None-Match': '"m1"' },
    }, response => {
      const chunks = [];
      response.on('data', c => chunks.push(c));
      response.on('end', () => resolve({ status: response.statusCode, headers: response.headers, body: Buffer.concat(chunks) }));
    });
    r.on('error', reject);
    r.end();
  });

  assert.equal(res.status, 200);
  assert.equal(seen[0].headers['accept-encoding'], 'identity');
  assert.equal(seen[0].headers['if-none-match'], undefined);
  assert.equal(res.headers['cache-control'], 'no-store');
  assert.equal(res.headers.etag, undefined);
  assert.ok(res.headers['x-miyoo-mock']);
});

test('[代理] static-upstream：静态上游返回 no-cache/ETag/Vary 与 304，HTML 与改写 CSS 保持 no-store（#198）', async t => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'miyoo-static-cache-'));
  t.after(() => rm(tmp, { recursive: true, force: true }));
  await mkdir(path.join(tmp, 'assets'), { recursive: true });
  await writeFile(path.join(tmp, 'index.html'), '<!doctype html><html><body>hi</body></html>');
  await writeFile(path.join(tmp, 'assets', 'app.js'), 'console.log("static-ok");');
  await writeFile(path.join(tmp, 'assets', 'style.css'), '.a{padding-top:env(safe-area-inset-top)}');

  const service = {
    id: 'static-app',
    upstreamType: 'static',
    staticRoot: tmp,
    proxyOrigin: 'http://static-app.demo.localhost:47631',
    safeAreaRewrite: true,
  };
  const runtime = { canvasOrigin: 'http://localhost:47631', policy: {} };
  const server = http.createServer((req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    proxyRequest(req, res, service, runtime, { isPc: false });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));

  const req = (reqPath, headers = {}) => new Promise((resolve, reject) => {
    const r = http.request({
      host: '127.0.0.1',
      port: server.address().port,
      path: reqPath,
      headers,
    }, res => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
    });
    r.on('error', reject);
    r.end();
  });

  const js200 = await req('/assets/app.js');
  assert.equal(js200.status, 200);
  assert.equal(js200.headers['cache-control'], 'no-cache');
  assert.ok(js200.headers.etag);
  assert.ok(js200.headers['last-modified']);
  assert.equal(js200.headers.vary, 'Accept-Encoding, Cookie');

  const js304 = await req('/assets/app.js', { 'If-None-Match': js200.headers.etag });
  assert.equal(js304.status, 304);
  assert.equal(js304.headers['cache-control'], 'no-cache');
  assert.equal(js304.headers.vary, 'Accept-Encoding, Cookie');

  const html = await req('/index.html');
  assert.equal(html.headers['cache-control'], 'no-store');
  assert.equal(html.headers.etag, undefined);

  const css = await req('/assets/style.css');
  assert.equal(css.headers['cache-control'], 'no-store');
  assert.equal(css.headers.etag, undefined);
  assert.match(css.body.toString('utf8'), /var\(--miyoo-safe-top, 0px\)/);

  // 辅助函数边界验证
  assert.equal(isStaticCacheablePath('/a.js'), true);
  assert.equal(isStaticCacheablePath('/a.hot-update.js'), false);
  assert.equal(isStaticCacheablePath('/a.css', { rewriteCss: true }), false);
  assert.equal(isStaticCacheablePath('/a.css', { rewriteCss: false }), true);
  assert.equal(mergeVaryHeader('*'), '*');
});
