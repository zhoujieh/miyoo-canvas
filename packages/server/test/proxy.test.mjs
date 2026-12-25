import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import http from 'node:http';
import { brotliCompressSync, deflateSync, gzipSync } from 'node:zlib';
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { start } from '../src/server.mjs';
import { frameSources, proxyRuntime, resolveProxyBoardContext, rewriteSafeAreaCss, rewriteSafeAreaHtml, rewriteSetCookie, stripQueryParamRaw } from '../src/proxy.mjs';

const example = new URL('./fixtures/schema-v0/canvas/', import.meta.url);
const protocolKey = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

async function fixture(t, serve = (req, res) => res.end(req.url)) {
  const base = await mkdtemp(path.join(tmpdir(), 'miyoo-proxy-'));
  const project = path.join(base, 'project');
  const desc = path.join(project, 'canvas');
  const profileDir = path.join(base, 'profile');
  await Promise.all([cp(example, desc, { recursive: true }), mkdir(profileDir)]);
  const upstream = http.createServer(serve);
  upstream.listen(0, '127.0.0.1');
  await once(upstream, 'listening');
  const port = upstream.address().port;
  const origin = 'http://127.0.0.1:' + port;
  const service = { id: 'shop-web', origin, aliases: ['http://localhost:' + port] };
  const profile = { schema: 'miyoo/0', id: 'demo', services: [service] };
  const configure = () => writeFile(path.join(profileDir, 'profile.json'), JSON.stringify(profile));
  await configure();
  const app = await start({ project, profile: profileDir, port: 0 });
  const address = app.server.address();
  const canvasHost = new URL(app.origin).host;
  const host = `shop-web.${app.slug}.${canvasHost}`;
  const proxyOrigin = 'http://' + host;

  t.after(async () => {
    app.server.closeAllConnections();
    upstream.closeAllConnections();
    await Promise.all([app.close(), new Promise(resolve => upstream.close(resolve))]);
    await rm(base, { recursive: true, force: true });
  });
  function open(url, { method = 'GET', headers, body } = {}) {
    return new Promise((resolve, reject) => {
      const request = http.request({ host: address.address, port: address.port, path: url, method,
        headers: { Host: host, ...headers },
      }, resolve);
      request.on('error', reject);
      request.end(body);
    });
  }
  async function request(url, options) {
    const response = await open(url, options);
    const chunks = [];
    for await (const chunk of response) chunks.push(chunk);
    return { status: response.statusCode, headers: response.headers, body: Buffer.concat(chunks) };
  }
  return { app, desc, upstream, origin, address, proxyOrigin, host, canvasHost, service, profile, configure, open, request };
}

test('[代理] 代理剥离旧画板参数只处理首个问号后的键，不改写值和原始编码', () => {
  const query = '?name=a%20b&flag&v=~&&term=why?';
  assert.equal(stripQueryParamRaw(query + '&%5F_miyoo_board=a', '__miyoo_board'), query);
});

test('[鉴权] 代理 Host 精确匹配、请求头改写、响应错误与回环监听', async t => {
  const f = await fixture(t, (req, res) => res.end(JSON.stringify({ headers: req.headers, url: req.url })));
  assert.equal(f.address.address, '127.0.0.1');
  const result = await f.request('/items?q=1', { headers: {
    Origin: f.proxyOrigin, Referer: f.proxyOrigin + '/ref?q=2', 'Accept-Encoding': 'gzip',
  } });
  assert.equal(result.status, 200);
  const { headers, url } = JSON.parse(result.body);
  assert.equal(headers.host, new URL(f.origin).host);
  assert.equal(headers.origin, f.origin);
  assert.equal(headers.referer, f.origin + '/ref?q=2');
  assert.equal(headers['accept-encoding'], 'identity');
  assert.equal(url, '/items?q=1');
  for (const badHost of ['localhost:' + f.address.port, f.host + '1', 'a.b.' + f.host, 'xn--bad.' + f.host, 'a--b.' + f.host, `other.${f.app.slug}.` + f.canvasHost, `other--demo.` + f.canvasHost]) {
    assert.equal((await f.request('/', { headers: { Host: badHost } })).status, 421);
  }
  assert.equal((await f.request('/', { headers: { Host: 'sub.' + f.host } })).status, 503);
  f.service.proxy = false;
  await f.configure();
  assert.equal((await f.request('/')).status, 421);
  f.service.proxy = true;
  await f.configure();
  await new Promise(resolve => f.upstream.close(resolve));
  assert.equal((await f.request('/')).status, 502);
});

test('[隔离] 来源和别名跨服务重叠拒绝，非回环来源拒绝代理', async t => {
  const f = await fixture(t);
  const config = () => f.request('/' + f.app.slug + '/api/canvas', { headers: { Host: f.canvasHost } });
  f.profile.services.push({ id: 'other', origin: f.service.aliases[0] });
  await f.configure();
  assert.equal((await f.request('/')).status, 421);
  let result = await config();
  assert.equal(result.status, 422);
  assert.ok(JSON.parse(result.body).diagnostics.some(item => item.code === 'SERVICE_ORIGIN_OVERLAP'));
  f.profile.services.pop();
  f.service.origin = 'http://external.invalid';
  await f.configure();
  assert.equal((await f.request('/')).status, 421);
  result = await config();
  assert.equal(result.status, 422);
  assert.ok(JSON.parse(result.body).diagnostics.some(item => item.code === 'ORIGIN_NOT_LOOPBACK'));
});

test('[隔离] 多策略 CSP、隔离头、Cookie 与保留其余响应指令', async t => {
  const f = await fixture(t, (req, res) => {
    res.writeHead(200, {
      'X-Frame-Options': 'DENY', 'Origin-Agent-Cluster': '?0',
      'Content-Security-Policy': ["script-src 'self'; frame-ancestors 'none'; sandbox allow-scripts",
        "frame-ancestors 'none', default-src 'none'; style-src 'self'"],
      'Set-Cookie': ['first=1; DoMain=localhost; SameSite=Lax', 'second=2; Path=/; domain=localhost; HttpOnly'],
    }).end();
  });
  let { headers } = await f.request('/');
  assert.equal(headers['x-frame-options'], undefined);
  assert.equal(headers['content-security-policy'], "script-src 'self'; sandbox allow-scripts, default-src 'none'; style-src 'self'");
  assert.equal(headers['origin-agent-cluster'], '?1');
  assert.deepEqual(headers['set-cookie'], [
    `first=1; Domain=${f.app.slug}.miyoo.localhost; SameSite=Lax`,
    `second=2; Path=/; Domain=${f.app.slug}.miyoo.localhost; HttpOnly`,
  ]);
  f.profile.policy = { stripFrameHeaders: false, stripCspSandbox: true };
  f.service.originAgentCluster = false;
  await f.configure();
  ({ headers } = await f.request('/'));
  assert.equal(headers['x-frame-options'], 'DENY');
  assert.equal(headers['content-security-policy'], "script-src 'self'; frame-ancestors 'none', frame-ancestors 'none', default-src 'none'; style-src 'self'");
  assert.equal(headers['origin-agent-cluster'], undefined);
});

test('[代理] 仅改写本服务或别名重定向，外部 Location 原样透传', async t => {
  const f = await fixture(t, (req, res) => {
    const location = {
      '/go/relative': '../items?q=1#top',
      '/origin': f.origin + '/items?q=1#top',
      '/alias': f.service.aliases[0] + '/items?q=1#top',
      '/outside': 'https://external.invalid/items?q=1#top',
      '/other-port': 'http://localhost:1/items?q=1#top',
    }[req.url];
    res.writeHead(302, { Location: location }).end();
  });
  for (const route of ['/go/relative', '/origin', '/alias']) {
    const result = await f.request(route);
    assert.equal(result.status, 302);
    assert.equal(result.headers.location, f.proxyOrigin + '/items?q=1#top');
  }
  assert.equal((await f.request('/outside')).headers.location, 'https://external.invalid/items?q=1#top');
  assert.equal((await f.request('/other-port')).headers.location, 'http://localhost:1/items?q=1#top');
});

