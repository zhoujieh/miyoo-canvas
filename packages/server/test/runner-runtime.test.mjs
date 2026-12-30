// @ts-check
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import test from 'node:test';
import { createFrameContexts, parseFrameOverrideHeader } from '../src/frame-context.mjs';
import { resolveProxyBoardContext } from '../src/proxy-board-context.mjs';
import { handleSurfaceProjectRoutes } from '../src/server-surfaces-routes.mjs';
import { createNavigationModule } from '../src/bridge/navigation.js';

function fakeResponse() {
  const res = /** @type {any} */ (new EventEmitter());
  res.destroyed = false;
  return res;
}

test('[代理] parseFrameOverrideHeader：放行白名单枚举与合法值，拒绝未知字段与非法输入', () => {
  const ok = parseFrameOverrideHeader(JSON.stringify({
    devicePreset: 'iphone-15-pro',
    host: 'browser',
    orientation: 'landscape',
    safeAreaMode: 'cover',
    serviceId: 'web-app',
  }));
  assert.equal(ok.ok, true);
  assert.deepEqual(ok.value, {
    devicePreset: 'iphone-15-pro',
    host: 'browser',
    orientation: 'landscape',
    safeAreaMode: 'cover',
    serviceId: 'web-app',
  });

  assert.equal(parseFrameOverrideHeader('{"unknownKey":"x"}').ok, false);
  assert.equal(parseFrameOverrideHeader('{"host":"evil-host"}').ok, false);
  assert.equal(parseFrameOverrideHeader('{"orientation":"diagonal"}').ok, false);
  assert.equal(parseFrameOverrideHeader('{"serviceId":"api"}').ok, false);
  assert.equal(parseFrameOverrideHeader('not-json').ok, false);
  assert.equal(parseFrameOverrideHeader('x'.repeat(600)).ok, false);
});

test('[代理] frame-context + resolveProxyBoardContext：虚拟 __runner__ 经 X-Miyoo-Frame-Override 合成多端上下文', async () => {
  const frames = createFrameContexts({ timeout: 2000, lifetime: 5000 });
  const origin = 'http://web.demo.localhost:47632';
  const canvasOrigin = 'http://localhost:47632';
  const issued = frames.issue(origin);
  assert.ok(issued);

  const badStatus = frames.bind(/** @type {any} */ ({
    method: 'POST',
    headers: {
      origin: canvasOrigin,
      'sec-fetch-site': 'same-origin',
      'x-miyoo-frame': issued.nonce,
      'x-miyoo-origin': origin,
      'x-miyoo-board': '__runner__',
      'x-miyoo-frame-override': '{"injected":"nope"}',
    },
  }), canvasOrigin);
  assert.equal(badStatus, 400);

  const okStatus = frames.bind(/** @type {any} */ ({
    method: 'POST',
    headers: {
      origin: canvasOrigin,
      'sec-fetch-site': 'same-origin',
      'x-miyoo-frame': issued.nonce,
      'x-miyoo-origin': origin,
      'x-miyoo-board': '__runner__',
      'x-miyoo-frame-override': JSON.stringify({ devicePreset: 'desktop', host: 'pc', orientation: 'landscape', serviceId: 'web' }),
    },
  }), canvasOrigin);
  assert.equal(okStatus, 204);

  const meta = await frames.takeWithMeta(issued.nonce, origin, fakeResponse());
  assert.equal(meta.boardId, '__runner__');
  assert.equal(meta.override?.host, 'pc');

  const service = { id: 'web', proxyOrigin: origin, container: { kind: 'app', defaults: { clientType: 'ios' } } };
  const pcCtx = resolveProxyBoardContext({ canvas: { scenes: [] } }, service, null, '/', null, meta.boardId, meta.override);
  assert.equal(pcCtx.boardId, '__runner__');
  assert.equal(pcCtx.isPc, true);
  assert.equal(pcCtx.surfaceKind, 'web');

  const miniappCtx = resolveProxyBoardContext(
    { canvas: { scenes: [] } },
    service,
    null,
    '/pages/home',
    null,
    '__runner__',
    { devicePreset: 'iphone-15-pro', host: 'miniapp', orientation: 'portrait', safeAreaMode: 'cover' },
  );
  assert.equal(miniappCtx.isPc, false);
  assert.equal(miniappCtx.surfaceKind, 'miniapp');
  assert.ok(miniappCtx.capsuleSafeArea?.enabled);
  frames.close();
});

