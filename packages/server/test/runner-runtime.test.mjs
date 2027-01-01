// @ts-check
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import test from 'node:test';
import { createFrameContexts, parseFrameOverrideHeader } from '../src/domains/proxy-snapshot/frame-context.mjs';
import { proxyRuntime } from '../src/domains/proxy-snapshot/proxy.mjs';
import { resolveProxyBoardContext } from '../src/domains/proxy-snapshot/proxy-board-context.mjs';
import {
  appContainerQueryParamNames,
  appContainerStorageIsolationKeys,
  applyContainerResponseCookieIsolation,
  confirmedFrame,
  containerPayload,
  injectBridge,
  stripContainerCookiesForNonAppRequest,
} from '../src/domains/proxy-snapshot/proxy-html-inject.mjs';
import { buildCanvasApiResponse } from '../src/domains/security-public/public-review-guard.mjs';
import { handleSurfaceProjectRoutes } from '../src/domains/kernel/server-surfaces-routes.mjs';
import { createNavigationModule } from '../src/bridge/navigation.js';
import { installScopedLocalStorage } from '../src/bridge/container-safe-area.js';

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
  const origin = 'http://web.demo.localhost:48123';
  const canvasOrigin = 'http://localhost:48123';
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

  // App 容器服务在 H5/平板模式下省略 host 时，服务端正常激活 App 容器与页面栈（stack: true）
  const appH5Ctx = resolveProxyBoardContext(
    { canvas: { scenes: [] } },
    service,
    null,
    '/goods/detail',
    null,
    '__runner__',
    { devicePreset: 'iphone-14', orientation: 'portrait', safeAreaMode: 'cover', serviceId: 'web' },
  );
  assert.equal(appH5Ctx.isPc, false);
  assert.equal(appH5Ctx.stack, true);
  const appContainer = containerPayload(service, appH5Ctx.context, appH5Ctx.isPc, appH5Ctx.device);
  assert.equal(appContainer?.kind, 'app');
  assert.equal(appContainer?.vars?.clientType, 'ios');

  // P1-1：空 scenes 但已配合法代理服务时仍返回 canBind: true 以签发 frame nonce
  const emptyScenesCtx = resolveProxyBoardContext({ canvas: { scenes: [] } }, service, null, '/', null, undefined);
  assert.equal(emptyScenesCtx.canBind, true);

  // P0-1：公网评审模式下 frame-context 放行公开服务与 browser/miniapp/pc，拒绝 app-* 与非公开服务
  const pubIssued1 = frames.issue(origin);
  assert.ok(pubIssued1);
  assert.equal(frames.bind(/** @type {any} */ ({
    method: 'POST',
    headers: {
      origin: canvasOrigin,
      'sec-fetch-site': 'same-origin',
      'x-miyoo-frame': pubIssued1.nonce,
      'x-miyoo-origin': origin,
      'x-miyoo-board': '__runner__',
      'x-miyoo-frame-override': JSON.stringify({ host: 'app-ios', serviceId: 'web' }),
    },
  }), canvasOrigin, { isPublicReview: true, allowedServiceIds: new Set(['web']) }), 400);

  assert.equal(frames.bind(/** @type {any} */ ({
    method: 'POST',
    headers: {
      origin: canvasOrigin,
      'sec-fetch-site': 'same-origin',
      'x-miyoo-frame': pubIssued1.nonce,
      'x-miyoo-origin': origin,
      'x-miyoo-board': '__runner__',
      'x-miyoo-frame-override': JSON.stringify({ host: 'miniapp', serviceId: 'private-admin' }),
    },
  }), canvasOrigin, { isPublicReview: true, allowedServiceIds: new Set(['web']) }), 403);

  assert.equal(frames.bind(/** @type {any} */ ({
    method: 'POST',
    headers: {
      origin: canvasOrigin,
      'sec-fetch-site': 'same-origin',
      'x-miyoo-frame': pubIssued1.nonce,
      'x-miyoo-origin': origin,
      'x-miyoo-board': '__runner__',
      'x-miyoo-frame-override': JSON.stringify({ host: 'miniapp', serviceId: 'web', devicePreset: 'iphone-15-pro' }),
    },
  }), canvasOrigin, { isPublicReview: true, allowedServiceIds: new Set(['web']) }), 204);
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
      host: 'localhost:48123',
      origin: 'http://localhost:48123',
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
    origin: 'http://localhost:48123',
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
    origin: 'http://localhost:48123',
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
    origin: 'http://localhost:48123',
    isPublicReview: false,
    nativeLive,
    readJsonBody,
    verifyPageToken: () => true,
  });
  assert.equal(badTargetRes.status, 400);

  // P1-3：虚拟 boardId 平台后缀与 nativeTarget.platform 不一致 -> 400 PLATFORM_MISMATCH
  const mismatchRes = await handleSurfaceProjectRoutes(makeReq({
    action: 'attach',
    boardId: '__runner_ios__',
    nativeTarget: { platform: 'android' },
  }), '/api/native-live', {
    rt,
    origin: 'http://localhost:48123',
    isPublicReview: false,
    nativeLive,
    readJsonBody,
    verifyPageToken: () => true,
  });
  assert.equal(mismatchRes.status, 400);
  assert.equal(mismatchRes.body.code, 'PLATFORM_MISMATCH');

  // P1-3：拒绝未在项目三层配置中登记的任意 bundleId -> 403 UNREGISTERED_BUNDLE_ID
  const unregisteredRes = await handleSurfaceProjectRoutes(makeReq({
    action: 'attach',
    boardId: '__runner_ios__',
    nativeTarget: { platform: 'ios', bundleId: 'com.apple.mobilesafari' },
  }), '/api/native-live', {
    rt,
    origin: 'http://localhost:48123',
    isPublicReview: false,
    nativeLive,
    readJsonBody,
    verifyPageToken: () => true,
  });
  assert.equal(unregisteredRes.status, 403);
  assert.equal(unregisteredRes.body.code, 'UNREGISTERED_BUNDLE_ID');

  // P2-1：前导连字符 bundleId -> 400 INVALID_BUNDLE_ID
  const hyphenRes = await handleSurfaceProjectRoutes(makeReq({
    action: 'attach',
    boardId: '__runner_ios__',
    nativeTarget: { platform: 'ios', bundleId: '-com.evil.flag' },
  }), '/api/native-live', {
    rt,
    origin: 'http://localhost:48123',
    isPublicReview: false,
    nativeLive,
    readJsonBody,
    verifyPageToken: () => true,
  });
  assert.equal(hyphenRes.status, 400);
  assert.equal(hyphenRes.body.code, 'INVALID_BUNDLE_ID');

  // P1-3：本地 /api/canvas 响应的 runtime.nativeApps 严禁下发本机 deviceId 与 launchArgs
  const canvasApiResp = buildCanvasApiResponse({
    data: {
      canvas: { scenes: [], nativeApps: { ios: { bundleId: 'com.team.demo', entryRoute: '/home' } } },
      view: { scenes: [], nativeApps: { ios: { bundleId: 'com.team.demo', entryRoute: '/home' } } },
      profileNativeApps: { ios: { deviceId: 'SECRET-UDID-999', launchArgs: ['-token', 'secret'] } },
    },
    routing: null,
    meta: { slug: 'demo', title: 'Demo' },
    isPublicReview: false,
  });
  assert.equal(canvasApiResp.runtime.nativeApps?.length, 1);
  assert.equal(canvasApiResp.runtime.nativeApps[0].bundleId, 'com.team.demo');
  assert.equal(canvasApiResp.runtime.nativeApps[0].deviceId, undefined);
  assert.equal(canvasApiResp.runtime.nativeApps[0].launchArgs, undefined);

  // runtime.services 安全透传合法 entryPath 与 env（本地与公网均过滤非法值）
  const routing = proxyRuntime(
    {
      id: 'demo-env',
      slug: 'demo-env',
      services: [
        { id: 'app-dev', label: '主站', origin: 'http://127.0.0.1:48124', proxy: true, env: 'dev', entryPath: '/?share_v2=1', loginPath: '/login' },
        { id: 'app-bad', origin: 'http://127.0.0.1:48125', proxy: true, env: 'invalid', entryPath: '//evil.com' },
      ],
    },
    'miyoo.localhost:48123',
    [],
    'demo-env',
  );
  const devSummary = routing.summary.services.find(s => s.id === 'app-dev');
  const badSummary = routing.summary.services.find(s => s.id === 'app-bad');
  assert.equal(devSummary?.env, 'dev');
  assert.equal(devSummary?.entryPath, '/?share_v2=1');
  assert.equal(badSummary?.env, undefined);
  assert.equal(badSummary?.entryPath, undefined);

  const publicCanvasResp = buildCanvasApiResponse({
    data: { canvas: { scenes: [] }, view: { scenes: [] } },
    routing,
    meta: { slug: 'demo-env', title: 'Demo' },
    isPublicReview: true,
    sessionSecret: 'test-secret',
  });
  const pubDev = publicCanvasResp.runtime.services.find((/** @type {any} */ s) => s.id === 'app-dev');
  assert.equal(pubDev?.env, 'dev');
  assert.equal(pubDev?.entryPath, '/?share_v2=1');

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
      origin: 'http://localhost:48123',
    };
    /** @type {any} */ (globalThis).document = { addEventListener: () => {} };
    /** @type {any} */ (globalThis).history = { state: null, back: () => {}, go: () => {}, pushState: () => {}, replaceState: () => {} };
    /** @type {any} */ (globalThis).location = { href: 'http://localhost:48123/a' };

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

