// @ts-check
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { BRIDGE_COMMANDS } from '@miyoo/schema/bridge-messages';
import { disposeQuietly } from '@miyoo/schema/errors';
import { selectSingleBoard } from '../canvas/board-selection.mjs';
import { requestJsonResponse } from '../lib/request-json.mjs';
import { resolveCanvasRestoreTarget } from './panel-toggles-model.mjs';
import { overviewId } from './scene-model.mjs';
import { resolveSceneEntryById } from './scene-navigation-model.mjs';
import { ESCAPE_PRIORITIES, WORKSPACE_COMMANDS } from './workspace-store.mjs';

/**
 * 清除当前选中的变更项并同步清理评审高亮与页面桥选中态。
 * @param {{
 *   changeSheet: any,
 *   locating: { current: number },
 *   review: any,
 *   styles: any,
 *   bridges: any,
 * }} deps
 * @returns {boolean}
 */
export function clearWorkspaceSelectedChangeItem({ changeSheet, locating, review, styles, bridges }) {
  const selectedId = changeSheet.state.selectedItemId;
  if (!selectedId) return false;
  const selectedItem = changeSheet.state.items.find((/** @type {any} */ entry) => entry.id === selectedId) ?? null;
  ++locating.current;
  changeSheet.selectItem(null);
  review.leave();
  review.setRowHighlight(null);
  review.setPinHighlight(null);
  styles.dismissSelection();
  const clearSelectionCmd = BRIDGE_COMMANDS.CLEAR_SELECTION;
  if (selectedItem?.sceneId) {
    void disposeQuietly(bridges.get(selectedItem.sceneId)?.request?.(clearSelectionCmd));
  } else {
    for (const bridge of bridges.values()) {
      void disposeQuietly(bridge?.request?.(clearSelectionCmd));
    }
  }
  return true;
}

/**
 * 统一挂载工作区跨子域状态同步与优先级 CommandBus 订阅，彻底消除 4 处渲染期 bind* 环。
 * @param {{
 *   workspaceStore: import('../lib/create-store.mjs').ExternalStore<import('./workspace-store.mjs').WorkspaceStoreState>,
 *   commandBus: import('../lib/command-bus.mjs').CommandBus,
 *   layout: any,
 *   model: any,
 *   entries: any[],
 *   current: any,
 *   chooseScene: (next: any) => void,
 *   locateBoard: (id: string, animate?: boolean) => boolean,
 *   selectionMode: any,
 *   panelToggles: any,
 *   changeSheet: any,
 *   review: any,
 *   voice: any,
 *   styles: any,
 *   history: any,
 *   boardMoves: any,
 *   canvasHistory: any,
 *   companion: any,
 *   mergedAgents: any[],
 *   inspectorTargetAgent: any,
 *   commentTargetAgent: any,
 *   agentLaunch: any,
 *   handleLaunchedSession: (res: any, boardId: string | null) => void,
 *   clearSelectedChangeItem: () => boolean,
 * }} params
 */
