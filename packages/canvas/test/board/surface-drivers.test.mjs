import assert from 'node:assert/strict';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  SURFACE_DRIVER_KINDS,
  clearLiveAttachDrivers,
  formatBoardSourceLabel,
  getLiveAttachDriver,
  getSourcePolicy,
  getSurfaceDriver,
  hasBoardOfflineUiTree,
  isFrameStyleWritebackBoard,
  isMiniappSurface,
  isNativeAppSurface,
  isPlaceholderSurface,
  listLiveAttachDrivers,
  listSurfaceDrivers,
  registerLiveAttachDriver,
  registerSurfaceDriver,
  resetSurfaceDrivers,
  resolveBoardSurfaceContext,
  resolveBoardSurfaceDriver,
  resolveMiniappCapsuleState,
  resolveUnconnectedBoardDiagnostic,
  supportsBoardServiceLogin,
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
  const { DeviceFrame, preloadNativeLiveContainer } = await loadBundledModule('src/board/device-frame.jsx', { shimReactDom: true });
  await preloadNativeLiveContainer();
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

test('[业务] native-live-model 激活条件、手势归一化、滚轮转滑动与防泄漏 LRU 帧缓存', async () => {
  const {
    classifyPointerGesture,
    createLiveFrameCache,
    shouldActivateNativeLive,
    wheelDeltaToSwipe,
  } = await import('../../src/board/native-live-model.mjs');

  const nativeBoard = { source: { kind: 'native-app', platform: 'ios', liveAttach: { interactive: true } } };
  assert.equal(shouldActivateNativeLive({ board: nativeBoard, selected: true, visible: true, mode: 'preview' }), true);
  assert.equal(shouldActivateNativeLive({ board: nativeBoard, selected: false, visible: true, mode: 'preview' }), false);
  assert.equal(shouldActivateNativeLive({ board: nativeBoard, selected: true, visible: false, mode: 'preview' }), false);
  assert.equal(shouldActivateNativeLive({ board: nativeBoard, selected: true, visible: true, mode: 'edit' }), false);
  assert.equal(shouldActivateNativeLive({ board: nativeBoard, selected: true, visible: true, mode: 'preview', isPublicReview: true }), false);
  assert.equal(shouldActivateNativeLive({ board: { source: { kind: 'native-app', liveAttach: { interactive: false } } }, selected: true, visible: true, mode: 'preview' }), false);

  const tap = classifyPointerGesture(
    { clientX: 100, clientY: 200, rectLeft: 0, rectTop: 0, rectWidth: 400, rectHeight: 800, timestamp: 1000 },
    { clientX: 102, clientY: 201, timestamp: 1080 },
  );
  assert.deepEqual(tap, { kind: 'tap', x: 0.255, y: 0.2512 });

  const swipe = classifyPointerGesture(
    { clientX: 200, clientY: 600, rectLeft: 0, rectTop: 0, rectWidth: 400, rectHeight: 800, timestamp: 1000 },
    { clientX: 200, clientY: 200, timestamp: 1200 },
  );
  assert.equal(swipe.kind, 'swipe');
  assert.ok(swipe.y2 < swipe.y1);
  assert.equal(swipe.durationMs, 200);

  const wheel = wheelDeltaToSwipe({ deltaX: 0, deltaY: 240, rectWidth: 400, rectHeight: 800 });
  assert.equal(wheel.kind, 'swipe');
  assert.ok(wheel.y2 < wheel.y1);

  const revoked = [];
  const cache = createLiveFrameCache(2, { revoke: url => revoked.push(url) });
  cache.set('b1', 'blob:1', 'e1');
  cache.set('b2', 'blob:2', 'e2');
  cache.set('b1', 'blob:1b', 'e1b');
  assert.deepEqual(revoked, ['blob:1']);
  cache.set('b3', 'blob:3', 'e3');
  assert.equal(cache.size(), 2);
  assert.deepEqual(revoked, ['blob:1', 'blob:2']);
});

test('[业务] createMjpegChunkParser 跨分片解析完整 JPEG 帧并抵御损坏字节', async () => {
  const { createMjpegChunkParser } = await import('../../src/board/native-live-model.mjs');
  const frames = [];
  const parser = createMjpegChunkParser(frame => frames.push(Array.from(frame)));
  const hdr = new TextEncoder().encode('--miyoo-frame\r\nContent-Type: image/jpeg\r\n\r\n');
  const f1 = new Uint8Array([0xff, 0xd8, 0x01, 0x02, 0xff, 0xd9]);
  const f2 = new Uint8Array([0xff, 0xd8, 0x03, 0x04, 0x05, 0xff, 0xd9]);
  // 跨分片切断 SOI (0xff | 0xd8) 与 EOI (0xff | 0xd9)
  parser.push(new Uint8Array([...hdr, 0xff]));
  parser.push(new Uint8Array([0xd8, 0x01, 0x02, 0xff]));
  assert.equal(frames.length, 0);
  parser.push(new Uint8Array([0xd9, 0x0d, 0x0a, ...hdr, ...f2]));
  assert.deepEqual(frames, [Array.from(f1), Array.from(f2)]);
});

