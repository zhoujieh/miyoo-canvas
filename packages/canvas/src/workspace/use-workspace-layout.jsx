// @ts-check
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { preferencesStore, resolveFontScale } from './preferences.mjs';
import {
  LEFT_DEFAULT_WIDTH,
  RIGHT_DEFAULT_WIDTH,
  RIGHT_MAX_WIDTH,
  RIGHT_MIN_WIDTH,
  activateRightTab,
  closeRightTab,
  closeRightTabsByKind,
  computeResponsiveLayout,
  extractMaxRightTabSeq,
  normalizeLeftBaseWidth,
  openRightTab,
  readRightPaneState,
  readWorkspaceLayoutPrefs,
  renameRightTab,
  resolveRightTabWidth,
  setRightPaneCollapsed,
  toggleRightPaneCollapsed,
  toggleRightPaneFullscreen,
  writeLeftCollapsedPref,
  writeLeftWidthPref,
  writeRightPaneState,
  writeRightWidthsPref,
} from './workspace-layout-model.mjs';

const defaultPreferencesSnapshot = { fontSize: 'standard' };
/** @param {() => void} listener */
const subscribePreferences = listener => (preferencesStore ? preferencesStore.subscribe(listener) : () => {});
const getPreferencesSnapshot = () => (preferencesStore ? preferencesStore.getSnapshot() : defaultPreferencesSnapshot);
const getServerPreferencesSnapshot = () => defaultPreferencesSnapshot;

function readViewportWidth() {
  if (typeof window === 'undefined') return 1280;
  return window.innerWidth || 1280;
}

/**
 * 工作台单轨三栏+底部通栏布局状态管理 hook：
 * - 持久化：左栏展开/窄条、左栏逻辑基数宽度（跨字号等比缩放）、右栏各类型偏好宽度；
 * - 不锁死：一键全屏画布、右栏铺满中右区全屏；
 * - 窄窗挤压保底：中栏画布最小 360px，优先自动收窄左栏为字号缩放窄条，再限制右栏最大宽度。
 * @param {{ storage: Storage | null | undefined, rightPaneRegistry: any, drawerLayout?: boolean, scope?: string }} params
 */
