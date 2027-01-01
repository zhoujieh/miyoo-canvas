import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import { createServer } from 'node:http';
import { connect as netConnect, Socket } from 'node:net';
import { Readable } from 'node:stream';
import { test } from 'node:test';
import { brotliCompressSync, deflateSync, gzipSync } from 'node:zlib';
import { proxyRuntime } from '../src/domains/proxy-snapshot/proxy.mjs';
import {
  createPageTokenStore,
  createSnapshotImageProxy,
  isBlockedIp,
  matchesImageSignature,
  parseExternalImageUrl,
  shouldIssuePageToken,
} from '../src/domains/proxy-snapshot/snapshot-image.mjs';

const host = 'miyoo.localhost:47631';
const origin = 'http://' + host;
const slug = 'demo-app';
const validToken = 'a'.repeat(64);

const PNG_1X1 = Buffer.from(
  '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d49444154789c6360000000020001e221bc330000000049454e44ae426082',
  'hex',
);
const JPEG_MAGIC = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]);
const GIF_MAGIC = Buffer.from('GIF89a\x01\x00\x01\x00', 'binary');
const WEBP_MAGIC = Buffer.concat([Buffer.from('RIFF\x10\x00\x00\x00WEBP'), Buffer.from('VP8 ')]);

const projectData = {
  canvas: {
    scenes: [
      { id: 'home', source: { kind: 'url', service: 'web', path: '/' } },
      { id: 'direct', source: { kind: 'url', url: 'https://example.com/' } },
      { id: 'img', source: { kind: 'image', src: 'assets/a.png' } },
    ],
  },
  routing: proxyRuntime({ id: 'p1', slug, services: [{ id: 'web', origin: 'http://127.0.0.1:3000', proxy: true }] }, host, [], slug),
};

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

const opts = { slug, verifyPageToken: token => token === validToken };

test('[代理] isBlockedIp 拦截回环、内网、链路本地、云元数据与非全球单播 IPv6，放行公网地址', () => {
  const blocked = [
    '', 'not-an-ip', '0.0.0.0', '0.1.2.3',
    '10.0.0.1', '10.255.255.255',
    '100.64.0.1', '100.100.100.200', '100.127.255.255',
    '127.0.0.1', '127.255.255.254',
    '169.254.0.1', '169.254.169.254',
    '172.16.0.1', '172.31.255.255',
    '192.0.0.1', '192.0.2.1', '192.88.99.1', '192.168.0.1',
    '198.18.0.1', '198.51.100.1', '203.0.113.1',
    '224.0.0.1', '240.0.0.1', '255.255.255.255',
    '::', '::1', '[::1]', '::ffff:127.0.0.1', '::ffff:169.254.169.254', '::ffff:93.184.216.34',
    'fc00::1', 'fd12:3456::1', 'fe80::1', 'fe80::1%en0', 'fec0::1', 'ff02::1',
    '64:ff9b::127.0.0.1', '2001::1', '2001:db8::1', '2002:7f00:0001::1',
  ];
  for (const ip of blocked) {
    assert.equal(isBlockedIp(ip), true, `应拦截 ${ip}`);
  }
  for (const ip of ['1.1.1.1', '8.8.8.8', '93.184.216.34', '172.15.255.255', '172.32.0.1', '100.63.255.255', '2606:2800:220:1:248:1893:25c8:1946']) {
    assert.equal(isBlockedIp(ip), false, `应放行公网 ${ip}`);
  }
});

