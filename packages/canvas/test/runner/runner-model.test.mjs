// @ts-check
import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildExpandedNativeSceneAndLink,
  classifyPointerGesture,
  shouldActivateNativeLive,
  wheelDeltaToSwipe,
} from '../../src/board/native-live-model.mjs';
import { pauseLiveDisplays } from '../../src/board/live-pool.mjs';
import {
  RUNNER_ENTRY_ID,
  RUNNER_ENTRY_ORDER,
  buildRunnerFrameOverride,
  classifyRunnerSwitch,
  computeStageScale,
  discoverRunnerCapabilities,
  getRunnerDeviceOptions,
  resolveInitialRunnerState,
  shouldShowRunnerEntry,
  stripContainerQueryParams,
} from '../../src/runner/runner-model.mjs';

test('[业务] runner-model：本地优先端侧模拟器，无原生按 小程序→H5 降级，公网禁用原生', () => {
  const fullData = {
    runtime: {
      services: [{ id: 'web', label: '主站', proxyOrigin: 'http://web.demo.localhost:47632', proxy: true }],
      nativeApps: [{ platform: 'ios', bundleId: 'com.demo.ios', sourceLayer: 'canvas' }],
    },
    view: {
      scenes: [
        { id: 'mp-1', title: '小程序首页', source: { kind: 'miniapp', service: 'web', path: '/mp' } },
        { id: 'h5-1', title: 'H5 首页', source: { kind: 'url', service: 'web', path: '/h5' } },
      ],
    },
  };

  const localCaps = discoverRunnerCapabilities({ data: fullData, isPublicReview: false });
  assert.equal(localCaps.hasNative, true);
  assert.equal(localCaps.hasMiniapp, true);
  assert.equal(localCaps.hasWeb, true);
  const localInit = resolveInitialRunnerState({ capabilities: localCaps, isPublicReview: false });
  assert.equal(localInit.mode, 'native');
  assert.equal(localInit.nativePlatform, 'ios');

  const publicCaps = discoverRunnerCapabilities({ data: fullData, isPublicReview: true });
  assert.equal(publicCaps.hasNative, false);
  const publicInit = resolveInitialRunnerState({ capabilities: publicCaps, isPublicReview: true });
  assert.equal(publicInit.mode, 'miniapp');

  const h5OnlyData = {
    runtime: { services: [{ id: 'web', label: '主站', proxyOrigin: 'http://web.demo.localhost:47632', proxy: true }] },
    view: { scenes: [] },
  };
  const h5Caps = discoverRunnerCapabilities({ data: h5OnlyData, isPublicReview: false });
  assert.equal(h5Caps.hasNative, false);
  assert.equal(h5Caps.hasWeb, true);
  const h5Init = resolveInitialRunnerState({ capabilities: h5Caps, isPublicReview: false });
  assert.equal(h5Init.mode, 'h5');

  // 默认 H5 / 小程序 / 平板机型必须全部命中各自下拉列表选项（避免顶栏显示 Select…）
  const mobileValues = new Set(getRunnerDeviceOptions('mobile').map(opt => opt.value));
  const tabletValues = new Set(getRunnerDeviceOptions('tablet').map(opt => opt.value));
  assert.equal(mobileValues.has(h5Init.h5Preset), true);
  assert.equal(mobileValues.has(buildRunnerFrameOverride({ mode: 'miniapp' })?.devicePreset ?? ''), true);
  assert.equal(tabletValues.has(h5Init.tabletPreset), true);

  const emptyCaps = discoverRunnerCapabilities({ data: { runtime: { services: [] }, view: { scenes: [] } }, isPublicReview: false });
  assert.equal(emptyCaps.hasAnyContent, false);
  assert.equal(shouldShowRunnerEntry({ isPublicReview: false, hidden: false, hasContent: emptyCaps.hasAnyContent }), false);
});

test('[业务] runner-model：两级切端（同宿主热切 vs 跨宿主重载）与旧容器 query 清理', () => {
  assert.equal(
    classifyRunnerSwitch(
      { mode: 'h5', entryId: 'svc:web:/', serviceId: 'web', serviceContainerKind: 'browser' },
      { mode: 'tablet', entryId: 'svc:web:/', serviceId: 'web', serviceContainerKind: 'browser' },
    ),
    'hot',
  );
  assert.equal(
    classifyRunnerSwitch(
      { mode: 'pc', entryId: 'svc:web:/', serviceId: 'web', serviceContainerKind: 'browser' },
      { mode: 'h5', entryId: 'svc:web:/', serviceId: 'web', serviceContainerKind: 'browser' },
    ),
    'reload',
  );
  assert.equal(
    classifyRunnerSwitch(
      { mode: 'h5', entryId: 'svc:web:/a', serviceId: 'web', serviceContainerKind: 'browser' },
      { mode: 'h5', entryId: 'svc:web:/b', serviceId: 'web', serviceContainerKind: 'browser' },
    ),
    'reload',
  );

  const cleaned = stripContainerQueryParams(
    'http://web.demo.localhost:47632/home?tab=1&is_full=1&__miyoo_board=b1',
    { container: { fullscreenParam: 'is_full' } },
  );
  assert.equal(cleaned, 'http://web.demo.localhost:47632/home?tab=1');

  const pcOverride = buildRunnerFrameOverride({ mode: 'pc', serviceId: 'web' });
  assert.deepEqual(pcOverride, { devicePreset: 'desktop', host: 'pc', orientation: 'landscape', serviceId: 'web' });
});

