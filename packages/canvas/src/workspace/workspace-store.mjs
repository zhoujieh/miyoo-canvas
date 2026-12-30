// @ts-check
import { createStore, shallowEqual } from '../lib/create-store.mjs';

/**
 * 工作区跨子域命令常量（通过 WorkspaceCommandBus 替代渲染期 bind* 回填环）
 */
export const WORKSPACE_COMMANDS = Object.freeze({
  ESCAPE_DISMISS_EXPANDED: 'escape:dismiss-expanded',
  ACTIVATE_CANVAS: 'workspace:activate-canvas',
  CLOSE_NAVIGATION_DRAWERS: 'workspace:close-navigation-drawers',
  LEAVE_REVIEW: 'workspace:leave-review',
  SWITCH_SCENE_BOARD: 'workspace:switch-scene-board',
  LOCATE_BOARD: 'workspace:locate-board',
  LOCATE_REQUIREMENT_BOARD: 'workspace:locate-board',
  DISMISS_STYLE_SELECTION: 'workspace:dismiss-style-selection',
  CLEAR_SELECTED_CHANGE_ITEM: 'workspace:clear-selected-change-item',
  SELECT_BOARD: 'workspace:select-board',
  CLEAR_MULTI_SELECTION: 'workspace:clear-multi-selection',
  CHANGE_MODE: 'workspace:change-mode',
  RESTORE_CANVAS: 'workspace:restore-canvas',
  TOGGLE_CANVAS_FULLSCREEN: 'workspace:toggle-canvas-fullscreen',
  OPEN_RIGHT_TAB: 'workspace:open-right-tab',
  CLOSE_RIGHT_TABS_BY_KIND: 'workspace:close-right-tabs-by-kind',
  RENAME_RIGHT_TAB: 'workspace:rename-right-tab',
  SET_INSPECTOR_VISIBILITY: 'workspace:set-inspector-visibility',
  CLOSE_CHANGE_SHEET: 'workspace:close-change-sheet',
  OPEN_OVERLAY: 'workspace:open-overlay',
  CLOSE_OVERLAY: 'workspace:close-overlay',
});

/**
 * 6 级 Escape 快捷键短路优先级（降序执行，命中即短路）：
 * changeSheet (50) > voice (40) > styleDrafts (30) > review (20) > paneCompanion (15) > companion (10)
 */
export const ESCAPE_PRIORITIES = Object.freeze({
  CHANGE_SHEET: 50,
  VOICE: 40,
  STYLE_DRAFTS: 30,
  REVIEW: 20,
  PANE_COMPANION: 15,
  COMPANION: 10,
});

const EMPTY_COLLAB_AGENTS = /** @type {readonly any[]} */ (Object.freeze([]));

/**
 * @typedef {object} PaneExtensionContext
 * @property {any[]} agents
 * @property {any} targetAgent
 * @property {any} selectedBot
 * @property {any} launchState
 * @property {{ id?: string | null, title?: string } | null} current
 * @property {any} voice
 * @property {any} promptVoiceResult
 * @property {((bot: any) => void) | undefined} onSelectBot
 * @property {((agent: any) => void) | undefined} onSelectSession
 * @property {((cfg: any) => Promise<any>) | null | undefined} onConfirmLaunch
 * @property {((payload: any) => any) | undefined} onSubmitPrompt
 */

/** @typedef {PaneExtensionContext} RequirementBoardPaneContext */

/**
 * @typedef {object} CollabContextStoreState
 * @property {PaneExtensionContext | null} shared
 * @property {Record<string, PaneExtensionContext>} byKind
 */

/**
 * @typedef {object} WorkspaceStoreState
 * @property {string} scope
 * @property {string} mode
 * @property {string | null} selected
 * @property {number} selectedListLength
 * @property {boolean} hasStyleElement
 * @property {boolean} inspectorPinned
 * @property {boolean} inspectorOpen
 * @property {boolean} showingBoard
 * @property {boolean} drawerLayout
 * @property {boolean} helpOpen
 * @property {boolean} changeSheetOpen
 * @property {string | null} activeOverlayId
 */

