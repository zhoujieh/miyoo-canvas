import assert from 'node:assert/strict';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  resolveDeviceContentLayout,
  resolveEffectiveSafeAreaMode,
} from '../../src/board/safe-area-mode.mjs';
import { loadBundledModule } from '../helpers/esbuild-test-helper.mjs';

function makeBridges(viewportFit = null, { topCollision = undefined, statusAppearance = null } = {}) {
  const frame = (viewportFit || topCollision !== undefined || statusAppearance)
    ? {
      ...(viewportFit ? { viewportFit } : {}),
      ...(topCollision !== undefined ? { topCollision } : {}),
      shellState: { statusAppearance, native: [] },
    }
    : undefined;
  return {
    subscribe: () => () => {},
    get: () => frame,
    getStack: () => null,
    version: () => 0,
  };
}

function makeWebBoard(overrides = {}) {
  return {
    id: 'b-web',
    title: 'H5 首页',
    w: 402,
    h: 874,
    theme: 'light',
    device: { w: 402, h: 874, kind: 'phone', top: 62, right: 0, bottom: 34, left: 0, island: true, isPc: false },
    source: { kind: 'url', service: 'web', path: '/' },
    context: {},
    ...overrides,
  };
}

test('[业务] resolveEffectiveSafeAreaMode：覆盖 auto/inset/cover、viewport-fit、fullscreen 与原生/小程序/PC 豁免', () => {
  // auto 模式：遵循真机 viewport-fit 与 fullscreen 物理规则
  assert.equal(resolveEffectiveSafeAreaMode({ boardMode: 'auto', pageViewportFit: 'auto', isAppFullscreen: false }), 'inset');
  assert.equal(resolveEffectiveSafeAreaMode({ boardMode: 'auto', pageViewportFit: 'contain', isAppFullscreen: false }), 'inset');
  assert.equal(resolveEffectiveSafeAreaMode({ boardMode: 'auto', pageViewportFit: 'cover', isAppFullscreen: false }), 'cover');
  assert.equal(resolveEffectiveSafeAreaMode({ boardMode: 'auto', pageViewportFit: 'auto', isAppFullscreen: true }), 'cover');
  assert.equal(resolveEffectiveSafeAreaMode({ pageViewportFit: undefined, isAppFullscreen: false }), 'inset');

  // 显式优先级：画板 > 服务 > auto
  assert.equal(resolveEffectiveSafeAreaMode({ boardMode: 'inset', serviceMode: 'cover', pageViewportFit: 'cover', isAppFullscreen: true }), 'inset');
  assert.equal(resolveEffectiveSafeAreaMode({ boardMode: 'cover', serviceMode: 'inset', pageViewportFit: 'auto', isAppFullscreen: false }), 'cover');
  assert.equal(resolveEffectiveSafeAreaMode({ serviceMode: 'cover', pageViewportFit: 'auto', isAppFullscreen: false }), 'cover');
  assert.equal(resolveEffectiveSafeAreaMode({ serviceMode: 'inset', pageViewportFit: 'cover', isAppFullscreen: true }), 'inset');
  assert.equal(resolveEffectiveSafeAreaMode({ boardMode: 'auto', serviceMode: 'cover', pageViewportFit: 'auto', isAppFullscreen: false }), 'inset');

  // 原生、小程序与 PC 豁免：一律返回 cover，不内缩容器
  assert.equal(resolveEffectiveSafeAreaMode({ boardMode: 'inset', surfaceKind: 'native-app' }), 'cover');
  assert.equal(resolveEffectiveSafeAreaMode({ boardMode: 'inset', surfaceKind: 'miniapp' }), 'cover');
  assert.equal(resolveEffectiveSafeAreaMode({ boardMode: 'inset', isPc: true }), 'cover');
});

