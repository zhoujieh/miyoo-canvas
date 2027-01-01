import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { BRIDGE_PAGE_TYPES } from '@miyoo/schema/bridge-messages';
import { createContainerModule } from '../src/bridge/container.js';
import {
  appendQueryParamsToScheme,
  quoteForRemoteShell,
  sanitizeNativeParams,
  sanitizeOverrideRoute,
  sanitizeOverrideScheme,
} from '../src/domains/surfaces/native-live-helpers.mjs';
import { createNativeLiveSessionManager } from '../src/domains/surfaces/native-live-session.mjs';
import { handleSurfaceProjectRoutes } from '../src/domains/kernel/server-surfaces-routes.mjs';
import { captureIosSimulatorSurface } from '../src/domains/surfaces/surface-capture.mjs';

function makePng(width = 1179, height = 2556, byte = 0x10) {
  const buf = Buffer.alloc(33, byte);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(buf, 0);
  buf.writeUInt32BE(13, 8);
  buf.write('IHDR', 12, 'ascii');
  buf.writeUInt32BE(width, 16);
  buf.writeUInt32BE(height, 20);
  buf[24] = 8;
  buf[25] = 6;
  return buf;
}

function setupBridgeEnv(containerConfig) {
  const signals = [];
  const winObj = { localStorage: { getItem: () => null, setItem() {}, removeItem() {} } };
  const docObj = {
    readyState: 'complete',
    documentElement: { style: { setProperty() {}, removeProperty() {} } },
    head: { appendChild() {} },
    body: null,
    getElementById: () => null,
    querySelector: () => null,
    querySelectorAll: () => [],
    createElement: () => ({}),
    addEventListener() {},
    dispatchEvent() {},
  };
  const locObj = { href: 'http://shop.miyoo.localhost:48000/goods/1', pathname: '/goods/1', search: '', hash: '' };
  const histObj = { state: null, replaceState() {} };

  const saved = {
    window: globalThis.window,
    document: globalThis.document,
    location: globalThis.location,
    history: globalThis.history,
  };
  globalThis.window = winObj;
  globalThis.document = docObj;
  globalThis.location = locObj;
  globalThis.history = histObj;

  const ctx = {
    script: { dataset: { miyooContainer: JSON.stringify(containerConfig) } },
    boardId: 'h5-goods',
    isPc: false,
    currentSafeArea: { top: 47, right: 0, bottom: 34, left: 0 },
    binding: { token: 't1' },
    miyooOverlaySelector: '[data-miyoo-overlay]',
    rewriteEnabled: false,
    paramName: part => part.split('=')[0],
    appendRawParam: (search, key, val) => `${search ? `${search}&` : '?'}${encodeURIComponent(key)}=${encodeURIComponent(val)}`,
    signal: (type, payload) => signals.push({ type, payload }),
  };
  createContainerModule(ctx, ctx, { signal: ctx.signal });

  return {
    winObj,
    signals,
    restore() {
      for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) delete globalThis[k];
        else globalThis[k] = v;
      }
    },
  };
}