test('[业务] formatNativeLivePhaseLabel 与 shouldShowNativeLiveStatus 门控首帧就绪', async () => {
  const { formatNativeLivePhaseLabel, shouldShowNativeLiveStatus } = await import('../../src/board/native-live-model.mjs');
  assert.equal(formatNativeLivePhaseLabel({ phase: 'booting_simulator', deviceName: 'iPhone 18 Pro' }), '正在启动 iPhone 18 Pro…');
  assert.equal(formatNativeLivePhaseLabel({ phase: 'launching_app', bundleId: 'com.demo.app' }), '正在打开 com.demo.app…');
  assert.equal(formatNativeLivePhaseLabel({ phase: 'live' }), '正在加载首帧…');
  assert.equal(formatNativeLivePhaseLabel({ phase: 'error', message: '未安装应用' }), '未安装应用');

  assert.equal(shouldShowNativeLiveStatus({ attachPhase: 'booting_simulator', hasLiveCanvasFrame: false }), true);
  assert.equal(shouldShowNativeLiveStatus({ attachPhase: 'launching_app', hasLiveCanvasFrame: false }), true);
  assert.equal(shouldShowNativeLiveStatus({ attachPhase: 'live', hasLiveCanvasFrame: false }), true);
  assert.equal(shouldShowNativeLiveStatus({ attachPhase: 'live', hasLiveCanvasFrame: true }), false);
  assert.equal(shouldShowNativeLiveStatus({ attachPhase: 'error', hasLiveCanvasFrame: true }), true);
  assert.equal(shouldShowNativeLiveStatus({ attachPhase: 'idle', hasLiveCanvasFrame: false }), false);
});

test('[业务] formatNativeLiveOverlayCopy 与 findScenePrewarmBoard 行为正确', async () => {
  const { formatNativeLiveOverlayCopy, findScenePrewarmBoard } = await import('../../src/board/native-live-model.mjs');
  assert.deepEqual(
    formatNativeLiveOverlayCopy({ phase: 'booting_simulator', deviceName: 'iPhone 18 Pro' }),
    { title: '正在启动 iPhone 18 Pro…', detail: '首次启动模拟器约需 15–20 秒' },
  );
  assert.deepEqual(
    formatNativeLiveOverlayCopy({ phase: 'launching_app', bundleId: 'com.demo.app' }),
    { title: '正在打开 com.demo.app…', detail: '冷启动应用约需数秒，请稍候' },
  );
  assert.deepEqual(
    formatNativeLiveOverlayCopy({ phase: 'error', message: '未找到模拟器' }),
    { title: '模拟器连接失败', detail: '未找到模拟器' },
  );

  const scene = {
    id: 's1',
    boards: [
      { id: 'web-1', source: { kind: 'url', url: 'http://localhost:3000' } },
      { id: 'ios-off', source: { kind: 'native-app', platform: 'ios', liveAttach: { interactive: false } } },
      { id: 'ios-live', source: { kind: 'native-app', platform: 'ios', bundleId: 'com.demo.app' } },
      { id: 'ios-second', source: { kind: 'native-app', platform: 'ios', bundleId: 'com.demo.app' } },
    ],
  };
  assert.equal(findScenePrewarmBoard(scene)?.id, 'ios-live');
  assert.equal(findScenePrewarmBoard(scene, { isPublicReview: true }), null);
  assert.equal(findScenePrewarmBoard({ id: 'empty', boards: [] }), null);
});

