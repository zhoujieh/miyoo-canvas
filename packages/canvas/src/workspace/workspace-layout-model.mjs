// @ts-check
/**
 * 工作台单轨三栏+底部通栏布局的纯状态机与响应式挤压计算（零 DOM 副作用）。
 *
 * 持久化范围：
 * - 保留：左栏展开/窄条（leftCollapsed）、左栏宽度（leftWidth）、右栏统一偏好宽度（rightWidth）
 * - 不锁死（刷新永远重置为 false）：一键全屏画布（canvasFullscreen）、右栏铺满全屏（rightFullscreen）
 */

export const LEFT_RAIL_WIDTH = 48;
export const LEFT_DEFAULT_WIDTH = 240;
export const LEFT_MIN_WIDTH = 180;
export const LEFT_MAX_WIDTH = 340;
export const CANVAS_MIN_WIDTH = 360;
export const RIGHT_DEFAULT_WIDTH = 440;
export const RIGHT_MIN_WIDTH = 300;
export const RIGHT_MAX_WIDTH = 960;
export const RIGHT_STORED_MAX_WIDTH = 960;
export const CARD_OUTER_GUTTER = 4;

export const LAYOUT_STORAGE_KEYS = Object.freeze({
  leftCollapsed: 'miyoo-workspace-left-collapsed-v1',
  leftWidth: 'miyoo-workspace-left-width-v1',
  rightWidth: 'miyoo-workspace-right-width-v1',
});

export const RIGHT_PANE_STORAGE_PREFIX = 'miyoo-workspace-right-pane-v1:';
const NON_PERSISTED_RIGHT_TAB_KINDS = new Set(['inspector']);

export function getRightPaneStorageKey(scope = 'default') {
  const safeScope = typeof scope === 'string' && scope.trim() ? scope.trim() : 'default';
  return `${RIGHT_PANE_STORAGE_PREFIX}${safeScope}`;
}

/** @param {any[]} [tabs] */
export function extractMaxRightTabSeq(tabs = []) {
  let max = 0;
  for (const tab of Array.isArray(tabs) ? tabs : []) {
    if (typeof tab?.id !== 'string') continue;
    const match = /-(\d+)$/.exec(tab.id);
    if (!match) continue;
    const num = Number(match[1]);
    if (Number.isFinite(num) && num > max) max = num;
  }
  return max;
}

/**
 * 读取按项目 scope 持久化的右侧分屏状态（过滤不可恢复/未注册 Tab，fullscreen 永不锁死）。
 * @param {Storage | null | undefined} storage
 * @param {string} [scope]
 * @param {any} [registry]
 */
export function readRightPaneState(storage, scope = 'default', registry = null) {
  const empty = createInitialRightPaneState();
  if (!storage || typeof storage.getItem !== 'function') return empty;
  try {
    const raw = storage.getItem(getRightPaneStorageKey(scope));
    if (!raw) return empty;
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return empty;
    const rawTabs = Array.isArray(parsed.tabs) ? parsed.tabs : [];
    const seenIds = new Set();
    /** @type {any[]} */
    const tabs = [];
    for (const item of rawTabs) {
      if (!item || typeof item !== 'object') continue;
      const kind = typeof item.kind === 'string' ? item.kind.trim() : '';
      const id = typeof item.id === 'string' ? item.id.trim() : '';
      if (!kind || !id || seenIds.has(id) || NON_PERSISTED_RIGHT_TAB_KINDS.has(kind)) continue;
      const def = registry?.get?.(kind);
      if (!def) continue;
      seenIds.add(id);
      const title = typeof item.title === 'string' && item.title.trim() ? item.title : (def.label || kind);
      const extra = typeof item.initialUrl === 'string' && item.initialUrl ? { initialUrl: item.initialUrl } : null;
      tabs.push({ id, kind, title, ...(extra ?? null) });
    }
    if (tabs.length === 0) return empty;
    const activeTabId = typeof parsed.activeTabId === 'string' && tabs.some(tab => tab.id === parsed.activeTabId)
      ? parsed.activeTabId
      : tabs[0].id;
    return {
      tabs,
      activeTabId,
      fullscreen: false,
      collapsed: Boolean(parsed.collapsed),
    };
  } catch {
    return empty;
  }
}

/**
 * 按项目 scope 持久化右侧分屏状态（排除临时 inspector，无合法 Tab 时清理 key）。
 * @param {Storage | null | undefined} storage
 * @param {string} [scope]
 * @param {any} [state]
 */
