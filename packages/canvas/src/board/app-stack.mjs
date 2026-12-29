// @ts-check
import { isAppContainerActive, isAppHost } from '@miyoo/schema/container';
import { resolveTabIcon } from '../ui/icon-names.mjs';

export { isAppHost };

export const MAX_STACK_DEPTH = 8;
export const MAX_MOUNTED_LAYERS = 3;
export const TAB_BAR_HEIGHT = 49;

export function tabBarTotalHeight(/** @type {any} */ device) {
  const bottom = Number.isFinite(device?.bottom) && device.bottom > 0 ? device.bottom : 0;
  return TAB_BAR_HEIGHT + bottom;
}

let nextLayerSeq = 1;
const createLayerId = () => 'layer-' + (nextLayerSeq++);

// 服务的容器适配器声明了「App」时，画板就是一个 App 容器（match: 'explicit-app' 时仅对显式声明 app-ios/app-android 的画板生效）；画板上显式写 host: browser 可关闭。
export function isAdapterApp(/** @type {any} */ board, /** @type {any} */ source) {
  return isAppContainerActive(source?.container, board?.context);
}

// App 容器默认全屏，状态栏与底部横条透明叠在页面上；显式设置 context.host: browser 可关闭。
export function isAdapterDriven(/** @type {any} */ board, /** @type {any} */ source) {
  return Boolean(isAdapterApp(board, source) && isAppDevice(board?.device));
}

export function isAppDevice(/** @type {any} */ device) {
  return Boolean(device && !device.isPc && (device.kind === 'phone' || device.kind === 'tablet'));
}

export function isValidTabPath(/** @type {any} */ value) {
  if (typeof value !== 'string' || !value.startsWith('/') || value.startsWith('//')) return false;
  if (/[\s\u0000-\u001f\u007f\\]/.test(value)) return false;
  try {
    const parsed = new URL('https://example.invalid' + value);
    return parsed.origin === 'https://example.invalid' && !parsed.username && !parsed.password;
  } catch {
    return false;
  }
}

export function normalizeTabBar(/** @type {any} */ rawTabBar) {
  if (!rawTabBar || typeof rawTabBar !== 'object' || Array.isArray(rawTabBar)) return null;
  if (!Array.isArray(rawTabBar.items) || rawTabBar.items.length < 2 || rawTabBar.items.length > 5) return null;

  const seenIds = new Set();
  let hasDuplicateIds = false;
  const items = [];
  for (let i = 0; i < rawTabBar.items.length; i++) {
    const raw = rawTabBar.items[i];
    if (!raw || typeof raw !== 'object') return null;
    const id = typeof raw.id === 'string' && raw.id ? raw.id : '';
    const label = typeof raw.label === 'string' ? raw.label : '';
    if (!id || !label) return null;
    if (seenIds.has(id)) hasDuplicateIds = true;
    seenIds.add(id);
    const validPath = isValidTabPath(raw.path);
    items.push({
      id,
      label,
      icon: resolveTabIcon(raw.icon),
      path: typeof raw.path === 'string' ? raw.path : undefined,
      validPath,
    });
  }

  let activeIndex = 0;
  let activeMissing = false;
  if (!hasDuplicateIds && typeof rawTabBar.active === 'string' && rawTabBar.active) {
    const idx = items.findIndex((/** @type {any} */ item) => item.id === rawTabBar.active);
    if (idx >= 0) activeIndex = idx;
    else activeMissing = true;
  }

  return {
    items,
    activeIndex,
    activeId: items[activeIndex].id,
    hasDuplicateIds,
    activeMissing,
  };
}

export function isAppTabBarActive(/** @type {any} */ board, /** @type {any} */ source) {
  return Boolean(
    (isAppHost(board?.context?.host) || isAdapterApp(board, source)) &&
    isAppDevice(board?.device) &&
    source && !source.offline && source.url &&
    normalizeTabBar(board?.context?.tabBar)
  );
}

export function isStackActive(/** @type {any} */ board, /** @type {any} */ source) {
  return Boolean(
    (isAppHost(board?.context?.host) || isAdapterApp(board, source)) &&
    isAppDevice(board?.device) &&
    source && !source.offline && source.url &&
    board?.context?.navigation !== 'single'
  );
}

export function applySourceTheme(/** @type {any} */ targetUrl, /** @type {any} */ source) {
  if (!targetUrl) return null;
  try {
    const parsed = new URL(targetUrl);
    if (source?.themeParam && source?.themeValue && !parsed.searchParams.has(source.themeParam)) {
      parsed.searchParams.set(source.themeParam, source.themeValue);
    }
    return parsed.href;
  } catch {
    return null;
  }
}

export function resolveTabUrl(/** @type {any} */ tabPath, /** @type {any} */ source) {
  if (!isValidTabPath(tabPath) || !source?.url) return null;
  try {
    const base = new URL(source.url);
    const resolved = new URL(tabPath, base.origin);
    if (resolved.origin !== base.origin || resolved.username || resolved.password) return null;
    return applySourceTheme(resolved.href, source);
  } catch {
    return null;
  }
}

function tabBarSignature(/** @type {any} */ tabBar) {
  if (!tabBar) return '';
  return JSON.stringify({ active: tabBar.activeId, items: tabBar.items.map((/** @type {any} */ item) => [item.id, item.path ?? null]) });
}