test('[业务] contextKind 与 buildBoardContextItems 完整支持原生画板右键菜单及展开为新画板', async () => {
  const { contextKind } = await import('../../src/canvas/canvas-guides.mjs');
  const makeTarget = matches => ({
    closest: selector => {
      const parts = selector.split(',').map(s => s.trim());
      return parts.some(part => matches.includes(part)) ? {} : null;
    },
  });
  // 选中画板内的原生实时容器、控件树叠加层、静态图片均应返回 board（而非浏览器原生菜单）
  assert.equal(contextKind(makeTarget(['[data-board]', '[data-board-surface][data-selected="true"]', '.device-native-live'])), 'board');
  assert.equal(contextKind(makeTarget(['[data-board]', '[data-board-surface][data-selected="true"]', '.device-surface-tree-overlay'])), 'board');
  assert.equal(contextKind(makeTarget(['[data-board]', '[data-board-surface][data-selected="true"]', '.board-image'])), 'board');
  // 菜单/控件内部仍返回 native
  assert.equal(contextKind(makeTarget(['[role="menu"]', '[data-board]'])), 'native');
  assert.equal(contextKind(makeTarget(['[data-canvas-controls]', '[data-board]'])), 'native');

  const { buildBoardContextItems } = await loadBundledModule('src/board/board-context.jsx', { shimReactDom: true });
  let expandedPayload = null;
  const baseGuides = { state: { lines: [], visible: true }, toggle: () => {}, clear: () => {}, remove: () => {} };
  const iosBoard = {
    id: 'ios-home',
    title: '原生首页',
    w: 393,
    h: 852,
    device: { w: 393, h: 852 },
    source: { kind: 'native-app', platform: 'ios', bundleId: 'com.demo.app', route: 'HomeVC' },
  };
  const iosItems = buildBoardContextItems({
    menu: {
      boardId: 'ios-home',
      nativeTarget: {
        route: 'HomeVC',
        viewport: { w: 393, h: 852 },
        hit: { selector: '[accessibility-id="buy_btn"]', text: '立即购买', role: 'Button', rect: { x: 20, y: 700, w: 353, h: 48 } },
      },
    },
    frame: null,
    stack: null,
    openUrl: null,
    guides: baseGuides,
    canvasBg: 'default',
    onFocusBoard: () => {},
    onExpandElement: payload => { expandedPayload = payload; },
    onCreateGroup: () => {},
    onAutoArrange: () => {},
    onDeleteBoards: () => {},
    selectedBoardIds: ['ios-home', 'ios-detail'],
    boardItem: iosBoard,
    addGuide: () => {},
    setCanvasBg: () => {},
  });
  const labels = iosItems.filter(i => i.type !== 'divider').map(i => i.label);
  const ids = iosItems.filter(i => i.type !== 'divider').map(i => i.id).filter(Boolean);
  assert.ok(ids.includes('expand-board-element'));
  assert.ok(labels.includes('展开为新画板'));
  assert.ok(ids.includes('native-force-reload'));
  assert.ok(ids.includes('native-sync-tree'));
  assert.ok(ids.includes('native-open-window'));
  assert.ok(ids.includes('native-stop-simulator'));
  assert.ok(labels.includes('聚焦此画板'));
  assert.ok(labels.includes('创建分组'));
  assert.ok(labels.includes('自动整理所选画板'));
  assert.ok(labels.includes('删除所选画板'));
  assert.equal(labels.includes('返回上一页'), false);
  assert.equal(labels.includes('前进'), false);
  assert.equal(labels.includes('在新标签页打开页面'), false);

  iosItems.find(i => i.id === 'expand-board-element').onClick();
  assert.equal(expandedPayload?.native, true);
  assert.equal(expandedPayload?.element?.selector, '[accessibility-id="buy_btn"]');
  assert.equal(expandedPayload?.element?.text, '立即购买');
  assert.equal(expandedPayload?.selectedPage?.sceneId, 'ios-home');
  assert.equal(expandedPayload?.selectedPage?.route, 'HomeVC');

  // Android 不显示「打开模拟器窗口」
  const androidItems = buildBoardContextItems({
    menu: { boardId: 'and-home' },
    frame: null,
    stack: null,
    openUrl: null,
    guides: baseGuides,
    canvasBg: 'default',
    onFocusBoard: () => {},
    boardItem: { ...iosBoard, id: 'and-home', source: { kind: 'native-app', platform: 'android', appId: 'com.demo' } },
    addGuide: () => {},
    setCanvasBg: () => {},
  });
  assert.equal(androidItems.some(i => i.id === 'native-open-window'), false);
  assert.equal(androidItems.some(i => i.id === 'native-stop-simulator'), true);
});

