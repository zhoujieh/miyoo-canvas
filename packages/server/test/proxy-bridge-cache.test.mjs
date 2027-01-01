import assert from 'node:assert/strict';
import { once } from 'node:events';
import http from 'node:http';
import { brotliCompressSync, deflateSync, gzipSync } from 'node:zlib';
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { start } from '../src/server.mjs';
import { proxyRuntime, resolveProxyBoardContext, rewriteSafeAreaCss, rewriteSafeAreaHtml, rewriteSetCookie } from '../src/domains/proxy-snapshot/proxy.mjs';

const example = new URL('./fixtures/schema-v0/canvas/', import.meta.url);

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

  // 默认配置（auto 模式）下普通页面未声明 viewport-fit=cover，不强塞 viewport-fit=cover 且安全区下发全 0 防双留白
  const gz = await f.request('/gz.html', { headers: { 'If-None-Match': '"v1"', Accept: 'text/html' } });
  const gzText = gz.body.toString('utf8');
  assert.equal(gz.headers['content-encoding'], undefined);
  assert.equal(gz.headers.etag, undefined);
  assert.doesNotMatch(gzText, /viewport-fit=cover/);
  assert.match(gzText, /id="miyoo-safe-style"/);
  assert.match(gzText, /--miyoo-safe-top:0px;/);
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