test('[代理] parseExternalImageUrl 严格校验协议、端口、userinfo、非规范 IPv4 与本地主机名', () => {
  const rejected = [
    '', 'ftp://example.com/a.png', 'file:///etc/passwd', 'javascript:alert(1)', 'data:image/png;base64,AA==',
    'http://user:pass@example.com/a.png', 'https://user@example.com/a.png',
    'http://example.com:8080/a.png', 'https://example.com:8443/a.png',
    'http://localhost/a.png', 'http://sub.localhost/a.png', 'http://foo.local/a.png',
    'http://metadata.google.internal/computeMetadata/v1/', 'http://169.254.169.254/latest/meta-data/',
    'http://127.0.0.1/a.png', 'http://0x7f000001/a.png', 'http://2130706433/a.png',
    'http://127.1/a.png', 'http://0177.0.0.1/a.png', 'http://[::1]/a.png',
    'http://[fe80::1%25en0]/a.png', 'http://example.com\\a.png', 'http://example.com/a\nb.png',
    'https://example.com/' + 'a'.repeat(2100),
  ];
  for (const raw of rejected) {
    assert.equal(parseExternalImageUrl(raw), null, `应拒绝 ${raw}`);
  }
  assert.ok(parseExternalImageUrl('https://cdn.example.com/img/a.png'));
  assert.ok(parseExternalImageUrl('http://cdn.example.com:80/a.jpg'));
  assert.ok(parseExternalImageUrl('https://a.b.cc/pic.webp'), '合法含 hex 字母域名不应被误伤');
});

test('[代理] matchesImageSignature 校验魔数并拒绝伪装类型', () => {
  assert.equal(matchesImageSignature(PNG_1X1, 'image/png'), true);
  assert.equal(matchesImageSignature(JPEG_MAGIC, 'image/jpeg'), true);
  assert.equal(matchesImageSignature(GIF_MAGIC, 'image/gif'), true);
  assert.equal(matchesImageSignature(WEBP_MAGIC, 'image/webp'), true);
  assert.equal(matchesImageSignature(Buffer.from('<svg></svg>'), 'image/png'), false);
  assert.equal(matchesImageSignature(Buffer.from('<html></html>'), 'image/jpeg'), false);
  assert.equal(matchesImageSignature(Buffer.alloc(0), 'image/png'), false);
});

test('[鉴权] 鉴权与上下文门禁：拒绝非 POST、跨源、缺令牌、Agent 头与非代理画板', async () => {
  const proxy = createSnapshotImageProxy();
  const load = async () => projectData;
  const check = async (req, expected) => {
    const res = await proxy.handle(req, origin, load, opts);
    assert.equal(res.status, expected);
  };
  await check(makeReq({ boardId: 'home', url: 'https://cdn.example.com/a.png' }, { method: 'GET' }), 405);
  await check(makeReq({ boardId: 'home', url: 'https://cdn.example.com/a.png' }, { headers: { host: 'evil.localhost:47631' } }), 421);
  await check(makeReq({ boardId: 'home', url: 'https://cdn.example.com/a.png' }, { headers: { origin: 'https://evil.example' } }), 403);
  await check(makeReq({ boardId: 'home', url: 'https://cdn.example.com/a.png' }, { headers: { 'sec-fetch-site': 'cross-site' } }), 403);
  await check(makeReq({ boardId: 'home', url: 'https://cdn.example.com/a.png' }, { headers: { referer: `${origin}/other-project/` } }), 403);
  await check(makeReq({ boardId: 'home', url: 'https://cdn.example.com/a.png' }, { headers: { 'x-miyoo-page-token': '' } }), 403);
  await check(makeReq({ boardId: 'home', url: 'https://cdn.example.com/a.png' }, { headers: { 'x-miyoo-page-token': 'b'.repeat(64) } }), 403);
  await check(makeReq({ boardId: 'home', url: 'https://cdn.example.com/a.png' }, { headers: { 'x-miyoo-agent': '1' } }), 403);
  await check(makeReq({ boardId: 'home', url: 'https://cdn.example.com/a.png' }, { headers: { 'x-miyoo-mcp': '1' } }), 403);
  await check(makeReq({ boardId: 'home', url: 'https://cdn.example.com/a.png' }, { headers: { 'x-miyoo-agent-token': 'tok' } }), 403);
  await check(makeReq({ boardId: 'home', url: 'https://cdn.example.com/a.png' }, { headers: { 'content-type': 'text/plain' } }), 415);
  await check(makeReq({ boardId: 'home', url: 'https://cdn.example.com/a.png', extra: 1 }), 422);
  await check(makeReq('{invalid'), 400);
  await check(makeReq({ boardId: 'missing', url: 'https://cdn.example.com/a.png' }), 404);
  await check(makeReq({ boardId: 'direct', url: 'https://cdn.example.com/a.png' }), 404);
  await check(makeReq({ boardId: 'img', url: 'https://cdn.example.com/a.png' }), 404);
});