export function writeRightPaneState(storage, scope = 'default', state = null) {
  if (!storage || typeof storage.setItem !== 'function') return;
  const key = getRightPaneStorageKey(scope);
  try {
    const tabs = (Array.isArray(state?.tabs) ? state.tabs : [])
      .filter((/** @type {any} */ tab) => tab && typeof tab.id === 'string' && typeof tab.kind === 'string' && tab.id && tab.kind && !NON_PERSISTED_RIGHT_TAB_KINDS.has(tab.kind))
      .map((/** @type {any} */ tab) => ({
        id: tab.id,
        kind: tab.kind,
        title: typeof tab.title === 'string' ? tab.title : '',
        ...(typeof tab.initialUrl === 'string' && tab.initialUrl ? { initialUrl: tab.initialUrl } : null),
      }));
    if (tabs.length === 0) {
      storage.removeItem?.(key);
      return;
    }
    const activeTabId = typeof state?.activeTabId === 'string' && tabs.some((/** @type {any} */ tab) => tab.id === state.activeTabId)
      ? state.activeTabId
      : tabs[0].id;
    storage.setItem(key, JSON.stringify({
      tabs,
      activeTabId,
      collapsed: Boolean(state?.collapsed),
    }));
  } catch {
    // 本机存储不可写时沿用会话状态。
  }
}

/** @param {number} value @param {number} min @param {number} max */
function clamp(value, min, max) {
  const num = Number(value);
  if (!Number.isFinite(num)) return min;
  return Math.max(min, Math.min(max, Math.round(num)));
}

/** @param {unknown} fontScale */
function normalizeFontScale(fontScale) {
  const num = Number(fontScale);
  if (!Number.isFinite(num) || num <= 0) return 1;
  return num;
}

/**
 * 按当前字体缩放倍率计算左栏各边界宽度（基数定义在 fontScale = 1 时）。
 */
export function resolveLeftBounds(fontScale = 1) {
  const scale = normalizeFontScale(fontScale);
  return {
    fontScale: scale,
    railWidth: Math.round(LEFT_RAIL_WIDTH * scale),
    defaultWidth: Math.round(LEFT_DEFAULT_WIDTH * scale),
    minWidth: Math.round(LEFT_MIN_WIDTH * scale),
    maxWidth: Math.round(LEFT_MAX_WIDTH * scale),
  };
}

/**
 * 将当前字号下的渲染像素宽归一化为标准字号逻辑基数，用于持久化与跨字号等比缩放。
 * @param {number} renderedWidth
 * @param {number} [fontScale]
 */
export function normalizeLeftBaseWidth(renderedWidth, fontScale = 1) {
  const scale = normalizeFontScale(fontScale);
  const num = Number(renderedWidth);
  if (!Number.isFinite(num) || num <= 0) return LEFT_DEFAULT_WIDTH;
  return clamp(num / scale, LEFT_MIN_WIDTH, LEFT_MAX_WIDTH);
}

/**
 * 由标准字号逻辑基数与当前字体缩放倍率算出实际渲染宽度。
 * @param {number | null | undefined} baseWidth
 * @param {number} [fontScale]
 */
export function resolveLeftRenderedWidth(baseWidth, fontScale = 1) {
  const bounds = resolveLeftBounds(fontScale);
  const normalizedBase = clamp(baseWidth ?? LEFT_DEFAULT_WIDTH, LEFT_MIN_WIDTH, LEFT_MAX_WIDTH);
  return clamp(normalizedBase * bounds.fontScale, bounds.minWidth, bounds.maxWidth);
}

/**
 * 读取持久化的工作台布局偏好（不含一键全屏画布与右栏全屏）。
 * @param {Storage | null | undefined} storage
 */
export function readWorkspaceLayoutPrefs(storage) {
  /** @type {{ leftCollapsed: boolean, leftWidth: number, rightWidth: number }} */
  const prefs = {
    leftCollapsed: false,
    leftWidth: LEFT_DEFAULT_WIDTH,
    rightWidth: RIGHT_DEFAULT_WIDTH,
  };
  if (!storage || typeof storage.getItem !== 'function') return prefs;
  try {
    const rawCollapsed = storage.getItem(LAYOUT_STORAGE_KEYS.leftCollapsed);
    if (rawCollapsed === 'true' || rawCollapsed === 'false') {
      prefs.leftCollapsed = rawCollapsed === 'true';
    }
    const rawLeftWidth = storage.getItem(LAYOUT_STORAGE_KEYS.leftWidth);
    if (rawLeftWidth !== null) {
      const parsed = Number(rawLeftWidth);
      if (Number.isFinite(parsed) && parsed > 0) {
        prefs.leftWidth = clamp(parsed, LEFT_MIN_WIDTH, LEFT_MAX_WIDTH);
      }
    }
    const rawRightWidth = storage.getItem(LAYOUT_STORAGE_KEYS.rightWidth);
    if (rawRightWidth !== null) {
      const parsed = Number(rawRightWidth);
      if (Number.isFinite(parsed) && parsed > 0) {
        prefs.rightWidth = clamp(parsed, RIGHT_MIN_WIDTH, RIGHT_STORED_MAX_WIDTH);
      }
    }
  } catch {
    // 存储损坏或不可用时退回默认偏好。
  }
  return prefs;
}