test('[代理] 仅为未压缩 HTML 注入桥并复制 CSP nonce，桥脚本端点只读', async t => {
  let calls = 0;
  const f = await fixture(t, (req, res) => {
    calls += 1;
    res.setHeader('Content-Type', 'text/html');
    if (req.url === '/encoded') res.setHeader('Content-Encoding', 'gzip');
    if (req.url === '/nonce') res.setHeader('Content-Security-Policy', "default-src 'nonce-dGVzdCs='");
    if (req.url === '/markup') return res.end("<script nonce='a\"<&'>void 0</script>");
    if (req.url === '/empty-csp') res.setHeader('Content-Security-Policy', "frame-ancestors 'none'");
    res.end('<!doctype html><html><!-- <head> --><head data-test=">"><title>标题</title></head></html>');
  });
  const { body, headers } = await f.request('/nonce');
  assert.match(body.toString(), /<head data-test=">"><script src="\/__miyoo\/bridge.js" [^>]+ nonce="dGVzdCs="><\/script><title>标题/);
  assert.equal(headers['transfer-encoding'], undefined);
  assert.equal(Number(headers['content-length']), body.length);
  assert.match((await f.request('/markup')).body.toString(), /nonce="a&quot;&lt;&amp;"><\/script><script/);
  assert.equal((await f.request('/empty-csp')).headers['content-security-policy'], undefined);
  assert.doesNotMatch((await f.request('/encoded')).body.toString(), /__miyoo/);
  assert.equal((await f.request('/nonce', { method: 'HEAD' })).body.length, 0);
  const expected = calls;
  const script = await f.request('/__miyoo/bridge.js');
  assert.match(script.headers['content-type'], /^text\/javascript; charset=utf-8/);
  assert.equal(script.headers['cache-control'], 'public, max-age=0, must-revalidate');
  assert.match(script.headers.etag ?? '', /^"[0-9a-f]{16}"$/);
  assert.equal(script.headers['x-content-type-options'], 'nosniff');
  assert.match(script.body.toString(), /miyoo-bridge\/1/);
  const script304 = await f.request('/__miyoo/bridge.js', { headers: { 'If-None-Match': script.headers.etag } });
  assert.equal(script304.status, 304);
  assert.equal(script304.headers.etag, script.headers.etag);
  assert.equal(script304.body.length, 0);
  const scriptWeak304 = await f.request('/__miyoo/bridge.js', { headers: { 'If-None-Match': 'W/' + script.headers.etag } });
  assert.equal(scriptWeak304.status, 304);
  const scriptMiss = await f.request('/__miyoo/bridge.js', { headers: { 'If-None-Match': '"0000000000000000"' } });
  assert.equal(scriptMiss.status, 200);
  assert.equal((await f.request('/__miyoo/bridge.js', { method: 'HEAD' })).body.length, 0);
  assert.equal((await f.request('/__miyoo/bridge.js', { method: 'OPTIONS' })).status, 405);
  assert.equal(calls, expected);
});

test('[代理] Trusted Types 禁止内联引导时走静态外部脚本，跨源请求不能消费上下文', async t => {
  const csp = "script-src 'self'; connect-src 'none'; require-trusted-types-for 'script'; trusted-types 'none'";
  const f = await fixture(t, (_req, res) => res.writeHead(200, {
    'Content-Type': 'text/html', 'Content-Security-Policy': csp,
  }).end('<!doctype html><head><script src="/app.js"></script></head>'));
  const raw = JSON.parse(await readFile(path.join(f.desc, 'canvas.json'), 'utf8'));
  const boardId = raw.scenes.find(s => s.source?.service === 'shop-web').id;
  const page = await f.request('/web', { headers: { 'Sec-Fetch-Dest': 'iframe' } });
  assert.equal(page.headers['content-security-policy'], csp);
  const html = page.body.toString();
  const nonce = /data-miyoo-frame="([^"]+)"/.exec(html)?.[1];
  assert.ok(nonce);
  const scriptPath = '/__miyoo/bridge.js?frame=' + nonce;
  assert.match(html, /<script src="\/__miyoo\/frame.js" [^>]*><\/script><script src="\/__miyoo\/bridge.js\?frame=/);
  assert.ok(html.includes(scriptPath) && html.indexOf(scriptPath) < html.indexOf('/app.js'));
  assert.doesNotMatch(html, /data-miyoo-board=|document\.write/);
  const bind = await f.request('/api/frame-context', { method: 'POST', headers: {
    Host: f.canvasHost, Origin: f.app.origin, 'Sec-Fetch-Site': 'same-origin',
    'X-Miyoo-Frame': nonce, 'X-Miyoo-Origin': f.proxyOrigin, 'X-Miyoo-Board': encodeURIComponent(boardId),
  } });
  assert.equal(bind.status, 204);
  const script = site => f.request(scriptPath, { headers: { 'Sec-Fetch-Site': site, 'Sec-Fetch-Dest': 'script' } });
  assert.doesNotMatch((await script('cross-site')).body.toString(), /^Object.assign/);
  const bridge = await script('same-origin');
  assert.equal(bridge.headers['cross-origin-resource-policy'], 'same-origin');
  assert.equal(bridge.headers['cache-control'], 'no-store');
  const payload = /^Object\.assign\(document.currentScript.dataset,(.+)\);/.exec(bridge.body.toString())?.[1];
  assert.equal(JSON.parse(payload).miyooBoard, boardId);
  const anonymous = (await script('same-origin')).body.toString();
  assert.doesNotMatch(anonymous, /^Object.assign|miyooContainer/);
  assert.match(anonymous, /DOMContentLoaded/);
  assert.match(anonymous, /bridge\.js\?tools/);
  const tools = await f.request('/__miyoo/bridge.js?tools');
  assert.equal(tools.headers['cross-origin-resource-policy'], 'same-origin');
  assert.equal(tools.headers['cache-control'], 'public, max-age=0, must-revalidate');
  assert.match(tools.headers.etag ?? '', /^"[0-9a-f]{16}"$/);
  const tools304 = await f.request('/__miyoo/bridge.js?tools', { headers: { 'If-None-Match': tools.headers.etag } });
  assert.equal(tools304.status, 304);
  assert.doesNotMatch(tools.body.toString(), /^Object.assign/);
});

test('[代理] JSON、二进制和 SSE 流按原始字节透传，首个事件无需等上游结束', { timeout: 5000 }, async t => {
  let finish;
  const binary = Buffer.from([0, 1, 0xff, 0x80]);
  const f = await fixture(t, (req, res) => {
    if (req.url === '/json') return res.writeHead(200, { 'Content-Type': 'application/json' }).end('{"ok":true}');
    if (req.url === '/binary') return res.writeHead(200, { 'Content-Type': 'application/octet-stream' }).end(binary);
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.write('data: first\n\n');
    finish = () => res.end('data: second\n\n');
  });
  assert.equal((await f.request('/json')).body.toString(), '{"ok":true}');
  assert.deepEqual((await f.request('/binary')).body, binary);
  const stream = await f.open('/events');
  t.after(() => stream.destroy());
  const chunks = stream[Symbol.asyncIterator]();
  try {
    assert.equal((await chunks.next()).value.toString(), 'data: first\n\n');
    finish();
    assert.equal((await chunks.next()).value.toString(), 'data: second\n\n');
    assert.equal((await chunks.next()).done, true);
  } finally {
    stream.destroy();
  }
});

