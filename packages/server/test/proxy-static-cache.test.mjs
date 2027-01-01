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
import {
  createSafeAreaCssCache,
  isHashedImmutableStaticPath,
  isStaticCacheablePath,
  mergeVaryHeader,
  proxyRequest,
} from '../src/domains/proxy-snapshot/proxy.mjs';
import { createTrafficRecorder } from '../src/domains/surfaces/mock-engine.mjs';
import { staticCacheControlFor } from '../src/domains/proxy-snapshot/static-upstream.mjs';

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

test('[代理] proxy：静态资源分级缓存 → 普通资源协商缓存，哈希产物长缓存去 Cookie（#198、#210）', async t => {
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
    if (req.url === '/assets/app.a1b2c3d4.js' || req.url === '/assets/index-B3k9x2Lm.js') {
      return res.writeHead(200, {
        'Content-Type': 'text/javascript; charset=utf-8',
        ETag: '"hash-v1"',
      }).end('console.log("immutable");');
    }
    if (req.url === '/assets/user.a1b2c3d4.js') {
      return res.writeHead(200, {
        'Content-Type': 'text/javascript; charset=utf-8',
        ETag: '"user-v1"',
        Vary: 'Cookie',
      }).end('console.log("per-user");');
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
  assert.equal(js200.headers['cache-control'], 'private, no-cache');
  assert.equal(js200.headers.etag, '"js-v1"');
  assert.equal(js200.headers['last-modified'], 'Mon, 01 Jan 2026 00:00:00 GMT');
  assert.equal(js200.headers.vary, 'Origin, Accept-Encoding, Cookie');
  assert.equal(gunzipSync(js200.body).toString('utf8'), jsPayload);

  const js304 = await f.req('/assets/app.js', {
    headers: { 'Accept-Encoding': 'gzip, deflate, br', 'If-None-Match': '"js-v1"' },
  });
  assert.equal(seen.get('/assets/app.js')['if-none-match'], '"js-v1"');
  assert.equal(js304.status, 304);
  assert.equal(js304.headers['cache-control'], 'private, no-cache');
  assert.equal(js304.headers.etag, '"js-v1"');
  assert.equal(js304.headers.vary, 'Accept-Encoding, Cookie');

  for (const hashedPath of ['/assets/app.a1b2c3d4.js', '/assets/index-B3k9x2Lm.js']) {
    const hashed = await f.req(hashedPath, { headers: { 'Accept-Encoding': 'gzip' } });
    assert.equal(hashed.status, 200);
    assert.equal(hashed.headers['cache-control'], 'private, max-age=31536000, immutable');
    assert.equal(hashed.headers.vary, 'Accept-Encoding');
  }

  const perUser = await f.req('/assets/user.a1b2c3d4.js', { headers: { 'Accept-Encoding': 'gzip' } });
  assert.equal(perUser.headers['cache-control'], 'private, no-cache', '上游声明 Vary: Cookie 的哈希路径不得长缓存');
  assert.equal(perUser.headers.vary, 'Cookie, Accept-Encoding');

  const font = await f.req('/fonts/inter.woff2', { headers: { 'Accept-Encoding': 'br, gzip' } });
  assert.equal(seen.get('/fonts/inter.woff2')['accept-encoding'], 'br, gzip');
  assert.equal(font.headers['cache-control'], 'private, no-cache');
  assert.equal(font.headers.etag, '"font-v1"');
  assert.equal(font.headers.vary, 'Accept-Encoding, Cookie');

  const img = await f.req('/img/logo.png', { headers: { 'Accept-Encoding': 'gzip' } });
  assert.equal(img.headers['cache-control'], 'private, no-cache');
  assert.equal(img.headers.etag, '"png-v1"');
  assert.equal(img.headers.vary, 'Accept-Encoding, Cookie');

  assert.equal(isHashedImmutableStaticPath('/assets/app.a1b2c3d4.js'), true);
  assert.equal(isHashedImmutableStaticPath('/assets/index-B3k9x2Lm.js'), true);
  assert.equal(isHashedImmutableStaticPath('/assets/my-component.js'), false);
  // 纯数字日期戳、普通驼峰词、非 8 位的 Vite 风格段不得误判为内容哈希
  for (const loose of ['/assets/style-20240101.css', '/assets/report.12345678.js', '/assets/chunk-Components2.js', '/assets/chunk-Vendor2Components.js']) {
    assert.equal(isHashedImmutableStaticPath(loose), false, loose);
  }
  assert.equal(staticCacheControlFor('/assets/app.a1b2c3d4.js'), 'private, max-age=31536000, immutable');
  assert.equal(staticCacheControlFor('/assets/app.a1b2c3d4.js', 'Accept-Encoding'), 'private, max-age=31536000, immutable');
  assert.equal(staticCacheControlFor('/assets/app.a1b2c3d4.js', 'Origin, Cookie'), 'private, no-cache', '上游自带 Vary: Cookie 时不得长缓存');
  assert.equal(staticCacheControlFor('/assets/app.a1b2c3d4.js', '*'), 'private, no-cache');
  assert.equal(staticCacheControlFor('/assets/app.js'), 'private, no-cache');
  assert.equal(isHashedImmutableStaticPath('/main.12345678.hot-update.js'), false);
});

test('[代理] proxy：HMR、HTML、JSON API 保持 no-store；安全区改写 CSS 生成 -sa ETag 与 304 且不向上游发条件头（#198）', async t => {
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

  // 开启 safeAreaRewrite 时，CSS 向上游仍剥离条件头，但代理侧生成 -sa ETag 并支持 304
  const cssRewritten = await f.req('/assets/style.css', { headers: condHeaders });
  assert.equal(seen.get('/assets/style.css')['accept-encoding'], 'identity');
  assert.equal(seen.get('/assets/style.css')['if-none-match'], undefined);
  assert.equal(cssRewritten.status, 200);
  assert.equal(cssRewritten.headers['cache-control'], 'private, no-cache');
  assert.equal(cssRewritten.headers.vary, 'Accept-Encoding, Cookie');
  assert.match(cssRewritten.headers.etag ?? '', /^W\/"[0-9a-f]{16}-sa"$/);
  assert.match(cssRewritten.body.toString('utf8'), /var\(--miyoo-safe-top, 0px\)/);

  const css304 = await f.req('/assets/style.css', {
    headers: { 'If-None-Match': cssRewritten.headers.etag },
  });
  assert.equal(seen.get('/assets/style.css')['if-none-match'], undefined);
  assert.equal(css304.status, 304);
  assert.equal(css304.headers['cache-control'], 'private, no-cache');
  assert.equal(css304.headers.etag, cssRewritten.headers.etag);
  assert.equal(css304.headers.vary, 'Accept-Encoding, Cookie');

  // 关闭 safeAreaRewrite 后，CSS 不再改写，透传上游 ETag 与条件头
  f.service.safeAreaRewrite = false;
  await f.writeProfile();
  const cssCached = await f.req('/assets/style.css', { headers: condHeaders });
  assert.equal(seen.get('/assets/style.css')['accept-encoding'], 'gzip, deflate, br');
  assert.equal(seen.get('/assets/style.css')['if-none-match'], '"v0"');
  assert.equal(cssCached.headers['cache-control'], 'private, no-cache');
  assert.equal(cssCached.headers.etag, '"c1"');
  assert.equal(cssCached.headers.vary, 'Accept-Encoding, Cookie');
  assert.match(cssCached.body.toString('utf8'), /env\(safe-area-inset-top\)/);
});

test('[代理] proxy：安全区改写 CSS 不同 safeArea 参数不串缓存与 ETag，且 LRU 严格受限于 64 项（#198）', async t => {
  const seenHeaders = [];
  const upstream = http.createServer((req, res) => {
    seenHeaders.push({ ...req.headers });
    if (req.url === '/assets/set-cookie.css') {
      return res.writeHead(200, {
        'Content-Type': 'text/css; charset=utf-8',
        ETag: '"sc1"',
        'Set-Cookie': 'sid=abc; Path=/',
      }).end('.a{padding-top:env(safe-area-inset-top)}');
    }
    res.writeHead(200, { 'Content-Type': 'text/css; charset=utf-8', ETag: '"same-css"' })
      .end('.box{padding-top:env(safe-area-inset-top);padding-bottom:env(safe-area-inset-bottom)}');
  });
  await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => upstream.close(resolve)));

  const service = {
    id: 'shop-web',
    origin: 'http://127.0.0.1:' + upstream.address().port,
    proxyOrigin: 'http://shop-web.demo.localhost:47631',
    safeAreaRewrite: true,
  };
  const cssCache = createSafeAreaCssCache({ maxEntries: 64 });
  const runtime = { canvasOrigin: 'http://localhost:47631', policy: {}, cssCache };
  let activeSafeArea = { top: 47, right: 0, bottom: 34, left: 0 };

  const proxyServer = http.createServer((req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    proxyRequest(req, res, service, runtime, { isPc: false, safeArea: activeSafeArea, cssCache });
  });
  await new Promise(resolve => proxyServer.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => proxyServer.close(resolve)));

  const req = (reqPath, headers = {}) => new Promise((resolve, reject) => {
    const r = http.request({ host: '127.0.0.1', port: proxyServer.address().port, path: reqPath, headers }, res => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
    });
    r.on('error', reject);
    r.end();
  });

  const iphone = await req('/assets/app.css');
  assert.equal(iphone.status, 200);
  assert.match(iphone.headers.etag ?? '', /^W\/"[0-9a-f]{16}-sa"$/);

  // 同设备安全区发送 If-None-Match 直接 304，且上游未收到 If-None-Match
  const iphone304 = await req('/assets/app.css', { 'If-None-Match': iphone.headers.etag });
  assert.equal(iphone304.status, 304);
  assert.equal(seenHeaders.at(-1)['if-none-match'], undefined);

  // 切换不同 safeArea 参数携带前一台设备的 ETag，绝不串缓存（返 200 且新 ETag 不同）
  activeSafeArea = { top: 24, right: 0, bottom: 0, left: 0 };
  const android = await req('/assets/app.css', { 'If-None-Match': iphone.headers.etag });
  assert.equal(android.status, 200);
  assert.match(android.headers.etag ?? '', /^W\/"[0-9a-f]{16}-sa"$/);
  assert.notEqual(android.headers.etag, iphone.headers.etag);

  // 带 Set-Cookie 的 CSS 严格回退 no-store，不设 ETag
  const withCookie = await req('/assets/set-cookie.css');
  assert.equal(withCookie.status, 200);
  assert.equal(withCookie.headers['cache-control'], 'no-store');
  assert.equal(withCookie.headers.etag, undefined);

  // LRU 容量上限 64 项验证
  const smallLru = createSafeAreaCssCache({ maxEntries: 64 });
  for (let i = 0; i < 80; i++) smallLru.set(`k-${i}`, { body: `b-${i}`, etag: `W/"${i}-sa"` });
  assert.equal(smallLru.size(), 64);
  assert.equal(smallLru.get('k-0'), null);
  assert.ok(smallLru.get('k-79'));
});