/** @param {Storage | null | undefined} storage @param {boolean} collapsed */
export function writeLeftCollapsedPref(storage, collapsed) {
  try {
    storage?.setItem?.(LAYOUT_STORAGE_KEYS.leftCollapsed, String(Boolean(collapsed)));
  } catch {
    // 本机存储不可写时沿用会话状态。
  }
}

/** @param {Storage | null | undefined} storage @param {number | null | undefined} width */
export function writeLeftWidthPref(storage, width) {
  try {
    if (width == null) {
      storage?.removeItem?.(LAYOUT_STORAGE_KEYS.leftWidth);
      return;
    }
    storage?.setItem?.(LAYOUT_STORAGE_KEYS.leftWidth, String(clamp(width, LEFT_MIN_WIDTH, LEFT_MAX_WIDTH)));
  } catch {
    // 本机存储不可写时沿用会话状态。
  }
}

/** @param {Storage | null | undefined} storage @param {number | null | undefined} width */
export function writeRightWidthPref(storage, width) {
  try {
    if (width == null) {
      storage?.removeItem?.(LAYOUT_STORAGE_KEYS.rightWidth);
      return;
    }
    storage?.setItem?.(LAYOUT_STORAGE_KEYS.rightWidth, String(clamp(width, RIGHT_MIN_WIDTH, RIGHT_STORED_MAX_WIDTH)));
  } catch {
    // 本机存储不可写时沿用会话状态。
  }
}

/**
 * 窄桌面窗口挤压保底算法：
 * 1. 中栏画布保底 360px 安全宽度；
 * 2. 窗口收窄撑不下时优先自动将左栏缩为随字号缩放的窄条（不覆写用户持久化偏好）；
 * 3. 若仍撑不下则限制右栏最大宽度，确保零横向滚动条。
 */