test('[鉴权] 同源写请求直接转发上游，外站跨站写请求拒绝，旧 writes 配置兼容不拦截', async t => {
  const seen = [];
  const f = await fixture(t, (req, res) => {
    const chunks = [];
    req.on('data', chunk => chunks.push(chunk));
    req.on('end', () => {
      const body = Buffer.concat(chunks).toString('utf8');
      seen.push({ method: req.method, url: req.url, origin: req.headers.origin, referer: req.headers.referer, body });
      res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({
        method: req.method, url: req.url, body,
      }));
    });
  });
  const sendWrite = (url, opts = {}) => {
    const { method = 'POST', fetchSite, referer, body = 'ok' } = opts;
    const origin = Object.hasOwn(opts, 'origin') ? opts.origin : f.proxyOrigin;
    const headers = { 'Content-Length': Buffer.byteLength(body) };
    if (origin !== undefined) headers.Origin = origin;
    if (fetchSite !== undefined) headers['Sec-Fetch-Site'] = fetchSite;
    if (referer !== undefined) headers.Referer = referer;
    return f.request(url, { method, headers, body });
  };

  // 未配置 writes 时，同源 POST/PUT/PATCH/DELETE 均直接转发上游，并改写 Origin/Referer。
  for (const [method, url, body] of [
    ['POST', '/api/save?step=1', '{"a":1}'],
    ['PUT', '/api/items/42', '{"name":"demo"}'],
    ['PATCH', '/api/items/42', '{"ok":true}'],
    ['DELETE', '/api/items/42', ''],
  ]) {
    const res = await sendWrite(url, {
      method,
      fetchSite: 'same-origin',
      referer: f.proxyOrigin + '/page?__miyoo_board=b1',
      body,
    });
    assert.equal(res.status, 200, `${method} ${url}`);
    assert.deepEqual(JSON.parse(res.body.toString('utf8')), { method, url, body });
    assert.equal(seen.at(-1).origin, f.origin);
    assert.equal(seen.at(-1).referer, f.origin + '/page');
  }
  assert.equal((await f.request('/api', { method: 'OPTIONS' })).status, 200);

  // 外站跨站、宿主域、上游源、缺 Origin、opaque null 及非 same-origin 的 Sec-Fetch-Site 均拒绝且不到达上游。
  const upstreamCallsBeforeReject = seen.length;
  for (const opts of [
    { origin: 'http://outside.invalid' },
    { origin: 'https://evil.example', method: 'PUT' },
    { origin: 'https://evil.example', method: 'DELETE' },
    { origin: f.origin },
    { origin: 'http://' + f.canvasHost },
    { origin: 'null' },
    { origin: undefined },
    { origin: f.proxyOrigin, fetchSite: 'cross-site' },
    { origin: f.proxyOrigin, fetchSite: 'same-site' },
  ]) {
    const blocked = await sendWrite('/api/save', opts);
    assert.equal(blocked.status, 403, JSON.stringify(opts));
  }
  assert.equal(seen.length, upstreamCallsBeforeReject);

  // 旧配置 writes (mode: 'block' 或 mode: 'allow' + allow[]) 加载不报错，且不再拦截同源写请求。
  for (const legacyWrites of [
    { mode: 'block' },
    { mode: 'allow', allow: [{ method: 'POST', path: '/exact', match: 'exact' }] },
  ]) {
    f.service.writes = legacyWrites;
    await f.configure();
    const canvasRes = await f.request('/' + f.app.slug + '/api/canvas', { headers: { Host: f.canvasHost } });
    assert.equal(canvasRes.status, 200);
    assert.deepEqual((JSON.parse(canvasRes.body).diagnostics ?? []).filter(d => d.level === 'error'), []);
    for (const method of ['POST', 'PUT', 'DELETE']) {
      const ok = await sendWrite('/unlisted/path', { method, body: 'legacy' });
      assert.equal(ok.status, 200, `${JSON.stringify(legacyWrites)} ${method}`);
    }
    assert.equal((await sendWrite('/unlisted/path', { origin: 'http://outside.invalid' })).status, 403);
  }
});

test('[代理] WebSocket 升级校验 Host，改写上游来源并双向传输帧', { timeout: 5000 }, async t => {
  const f = await fixture(t);
  const key = Buffer.alloc(16, 1).toString('base64');
  const accept = createHash('sha1').update(key + protocolKey).digest('base64');
  let seen;
  f.upstream.on('upgrade', (req, socket) => {
    seen = req.headers;
    socket.on('end', () => socket.destroy());
    socket.write('HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Accept: ' + accept + '\r\n\r\n');
    socket.once('data', data => {
      const mask = data.subarray(2, 6);
      const echo = data.subarray(6).map((byte, index) => byte ^ mask[index % 4]);
      socket.write(Buffer.concat([Buffer.from([0x81, echo.length]), echo]));
    });
  });
  function connect(host) {
    return new Promise((resolve, reject) => {
      const req = http.get({ hostname: f.address.address, port: f.address.port, path: '/hmr', headers: {
        Host: host, Origin: f.proxyOrigin, Connection: 'Upgrade', Upgrade: 'websocket',
        'Sec-WebSocket-Key': key, 'Sec-WebSocket-Version': '13',
      } });
      req.on('upgrade', (res, socket) => resolve({ res, socket }));
      req.on('response', res => { res.resume(); reject(new Error('升级返回 ' + res.statusCode)); });
      req.on('error', reject);
    });
  }
  await assert.rejects(connect(f.canvasHost), { code: 'ECONNRESET' });
  await assert.rejects(connect('other--demo.' + f.canvasHost), { code: 'ECONNRESET' });
  const { res, socket } = await connect(f.host);
  try {
    assert.equal(res.statusCode, 101);
    assert.equal(seen.origin, f.origin);
    assert.equal(seen.host, new URL(f.origin).host);
    const mask = Buffer.from([1, 2, 3, 4]);
    const payload = Buffer.from('hmr');
    const echo = once(socket, 'data');
    socket.write(Buffer.concat([Buffer.from([0x81, 0x80 | payload.length]), mask, payload.map((byte, i) => byte ^ mask[i % 4])]));
    assert.deepEqual((await echo)[0], Buffer.concat([Buffer.from([0x81, payload.length]), payload]));
  } finally {
    socket.destroy();
  }
});

test('[代理] 画布仅放行登记代理与显式直连来源，摘要隐藏本机配置', async t => {
  const f = await fixture(t);
  f.profile.codeRoot = path.join(f.desc, 'private');
  f.profile.services.push({ id: 'direct', proxy: false, origin: 'http://127.0.0.1:4321', command: 'local-only' });
  const canvasFile = path.join(f.desc, 'canvas.json');
  const canvas = JSON.parse(await readFile(canvasFile));
  canvas.scenes.push({ id: 'direct-board', source: { kind: 'url', service: 'direct', path: '/' } });
  await writeFile(canvasFile, JSON.stringify(canvas));
  await f.configure();
  const data = await f.request('/' + f.app.slug + '/api/canvas', { headers: { Host: f.canvasHost } });
  assert.equal(data.status, 200);
  const { runtime } = JSON.parse(data.body);
  assert.equal(runtime.id, 'demo');
  assert.deepEqual(runtime.policy.liveBudget, {});
  assert.doesNotMatch(JSON.stringify(runtime), /codeRoot|local-only|private|aliases/);
  assert.deepEqual(frameSources({ view: canvas }, proxyRuntime(f.profile, f.canvasHost, [], f.app.slug)).split(' ').sort(),
    [f.proxyOrigin, 'http://127.0.0.1:4321', 'https://example.invalid:443'].sort());
  assert.equal(frameSources({ view: { scenes: [] } }, proxyRuntime(undefined, f.canvasHost)), "'none'");
});

