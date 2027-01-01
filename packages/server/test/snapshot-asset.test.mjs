import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { connect as netConnect } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { test } from 'node:test';
import { gzipSync } from 'node:zlib';
import { SCHEMA_VERSION } from '@miyoo/schema';
import { createExternalFetchCache } from '../src/domains/proxy-snapshot/external-fetch-cache.mjs';
import { projectIdFor } from '../src/domains/kernel/project-location.mjs';
import { proxyRuntime } from '../src/domains/proxy-snapshot/proxy.mjs';
import { start } from '../src/server.mjs';
import { createSnapshotAssetProxy, detectFontMime } from '../src/domains/proxy-snapshot/snapshot-asset.mjs';
import { createSnapshotImageProxy } from '../src/domains/proxy-snapshot/snapshot-image.mjs';
import { fetchPageToken } from './helpers/fetch-page-token.mjs';

const host = 'miyoo.localhost:47631';
const origin = 'http://' + host;
const slug = 'demo-app';
const validToken = 'a'.repeat(64);
const CSS = 'body{color:red}@font-face{font-family:X;src:url(x.woff2)}';
const woff2 = Buffer.concat([Buffer.from('wOF2'), Buffer.alloc(32, 1)]);
const woff = Buffer.concat([Buffer.from('wOFF'), Buffer.alloc(32, 2)]);
const ttf = Buffer.concat([Buffer.from([0, 1, 0, 0]), Buffer.alloc(32, 3)]);
const ttfTrue = Buffer.concat([Buffer.from('true'), Buffer.alloc(32, 3)]);
const otf = Buffer.concat([Buffer.from('OTTO'), Buffer.alloc(32, 4)]);
const PNG_MAGIC = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex');

const projectData = {
  canvas: { scenes: [
    { id: 'home', source: { kind: 'url', service: 'web', path: '/' } },
    { id: 'direct', source: { kind: 'url', url: 'https://example.com/' } },
  ] },
  routing: proxyRuntime({ id: 'p1', slug, services: [{ id: 'web', origin: 'http://127.0.0.1:3000', proxy: true }] }, host, [], slug),
};
const load = async () => projectData;
const opts = { slug, verifyPageToken: token => token === validToken };

function makeReq(body, { method = 'POST', headers = {} } = {}) {
  const payload = typeof body === 'string' ? body : JSON.stringify(body);
  const stream = Readable.from(payload ? [Buffer.from(payload)] : []);
  stream.method = method;
  stream.headers = {
    host,
    origin,
    'sec-fetch-site': 'same-origin',
    referer: `${origin}/${slug}/`,
    'content-type': 'application/json',
    'x-miyoo-page-token': validToken,
    cookie: 'session=secret-cookie-value',
    authorization: 'Bearer secret-bearer',
    ...headers,
  };
  return stream;
}

async function listen(handler) {
  const server = createServer(handler);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const port = server.address().port;
  return {
    port,
    close: async () => {
      server.closeAllConnections();
      await new Promise(resolve => server.close(resolve));
    },
  };
}

const publicLookup = async hostname => {
  if (hostname === 'rebind.example') return [{ address: '127.0.0.1', family: 4 }];
  return [{ address: '93.184.216.34', family: 4 }];
};

test('[鉴权] snapshot-asset：请求门禁 → 非法方法、缺令牌、越权键与非代理画板均被拒绝（#210）', async () => {
  const proxy = createSnapshotAssetProxy();
  const good = { boardId: 'home', url: 'https://cdn.example.com/a.css', kind: 'css' };
  const check = async (req, expected) => assert.equal((await proxy.handle(req, origin, load, opts)).status, expected);
  await check(makeReq(good, { method: 'GET' }), 405);
  await check(makeReq(good, { headers: { 'x-miyoo-page-token': '' } }), 403);
  await check(makeReq(good, { headers: { origin: 'https://evil.example' } }), 403);
  await check(makeReq(good, { headers: { 'x-miyoo-agent': '1' } }), 403);
  await check(makeReq(good, { headers: { 'content-type': 'text/plain' } }), 415);
  await check(makeReq({ ...good, extra: 1 }), 422);
  await check(makeReq({ boardId: 'home', url: good.url }), 422);
  await check(makeReq({ ...good, kind: 'image' }), 422);
  await check(makeReq({ ...good, kind: '__proto__' }), 422);
  await check(makeReq('{invalid'), 400);
  await check(makeReq({ ...good, boardId: 'direct' }), 404);
  await check(makeReq({ ...good, boardId: 'missing' }), 404);
});