test('[代理] 端到端抓取、DNS 复验与固定 IP、重定向、MIME/体积/超时/并发与零凭据透传', async () => {
  const seenHeaders = [];
  let releaseSlow;
  const upstream = createServer((req, res) => {
    seenHeaders.push(req.headers);
    if (req.url === '/ok.png') {
      res.writeHead(200, {
        'Content-Type': 'image/png',
        'Set-Cookie': 'upstream_sid=should-not-forward; Path=/',
      });
      return res.end(PNG_1X1);
    }
    if (req.url === '/svg') {
      res.writeHead(200, { 'Content-Type': 'image/svg+xml' });
      return res.end('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>');
    }
    if (req.url === '/html') {
      res.writeHead(200, { 'Content-Type': 'text/html' });
      return res.end('<h1>not image</h1>');
    }
    if (req.url === '/spoof.png') {
      res.writeHead(200, { 'Content-Type': 'image/png' });
      return res.end('<html>not a png</html>');
    }
    if (req.url === '/gzip.png') {
      res.writeHead(200, { 'Content-Type': 'image/png', 'Content-Encoding': 'gzip' });
      return res.end(PNG_1X1);
    }
    if (req.url === '/big-header.png') {
      res.writeHead(200, { 'Content-Type': 'image/png', 'Content-Length': '999999' });
      return res.end(PNG_1X1);
    }
    if (req.url === '/big-stream.png') {
      res.writeHead(200, { 'Content-Type': 'image/png' });
      res.write(PNG_1X1);
      res.write(Buffer.alloc(2048));
      return res.end();
    }
    if (req.url === '/redir-ok') {
      res.writeHead(302, { Location: '/ok.png' });
      return res.end();
    }
    if (req.url === '/redir-ssrf') {
      res.writeHead(302, { Location: 'http://169.254.169.254/latest/meta-data/' });
      return res.end();
    }
    if (req.url === '/redir-loop') {
      res.writeHead(302, { Location: '/redir-loop' });
      return res.end();
    }
    if (req.url === '/slow') {
      releaseSlow = () => {
        res.writeHead(200, { 'Content-Type': 'image/png' });
        res.end(PNG_1X1);
      };
      return;
    }
    res.writeHead(404).end();
  });

  upstream.listen(0, '127.0.0.1');
  await once(upstream, 'listening');
  const port = upstream.address().port;

  // 在不绕过真实 isBlockedIp 的前提下，将公网 DNS 93.184.216.34 路由到本地测试端口。
  const connected = [];
  const lookup = async hostname => {
    if (hostname === 'rebind.example') return [{ address: '127.0.0.1', family: 4 }];
    if (hostname === 'mixed.example') return [{ address: '93.184.216.34', family: 4 }, { address: '10.0.0.5', family: 4 }];
    return [{ address: '93.184.216.34', family: 4 }];
  };
  const createConnection = options => {
    connected.push(options.host);
    return netConnect(port, '127.0.0.1');
  };

  const proxy = createSnapshotImageProxy({
    maxBytes: 512,
    timeoutMs: 200,
    maxRedirects: 2,
    maxConcurrent: 1,
    maxQueue: 0,
    lookup,
    createConnection,
  });
  const load = async () => projectData;
  const call = url => proxy.handle(makeReq({ boardId: 'home', url }), origin, load, opts);

  try {
    // 1. 合法外链 PNG：成功返回、剥离所有凭据与 Set-Cookie
    const ok = await call('http://cdn.example/ok.png');
    assert.equal(ok.status, 200);
    assert.equal(ok.headers['Content-Type'], 'image/png');
    assert.equal(ok.headers['X-Content-Type-Options'], 'nosniff');
    assert.equal(ok.headers['set-cookie'], undefined);
    assert.equal(ok.headers['Set-Cookie'], undefined);
    assert.deepEqual(ok.body, PNG_1X1);
    const outHeaders = seenHeaders.at(-1);
    assert.equal(outHeaders.cookie, undefined);
    assert.equal(outHeaders.authorization, undefined);
    assert.equal(outHeaders.referer, undefined);
    assert.equal(outHeaders.origin, undefined);
    assert.equal(outHeaders['x-miyoo-page-token'], undefined);

    // 2. DNS 解析到内网或混合公私网 IP 均拦截
    assert.equal((await call('http://rebind.example/ok.png')).status, 403);
    assert.equal((await call('http://mixed.example/ok.png')).status, 403);

    // 3. SVG / HTML / 魔数伪装 / 压缩编码拦截
    assert.equal((await call('http://cdn.example/svg')).status, 415);
    assert.equal((await call('http://cdn.example/html')).status, 415);
    assert.equal((await call('http://cdn.example/spoof.png')).status, 415);
    assert.equal((await call('http://cdn.example/gzip.png')).status, 502);

    // 4. 超大体积（头声明 & 流式溢出）拦截
    assert.equal((await call('http://cdn.example/big-header.png')).status, 413);
    assert.equal((await call('http://cdn.example/big-stream.png')).status, 413);

    // 5. 重定向：合法同公网放行，跳内网 403，超次 502
    assert.equal((await call('http://cdn.example/redir-ok')).status, 200);
    assert.equal((await call('http://cdn.example/redir-ssrf')).status, 403);
    assert.equal((await call('http://cdn.example/redir-loop')).status, 502);

    // 6. 并发上限 429 与超时 504
    const slowPromise = call('http://cdn.example/slow');
    await new Promise(resolve => setTimeout(resolve, 20));
    const over = await call('http://cdn.example/ok.png');
    assert.equal(over.status, 429);
    const timedOut = await slowPromise;
    assert.equal(timedOut.status, 504);
    releaseSlow?.();
  } finally {
    upstream.closeAllConnections();
    await new Promise(resolve => upstream.close(resolve));
  }
});