test('[业务] resolveDeviceContentLayout：竖屏、横屏与 iPhone Duo 右侧状态栏在 inset/cover 下计算准确', () => {
  // 竖屏 iPhone 16 Pro inset：上下内缩，左右为 0，下发全 0 安全区
  const portraitInset = resolveDeviceContentLayout({
    device: { w: 402, h: 874, top: 62, right: 0, bottom: 34, left: 0, isPc: false },
    effectiveSafeAreaMode: 'inset',
    surfaceKind: 'web',
  });
  assert.deepEqual(portraitInset, {
    isInset: true,
    insetTop: 62,
    insetRight: 0,
    insetBottom: 34,
    insetLeft: 0,
    contentW: 402,
    contentH: 778,
    effectiveSafeArea: { top: 0, right: 0, bottom: 0, left: 0 },
  });

  // 横屏 iPhone 16 Pro inset：左右与底部内缩
  const landscapeInset = resolveDeviceContentLayout({
    device: { w: 874, h: 402, top: 0, right: 62, bottom: 21, left: 62, isPc: false },
    effectiveSafeAreaMode: 'inset',
    surfaceKind: 'web',
  });
  assert.equal(landscapeInset.insetLeft, 62);
  assert.equal(landscapeInset.insetRight, 62);
  assert.equal(landscapeInset.insetBottom, 21);
  assert.equal(landscapeInset.contentW, 750);
  assert.equal(landscapeInset.contentH, 381);

  // iPhone Duo 外屏右侧状态栏 inset：右侧留 84px，底部留 34px
  const duoInset = resolveDeviceContentLayout({
    device: { w: 466, h: 678, top: 0, right: 84, bottom: 34, left: 0, statusPosition: 'right', isPc: false },
    effectiveSafeAreaMode: 'inset',
    surfaceKind: 'web',
  });
  assert.equal(duoInset.isInset, true);
  assert.equal(duoInset.insetRight, 84);
  assert.equal(duoInset.insetBottom, 34);
  assert.equal(duoInset.contentW, 382);
  assert.equal(duoInset.contentH, 644);
  assert.deepEqual(duoInset.effectiveSafeArea, { top: 0, right: 0, bottom: 0, left: 0 });
});

test('[业务] DeviceFrame：inset 内缩定位含 iPhone Duo、cover 全屏铺满且原生与小程序画板不受影响', async () => {
  const { DeviceFrame } = await loadBundledModule('src/board/device-frame.jsx', {
    shimReactDom: true,
    jsx: 'automatic',
  });
  const baseSource = { url: 'http://web.demo.127.0.0.1.nip.io:49001/', bridgeOrigin: 'http://web.demo.127.0.0.1.nip.io:49001' };

  // 1) 普通 Web H5 在 auto 模式（无 viewport-fit=cover）下走 inset，.device-content 精准内缩
  const insetHtml = renderToStaticMarkup(React.createElement(DeviceFrame, {
    board: makeWebBoard(),
    source: baseSource,
    display: 'snapshot',
    interactive: false,
    mode: 'preview',
    bridges: makeBridges('auto'),
  }));
  assert.match(insetHtml, /class="device-screen"[^>]*data-safe-area-mode="inset"/);
  assert.match(insetHtml, /class="device-content"[^>]*data-safe-area-mode="inset"[^>]*style="top:62px;left:0;width:402px;height:778px"/);

  // 2) iPhone Duo 右侧状态栏在 inset 模式下宽缩去 84px、高缩去 34px
  const duoHtml = renderToStaticMarkup(React.createElement(DeviceFrame, {
    board: makeWebBoard({
      id: 'b-duo',
      w: 466,
      h: 678,
      device: { w: 466, h: 678, kind: 'phone', top: 0, right: 84, bottom: 34, left: 0, statusPosition: 'right', cameraCutout: true, isPc: false },
    }),
    source: baseSource,
    display: 'snapshot',
    interactive: false,
    mode: 'preview',
    bridges: makeBridges('auto'),
  }));
  assert.match(duoHtml, /class="device-duo-status"/);
  assert.match(duoHtml, /class="device-content"[^>]*data-safe-area-mode="inset"[^>]*style="top:0;left:0;width:382px;height:644px"/);

  // 3) 页面声明 viewport-fit=cover 或显式 cover → 全屏铺满 402x874
  const coverHtml = renderToStaticMarkup(React.createElement(DeviceFrame, {
    board: makeWebBoard(),
    source: baseSource,
    display: 'snapshot',
    interactive: false,
    mode: 'preview',
    bridges: makeBridges('cover'),
  }));
  assert.match(coverHtml, /class="device-screen"[^>]*data-safe-area-mode="cover"/);
  assert.match(coverHtml, /class="device-content"[^>]*data-safe-area-mode="cover"[^>]*style="width:402px;height:874px"/);

  // 4) 原生画板与小程序画板严禁受 safeAreaMode='inset' 影响
  const nativeHtml = renderToStaticMarkup(React.createElement(DeviceFrame, {
    board: makeWebBoard({
      id: 'b-ios',
      source: { kind: 'native-app', platform: 'ios', route: '/home', snapshotSrc: 'assets/ios.png' },
      context: { safeAreaMode: 'inset' },
    }),
    source: null,
    display: 'snapshot',
    interactive: false,
    mode: 'preview',
    bridges: makeBridges(),
  }));
  assert.match(nativeHtml, /data-surface-kind="native-app"[^>]*data-safe-area-mode="cover"/);
  assert.match(nativeHtml, /class="device-content"[^>]*style="width:402px;height:874px"/);
  assert.doesNotMatch(nativeHtml, /class="device-status"/);

  const miniappHtml = renderToStaticMarkup(React.createElement(DeviceFrame, {
    board: makeWebBoard({
      id: 'b-mp',
      source: { kind: 'miniapp', appId: 'wx123', entryPath: '/pages/home/index', service: 'mp', path: '/' },
      context: { safeAreaMode: 'inset' },
    }),
    source: baseSource,
    display: 'snapshot',
    interactive: false,
    mode: 'preview',
    bridges: makeBridges('auto'),
  }));
  assert.match(miniappHtml, /data-surface-kind="miniapp"[^>]*data-safe-area-mode="cover"/);
  assert.match(miniappHtml, /class="device-content"[^>]*style="width:402px;height:874px"/);
  assert.match(miniappHtml, /device-miniapp-capsule/);
});