test('[代理] snapshot-asset：抓取样式与字体 → 返回规范类型、安全头，零凭据透传（#210）', async () => {
  const seen = [];
  const upstream = await listen((req, res) => {
    seen.push(req.headers);
    const routes = {
      '/ok.css': ['text/css; charset=gbk', CSS],
      '/gz.css': ['text/css', gzipSync(CSS), 'gzip'],
      '/a.woff2': ['font/woff2', woff2],
      '/octet.woff2': ['application/octet-stream', woff2],
      '/bin-octet.woff2': ['binary/octet-stream', woff2],
      '/ms-opentype.otf': ['application/vnd.ms-opentype', otf],
      '/empty-ct.woff2': ['', woff2],
      '/a.woff': ['application/font-woff', woff],
      '/a.ttf': ['application/x-font-ttf', ttf],
      '/true.ttf': ['font/ttf', ttfTrue],
      '/a.otf': ['font/otf', otf],
    };
    const route = routes[req.url];
    if (route) {
      const headers = { ...(route[0] !== '' && { 'Content-Type': route[0] }), ...(route[2] && { 'Content-Encoding': route[2] }), 'Set-Cookie': 'sid=leak; Path=/' };
      res.writeHead(200, headers);
      return res.end(route[1]);
    }
    if (req.url === '/redirect.css') return res.writeHead(302, { Location: '/ok.css' }).end();
    res.writeHead(404).end();
  });
  const proxy = createSnapshotAssetProxy({ lookup: publicLookup, createConnection: () => netConnect(upstream.port, '127.0.0.1') });
  const call = (url, kind) => proxy.handle(makeReq({ boardId: 'home', url, kind }), origin, load, opts);
  try {
    const css = await call('http://cdn.example/ok.css', 'css');
    assert.equal(css.status, 200);
    assert.equal(css.headers['Content-Type'], 'text/css; charset=utf-8');
    assert.equal(css.headers['Cache-Control'], 'no-store');
    assert.equal(css.headers['X-Content-Type-Options'], 'nosniff');
    assert.equal(css.headers['Cross-Origin-Resource-Policy'], 'same-origin');
    assert.equal(css.headers['Content-Security-Policy'], "default-src 'none'; sandbox");
    assert.equal(css.headers['Set-Cookie'], undefined);
    assert.equal(css.body.toString(), CSS);
    const out = seen.at(-1);
    for (const name of ['cookie', 'authorization', 'referer', 'origin', 'x-miyoo-page-token']) assert.equal(out[name], undefined, name);

    assert.equal((await call('http://cdn.example/gz.css', 'css')).body.toString(), CSS, '压缩 CSS 解压后返回');
    assert.equal((await call('http://cdn.example/redirect.css', 'css')).status, 200);

    const fonts = [
      ['/a.woff2', 'font/woff2'], ['/octet.woff2', 'font/woff2'], ['/bin-octet.woff2', 'font/woff2'],
      ['/ms-opentype.otf', 'font/otf'], ['/empty-ct.woff2', 'font/woff2'], ['/a.woff', 'font/woff'],
      ['/a.ttf', 'font/ttf'], ['/true.ttf', 'font/ttf'], ['/a.otf', 'font/otf'],
    ];
    for (const [file, mime] of fonts) {
      const res = await call('http://cdn.example' + file, 'font');
      assert.equal(res.status, 200, file);
      assert.equal(res.headers['Content-Type'], mime, file);
      assert.equal(res.headers['Content-Security-Policy'], "default-src 'none'; sandbox");
      assert.ok(res.body.length > 32);
    }
  } finally {
    await upstream.close();
  }
});