test('[代理] createPageTokenStore 采用 LRU 保活活跃令牌，shouldIssuePageToken 过滤跨站/子资源刷空', () => {
  const store = createPageTokenStore({ limit: 3 });
  const active = store.issue();
  const t2 = store.issue();
  const t3 = store.issue();
  // 访问 active 刷新其 LRU 顺序
  assert.equal(store.verify(active), true);
  // 签发第 4 个应淘汰最久未用的 t2，而非 active
  store.issue();
  assert.equal(store.verify(active), true);
  assert.equal(store.verify(t2), false);
  assert.equal(store.verify(t3), true);

  assert.equal(shouldIssuePageToken({ method: 'GET', headers: {} }), false);
  assert.equal(shouldIssuePageToken({ method: 'GET', headers: { 'sec-fetch-mode': 'cors' } }), false);
  assert.equal(shouldIssuePageToken({ method: 'GET', headers: {} }, { isPublicReview: true }), true);
  assert.equal(shouldIssuePageToken({ method: 'GET', headers: { 'sec-fetch-site': 'same-origin', 'sec-fetch-mode': 'cors' } }), false);
  assert.equal(shouldIssuePageToken({ method: 'GET', headers: { 'sec-fetch-site': 'same-origin', 'sec-fetch-dest': 'document', 'sec-fetch-mode': 'navigate' } }), true);
  assert.equal(shouldIssuePageToken({ method: 'GET', headers: { 'sec-fetch-site': 'cross-site', 'sec-fetch-dest': 'document', 'sec-fetch-mode': 'navigate', 'sec-fetch-user': '?1' } }), true);
  assert.equal(shouldIssuePageToken({ method: 'GET', headers: { 'sec-fetch-site': 'cross-site', 'sec-fetch-dest': 'document', 'sec-fetch-mode': 'navigate' } }), false);
  assert.equal(shouldIssuePageToken({ method: 'GET', headers: { 'sec-fetch-site': 'cross-site', 'sec-fetch-dest': 'image' } }), false);
  assert.equal(shouldIssuePageToken({ method: 'GET', headers: { 'sec-fetch-site': 'same-origin', 'sec-fetch-dest': 'empty' } }), false);
  assert.equal(shouldIssuePageToken({ method: 'POST', headers: {} }), false);

  // 显式携带 X-Miyoo-Token-Refresh: 1 的同源续签请求放行，跨站/错 Referer/子资源/无 Sec-Fetch-Site 的裸请求拦截
  assert.equal(shouldIssuePageToken({
    method: 'GET',
    headers: {
      host,
      'x-miyoo-token-refresh': '1',
      'sec-fetch-site': 'same-origin',
      'sec-fetch-dest': 'empty',
      'sec-fetch-mode': 'cors',
      referer: `${origin}/${slug}/`,
    },
  }), true);
  assert.equal(shouldIssuePageToken({
    method: 'GET',
    headers: {
      'x-miyoo-token-refresh': '1',
      'sec-fetch-site': 'same-origin',
      'sec-fetch-dest': 'empty',
      'sec-fetch-mode': 'same-origin',
    },
  }), true);
  assert.equal(shouldIssuePageToken({
    method: 'GET',
    headers: {
      'x-miyoo-token-refresh': '1',
      'sec-fetch-dest': 'empty',
      'sec-fetch-mode': 'cors',
    },
  }), false);
  assert.equal(shouldIssuePageToken({
    method: 'GET',
    headers: {
      host,
      'x-miyoo-token-refresh': '1',
      'sec-fetch-site': 'same-origin',
      'sec-fetch-dest': 'empty',
      'sec-fetch-mode': 'cors',
      referer: 'https://evil.example/page',
    },
  }), false);
  assert.equal(shouldIssuePageToken({
    method: 'GET',
    headers: {
      'x-miyoo-token-refresh': '1',
      'sec-fetch-site': 'cross-site',
      'sec-fetch-dest': 'empty',
      'sec-fetch-mode': 'cors',
    },
  }), false);
  assert.equal(shouldIssuePageToken({
    method: 'GET',
    headers: {
      'x-miyoo-token-refresh': '1',
      'sec-fetch-site': 'same-site',
      'sec-fetch-dest': 'empty',
      'sec-fetch-mode': 'cors',
    },
  }), false);
  assert.equal(shouldIssuePageToken({
    method: 'GET',
    headers: {
      'x-miyoo-token-refresh': '1',
      'sec-fetch-site': 'same-origin',
      'sec-fetch-dest': 'image',
      'sec-fetch-mode': 'no-cors',
    },
  }), false);
});

