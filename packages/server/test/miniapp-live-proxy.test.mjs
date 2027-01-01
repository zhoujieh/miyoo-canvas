import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { test } from 'node:test';
import { handleConnectProxyRequest } from '../src/domains/proxy-snapshot/connect-proxy.mjs';
import { createFrameContexts } from '../src/domains/proxy-snapshot/frame-context.mjs';
import { frameSources, proxyRequest, proxyRuntime, resolveProxyBoardContext, resolveProxyTarget } from '../src/domains/proxy-snapshot/proxy.mjs';
import { injectBridge } from '../src/domains/proxy-snapshot/proxy-html-inject.mjs';
import { projectIdFor } from '../src/domains/kernel/project-location.mjs';

test('[Server] miniapp 活页画板打通反向代理上下文、胶囊变量注入、CSP 与 b-- 子域隔离', () => {
  const profile = {
    schema: 'miyoo/0',
    id: 'demo-mp',
    services: [{ id: 'wxa', origin: 'http://127.0.0.1:8090' }],
  };
  const canvas = {
    schema: 'miyoo/0',
    identities: [{ id: 'vip', name: 'VIP' }],
    scenes: [
      {
        id: 'mp-home',
        title: '小程序首页',
        device: 'iphone-15-pro',
        source: {
          kind: 'miniapp',
          service: 'wxa',
          path: '/pages/home/index',
          appId: 'wx123456',
          designWidth: 750,
          capsuleSafeArea: { enabled: true, width: 87, height: 32, top: 52, right: 8 },
        },
        data: { identity: 'vip', mock: 'empty-home' },
      },
      {
        id: 'mp-direct',
        title: '直连小程序',
        source: { kind: 'miniapp', url: 'http://127.0.0.1:9123/pages/direct' },
      },
    ],
  };

  const routing = proxyRuntime(profile, 'miyoo.localhost:47632', [], 'demo-mp', { scenes: canvas.scenes, identities: canvas.identities });
  const cspFrames = frameSources({ view: canvas }, routing);
  assert.ok(cspFrames.includes('http://127.0.0.1:9123'), cspFrames);
  assert.ok(cspFrames.includes('b--mp-home.wxa.demo-mp.miyoo.localhost:47632'), cspFrames);

  const subTarget = resolveProxyTarget(routing, 'b--mp-home.wxa.demo-mp.miyoo.localhost:47632');
  assert.equal(subTarget.kind, 'main');
  assert.equal(subTarget.board?.id, 'mp-home');
  assert.equal(subTarget.identityId, 'vip');
  assert.equal(subTarget.mockId, 'empty-home');

  const boardCtx = resolveProxyBoardContext({ view: canvas, canvas, layout: { nodes: {} }, devices: {} }, subTarget.service, null, '/pages/home/index', null, 'mp-home');
  assert.equal(boardCtx.boardId, 'mp-home');
  assert.equal(boardCtx.surfaceKind, 'miniapp');
  assert.equal(boardCtx.capsuleSafeArea?.width, 87);
  assert.equal(boardCtx.capsuleSafeArea?.top, 52);

  const html = injectBridge(
    '<!doctype html><html><head><title>MP</title></head><body>hi</body></html>',
    '',
    'http://miyoo.localhost:47632',
    false,
    {
      safeArea: boardCtx.safeArea,
      isPc: false,
      surfaceKind: boardCtx.surfaceKind,
      capsuleSafeArea: boardCtx.capsuleSafeArea,
    },
  );
  assert.ok(html.includes('data-miyoo-surface="miniapp"'), html);
  assert.ok(html.includes('--miyoo-capsule-width:87px;'), html);
  assert.ok(html.includes('--miyoo-capsule-top:52px;'), html);
  assert.ok(html.includes('data-miyoo-capsule='), html);
});