test('[代理] snapshot-asset：类型或魔数不符 → 返回 415，超限与压缩炸弹返回 413（#210）', async () => {
  const bomb = gzipSync(Buffer.alloc(3 * 1024 * 1024));
  const upstream = await listen((req, res) => {
    const send = (type, body, extra = {}) => res.writeHead(200, { 'Content-Type': type, ...extra }).end(body);
    switch (req.url) {
      case '/text.css': return send('text/plain', CSS);
      case '/html.css': return send('text/html', '<h1>x</h1>');
      case '/png.woff2': return send('font/woff2', PNG_MAGIC);
      case '/bin-png.woff2': return send('binary/octet-stream', PNG_MAGIC);
      case '/html.woff2': return send('text/html', woff2);
      case '/svg.woff2': return send('image/svg+xml', woff2);
      case '/big.css': return send('text/css', Buffer.alloc(2 * 1024 * 1024 + 16, 0x61));
      case '/big-header.css': return send('text/css', 'a', { 'Content-Length': String(5 * 1024 * 1024) });
      case '/big.woff2': return send('font/woff2', Buffer.concat([woff2, Buffer.alloc(1024 * 1024)]));
      case '/bomb.css': return send('text/css', bomb, { 'Content-Encoding': 'gzip' });
      default: return res.writeHead(404).end();
    }
  });
  const proxy = createSnapshotAssetProxy({ lookup: publicLookup, createConnection: () => netConnect(upstream.port, '127.0.0.1') });
  const call = (file, kind) => proxy.handle(makeReq({ boardId: 'home', url: 'http://cdn.example' + file, kind }), origin, load, opts);
  try {
    for (const [file, kind, status] of [
      ['/text.css', 'css', 415], ['/html.css', 'css', 415],
      ['/png.woff2', 'font', 415], ['/bin-png.woff2', 'font', 415], ['/html.woff2', 'font', 415], ['/svg.woff2', 'font', 415],
      ['/big.css', 'css', 413], ['/big-header.css', 'css', 413], ['/bomb.css', 'css', 413],
      ['/big.woff2', 'font', 413], ['/missing.css', 'css', 502],
    ]) {
      const res = await call(file, kind);
      assert.equal(res.status, status, `${kind} ${file}`);
      assert.equal(res.headers['Cache-Control'], 'no-store');
      assert.match(res.headers['Content-Type'], /^application\/json/);
    }
    assert.equal((await call('/text.css', 'font')).status, 415, 'kind 以请求声明为准，资源类型不符即拒绝');
  } finally {
    await upstream.close();
  }
});

test('[代理] snapshot-asset：内网地址与非法重定向 → 返回 403，重定向死循环返回 502（#210）', async () => {
  const upstream = await listen((req, res) => {
    if (req.url === '/to-meta.css') return res.writeHead(302, { Location: 'http://169.254.169.254/latest/meta-data/' }).end();
    if (req.url === '/to-localhost.css') return res.writeHead(302, { Location: 'http://localhost/a.css' }).end();
    if (req.url === '/to-port.css') return res.writeHead(302, { Location: 'http://cdn.example:8080/a.css' }).end();
    if (req.url === '/loop.css') return res.writeHead(302, { Location: '/loop.css' }).end();
    res.writeHead(404).end();
  });
  const connected = [];
  const proxy = createSnapshotAssetProxy({
    lookup: publicLookup,
    createConnection: options => { connected.push(options.host); return netConnect(upstream.port, '127.0.0.1'); },
  });
  const call = (url, kind = 'css') => proxy.handle(makeReq({ boardId: 'home', url, kind }), origin, load, opts);
  try {
    for (const url of [
      'http://127.0.0.1/a.css', 'http://10.0.0.1/a.css', 'http://169.254.169.254/a.css', 'http://[::1]/a.css',
      'http://localhost/a.css', 'http://rebind.example/a.css', 'https://cdn.example:8443/a.css', 'ftp://cdn.example/a.css',
      'http://user:pass@cdn.example/a.css', 'http://cdn.example/to-meta.css', 'http://cdn.example/to-localhost.css',
      'http://cdn.example/to-port.css',
    ]) {
      assert.equal((await call(url)).status, 403, url);
    }
    assert.equal((await call('http://127.0.0.1/a.woff2', 'font')).status, 403);
    assert.equal((await call('http://cdn.example/loop.css')).status, 502);
    assert.ok(connected.every(address => address === 'cdn.example'), '只会连接公网域名对应的固定 IP');
  } finally {
    await upstream.close();
  }
});