export function useWorkspaceBusWiring({
  workspaceStore,
  commandBus,
  layout,
  model,
  entries,
  current,
  chooseScene,
  locateBoard,
  selectionMode,
  panelToggles,
  changeSheet,
  review,
  voice,
  styles,
  history,
  boardMoves,
  canvasHistory,
  companion,
  mergedAgents,
  inspectorTargetAgent,
  commentTargetAgent,
  agentLaunch,
  handleLaunchedSession,
  clearSelectedChangeItem,
}) {
  const latestRef = useRef(/** @type {any} */ (null));
  latestRef.current = {
    layout,
    model,
    entries,
    current,
    chooseScene,
    locateBoard,
    selectionMode,
    panelToggles,
    changeSheet,
    review,
    voice,
    styles,
    history,
    boardMoves,
    canvasHistory,
    companion,
    clearSelectedChangeItem,
  };

  const {
    selectedBot: companionSelectedBot,
    sceneBoundAgent: companionSceneBoundAgent,
    promptVoiceResult: companionPromptVoiceResult,
    handleSelectBot: companionHandleSelectBot,
    handleSelectSession: companionHandleSelectSession,
    handleSubmitPrompt: companionHandleSubmitPrompt,
  } = companion;

  useLayoutEffect(() => {
    const onConfirmLaunch = agentLaunch?.launchSession
      ? async (/** @type {any} */ cfg) => {
          const res = await agentLaunch.launchSession({
            ...cfg,
            boardId: null,
            groupId: current?.id && !String(current.id).startsWith(':') ? current.id : null,
            groupTitle: current?.title ?? null,
          });
          if (res?.ok) handleLaunchedSession?.(res, null);
          return res;
        }
      : null;

    workspaceStore.setState({
      mode: selectionMode.mode,
      selected: selectionMode.selected ?? selectionMode.selectedSection ?? null,
      selectedListLength: selectionMode.selectedList.length,
      hasStyleElement: Boolean(styles.element),
      inspectorPinned: panelToggles.inspectorPinned,
      inspectorOpen: panelToggles.inspectorOpen,
      showingBoard: panelToggles.showingBoard,
      drawerLayout: panelToggles.drawerLayout,
      helpOpen: panelToggles.helpOpen,
      changeSheetOpen: Boolean(changeSheet.open),
      reqBoardContext: {
        agents: mergedAgents,
        targetAgent: companionSelectedBot ?? companionSceneBoundAgent ?? inspectorTargetAgent ?? commentTargetAgent,
        selectedBot: companionSelectedBot,
        launchState: agentLaunch,
        current,
        voice,
        promptVoiceResult: companionPromptVoiceResult,
        onSelectBot: companionHandleSelectBot,
        onSelectSession: (/** @type {any} */ agent) => companionHandleSelectSession(agent, null),
        onConfirmLaunch,
        onSubmitPrompt: companionHandleSubmitPrompt,
      },
    });
  }, [
    workspaceStore,
    selectionMode.mode,
    selectionMode.selected,
    selectionMode.selectedSection,
    selectionMode.selectedList.length,
    styles.element,
    panelToggles.inspectorPinned,
    panelToggles.inspectorOpen,
    panelToggles.showingBoard,
    panelToggles.drawerLayout,
    panelToggles.helpOpen,
    changeSheet.open,
    mergedAgents,
    companionSelectedBot,
    companionSceneBoundAgent,
    companionPromptVoiceResult,
    companionHandleSelectBot,
    companionHandleSelectSession,
    companionHandleSubmitPrompt,
    inspectorTargetAgent,
    commentTargetAgent,
    agentLaunch,
    current,
    voice,
    handleLaunchedSession,
  ]);

  useEffect(() => {
    const controller = new AbortController();
    const opts = { signal: controller.signal };

    // 5 级 Escape 短路链：changeSheet (50) > voice (40) > styleDrafts (30) > review (20) > companion (10)
    commandBus.register(WORKSPACE_COMMANDS.ESCAPE_DISMISS_EXPANDED, ESCAPE_PRIORITIES.CHANGE_SHEET, () => (
      Boolean(latestRef.current.clearSelectedChangeItem())
    ), opts);
    commandBus.register(WORKSPACE_COMMANDS.ESCAPE_DISMISS_EXPANDED, ESCAPE_PRIORITIES.VOICE, () => (
      Boolean(latestRef.current.voice.handleEscape())
    ), opts);
    commandBus.register(WORKSPACE_COMMANDS.ESCAPE_DISMISS_EXPANDED, ESCAPE_PRIORITIES.STYLE_DRAFTS, () => (
      Boolean(latestRef.current.styles.dismissSelection())
    ), opts);
    commandBus.register(WORKSPACE_COMMANDS.ESCAPE_DISMISS_EXPANDED, ESCAPE_PRIORITIES.REVIEW, () => (
      Boolean(latestRef.current.review.dismissExpanded())
    ), opts);
    commandBus.register(WORKSPACE_COMMANDS.ESCAPE_DISMISS_EXPANDED, ESCAPE_PRIORITIES.COMPANION, () => (
      Boolean(latestRef.current.companion.dismissSceneEntry?.())
    ), opts);

    commandBus.register(WORKSPACE_COMMANDS.ACTIVATE_CANVAS, 10, () => {
      const l = latestRef.current.layout;
      if (l.rightPane.fullscreen) l.toggleRightFullscreen();
      return true;
    }, opts);

    commandBus.register(WORKSPACE_COMMANDS.CLOSE_NAVIGATION_DRAWERS, 10, () => {
      latestRef.current.panelToggles.setNavigation(false);
      latestRef.current.panelToggles.setTemporaryScenes(false);
      return true;
    }, opts);

    commandBus.register(WORKSPACE_COMMANDS.LEAVE_REVIEW, 10, () => {
      latestRef.current.review.leave();
      return true;
    }, opts);

    commandBus.register(WORKSPACE_COMMANDS.SWITCH_SCENE_BOARD, 10, boardId => {
      latestRef.current.selectionMode.setBoardFocus(null);
      latestRef.current.selectionMode.setSelectedIds(selectSingleBoard(boardId));
      return true;
    }, opts);

    commandBus.register(WORKSPACE_COMMANDS.LOCATE_BOARD, 10, payload => {
      if (!payload?.id) return false;
      latestRef.current.selectionMode.setSelectedIds(selectSingleBoard(payload.id));
      latestRef.current.selectionMode.setBoardFocus({ id: payload.id, animate: payload.animate });
      return true;
    }, opts);

    commandBus.register(WORKSPACE_COMMANDS.DISMISS_STYLE_SELECTION, 10, () => (
      Boolean(latestRef.current.styles.dismissSelection())
    ), opts);

    commandBus.register(WORKSPACE_COMMANDS.CLEAR_SELECTED_CHANGE_ITEM, 10, () => (
      Boolean(latestRef.current.clearSelectedChangeItem())
    ), opts);

    commandBus.register(WORKSPACE_COMMANDS.SELECT_BOARD, 10, boardId => {
      latestRef.current.selectionMode.selectBoard(boardId);
      return true;
    }, opts);

    commandBus.register(WORKSPACE_COMMANDS.CLEAR_MULTI_SELECTION, 10, () => {
      latestRef.current.selectionMode.clearMultiSelection();
      return true;
    }, opts);

    commandBus.register(WORKSPACE_COMMANDS.CHANGE_MODE, 10, nextMode => {
      latestRef.current.selectionMode.changeMode(nextMode);
      return true;
    }, opts);

    commandBus.register(WORKSPACE_COMMANDS.SET_INSPECTOR_VISIBILITY, 10, patch => {
      if (!patch || typeof patch !== 'object') return false;
      if ('showingBoard' in patch) latestRef.current.panelToggles.setShowingBoard(patch.showingBoard);
      if ('open' in patch) latestRef.current.panelToggles.setInspectorOpen(patch.open);
      return true;
    }, opts);

    commandBus.register(WORKSPACE_COMMANDS.CLOSE_CHANGE_SHEET, 10, () => {
      latestRef.current.changeSheet.setOpen(false);
      return true;
    }, opts);

    commandBus.register(WORKSPACE_COMMANDS.TOGGLE_CANVAS_FULLSCREEN, 10, () => {
      latestRef.current.layout.toggleCanvasFullscreen();
      return true;
    }, opts);

    commandBus.register(WORKSPACE_COMMANDS.RESTORE_CANVAS, 10, payload => {
      const redo = Boolean(payload?.redo);
      const { canvasHistory: ch, history: h, boardMoves: bm, styles: s, selectionMode: sm } = latestRef.current;
      if (ch) {
        void ch.restore(redo);
        return true;
      }
      const order = redo ? 'redoOrder' : 'undoOrder';
      const target = resolveCanvasRestoreTarget({
        historyPending: h.pending,
        boardMovesPending: bm.pending,
        stylePending: s.pending,
        boardMovesOrder: bm[order],
        historyOrder: h[order],
        styleOrder: s[order],
        hasStyleElement: Boolean(s.element),
        mode: sm.mode,
      });
      if (target === 'busy') return true;
      if (target === 'styles') return Boolean(s.restore(redo));
      if (target === 'boardMoves') return Boolean(bm.restore(redo));
      return Boolean(h.restore(redo));
    }, opts);

    commandBus.register(WORKSPACE_COMMANDS.OPEN_RIGHT_TAB, 10, payload => {
      if (!payload?.kind) return false;
      latestRef.current.layout.openTab(payload.kind, payload.options);
      return true;
    }, opts);

    commandBus.register(WORKSPACE_COMMANDS.CLOSE_RIGHT_TABS_BY_KIND, 10, kind => {
      if (!kind) return false;
      latestRef.current.layout.closeTabsByKind(kind);
      return true;
    }, opts);

    commandBus.register(WORKSPACE_COMMANDS.RENAME_RIGHT_TAB, 10, payload => {
      if (!payload?.tabId) return false;
      latestRef.current.layout.renameTab(payload.tabId, payload.title);
      return true;
    }, opts);

    commandBus.register(WORKSPACE_COMMANDS.LOCATE_REQUIREMENT_BOARD, 10, payload => {
      const { layout: l, model: m, entries: es, current: cur, chooseScene: cs, locateBoard: lb } = latestRef.current;
      if (l?.rightPane?.fullscreen) l.toggleRightFullscreen();
      const inferredSceneId = payload?.sceneId || (payload?.boardId ? m?.groupOf?.(payload.boardId) : null);
      if (inferredSceneId && inferredSceneId !== cur?.id) {
        const entry = resolveSceneEntryById(inferredSceneId, es ?? []);
        if (entry) cs?.(entry);
      }
      if (payload?.boardId) lb?.(payload.boardId);
      return true;
    }, opts);

    return () => controller.abort();
  }, [commandBus]);
}

