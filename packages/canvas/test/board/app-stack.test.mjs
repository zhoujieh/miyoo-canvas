import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  createStackState,
  isAppHost,
  isAppTabBarActive,
  isStackActive,
  isValidTabPath,
  markStackUnloaded,
  MAX_MOUNTED_LAYERS,
  MAX_STACK_DEPTH,
  normalizeTabBar,
  popStackLayer,
  pushStackLayer,
  resolveTabUrl,
  switchStackTab,
  TAB_BAR_HEIGHT,
  tabBarTotalHeight,
} from '../../src/board/app-stack.mjs';

test('[业务] normalizeTabBar 校验结构、重复 id、未知 icon 与路径', () => {
  assert.equal(normalizeTabBar(null), null);
  assert.equal(normalizeTabBar({ items: [{ id: 'a', label: 'A', icon: 'User' }] }), null);

  const normalized = normalizeTabBar({
    items: [
      { id: 'home', label: '首页', icon: 'UnknownIcon', path: '/home' },
      { id: 'bag', label: '购物', icon: 'ShoppingBag', path: 'https://evil.test/bag' },
      { id: 'me', label: '我的', icon: 'User' },
    ],
    active: 'missing',
  });
  assert.equal(normalized.items[0].icon, 'LayoutGrid');
  assert.equal(normalized.items[0].validPath, true);
  assert.equal(normalized.items[1].icon, 'ShoppingBag');
  assert.equal(normalized.items[1].validPath, false);
  assert.equal(normalized.items[2].validPath, false);
  assert.equal(normalized.activeId, 'home');
  assert.equal(normalized.activeMissing, true);

  const dup = normalizeTabBar({
    items: [
      { id: 'dup', label: '一', icon: 'User', path: '/1' },
      { id: 'dup', label: '二', icon: 'Search', path: '/2' },
    ],
    active: 'dup',
  });
  assert.equal(dup.hasDuplicateIds, true);
  assert.equal(dup.activeIndex, 0);
});

test('[业务] isValidTabPath 与 resolveTabUrl 同服务解析及主题参数保留', () => {
  assert.equal(isValidTabPath('/home?a=1#top'), true);
  assert.equal(isValidTabPath('//evil.test/a'), false);
  assert.equal(isValidTabPath('https://a.com/home'), false);
  assert.equal(isValidTabPath('/user:pass@evil'), true);
  assert.equal(isValidTabPath('/bad path'), false);

  const source = {
    url: 'http://127.0.0.1:4100/home?__miyoo_theme=dark',
    bridgeOrigin: 'http://127.0.0.1:4100',
    themeVia: 'query',
    themeParam: '__miyoo_theme',
    themeValue: 'dark',
  };
  assert.equal(resolveTabUrl('/bag?sort=1', source), 'http://127.0.0.1:4100/bag?sort=1&__miyoo_theme=dark');
  assert.equal(resolveTabUrl('https://other.test/bag', source), null);
  assert.equal(resolveTabUrl(undefined, source), null);
});

test('[业务] 页面栈压栈上限 8、挂载窗口 3、弹栈与 Tab 切换及卸载恢复', () => {
  const source = { url: 'http://127.0.0.1:4100/home', bridgeOrigin: 'http://127.0.0.1:4100' };
  const board = { context: { host: 'app-ios', navigation: 'stack', tabBar: { items: [{ id: 'a', label: 'A', icon: 'LayoutGrid', path: '/home' }, { id: 'b', label: 'B', icon: 'User' }] } }, device: { kind: 'phone', isPc: false } };
  assert.equal(isAppHost('app-ios'), true);
  assert.equal(isAppHost('browser'), false);
  assert.equal(isStackActive(board, source), true);
  assert.equal(isAppTabBarActive(board, source), true);

  let stack = createStackState(source.url, normalizeTabBar(board.context.tabBar), { stackActive: true });
  assert.equal(stack.layers.length, 1);
  assert.equal(stack.minMountedIndex, 0);

  for (let i = 2; i <= MAX_STACK_DEPTH; i++) {
    stack = pushStackLayer(stack, { url: `http://127.0.0.1:4100/p${i}`, source });
  }
  assert.equal(stack.layers.length, MAX_STACK_DEPTH);
  assert.equal(stack.minMountedIndex, MAX_STACK_DEPTH - MAX_MOUNTED_LAYERS);
  assert.equal(stack.stackNotice, null);

  // 第 9 层被拒绝并产生诊断。
  const overflow = pushStackLayer(stack, { url: 'http://127.0.0.1:4100/p9', source });
  assert.equal(overflow.layers.length, MAX_STACK_DEPTH);
  assert.equal(overflow.stackNotice, '已达栈深上限，已拒绝压栈');

  // 卸载恢复：保留全部 URL、清除超限提示、仅挂载顶层。
  const unloaded = markStackUnloaded(overflow);
  assert.equal(unloaded.layers.length, MAX_STACK_DEPTH);
  assert.equal(unloaded.stackNotice, null);
  assert.equal(unloaded.minMountedIndex, MAX_STACK_DEPTH - 1);
  assert.equal(unloaded.unloaded, true);

  // 弹栈：揭露前一层并标记 exitingLayer。
  const popped = popStackLayer(unloaded);
  assert.equal(popped.layers.length, MAX_STACK_DEPTH - 1);
  assert.equal(popped.minMountedIndex, MAX_STACK_DEPTH - 2);
  assert.equal(popped.exitingLayer.url, 'http://127.0.0.1:4100/p8');

  // 点击未配置页面的 Tab 给 tabNotice 且不清空页面栈。
  const missingTab = switchStackTab(popped, { id: 'b', label: 'B', icon: 'User' }, source);
  assert.equal(missingTab.tabNotice, '该 Tab 未配置页面');
  assert.equal(missingTab.layers.length, MAX_STACK_DEPTH - 1);

  // 点击有效 Tab 清空栈并切换顶层路由。
  const switched = switchStackTab(missingTab, { id: 'a', label: 'A', icon: 'LayoutGrid', path: '/home' }, source);
  assert.equal(switched.layers.length, 1);
  assert.equal(switched.tabNotice, null);
  assert.equal(switched.stackNotice, null);
  assert.equal(switched.activeTabId, 'a');
});