test('[代理] DNS Pinning 双栈回退、IP 字面量不传 TLS SNI、3xx 及时销毁及响应关闭中止上游', async () => {
  let slowClosed;
  const slowClosedPromise = new Promise(resolve => { slowClosed = resolve; });
  let slowStarted;
  const slowStartedPromise = new Promise(resolve => { slowStarted = resolve; });
  let redirClosed;
  const redirClosedPromise = new Promise(resolve => { redirClosed = resolve; });

  const upstream = createServer((req, res) => {
    if (req.url === '/ok.png') {
      res.writeHead(200, { 'Content-Type': 'image/png' });
      return res.end(PNG_1X1);
    }
    if (req.url === '/redir-huge') {
      res.writeHead(302, { Location: '/ok.png', 'Content-Length': '10485760' });
      res.flushHeaders();
      req.on('close', () => redirClosed());
      res.on('close', () => redirClosed());
      return;
    }
    if (req.url === '/slow') {
      res.writeHead(200, { 'Content-Type': 'image/png', 'Content-Length': String(PNG_1X1.length + 100) });
      res.write(PNG_1X1);
      slowStarted();
      req.on('close', () => slowClosed());
      res.on('close', () => slowClosed());
      return;
    }
    res.writeHead(404).end();
  });

  upstream.listen(0, '127.0.0.1');
  await once(upstream, 'listening');
  const port = upstream.address().port;

  const attemptedIps = [];
  const lookup = async hostname => {
    if (hostname === 'dual.example') {
      return [
        { address: '2606:2800:220:1:248:1893:25c8:1946', family: 6 },
        { address: '93.184.216.34', family: 4 },
      ];
    }
    return [{ address: '93.184.216.34', family: 4 }];
  };
  const createConnection = options => {
    let resolvedIp = options.host;
    if (typeof options.lookup === 'function') {
      options.lookup(options.host, {}, (_err, addr) => { resolvedIp = addr; });
    }
    attemptedIps.push(resolvedIp);
    if (resolvedIp === '2606:2800:220:1:248:1893:25c8:1946') {
      const sock = new Socket();
      queueMicrotask(() => sock.destroy(new Error('ENETUNREACH')));
      return sock;
    }
    return netConnect(port, '127.0.0.1');
  };

  const proxy = createSnapshotImageProxy({ timeoutMs: 2000, lookup, createConnection });
  const load = async () => projectData;

  try {
    // 1. 双栈首选 IPv6 不可达时自动回退到第二个已校验公网 IPv4
    const dualRes = await proxy.handle(makeReq({ boardId: 'home', url: 'http://dual.example/ok.png' }), origin, load, opts);
    assert.equal(dualRes.status, 200);
    assert.deepEqual(attemptedIps.slice(-2), ['2606:2800:220:1:248:1893:25c8:1946', '93.184.216.34']);

    // 2. 3xx 重定向未读完的大响应体应立即 destroy 释放 socket
    const redirRes = await proxy.handle(makeReq({ boardId: 'home', url: 'http://cdn.example/redir-huge' }), origin, load, opts);
    assert.equal(redirRes.status, 200);
    await Promise.race([redirClosedPromise, new Promise((_, rej) => setTimeout(() => rej(new Error('3xx socket 未销毁')), 500))]);

    // 3. 请求体读完后，客户端提前关闭 response 应中止上游请求
    const fakeRes = new EventEmitter();
    fakeRes.writableEnded = false;
    fakeRes.destroyed = false;
    const req = makeReq({ boardId: 'home', url: 'http://cdn.example/slow' });
    const slowPromise = proxy.handle(req, origin, load, { ...opts, response: fakeRes });
    await slowStartedPromise;
    fakeRes.destroyed = true;
    fakeRes.emit('close');
    const aborted = await slowPromise;
    assert.equal(aborted.status, 499);
    await Promise.race([slowClosedPromise, new Promise((_, rej) => setTimeout(() => rej(new Error('上游慢连接未中止')), 500))]);

    // 4. HTTPS 公网 IP 字面量不传 servername，域名正常传 servername
    const seenSni = [];
    const tlsProxy = createSnapshotImageProxy({
      timeoutMs: 500,
      lookup,
      createConnection: options => {
        seenSni.push({ host: options.host, servername: options.servername });
        const sock = new Socket();
        queueMicrotask(() => sock.destroy(new Error('stop')));
        return sock;
      },
    });
    await tlsProxy.handle(makeReq({ boardId: 'home', url: 'https://93.184.216.34/a.png' }), origin, load, opts);
    await tlsProxy.handle(makeReq({ boardId: 'home', url: 'https://cdn.example/a.png' }), origin, load, opts);
    assert.ok(!seenSni[0].servername, 'HTTPS IP 字面量不应设置 SNI servername');
    assert.equal(seenSni[1].servername, 'cdn.example', 'HTTPS 域名应设置 SNI servername');
  } finally {
    upstream.closeAllConnections();
    await new Promise(resolve => upstream.close(resolve));
  }
});