test('[代理] 安全区 CSS/HTML 改写平衡括号与注释，并正确处理压缩、超限、关闭和 PC 设备', async t => {
  const cssIn = `
    /* env(safe-area-inset-top) in comment stays */
    .a { padding-top: calc(env(safe-area-inset-top, max(8px, 1rem)) + 4px); content: "env(safe-area-inset-left)"; }
    .b { padding-bottom: constant(safe-area-inset-bottom); }
    .c { margin: env(unknown-var, 2px); }
  `;
  const cssOut = rewriteSafeAreaCss(cssIn);
  assert.match(cssOut, /\/\* env\(safe-area-inset-top\) in comment stays \*\//);
  assert.match(cssOut, /calc\(var\(--miyoo-safe-top, max\(8px, 1rem\)\) \+ 4px\)/);
  assert.match(cssOut, /content: "env\(safe-area-inset-left\)"/);
  assert.match(cssOut, /var\(--miyoo-safe-bottom, 0px\)/);
  assert.match(cssOut, /env\(unknown-var, 2px\)/);

  const htmlIn = '<!doctype html><html><head><style>.h{top:env(safe-area-inset-top)}</style><script>const x="env(safe-area-inset-top)";</script></head><body style="padding-bottom:env(safe-area-inset-bottom,10px)"></body></html>';
  const htmlOut = rewriteSafeAreaHtml(htmlIn);
  assert.match(htmlOut, /top:var\(--miyoo-safe-top, 0px\)/);
  assert.match(htmlOut, /const x="env\(safe-area-inset-top\)"/);
  assert.match(htmlOut, /style="padding-bottom:var\(--miyoo-safe-bottom,10px\)"|style="padding-bottom:var\(--miyoo-safe-bottom, 10px\)"/);

  const bigCss = '.pad{top:env(safe-area-inset-top)}\n' + '/*x*/'.repeat(1100000);
  assert.ok(Buffer.byteLength(bigCss) > 5 * 1024 * 1024);

  const seenUrls = [];
  const seenReferers = [];
  const f = await fixture(t, (req, res) => {
    seenUrls.push(req.url);
    seenReferers.push(req.headers.referer ?? '');
    if (req.url === '/redirect-same') {
      return res.writeHead(302, { Location: '/unregistered-detail?name=a%20b&flag&v=~' }).end();
    }
    if (req.url === '/redirect-ext') {
      return res.writeHead(302, { Location: 'https://example.com/outside?name=a%20b' }).end();
    }
    if (req.url === '/gz.html') {
      assert.equal(req.headers['if-none-match'], undefined);
      const raw = gzipSync('<!doctype html><html><head><meta name="viewport" content="width=device-width"></head><body style="padding-top:env(safe-area-inset-top)"></body></html>');
      return res.writeHead(200, { 'Content-Type': 'text/html', 'Content-Encoding': 'gzip', ETag: '"v1"' }).end(raw);
    }
    if (req.url === '/br.css') {
      return res.writeHead(200, { 'Content-Type': 'text/css', 'Content-Encoding': 'br' })
        .end(brotliCompressSync('.box{padding-left:env(safe-area-inset-left, 4px)}'));
    }
    if (req.url === '/deflate.css') {
      return res.writeHead(200, { 'Content-Type': 'text/css', 'Content-Encoding': 'deflate' })
        .end(deflateSync('.box{padding-right:constant(safe-area-inset-right)}'));
    }
    if (req.url === '/big.css') {
      return res.writeHead(200, { 'Content-Type': 'text/css' }).end(bigCss);
    }
    res.writeHead(200, { 'Content-Type': 'text/css' }).end('.plain{padding-top:env(safe-area-inset-top)}');
  });

  // 默认配置下（example 中有 phone 场景）改写压缩 HTML/CSS 并剥离 ETag/Content-Encoding
  const gz = await f.request('/gz.html', { headers: { 'If-None-Match': '"v1"', Accept: 'text/html' } });
  const gzText = gz.body.toString('utf8');
  assert.equal(gz.headers['content-encoding'], undefined);
  assert.equal(gz.headers.etag, undefined);
  assert.match(gzText, /viewport-fit=cover/);
  assert.match(gzText, /id="miyoo-safe-style"/);
  assert.match(gzText, /padding-top:var\(--miyoo-safe-top, 0px\)/);

  const br = await f.request('/br.css', { headers: { Accept: 'text/css' } });
  assert.equal(br.headers['content-encoding'], undefined);
  assert.equal(br.headers['cache-control'], 'private, no-cache');
  assert.match(br.headers.etag ?? '', /^W\/"[0-9a-f]{16}-sa"$/);
  assert.match(br.body.toString('utf8'), /var\(--miyoo-safe-left, 4px\)/);

  const def = await f.request('/deflate.css', { headers: { Accept: 'text/css' } });
  assert.match(def.body.toString('utf8'), /var\(--miyoo-safe-right, 0px\)/);

  // 超过 5 MiB 不改写，原样流式透传且在 runtime 中标记超限服务
  const big = await f.request('/big.css');
  assert.equal(big.body.toString('utf8'), bigCss);
  const runtimeAfterBig = JSON.parse((await f.request('/' + f.app.slug + '/api/canvas', { headers: { Host: f.canvasHost } })).body).runtime;
  assert.ok(runtimeAfterBig.oversizedServices.includes('shop-web'));

  // 服务级关闭 safeAreaRewrite
  f.service.safeAreaRewrite = false;
  await f.configure();
  const offCss = await f.request('/plain.css');
  assert.equal(offCss.body.toString('utf8'), '.plain{padding-top:env(safe-area-inset-top)}');

  // 重新开启后：容器适配器经桥脚本属性下发，页面自己声明的 cover 单独标记；不再有 safeAreaMode。
  f.service.safeAreaRewrite = true;
  f.service.container = {
    kind: 'app', defaults: { clientType: 'ios', version: '3000' }, query: { client_type: '${clientType}' },
    userAgentAppend: ' Probe/1', fullscreen: { param: 'navigatorType' }, presentation: { param: 'present' },
    storage: { statusBarCache: '{"statusBarHeight":${top},"bottomSafeHeight":${bottom}}' },
    bridge: { global: 'Bridge', handlers: {}, legacy: { webkitHandler: 'webViewApp', calls: { 29: { action: 'back' } } } },
  };
  await f.configure();
  const exampleCanvas = JSON.parse(await readFile(path.join(f.desc, 'canvas.json'), 'utf8'));
  const firstSceneId = exampleCanvas.scenes.find(s => s.source?.service === 'shop-web').id;
  async function bindDocument(id) {
    const page = await f.open('/gz.html', { headers: { 'Sec-Fetch-Dest': 'iframe' } });
    const stream = page[Symbol.asyncIterator]();
    let prefix = '';
    while (!prefix.includes('</script>')) {
      const { value, done } = await stream.next();
      assert.equal(done, false);
      prefix += value.toString();
    }
    const nonce = /data-miyoo-frame="([^"]+)"/.exec(prefix)?.[1];
    assert.ok(nonce);
    assert.equal(page.headers['cache-control'], 'no-store');
    assert.equal(page.headers['content-length'], undefined);
    assert.doesNotMatch(prefix, /data-miyoo-(?:board=|container|safe-mode|scene-mode|declared-cover)|<body|document\.write/);
    const bind = (extra = {}) => f.request('/api/frame-context', {
      method: 'POST', headers: {
        Host: f.canvasHost, Origin: f.app.origin, 'Sec-Fetch-Site': 'same-origin',
        'X-Miyoo-Origin': f.proxyOrigin, 'X-Miyoo-Frame': nonce, 'X-Miyoo-Board': encodeURIComponent(id),
        ...extra,
      },
    });
    assert.equal((await bind({ Host: f.host })).status, 421);
    assert.equal((await bind({ Origin: f.proxyOrigin })).status, 403);
    assert.equal((await bind({ 'X-Miyoo-Origin': f.origin })).status, 404);
    const release = /data-miyoo-release="([^"]+)"/.exec(prefix)?.[1];
    assert.match(release, /^[a-f0-9]{36}$/);
    assert.equal((await bind({ 'X-Miyoo-Frame': release, Origin: f.proxyOrigin })).status, 403);
    assert.equal((await bind()).status, 204);
    assert.equal((await bind()).status, 404);
    let rest = '';
    for await (const chunk of stream) rest += chunk.toString();
    assert.match(rest, /^<script src="\/__miyoo\/bridge\.js[^"]*".*?<\/script><meta/);
    const miyooBoard = /data-miyoo-board="([^"]*)"/.exec(rest)?.[1];
    if (!miyooBoard) {
      assert.doesNotMatch(rest, /data-miyoo-container/);
      assert.match(rest, / async fetchpriority="low"/);
      return null;
    }
    return {
      miyooBoard,
      miyooContainer: /data-miyoo-container="([^"]*)"/.exec(rest)?.[1].replaceAll('&quot;', '"') ?? 'null',
      miyooStack: /data-miyoo-stack="true"/.test(rest),
      miyooSafeArea: /data-miyoo-safe-area="([^"]*)"/.exec(rest)?.[1].replaceAll('&quot;', '"'),
    };
  }
  const { miyooContainer: containerAttr, miyooStack: firstStack } = await bindDocument(firstSceneId);
  assert.equal(firstStack, true, '适配器声明 App 容器的手机画板同步声明页面栈');
  assert.deepEqual(JSON.parse(containerAttr), {
    kind: 'app', userAgentAppend: ' Probe/1', fullscreen: { param: 'navigatorType' }, presentation: { param: 'present' },
    query: { client_type: '${clientType}' },
    storage: { statusBarCache: '{"statusBarHeight":${top},"bottomSafeHeight":${bottom}}' },
    bridge: { global: 'Bridge', handlers: {}, legacy: { webkitHandler: 'webViewApp', calls: { 29: { action: 'back' } } } },
    vars: { clientType: 'ios', version: '3000' },
  });
  const runtimeSummary = JSON.parse((await f.request('/' + f.app.slug + '/api/canvas', { headers: { Host: f.canvasHost } })).body).runtime.services.find(item => item.id === 'shop-web');
  assert.equal(runtimeSummary.safeAreaMode, undefined);
  assert.equal(runtimeSummary.container?.kind, 'app');
  assert.equal(runtimeSummary.container.fullscreenParam, 'navigatorType');
  assert.equal(runtimeSummary.container.clientType, 'ios');

  // 同一来源的多个画板由宿主确认，URL 不再提供身份。
  const multiCanvasFile = path.join(f.desc, 'canvas.json');
  const savedCanvas = JSON.parse(await readFile(multiCanvasFile, 'utf8'));
  const multiCanvas = {
    ...savedCanvas,
    links: [],
    scenes: [
      { id: 'phone-app', device: 'iphone-16-pro', source: { kind: 'url', service: 'shop-web', path: '/gz.html' } },
      { id: 'ipad-app', device: 'ipad-air-11', source: { kind: 'url', service: 'shop-web', path: '/gz.html' } },
      { id: 'browser-app', device: 'iphone-16-pro', context: { host: 'browser' }, source: { kind: 'url', service: 'shop-web', path: '/gz.html' } },
      { id: 'single-app', device: 'iphone-16-pro', context: { navigation: 'single' }, source: { kind: 'url', service: 'shop-web', path: '/gz.html' } },
    ],
  };
  await writeFile(multiCanvasFile, JSON.stringify(multiCanvas));
  const ipadCtx = await bindDocument('ipad-app');
  assert.equal(ipadCtx.miyooBoard, 'ipad-app');
  assert.deepEqual(JSON.parse(ipadCtx.miyooSafeArea), { top: 24, right: 0, bottom: 20, left: 0 });
  assert.equal(await bindDocument('other-board'), null);
  const spoof = await f.request('/gz.html?__miyoo_board=ipad-app', { headers: { 'Sec-Fetch-Dest': 'iframe' } });
  assert.doesNotMatch(spoof.body.toString(), /ipad-app|data-miyoo-board/);
  assert.doesNotMatch(seenUrls.at(-1), /__miyoo_board/);
  // 业务查询串原样保留，不重新编码；Referer 里的 __miyoo_board 被剥离。
  await f.request('/gz.html?name=a%20b&__miyoo_board=ipad-app&flag&v=~', {
    headers: { Accept: 'text/html', Referer: f.proxyOrigin + '/prev?name=a%20b&__miyoo_board=ipad-app&flag&v=~' },
  });
  assert.equal(seenUrls.at(-1), '/gz.html?name=a%20b&flag&v=~');
  assert.equal(seenReferers.at(-1), f.origin + '/prev?name=a%20b&flag&v=~');
  // 模糊请求（多画板同路径、无 __miyoo_board）不猜测首个画板，不注入 container。
  const ambiguousCtx = resolveProxyBoardContext({ canvas: multiCanvas }, f.service, null, '/gz.html');
  assert.equal(ambiguousCtx.ambiguous, true);
  assert.equal(ambiguousCtx.boardId, '');
  const ambiguousHtml = (await f.request('/gz.html', { headers: { Accept: 'text/html' } })).body.toString('utf8');
  assert.doesNotMatch(ambiguousHtml, /data-miyoo-container/);
  assert.doesNotMatch(ambiguousHtml, /data-miyoo-board=/);
  const reload = await f.request('/gz.html', {
    headers: { 'Sec-Fetch-Dest': 'iframe', Referer: f.proxyOrigin + '/prev?__miyoo_board=phone-app' },
  });
  assert.match(reload.body.toString(), /data-miyoo-frame=/);
  assert.doesNotMatch(reload.body.toString(), /data-miyoo-(?:container|board)=/);
  const uniquePath = resolveProxyBoardContext({ canvas: { scenes: [multiCanvas.scenes[0]] } }, f.service, null, '/gz.html');
  assert.equal(uniquePath.boardId, '', '即使路径唯一，刷新时也不猜测身份');
  assert.equal(uniquePath.canBind, true);
  // 重定向仅改写登记的来源，原始参数不变，任何跳转均不附加身份。
  const sameRedirect = await f.request('/redirect-same?__miyoo_board=ipad-app');
  assert.equal(sameRedirect.status, 302);
  assert.equal(sameRedirect.headers.location, f.proxyOrigin + '/unregistered-detail?name=a%20b&flag&v=~');
  const extRedirect = await f.request('/redirect-ext?__miyoo_board=ipad-app');
  assert.equal(extRedirect.status, 302);
  assert.equal(extRedirect.headers.location, 'https://example.com/outside?name=a%20b');
  // host: browser 时不注入 container（避免写 localStorage）。
  assert.equal(JSON.parse((await bindDocument('browser-app')).miyooContainer), null);
  // 页面栈标记与画布 isStackActive 同源：手机和平板 App 为 true，browser 与 navigation: single 为 false。
  assert.equal((await bindDocument('phone-app')).miyooStack, true);
  assert.equal((await bindDocument('ipad-app')).miyooStack, true);
  assert.equal((await bindDocument('browser-app')).miyooStack, false);
  assert.equal((await bindDocument('single-app')).miyooStack, false);
  // match: 'explicit-app' 时仅对显式声明 context.host: app-ios / app-android 的画板注入 container 与页面栈。
  f.service.container = { ...f.service.container, match: 'explicit-app' };
  await f.configure();
  const explicitCanvas = {
    ...savedCanvas,
    scenes: [
      ...savedCanvas.scenes,
      { id: 'explicit-ios', device: 'iphone-16-pro', context: { host: 'app-ios' }, source: { kind: 'url', service: 'shop-web', path: '/gz.html' } },
      { id: 'explicit-web', device: 'iphone-16-pro', source: { kind: 'url', service: 'shop-web', path: '/gz.html' } },
    ],
  };
  await writeFile(multiCanvasFile, JSON.stringify(explicitCanvas));
  const explicitIos = await bindDocument('explicit-ios');
  const explicitWeb = await bindDocument('explicit-web');
  assert.equal(JSON.parse(explicitIos.miyooContainer)?.kind, 'app');
  assert.equal(explicitIos.miyooStack, true);
  assert.equal(JSON.parse(explicitWeb.miyooContainer), null);
  assert.equal(explicitWeb.miyooStack, false);
  const explicitSummary = proxyRuntime({
    schema: 'miyoo/0',
    id: 'shop',
    services: [{ id: 'shop-web', origin: f.service.origin, container: f.service.container }],
  }, f.canvasHost).summary.services[0];
  assert.equal(explicitSummary.container?.match, 'explicit-app');
  await writeFile(multiCanvasFile, JSON.stringify(savedCanvas));
  delete f.service.container;
  await f.configure();
  // 服务没有容器声明时，仅靠画板 context.host 判定页面栈；普通网页、PC 与未选中画板不声明。
  const stackScenes = [
    { id: 'host-ios', device: 'iphone-16-pro', context: { host: 'app-ios' }, source: { kind: 'url', service: 'shop-web', path: '/gz.html' } },
    { id: 'host-single', device: 'iphone-16-pro', context: { host: 'app-android', navigation: 'single' }, source: { kind: 'url', service: 'shop-web', path: '/gz.html' } },
    { id: 'plain-web', device: 'iphone-16-pro', source: { kind: 'url', service: 'shop-web', path: '/gz.html' } },
    { id: 'host-pc', device: 'desktop', context: { host: 'app-ios' }, source: { kind: 'url', service: 'shop-web', path: '/gz.html' } },
  ];
  const stackOf = id => resolveProxyBoardContext({ canvas: { scenes: stackScenes } }, f.service, null, '/gz.html', null, id).stack;
  assert.equal(stackOf('host-ios'), true);
  assert.equal(stackOf('host-single'), false);
  assert.equal(stackOf('plain-web'), false);
  assert.equal(stackOf('host-pc'), false);
  assert.equal(stackOf(''), false);

  // 重新开启但画板为 PC 时不改写 CSS / 不注入 cover
  await f.configure();
  const canvasFile = path.join(f.desc, 'canvas.json');
  const pcCanvas = JSON.parse(await readFile(canvasFile, 'utf8'));
  pcCanvas.links = [];
  pcCanvas.scenes = [{ id: 'pc-board', device: 'desktop', source: { kind: 'url', service: 'shop-web', path: '/gz.html' } }];
  await writeFile(canvasFile, JSON.stringify(pcCanvas));
  const pcCtx = resolveProxyBoardContext({ canvas: pcCanvas }, f.service, null, '/gz.html');
  assert.equal(pcCtx.isPc, true);
  const pcCss = await f.request('/plain.css');
  assert.equal(pcCss.body.toString('utf8'), '.plain{padding-top:env(safe-area-inset-top)}');
  const pcHtml = (await f.request('/gz.html')).body.toString('utf8');
  assert.match(pcHtml, /data-miyoo-pc="true"/);
  assert.doesNotMatch(pcHtml, /viewport-fit=cover/);
});