test('[代理] snapshot-asset：并发与超时控制 → 满队列返回 429，超时返回 504（#210）', async () => {
  let activeHits = 0;
  let markAllActive;
  const allActive = new Promise(resolve => { markAllActive = resolve; });
  const upstream = await listen(() => {
    activeHits += 1;
    if (activeHits === 4) markAllActive();
  });
  const proxy = createSnapshotAssetProxy({
    timeoutMs: 120, lookup: publicLookup, createConnection: () => netConnect(upstream.port, '127.0.0.1'),
  });
  const call = () => proxy.handle(makeReq({ boardId: 'home', url: 'http://cdn.example/hang.css', kind: 'css' }), origin, load, opts);
  try {
    const pending = Array.from({ length: 28 }, call);
    await allActive;
    await new Promise(resolve => setImmediate(resolve));
    assert.equal((await call()).status, 429);
    const statuses = (await Promise.all(pending)).map(item => item.status);
    assert.ok(!statuses.includes(429), '28 个以内都应被接纳（4 并发 + 24 排队）');
    assert.ok(statuses.every(status => status === 504 || status === 499), '在途请求超时 504，排队中被超时取消 499');
    assert.equal(statuses[0], 504);
  } finally {
    await upstream.close();
  }
});

test('[代理] snapshot-asset：服务端缓存 → 本地命中与在途合并，公网每次回源（#210）', async () => {
  let hits = 0;
  let releaseSlow;
  let notifySlowArrived;
  const slowArrived = new Promise(resolve => { notifySlowArrived = resolve; });
  const upstream = await listen((req, res) => {
    hits++;
    if (req.url === '/slow.css') {
      releaseSlow = () => res.writeHead(200, { 'Content-Type': 'text/css' }).end(CSS);
      notifySlowArrived();
      return;
    }
    if (req.url === '/flaky.css' && hits % 2 === 1) return res.writeHead(500).end();
    if (req.url === '/pic.png') return res.writeHead(200, { 'Content-Type': 'image/png' }).end(PNG_MAGIC);
    res.writeHead(200, { 'Content-Type': 'text/css' }).end(CSS);
  });
  const net = { lookup: publicLookup, createConnection: () => netConnect(upstream.port, '127.0.0.1') };
  const cache = createExternalFetchCache();
  const assets = createSnapshotAssetProxy({ ...net, cache });
  const images = createSnapshotImageProxy({ ...net, cache });
  const bare = createSnapshotAssetProxy(net);
  const ask = (proxy, file, kind = 'css') => proxy.handle(makeReq({ boardId: 'home', url: 'http://cdn.example' + file, ...(kind && { kind }) }), origin, load, opts);
  try {
    hits = 0;
    assert.equal((await ask(assets, '/a.css')).status, 200);
    assert.equal((await ask(assets, '/a.css')).body.toString(), CSS);
    assert.equal(hits, 1, '本地模式同 URL 命中缓存');

    hits = 0;
    assert.equal((await ask(images, '/pic.png', null)).status, 200);
    assert.equal((await ask(images, '/pic.png', null)).status, 200);
    assert.equal(hits, 1, '图片端点共用同一缓存实例');
    assert.equal(cache.stats().entries, 2, '图片与资源按 kind+URL 记入同一个 LRU');

    hits = 0;
    const flaky = await ask(assets, '/flaky.css');
    assert.equal(flaky.status, 502, '失败结果不缓存');
    assert.equal((await ask(assets, '/flaky.css')).status, 200);
    assert.equal(hits, 2);

    hits = 0;
    const burst = [ask(assets, '/slow.css'), ask(assets, '/slow.css'), ask(assets, '/slow.css')];
    await slowArrived;
    releaseSlow();
    assert.deepEqual((await Promise.all(burst)).map(item => item.status), [200, 200, 200]);
    assert.equal(hits, 1, '同 URL 在途请求合并为一次回源');

    hits = 0;
    await ask(bare, '/b.css');
    await ask(bare, '/b.css');
    assert.equal(hits, 2, '无缓存（公网）每次回源');
  } finally {
    await upstream.close();
  }
});