test('[业务] BoardProperties：仅对非 PC、非原生、非小程序画板展示安全区模式选择器', async () => {
  const { BoardProperties } = await loadBundledModule('src/board/board-properties.jsx', {
    shimReactDom: true,
    jsx: 'automatic',
  });
  const history = { pending: false, save: async () => ({ ok: true }), saveDefaults: async () => ({ ok: true }), report: () => {} };

  const renderPanel = (scene, device) => renderToStaticMarkup(React.createElement(BoardProperties, {
    id: scene.id,
    data: { canvas: { scenes: [scene], defaults: {} }, devices: {}, etags: { canvas: 'e1' }, runtime: { services: [] } },
    boards: new Map([[scene.id, { id: scene.id, w: device.w, h: device.h, device }]]),
    history,
  }));

  const webMobileHtml = renderPanel(
    { id: 's-web', title: 'H5', device: 'iphone-16-pro', source: { kind: 'url', service: 'web', path: '/' } },
    { w: 402, h: 874, orientation: 'portrait', isPc: false, orientationLocked: false },
  );
  assert.match(webMobileHtml, /aria-label="安全区"/);

  const pcHtml = renderPanel(
    { id: 's-pc', title: 'PC', device: 'desktop', source: { kind: 'url', service: 'web', path: '/' } },
    { w: 1440, h: 900, orientation: 'landscape', isPc: true, orientationLocked: false },
  );
  assert.doesNotMatch(pcHtml, /aria-label="安全区"/);

  const nativeHtml = renderPanel(
    { id: 's-native', title: 'iOS', device: 'iphone-16-pro', source: { kind: 'native-app', platform: 'ios', route: '/home' } },
    { w: 402, h: 874, orientation: 'portrait', isPc: false, orientationLocked: false },
  );
  assert.doesNotMatch(nativeHtml, /aria-label="安全区"/);

  const miniappHtml = renderPanel(
    { id: 's-mp', title: '小程序', device: 'iphone-16-pro', source: { kind: 'miniapp', appId: 'wx1', entryPath: '/pages/a/index' } },
    { w: 402, h: 874, orientation: 'portrait', isPc: false, orientationLocked: false },
  );
  assert.doesNotMatch(miniappHtml, /aria-label="安全区"/);
});