test('[鉴权] Issue #55: 反代子域下业务 /<模块>/api/ 路径原样转发不误拦 421，控制面路径仍受 Host 保护', async t => {
  const seen = [];
  const f = await fixture(t, (req, res) => {
    const chunks = [];
    req.on('data', chunk => chunks.push(chunk));
    req.on('end', () => {
      const payload = { method: req.method, url: req.url, body: Buffer.concat(chunks).toString('utf8') };
      seen.push(payload);
      res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(payload));
    });
  });

  // 1) 服务反代子域：业务 /x/api/y、/album/api/... 以及与项目 slug 同名的 /<slug>/api/... 均原样转发上游。
  for (const [method, url, body] of [
    ['GET', '/x/api/y?k=1', undefined],
    ['POST', '/album/api/v1/user/loginByCellphone', '{"phone":"13800138000"}'],
    ['POST', `/${f.app.slug}/api/v1/items`, '{"ok":true}'],
    ['GET', '/team/api', undefined],
  ]) {
    const headers = method === 'GET'
      ? {}
      : { Origin: f.proxyOrigin, 'Sec-Fetch-Site': 'same-origin', 'Content-Type': 'application/json' };
    const res = await f.request(url, { method, headers, body });
    assert.equal(res.status, 200, `${method} ${url} 应转发上游而非 421`);
    assert.deepEqual(JSON.parse(res.body.toString('utf8')), { method, url, body: body ?? '' });
  }

  // 2) 预览子域同样转发业务 /<模块>/api/...。
  const previewReg = await f.request(`/${f.app.slug}/api/previews`, {
    method: 'POST',
    headers: { Host: f.canvasHost, 'Content-Type': 'application/json' },
    body: JSON.stringify({ previewId: 'wt-api', serviceId: 'shop-web', origin: f.origin }),
  });
  assert.equal(previewReg.status, 200);
  const previewHost = 'wt-api.' + f.host;
  const previewRes = await f.request('/album/api/v1/user/loginByCellphone', {
    method: 'POST',
    headers: {
      Host: previewHost,
      Origin: 'http://' + previewHost,
      'Sec-Fetch-Site': 'same-origin',
      'Content-Type': 'application/json',
    },
    body: '{"code":"1234"}',
  });
  assert.equal(previewRes.status, 200);
  assert.equal(seen.at(-1).url, '/album/api/v1/user/loginByCellphone');

  // 3) 非主域（反代子域）仍拦截画布显式控制面路径为 421。
  const upstreamCallsBeforeControl = seen.length;
  for (const controlPath of [
    '/api/status',
    '/api/projects',
    '/api/projects/register',
    '/api/changes',
    '/api/changes/notify',
    '/api/previews',
    '/api/previews/wt-api',
    '/api/shutdown',
    '/api/open-external',
    '/api/board-snapshot',
    '/api/snapshot-image',
    '/api/annotations/media',
    '/api/frame-context',
  ]) {
    const res = await f.request(controlPath, { headers: { Host: f.host } });
    assert.equal(res.status, 421, `反代子域访问控制面 ${controlPath} 必须返回 421`);
  }
  assert.equal(seen.length, upstreamCallsBeforeControl);

  // 4) 错误 Host（非主域且非合法反代子域）访问主域控制面（含 /<slug>/api/...）一律返回 421；合法主域正常放行。
  for (const badHost of ['localhost:' + f.address.port, 'evil.example:' + f.address.port]) {
    for (const pathOnMain of ['/api/status', '/api/projects', `/${f.app.slug}/api/canvas`, `/${f.app.slug}/api/changes`, `/${f.app.slug}/api/previews`]) {
      const res = await f.request(pathOnMain, { headers: { Host: badHost } });
      assert.equal(res.status, 421, `错误 Host=${badHost} 访问 ${pathOnMain} 必须返回 421`);
    }
  }
  const mainOk = await f.request(`/${f.app.slug}/api/canvas`, { headers: { Host: f.canvasHost } });
  assert.equal(mainOk.status, 200);
});