test('[代理] snapshot-asset：字体魔数校验 → 识别四种规范字体并拒绝非字体（#210）', () => {
  assert.equal(detectFontMime(woff2), 'font/woff2');
  assert.equal(detectFontMime(woff), 'font/woff');
  assert.equal(detectFontMime(ttf), 'font/ttf');
  assert.equal(detectFontMime(ttfTrue), 'font/ttf');
  assert.equal(detectFontMime(otf), 'font/otf');
  assert.equal(detectFontMime(PNG_MAGIC), null);
  assert.equal(detectFontMime(Buffer.from('wOF')), null);
  assert.equal(detectFontMime(null), null);
});

test('[代理] server：项目级 snapshot-asset 路由 → 本地缓存生效，代理域返回 421（#210）', async () => {
  let hits = 0;
  const cssServer = await listen((req, res) => {
    hits++;
    res.writeHead(200, { 'Content-Type': 'text/css' }).end(CSS);
  });
  const tmp = await mkdtemp(path.join(tmpdir(), 'miyoo-snap-asset-'));
  const projectDir = path.join(tmp, 'alpha');
  const profileDir = path.join(tmp, 'profile');
  await mkdir(path.join(projectDir, 'canvas'), { recursive: true });
  await mkdir(profileDir, { recursive: true });
  const writeJson = (file, value) => writeFile(file, JSON.stringify({ schema: SCHEMA_VERSION, ...value }));
  await writeJson(path.join(profileDir, 'profile.json'), {
    id: projectIdFor(await realpath(projectDir)), slug: 'alpha',
    services: [{ id: 'web', origin: 'http://127.0.0.1:1' }],
  });
  await writeJson(path.join(projectDir, 'canvas', 'canvas.json'), {
    title: 'alpha', scenes: [{ id: 'home', title: 'Home', source: { kind: 'url', service: 'web', path: '/' } }],
  });
  const app = await start({
    project: projectDir, profile: profileDir, port: 0, miyooHome: path.join(tmp, 'home'),
    snapshotAssetOptions: { lookup: publicLookup, createConnection: () => netConnect(cssServer.port, '127.0.0.1') },
  });
  try {
    const pageToken = await fetchPageToken(app.origin, 'alpha');
    const post = (base, body = { boardId: 'home', url: 'http://cdn.example/a.css', kind: 'css' }) => fetch(base + '/alpha/api/snapshot-asset', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json', Origin: app.origin, Referer: app.origin + '/alpha/',
        'Sec-Fetch-Site': 'same-origin', 'X-Miyoo-Page-Token': pageToken,
      },
      body: JSON.stringify(body),
    });
    const first = await post(app.origin);
    assert.equal(first.status, 200);
    assert.equal(first.headers.get('content-type'), 'text/css; charset=utf-8');
    assert.equal(await first.text(), CSS);
    assert.equal((await post(app.origin)).status, 200);
    assert.equal(hits, 1, '本地模式服务端缓存命中');
    assert.equal((await post(app.origin, { boardId: 'home', url: 'http://127.0.0.1/a.css', kind: 'css' })).status, 403);

    const proxyHost = app.origin.replace('miyoo.localhost', 'web.alpha.miyoo.localhost');
    assert.equal((await post(proxyHost)).status, 421);
  } finally {
    await app.close();
    await cssServer.close();
    await rm(tmp, { recursive: true, force: true });
  }
});