test('[业务] DeviceFrame：topCollision 自动回退 inset、尊重显式 cover 覆盖并应用 inset 状态栏与底栏融色', async () => {
  const { DeviceFrame } = await loadBundledModule('src/board/device-frame.jsx', {
    shimReactDom: true,
    jsx: 'automatic',
  });
  const baseSource = { url: 'http://web.demo.127.0.0.1.nip.io:49001/', bridgeOrigin: 'http://web.demo.127.0.0.1.nip.io:49001' };
  const appearance = {
    leftTone: 'light',
    rightTone: 'light',
    bottomTone: 'dark',
    confidence: 'high',
    topBg: 'rgb(7, 193, 96)',
    bottomBg: 'rgb(242, 242, 242)',
  };

  // 1) auto + viewport-fit=cover + topCollision=true → 回退 inset 并融色顶/底栏
  const fallbackHtml = renderToStaticMarkup(React.createElement(DeviceFrame, {
    board: makeWebBoard({ context: { safeAreaMode: 'auto' } }),
    source: baseSource,
    display: 'live',
    interactive: false,
    mode: 'preview',
    bridges: makeBridges('cover', { topCollision: true, statusAppearance: appearance }),
  }));
  assert.match(fallbackHtml, /class="device-screen"[^>]*data-safe-area-mode="inset"/);
  assert.match(fallbackHtml, /class="device-content"[^>]*data-safe-area-mode="inset"[^>]*style="top:62px;left:0;width:402px;height:778px"/);
  assert.match(fallbackHtml, /class="device-status"[^>]*style="height:62px;background:rgb\(7, 193, 96\)"/);
  assert.match(fallbackHtml, /data-slot="left"[^>]*data-tone="light"/);
  assert.match(fallbackHtml, /data-slot="right"[^>]*data-tone="light"/);
  assert.match(fallbackHtml, /class="device-home"[^>]*data-tone="dark"[^>]*style="height:34px;background:rgb\(242, 242, 242\)"/);

  // 2) 用户显式选择 cover 时无视 topCollision，且 cover 下状态栏与底栏保持透明
  const forcedCoverHtml = renderToStaticMarkup(React.createElement(DeviceFrame, {
    board: makeWebBoard({ context: { safeAreaMode: 'cover' } }),
    source: baseSource,
    display: 'live',
    interactive: false,
    mode: 'preview',
    bridges: makeBridges('cover', { topCollision: true, statusAppearance: appearance }),
  }));
  assert.match(forcedCoverHtml, /class="device-screen"[^>]*data-safe-area-mode="cover"/);
  assert.match(forcedCoverHtml, /class="device-content"[^>]*data-safe-area-mode="cover"[^>]*style="width:402px;height:874px"/);
  assert.doesNotMatch(forcedCoverHtml, /background:rgb\(7, 193, 96\)/);
  assert.doesNotMatch(forcedCoverHtml, /background:rgb\(242, 242, 242\)/);

  // 3) inset 模式下未拿到 topBg（如低置信度 hero）时保留默认深色字，避免白底白字
  const noTopBgHtml = renderToStaticMarkup(React.createElement(DeviceFrame, {
    board: makeWebBoard({ context: { safeAreaMode: 'inset' } }),
    source: baseSource,
    display: 'live',
    interactive: false,
    mode: 'preview',
    bridges: makeBridges('auto', { statusAppearance: { leftTone: 'light', rightTone: 'light', bottomTone: 'light', confidence: 'low' } }),
  }));
  assert.match(noTopBgHtml, /data-slot="left"[^>]*data-tone="dark"/);
  assert.match(noTopBgHtml, /class="device-home"[^>]*data-tone="dark"/);

  // 4) Android / iPad / 横屏 / PC 回归
  const androidHtml = renderToStaticMarkup(React.createElement(DeviceFrame, {
    board: makeWebBoard({
      id: 'b-android',
      w: 412,
      h: 915,
      device: { w: 412, h: 915, kind: 'phone', top: 24, right: 0, bottom: 24, left: 0, isPc: false },
    }),
    source: baseSource,
    display: 'live',
    interactive: false,
    mode: 'preview',
    bridges: makeBridges('cover', { topCollision: true, statusAppearance: appearance }),
  }));
  assert.match(androidHtml, /data-safe-area-mode="inset"/);
  assert.match(androidHtml, /style="top:24px;left:0;width:412px;height:867px"/);

  const pcHtml = renderToStaticMarkup(React.createElement(DeviceFrame, {
    board: makeWebBoard({
      id: 'b-pc',
      w: 1440,
      h: 900,
      device: { w: 1440, h: 900, kind: 'pc', top: 0, right: 0, bottom: 0, left: 0, isPc: true },
    }),
    source: baseSource,
    display: 'live',
    interactive: false,
    mode: 'preview',
    bridges: makeBridges('cover', { topCollision: true }),
  }));
  assert.match(pcHtml, /data-safe-area-mode="cover"/);
});

