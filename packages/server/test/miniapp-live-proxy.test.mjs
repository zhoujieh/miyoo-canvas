import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { test } from 'node:test';
import { handleConnectProxyRequest } from '../src/connect-proxy.mjs';
import { frameSources, proxyRuntime, resolveProxyBoardContext, resolveProxyTarget } from '../src/proxy.mjs';
import { injectBridge } from '../src/proxy-html-inject.mjs';
import { projectIdFor } from '../src/project-location.mjs';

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
