// @ts-check
import { useCallback, useEffect, useMemo, useState } from 'react';
import { BRIDGE_COMMANDS } from '@miyoo/schema/bridge-messages';
import { disposeQuietly } from '@miyoo/schema/errors';
import { groupBounds, selectSingleBoard } from '../canvas/board-selection.mjs';
import {
  buildDirectConnectPrompt,
  connectBoardProxy,
  directPromptToToast,
  saveConnectProxyResume,
} from '../board/direct-board-connect.mjs';
import { selectBoardInspectorState } from './inspector-state.mjs';
import { createCapabilityGate } from './capabilities.mjs';
import { WORKSPACE_COMMANDS } from './workspace-store.mjs';
import {
  collectCspFrameOrigins,
  resolveDirectPromptNext,
  resolveNextSelectedBoardIds,
  shouldClearDirectPrompt,
} from './selection-mode-model.mjs';

/**
 * 画板工作区「选中与模式」状态领域 hook：管理画板多选、交互模式、直连代理提示与批量删除。
 * @param {{
 *   data: any,
 *   model: any,
 *   scene: any,
 *   resumeBoardId: string | null,
 *   resumeEdit: boolean,
 *   bridges: any,
 *   cameraSession: any,
 *   refreshData?: (() => Promise<any>) | null,
 *   sessionStorage: Storage | null | undefined,
 *   showTransientStatus: (msg: any, durationMs?: number) => void,
 *   capabilities?: any,
 *   workspaceStore?: import('../lib/create-store.mjs').ExternalStore<import('./workspace-store.mjs').WorkspaceStoreState> | null,
 *   commandBus?: import('../lib/command-bus.mjs').CommandBus | null,
 * }} params
 */