test('[业务] board-bridge-connect：topCollision 锁定与跨路由释放及 statusBarAppearance RGB 校验', async () => {
  const { connect } = await import('../../src/board/board-bridge-connect.mjs');
  const savedWindow = globalThis.window;
  const listeners = new Map();
  const sentToFrame = [];
  const iframe = {
    dataset: {},
    closest: () => null,
    addEventListener(name, fn) { listeners.set(`iframe:${name}`, fn); },
    removeEventListener(name) { listeners.delete(`iframe:${name}`); },
    contentWindow: { postMessage: msg => sentToFrame.push(msg) },
  };
  globalThis.window = {
    addEventListener(name, fn) { listeners.set(`win:${name}`, fn); },
    removeEventListener(name) { listeners.delete(`win:${name}`); },
  };
  try {
    const origin = 'http://web.demo.127.0.0.1.nip.io:49001';
    const frame = connect(iframe, { url: origin + '/', bridgeOrigin: origin }, 'b-1', () => {}, () => {});
    const onMsg = listeners.get('win:message');
    const source = iframe.contentWindow;
    listeners.get('iframe:load')();
    onMsg({ source, origin, data: { channel: 'miyoo-bridge/1', type: 'hello', sandboxed: false, containerBound: true, viewportFit: 'cover' } });
    const initMsg = sentToFrame.find(m => m.type === 'init');
    const auth = { channel: 'miyoo-bridge/1', frameId: initMsg.frameId, token: initMsg.token };

    const sendState = (route, extra = {}) => onMsg({
      source,
      origin,
      data: {
        ...auth,
        type: 'state',
        state: {
          url: origin + route,
          route,
          title: 't',
          scrollX: 0,
          scrollY: 0,
          viewport: { w: 390, h: 844 },
          documentSize: { w: 390, h: 844 },
          sandboxed: false,
          viewportFit: 'cover',
          ...extra,
        },
      },
    });

    sendState('/index.html#/goods_num_rule', { topCollision: true });
    assert.equal(frame.topCollision, true);
    assert.equal(frame.collisionRoute, '/index.html#/goods_num_rule');

    // 同路由未携带 topCollision 字段时保持锁定
    sendState('/index.html#/goods_num_rule');
    assert.equal(frame.topCollision, true);

    // 切换路由自动释放锁定
    sendState('/index.html#/moments');
    assert.equal(frame.topCollision, false);
    assert.equal(frame.collisionRoute, null);

    // statusBarAppearance 仅接受合法 rgb(r, g, b)
    onMsg({
      source,
      origin,
      data: {
        ...auth,
        type: 'statusBarAppearance',
        appearance: {
          leftTone: 'light',
          rightTone: 'light',
          bottomTone: 'dark',
          confidence: 'high',
          topBg: 'rgb(7, 193, 96)',
          bottomBg: 'url(evil)',
        },
      },
    });
    assert.deepEqual(frame.shellState.statusAppearance, {
      leftTone: 'light',
      rightTone: 'light',
      bottomTone: 'dark',
      confidence: 'high',
      topBg: 'rgb(7, 193, 96)',
    });
    frame.close();
  } finally {
    globalThis.window = savedWindow;
  }
});

