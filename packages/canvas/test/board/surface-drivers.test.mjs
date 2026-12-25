import assert from 'node:assert/strict';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  SURFACE_DRIVER_KINDS,
  clearLiveAttachDrivers,
  getLiveAttachDriver,
  getSurfaceDriver,
  listLiveAttachDrivers,
  listSurfaceDrivers,
  registerLiveAttachDriver,
  registerSurfaceDriver,
  resetSurfaceDrivers,
  resolveBoardSurfaceContext,
  resolveBoardSurfaceDriver,
  resolveMiniappCapsuleState,
  unregisterLiveAttachDriver,
} from '../../src/board/surface-drivers.mjs';
import { loadBundledModule } from '../helpers/esbuild-test-helper.mjs';

test('[业务] 注册表默认导出五类标准画板驱动并支持扩展与重置', () => {
  resetSurfaceDrivers();
  assert.deepEqual(SURFACE_DRIVER_KINDS, ['web', 'miniapp', 'native-app', 'image', 'placeholder']);
  assert.equal(listSurfaceDrivers().length, 5);
  assert.equal(getSurfaceDriver('web').usesIframe, true);
  assert.equal(getSurfaceDriver('miniapp').supportsCapsule, true);
  assert.equal(getSurfaceDriver('native-app').usesIframe, false);
  assert.equal(getSurfaceDriver('native-app').supportsUiTree, true);
  assert.equal(getSurfaceDriver('native-app').supportsLiveAttach, true);
  assert.equal(getSurfaceDriver('unknown-kind').kind, 'placeholder');

  registerSurfaceDriver('miniapp', { label: '自定义小程序驱动' });
  assert.equal(getSurfaceDriver('miniapp').label, '自定义小程序驱动');
  assert.equal(getSurfaceDriver('miniapp').supportsCapsule, true);
  resetSurfaceDrivers();
  assert.equal(getSurfaceDriver('miniapp').label, '小程序容器');
});

test('[业务] registerLiveAttachDriver 支持原生模拟器实时画面流热附着插槽', () => {
  clearLiveAttachDrivers();
  const mockRender = () => React.createElement('div', { 'data-testid': 'mock-simulator-stream' }, 'live-ios');
  registerLiveAttachDriver('ios', {
    label: 'Xcode Simulator',
    interactive: true,
    render: mockRender,
  });
  registerLiveAttachDriver('harmonyos', {
    label: 'DevEco Previewer',
    canAttach: (_board, cfg) => cfg.mode === 'previewer',
    render: () => React.createElement('div', { 'data-testid': 'mock-harmony' }, 'harmony'),
  });

  assert.equal(getLiveAttachDriver('ios')?.label, 'Xcode Simulator');
  assert.equal(getLiveAttachDriver('harmony')?.label, 'DevEco Previewer');
  assert.equal(listLiveAttachDrivers().length, 2);

  const iosBoard = {
    id: 'b-ios',
    source: { kind: 'native-app', platform: 'ios', liveAttach: { mode: 'simulator', deviceName: 'iPhone 16' } },
  };
  const resolvedIos = resolveBoardSurfaceDriver(iosBoard);
  assert.equal(resolvedIos.useLiveAttach, true);
  assert.equal(resolvedIos.liveAttachDriver?.label, 'Xcode Simulator');

  const harmonyMismatch = {
    id: 'b-hm-1',
    source: { kind: 'native-app', platform: 'harmony', liveAttach: { mode: 'emulator' } },
  };
  assert.equal(resolveBoardSurfaceDriver(harmonyMismatch).useLiveAttach, false);

  const harmonyMatch = {
    id: 'b-hm-2',
    source: { kind: 'native-app', platform: 'harmony', liveAttach: { mode: 'previewer' } },
  };
  assert.equal(resolveBoardSurfaceDriver(harmonyMatch).useLiveAttach, true);

  assert.equal(unregisterLiveAttachDriver('ios'), true);
  assert.equal(getLiveAttachDriver('ios'), null);
  clearLiveAttachDrivers();
  assert.equal(listLiveAttachDrivers().length, 0);
});

test('[业务] resolveMiniappCapsuleState 推导默认 87×32 胶囊安全禁区并检测控件遮挡碰撞', () => {
  const safeBoard = {
    id: 'mp-safe',
    device: { w: 375, h: 812, top: 44, bottom: 34, right: 0, left: 0, kind: 'phone' },
    source: {
      kind: 'miniapp',
      appId: 'wx123456',
      designWidth: 750,
      uiTree: {
        unit: 'px',
        viewport: { w: 375, h: 812 },
        nodes: [
          { nodeId: 'btn-left', role: 'button', text: '返回', interactive: true, bounds: { x: 12, y: 48, w: 40, h: 32 } },
        ],
      },
    },
  };
  const safeState = resolveMiniappCapsuleState(safeBoard, { viewport: { w: 375, h: 812, safeAreaTop: 44 } });
  assert.equal(safeState.enabled, true);
  assert.deepEqual(safeState.rect, { x: 281, y: 48, w: 87, h: 32 });
  assert.equal(safeState.hasCollision, false);
  assert.equal(safeState.collisionCount, 0);

  const collidingBoard = {
    ...safeBoard,
    id: 'mp-hit',
    source: {
      ...safeBoard.source,
      uiTree: {
        unit: 'px',
        viewport: { w: 375, h: 812 },
        nodes: [
          { nodeId: 'btn-share', role: 'button', text: '分享', interactive: true, bounds: { x: 300, y: 50, w: 60, h: 28 } },
        ],
      },
    },
  };
  const hitState = resolveMiniappCapsuleState(collidingBoard, { viewport: { w: 375, h: 812, safeAreaTop: 44 } });
  assert.equal(hitState.hasCollision, true);
  assert.equal(hitState.collisionCount, 1);
  assert.equal(hitState.collisions[0].nodeId, 'btn-share');

  const ctx = resolveBoardSurfaceContext(collidingBoard);
  assert.equal(ctx.unit, 'rpx');
  assert.equal(ctx.surface.kind, 'miniapp');
});