test('[鉴权] /api/native-live：虚拟 __runner_ios__ 支持 attach/prewarm、拦截非法 nativeTarget 且公网模式返回 403', async () => {
  /** @type {any[]} */
  const calls = [];
  const nativeLive = {
    attach: async (/** @type {any} */ arg) => { calls.push({ op: 'attach', arg }); return { ok: true, boardId: arg.board.id, phase: 'live' }; },
    prewarm: async (/** @type {any} */ arg) => { calls.push({ op: 'prewarm', arg }); },
    getBoardStatus: (/** @type {string} */ boardId) => ({ boardId, attached: false, phase: 'booting_simulator', message: '', deviceId: '', deviceName: '', error: '' }),
  };
  const rt = {
    descDir: '/tmp/miyoo-test',
    verifyPageToken: () => true,
    load: async () => ({
      canvas: { scenes: [], nativeApps: { ios: { bundleId: 'com.team.demo', entryRoute: '/home' } } },
      view: { scenes: [], nativeApps: { ios: { bundleId: 'com.team.demo', entryRoute: '/home' } } },
      profileNativeApps: { ios: { deviceId: 'LOCAL-SIM-1' } },
      devices: {},
    }),
  };

  const makeReq = (/** @type {any} */ body) => ({
    method: 'POST',
    url: '/api/native-live',
    headers: {
      host: 'localhost:47632',
      origin: 'http://localhost:47632',
      'sec-fetch-site': 'same-origin',
      'x-miyoo-page-token': 'valid-token',
    },
    __body: body,
  });
  const readJsonBody = async (/** @type {any} */ req) => req.__body;

  const attachRes = await handleSurfaceProjectRoutes(makeReq({
    action: 'attach',
    boardId: '__runner_ios__',
    nativeTarget: { platform: 'ios', viewport: { w: 393, h: 852 } },
  }), '/api/native-live', {
    rt,
    origin: 'http://localhost:47632',
    isPublicReview: false,
    nativeLive,
    readJsonBody,
    verifyPageToken: () => true,
  });
  assert.equal(attachRes.status, 200);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].arg.board.source.bundleId, 'com.team.demo');
  assert.equal(calls[0].arg.board.source.liveAttach.deviceId, 'LOCAL-SIM-1');

  const prewarmRes = await handleSurfaceProjectRoutes(makeReq({
    action: 'prewarm',
    boardId: '__runner_ios__',
    nativeTarget: { platform: 'ios' },
  }), '/api/native-live', {
    rt,
    origin: 'http://localhost:47632',
    isPublicReview: false,
    nativeLive,
    readJsonBody,
    verifyPageToken: () => true,
  });
  assert.equal(prewarmRes.status, 200);

  const badTargetRes = await handleSurfaceProjectRoutes(makeReq({
    action: 'attach',
    boardId: '__runner_ios__',
    nativeTarget: { platform: 'ios', evilField: '1' },
  }), '/api/native-live', {
    rt,
    origin: 'http://localhost:47632',
    isPublicReview: false,
    nativeLive,
    readJsonBody,
    verifyPageToken: () => true,
  });
  assert.equal(badTargetRes.status, 400);

  const publicRes = await handleSurfaceProjectRoutes(makeReq({
    action: 'attach',
    boardId: '__runner_ios__',
    nativeTarget: { platform: 'ios' },
  }), '/api/native-live', {
    rt,
    origin: 'https://review.example.com',
    isPublicReview: true,
    nativeLive,
    readJsonBody,
    verifyPageToken: () => true,
  });
  assert.equal(publicRes.status, 403);
});

test('[业务] bridge/navigation：publishNavigationState 同步上报 canGoBack 与 canGoForward', () => {
  const prevWindow = globalThis.window;
  const prevDocument = globalThis.document;
  const prevHistory = globalThis.history;
  const prevLocation = globalThis.location;
  /** @type {any[]} */
  const signals = [];
  const navState = { canGoBack: false, canGoForward: false, currentEntry: { index: 0 }, addEventListener: () => {} };
  try {
    /** @type {any} */ (globalThis).window = {
      navigation: navState,
      addEventListener: () => {},
      origin: 'http://localhost:47632',
    };
    /** @type {any} */ (globalThis).document = { addEventListener: () => {} };
    /** @type {any} */ (globalThis).history = { state: null, back: () => {}, go: () => {}, pushState: () => {}, replaceState: () => {} };
    /** @type {any} */ (globalThis).location = { href: 'http://localhost:47632/a' };

    const mod = createNavigationModule(
      /** @type {any} */ ({ script: null, miyooOverlaySelector: '', later: setTimeout, unlater: clearTimeout }),
      /** @type {any} */ ({ binding: { token: 't' }, isPc: false, stackEnabled: false, stackDeclared: false }),
      {
        signal: (/** @type {string} */ type, /** @type {any} */ payload) => signals.push({ type, payload }),
        updatePage: () => {},
      },
    );

    mod.publishNavigationState();
    assert.deepEqual(signals.at(-1)?.payload, { canGoBack: false, canGoForward: false });

    navState.canGoBack = true;
    navState.canGoForward = true;
    navState.currentEntry = { index: 1 };
    mod.publishNavigationState();
    assert.deepEqual(signals.at(-1)?.payload, { canGoBack: true, canGoForward: true });
  } finally {
    globalThis.window = prevWindow;
    globalThis.document = prevDocument;
    globalThis.history = prevHistory;
    globalThis.location = prevLocation;
  }
});