export function computeResponsiveLayout({
  viewportWidth = 1280,
  leftCollapsedPref = false,
  leftWidthPref = LEFT_DEFAULT_WIDTH,
  fontScale = 1,
  rightOpen = false,
  rightDefaultWidth = RIGHT_DEFAULT_WIDTH,
  rightMinWidth = RIGHT_MIN_WIDTH,
  rightMaxWidth = RIGHT_MAX_WIDTH,
  rightPreferredWidth = null,
  canvasFullscreen = false,
  canvasFullscreenRightPeek = false,
  rightFullscreen = false,
  drawerLayout = false,
} = {}) {
  const vw = Math.max(0, Number.isFinite(Number(viewportWidth)) ? Number(viewportWidth) : 1280);
  if (drawerLayout) {
    return {
      leftEffectiveCollapsed: true,
      leftEffectiveWidth: 0,
      rightEffectiveWidth: 0,
      rightMaxWidth: vw,
      canvasWidth: vw,
      autoCollapsedLeft: false,
    };
  }
  if (canvasFullscreen) {
    if (canvasFullscreenRightPeek && rightOpen) {
      const effectiveMinRight = Math.max(200, Math.min(rightMinWidth, rightMaxWidth));
      const availableCardWidth = Math.max(0, vw - CARD_OUTER_GUTTER);
      if (rightFullscreen) {
        return {
          leftEffectiveCollapsed: true,
          leftEffectiveWidth: 0,
          rightEffectiveWidth: availableCardWidth,
          rightMaxWidth: availableCardWidth,
          canvasWidth: 0,
          autoCollapsedLeft: false,
        };
      }
      const desiredRightWidth = clamp(rightPreferredWidth ?? rightDefaultWidth, effectiveMinRight, rightMaxWidth);
      const maxAllowedRight = Math.max(0, Math.min(rightMaxWidth, availableCardWidth - CANVAS_MIN_WIDTH));
      const rightEffectiveWidth = Math.min(desiredRightWidth, maxAllowedRight);
      const canvasWidth = Math.max(0, availableCardWidth - rightEffectiveWidth);
      return {
        leftEffectiveCollapsed: true,
        leftEffectiveWidth: 0,
        rightEffectiveWidth,
        rightMaxWidth: maxAllowedRight,
        canvasWidth,
        autoCollapsedLeft: false,
      };
    }
    return {
      leftEffectiveCollapsed: true,
      leftEffectiveWidth: 0,
      rightEffectiveWidth: 0,
      rightMaxWidth: 0,
      canvasWidth: vw,
      autoCollapsedLeft: false,
    };
  }

  const leftBounds = resolveLeftBounds(fontScale);
  const desiredLeftWidth = leftCollapsedPref
    ? leftBounds.railWidth
    : resolveLeftRenderedWidth(leftWidthPref, leftBounds.fontScale);
  const effectiveMinRight = Math.max(200, Math.min(rightMinWidth, rightMaxWidth));
  const desiredRightWidth = rightOpen
    ? clamp(rightPreferredWidth ?? rightDefaultWidth, effectiveMinRight, rightMaxWidth)
    : 0;

  // 右栏铺满中右区全屏时，左栏常驻方便一键切回画布，仅在窗口过窄时自动收缩左栏。
  if (rightOpen && rightFullscreen) {
    const autoCollapsedLeft = !leftCollapsedPref && (vw - desiredLeftWidth - CARD_OUTER_GUTTER < effectiveMinRight);
    const leftEffectiveCollapsed = leftCollapsedPref || autoCollapsedLeft;
    const leftEffectiveWidth = leftEffectiveCollapsed ? leftBounds.railWidth : desiredLeftWidth;
    const cardWidth = Math.max(0, vw - leftEffectiveWidth - CARD_OUTER_GUTTER);
    return {
      leftEffectiveCollapsed,
      leftEffectiveWidth,
      rightEffectiveWidth: cardWidth,
      rightMaxWidth: cardWidth,
      canvasWidth: 0,
      autoCollapsedLeft,
    };
  }

  const neededWithPreferredLeft = desiredLeftWidth + desiredRightWidth + CANVAS_MIN_WIDTH + CARD_OUTER_GUTTER;
  let autoCollapsedLeft = false;
  let leftEffectiveCollapsed = leftCollapsedPref;
  let leftEffectiveWidth = desiredLeftWidth;

  if (!leftCollapsedPref && vw < neededWithPreferredLeft) {
    autoCollapsedLeft = true;
    leftEffectiveCollapsed = true;
    leftEffectiveWidth = leftBounds.railWidth;
  }

  const availableCardWidth = Math.max(0, vw - leftEffectiveWidth - CARD_OUTER_GUTTER);
  if (!rightOpen) {
    return {
      leftEffectiveCollapsed,
      leftEffectiveWidth,
      rightEffectiveWidth: 0,
      rightMaxWidth: Math.min(rightMaxWidth, Math.max(0, availableCardWidth - CANVAS_MIN_WIDTH)),
      canvasWidth: availableCardWidth,
      autoCollapsedLeft,
    };
  }

  const maxAllowedRight = Math.max(0, Math.min(rightMaxWidth, availableCardWidth - CANVAS_MIN_WIDTH));
  const rightEffectiveWidth = Math.min(desiredRightWidth, maxAllowedRight);
  const canvasWidth = Math.max(0, availableCardWidth - rightEffectiveWidth);

  return {
    leftEffectiveCollapsed,
    leftEffectiveWidth,
    rightEffectiveWidth,
    rightMaxWidth: maxAllowedRight,
    canvasWidth,
    autoCollapsedLeft,
  };
}

/**
 * 右栏多标签分屏状态机：支持单例/多开、切 Tab 保活、关闭回退邻居（所有 Tab 共享统一宽度）。
 * @returns {{ tabs: any[], activeTabId: string | null, fullscreen: boolean, collapsed: boolean }}
 */
export function createInitialRightPaneState() {
  return {
    tabs: [],
    activeTabId: null,
    fullscreen: false,
    collapsed: false,
  };
}

/**
 * @param {any} state
 * @param {any} registry
 * @param {string} kind
 * @param {{ id?: string | null, title?: string | null, seq?: number, initialUrl?: string | null }} [options]
 */