test('[Server] bridge container.js 与 container-legacy.js 截获 openNative 并安全提取动态参数', async () => {
  const env = setupBridgeEnv({
    kind: 'app',
    vars: { clientType: 'ios' },
    bridge: {
      global: 'ShopBridge',
      handlers: {
        native: {
          methodPath: 'cmd',
          methods: {
            openShare: {
              action: 'openNative',
              route: '/goods/share/${item.id}',
              scheme: 'myshop://share?goodsId=${item.id}',
              params: { from: 'h5', title: '${item.name}' },
              paramPaths: { goodsId: 'item.id', price: 'item.price' },
              presentation: 'sheet',
              targetTitle: '原生分享',
            },
            badScheme: {
              action: 'openNative',
              schemePath: 'url',
            },
          },
        },
      },
      legacy: {
        webkitHandler: 'iosApp',
        nativeObject: 'AndroidApp',
        nativeMethod: 'postMessage',
        calls: {
          share: {
            action: 'openNative',
            scheme: 'myshop://share?sku=${skuId}',
            paramPaths: { skuId: 'skuId' },
            presentation: 'modal',
            label: '一键分享',
          },
        },
      },
    },
  });
  try {
    // 1. callHandler 命中 openNative，含模板插值与 query 编码
    env.winObj.ShopBridge.callHandler('native', {
      cmd: 'openShare',
      item: { id: 'g&99', name: '外套', price: 199 },
    });
    assert.equal(env.signals[0]?.type, BRIDGE_PAGE_TYPES.OPEN_NATIVE);
    assert.deepEqual(env.signals[0]?.payload, {
      route: '/goods/share/g&99',
      scheme: 'myshop://share?goodsId=g%2699',
      params: { from: 'h5', title: '外套', goodsId: 'g&99', price: 199 },
      platform: 'ios',
      presentation: 'sheet',
      targetTitle: '原生分享',
    });

    // 2. 危险协议被拦截，不上报 OPEN_NATIVE，并记录 handled: false
    env.signals.length = 0;
    env.winObj.ShopBridge.callHandler('native', { cmd: 'badScheme', url: 'javascript:alert(1)' });
    await Promise.resolve();
    assert.equal(env.signals.some(s => s.type === BRIDGE_PAGE_TYPES.OPEN_NATIVE), false);
    const tracePayload = env.signals.find(s => s.type === BRIDGE_PAGE_TYPES.NATIVE_CALLS)?.payload;
    assert.ok(tracePayload?.calls?.some(c => c.channel === 'openNative' && c.handled === false));

    // 3. legacy iOS webkitHandler 截获 openNative（兼容 shareData 与 data）
    env.signals.length = 0;
    env.winObj.webkit.messageHandlers.iosApp.postMessage({ type: 'share', shareData: { skuId: 'sku-42' } });
    await Promise.resolve();
    const legacySig = env.signals.find(s => s.type === BRIDGE_PAGE_TYPES.OPEN_NATIVE);
    assert.deepEqual(legacySig?.payload, {
      scheme: 'myshop://share?sku=sku-42',
      params: { skuId: 'sku-42' },
      platform: 'ios',
      presentation: 'modal',
      label: '一键分享',
    });
  } finally {
    env.restore();
  }
});