/**
 * @typedef {import('../lib/create-store.mjs').ExternalStore<WorkspaceStoreState> & {
 *   collabContextStore: import('../lib/create-store.mjs').ExternalStore<CollabContextStoreState>,
 *   setCollabContext: (next: PaneExtensionContext | null) => void,
 *   setPaneContext: (kind: string, next: PaneExtensionContext | null) => void,
 *   getPaneContext: (kind: string) => PaneExtensionContext | null,
 *   setReqBoardContext: (next: RequirementBoardPaneContext | null) => void,
 *   getReqBoardContext: () => RequirementBoardPaneContext | null,
 * }} WorkspaceStore
 */

/**
 * 从 collabContextStore 快照解析指定面板的协作上下文对象
 * @param {CollabContextStoreState | null | undefined} state
 * @param {string} [kind]
 * @returns {PaneExtensionContext | null}
 */
export function resolvePaneCollabContext(state, kind = '') {
  if (!state) return null;
  if (kind && state.byKind && state.byKind[kind]) return state.byKind[kind];
  return state.shared ?? state.byKind?.['requirement-board'] ?? null;
}

/**
 * 供扩展面板通过 `useStoreSelector(workspaceStore.collabContextStore, s => selectPaneCollabSlice(s, kind))` 按需细粒度订阅
 * @param {CollabContextStoreState | null | undefined} state
 * @param {string} [kind]
 */
export function selectPaneCollabSlice(state, kind = '') {
  const ctx = resolvePaneCollabContext(state, kind);
  return {
    agents: /** @type {any[]} */ (ctx?.agents ?? EMPTY_COLLAB_AGENTS),
    targetAgent: ctx?.targetAgent ?? null,
    selectedBot: ctx?.selectedBot,
    launchState: ctx?.launchState ?? null,
    current: ctx?.current ?? null,
    sceneId: ctx?.current?.id ?? null,
    sceneTitle: ctx?.current?.title ?? '',
    voice: ctx?.voice ?? null,
    promptVoiceResult: ctx?.promptVoiceResult ?? null,
    onSelectBot: ctx?.onSelectBot,
    onSelectSession: ctx?.onSelectSession,
    onConfirmLaunch: ctx?.onConfirmLaunch ?? null,
    onSubmitPrompt: ctx?.onSubmitPrompt,
  };
}

/**
 * 创建按项目 scope 隔离的 WorkspaceStore 实例
 * 核心布局状态与响应式 collabContextStore 物理分域，互不串扰订阅通知
 * @param {string} scope
 * @returns {WorkspaceStore}
 */
export function createWorkspaceStore(scope = 'default') {
  const normalizedScope = typeof scope === 'string' && scope.trim() ? scope.trim() : 'default';
  const store = createStore(/** @returns {WorkspaceStoreState} */ () => ({
    scope: normalizedScope,
    mode: 'preview',
    selected: null,
    selectedListLength: 0,
    hasStyleElement: false,
    inspectorPinned: false,
    inspectorOpen: false,
    showingBoard: false,
    drawerLayout: false,
    helpOpen: false,
    changeSheetOpen: false,
    activeOverlayId: null,
  }));
  const collabContextStore = createStore(/** @returns {CollabContextStoreState} */ () => ({
    shared: null,
    byKind: {},
  }));

  const setCollabContext = (/** @type {PaneExtensionContext | null} */ next) => {
    const prev = collabContextStore.getState();
    if (shallowEqual(prev.shared, next)) return;
    collabContextStore.setState({ shared: next });
  };

  const setPaneContext = (/** @type {string} */ kind, /** @type {PaneExtensionContext | null} */ next) => {
    if (!kind) return;
    const prev = collabContextStore.getState();
    const cur = prev.byKind[kind] ?? null;
    if (next == null) {
      if (!(kind in prev.byKind)) return;
      const nextByKind = { ...prev.byKind };
      delete nextByKind[kind];
      collabContextStore.setState({ byKind: nextByKind });
      return;
    }
    if (shallowEqual(cur, next)) return;
    collabContextStore.setState({ byKind: { ...prev.byKind, [kind]: next } });
  };

  const getPaneContext = (/** @type {string} */ kind) => resolvePaneCollabContext(collabContextStore.getState(), kind);

  return {
    ...store,
    collabContextStore,
    setCollabContext,
    setPaneContext,
    getPaneContext,
    setReqBoardContext(next) {
      setPaneContext('requirement-board', next);
    },
    getReqBoardContext() {
      return getPaneContext('requirement-board');
    },
  };
}