test('[业务] DeviceFrame 渲染 native-app 零 iframe 叠加层与 miniapp 胶囊碰撞告警角标', async () => {
  resetSurfaceDrivers();
  const { DeviceFrame } = await loadBundledModule('src/board/device-frame.jsx', { shimReactDom: true });
  const stubBridges = {
    subscribe: () => () => {},
    version: () => 0,
    get: () => undefined,
    getStack: () => null,
    getSnapshot: () => null,
  };

  const nativeBoard = {
    id: 'b-native',
    title: '订单详情',
    theme: 'light',
    device: { w: 390, h: 844, kind: 'phone', top: 47, right: 0, bottom: 34, left: 0, island: true },
    source: {
      kind: 'native-app',
      platform: 'ios',
      snapshotSrc: 'https://example.com/order.png',
      uiTree: {
        unit: 'pt',
        viewport: { w: 390, h: 844 },
        nodes: [
          { nodeId: 'pay-btn', role: 'Button', text: '立即支付', interactive: true, bounds: { x: 24, y: 740, w: 342, h: 48 } },
        ],
      },
    },
  };
  const nativeHtml = renderToStaticMarkup(React.createElement(DeviceFrame, {
    board: nativeBoard,
    source: null,
    display: 'snapshot',
    interactive: true,
    mode: 'edit',
    bridges: stubBridges,
  }));
  assert.ok(!nativeHtml.includes('<iframe'), 'native-app 画板绝不应渲染 iframe');
  assert.ok(nativeHtml.includes('data-surface-kind="native-app"'));
  assert.ok(nativeHtml.includes('data-testid="surface-tree-overlay"'));
  assert.ok(nativeHtml.includes('data-surface-unit="pt"'));

  const miniappBoard = {
    id: 'b-mini',
    title: '小程序首页',
    theme: 'light',
    device: { w: 375, h: 812, kind: 'phone', top: 44, right: 0, bottom: 34, left: 0, island: false },
    source: {
      kind: 'miniapp',
      appId: 'wx998877',
      snapshotSrc: 'https://example.com/mp.png',
      uiTree: {
        unit: 'px',
        viewport: { w: 375, h: 812 },
        nodes: [
          { nodeId: 'nav-action', role: 'button', text: '设置', interactive: true, bounds: { x: 295, y: 50, w: 50, h: 28 } },
        ],
      },
    },
  };
  const miniappHtml = renderToStaticMarkup(React.createElement(DeviceFrame, {
    board: miniappBoard,
    source: null,
    display: 'snapshot',
    interactive: true,
    mode: 'preview',
    bridges: stubBridges,
  }));
  assert.ok(miniappHtml.includes('data-miniapp-capsule="true"'));
  assert.ok(miniappHtml.includes('data-collision="true"'));
  assert.ok(miniappHtml.includes('data-testid="miniapp-capsule-collision-badge"'));
  assert.ok(miniappHtml.includes('遮挡 1'));
});

test('[业务] VisualDiffToggle 与 VisualDiffOverlay 状态辅助函数和渲染契约', async () => {
  const {
    VISUAL_DIFF_MODES,
    VisualDiffOverlay,
    VisualDiffToggle,
    createVisualDiffState,
    cycleVisualDiffMode,
    normalizeVisualDiffOpacity,
    resolveVisualDiffBeforeOpacity,
  } = await loadBundledModule('src/board/visual-diff-toggle.jsx', { shimReactDom: true });

  assert.deepEqual(VISUAL_DIFF_MODES, ['after', 'before', 'overlay']);
  assert.deepEqual(createVisualDiffState(), { mode: 'after', opacity: 0.5 });
  assert.equal(cycleVisualDiffMode('after'), 'before');
  assert.equal(cycleVisualDiffMode('before'), 'overlay');
  assert.equal(cycleVisualDiffMode('overlay'), 'after');
  assert.equal(normalizeVisualDiffOpacity(1.4), 1);
  assert.equal(normalizeVisualDiffOpacity(-0.2), 0);
  assert.equal(resolveVisualDiffBeforeOpacity('after', 0.5), 0);
  assert.equal(resolveVisualDiffBeforeOpacity('before', 0.3), 1);
  assert.equal(resolveVisualDiffBeforeOpacity('overlay', 0.65), 0.65);

  const afterOverlay = renderToStaticMarkup(React.createElement(VisualDiffOverlay, {
    beforeSrc: 'https://example.com/before.png',
    mode: 'after',
    opacity: 0.5,
  }));
  assert.equal(afterOverlay, '');

  const halfOverlay = renderToStaticMarkup(React.createElement(VisualDiffOverlay, {
    beforeSrc: 'https://example.com/before.png',
    mode: 'overlay',
    opacity: 0.4,
    title: '首页',
  }));
  assert.ok(halfOverlay.includes('data-testid="visual-diff-before-layer"'));
  assert.ok(halfOverlay.includes('opacity:0.4'));

  const toggleHtml = renderToStaticMarkup(React.createElement(VisualDiffToggle, {
    mode: 'overlay',
    opacity: 0.6,
  }));
  assert.ok(toggleHtml.includes('data-testid="visual-diff-toggle"'));
  assert.ok(toggleHtml.includes('data-testid="visual-diff-opacity-control"'));
  assert.ok(toggleHtml.includes('改前'));
  assert.ok(toggleHtml.includes('改后'));
});