/**
 * 管理底部状态栏瞬时提示与定时清理。
 */
export function useWorkspaceTransientStatus() {
  /** @type {[any, import('react').Dispatch<import('react').SetStateAction<any>>]} */
  const [browserStatus, setBrowserStatus] = useState('');
  /** @type {import('react').MutableRefObject<ReturnType<typeof setTimeout> | undefined>} */
  const statusTimerRef = useRef(undefined);
  useEffect(() => () => clearTimeout(statusTimerRef.current), []);
  const clearBrowserStatus = useCallback(() => {
    clearTimeout(statusTimerRef.current);
    setBrowserStatus('');
  }, []);
  const showTransientStatus = useCallback((/** @type {any} */ message, durationMs = 3000) => {
    clearTimeout(statusTimerRef.current);
    const normalized = (durationMs === 0 && typeof message === 'string' && message)
      ? { text: message, kind: 'error', onClose: clearBrowserStatus }
      : message;
    setBrowserStatus(normalized);
    if (normalized && durationMs > 0) {
      statusTimerRef.current = setTimeout(() => {
        setBrowserStatus((/** @type {any} */ prev) => (prev === normalized ? '' : prev));
      }, durationMs);
    }
  }, [clearBrowserStatus]);
  return { browserStatus, clearBrowserStatus, showTransientStatus };
}