test('[代理] proxy：无 ETag 开发服补弱 ETag 并支持 304；>16KB 未压缩静态文本动态 gzip 且 206/小文件跳过（#198）', async t => {
  const bigJs = 'export const msg = "miyoo-perf-bundle-line";\n'.repeat(600); // > 24KB
  const smallJs = 'export const small = 1;\n';
  const bigMap = JSON.stringify({ version: 3, sources: ['app.js'], mappings: 'AAAA;'.repeat(5000) });
  let devVersion = 1;
  const seenInm = [];

  const upstream = http.createServer((req, res) => {
    seenInm.push({ url: req.url, inm: req.headers['if-none-match'] });
    if (req.url === '/assets/no-etag.js') {
      const body = `window.__ver=${devVersion};`;
      return res.writeHead(200, { 'Content-Type': 'text/javascript; charset=utf-8' }).end(body);
    }
    if (req.url === '/assets/big.js') {
      if (req.headers['if-none-match'] === '"big-v1"') {
        return res.writeHead(304, { ETag: '"big-v1"' }).end();
      }
      return res.writeHead(200, {
        'Content-Type': 'text/javascript; charset=utf-8',
        'Content-Length': String(Buffer.byteLength(bigJs)),
        'Accept-Ranges': 'bytes',
        ETag: '"big-v1"',
      }).end(bigJs);
    }
    if (req.url === '/assets/big-chunked.js') {
      res.writeHead(200, { 'Content-Type': 'text/javascript; charset=utf-8', ETag: '"chunk-v1"' });
      res.write(bigJs.slice(0, 10000));
      res.end(bigJs.slice(10000));
      return;
    }
    if (req.url === '/assets/small.js') {
      return res.writeHead(200, {
        'Content-Type': 'text/javascript; charset=utf-8',
        'Content-Length': String(Buffer.byteLength(smallJs)),
        ETag: '"small-v1"',
      }).end(smallJs);
    }
    if (req.url === '/assets/range.js') {
      return res.writeHead(206, {
        'Content-Type': 'text/javascript; charset=utf-8',
        'Content-Range': `bytes 0-${bigJs.length - 1}/${bigJs.length}`,
        'Accept-Ranges': 'bytes',
        'Content-Length': String(Buffer.byteLength(bigJs)),
        ETag: '"range-v1"',
      }).end(bigJs);
    }
    if (req.url === '/assets/app.js.map') {
      return res.writeHead(200, {
        'Content-Type': 'application/json; charset=utf-8',
        'Content-Length': String(Buffer.byteLength(bigMap)),
        ETag: '"map-v1"',
      }).end(bigMap);
    }
    res.writeHead(404).end();
  });
  await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => upstream.close(resolve)));

  const service = {
    id: 'dev-web',
    origin: 'http://127.0.0.1:' + upstream.address().port,
    proxyOrigin: 'http://dev-web.demo.localhost:47631',
    safeAreaRewrite: false,
  };
  const runtime = { canvasOrigin: 'http://localhost:47631', policy: {} };
  const traffic = createTrafficRecorder();

  const proxyServer = http.createServer((req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    proxyRequest(req, res, service, runtime, { boardId: 'b1', trafficBoardId: 'b1', traffic });
  });
  await new Promise(resolve => proxyServer.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => proxyServer.close(resolve)));

  const req = (reqPath, { method = 'GET', headers = {} } = {}) => new Promise((resolve, reject) => {
    const r = http.request({ host: '127.0.0.1', port: proxyServer.address().port, path: reqPath, method, headers }, res => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
    });
    r.on('error', reject);
    r.end();
  });

  // 1) 无 ETag 开发服补弱 ETag 并支持 304；内容变更后重新返回 200 与新 ETag
  const noEtag1 = await req('/assets/no-etag.js');
  assert.equal(noEtag1.status, 200);
  assert.equal(noEtag1.headers['cache-control'], 'private, no-cache');
  assert.match(noEtag1.headers.etag ?? '', /^W\/"[0-9a-f]{16}"$/);
  const noEtag304 = await req('/assets/no-etag.js', { headers: { 'If-None-Match': noEtag1.headers.etag } });
  assert.equal(noEtag304.status, 304);
  assert.equal(noEtag304.headers.etag, noEtag1.headers.etag);
  devVersion = 2;
  const noEtag2 = await req('/assets/no-etag.js', { headers: { 'If-None-Match': noEtag1.headers.etag } });
  assert.equal(noEtag2.status, 200);
  assert.notEqual(noEtag2.headers.etag, noEtag1.headers.etag);

  // 2) >16KB 未压缩静态 JS 动态 gzip：删 Content-Length/Accept-Ranges，ETag 拼 -gz，支持带 -gz 重验 304
  const bigRes = await req('/assets/big.js', { headers: { 'Accept-Encoding': 'gzip, deflate' } });
  assert.equal(bigRes.status, 200);
  assert.equal(bigRes.headers['content-encoding'], 'gzip');
  assert.equal(bigRes.headers['content-length'], undefined);
  assert.equal(bigRes.headers['accept-ranges'], undefined);
  assert.equal(bigRes.headers.etag, '"big-v1-gz"');
  assert.equal(bigRes.headers.vary, 'Accept-Encoding, Cookie');
  assert.equal(gunzipSync(bigRes.body).toString('utf8'), bigJs);

  const big304 = await req('/assets/big.js', {
    headers: { 'Accept-Encoding': 'gzip', 'If-None-Match': '"big-v1-gz"' },
  });
  assert.equal(big304.status, 304);
  assert.equal(seenInm.at(-1).inm, '"big-v1"');
  assert.equal(big304.headers.etag, '"big-v1-gz"');

  // chunked 无 Content-Length 且 >16KB 同样动态 gzip
  const chunkedBig = await req('/assets/big-chunked.js', { headers: { 'Accept-Encoding': 'gzip' } });
  assert.equal(chunkedBig.status, 200);
  assert.equal(chunkedBig.headers['content-encoding'], 'gzip');
  assert.equal(chunkedBig.headers.etag, '"chunk-v1-gz"');
  assert.equal(gunzipSync(chunkedBig.body).toString('utf8'), bigJs);

  // 3) 小文件（<=16KB）、HEAD 与 206 Range 均不压缩
  const smallRes = await req('/assets/small.js', { headers: { 'Accept-Encoding': 'gzip' } });
  assert.equal(smallRes.status, 200);
  assert.equal(smallRes.headers['content-encoding'], undefined);
  assert.equal(smallRes.headers.etag, '"small-v1"');

  const headRes = await req('/assets/big.js', { method: 'HEAD', headers: { 'Accept-Encoding': 'gzip' } });
  assert.equal(headRes.status, 200);
  assert.equal(headRes.headers['content-encoding'], undefined);

  const rangeRes = await req('/assets/range.js', { headers: { 'Accept-Encoding': 'gzip', Range: 'bytes=0-100' } });
  assert.equal(rangeRes.status, 206);
  assert.equal(rangeRes.headers['content-encoding'], undefined);
  assert.equal(rangeRes.body.toString('utf8'), bigJs);

  // 4) 动态 gzip 不破坏 tapTrafficResponse 采集（.map JSON 仍采集到未损坏原文）
  const mapRes = await req('/assets/app.js.map', { headers: { 'Accept-Encoding': 'gzip' } });
  assert.equal(mapRes.status, 200);
  assert.equal(mapRes.headers['content-encoding'], 'gzip');
  assert.equal(gunzipSync(mapRes.body).toString('utf8'), bigMap);
  const recorded = traffic.list({ boardId: 'b1' }).find(item => item.path === '/assets/app.js.map');
  assert.ok(recorded, 'tapTrafficResponse 应成功采集动态压缩响应的原始正文');
  assert.equal(recorded.body?.version, 3);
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