export function useSelectionMode({
  data,
  model,
  scene,
  resumeBoardId,
  resumeEdit,
  bridges,
  cameraSession,
  refreshData,
  sessionStorage,
  showTransientStatus,
  capabilities: capabilitiesProp,
  workspaceStore = null,
  commandBus = null,
}) {
  const capabilities = useMemo(
    () => capabilitiesProp ?? createCapabilityGate(data?.runtime),
    [capabilitiesProp, data?.runtime],
  );
  const [selectedIds, setSelectedIds] = useState(() => selectSingleBoard(resumeBoardId ?? null));
  const selectedList = useMemo(
    () => selectedIds.filter(id => model.boards.has(id) || model.elements?.has(id) || model.sections?.has(id)),
    [selectedIds, model.boards, model.elements, model.sections],
  );
  const selectedBoardIds = useMemo(() => selectedIds.filter(id => model.boards.has(id)), [selectedIds, model.boards]);
  const selectedSectionIds = useMemo(() => selectedIds.filter(id => model.sections?.has(id)), [selectedIds, model.sections]);
  const selected = selectedBoardIds.length === 1 && selectedList.length === 1 ? selectedBoardIds[0] : null;
  const selectedSection = selectedSectionIds.length === 1 && selectedList.length === 1 ? selectedSectionIds[0] : null;
  const [mode, setMode] = useState(() => (resumeEdit && capabilities.canEditCanvas ? 'edit' : 'preview'));
  useEffect(() => {
    if (!capabilities.canChangeMode(mode)) setMode('preview');
  }, [capabilities, mode]);
  /** @type {[any, import('react').Dispatch<import('react').SetStateAction<any>>]} */
  const [boardFocus, setBoardFocus] = useState(null);
  /** @type {[any, import('react').Dispatch<import('react').SetStateAction<any>>]} */
  const [directPrompt, setDirectPrompt] = useState(null);
  const runtimeServices = useMemo(
    () => new Map((data.runtime?.services ?? []).map((/** @type {any} */ service) => [service.id, service])),
    [data.runtime?.services],
  );
  const [initialCspFrameOrigins] = useState(() => collectCspFrameOrigins(data.runtime?.services));

  const setInspectorVisibility = useCallback((/** @type {{ open?: boolean, showingBoard?: boolean }} */ patch) => {
    commandBus?.dispatch(WORKSPACE_COMMANDS.SET_INSPECTOR_VISIBILITY, patch);
  }, [commandBus]);

  const selectBoard = useCallback((/** @type {any} */ id) => {
    setSelectedIds(resolveNextSelectedBoardIds(id));
    setBoardFocus(null);
  }, []);

  const clearMultiSelection = useCallback(() => {
    setSelectedIds([]);
    setBoardFocus(null);
  }, []);

  const board = selected ? model.boards.get(selected) : null;
  const sectionItem = selectedSection ? model.sections?.get(selectedSection) : null;
  const floatingTarget = useMemo(() => {
    if (selectedBoardIds.length >= 2) {
      const boards = selectedBoardIds.map(id => model.boards.get(id)).filter(Boolean);
      return groupBounds(boards);
    }
    if (sectionItem?.frame) return { id: sectionItem.id, ...sectionItem.frame };
    return board;
  }, [selectedBoardIds, model.boards, board, sectionItem]);

  const handleRestoreProperty = useCallback((/** @type {string[]} */ restoredIds, /** @type {any} */ entry, /** @type {boolean} */ redo) => {
    const restorable = ['deleteScenes', 'deleteMixed', 'deleteTopLevel', 'addScene', 'addGroup', 'deleteGroup', 'deleteCategory', 'dissolveGroup', 'reparentScenes'];
    if (!restorable.includes(entry?.kind)) return;
    const snapshot = workspaceStore?.getState();
    setSelectedIds(restoredIds);
    setBoardFocus(null);
    if (mode === 'preview') {
      const next = selectBoardInspectorState(
        {
          pinned: Boolean(snapshot?.inspectorPinned),
          open: Boolean(snapshot?.inspectorOpen),
          showingBoard: Boolean(snapshot?.showingBoard),
        },
        { id: restoredIds.length === 1 ? restoredIds[0] : null, count: restoredIds.length, mode, user: true },
      );
      setInspectorVisibility({ showingBoard: next.showingBoard, open: next.open });
    }
    if (!restoredIds.length && (redo || entry?.kind === 'addScene')) {
      setInspectorVisibility({ showingBoard: false, open: false });
    }
  }, [mode, setInspectorVisibility, workspaceStore]);

  /** @param {{ boardId?: string | null, enterEdit?: boolean }} [params] */
  function handlePickElement({ boardId: pickedBoardId, enterEdit } = {}) {
    if (!capabilities.canEditCanvas) return;
    if (pickedBoardId && pickedBoardId !== selected) {
      if (selected) void disposeQuietly(bridges.get(selected)?.request?.(BRIDGE_COMMANDS.CLEAR_SELECTION));
      selectBoard(pickedBoardId);
    }
    if (enterEdit || mode !== 'edit') {
      commandBus?.dispatch(WORKSPACE_COMMANDS.LEAVE_REVIEW);
      setInspectorVisibility({ showingBoard: false });
      setMode('edit');
    }
    setInspectorVisibility({ open: true });
  }

  /** @param {string} next */
  function changeMode(next) {
    if (!capabilities.canChangeMode(next)) return;
    if (next !== mode) {
      commandBus?.dispatch(WORKSPACE_COMMANDS.LEAVE_REVIEW);
      commandBus?.dispatch(WORKSPACE_COMMANDS.DISMISS_STYLE_SELECTION);
    }
    if (next === 'edit') {
      setInspectorVisibility({ showingBoard: false, open: false });
      const editPrompt = board ? buildDirectConnectPrompt(board, runtimeServices, 'edit') : null;
      setDirectPrompt((/** @type {any} */ prev) => resolveDirectPromptNext({
        prevPrompt: prev,
        nextPrompt: editPrompt,
        boardId: board?.id,
      }));
    } else if (next === 'frame') {
      setInspectorVisibility({ showingBoard: false, open: true });
      setDirectPrompt(null);
    } else {
      setInspectorVisibility({ showingBoard: false, open: false });
      setDirectPrompt(null);
    }
    setMode(next);
  }

  /**
   * @param {any} nextOrId
   * @param {boolean} [user]
   * @param {{ shiftKey?: boolean }} [options]
   */
  function handleSelectBoard(nextOrId, user = true, options = {}) {
    if (!nextOrId && commandBus?.dispatch(WORKSPACE_COMMANDS.DISMISS_STYLE_SELECTION) && mode === 'edit') {
      setInspectorVisibility({ showingBoard: false, open: false });
      return;
    }
    const nextIds = resolveNextSelectedBoardIds(nextOrId, {
      currentSelectedIds: selectedList,
      mode,
      shiftKey: Boolean(options.shiftKey),
    });
    setSelectedIds(nextIds);
    setBoardFocus(null);
    const singleId = nextIds.length === 1 ? nextIds[0] : null;
    if (mode === 'edit') {
      const nextBoard = singleId ? model.boards.get(singleId) : null;
      const nextPrompt = nextBoard ? buildDirectConnectPrompt(nextBoard, runtimeServices, 'edit') : null;
      setDirectPrompt((/** @type {any} */ prev) => resolveDirectPromptNext({
        prevPrompt: prev,
        nextPrompt,
        boardId: singleId,
      }));
    } else if (singleId !== directPrompt?.boardId) {
      setDirectPrompt(null);
    }
    if (mode === 'preview') {
      const snapshot = workspaceStore?.getState();
      const inspectableSingleId = singleId && (model.boards.has(singleId) || model.sections?.has(singleId)) ? singleId : null;
      const next = selectBoardInspectorState(
        {
          pinned: Boolean(snapshot?.inspectorPinned),
          open: Boolean(snapshot?.inspectorOpen),
          showingBoard: Boolean(snapshot?.showingBoard),
        },
        { id: inspectableSingleId, count: inspectableSingleId ? 1 : nextIds.length, mode, user },
      );
      setInspectorVisibility({ showingBoard: next.showingBoard, open: next.open });
    }
  }

  const handleUnbridgedEditAttempt = useCallback((/** @type {string} */ targetBoardId, trigger = 'edit') => {
    if (!capabilities.canEditCanvas) return;
    const targetBoard = model.boards.get(targetBoardId);
    if (!targetBoard) return;
    const prompt = buildDirectConnectPrompt(targetBoard, runtimeServices, trigger);
    if (!prompt) return;
    setDirectPrompt((/** @type {any} */ prev) => resolveDirectPromptNext({
      prevPrompt: prev,
      nextPrompt: prompt,
      boardId: targetBoardId,
    }));
  }, [capabilities.canEditCanvas, model.boards, runtimeServices]);

  const handleConnectDirectBoard = useCallback(async (/** @type {any} */ prompt) => {
    if (!prompt?.boardId || !prompt?.origin) return;
    setDirectPrompt((/** @type {any} */ prev) => (prev && prev.boardId === prompt.boardId ? { ...prev, busy: true } : prev));
    try {
      const result = await connectBoardProxy(/** @type {any} */ ({
        boardId: prompt.boardId,
        origin: prompt.origin,
      }));
      if (!result?.ok) {
        setDirectPrompt((/** @type {any} */ prev) => (prev && prev.boardId === prompt.boardId ? { ...prev, busy: false } : prev));
        showTransientStatus(result?.message || result?.error || '接入画布代理失败，请检查本机服务后重试', 0);
        return;
      }
      const proxyOrigin = result.service?.proxyOrigin;
      const needsCspReload = !proxyOrigin || !initialCspFrameOrigins.has(proxyOrigin);
      if (needsCspReload) {
        saveConnectProxyResume(sessionStorage, data.scope, /** @type {any} */ ({
          boardId: prompt.boardId,
          mode: 'edit',
        }));
        cameraSession.flush();
        window.location.reload();
        return;
      }
      await refreshData?.();
      setDirectPrompt(null);
      setSelectedIds(selectSingleBoard(prompt.boardId));
      setMode('edit');
      setInspectorVisibility({ showingBoard: false, open: false });
    } catch {
      setDirectPrompt((/** @type {any} */ prev) => (prev && prev.boardId === prompt.boardId ? { ...prev, busy: false } : prev));
      showTransientStatus('接入画布代理失败，请检查画板服务连接', 0);
    }
  }, [cameraSession, data.scope, initialCspFrameOrigins, refreshData, sessionStorage, setInspectorVisibility, showTransientStatus]);

  const directPromptToast = useMemo(() => (
    directPrompt
      ? directPromptToToast(directPrompt, {
          onConnect: handleConnectDirectBoard,
          onClose: () => setDirectPrompt(null),
        })
      : null
  ), [directPrompt, handleConnectDirectBoard]);

  /**
   * @param {any} history
   * @param {string[] | null} [explicitBoardIds]
   */
  async function handleDeleteSelectedBoards(history, explicitBoardIds = null) {
    if (!capabilities.canEditCanvas) return;
    if (history?.pending) return;
    if (Array.isArray(explicitBoardIds) && explicitBoardIds.length) {
      const targetBoardIds = [...new Set(explicitBoardIds)].filter(id => model.boards.has(id));
      if (!targetBoardIds.length) return;
      const result = await history.removeBatch(targetBoardIds);
      if (!result?.ok) {
        if (result) history.report(result);
        return;
      }
      handleSelectBoard(null, true);
      return;
    }
    const sectionIds = selectedList.filter(id => model.sections?.has(id));
    const elementIds = selectedList.filter(id => model.elements?.has(id));
    const boardIds = selectedList.filter(id => model.boards.has(id));
    if (sectionIds.length === 1 && !boardIds.length && !elementIds.length) {
      const result = await history.deleteGroup(sectionIds[0]);
      if (result?.ok) handleSelectBoard(null, true);
      else if (result) history.report(result);
      return;
    }
    if (sectionIds.length >= 1) {
      const result = await history.deleteTopLevel(sectionIds, boardIds, elementIds);
      if (result?.ok) handleSelectBoard(null, true);
      else if (result) history.report(result);
      return;
    }
    if (!elementIds.length && !boardIds.length) return;
    let result;
    if (elementIds.length && boardIds.length) {
      result = await history.deleteMixed(boardIds, elementIds);
    } else if (elementIds.length) {
      result = await history.deleteElements(elementIds);
    } else {
      result = await history.removeBatch(boardIds);
    }
    if (!result?.ok) {
      if (result) history.report(result);
      return;
    }
    handleSelectBoard(null, true);
  }

  useEffect(() => {
    if (!directPrompt) return;
    const frame = bridges.get(directPrompt.boardId);
    if (shouldClearDirectPrompt({
      directPrompt,
      boards: model.boards,
      sceneBoards: scene.boards,
      runtimeServices,
      frameReady: frame?.ready,
    })) {
      setDirectPrompt(null);
    }
  }, [directPrompt, model.boards, scene.boards, runtimeServices, bridges]);

  return {
    selectedIds,
    setSelectedIds,
    selectedList,
    selectedBoardIds,
    selectedSection,
    selected,
    board,
    sectionItem,
    floatingTarget,
    mode,
    boardFocus,
    setBoardFocus,
    selectBoard,
    clearMultiSelection,
    changeMode,
    handlePickElement,
    handleSelectBoard,
    handleUnbridgedEditAttempt,
    handleRestoreProperty,
    handleDeleteSelectedBoards,
    directPromptToast,
  };
}