export function createStackState(/** @type {any} */ baseUrl, /** @type {any} */ tabBar, /** @type {any} */ options = {}) {
  return {
    baseUrl,
    activeTabId: tabBar?.activeId ?? null,
    tabBarSig: tabBarSignature(tabBar),
    stackActive: Boolean(options.stackActive),
    hasTabBar: Boolean(tabBar),
    layers: [{ id: createLayerId(), url: baseUrl, route: null, animateEnter: false }],
    minMountedIndex: 0,
    exitingLayer: null,
    stackNotice: null,
    tabNotice: null,
    unloaded: false,
  };
}

export function syncStackConfig(/** @type {any} */ state, /** @type {any} */ { baseUrl, tabBar, stackActive }) {
  if (!state || state.baseUrl !== baseUrl) {
    return createStackState(baseUrl, tabBar, { stackActive });
  }
  const nextSig = tabBarSignature(tabBar);
  const nextHasTabBar = Boolean(tabBar);
  const nextStackActive = Boolean(stackActive);
  let nextActiveTabId = state.activeTabId;
  if (nextSig !== state.tabBarSig) {
    nextActiveTabId = tabBar?.activeId ?? null;
  }
  if (!nextStackActive && state.layers.length > 1) {
    return {
      ...state,
      activeTabId: nextActiveTabId,
      tabBarSig: nextSig,
      hasTabBar: nextHasTabBar,
      stackActive: false,
      layers: [{ ...state.layers[0], animateEnter: false }],
      minMountedIndex: 0,
      exitingLayer: null,
      stackNotice: null,
      unloaded: false,
    };
  }
  if (
    nextActiveTabId === state.activeTabId &&
    nextSig === state.tabBarSig &&
    nextHasTabBar === state.hasTabBar &&
    nextStackActive === state.stackActive
  ) {
    return state;
  }
  return {
    ...state,
    activeTabId: nextActiveTabId,
    tabBarSig: nextSig,
    hasTabBar: nextHasTabBar,
    stackActive: nextStackActive,
  };
}

export function pushStackLayer(/** @type {any} */ state, /** @type {any} */ { url, route = null, source = null, presentation = 'push', maxDepth = MAX_STACK_DEPTH, maxMounted = MAX_MOUNTED_LAYERS }) {
  if (!state || !state.stackActive || typeof url !== 'string' || !url) return state;
  if (state.layers.length >= maxDepth) {
    if (state.stackNotice === '已达栈深上限，已拒绝压栈') return state;
    return { ...state, stackNotice: '已达栈深上限，已拒绝压栈' };
  }
  const resolvedUrl = source ? (applySourceTheme(url, source) ?? url) : url;
  const nextLayers = [...state.layers, { id: createLayerId(), url: resolvedUrl, route, animateEnter: true, presentation: presentation === 'present' ? 'present' : 'push' }];
  return {
    ...state,
    layers: nextLayers,
    minMountedIndex: Math.max(0, nextLayers.length - maxMounted),
    exitingLayer: null,
    stackNotice: null,
    tabNotice: null,
    unloaded: false,
  };
}

export function popStackLayer(/** @type {any} */ state, /** @type {any} */ { maxMounted = MAX_MOUNTED_LAYERS } = {}) {
  if (!state || state.layers.length <= 1) return state;
  const top = state.layers[state.layers.length - 1];
  const nextLayers = state.layers.slice(0, -1);
  const nextMin = state.unloaded
    ? Math.min(state.minMountedIndex, Math.max(0, nextLayers.length - 1))
    : Math.max(0, nextLayers.length - maxMounted);
  return {
    ...state,
    layers: nextLayers,
    minMountedIndex: nextMin,
    exitingLayer: { ...top, exiting: true, animateEnter: false },
    stackNotice: null,
    tabNotice: null,
  };
}

export function switchStackTab(/** @type {any} */ state, /** @type {any} */ item, /** @type {any} */ source) {
  if (!state) return state;
  const url = resolveTabUrl(item?.path, source);
  if (!url) {
    if (state.tabNotice === '该 Tab 未配置页面') return state;
    return { ...state, tabNotice: '该 Tab 未配置页面' };
  }
  return {
    ...state,
    activeTabId: item.id,
    layers: [{ id: createLayerId(), url, route: item.path, animateEnter: false }],
    minMountedIndex: 0,
    exitingLayer: null,
    stackNotice: null,
    tabNotice: null,
    unloaded: false,
  };
}

export function markStackUnloaded(/** @type {any} */ state) {
  if (!state) return state;
  const nextMin = Math.max(0, state.layers.length - 1);
  const needsCleanLayers = state.layers.some((/** @type {any} */ layer) => layer.animateEnter);
  if (state.unloaded && state.minMountedIndex === nextMin && !state.stackNotice && !state.exitingLayer && !needsCleanLayers) {
    return state;
  }
  return {
    ...state,
    layers: needsCleanLayers ? state.layers.map((/** @type {any} */ layer) => (layer.animateEnter ? { ...layer, animateEnter: false } : layer)) : state.layers,
    minMountedIndex: nextMin,
    exitingLayer: null,
    stackNotice: null,
    unloaded: true,
  };
}

export function clearExitingLayer(/** @type {any} */ state) {
  if (!state?.exitingLayer) return state;
  return { ...state, exitingLayer: null };
}