test('[Server] native-live 动态 route/scheme 安全清洗、参数拼接与半屏弹窗标记透传', async () => {
  // 清洗单测
  assert.equal(sanitizeOverrideRoute('/goods/share'), '/goods/share');
  assert.equal(sanitizeOverrideRoute('-bad'), null);
  assert.equal(sanitizeOverrideRoute('/a;whoami'), null);
  assert.equal(sanitizeOverrideRoute('/a&b'), null);
  assert.equal(sanitizeOverrideScheme('myshop://share?id=1&from=h5'), 'myshop://share?id=1&from=h5');
  assert.equal(sanitizeOverrideScheme('javascript:alert(1)'), null);
  assert.equal(sanitizeOverrideScheme('myshop://share$(id)'), null);
  assert.equal(sanitizeOverrideScheme('myshop://share|ls'), null);
  assert.deepEqual(
    sanitizeNativeParams({ goodsId: '100', count: 2, vip: false, __proto__: 'bad', bad: 'a\nb' }),
    { goodsId: '100', count: 2, vip: false },
  );
  assert.equal(
    appendQueryParamsToScheme('MyShop://share?from=h5', { goodsId: 'a&b' }),
    'MyShop://share?from=h5&goodsId=a%26b',
  );
  assert.equal(quoteForRemoteShell('demo://detail'), 'demo://detail');
  assert.equal(quoteForRemoteShell('demo://share?a=1&b=2'), "'demo://share?a=1&b=2'");

  // 会话层：iOS openurl 与 Android am start 透传动态参数与 presentation
  const calls = [];
  const fakeExec = async (cmd, args) => {
    calls.push([cmd, ...args]);
    if (cmd === 'xcrun' && args.includes('booted')) {
      return { stdout: JSON.stringify({ devices: { iOS: [{ udid: 'IOS-1', name: 'iPhone 16 Pro', state: 'Booted' }] } }) };
    }
    if (cmd === 'xcrun' && args.includes('screenshot')) {
      await writeFile(args[args.length - 1], makePng(1206, 2622, 0x22));
      return { stdout: '' };
    }
    if (cmd === 'adb' && args[0] === 'devices') {
      return { stdout: 'List of devices attached\nemulator-5554\tdevice model:Pixel_8\n' };
    }
    if (cmd === 'adb' && args.includes('sys.boot_completed')) {
      return { stdout: '1\n' };
    }
    if (cmd === 'adb' && args.includes('screencap')) {
      return { stdout: makePng(1080, 2400, 0x33) };
    }
    return { stdout: '' };
  };
  const mgr = createNativeLiveSessionManager({ execFileImpl: fakeExec, idleHibernateMs: 0 });
  try {
    const iosRes = await mgr.attach({
      board: {
        id: 'ios-share',
        source: { kind: 'native-app', platform: 'ios', bundleId: 'com.demo.app', scheme: 'myshop://share', presentation: 'sheet' },
      },
      overrideScheme: 'myshop://share?from=h5',
      params: { goodsId: 'g-9' },
    });
    assert.equal(iosRes.presentation, 'sheet');
    assert.equal(mgr.getBoardStatus('ios-share').presentation, 'sheet');
    assert.ok(calls.some(c => c.join(' ') === 'xcrun simctl openurl IOS-1 myshop://share?from=h5&goodsId=g-9'));

    calls.length = 0;
    const andRes = await mgr.attach({
      board: {
        id: 'and-share',
        source: { kind: 'native-app', platform: 'android', appId: 'com.demo.app', scheme: 'myshop://share', presentation: 'modal' },
      },
      params: { goodsId: 'g-9' },
    });
    assert.equal(andRes.presentation, 'modal');
    assert.ok(calls.some(c => c.includes('am') && c.includes('start') && c.includes("'myshop://share?goodsId=g-9'")));
  } finally {
    mgr.dispose();
  }

  // 路由层校验：非法 overrideScheme 返回 400，合法参数透传给 attach
  let capturedOpts = null;
  const rt = {
    verifyPageToken: t => t === 'tok',
    load: async () => ({ view: { scenes: [{ id: 'ios-share', source: { kind: 'native-app', platform: 'ios', presentation: 'sheet' } }] } }),
  };
  const fakeLive = {
    attach: async opts => { capturedOpts = opts; return { ok: true, boardId: 'ios-share' }; },
  };
  const badRes = await handleSurfaceProjectRoutes(
    { method: 'POST', url: '/api/native-live', headers: { host: 'miyoo.localhost:48123', 'x-miyoo-page-token': 'tok' } },
    '/api/native-live',
    { origin: 'http://miyoo.localhost:48123', rt, nativeLive: fakeLive, readJsonBody: async () => ({ action: 'attach', boardId: 'ios-share', overrideScheme: 'javascript:alert(1)' }) },
  );
  assert.equal(badRes.status, 400);
  assert.equal(badRes.body.code, 'INVALID_OVERRIDE_SCHEME');

  const okRes = await handleSurfaceProjectRoutes(
    { method: 'POST', url: '/api/native-live', headers: { host: 'miyoo.localhost:48123', 'x-miyoo-page-token': 'tok' } },
    '/api/native-live',
    {
      origin: 'http://miyoo.localhost:48123',
      rt,
      nativeLive: fakeLive,
      readJsonBody: async () => ({ action: 'attach', boardId: 'ios-share', overrideRoute: '/goods/share', params: { goodsId: '88' } }),
    },
  );
  assert.equal(okRes.status, 200);
  assert.equal(capturedOpts.overrideRoute, '/goods/share');
  assert.deepEqual(capturedOpts.params, { goodsId: '88' });
});

test('[Server] surface-capture 采集半屏弹窗保留 presentation 标记', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'miyoo-cap-sheet-'));
  try {
    await mkdir(path.join(dir, 'canvas'), { recursive: true });
    const fakeExec = async (cmd, args) => {
      if (cmd === 'xcrun' && args.includes('booted')) {
        return { stdout: JSON.stringify({ devices: { iOS: [{ udid: 'IOS-1', name: 'iPhone 15 Pro', state: 'Booted' }] } }) };
      }
      if (cmd === 'xcrun' && args.includes('screenshot')) {
        await writeFile(args[args.length - 1], makePng(1179, 2556, 0x44));
        return { stdout: '' };
      }
      throw new Error('no idb');
    };
    const captured = await captureIosSimulatorSurface({
      projectDir: dir,
      boardId: 'ios-share-sheet',
      route: '/goods/share',
      scheme: 'myshop://share',
      presentation: 'sheet',
      execFileImpl: fakeExec,
    });
    assert.equal(captured.source.presentation, 'sheet');
    assert.equal(captured.captureMeta.presentation, 'sheet');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