test('[鉴权] Refs #57: 模拟开启 Host/Origin 校验的 WDS 经反代子域握手 sockjs-node 成功，外来与异常 Origin 仍被拦截', { timeout: 5000 }, async t => {
  let expectedHost = '';
  const seen = [];
  const f = await fixture(t, (req, res) => {
    seen.push({ type: 'http', method: req.method, url: req.url, host: req.headers.host, origin: req.headers.origin });
    if (req.headers.host !== expectedHost || (req.headers.origin !== undefined && req.headers.origin !== f.origin)) {
      return res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' }).end('Invalid Host/Origin header');
    }
    if (req.url.startsWith('/sockjs-node/info')) {
      return res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ websocket: true, origins: ['*:*'] }));
    }
    if (req.url === '/sockjs-node/123/abc/xhr') {
      return res.writeHead(200, { 'Content-Type': 'application/javascript' }).end('o\n');
    }
    res.writeHead(404).end();
  });
  expectedHost = new URL(f.origin).host;

  const key = Buffer.alloc(16, 2).toString('base64');
  const accept = createHash('sha1').update(key + protocolKey).digest('base64');
  f.upstream.on('upgrade', (req, socket) => {
    seen.push({ type: 'upgrade', url: req.url, host: req.headers.host, origin: req.headers.origin });
    if (req.headers.host !== expectedHost || req.headers.origin !== f.origin) {
      socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 24\r\n\r\nInvalid Host/Origin header');
      return;
    }
    socket.on('end', () => socket.destroy());
    socket.write('HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Accept: ' + accept + '\r\n\r\n');
    socket.once('data', data => {
      const mask = data.subarray(2, 6);
      const echo = data.subarray(6).map((byte, index) => byte ^ mask[index % 4]);
      socket.write(Buffer.concat([Buffer.from([0x81, echo.length]), echo]));
    });
  });

  function connectSockjsWs(hostHeader, originHeader) {
    return new Promise((resolve, reject) => {
      const headers = {
        Host: hostHeader,
        Connection: 'Upgrade',
        Upgrade: 'websocket',
        'Sec-WebSocket-Key': key,
        'Sec-WebSocket-Version': '13',
      };
      if (originHeader !== undefined) headers.Origin = originHeader;
      const req = http.get({
        hostname: f.address.address,
        port: f.address.port,
        path: '/sockjs-node/123/abc/websocket',
        headers,
      });
      req.on('upgrade', (res, socket) => resolve({ res, socket }));
      req.on('response', res => { res.resume(); reject(new Error('升级返回 ' + res.statusCode)); });
      req.on('error', reject);
    });
  }

  // 1) 主反代子域：sockjs /info、XHR POST 轮询及 WebSocket 升级均改写 Host/Origin 并握手成功。
  const infoRes = await f.request('/sockjs-node/info?t=1', { headers: { Referer: f.proxyOrigin + '/' } });
  assert.equal(infoRes.status, 200);
  assert.equal(JSON.parse(infoRes.body.toString('utf8')).websocket, true);

  const xhrRes = await f.request('/sockjs-node/123/abc/xhr', {
    method: 'POST',
    headers: { Origin: f.proxyOrigin, 'Sec-Fetch-Site': 'same-origin' },
  });
  assert.equal(xhrRes.status, 200);
  assert.equal(xhrRes.body.toString('utf8'), 'o\n');

  const mainWs = await connectSockjsWs(f.host, f.proxyOrigin);
  try {
    assert.equal(mainWs.res.statusCode, 101);
    const mask = Buffer.from([5, 6, 7, 8]);
    const payload = Buffer.from('wds');
    const echo = once(mainWs.socket, 'data');
    mainWs.socket.write(Buffer.concat([Buffer.from([0x81, 0x80 | payload.length]), mask, payload.map((b, i) => b ^ mask[i % 4])]));
    assert.deepEqual((await echo)[0], Buffer.concat([Buffer.from([0x81, payload.length]), payload]));
  } finally {
    mainWs.socket.destroy();
  }

  // 2) 预览子域：同样将 Host/Origin 改写为上游地址并握手成功。
  const previewReg = await f.request(`/${f.app.slug}/api/previews`, {
    method: 'POST',
    headers: { Host: f.canvasHost, 'Content-Type': 'application/json' },
    body: JSON.stringify({ previewId: 'wt-wds', serviceId: 'shop-web', origin: f.origin }),
  });
  assert.equal(previewReg.status, 200);
  const previewHost = 'wt-wds.' + f.host;
  const previewOrigin = 'http://' + previewHost;
  const previewXhr = await f.request('/sockjs-node/123/abc/xhr', {
    method: 'POST',
    headers: { Host: previewHost, Origin: previewOrigin, 'Sec-Fetch-Site': 'same-origin' },
  });
  assert.equal(previewXhr.status, 200);
  const previewWs = await connectSockjsWs(previewHost, previewOrigin);
  assert.equal(previewWs.res.statusCode, 101);
  previewWs.socket.destroy();

  // 3) 安全边界负例：外来 Origin、画布主域、null、别名及错误 Host 仍按原规则拦截，且不改写为上游 Origin。
  const seenBeforeForeignPost = seen.length;
  for (const foreignOrigin of ['http://evil.invalid', f.app.origin, 'null', f.service.aliases[0]]) {
    const blockedPost = await f.request('/sockjs-node/123/abc/xhr', {
      method: 'POST',
      headers: { Origin: foreignOrigin, 'Sec-Fetch-Site': 'same-origin' },
    });
    assert.equal(blockedPost.status, 403, `外来 Origin=${foreignOrigin} 写请求必须被画布侧拦截`);
  }
  assert.equal(seen.length, seenBeforeForeignPost, '被画布侧 403 拦截的请求不得到达上游');

  for (const foreignOrigin of ['http://evil.invalid', f.app.origin, 'null', f.service.aliases[0]]) {
    const rejectedGet = await f.request('/sockjs-node/info', { headers: { Origin: foreignOrigin } });
    assert.equal(rejectedGet.status, 403, `外来 Origin=${foreignOrigin} 不得改写为上游 Origin`);
    assert.equal(rejectedGet.body.toString('utf8'), 'Invalid Host/Origin header');
    await assert.rejects(connectSockjsWs(f.host, foreignOrigin), /升级返回 403/);
  }

  const seenBeforeBadHost = seen.length;
  assert.equal((await f.request('/sockjs-node/info', { headers: { Host: f.canvasHost } })).status, 404);
  await assert.rejects(connectSockjsWs(f.canvasHost, f.proxyOrigin), { code: 'ECONNRESET' });
  for (const badHost of [`other.${f.app.slug}.` + f.canvasHost, 'other--demo.' + f.canvasHost, 'evil.example:' + f.address.port]) {
    assert.equal((await f.request('/sockjs-node/info', { headers: { Host: badHost } })).status, 421);
    await assert.rejects(connectSockjsWs(badHost, f.proxyOrigin), { code: 'ECONNRESET' });
  }
  assert.equal(seen.length, seenBeforeBadHost, '错误 Host 或主域请求不得到达上游');
});

