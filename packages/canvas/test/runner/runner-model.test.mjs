// @ts-check
import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildExpandedNativeSceneAndLink,
  classifyPointerGesture,
  createLiveFrameCache,
  persistCanvasSnapshotWithEpoch,
  shouldActivateNativeLive,
  wheelDeltaToSwipe,
} from '../../src/board/native-live-model.mjs';
import { pauseLiveDisplays } from '../../src/board/live-pool.mjs';
import {
  RUNNER_ENTRY_ID,
  RUNNER_ENTRY_ORDER,
  buildRunnerBoardAndSource,
  buildRunnerFrameOverride,
  classifyRunnerSwitch,
  computeStageScale,
  discoverRunnerCapabilities,
  getRunnerDeviceOptions,
  isRunnerOnLoginRoute,
  resolveInitialRunnerState,
  resolveRunnerEffectiveLogin,
  resolveRunnerStartPath,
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

  const pcOverride = buildRunnerFrameOverride({ mode: 'pc', serviceId: 'web', serviceContainerKind: 'app' });
  assert.deepEqual(pcOverride, { devicePreset: 'desktop', host: 'pc', orientation: 'landscape', serviceId: 'web' });

  // 多端体验 H5/平板默认走真实浏览器宿主（host: 'browser'），不把服务的 App 容器参数硬塞进 H5；
  // 仅当入口显式声明 app-ios/app-android/app-harmony 时才激活 App 容器
  const appH5Override = buildRunnerFrameOverride({ mode: 'h5', serviceId: 'goods-dev', serviceContainerKind: 'app' });
  assert.equal(appH5Override?.host, 'browser');
  const appTabletOverride = buildRunnerFrameOverride({ mode: 'tablet', serviceId: 'goods-dev', serviceContainerKind: 'app' });
  assert.equal(appTabletOverride?.host, 'browser');
  const explicitAppOverride = buildRunnerFrameOverride({
    mode: 'h5', serviceId: 'goods-dev', serviceContainerKind: 'app', entryHost: 'app-ios',
  });
  assert.equal(explicitAppOverride?.host, 'app-ios');
  const explicitBrowserOverride = buildRunnerFrameOverride({
    mode: 'h5', serviceId: 'goods-dev', serviceContainerKind: 'app', entryHost: 'browser',
  });
  assert.equal(explicitBrowserOverride?.host, 'browser');
});