/**
 * 同步右栏属性面板与变更清单页签开关状态。
 * @param {{
 *   drawerLayout: boolean,
 *   inspectorPinned: boolean,
 *   inspectorVisible: boolean,
 *   canManageChanges: boolean,
 *   changeSheetOpen: boolean,
 *   setChangeSheetOpen: (open: boolean) => void,
 *   layout: any,
 * }} params
 */
export function useWorkspaceRightTabSync({
  drawerLayout,
  inspectorPinned,
  inspectorVisible,
  canManageChanges,
  changeSheetOpen,
  setChangeSheetOpen,
  layout,
}) {
  const { openTab, closeTabsByKind, rightPane } = layout;
  useEffect(() => {
    if (drawerLayout) return;
    if (inspectorPinned && inspectorVisible) openTab('inspector', { title: '属性' });
    else closeTabsByKind('inspector');
  }, [drawerLayout, inspectorPinned, inspectorVisible, openTab, closeTabsByKind]);

  const syncedChangesOpenRef = useRef(false);
  useEffect(() => {
    if (drawerLayout) return;
    if (!syncedChangesOpenRef.current) {
      syncedChangesOpenRef.current = true;
      if (canManageChanges && rightPane.tabs.some((/** @type {any} */ t) => t.kind === 'changes')) {
        if (!changeSheetOpen) setChangeSheetOpen(true);
        return;
      }
    }
    if (canManageChanges && changeSheetOpen) openTab('changes', { title: '变更清单' });
    else closeTabsByKind('changes');
  }, [drawerLayout, canManageChanges, changeSheetOpen, setChangeSheetOpen, openTab, closeTabsByKind, rightPane.tabs]);
}