test('[业务] board-bridge-connect：CONTENT_READY 与早到 HELLO 在 onload 前同步 viewportFit 并触发 changed', async () => {
  const { connect } = await import('../../src/board/board-bridge-connect.mjs');
  const savedWindow = globalThis.window;
  const savedFetch = globalThis.fetch;
  const listeners = new Map();
  let changedCount = 0;
  const statuses = [];
  const sentToFrame = [];
  const iframe = {
    dataset: {},
    closest: () => null,
    addEventListener(name, fn) { listeners.set(`iframe:${name}`, fn); },
    removeEventListener(name) { listeners.delete(`iframe:${name}`); },
    contentWindow: { postMessage: msg => sentToFrame.push(msg) },
  };
  globalThis.window = {
    location: { pathname: '/' },
    addEventListener(name, fn) { listeners.set(`win:${name}`, fn); },
    removeEventListener(name) { listeners.delete(`win:${name}`); },
  };
  globalThis.fetch = async () => ({ ok: true });
  try {
    const origin = 'http://web.demo.127.0.0.1.nip.io:49001';
    const nonce = '11111111-1111-4111-8111-111111111111';
    const frame = connect(
      iframe,
      { url: origin + '/', bridgeOrigin: origin },
      'b-early-fit',
      () => { changedCount += 1; },
      status => { statuses.push(status); },
    );
    const onMsg = listeners.get('win:message');
    const source = iframe.contentWindow;

    onMsg({ source, origin, data: { channel: 'miyoo-bridge/1', type: 'board-request', nonce } });
    // 未触发 iframe load 前收到携带 viewportFit 的 content-ready
    onMsg({ source, origin, data: { channel: 'miyoo-bridge/1', type: 'content-ready', nonce, viewportFit: 'cover' } });
    assert.equal(frame.viewportFit, 'cover');
    assert.equal(statuses.at(-1), 'ready');
    assert.equal(changedCount, 1);

    // onload 在 HELLO 之前到达时，不丢弃 content-ready 已确认的 viewportFit
    listeners.get('iframe:load')();
    assert.equal(frame.viewportFit, 'cover');

    // 重新测试：早到 HELLO（!loaded）也能在 onload 前同步 viewportFit 并触发 changed
    frame.close();
    changedCount = 0;
    const frame2 = connect(
      iframe,
      { url: origin + '/', bridgeOrigin: origin },
      'b-early-hello',
      () => { changedCount += 1; },
      () => {},
    );
    const onMsg2 = listeners.get('win:message');
    frame2.applySafeArea({
      top: 0, right: 0, bottom: 0, left: 0,
      deviceSafeArea: { top: 47, right: 0, bottom: 34, left: 0 },
      isPc: false,
      theme: 'light',
      safeAreaMode: 'inset',
      declaredSafeAreaMode: 'inset',
    });
    onMsg2({ source, origin, data: { channel: 'miyoo-bridge/1', type: 'hello', sandboxed: false, containerBound: true, viewportFit: 'cover' } });
    assert.equal(frame2.viewportFit, 'cover');
    assert.equal(changedCount, 1);

    // onload 触发后接受早到 HELLO：显式 inset 时 INIT 必须下发 inset + 全 0 安全区
    listeners.get('iframe:load')();
    const initMsg = sentToFrame.find(m => m.type === 'init');
    assert.equal(initMsg.initialSafeArea.safeAreaMode, 'inset');
    assert.deepEqual(initMsg.initialSafeArea.safeArea, { top: 0, right: 0, bottom: 0, left: 0 });
    frame2.close();
  } finally {
    globalThis.window = savedWindow;
    globalThis.fetch = savedFetch;
  }
});