test('[鉴权] rewriteSetCookie 按项目域收窄、保留 Host-only、处理空 Domain 与 shareCookies 关闭', () => {
  const projectDomain = 'shopa.miyoo.localhost';
  assert.equal(
    rewriteSetCookie('sid=abc; Path=/; HttpOnly', projectDomain),
    'sid=abc; Path=/; HttpOnly',
  );
  assert.equal(
    rewriteSetCookie('sid=abc; Domain=miyoo.localhost; Path=/', projectDomain),
    'sid=abc; Domain=shopa.miyoo.localhost; Path=/',
  );
  assert.equal(
    rewriteSetCookie('sid=abc; Domain=localhost; Path=/', projectDomain),
    'sid=abc; Domain=shopa.miyoo.localhost; Path=/',
  );
  assert.equal(
    rewriteSetCookie('sid=abc; Domain=.other.miyoo.localhost; Domain=evil.com; HttpOnly', projectDomain),
    'sid=abc; Domain=shopa.miyoo.localhost; HttpOnly',
  );
  assert.equal(
    rewriteSetCookie('sid=abc; Domain=; Path=/', projectDomain),
    'sid=abc; Path=/',
  );
  assert.equal(
    rewriteSetCookie('note=Domain=foo; Path=/', projectDomain),
    'note=Domain=foo; Path=/',
  );
  assert.equal(
    rewriteSetCookie('sid=abc; Domain=shopa.miyoo.localhost; Path=/', null),
    'sid=abc; Path=/',
  );
  assert.equal(
    rewriteSetCookie('__Host-sid=abc; Domain=miyoo.localhost; Secure; Path=/', projectDomain),
    '__Host-sid=abc; Secure; Path=/',
  );
  assert.equal(
    rewriteSetCookie('__host-sid=abc; Domain=shopa.miyoo.localhost; Secure; Path=/', projectDomain),
    '__host-sid=abc; Secure; Path=/',
  );
  assert.equal(
    rewriteSetCookie('__Host-sid=abc; Secure; Path=/', projectDomain),
    '__Host-sid=abc; Secure; Path=/',
  );
  assert.equal(
    rewriteSetCookie('sid=abc; DOMAIN=.com; Path=/', projectDomain),
    'sid=abc; Domain=shopa.miyoo.localhost; Path=/',
  );
  assert.equal(
    rewriteSetCookie('sid=abc; domain = "x.y"; Path=/', projectDomain),
    'sid=abc; Domain=shopa.miyoo.localhost; Path=/',
  );
  assert.equal(
    rewriteSetCookie('sid=abc;\tdomain\t=\texample.com ; Path=/', projectDomain),
    'sid=abc; Domain=shopa.miyoo.localhost; Path=/',
  );
});