test('[隔离] App 容器 localStorage 隔离：多端体验 H5 浏览器模式清理残留 client_type，App 画板写入不污染同源浏览器视图', () => {
  const appService = {
    id: 'goods-dev',
    proxy: true,
    proxyOrigin: 'http://goods-dev.demo.miyoo.localhost:48123',
    container: {
      kind: 'app',
      fullscreen: { param: 'navigatorType', value: '2' },
      query: { client_type: '${clientType}', version: '${version}' },
      storage: { statusBarStorageKey: '{"statusBarHeight":${top}}' },
    },
  };
  const keys = appContainerStorageIsolationKeys(appService);
  assert.deepEqual(
    keys.sort(),
    ['client_type', 'navigatorType', 'statusBarStorageKey', 'version'],
  );
  assert.deepEqual(appContainerStorageIsolationKeys({ id: 'web', container: { kind: 'browser' } }), []);

  // H5 多端体验（host: 'browser'）：不注入 data-miyoo-container，但透出 data-miyoo-storage-isolate
  const boundBrowser = confirmedFrame(
    appService,
    {
      resolveFrame: (/** @type {string} */ id, /** @type {any} */ override) => resolveProxyBoardContext(
        { canvas: { scenes: [] } }, appService, null, '/static/index.html', null, id, override,
      ),
    },
    '__runner__',
    { devicePreset: 'iphone-14', host: 'browser', orientation: 'portrait', safeAreaMode: 'cover', serviceId: 'goods-dev' },
  );
  assert.equal(boundBrowser?.container, null);
  assert.deepEqual(boundBrowser?.storageIsolateKeys?.slice().sort(), ['client_type', 'navigatorType', 'statusBarStorageKey', 'version']);

  const injected = injectBridge('<!doctype html><html><head></head><body></body></html>', null, 'http://miyoo.localhost:48123', false, {
    frame: { nonce: 'n1', release: 'r1' },
  });
  const finalHtml = injected.finish(boundBrowser);
  assert.doesNotMatch(finalHtml, /data-miyoo-container=/);
  assert.match(finalHtml, /data-miyoo-storage-isolate=/);

  // 模拟浏览器同源 localStorage 已残留旧 App 画板写入的 client_type='ios'
  const prevWindow = globalThis.window;
  const prevStorage = globalThis.Storage;
  try {
    const rawMap = new Map([['client_type', 'ios'], ['token', 'keep-me']]);
    class FakeStorage {
      /** @param {string} k */ getItem(k) { return rawMap.has(k) ? rawMap.get(k) ?? null : null; }
      /** @param {string} k @param {string} v */ setItem(k, v) { rawMap.set(k, String(v)); }
      /** @param {string} k */ removeItem(k) { rawMap.delete(k); }
    }
    const localStorage = new FakeStorage();
    /** @type {any} */ (globalThis).Storage = FakeStorage;
    /** @type {any} */ (globalThis).window = { localStorage };

    installScopedLocalStorage(new Set(keys), 'browser:__runner__', { clearUnscoped: true });
    assert.equal(localStorage.getItem('client_type'), null, '浏览器模式不得读到残留 client_type=ios');
    assert.equal(rawMap.has('client_type'), false, '残留未隔离的 client_type 应被同步清理');
    assert.equal(localStorage.getItem('token'), 'keep-me', '登录态等无关业务 key 必须原样保留');

    // App 画板写入的 client_type 隔离到各自作用域，不再污染原始 client_type
    /** @type {any} */ (globalThis).Storage = FakeStorage;
    FakeStorage.prototype.getItem = function getItem(k) { return rawMap.has(k) ? rawMap.get(k) ?? null : null; };
    FakeStorage.prototype.setItem = function setItem(k, v) { rawMap.set(k, String(v)); };
    FakeStorage.prototype.removeItem = function removeItem(k) { rawMap.delete(k); };
    installScopedLocalStorage(new Set(keys), 'board-app-1', { clearUnscoped: false });
    localStorage.setItem('client_type', 'ios');
    assert.equal(localStorage.getItem('client_type'), 'ios');
    assert.equal(rawMap.has('client_type'), false, 'App 画板写入 client_type 不得污染全局未隔离键');
    assert.equal(rawMap.get('__miyoo_b_board-app-1:client_type'), 'ios');
  } finally {
    globalThis.window = prevWindow;
    globalThis.Storage = prevStorage;
  }

  // Cookie 侧隔离：非 App 浏览器请求剥离残留 client_type/version Cookie 并下发 Max-Age=0 过期头；App 请求与业务 token 均不受影响
  const appSvcWithCookieDomain = { ...appService, cookieDomain: 'shop265.miyoo.localhost', secureCookie: false };
  assert.deepEqual(appContainerQueryParamNames(appSvcWithCookieDomain).sort(), ['client_type', 'navigatorType', 'version']);

  const h5Req = {
    url: '/increase/api/v3/user/popup/getPopupTypeH5',
    headers: {
      cookie: 'token=keep-token; client_type=ios; version=100; other=1',
      referer: 'http://album-dev.shop265.miyoo.localhost:48123/static/index.html#/album_home',
    },
  };
  const h5OutHeaders = { cookie: h5Req.headers.cookie };
  const stripped = stripContainerCookiesForNonAppRequest(h5OutHeaders, h5Req, appSvcWithCookieDomain);
  assert.deepEqual(stripped.sort(), ['client_type', 'version']);
  assert.equal(h5OutHeaders.cookie, 'token=keep-token; other=1');

  const h5ResHeaders = {
    'set-cookie': ['token=fresh-token; Path=/', 'client_type=ios; Path=/'],
  };
  applyContainerResponseCookieIsolation(h5ResHeaders, h5Req, appSvcWithCookieDomain);
  assert.equal(h5ResHeaders['set-cookie'].some(c => c.startsWith('token=fresh-token')), true);
  assert.equal(h5ResHeaders['set-cookie'].some(c => c === 'client_type=ios; Path=/'), false);
  assert.equal(h5ResHeaders['set-cookie'].some(c => c === 'client_type=; Max-Age=0; Path=/'), true);
  assert.equal(h5ResHeaders['set-cookie'].some(c => c === 'client_type=; Max-Age=0; Path=/; Domain=shop265.miyoo.localhost'), true);

  // App 画板请求（Referer 带 client_type=ios&version=5160）不剥离 outgoing Cookie，但上游 Set-Cookie 仍禁止把 client_type 持久化进共享 Cookie 罐
  const appReq = {
    url: '/increase/api/v3/user/popup/getPopupTypeH5',
    headers: {
      cookie: 'token=keep-token; client_type=ios',
      referer: 'http://album-dev.shop265.miyoo.localhost:48123/static/index.html?client_type=ios&version=5160#/album_home',
    },
  };
  const appOutHeaders = { cookie: appReq.headers.cookie };
  assert.deepEqual(stripContainerCookiesForNonAppRequest(appOutHeaders, appReq, appSvcWithCookieDomain), []);
  assert.equal(appOutHeaders.cookie, 'token=keep-token; client_type=ios');
  const appResHeaders = { 'set-cookie': ['client_type=ios; Path=/', 'token=app-token; Path=/'] };
  applyContainerResponseCookieIsolation(appResHeaders, appReq, appSvcWithCookieDomain);
  assert.deepEqual(appResHeaders['set-cookie'], ['token=app-token; Path=/']);
});