test('[业务] LoadingOverlay 通用蒙层组件覆盖加载态/报错态/隐藏态且 NativeLiveContainer 移除旧窄胶囊', async () => {
  const { LoadingOverlay } = await loadBundledModule('src/ui/loading-overlay.jsx', {
    shimReactDom: true,
    jsx: 'automatic',
  });
  const hiddenHtml = renderToStaticMarkup(React.createElement(LoadingOverlay, { visible: false, title: '隐藏中' }));
  assert.equal(hiddenHtml, '');

  const loadingHtml = renderToStaticMarkup(React.createElement(LoadingOverlay, {
    visible: true,
    title: '正在启动 iPhone 18 Pro…',
    detail: '首次启动模拟器约需 15–20 秒',
    testId: 'native-live-loading-overlay',
  }));
  assert.match(loadingHtml, /ui-loading-overlay/);
  assert.match(loadingHtml, /data-phase="loading"/);
  assert.match(loadingHtml, /role="status"/);
  assert.match(loadingHtml, /正在启动 iPhone 18 Pro…/);
  assert.match(loadingHtml, /首次启动模拟器约需 15–20 秒/);
  assert.match(loadingHtml, /scene-working-ring-svg/);

  const errorHtml = renderToStaticMarkup(React.createElement(LoadingOverlay, {
    visible: true,
    phase: 'error',
    title: '模拟器连接失败',
    detail: '未安装目标应用',
    actionLabel: '重试',
    onAction: () => {},
    compact: true,
    testId: 'native-live-loading-overlay',
  }));
  assert.match(errorHtml, /data-phase="error"/);
  assert.match(errorHtml, /data-compact="true"/);
  assert.match(errorHtml, /role="alert"/);
  assert.match(errorHtml, /未安装目标应用/);
  assert.match(errorHtml, /重试/);

  const { NativeLiveContainer } = await loadBundledModule('src/board/native-live-container.jsx', {
    shimReactDom: true,
    jsx: 'automatic',
  });
  const containerHtml = renderToStaticMarkup(React.createElement(NativeLiveContainer, {
    board: {
      id: 'ios-test',
      title: '测试页',
      device: { w: 393, h: 852 },
      source: { kind: 'native-app', platform: 'ios', bundleId: 'com.demo.app' },
    },
    posterUrl: '/assets/test.png',
    selected: false,
    visible: true,
    mode: 'preview',
  }));
  assert.match(containerHtml, /device-native-live/);
  assert.doesNotMatch(containerHtml, /device-native-live-status/);
});

test('[业务] surface-drivers 细粒度 source 策略表统一收拢标签、样式回写、登录与离线控件树判定', () => {
  assert.equal(getSourcePolicy('frame').styleWritebackMode, 'frame-html');
  assert.equal(getSourcePolicy('url').styleWritebackMode, 'change-sheet');
  assert.equal(isFrameStyleWritebackBoard({ source: { kind: 'frame', frameId: 'frame-a' } }), true);
  assert.equal(isFrameStyleWritebackBoard({ source: { kind: 'url', url: 'http://127.0.0.1:3000' } }), false);

  assert.equal(formatBoardSourceLabel({ kind: 'url', service: 'shop', path: '/cart' }), 'shop · /cart');
  assert.equal(formatBoardSourceLabel({ kind: 'frame', frameId: 'frame-1', path: 'frames/frame-1.html' }), 'frames/frame-1.html');
  assert.equal(formatBoardSourceLabel({ kind: 'miniapp', entryPath: '/pages/home' }), '/pages/home');
  assert.equal(formatBoardSourceLabel({ kind: 'native-app', route: '/home' }), '/home');
  assert.equal(formatBoardSourceLabel({ kind: 'image', src: 'assets/a.png' }), 'assets/a.png');
  assert.equal(formatBoardSourceLabel({ kind: 'placeholder', reason: '待生成' }), '待生成');

  assert.equal(hasBoardOfflineUiTree({ source: { kind: 'native-app', uiTree: { nodes: [] } } }), true);
  assert.equal(hasBoardOfflineUiTree({ source: { kind: 'miniapp', uiTree: { nodes: [] } } }), true);
  assert.equal(hasBoardOfflineUiTree({ source: { kind: 'url', uiTree: { nodes: [] } } }), false);

  assert.equal(isNativeAppSurface({ source: { kind: 'native-app' } }), true);
  assert.equal(isMiniappSurface({ source: { kind: 'miniapp' } }), true);
  assert.equal(isPlaceholderSurface({ source: { kind: 'placeholder' } }), true);
  assert.equal(supportsBoardServiceLogin({ kind: 'url', service: 'shop', path: '/' }), true);
  assert.equal(supportsBoardServiceLogin({ kind: 'frame', frameId: 'frame-1', path: 'frames/frame-1.html' }), false);

  const frameDiag = resolveUnconnectedBoardDiagnostic({
    id: 'b1', title: 'Frame', source: { kind: 'frame', path: 'frames/frame-1.html' },
  });
  assert.equal(frameDiag.stateKind, 'unconnected');
  assert.equal(frameDiag.diagnostic.filePath, 'frames/frame-1.html');
  assert.match(frameDiag.diagnostic.summary, /Frame/);

  const imgDiag = resolveUnconnectedBoardDiagnostic({
    id: 'b2', title: 'Img', source: { kind: 'image', src: 'assets/missing.png' },
  }, { url: '/assets/missing.png' });
  assert.equal(imgDiag.stateKind, 'image-failed');
  assert.equal(imgDiag.canRetry, true);
});