test('[代理] static-upstream：分级静态缓存、安全区 CSS -sa ETag/304 与大文件动态 gzip（#198）', async t => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'miyoo-static-cache-'));
  t.after(() => rm(tmp, { recursive: true, force: true }));
  await mkdir(path.join(tmp, 'assets'), { recursive: true });
  const bigJs = 'console.log("static-big");\n'.repeat(900);
  await writeFile(path.join(tmp, 'index.html'), '<!doctype html><html><body>hi</body></html>');
  await writeFile(path.join(tmp, 'assets', 'app.js'), 'console.log("static-ok");');
  await writeFile(path.join(tmp, 'assets', 'chunk.deadbeef.js'), bigJs);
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
    proxyRequest(req, res, service, runtime, { isPc: false, safeArea: { top: 44, right: 0, bottom: 34, left: 0 } });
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
  assert.equal(js200.headers['cache-control'], 'private, no-cache');
  assert.ok(js200.headers.etag);
  assert.ok(js200.headers['last-modified']);
  assert.equal(js200.headers.vary, 'Accept-Encoding, Cookie');

  const js304 = await req('/assets/app.js', { 'If-None-Match': js200.headers.etag });
  assert.equal(js304.status, 304);
  assert.equal(js304.headers['cache-control'], 'private, no-cache');
  assert.equal(js304.headers.vary, 'Accept-Encoding, Cookie');

  const hashedBig = await req('/assets/chunk.deadbeef.js', { 'Accept-Encoding': 'gzip' });
  assert.equal(hashedBig.status, 200);
  assert.equal(hashedBig.headers['cache-control'], 'private, max-age=31536000, immutable');
  assert.equal(hashedBig.headers.vary, 'Accept-Encoding', '动态 gzip 后 Vary 仍不得加回 Cookie');
  assert.equal(hashedBig.headers['content-encoding'], 'gzip');
  assert.equal(hashedBig.headers['content-length'], undefined);
  assert.match(hashedBig.headers.etag ?? '', /-gz"$/);
  assert.equal(gunzipSync(hashedBig.body).toString('utf8'), bigJs);

  const hashed304 = await req('/assets/chunk.deadbeef.js', {
    'Accept-Encoding': 'gzip',
    'If-None-Match': hashedBig.headers.etag,
  });
  assert.equal(hashed304.status, 304);

  // 非 gzip 请求携带 -gz ETag 不得误返 304，必须返回 200 未压缩正文与非 -gz ETag
  const hashedIdentity200 = await req('/assets/chunk.deadbeef.js', {
    'Accept-Encoding': 'identity',
    'If-None-Match': hashedBig.headers.etag,
  });
  assert.equal(hashedIdentity200.status, 200);
  assert.equal(hashedIdentity200.headers['content-encoding'], undefined);
  assert.doesNotMatch(hashedIdentity200.headers.etag ?? '', /-gz"$/);
  assert.equal(hashedIdentity200.body.toString('utf8'), bigJs);

  const html = await req('/index.html');
  assert.equal(html.headers['cache-control'], 'no-store');
  assert.equal(html.headers.etag, undefined);

  const css = await req('/assets/style.css');
  assert.equal(css.status, 200);
  assert.equal(css.headers['cache-control'], 'private, no-cache');
  assert.match(css.headers.etag ?? '', /^W\/"[0-9a-f]{16}-sa"$/);
  assert.equal(css.headers.vary, 'Accept-Encoding, Cookie');
  assert.match(css.body.toString('utf8'), /var\(--miyoo-safe-top, 0px\)/);

  const css304 = await req('/assets/style.css', { 'If-None-Match': css.headers.etag });
  assert.equal(css304.status, 304);
  assert.equal(css304.headers.etag, css.headers.etag);

  assert.equal(isStaticCacheablePath('/a.js'), true);
  assert.equal(isStaticCacheablePath('/a.hot-update.js'), false);
  assert.equal(isStaticCacheablePath('/a.css', { rewriteCss: true }), false);
  assert.equal(isStaticCacheablePath('/a.css', { rewriteCss: false }), true);
  assert.equal(mergeVaryHeader('*'), '*');
});