test('[业务] runner-model：应用环境模型不列出平铺画板、支持多环境标签与登录态自动分流', () => {
  const multiBoardSingleSvc = {
    runtime: {
      services: [
        {
          id: 'shop-dev',
          label: '微购主站',
          env: 'dev',
          entryPath: '/home?tab=1',
          loginPath: '/login',
          hasLoggedInCookieCheck: true,
          proxyOrigin: 'http://shop-dev.demo.localhost:48123',
          proxy: true,
        },
      ],
    },
    view: {
      scenes: [
        { id: 'b1', title: '商品详情', source: { kind: 'url', service: 'shop-dev', path: '/goods/1' } },
        { id: 'b2', title: '购物车', source: { kind: 'url', service: 'shop-dev', path: '/cart' } },
        { id: 'b3', title: '订单列表', source: { kind: 'url', service: 'shop-dev', path: '/orders' } },
      ],
    },
  };
  const singleCaps = discoverRunnerCapabilities({ data: multiBoardSingleSvc, isPublicReview: false });
  assert.equal(singleCaps.webEntries.length, 1, '单服务多画板只生成 1 个应用入口，绝不平铺画板');
  assert.equal(singleCaps.webEntries[0].id, 'svc:shop-dev');
  assert.equal(singleCaps.webEntries[0].label, '本地 · 微购主站');
  assert.equal(singleCaps.webEntries[0].homePath, '/home?tab=1');
  assert.equal(singleCaps.webEntries[0].loginPath, '/login');

  // 登录态自动分流：未登录进 loginPath，已登录/未知/无 loginPath 进 homePath || '/'
  assert.equal(resolveRunnerStartPath({ entry: singleCaps.webEntries[0], hasLoginCookie: false }), '/login');
  assert.equal(resolveRunnerStartPath({ entry: singleCaps.webEntries[0], hasLoginCookie: true }), '/home?tab=1');
  assert.equal(resolveRunnerStartPath({ entry: singleCaps.webEntries[0], hasLoginCookie: null }), '/home?tab=1');
  assert.equal(resolveRunnerStartPath({ entry: { homePath: '/', loginPath: null }, hasLoginCookie: false }), '/');

  // 多环境服务生成对应环境列表
  const multiEnvData = {
    runtime: {
      services: [
        { id: 'shop-dev', label: '商城', env: 'dev', proxyOrigin: 'http://shop-dev.demo.localhost:48123', proxy: true },
        { id: 'shop-test', label: '商城', env: 'test', proxyOrigin: 'http://shop-test.demo.localhost:48123', proxy: true },
        { id: 'shop-prod', label: '商城', env: 'prod', proxyOrigin: 'http://shop-prod.demo.localhost:48123', proxy: true },
      ],
    },
    view: { scenes: [] },
  };
  const multiCaps = discoverRunnerCapabilities({ data: multiEnvData, isPublicReview: false });
  assert.deepEqual(multiCaps.webEntries.map(e => e.label), ['本地 · 商城', '测试 · 商城', '现网 · 商城']);
  assert.deepEqual(multiCaps.unboundServiceIds, []);

  // 会话内实测登录态覆盖旧 Cookie 探测（防登录后切端/点首页死锁，同时支持真实 401 回落登录页）
  assert.equal(resolveRunnerEffectiveLogin({ probedHasLoginCookie: false, sessionOverride: true }), true);
  assert.equal(resolveRunnerEffectiveLogin({ probedHasLoginCookie: true, sessionOverride: false }), false);
  assert.equal(resolveRunnerEffectiveLogin({ probedHasLoginCookie: false, sessionOverride: null }), false);
  assert.equal(isRunnerOnLoginRoute({ entry: { loginPath: '/login' }, currentRoute: '/login?redirect=%2Fhome' }), true);
  assert.equal(isRunnerOnLoginRoute({ entry: { loginPath: '/login' }, currentRoute: '/home' }), false);

  // 画布引用未绑定服务时收集 unboundServiceIds，供 H5/平板/PC 空态精准提示
  const unboundData = {
    runtime: { services: [], nativeApps: [{ platform: 'ios', bundleId: 'com.album.app' }] },
    view: {
      scenes: [
        { id: 'a1', title: '相册首页', source: { kind: 'url', service: 'album-web', path: '/' } },
        { id: 'a2', title: '相册详情', source: { kind: 'url', service: 'album-web', path: '/detail' } },
      ],
    },
  };
  const unboundCaps = discoverRunnerCapabilities({ data: unboundData, isPublicReview: false });
  assert.equal(unboundCaps.webEntries.length, 0);
  assert.deepEqual(unboundCaps.unboundServiceIds, ['album-web']);

  // 无小程序画板时，miniapp 模式不拿 webEntries 冒充小程序（返回 board: null, source: null）
  const emptyMiniBuilt = buildRunnerBoardAndSource({
    state: { mode: 'miniapp' },
    capabilities: singleCaps,
    data: multiBoardSingleSvc,
  });
  assert.equal(emptyMiniBuilt.board, null);
  assert.equal(emptyMiniBuilt.source, null);

  // 服务声明 container.kind === 'miniapp' 时无需画板即可自动发现为 miniappEntries
  const miniSvcData = {
    runtime: {
      services: [{
        id: 'wxa-dev',
        label: '微信小程序',
        proxyOrigin: 'http://wxa-dev.demo.localhost:48123',
        proxy: true,
        container: { kind: 'miniapp' },
      }],
    },
    view: { scenes: [] },
  };
  const miniSvcCaps = discoverRunnerCapabilities({ data: miniSvcData, isPublicReview: false });
  assert.equal(miniSvcCaps.hasMiniapp, true);
  assert.equal(miniSvcCaps.miniappEntries.length, 1);
  assert.equal(miniSvcCaps.miniappEntries[0].id, 'svc:wxa-dev');
});

