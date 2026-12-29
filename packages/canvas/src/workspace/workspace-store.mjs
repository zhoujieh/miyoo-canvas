// @ts-check
import { createStore } from '../lib/create-store.mjs';

/**
 * 工作区跨子域命令常量（通过 WorkspaceCommandBus 替代渲染期 bind* 回填环）。
 */
export const WORKSPACE_COMMANDS = Object.freeze({
  ESCAPE_DISMISS_EXPANDED: 'escape:dismiss-expanded',
  ACTIVATE_CANVAS: 'workspace:activate-canvas',
  CLOSE_NAVIGATION_DRAWERS: 'workspace:close-navigation-drawers',
  LEAVE_REVIEW: 'workspace:leave-review',
  SWITCH_SCENE_BOARD: 'workspace:switch-scene-board',
  LOCATE_BOARD: 'workspace:locate-board',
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
  LOCATE_REQUIREMENT_BOARD: 'workspace:locate-requirement-board',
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
 */

/**
 * @typedef {import('../lib/create-store.mjs').ExternalStore<WorkspaceStoreState> & {
 *   setPaneContext: (kind: string, next: PaneExtensionContext | null) => void,
 *   getPaneContext: (kind: string) => PaneExtensionContext | null,
 *   setReqBoardContext: (next: RequirementBoardPaneContext | null) => void,
 *   getReqBoardContext: () => RequirementBoardPaneContext | null,
 * }} WorkspaceStore
 */

/**
 * 创建按项目 scope 隔离的 WorkspaceStore 实例。
 * 响应式 state 仅保留扁平原始值/稳定引用字段；paneContexts 走非响应式 Map ref 通道（更新绝不触发 notify）。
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
  }));
  /** @type {Map<string, PaneExtensionContext>} */
  const paneContextsMap = new Map();
  const setPaneContext = (/** @type {string} */ kind, /** @type {PaneExtensionContext | null} */ next) => {
    if (!kind) return;
    if (next == null) paneContextsMap.delete(kind);
    else paneContextsMap.set(kind, next);
  };
  const getPaneContext = (/** @type {string} */ kind) => (kind ? (paneContextsMap.get(kind) ?? null) : null);
  return {
    ...store,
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