test('[代理] server：POST /<slug>/api/boards/<boardId>/reload-epoch 5s 窗口内强制穿透缓存，过期恢复且公网模式拒绝（#198）', async t => {
  let cssVer = 1;
  let jsVer = 1;
  const seen = [];
  const upstream = http.createServer((req, res) => {
    seen.push({ url: req.url, inm: req.headers['if-none-match'] });
    if (req.url === '/assets/app.a1b2c3d4.js') {
      if (req.headers['if-none-match'] === `"js-${jsVer}"`) {
        return res.writeHead(304, { ETag: `"js-${jsVer}"` }).end();
      }
      return res.writeHead(200, {
        'Content-Type': 'text/javascript; charset=utf-8',
        ETag: `"js-${jsVer}"`,
      }).end(`window.__ver=${jsVer};`);
    }
    if (req.url === '/assets/style.css') {
      return res.writeHead(200, {
        'Content-Type': 'text/css; charset=utf-8',
        ETag: `"css-same"`,
      }).end(`.v${cssVer}{padding-top:env(safe-area-inset-top)}`);
    }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }).end('<!doctype html><html><body>ok</body></html>');
  });
  await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve));

  const base = await mkdtemp(path.join(os.tmpdir(), 'miyoo-reload-epoch-'));
  const project = path.join(base, 'project');
  const desc = path.join(project, 'canvas');
  const profileDir = path.join(base, 'profile');
  await Promise.all([cp(example, desc, { recursive: true }), mkdir(profileDir, { recursive: true })]);
  const canvasDoc = JSON.parse(await (await import('node:fs/promises')).readFile(path.join(desc, 'canvas.json'), 'utf8'));
  const targetBoardId = canvasDoc.scenes.find(scene => scene.source?.service === 'shop-web').id;
  await writeFile(path.join(profileDir, 'profile.json'), JSON.stringify({
    schema: SCHEMA_VERSION,
    id: 'demo',
    services: [{ id: 'shop-web', origin: 'http://127.0.0.1:' + upstream.address().port, proxy: true }],
  }));

  let fakeNow = 1_000_000;
  const prevHome = process.env.MIYOO_HOME;
  process.env.MIYOO_HOME = path.join(base, 'home');
  const app = await start({ project, profile: profileDir, port: 0, reloadEpochOptions: { now: () => fakeNow } });
  const pubApp = await start({
    port: 0,
    lock: false,
    miyooHome: path.join(base, 'pub-home'),
    serverMode: 'public-review',
    baseDomain: 'canvas.example.com',
    publicProtocol: 'https',
    cloudConfig: {
      sessionSecret: 'reload-epoch-public-secret-0123456789',
      projects: { demo: { projectDir: project, viewToken: 'v-tok', reviewToken: 'r-tok' } },
    },
  });
  t.after(async () => {
    if (prevHome === undefined) delete process.env.MIYOO_HOME;
    else process.env.MIYOO_HOME = prevHome;
    app.server.closeAllConnections();
    pubApp.server.closeAllConnections();
    upstream.closeAllConnections();
    await Promise.all([app.close(), pubApp.close(), new Promise(resolve => upstream.close(resolve))]);
    await rm(base, { recursive: true, force: true });
  });

  const canvasHost = new URL(app.origin).host;
  const proxyHost = `shop-web.${app.slug}.${canvasHost}`;
  const call = (port, reqPath, { method = 'GET', headers = {} } = {}) => new Promise((resolve, reject) => {
    const r = http.request({ host: '127.0.0.1', port, path: reqPath, method, headers }, res => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') }));
    });
    r.on('error', reject);
    r.end();
  });

  const html = await call(app.port, `/${app.slug}/`, {
    headers: { Host: canvasHost, 'Sec-Fetch-Dest': 'document', 'Sec-Fetch-Mode': 'navigate', 'Sec-Fetch-Site': 'same-origin' },
  });
  const pageToken = /<meta\s+name="miyoo-page-token"\s+content="([a-f0-9]{64})">/i.exec(html.body)?.[1];
  assert.ok(pageToken);

  // 触发前：哈希资源返回一年 immutable；安全区 CSS 命中 -sa 304
  const jsBefore = await call(app.port, '/assets/app.a1b2c3d4.js', { headers: { Host: proxyHost } });
  assert.equal(jsBefore.headers['cache-control'], 'private, max-age=31536000, immutable');
  const cssBefore = await call(app.port, '/assets/style.css', { headers: { Host: proxyHost } });
  assert.match(cssBefore.headers.etag ?? '', /^W\/"[0-9a-f]{16}-sa"$/);
  const cssBefore304 = await call(app.port, '/assets/style.css', {
    headers: { Host: proxyHost, 'If-None-Match': cssBefore.headers.etag },
  });
  assert.equal(cssBefore304.status, 304);

  // 缺少 PageToken 或跨源调用 reload-epoch 拒绝 403
  const noTok = await call(app.port, `/${app.slug}/api/boards/${encodeURIComponent(targetBoardId)}/reload-epoch`, {
    method: 'POST',
    headers: { Host: canvasHost, Origin: app.origin, 'Sec-Fetch-Site': 'same-origin' },
  });
  assert.equal(noTok.status, 403);

  // 合法调用返回 204
  const okEpoch = await call(app.port, `/${app.slug}/api/boards/${encodeURIComponent(targetBoardId)}/reload-epoch`, {
    method: 'POST',
    headers: { Host: canvasHost, Origin: app.origin, 'Sec-Fetch-Site': 'same-origin', 'X-Miyoo-Page-Token': pageToken },
  });
  assert.equal(okEpoch.status, 204);

  // 5s 窗口内：强制穿透缓存（跳过 max-age=31536000 / CSS LRU / 304，不向上游发 If-None-Match）
  fakeNow += 1000;
  cssVer = 2;
  const jsBypass = await call(app.port, '/assets/app.a1b2c3d4.js', {
    headers: { Host: proxyHost, 'If-None-Match': '"js-1"' },
  });
  assert.equal(jsBypass.status, 200);
  assert.equal(jsBypass.headers['cache-control'], 'no-store');
  assert.equal(seen.at(-1).inm, undefined);

  const cssBypass = await call(app.port, '/assets/style.css', {
    headers: { Host: proxyHost, 'If-None-Match': cssBefore.headers.etag },
  });
  assert.equal(cssBypass.status, 200);
  assert.equal(cssBypass.headers['cache-control'], 'no-store');
  assert.match(cssBypass.body, /\.v2\{/);

  // 超过 5s 自动过期，恢复正常分级缓存，且 CSS 缓存不再回退到穿透前的旧 .v1 内容
  fakeNow += 5000;
  const jsAfter = await call(app.port, '/assets/app.a1b2c3d4.js', { headers: { Host: proxyHost } });
  assert.equal(jsAfter.status, 200);
  assert.equal(jsAfter.headers['cache-control'], 'private, max-age=31536000, immutable');

  const cssAfter = await call(app.port, '/assets/style.css', { headers: { Host: proxyHost } });
  assert.equal(cssAfter.status, 200);
  assert.equal(cssAfter.headers['cache-control'], 'private, no-cache');
  assert.match(cssAfter.body, /\.v2\{/);

  // 公网评审模式拒绝 reload-epoch（即使带合法会话 Cookie 与 PageToken 也返回 403）
  const pubExchange = await call(pubApp.port, '/demo/?token=v-tok', {
    headers: { Host: 'canvas.example.com' },
  });
  const pubCookie = (pubExchange.headers['set-cookie'] ?? []).map(c => c.split(';', 1)[0]).join('; ');
  const pubHtml = await call(pubApp.port, '/demo/', { headers: { Host: 'canvas.example.com', Cookie: pubCookie } });
  const pubToken = /<meta\s+name="miyoo-page-token"\s+content="([a-f0-9]{64})">/i.exec(pubHtml.body)?.[1];
  assert.ok(pubToken);
  const pubEpoch = await call(pubApp.port, `/demo/api/boards/${encodeURIComponent(targetBoardId)}/reload-epoch`, {
    method: 'POST',
    headers: {
      Host: 'canvas.example.com',
      Origin: 'https://canvas.example.com',
      'Sec-Fetch-Site': 'same-origin',
      'X-Miyoo-Page-Token': pubToken,
      Cookie: pubCookie,
    },
  });
  assert.equal(pubEpoch.status, 403);
});