test('[回归][P1] mainCookieMirror 与 b-- 子域 H5 Mock 画板隔离 client_type/version', async t => {
  const { buildScenarioProxyContext, createMainCookieMirror } = await import('../src/domains/proxy-snapshot/proxy-scenarios.mjs');
  const { proxyRequest } = await import('../src/domains/proxy-snapshot/proxy.mjs');
  const http = await import('node:http');
  const { once } = await import('node:events');

  const receivedCookies = [];
  const upstream = http.createServer((req, res) => {
    receivedCookies.push({ url: req.url, cookie: req.headers.cookie ?? '' });
    res.writeHead(200, {
      'Content-Type': 'application/json',
      'Set-Cookie': ['client_type=ios; Path=/', 'version=5160; Path=/', 'sid=fresh-sid; Path=/'],
    });
    res.end(JSON.stringify({ ok: true }));
  });
  upstream.listen(0, '127.0.0.1');
  await once(upstream, 'listening');
  t.after(() => new Promise(resolve => upstream.close(resolve)));
  const upstreamPort = upstream.address().port;
  const upstreamOrigin = `http://127.0.0.1:${upstreamPort}`;
  const service = {
    id: 'album-dev',
    origin: upstreamOrigin,
    proxyOrigin: 'http://album-dev.shop.miyoo.localhost:49999',
    container: { kind: 'app', query: { client_type: 'ios', version: '5160' } },
  };
  const mirror = createMainCookieMirror();
  const mainCtx = buildScenarioProxyContext({
    resolved: { service, board: null, mockId: null, identityId: null },
    routing: { profileIdentities: {}, mocks: new Map() },
    identityStore: null,
    traffic: null,
    mainCookieMirror: mirror,
    isPublicReview: false,
  });

  // 1) 主域 App 请求带 client_type/version，响应下发 client_type/version/sid
  assert.equal(mainCtx.observeMainRequestCookie('token=keep-tok; client_type=ios; version=5160'), true);
  assert.equal(mainCtx.recordSetCookies(['client_type=ios; Path=/', 'version=5160; Path=/', 'sid=fresh-sid; Path=/']), true);
  const mergedDirect = mirror.mergeWithMirror('album-dev', 'other=1');
  assert.ok(mergedDirect?.includes('token=keep-tok'));
  assert.ok(mergedDirect?.includes('sid=fresh-sid'));
  assert.equal(mergedDirect?.includes('client_type='), false, 'mainCookieMirror 写入侧必须过滤 client_type');
  assert.equal(mergedDirect?.includes('version='), false, 'mainCookieMirror 写入侧必须过滤 version');

  // 2) 即使 mirror 被外部预污染了 client_type/version，b-- 子域 H5 Mock 画板经 proxyRequest 转发上游后也不得泄露
  mirror.observeRequestCookie('album-dev', 'client_type=ios; version=5160; polluted=1');
  const h5Ctx = buildScenarioProxyContext({
    resolved: { service, board: { id: 'h5-mock-board' }, mockId: 'empty-state', identityId: null },
    routing: { profileIdentities: {}, mocks: new Map() },
    identityStore: null,
    traffic: null,
    mainCookieMirror: mirror,
    isPublicReview: false,
  });
  const proxySrv = http.createServer((req, res) => {
    proxyRequest(
      req,
      res,
      { ...service, proxyOrigin: 'http://b--h5-mock-board.album-dev.shop.miyoo.localhost:49999' },
      { policy: {}, canvasOrigin: 'http://miyoo.localhost:49999' },
      {
        ...h5Ctx,
        isPc: true,
        safeArea: { top: 0, right: 0, bottom: 0, left: 0 },
        rewriteEnabled: false,
        canBind: false,
      },
    );
  });
  proxySrv.listen(0, '127.0.0.1');
  await once(proxySrv, 'listening');
  t.after(() => new Promise(resolve => proxySrv.close(resolve)));
  const proxyPort = proxySrv.address().port;

  const h5Res = await fetch(`http://127.0.0.1:${proxyPort}/api/h5-check`, {
    headers: {
      Host: 'b--h5-mock-board.album-dev.shop.miyoo.localhost:49999',
      Cookie: 'client_type=ios; version=5160; browser_only=yes',
    },
  });
  assert.equal(h5Res.status, 200);
  await h5Res.text();
  assert.equal(receivedCookies.length, 1);
  const sentCookie = receivedCookies[0].cookie;
  assert.ok(sentCookie.includes('token=keep-tok'));
  assert.ok(sentCookie.includes('sid=fresh-sid'));
  assert.ok(sentCookie.includes('browser_only=yes'));
  assert.equal(sentCookie.includes('client_type='), false, 'b-- 子域 H5 Mock 发往上游的 Cookie 严禁含 client_type');
  assert.equal(sentCookie.includes('version='), false, 'b-- 子域 H5 Mock 发往上游的 Cookie 严禁含 version');
});