test('[代理] 支持安全流式解压 gzip/x-gzip/deflate/br 外链图，防御损坏流、未知编码、XSS 伪装与 Zip Bomb (Refs #121)', async () => {
  const gzipPng = gzipSync(PNG_1X1);
  const deflatePng = deflateSync(PNG_1X1);
  const brPng = brotliCompressSync(PNG_1X1);
  const gzipSpoofHtml = gzipSync(Buffer.from('<html><script>alert(1)</script></html>'));
  const gzipSvg = gzipSync(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>'));
  // 超高压缩比 Zip Bomb：6 MB 全零数据经 gzip/br 压缩后仅数 KB，解压后超过默认 5 MB 上限
  const sixMbZeros = Buffer.alloc(6 * 1024 * 1024);
  const gzipBomb = gzipSync(sixMbZeros);
  const brBomb = brotliCompressSync(sixMbZeros);
  const deflateBomb = deflateSync(sixMbZeros);
  assert.ok(gzipBomb.length < 32 * 1024, 'gzip 炸弹压缩体积应远小于 5 MB');
  assert.ok(brBomb.length < 4 * 1024, 'br 炸弹压缩体积应远小于 5 MB');

  const upstream = createServer((req, res) => {
    if (req.url === '/gzip.png') {
      res.writeHead(200, { 'Content-Type': 'image/png', 'Content-Encoding': 'gzip' });
      return res.end(gzipPng);
    }
    if (req.url === '/x-gzip.png') {
      res.writeHead(200, { 'Content-Type': 'image/png', 'Content-Encoding': 'x-gzip' });
      return res.end(gzipPng);
    }
    if (req.url === '/deflate.png') {
      res.writeHead(200, { 'Content-Type': 'image/png', 'Content-Encoding': 'deflate' });
      return res.end(deflatePng);
    }
    if (req.url === '/br.png') {
      res.writeHead(200, { 'Content-Type': 'image/png', 'Content-Encoding': 'br' });
      return res.end(brPng);
    }
    if (req.url === '/corrupt-gzip.png') {
      res.writeHead(200, { 'Content-Type': 'image/png', 'Content-Encoding': 'gzip' });
      return res.end(Buffer.from('not-valid-gzip-stream'));
    }
    if (req.url === '/corrupt-br.png') {
      res.writeHead(200, { 'Content-Type': 'image/png', 'Content-Encoding': 'br' });
      return res.end(Buffer.from([0xff, 0xff, 0xff, 0xff]));
    }
    if (req.url === '/corrupt-deflate.png') {
      res.writeHead(200, { 'Content-Type': 'image/png', 'Content-Encoding': 'deflate' });
      return res.end(Buffer.from('not-valid-deflate'));
    }
    if (req.url === '/unknown-enc.png') {
      res.writeHead(200, { 'Content-Type': 'image/png', 'Content-Encoding': 'zstd' });
      return res.end(PNG_1X1);
    }
    if (req.url === '/stacked-enc.png') {
      res.writeHead(200, { 'Content-Type': 'image/png', 'Content-Encoding': 'gzip, gzip' });
      return res.end(gzipSync(gzipPng));
    }
    if (req.url === '/gzip-svg') {
      res.writeHead(200, { 'Content-Type': 'image/svg+xml', 'Content-Encoding': 'gzip' });
      return res.end(gzipSvg);
    }
    if (req.url === '/gzip-spoof.png') {
      res.writeHead(200, { 'Content-Type': 'image/png', 'Content-Encoding': 'gzip' });
      return res.end(gzipSpoofHtml);
    }
    if (req.url === '/bomb-gzip.png') {
      res.writeHead(200, { 'Content-Type': 'image/png', 'Content-Encoding': 'gzip' });
      return res.end(gzipBomb);
    }
    if (req.url === '/bomb-br.png') {
      res.writeHead(200, { 'Content-Type': 'image/png', 'Content-Encoding': 'br' });
      return res.end(brBomb);
    }
    if (req.url === '/bomb-deflate.png') {
      res.writeHead(200, { 'Content-Type': 'image/png', 'Content-Encoding': 'deflate' });
      return res.end(deflateBomb);
    }
    if (req.url === '/oversized-compressed.png') {
      res.writeHead(200, { 'Content-Type': 'image/png', 'Content-Encoding': 'gzip' });
      res.write(gzipPng);
      res.write(Buffer.alloc(2048));
      return res.end();
    }
    res.writeHead(404).end();
  });

  upstream.listen(0, '127.0.0.1');
  await once(upstream, 'listening');
  const port = upstream.address().port;

  const lookup = async () => [{ address: '93.184.216.34', family: 4 }];
  const createConnection = () => netConnect(port, '127.0.0.1');
  const load = async () => projectData;

  const proxy = createSnapshotImageProxy({ timeoutMs: 2000, lookup, createConnection });
  const call = url => proxy.handle(makeReq({ boardId: 'home', url }), origin, load, opts);

  const smallLimitProxy = createSnapshotImageProxy({ maxBytes: 512, timeoutMs: 2000, lookup, createConnection });
  const callSmall = url => smallLimitProxy.handle(makeReq({ boardId: 'home', url }), origin, load, opts);

  try {
    // 1. 合法 gzip / x-gzip / deflate / br 压缩图片正常解压并返回 200
    for (const path of ['/gzip.png', '/x-gzip.png', '/deflate.png', '/br.png']) {
      const res = await call(`http://cdn.example${path}`);
      assert.equal(res.status, 200, `${path} 应正常解压返回 200`);
      assert.equal(res.headers['Content-Type'], 'image/png');
      assert.deepEqual(res.body, PNG_1X1, `${path} 解压内容应与原始 PNG 一致`);
    }

    // 2. 损坏压缩流与不支持/叠加编码返回 502
    for (const path of ['/corrupt-gzip.png', '/corrupt-br.png', '/corrupt-deflate.png', '/unknown-enc.png', '/stacked-enc.png']) {
      const res = await call(`http://cdn.example${path}`);
      assert.equal(res.status, 502, `${path} 应返回 502`);
    }

    // 3. 压缩后的 SVG 与伪装为 PNG 的 HTML 均返回 415，XSS 防护不降级
    assert.equal((await call('http://cdn.example/gzip-svg')).status, 415);
    assert.equal((await call('http://cdn.example/gzip-spoof.png')).status, 415);

    // 4. Zip Bomb（压缩体仅数 KB 但解压超 5 MB）立即被流式拦截返回 413
    for (const path of ['/bomb-gzip.png', '/bomb-br.png', '/bomb-deflate.png']) {
      const res = await call(`http://cdn.example${path}`);
      assert.equal(res.status, 413, `${path} 应被流式拦截返回 413`);
    }

    // 5. 压缩输入流本身超出 maxBytes 同样立即拦截返回 413
    assert.equal((await callSmall('http://cdn.example/oversized-compressed.png')).status, 413);
  } finally {
    upstream.closeAllConnections();
    await new Promise(resolve => upstream.close(resolve));
  }
});
