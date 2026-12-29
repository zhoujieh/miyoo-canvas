// @ts-check
/**
 * 画板工作区「面板开关与快捷键」领域的纯逻辑函数（零读写副作用）。
 */

/**
 * 计算点击场景菜单开关按钮时的状态迁移计划。
 */
export function resolveScenePanelToggle({
  drawerLayout = false,
  overlays = true,
  temporaryScenes = false,
  scenesExpanded = true,
} = {}) {
  if (drawerLayout) return { kind: 'drawer' };
  if (!overlays) return { kind: 'desktop-show-workspace', nextExpanded: true };
  return {
    kind: 'desktop-set-expanded',
    nextExpanded: temporaryScenes ? false : !scenesExpanded,
  };
}

/**
 * 计算快捷键或按钮切换所有浮层显隐时应派发给 workspaceVisibility reducer 的动作。
 */
export function resolveOverlayVisibilityAction({ temporaryScenes = false, drawerLayout = false } = {}) {
  return temporaryScenes && !drawerLayout ? 'hide-overlays' : 'toggle-overlays';
}

/**
 * 计算按下 Escape 退出检查器/多选/编辑模式时的决策分支。
 */
export function resolveEscapeInspectorPlan({
  changeSheetOpen = false,
  mode = 'preview',
  selectedCount = 0,
  inspectorOpen = false,
} = {}) {
  if (changeSheetOpen) {
    return { action: 'close-change-sheet', handled: true };
  }
  if (mode === 'preview') {
    if (selectedCount >= 2) {
      return { action: 'clear-multi-selection', handled: true };
    }
    if (!inspectorOpen) {
      return { action: 'noop', handled: false };
    }
    return { action: 'close-inspector', handled: true };
  }
  return {
    action: 'exit-non-preview-mode',
    clearBoard: mode === 'edit',
    handled: true,
  };
}

/**
 * 仲裁撤销/重做操作应交由样式草稿、画板位置还是属性历史执行。
 * @param {{
 *   historyPending?: boolean,
 *   boardMovesPending?: boolean,
 *   stylePending?: boolean,
 *   boardMovesOrder?: number,
 *   historyOrder?: number,
 *   styleOrder?: number,
 *   hasStyleElement?: boolean,
 *   mode?: string,
 * }} [options]
 */
export function resolveCanvasRestoreTarget({
  historyPending = false,
  boardMovesPending = false,
  stylePending = false,
  boardMovesOrder = undefined,
  historyOrder = undefined,
  styleOrder = undefined,
  hasStyleElement = false,
  mode = 'preview',
} = {}) {
  if (historyPending) return 'busy';
  // 画板/自由元素保存进行中：撤销/重做交给 boardMoves 排到保存之后执行，不吞。
  if (boardMovesPending) return 'boardMoves';
  if (stylePending) return 'styles';
  if (
    styleOrder !== undefined
    && styleOrder >= (boardMovesOrder ?? -Infinity)
    && styleOrder >= (historyOrder ?? -Infinity)
  ) {
    return 'styles';
  }
  if (boardMovesOrder === undefined && styleOrder === undefined) {
    return hasStyleElement && mode === 'edit' ? 'styles' : 'history';
  }
  if (boardMovesOrder === undefined) {
    return 'history';
  }
  return boardMovesOrder > (historyOrder ?? -Infinity) ? 'boardMoves' : 'history';
}

/**
 * 分发来自画板内桥转发的快捷键动作，保持与宿主窗口一致的模式切换规则。
 * @param {string} key
 * @param {boolean | undefined} redo
 * @param {{
 *   canvasActive: boolean,
 *   mode: string,
 *   togglePanels: () => any,
 *   toggleOverlays?: () => any,
 *   restoreCanvas: (redo?: boolean) => any,
 *   dismissExpanded?: () => any,
 *   escapeInspector: () => any,
 *   changeMode: (next: string) => any,
 * }} handlers
 */
export function dispatchBridgeShortcut(key, redo, {
  canvasActive,
  mode,
  togglePanels,
  toggleOverlays,
  restoreCanvas,
  dismissExpanded,
  escapeInspector,
  changeMode,
}) {
  if (!canvasActive) return false;
  if (key === 'toggle-panels') return togglePanels();
  if (key === 'toggle-overlays') return Boolean(toggleOverlays?.());
  if (key === 'undo-style') return restoreCanvas(redo);
  if (key === 'escape' && dismissExpanded?.()) return true;
  if (key === 'escape') return escapeInspector();
  if (key === 'v') {
    changeMode(mode === 'edit' || mode === 'zoom' ? 'preview' : 'edit');
    return true;
  }
  if (key === 'c') {
    changeMode('comment');
    return true;
  }
  return false;
}
