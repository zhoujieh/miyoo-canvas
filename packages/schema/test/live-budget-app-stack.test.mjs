import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import {
  MAX_MOUNTED_LAYERS,
  MAX_STACK_DEPTH,
  TAB_BAR_HEIGHT,
  clearExitingLayer,
  createStackState,
  isAdapterApp,
  isAdapterDriven,
  isAppHost,
  isAppTabBarActive,
  isStackActive,
  isValidTabPath,
  markStackUnloaded,
  normalizeTabBar,
  popStackLayer,
  pushStackLayer,
  resolveTabUrl,
  switchStackTab,
  syncStackConfig,
  tabBarTotalHeight,
} from '@miyoo/schema/app-stack';
import {
  ISOLATED_SUBDOMAIN_BUDGET_WEIGHT,
  boardSourceSignature,
  capacity,
  isIsolatedSubdomainSource,
  liveFrames,
  liveSource,
  nextOverviewState,
  nextSnapshotOverviewState,
} from '@miyoo/schema/live-budget';

describe('下沉模块 @miyoo/schema/live-budget 行为一致性', () => {
  test('[代理] live-budget：liveSource 解析代理来源、身份隔离 b-- 子域、预览离线与主题参数', () => {
    const services = new Map([
      [
        'shop',
        {
          id: 'shop',
          origin: 'http://127.0.0.1:4100',
          proxyOrigin: 'http://p--shop--demo.localhost:47632',
          proxy: true,
          themeVia: 'query',
          themeParam: 'theme',
          configHash: 'svc-h1',
          container: { kind: 'app' },
        },
      ],
    ]);

    const normal = liveSource(
      { id: 'home', theme: 'dark', source: { kind: 'url', service: 'shop', path: '/index' } },
      services,
    );
    assert.equal(normal.url, 'http://p--shop--demo.localhost:47632/index?theme=dark');
    assert.equal(normal.bridgeOrigin, 'http://p--shop--demo.localhost:47632');
    assert.deepEqual(normal.container, { kind: 'app' });

    const isolated = liveSource(
      {
        id: 'vip-home',
        theme: 'light',
        data: { identity: 'vip' },
        source: { kind: 'url', service: 'shop', path: '/vip' },
      },
      services,
      [],
      { identities: [{ id: 'vip', configHash: 'id-h1' }] },
    );
    assert.equal(isolated.isolatedSubdomain, true);
    assert.equal(isIsolatedSubdomainSource(isolated), true);
    assert.match(isolated.configHash, /svc-h1\|vip\|id-h1/);

    const offlinePreview = liveSource(
      { id: 'pr-board', 'x-preview': 'pr-99', source: { kind: 'url', service: 'shop', path: '/pr' } },
      services,
      [],
    );
    assert.deepEqual(offlinePreview, { offline: true, previewId: 'pr-99' });
    assert.equal(liveSource({ id: 'mp', source: { kind: 'miniapp', entryPath: 'pages/a' } }, services), null);

    const mpProxy = liveSource(
      { id: 'mp-live', theme: 'light', source: { kind: 'miniapp', appId: 'wx1', service: 'shop', path: '/pages/home' } },
      services,
    );
    assert.equal(mpProxy.url, 'http://p--shop--demo.localhost:47632/pages/home?theme=light');
    assert.equal(mpProxy.bridgeOrigin, 'http://p--shop--demo.localhost:47632');

    const mpDirect = liveSource(
      { id: 'mp-url', source: { kind: 'miniapp', appId: 'wx1', url: 'https://mp.example.com/app' } },
      services,
    );
    assert.deepEqual(mpDirect, { url: 'https://mp.example.com/app' });
  });

  test('[业务] live-budget：概览迟滞阈值、内存档位容量与 liveFrames 视口预算调度', () => {
    assert.equal(nextOverviewState(null, 0.15), true);
    assert.equal(nextOverviewState(true, 0.17), true);
    assert.equal(nextOverviewState(true, 0.19), false);
    assert.equal(nextSnapshotOverviewState(null, 0.39), true);
    assert.equal(nextSnapshotOverviewState(true, 0.43), false);
    assert.equal(capacity({ deviceMemory: 4 }), 10);
    assert.equal(capacity({ deviceMemory: 8 }), 16);
    assert.equal(capacity({ deviceMemory: 16 }, { maxFrames: 12 }), 12);

    const boards = [
      { id: 'b1', x: 0, y: 0, w: 390, h: 844 },
      { id: 'b2', x: 500, y: 0, w: 390, h: 844 },
    ];
    const sources = new Map([
      ['b1', { url: 'http://b--abc123def456.localhost:47632/a', isolatedSubdomain: true }],
      ['b2', { url: 'http://p--shop--demo.localhost:47632/b' }],
    ]);
    assert.ok(boardSourceSignature(sources.get('b1'), boards[0]).length > 10);
    assert.equal(ISOLATED_SUBDOMAIN_BUDGET_WEIGHT, 1.8);

    const displays = liveFrames(
      boards,
      sources,
      { left: 0, top: 0, right: 1200, bottom: 900 },
      { x: 0, y: 0, zoom: 1 },
      'b1',
      { maxFrames: 2 },
      new Map(),
    );
    assert.equal(displays.get('b1'), 'live');
    assert.equal(displays.get('b2'), 'snapshot');
  });
});