export function useWorkspaceLayout({ storage, rightPaneRegistry, drawerLayout = false, scope = 'default' }) {
  const prefs = useSyncExternalStore(
    subscribePreferences,
    getPreferencesSnapshot,
    getServerPreferencesSnapshot,
  );
  const fontScale = resolveFontScale(prefs?.fontSize);
  const resolvedScope = typeof scope === 'string' && scope.trim() ? scope.trim() : 'default';
  const initialPrefs = useMemo(() => readWorkspaceLayoutPrefs(storage), [storage]);
  const [leftCollapsedPref, setLeftCollapsedPrefState] = useState(initialPrefs.leftCollapsed);
  const [leftWidthPref, setLeftWidthPrefState] = useState(initialPrefs.leftWidth);
  const [rightWidthsByKind, setRightWidthsByKind] = useState(initialPrefs.rightWidthsByKind);
  const [canvasFullscreen, setCanvasFullscreen] = useState(false);
  const [rightPane, setRightPane] = useState(() => readRightPaneState(storage, resolvedScope, rightPaneRegistry));
  const [viewportWidth, setViewportWidth] = useState(readViewportWidth);
  const tabSeqRef = useRef(extractMaxRightTabSeq(rightPane.tabs));
  const lastHydratedScopeRef = useRef(resolvedScope);

  useEffect(() => {
    if (lastHydratedScopeRef.current !== resolvedScope) {
      lastHydratedScopeRef.current = resolvedScope;
      const restored = readRightPaneState(storage, resolvedScope, rightPaneRegistry);
      tabSeqRef.current = extractMaxRightTabSeq(restored.tabs);
      setRightPane(restored);
      return;
    }
    writeRightPaneState(storage, resolvedScope, rightPane);
  }, [storage, resolvedScope, rightPane, rightPaneRegistry]);

  useEffect(() => {
    if (typeof window === 'undefined') return undefined;
    const onResize = () => setViewportWidth(window.innerWidth || 1280);
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, []);

  const setLeftCollapsed = useCallback((/** @type {boolean} */ next) => {
    const value = Boolean(next);
    setLeftCollapsedPrefState(value);
    writeLeftCollapsedPref(storage, value);
  }, [storage]);

  const setLeftWidth = useCallback((/** @type {number | null | undefined} */ next) => {
    if (next == null) {
      setLeftWidthPrefState(LEFT_DEFAULT_WIDTH);
      writeLeftWidthPref(storage, null);
      return;
    }
    const baseWidth = normalizeLeftBaseWidth(next, fontScale);
    setLeftWidthPrefState(baseWidth);
    writeLeftWidthPref(storage, baseWidth);
  }, [storage, fontScale]);

  const resetLeftWidth = useCallback(() => {
    setLeftWidthPrefState(LEFT_DEFAULT_WIDTH);
    writeLeftWidthPref(storage, null);
  }, [storage]);

  const openTab = useCallback((/** @type {string} */ kind, /** @type {any} */ options = {}) => {
    setRightPane(prev => openRightTab(prev, rightPaneRegistry, kind, {
      ...options,
      seq: ++tabSeqRef.current,
    }));
  }, [rightPaneRegistry]);

  const closeTab = useCallback((/** @type {string} */ tabId) => {
    setRightPane(prev => closeRightTab(prev, tabId));
  }, []);

  const closeTabsByKind = useCallback((/** @type {string} */ kind) => {
    setRightPane(prev => closeRightTabsByKind(prev, kind));
  }, []);

  const activateTab = useCallback((/** @type {string} */ tabId) => {
    setRightPane(prev => activateRightTab(prev, tabId));
  }, []);

  const renameTab = useCallback((/** @type {string} */ tabId, /** @type {string} */ title) => {
    setRightPane(prev => renameRightTab(prev, tabId, title));
  }, []);

  const toggleRightFullscreen = useCallback(() => {
    setRightPane(prev => toggleRightPaneFullscreen(prev));
  }, []);

  const setRightCollapsed = useCallback((/** @type {boolean} */ next) => {
    setRightPane(prev => setRightPaneCollapsed(prev, next));
  }, []);

  const toggleRightCollapsed = useCallback(() => {
    setRightPane(prev => toggleRightPaneCollapsed(prev));
  }, []);

  const toggleCanvasFullscreen = useCallback(() => {
    setCanvasFullscreen(prev => !prev);
  }, []);

  const exitCanvasFullscreen = useCallback(() => {
    setCanvasFullscreen(false);
  }, []);

  const activeRightTab = useMemo(
    () => rightPane.tabs.find(tab => tab.id === rightPane.activeTabId) ?? rightPane.tabs[0] ?? null,
    [rightPane.tabs, rightPane.activeTabId],
  );
  const activeRightDef = activeRightTab ? rightPaneRegistry?.get?.(activeRightTab.kind) : null;
  const activeRightPreferredWidth = activeRightTab
    ? resolveRightTabWidth(activeRightTab, rightPaneRegistry, rightWidthsByKind)
    : RIGHT_DEFAULT_WIDTH;

  const setActiveRightWidth = useCallback((/** @type {number} */ nextWidth) => {
    if (!activeRightTab) return;
    const def = rightPaneRegistry?.get?.(activeRightTab.kind);
    const minW = def?.minWidth ?? RIGHT_MIN_WIDTH;
    const maxW = def?.maxWidth ?? RIGHT_MAX_WIDTH;
    const clamped = Math.max(minW, Math.min(maxW, Math.round(nextWidth)));
    setRightWidthsByKind(prev => {
      if (prev[activeRightTab.kind] === clamped) return prev;
      const next = { ...prev, [activeRightTab.kind]: clamped };
      writeRightWidthsPref(storage, next);
      return next;
    });
  }, [activeRightTab, rightPaneRegistry, storage]);

  const rightHasTabs = rightPane.tabs.length > 0;
  const rightCollapsed = rightHasTabs && Boolean(rightPane.collapsed);
  const rightVisible = rightHasTabs && !rightCollapsed;

  const metrics = useMemo(() => computeResponsiveLayout({
    viewportWidth,
    leftCollapsedPref,
    leftWidthPref,
    fontScale,
    rightOpen: rightVisible,
    rightDefaultWidth: activeRightDef?.defaultWidth ?? RIGHT_DEFAULT_WIDTH,
    rightMinWidth: activeRightDef?.minWidth ?? RIGHT_MIN_WIDTH,
    rightMaxWidth: activeRightDef?.maxWidth ?? RIGHT_MAX_WIDTH,
    rightPreferredWidth: /** @type {any} */ (activeRightPreferredWidth),
    canvasFullscreen,
    rightFullscreen: rightVisible && rightPane.fullscreen,
    drawerLayout,
  }), [
    viewportWidth,
    leftCollapsedPref,
    leftWidthPref,
    fontScale,
    rightVisible,
    rightPane.fullscreen,
    activeRightDef,
    activeRightPreferredWidth,
    canvasFullscreen,
    drawerLayout,
  ]);

  useEffect(() => {
    if (typeof document === 'undefined' || !document.documentElement?.style) return undefined;
    document.documentElement.style.setProperty('--workspace-left-width', `${metrics.leftEffectiveWidth}px`);
    return () => {
      document.documentElement.style.removeProperty('--workspace-left-width');
    };
  }, [metrics.leftEffectiveWidth]);

  return {
    fontScale,
    leftCollapsedPref,
    leftWidthPref,
    leftEffectiveCollapsed: metrics.leftEffectiveCollapsed,
    leftEffectiveWidth: metrics.leftEffectiveWidth,
    autoCollapsedLeft: metrics.autoCollapsedLeft,
    rightPane,
    activeRightTab,
    rightHasTabs,
    rightCollapsed,
    rightOpen: rightVisible,
    rightEffectiveWidth: metrics.rightEffectiveWidth,
    rightMaxWidth: metrics.rightMaxWidth,
    canvasWidth: metrics.canvasWidth,
    canvasFullscreen,
    setLeftCollapsed,
    setLeftWidth,
    resetLeftWidth,
    setActiveRightWidth,
    openTab,
    closeTab,
    closeTabsByKind,
    activateTab,
    renameTab,
    setRightCollapsed,
    toggleRightCollapsed,
    toggleRightFullscreen,
    toggleCanvasFullscreen,
    exitCanvasFullscreen,
  };
}