test('[隔离] 同项目 Cookie 共享策略、单服务关闭共享、跨项目隔离及旧 -- 地址 302 跳转', async t => {
  const base = await mkdtemp(path.join(tmpdir(), 'miyoo-cookie-scope-'));
  const miyooHome = path.join(base, 'miyoo-home');
  const prevHome = process.env.MIYOO_HOME;
  process.env.MIYOO_HOME = miyooHome;

  const handleUpstream = (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    if (url.pathname === '/set-shared') {
      res.writeHead(200, {
        'Content-Type': 'text/plain',
        'Set-Cookie': [
          'project_sess=ok1; Domain=miyoo.localhost; Path=/',
          'root_wide=ok2; Domain=localhost; Path=/',
          'host_only=ok3; Path=/; HttpOnly',
        ],
      });
      return res.end('ok');
    }
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    res.end('normal');
  };
  const upServers = await Promise.all(['portal', 'app', 'isolated', 'direct', 'preview'].map(async () => {
    const srv = http.createServer(handleUpstream);
    await new Promise(resolve => srv.listen(0, '127.0.0.1', resolve));
    return srv;
  }));
  const [upPortal, upApp, upIsolated, upDirect, upPreview] = upServers.map(s => `http://127.0.0.1:${s.address().port}`);

  const projectA = path.join(base, 'shop-a');
  const profileA = path.join(base, 'profile-a');
  const projectB = path.join(base, 'shop-b');
  const profileB = path.join(base, 'profile-b');
  await Promise.all([
    cp(example, path.join(projectA, 'canvas'), { recursive: true }),
    cp(example, path.join(projectB, 'canvas'), { recursive: true }),
    mkdir(profileA, { recursive: true }),
    mkdir(profileB, { recursive: true }),
  ]);
  await writeFile(path.join(profileA, 'profile.json'), JSON.stringify({
    schema: 'miyoo/0',
    id: 'legacy-a',
    slug: 'shopa',
    services: [
      { id: 'portal', origin: upPortal },
      { id: 'app', origin: upApp },
      { id: 'isolated', origin: upIsolated, shareCookies: false },
      { id: 'direct', proxy: false, origin: upDirect },
    ],
  }));
  await writeFile(path.join(profileB, 'profile.json'), JSON.stringify({
    schema: 'miyoo/0',
    id: 'legacy-b',
    slug: 'shopb',
    services: [{ id: 'portal', origin: upPortal }],
  }));

  let app = null;
  t.after(async () => {
    app?.server.closeAllConnections();
    for (const srv of upServers) srv.closeAllConnections();
    await Promise.all([
      app?.close().catch(() => {}),
      ...upServers.map(srv => new Promise(resolve => srv.close(resolve))),
    ]);
    if (prevHome === undefined) delete process.env.MIYOO_HOME;
    else process.env.MIYOO_HOME = prevHome;
    await rm(base, { recursive: true, force: true });
  });

  app = await start({ project: projectA, profile: profileA, port: 0 });
  const regB = await fetch(app.origin + '/api/projects/register', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ projectDir: projectB, profileDir: profileB, slug: 'shopb' }),
  });
  assert.equal(regB.status, 200);

  const canvasHost = new URL(app.origin).host;
  const reqRaw = (hostHeader, reqPath = '/set-shared', method = 'GET') => new Promise((resolve, reject) => {
    const req = http.request({
      hostname: '127.0.0.1',
      port: app.port,
      path: reqPath,
      method,
      headers: { Host: hostHeader },
    }, async res => {
      const chunks = [];
      for await (const c of res) chunks.push(c);
      resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') });
    });
    req.on('error', reject);
    req.end();
  });

  // 1) 同项目默认服务将 Domain=miyoo.localhost / Domain=localhost 收窄到 <slug>.miyoo.localhost，不带 Domain 保持 Host-only。
  const resA = await reqRaw(`portal.shopa.${canvasHost}`);
  assert.equal(resA.status, 200);
  assert.deepEqual(resA.headers['set-cookie'], [
    'project_sess=ok1; Domain=shopa.miyoo.localhost; Path=/',
    'root_wide=ok2; Domain=shopa.miyoo.localhost; Path=/',
    'host_only=ok3; Path=/; HttpOnly',
  ]);

  // 2) 同项目内子工作树预览服务继承共享域 <slug>.miyoo.localhost。
  const prevReg = await fetch(app.origin + '/shopa/api/previews', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ previewId: 'wt-1', serviceId: 'app', origin: upPreview, agentName: 'Codex', label: 'wt-1' }),
  });
  assert.equal(prevReg.status, 200);
  const resPrev = await reqRaw(`wt-1.app.shopa.${canvasHost}`);
  assert.equal(resPrev.status, 200);
  assert.deepEqual(resPrev.headers['set-cookie'], [
    'project_sess=ok1; Domain=shopa.miyoo.localhost; Path=/',
    'root_wide=ok2; Domain=shopa.miyoo.localhost; Path=/',
    'host_only=ok3; Path=/; HttpOnly',
  ]);

  // 3) 单服务关闭共享 (shareCookies: false) 剥离所有 Domain，保持仅当前服务可用。
  const resIso = await reqRaw(`isolated.shopa.${canvasHost}`);
  assert.equal(resIso.status, 200);
  assert.deepEqual(resIso.headers['set-cookie'], [
    'project_sess=ok1; Path=/',
    'root_wide=ok2; Path=/',
    'host_only=ok3; Path=/; HttpOnly',
  ]);

  // 4) 另一个项目收到各自项目域 <slugB>.miyoo.localhost，互不串扰。
  const resB = await reqRaw(`portal.shopb.${canvasHost}`);
  assert.equal(resB.status, 200);
  assert.deepEqual(resB.headers['set-cookie'], [
    'project_sess=ok1; Domain=shopb.miyoo.localhost; Path=/',
    'root_wide=ok2; Domain=shopb.miyoo.localhost; Path=/',
    'host_only=ok3; Path=/; HttpOnly',
  ]);

  // 5) 已有仅存 service + path 的 canvas.json 无需改动即可匹配新地址；旧 `--` 地址返回 302 跳转并拒绝直连/非法路径。
  const statusRes = await fetch(app.origin + '/shopa/api/canvas');
  const statusJson = await statusRes.json();
  assert.equal(statusJson.runtime.services.find(s => s.id === 'portal').proxyOrigin, `http://portal.shopa.${canvasHost}`);
  assert.equal(statusJson.runtime.services.find(s => s.id === 'isolated').shareCookies, false);

  const redirMain = await reqRaw(`portal--legacy-a.${canvasHost}`, '/items?q=1&tag=a');
  assert.equal(redirMain.status, 302);
  assert.equal(redirMain.headers.location, `http://portal.shopa.${canvasHost}/items?q=1&tag=a`);
  const redirB = await reqRaw(`portal--legacy-b.${canvasHost}`, '/home', 'HEAD');
  assert.equal(redirB.status, 302);
  assert.equal(redirB.headers.location, `http://portal.shopb.${canvasHost}/home`);
  const redirPrev = await reqRaw(`wt-1.app--legacy-a.${canvasHost}`, '/checkout');
  assert.equal(redirPrev.status, 302);
  assert.equal(redirPrev.headers.location, `http://wt-1.app.shopa.${canvasHost}/checkout`);
  assert.equal((await reqRaw(`direct--legacy-a.${canvasHost}`, '/')).status, 421);
  assert.equal((await reqRaw(`unknown--legacy-a.${canvasHost}`, '/')).status, 421);
  assert.equal((await reqRaw(`portal--legacy-a.${canvasHost}`, '/', 'POST')).status, 421);
  assert.equal((await reqRaw(`portal--legacy-a.${canvasHost}`, '//evil.invalid')).status, 400);
});