test('[Server] wxa-runner 宿主 HTML 在 miniapp 模式下注入无双框样式，普通 H5 不受影响', () => {
  const wxaHtml = '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>wxa-runner</title></head><body><div id="wxa-root"></div><script src="/__wxa__/runtime/host.js"></script></body></html>';
  const injectedWxa = injectBridge(wxaHtml, '', 'http://miyoo.localhost:49100', false, {
    safeArea: { top: 59, right: 0, bottom: 34, left: 0 },
    isPc: false,
    surfaceKind: 'miniapp',
    capsuleSafeArea: { enabled: true, width: 87, height: 32, top: 63, right: 7 },
  });
  assert.ok(injectedWxa.includes('id="miyoo-wxa-frameless"'), injectedWxa);
  assert.ok(injectedWxa.includes('html,body,#wxa-root{margin:0!important;padding:0!important;width:100%!important;height:100%!important;'), injectedWxa);
  assert.ok(injectedWxa.includes('.wxa-device{display:flex!important;flex-direction:column!important;'), injectedWxa);
  assert.ok(injectedWxa.includes('.wxa-pages{flex:1 1 auto!important;min-height:0!important;width:100%!important;height:100%!important;position:relative!important}'), injectedWxa);
  assert.ok(injectedWxa.includes('.wxa-pages>iframe{width:100%!important;height:100%!important;border:0!important}'), injectedWxa);
  assert.ok(injectedWxa.includes('.wxa-toolbar'), injectedWxa);
  assert.ok(injectedWxa.includes('height:59px!important'), injectedWxa);

  const regularHtml = '<!doctype html><html><head><title>H5</title></head><body><div>hello</div></body></html>';
  const injectedH5 = injectBridge(regularHtml, '', 'http://miyoo.localhost:49100', false, {
    safeArea: { top: 59, right: 0, bottom: 34, left: 0 },
    isPc: false,
    surfaceKind: 'web',
  });
  assert.ok(!injectedH5.includes('miyoo-wxa-frameless'), injectedH5);
});