/**
 * 直发单条评论至 Agent（含按需新建会话并派发）。
 * @param {{
 *   canCollaborateAgent: boolean,
 *   agentLaunch: any,
 *   selected: string | null,
 *   model: any,
 *   entries: any[],
 *   current: any,
 *   handleLaunchedSession: (res: any, boardId: string | null) => void,
 *   review: any,
 *   changeSheet: any,
 *   showTransientStatus: (msg: any, durationMs?: number) => void,
 *   dispatchTargetItems: (params: any) => Promise<boolean>,
 * }} deps
 * @param {string} annotationId
 * @param {string | null} [targetAgentId]
 * @param {any} [options]
 */
export async function dispatchWorkspaceComment(deps, annotationId, targetAgentId = null, options = null) {
  const {
    canCollaborateAgent, agentLaunch, selected, model, entries, current,
    handleLaunchedSession, review, changeSheet, showTransientStatus, dispatchTargetItems,
  } = deps;
  if (!canCollaborateAgent || !annotationId) return { ok: false };
  if (options?.launchConfig && agentLaunch.launchSession) {
    const boardId = options.boardId ?? selected ?? null;
    const inferredGroupId = (boardId && model?.groupOf?.(boardId)) || current.id || null;
    const inferredGroupTitle = entries.find((/** @type {any} */ entry) => entry.id === inferredGroupId)?.title ?? current.title ?? null;
    const res = await agentLaunch.launchSession({
      ...options.launchConfig,
      groupId: inferredGroupId && !String(inferredGroupId).startsWith(':') ? inferredGroupId : null,
      groupTitle: inferredGroupTitle,
      boardId,
      itemIds: [`comment:${annotationId}`],
      dispatchChanges: true,
    });
    if (res?.ok) {
      handleLaunchedSession(res, boardId);
      if (review.active === annotationId) review.closeActive(); else review.leave();
      void changeSheet.refresh();
    } else if (res?.message) {
      showTransientStatus(res.message);
    }
    return res;
  }
  const ok = await dispatchTargetItems({
    itemIds: [`comment:${annotationId}`],
    boardId: options?.boardId ?? selected ?? null,
    refreshFirst: !targetAgentId,
    targetAgentId,
    createNewSession: Boolean(options?.createNewSession),
    onDispatched: () => { if (review.active === annotationId) review.closeActive(); else review.leave(); },
  });
  if (ok) { if (review.active === annotationId) review.closeActive(); else review.leave(); }
  return { ok };
}

/**
 * 封装系统浏览器打开外部链接回调。
 * @param {{ currentId: string | null | undefined, clearBrowserStatus: () => void, showTransientStatus: (msg: any, durationMs?: number) => void }} params
 */
export function useOpenExternalBrowser({ currentId, clearBrowserStatus, showTransientStatus }) {
  return useCallback(async () => {
    clearBrowserStatus();
    try {
      const { ok, payload: result } = await requestJsonResponse('/api/open-external', {
        method: 'POST',
        body: { scene: currentId === overviewId ? '.' : currentId ?? '' },
      });
      if (!ok) showTransientStatus(result.message || '无法打开系统浏览器');
    } catch {
      showTransientStatus('无法连接画布服务以打开系统浏览器');
    }
  }, [currentId, clearBrowserStatus, showTransientStatus]);
}