test('[业务] runner-model + native-live-model：舞台等比缩放、手势校准与展开原生画板 bundleId 兜底', () => {
  assert.equal(computeStageScale({ availW: 1000, availH: 855, shellW: 393, shellH: 852 }), 1);
  assert.equal(computeStageScale({ availW: 1000, availH: 600, shellW: 393, shellH: 852 }), 0.704);
  assert.equal(computeStageScale({ availW: 800, availH: 600, shellW: 1920, shellH: 1080, adaptive: true }), 1);

  // 0.5x 缩放下 5px 屏幕位移 = 10px 逻辑位移，应判定为 swipe 而非 tap
  const start = { clientX: 100, clientY: 100, rectLeft: 0, rectTop: 0, rectWidth: 200, rectHeight: 400, timestamp: 100 };
  const end = { clientX: 105, clientY: 100, timestamp: 220 };
  assert.equal(classifyPointerGesture(start, end, { stageScale: 1 })?.kind, 'tap');
  assert.equal(classifyPointerGesture(start, end, { stageScale: 0.5 })?.kind, 'swipe');

  // 0.5x 缩放下 rectHeight=400 对应逻辑高度 800，滚轮滑动幅度按逻辑高度归一化而不放大 2 倍
  const swipeFull = wheelDeltaToSwipe({ deltaY: 100, rectWidth: 400, rectHeight: 800, stageScale: 1 });
  const swipeScaled = wheelDeltaToSwipe({ deltaY: 100, rectWidth: 200, rectHeight: 400, stageScale: 0.5 });
  assert.deepEqual(swipeScaled, swipeFull);

  const expanded = buildExpandedNativeSceneAndLink({
    sourceBoard: { id: 'h5-1', x: 0, y: 0, w: 393, h: 852, context: { host: 'app-ios' } },
    payload: { platform: 'ios', route: '/checkout' },
    projectNativeApps: [{ platform: 'ios', bundleId: 'com.demo.shop' }],
  });
  assert.equal(expanded.scene.source.bundleId, 'com.demo.shop');
});

test('[业务] runner-entry + live-pool：左栏入口顺序 order=7、隐藏显隐与主画布休眠释放', () => {
  assert.equal(RUNNER_ENTRY_ID, 'multi-device-runner');
  assert.equal(RUNNER_ENTRY_ORDER, 7);
  assert.equal(shouldShowRunnerEntry({ isPublicReview: false, hidden: false, hasContent: true }), true);
  assert.equal(shouldShowRunnerEntry({ isPublicReview: false, hidden: true, hasContent: true }), false);
  assert.equal(shouldShowRunnerEntry({ isPublicReview: true, hidden: true, hasContent: true }), true);
  assert.equal(shouldShowRunnerEntry({ isPublicReview: true, hidden: false, hasContent: false }), false);

  // 打开多端体验导致 canvasActive = false 时，主画布活页全部降级为 snapshot 且卸载停泊页，同时主画布已选原生画板退出 liveActive
  const previous = new Map([['b1', 'live'], ['parked-1', 'warm']]);
  const sources = new Map([['b1', { url: 'http://a' }], ['parked-1', { url: 'http://b' }]]);
  const paused = pauseLiveDisplays({ previous, sceneBoardIds: new Set(['b1']), sources });
  assert.equal(paused.get('b1'), 'snapshot');
  assert.equal(paused.has('parked-1'), false);

  const nativeBoard = { id: 'ios-1', source: { kind: 'native-app', platform: 'ios' } };
  assert.equal(shouldActivateNativeLive({ board: nativeBoard, selected: true, visible: true, interactive: false, mode: 'preview' }), false);
  assert.equal(shouldActivateNativeLive({ board: nativeBoard, selected: true, visible: false, interactive: true, mode: 'preview' }), false);
  assert.equal(shouldActivateNativeLive({ board: nativeBoard, selected: true, visible: true, interactive: true, mode: 'preview' }), true);
});
