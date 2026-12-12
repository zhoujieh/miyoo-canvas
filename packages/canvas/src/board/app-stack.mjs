import { resolveTabIcon } from '../ui/icon-names.mjs';

export const MAX_STACK_DEPTH = 8;
export const MAX_MOUNTED_LAYERS = 3;
export const TAB_BAR_HEIGHT = 49;

let nextLayerSeq = 1;
const createLayerId = () => 'layer-' + (nextLayerSeq++);

export function isAppHost(host) {
  return host === 'app-ios' || host === 'app-android';
}

// 服务的容器适配器声明了「App」时，画板就是一个 App 容器（不需要再逐板写 context.host）；画板上显式写 host: browser 可关闭。
export function isAdapterApp(board, source) {
  return Boolean(source?.container?.kind === 'app' && board?.context?.host !== 'browser');
}

// App 容器由适配器接管状态栏与安全区；画板 / 服务手动指定的 page（全屏）、host（非全屏）由桥按同一套形态处理。
export function isAdapterDriven(board, source) {
  return Boolean(isAdapterApp(board, source) && isAppDevice(board?.device));
}

// App 容器里每个页面（层）有两种形态：全屏（页面铺满，状态栏盖在页面上）和非全屏（网页从状态栏下方开始，不被状态栏挡住）。
// 形态由页面桥按适配证据判定，经握手回传；握手之前只能靠 URL 里的全屏参数这个快速提示，没有提示时是 'pending'（待判定）。
export function appLayerForm(url, container, reported) {
  if (container?.kind !== 'app') return 'plain';
  if (reported === 'fullscreen' || reported === 'non-fullscreen') return reported;
  const param = container.fullscreenParam;
  if (!param) return 'pending';
  try { return new URL(url).searchParams.get(param) ? 'fullscreen' : 'pending'; } catch { return 'pending'; }
}

export function isAppDevice(device) {
  return Boolean(device && !device.isPc && (device.kind === 'phone' || device.kind === 'tablet'));
}

export function isValidTabPath(value) {
  if (typeof value !== 'string' || !value.startsWith('/') || value.startsWith('//')) return false;
  if (/[\s\u0000-\u001f\u007f\\]/.test(value)) return false;
  try {
    const parsed = new URL('https://example.invalid' + value);
    return parsed.origin === 'https://example.invalid' && !parsed.username && !parsed.password;
  } catch {
    return false;
  }
}

export function normalizeTabBar(rawTabBar) {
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
    const idx = items.findIndex(item => item.id === rawTabBar.active);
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

export function isAppTabBarActive(board, source) {
  return Boolean(
    (isAppHost(board?.context?.host) || isAdapterApp(board, source)) &&
    isAppDevice(board?.device) &&
    source && !source.offline && source.url &&
    normalizeTabBar(board?.context?.tabBar)
  );
}

export function isStackActive(board, source) {
  return Boolean(
    (isAppHost(board?.context?.host) || isAdapterApp(board, source)) &&
    isAppDevice(board?.device) &&
    source && !source.offline && source.url &&
    board?.context?.navigation !== 'single'
  );
}

export function applySourceTheme(targetUrl, source) {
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

export function resolveTabUrl(tabPath, source) {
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

function tabBarSignature(tabBar) {
  if (!tabBar) return '';
  return JSON.stringify({ active: tabBar.activeId, items: tabBar.items.map(item => [item.id, item.path ?? null]) });
}

export function createStackState(baseUrl, tabBar, options = {}) {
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

export function syncStackConfig(state, { baseUrl, tabBar, stackActive }) {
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

export function pushStackLayer(state, { url, route = null, source = null, presentation = 'push', maxDepth = MAX_STACK_DEPTH, maxMounted = MAX_MOUNTED_LAYERS }) {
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

export function popStackLayer(state, { maxMounted = MAX_MOUNTED_LAYERS } = {}) {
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

export function switchStackTab(state, item, source) {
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

export function markStackUnloaded(state) {
  if (!state) return state;
  const nextMin = Math.max(0, state.layers.length - 1);
  const needsCleanLayers = state.layers.some(layer => layer.animateEnter);
  if (state.unloaded && state.minMountedIndex === nextMin && !state.stackNotice && !state.exitingLayer && !needsCleanLayers) {
    return state;
  }
  return {
    ...state,
    layers: needsCleanLayers ? state.layers.map(layer => (layer.animateEnter ? { ...layer, animateEnter: false } : layer)) : state.layers,
    minMountedIndex: nextMin,
    exitingLayer: null,
    stackNotice: null,
    unloaded: true,
  };
}

export function clearExitingLayer(state) {
  if (!state?.exitingLayer) return state;
  return { ...state, exitingLayer: null };
}