test('[Server] proxyRequest 对 wxa-runner 逻辑层跳过桥注入、渲染层子 iframe 被动挂载桥、宿主壳注入无双框样式', async () => {
  const upstream = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    if (req.url === '/__wxa__/appservice.html') {
      res.end('<!doctype html><html><head><title>appservice</title></head><body></body></html>');
      return;
    }
    if (req.url === '/__wxa__/webview/pages/chat/chat.html') {
      res.end('<!doctype html><html><head><title>webview</title></head><body><div class="chat">hi</div></body></html>');
      return;
    }
    res.end('<!doctype html><html><head><title>wxa-runner</title></head><body><div id="wxa-root"></div><script src="/__wxa__/runtime/host.js"></script></body></html>');
  });
  await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve));
  const upstreamOrigin = `http://127.0.0.1:${upstream.address().port}`;
  const routing = proxyRuntime(
    { schema: 'miyoo/0', id: 'demo-mp', services: [{ id: 'miniapp-local', origin: upstreamOrigin }] },
    'miyoo.localhost:49100',
    [],
    'demo-mp',
    { scenes: [{ id: 'mp-chat', source: { kind: 'miniapp', service: 'miniapp-local', path: '/?path=pages/chat/chat' } }] },
  );
  const service = [...routing.services.values()][0];
  const frames = createFrameContexts();
  const proxyServer = http.createServer((req, res) => {
    proxyRequest(req, res, service, routing, {
      boardId: 'mp-chat',
      canBind: true,
      isPc: false,
      surfaceKind: 'miniapp',
      safeArea: { top: 59, right: 0, bottom: 34, left: 0 },
      capsuleSafeArea: { enabled: true, width: 87, height: 32, top: 63, right: 7 },
      frames,
      resolveFrame: () => ({
        boardId: 'mp-chat',
        isPc: false,
        safeArea: { top: 59, right: 0, bottom: 34, left: 0 },
        surfaceKind: 'miniapp',
        capsuleSafeArea: { enabled: true, width: 87, height: 32, top: 63, right: 7 },
      }),
    });
  });
  await new Promise(resolve => proxyServer.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${proxyServer.address().port}`;
  try {
    const logicHtml = await (await fetch(`${baseUrl}/__wxa__/appservice.html`, { headers: { 'sec-fetch-dest': 'iframe' } })).text();
    assert.ok(!logicHtml.includes('/__miyoo/bridge.js'), logicHtml);

    const webviewHtml = await (await fetch(`${baseUrl}/__wxa__/webview/pages/chat/chat.html`, { headers: { 'sec-fetch-dest': 'iframe' } })).text();
    assert.ok(webviewHtml.includes('/__miyoo/bridge.js'), webviewHtml);
    assert.ok(!webviewHtml.includes('data-miyoo-frame='), webviewHtml);
    assert.ok(!webviewHtml.includes('miyoo-wxa-frameless'), webviewHtml);
    assert.ok(webviewHtml.includes('--miyoo-safe-top:0px;--miyoo-safe-right:0px;--miyoo-safe-bottom:0px;--miyoo-safe-left:0px;'), webviewHtml);

    const hostHtml = await (await fetch(`${baseUrl}/?path=pages/chat/chat`)).text();
    assert.ok(hostHtml.includes('/__miyoo/bridge.js'), hostHtml);
    assert.ok(hostHtml.includes('id="miyoo-wxa-frameless"'), hostHtml);
  } finally {
    frames.close?.();
    await new Promise(resolve => proxyServer.close(resolve));
    await new Promise(resolve => upstream.close(resolve));
  }
});

test('[Server] connect-proxy 一键接入代理保留 miniapp 全部元数据并去除 url', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'miyoo-mp-connect-'));
  try {
    const projectDir = path.join(root, 'proj');
    const miyooHomeDir = path.join(root, 'home');
    const profileDir = path.join(miyooHomeDir, 'projects', projectIdFor(projectDir));
    await mkdir(path.join(projectDir, 'canvas'), { recursive: true });
    await writeFile(path.join(projectDir, 'canvas', 'canvas.json'), JSON.stringify({
      schema: 'miyoo/0',
      scenes: [{
        id: 'mp-direct',
        title: '小程序首页',
        source: {
          kind: 'miniapp',
          url: 'http://127.0.0.1:8899/pages/home/index?tab=hot',
          appId: 'wxabcdef',
          entryPath: 'pages/home/index',
          designWidth: 750,
          capsuleSafeArea: { enabled: true, width: 87, height: 32, top: 48, right: 7 },
        },
      }],
    }, null, 2));

    const payload = JSON.stringify({ origin: 'http://127.0.0.1:8899' });
    const req = Readable.from([Buffer.from(payload)]);
    req.method = 'POST';
    req.headers = {
      origin: 'http://miyoo.localhost:47632',
      'sec-fetch-site': 'same-origin',
      'content-type': 'application/json',
      'x-miyoo-page-token': 'ok-token',
    };

    const res = await handleConnectProxyRequest(req, {
      subpath: '/api/boards/mp-direct/connect-proxy',
      origin: 'http://miyoo.localhost:47632',
      meta: { projectDir, slug: 'proj' },
      profileDir,
      miyooHomeDir,
      verifyPageToken: tok => tok === 'ok-token',
      loadRuntime: async () => ({ routing: { summary: { services: [] } } }),
    });

    assert.equal(res.status, 200, JSON.stringify(res.body));
    const saved = JSON.parse(await readFile(path.join(projectDir, 'canvas', 'canvas.json'), 'utf8'));
    const nextSource = saved.scenes[0].source;
    assert.equal(nextSource.kind, 'miniapp');
    assert.equal(nextSource.url, undefined);
    assert.equal(typeof nextSource.service, 'string');
    assert.equal(nextSource.path, '/pages/home/index?tab=hot');
    assert.equal(nextSource.appId, 'wxabcdef');
    assert.equal(nextSource.entryPath, 'pages/home/index');
    assert.equal(nextSource.designWidth, 750);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