test('[业务] runner-model：H5/PC 模式均清理 App 容器 query 并走真实浏览器宿主，board.theme 默认 light 不随暗黑工作台反色', () => {
  const prevDoc = globalThis.document;
  try {
    /** @type {any} */ (globalThis).document = { documentElement: { dataset: { theme: 'dark' } } };
    const data = {
      runtime: {
        services: [{
          id: 'goods-dev',
          label: '微购商品',
          entryPath: '/goods?is_full=1&client_type=ios&tab=1',
          loginPath: '/login',
          hasLoggedInCookieCheck: true,
          proxyOrigin: 'http://goods-dev.demo.localhost:48123',
          proxy: true,
          container: { kind: 'app', fullscreenParam: 'is_full', query: { client_type: 'ios' } },
        }],
        nativeApps: [{ platform: 'ios', bundleId: 'com.demo.app' }],
      },
      view: {
        scenes: [
          {
            id: 'goods-home',
            title: '商品首页',
            source: { kind: 'url', service: 'goods-dev', path: '/goods/detail' },
          },
          {
            id: 'ios-home',
            title: 'iOS 首页',
            poster: '/assets/ios-poster.png',
            source: { kind: 'native-app', platform: 'ios', bundleId: 'com.demo.app' },
          },
        ],
      },
    };
    const capabilities = discoverRunnerCapabilities({ data, isPublicReview: false });

    const h5LoggedIn = buildRunnerBoardAndSource({
      state: { mode: 'h5', h5Preset: 'iphone-14', orientation: 'portrait', entryId: 'svc:goods-dev' },
      capabilities,
      data,
      hasLoginCookie: true,
    });
    assert.equal(h5LoggedIn.board?.context?.host, 'browser');
    assert.equal(h5LoggedIn.source?.container, undefined);
    assert.equal(h5LoggedIn.board?.theme, 'light');
    assert.match(h5LoggedIn.source?.url ?? '', /\/goods\?/);
    assert.doesNotMatch(h5LoggedIn.source?.url ?? '', /is_full=1/);
    assert.doesNotMatch(h5LoggedIn.source?.url ?? '', /client_type=ios/);
    assert.match(h5LoggedIn.source?.url ?? '', /tab=1/);

    const h5LoggedOut = buildRunnerBoardAndSource({
      state: { mode: 'h5', h5Preset: 'iphone-14', orientation: 'portrait', entryId: 'svc:goods-dev' },
      capabilities,
      data,
      hasLoginCookie: false,
    });
    assert.match(h5LoggedOut.source?.url ?? '', /\/login$/);

    const pcBuilt = buildRunnerBoardAndSource({
      state: { mode: 'pc', entryId: 'svc:goods-dev' },
      capabilities,
      data,
      stageSize: { w: 1600, h: 920 },
      hasLoginCookie: true,
    });
    assert.equal(pcBuilt.adaptive, true);
    assert.equal(pcBuilt.board?.device?.w, 1600);
    assert.equal(pcBuilt.board?.device?.h, 920);
    assert.equal(pcBuilt.board?.context?.host, 'pc');
    assert.doesNotMatch(pcBuilt.source?.url ?? '', /is_full=1/);
    assert.doesNotMatch(pcBuilt.source?.url ?? '', /client_type=ios/);
    assert.match(pcBuilt.source?.url ?? '', /tab=1/);

    const nativeBuilt = buildRunnerBoardAndSource({
      state: { mode: 'native', nativePlatform: 'ios' },
      capabilities,
      data,
    });
    assert.equal(nativeBuilt.nativePoster, '/assets/ios-poster.png');
  } finally {
    globalThis.document = prevDoc;
  }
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

test('[业务] native-live-model：persistCanvasSnapshotWithEpoch 单调世代号拦截切换会话/卸载后的晚到旧帧', () => {
  const revoked = [];
  const cache = createLiveFrameCache(8, { revoke: url => revoked.push(url) });
  let currentEpoch = 1;
  let mounted = true;
  let createdUrls = 0;
  const committed = [];
  /** @type {Array<(blob: any) => void>} */
  const pendingCallbacks = [];
  const fakeCanvas = {
    toBlob: cb => { pendingCallbacks.push(cb); },
  };
  const createObjectUrl = () => `blob:frame-${++createdUrls}`;

  // 第 1 次截图在 epoch=1 时发起，但会话在回调到达前已切到 epoch=2
  persistCanvasSnapshotWithEpoch({
    canvas: fakeCanvas,
    boardId: 'ios-1',
    etag: 'etag-old',
    frameCache: cache,
    expectedEpoch: 1,
    isEpochCurrent: expected => mounted && currentEpoch === expected,
    createObjectUrl,
    onCommit: url => committed.push(url),
  });
  currentEpoch = 2;
  pendingCallbacks.shift()({ size: 2048 });
  assert.equal(createdUrls, 0, '过时世代的晚到旧帧不得创建 ObjectURL');
  assert.equal(cache.get('ios-1'), null, '过时世代不得污染帧缓存');
  assert.deepEqual(committed, []);

  // 第 2 次截图在 epoch=2 时正常落盘
  persistCanvasSnapshotWithEpoch({
    canvas: fakeCanvas,
    boardId: 'ios-1',
    etag: 'etag-new',
    frameCache: cache,
    expectedEpoch: 2,
    isEpochCurrent: expected => mounted && currentEpoch === expected,
    createObjectUrl,
    onCommit: url => committed.push(url),
  });
  pendingCallbacks.shift()({ size: 4096 });
  assert.equal(createdUrls, 1);
  assert.deepEqual(cache.get('ios-1'), { objectUrl: 'blob:frame-1', etag: 'etag-new' });
  assert.deepEqual(committed, ['blob:frame-1']);

  // 第 3 次截图在卸载后才回调，不得覆盖缓存或触发 setState
  persistCanvasSnapshotWithEpoch({
    canvas: fakeCanvas,
    boardId: 'ios-1',
    etag: 'etag-unmount',
    frameCache: cache,
    expectedEpoch: 2,
    isEpochCurrent: expected => mounted && currentEpoch === expected,
    createObjectUrl,
    onCommit: url => committed.push(url),
  });
  mounted = false;
  pendingCallbacks.shift()({ size: 1024 });
  assert.equal(createdUrls, 1);
  assert.deepEqual(cache.get('ios-1'), { objectUrl: 'blob:frame-1', etag: 'etag-new' });
  assert.deepEqual(committed, ['blob:frame-1']);
  assert.deepEqual(revoked, []);
});

test('[业务] runner-model：过滤内置只读保留服务（miyoo-frames / builtin），不混入多端体验环境列表也不触发 403', () => {
  // 1) 仅有内置 miyoo-frames（如新立项未绑定业务服务）：多端体验无 Web 能力，入口隐藏且不生成指向 miyoo-frames 的虚拟页
  const builtinOnlyData = {
    runtime: {
      services: [
        {
          id: 'miyoo-frames',
          builtin: true,
          proxy: true,
          proxyOrigin: 'http://miyoo-frames.shop280.miyoo.localhost:48123',
        },
        {
          id: 'miyoo-frames',
          proxy: true,
          proxyOrigin: 'http://miyoo-frames.shop280.miyoo.localhost:48123',
        },
      ],
    },
    view: {
      scenes: [
        { id: 'f1', title: '设计稿', source: { kind: 'frame', frameId: 'f1' } },
      ],
    },
  };
  const builtinOnlyCaps = discoverRunnerCapabilities({ data: builtinOnlyData, isPublicReview: false });
  assert.deepEqual(builtinOnlyCaps.webEntries, []);
  assert.deepEqual(builtinOnlyCaps.miniappEntries, []);
  assert.deepEqual(builtinOnlyCaps.unboundServiceIds, []);
  assert.equal(builtinOnlyCaps.hasWeb, false);
  assert.equal(builtinOnlyCaps.hasAnyContent, false);
  assert.equal(shouldShowRunnerEntry({ isPublicReview: false, hidden: false, hasContent: builtinOnlyCaps.hasAnyContent }), false);
  const emptyBuilt = buildRunnerBoardAndSource({
    state: { mode: 'h5', entryId: 'svc:miyoo-frames' },
    capabilities: builtinOnlyCaps,
    data: builtinOnlyData,
  });
  assert.equal(emptyBuilt.board, null);
  assert.equal(emptyBuilt.source, null);

  // 2) 业务服务 + 内置 miyoo-frames / 其他 builtin 服务共存：只保留真实业务环境
  const mixedData = {
    runtime: {
      services: [
        {
          id: 'miyoo-frames',
          builtin: true,
          proxy: true,
          proxyOrigin: 'http://miyoo-frames.shop277.miyoo.localhost:48123',
        },
        {
          id: 'internal-assets',
          builtin: true,
          proxy: true,
          proxyOrigin: 'http://internal-assets.shop277.miyoo.localhost:48123',
          container: { kind: 'miniapp' },
        },
        {
          id: 'goods-dev',
          label: '微购商品发布页 H5 本地开发 (8083)',
          proxy: true,
          proxyOrigin: 'http://goods-dev.shop277.miyoo.localhost:48123',
        },
      ],
    },
    view: {
      scenes: [
        { id: 'b-frame-ref', title: '异常引用', source: { kind: 'url', service: 'miyoo-frames', path: '/' } },
      ],
    },
  };
  const mixedCaps = discoverRunnerCapabilities({ data: mixedData, isPublicReview: false });
  assert.deepEqual(mixedCaps.webEntries.map(e => e.serviceId), ['goods-dev']);
  assert.deepEqual(mixedCaps.miniappEntries, []);
  assert.deepEqual(mixedCaps.unboundServiceIds, []);
  assert.equal(mixedCaps.serviceMap.has('miyoo-frames'), false);
  assert.equal(mixedCaps.serviceMap.has('internal-assets'), false);
  const initState = resolveInitialRunnerState({ capabilities: mixedCaps, isPublicReview: false });
  assert.equal(initState.mode, 'h5');
  assert.equal(initState.entryId, 'svc:goods-dev');
});