export function openRightTab(state, registry, kind, { id = null, title = null, seq = 1, initialUrl = null } = {}) {
  const def = registry?.get?.(kind);
  if (!def) return state;
  const tabs = Array.isArray(state?.tabs) ? state.tabs : [];
  const extra = typeof initialUrl === 'string' && initialUrl ? { initialUrl } : null;
  if (def.singleton !== false) {
    const existing = tabs.find((/** @type {any} */ tab) => tab.kind === kind);
    if (existing) {
      const nextTabs = (title && existing.title !== title) || extra
        ? tabs.map((/** @type {any} */ tab) => (tab.id === existing.id ? { ...tab, ...(title ? { title } : null), ...(extra ?? null) } : tab))
        : tabs;
      return {
        ...state,
        tabs: nextTabs,
        activeTabId: existing.id,
        collapsed: false,
      };
    }
    const tabId = id || def.kind;
    return {
      ...state,
      tabs: [...tabs, { id: tabId, kind: def.kind, title: title || def.label, ...(extra ?? null) }],
      activeTabId: tabId,
      collapsed: false,
    };
  }
  const tabId = id || `${def.kind}-${seq}`;
  return {
    ...state,
    tabs: [...tabs, { id: tabId, kind: def.kind, title: title || def.label, ...(extra ?? null) }],
    activeTabId: tabId,
    collapsed: false,
  };
}

/** @param {any} state @param {string} tabId */
export function closeRightTab(state, tabId) {
  const tabs = Array.isArray(state?.tabs) ? state.tabs : [];
  const index = tabs.findIndex((/** @type {any} */ tab) => tab.id === tabId);
  if (index === -1) return state;
  const nextTabs = tabs.filter((/** @type {any} */ tab) => tab.id !== tabId);
  if (nextTabs.length === 0) {
    return {
      tabs: [],
      activeTabId: null,
      fullscreen: false,
      collapsed: false,
    };
  }
  const nextActiveId = state.activeTabId === tabId
    ? (nextTabs[Math.min(index, nextTabs.length - 1)]?.id ?? nextTabs[0].id)
    : state.activeTabId;
  return {
    ...state,
    tabs: nextTabs,
    activeTabId: nextActiveId,
  };
}

/** @param {any} state @param {string} kind */
export function closeRightTabsByKind(state, kind) {
  const tabs = Array.isArray(state?.tabs) ? state.tabs : [];
  if (!tabs.some((/** @type {any} */ tab) => tab.kind === kind)) return state;
  let next = state;
  for (const tab of tabs) {
    if (tab.kind === kind) next = closeRightTab(next, tab.id);
  }
  return next;
}

/** @param {any} state @param {string} tabId */
export function activateRightTab(state, tabId) {
  const tabs = Array.isArray(state?.tabs) ? state.tabs : [];
  if (!tabs.some((/** @type {any} */ tab) => tab.id === tabId)) return state;
  if (state.activeTabId === tabId && !state.collapsed) return state;
  return { ...state, activeTabId: tabId, collapsed: false };
}

/** @param {any} state @param {boolean} collapsed */
export function setRightPaneCollapsed(state, collapsed) {
  if (!state?.tabs?.length) {
    return { ...state, collapsed: false, fullscreen: false };
  }
  const nextCollapsed = Boolean(collapsed);
  if (Boolean(state.collapsed) === nextCollapsed && (!nextCollapsed || !state.fullscreen)) {
    return state;
  }
  return {
    ...state,
    collapsed: nextCollapsed,
    fullscreen: nextCollapsed ? false : Boolean(state.fullscreen),
  };
}

/** @param {any} state */
export function toggleRightPaneCollapsed(state) {
  return setRightPaneCollapsed(state, !state?.collapsed);
}

/** @param {any} state @param {string} tabId @param {string} title */
export function renameRightTab(state, tabId, title) {
  const tabs = Array.isArray(state?.tabs) ? state.tabs : [];
  if (!tabs.some((/** @type {any} */ tab) => tab.id === tabId)) return state;
  return {
    ...state,
    tabs: tabs.map((/** @type {any} */ tab) => (tab.id === tabId ? { ...tab, title } : tab)),
  };
}

/** @param {any} state */
export function toggleRightPaneFullscreen(state) {
  if (!state?.tabs?.length || !state.activeTabId) {
    return { ...state, fullscreen: false };
  }
  return { ...state, fullscreen: !state.fullscreen };
}

/** @param {any} _tab @param {any} _registry @param {number | null | undefined} [preferredWidth] */
export function resolveRightTabWidth(_tab, _registry, preferredWidth = RIGHT_DEFAULT_WIDTH) {
  const num = Number(preferredWidth);
  if (!Number.isFinite(num) || num <= 0) return RIGHT_DEFAULT_WIDTH;
  return clamp(num, RIGHT_MIN_WIDTH, RIGHT_MAX_WIDTH);
}