describe('下沉模块 @miyoo/schema/app-stack 行为一致性', () => {
  test('[业务] app-stack：TabBar 归一化、路径同源校验与鸿蒙/iOS/Android 容器栈状态机', () => {
    assert.equal(isAppHost('app-ios'), true);
    assert.equal(isAppHost('app-android'), true);
    assert.equal(isAppHost('app-harmony'), true);
    assert.equal(isAppHost('browser'), false);
    assert.equal(TAB_BAR_HEIGHT, 49);
    assert.equal(tabBarTotalHeight({ bottom: 34 }), 83);
    assert.equal(isValidTabPath('/orders?tab=1'), true);
    assert.equal(isValidTabPath('//evil.invalid/orders'), false);

    const tabBar = normalizeTabBar({
      active: 'me',
      items: [
        { id: 'home', label: '首页', icon: 'Home', path: '/home' },
        { id: 'me', label: '我的', icon: 'NotExistIcon', path: '/me' },
      ],
    });
    assert.equal(tabBar.activeId, 'me');
    assert.equal(tabBar.items[1].icon, 'LayoutGrid');

    const source = {
      url: 'http://127.0.0.1:4100/home?theme=dark',
      container: { kind: 'app' },
      themeParam: 'theme',
      themeValue: 'dark',
    };
    const board = {
      device: { kind: 'phone', isPc: false },
      context: { tabBar: { items: tabBar.items } },
    };
    assert.equal(isAdapterApp(board, source), true);
    assert.equal(isAdapterDriven(board, source), true);
    assert.equal(isStackActive(board, source), true);
    assert.equal(isAppTabBarActive(board, source), true);
    assert.equal(resolveTabUrl('/me', source), 'http://127.0.0.1:4100/me?theme=dark');

    let stack = createStackState(source.url, tabBar, { stackActive: true });
    for (let i = 2; i <= MAX_STACK_DEPTH; i++) {
      stack = pushStackLayer(stack, { url: `http://127.0.0.1:4100/step-${i}`, source });
    }
    assert.equal(stack.layers.length, MAX_STACK_DEPTH);
    assert.equal(stack.minMountedIndex, MAX_STACK_DEPTH - MAX_MOUNTED_LAYERS);

    const capped = pushStackLayer(stack, { url: 'http://127.0.0.1:4100/overflow', source });
    assert.equal(capped.stackNotice, '已达栈深上限，已拒绝压栈');

    const unloaded = markStackUnloaded(capped);
    assert.equal(unloaded.unloaded, true);
    const popped = clearExitingLayer(popStackLayer(unloaded));
    assert.equal(popped.exitingLayer, null);

    const switched = switchStackTab(popped, tabBar.items[0], source);
    assert.equal(switched.layers.length, 1);
    assert.equal(switched.activeTabId, 'home');

    const collapsed = syncStackConfig(
      pushStackLayer(switched, { url: 'http://127.0.0.1:4100/detail', presentation: 'present' }),
      { baseUrl: source.url, tabBar, stackActive: false },
    );
    assert.equal(collapsed.layers.length, 1);
    assert.equal(collapsed.stackActive, false);
  });
});