test('[业务] App 容器适配器：服务声明 app 即启用页面栈与全屏容器接管', async () => {
  const { isAdapterApp, isAdapterDriven } = await import('../../src/board/app-stack.mjs');
  const phone = { kind: 'phone', isPc: false };
  const container = { kind: 'app', fullscreenParam: 'navigatorType' };
  const source = { url: 'http://x/a', container };
  // 适配器声明 app：不需要画板逐个写 context.host，页面栈随之启用；画板显式写 host: browser 可关闭。
  assert.equal(isAdapterApp({ context: {} }, source), true);
  assert.equal(isAdapterApp({ context: { host: 'browser' } }, source), false);
  assert.equal(isStackActive({ device: phone, context: {} }, source), true);
  assert.equal(isStackActive({ device: phone, context: { navigation: 'single' } }, source), false);
  assert.equal(isStackActive({ device: phone, context: {} }, { url: 'http://x/a' }), false, '没有适配器的老画板行为不变');
  // App 容器由适配器接管（全屏容器，安全区透明不占位）。
  assert.equal(isAdapterDriven({ device: phone, context: {} }, source), true);
  assert.equal(isAdapterDriven({ device: { kind: 'pc', isPc: true }, context: {} }, source), false);
  assert.equal(isAdapterDriven({ device: phone, context: {} }, { url: 'http://x/a' }), false);

  // match: 'explicit-app' 时仅对显式声明 app-ios / app-android 的画板生效，同服务普通网页画板不受影响。
  const explicitSource = { url: 'http://x/a', container: { kind: 'app', match: 'explicit-app' } };
  assert.equal(isAdapterApp({ context: {} }, explicitSource), false);
  assert.equal(isAdapterApp({ context: { host: 'browser' } }, explicitSource), false);
  assert.equal(isAdapterApp({ context: { host: 'app-ios' } }, explicitSource), true);
  assert.equal(isAdapterApp({ context: { host: 'app-android' } }, explicitSource), true);
  assert.equal(isStackActive({ device: phone, context: {} }, explicitSource), false);
  assert.equal(isStackActive({ device: phone, context: { host: 'app-ios' } }, explicitSource), true);
});

test('[业务] 压栈保留转场方式：默认从右侧移入，弹出页从底部移入，退出时沿用同一方式', () => {
  let state = createStackState('http://x/base', null, { stackActive: true });
  state = pushStackLayer(state, { url: 'http://x/a' });
  assert.equal(state.layers.at(-1).presentation, 'push');
  state = pushStackLayer(state, { url: 'http://x/b', presentation: 'present' });
  assert.equal(state.layers.at(-1).presentation, 'present');
  state = popStackLayer(state);
  assert.equal(state.exitingLayer.presentation, 'present');
  state = pushStackLayer(state, { url: 'http://x/c', presentation: 'weird' });
  assert.equal(state.layers.at(-1).presentation, 'push');
});

test('[业务] tabBarTotalHeight 叠加设备底部安全区高度', () => {
  assert.equal(TAB_BAR_HEIGHT, 49);
  assert.equal(tabBarTotalHeight(null), 49);
  assert.equal(tabBarTotalHeight({ bottom: 0 }), 49);
  assert.equal(tabBarTotalHeight({ bottom: 34 }), 83);
  assert.equal(tabBarTotalHeight({ bottom: 24 }), 73);
  assert.equal(tabBarTotalHeight({ bottom: 21 }), 70);
});
