import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { BRIDGE_COMMANDS } from '@miyoo/schema/bridge-messages';
import { groupBounds, selectSingleBoard } from '../canvas/board-selection.mjs';
import {
  buildDirectConnectPrompt,
  connectBoardProxy,
  directPromptToToast,
  saveConnectProxyResume,
} from '../board/direct-board-connect.mjs';
import { composingEvent, editingEvent } from '../review/review-tools';
import { selectBoardInspectorState } from './inspector-state.mjs';
import {
  collectCspFrameOrigins,
  resolveDirectPromptNext,
  resolveNextSelectedBoardIds,
  shouldClearDirectPrompt,
} from './selection-mode-model.mjs';

/**
 * 画板工作区「选中与模式」状态领域 hook：管理画板多选、交互模式、直连代理提示与批量删除。
 */
export function useSelectionMode({
  data,
  model,
  scene,
  firstBoard,
  resumeBoardId,
  resumeEdit,
  bridges,
  cameraSession,
  refreshData,
  sessionStorage,
  canvasActive,
  showTransientStatus,
}) {
  const [selectedIds, setSelectedIds] = useState(() => selectSingleBoard(resumeBoardId ?? firstBoard(scene)));
  const selectedList = useMemo(() => selectedIds.filter(id => model.boards.has(id)), [selectedIds, model.boards]);
  const selected = selectedList.length === 1 ? selectedList[0] : null;
  const [mode, setMode] = useState(() => (resumeEdit ? 'edit' : 'preview'));
  const [boardFocus, setBoardFocus] = useState(null);
  const [directPrompt, setDirectPrompt] = useState(null);
  const runtimeServices = useMemo(
    () => new Map((data.runtime?.services ?? []).map(service => [service.id, service])),
    [data.runtime?.services],
  );
  const [initialCspFrameOrigins] = useState(() => collectCspFrameOrigins(data.runtime?.services));
  const actionsRef = useRef({});

  const selectBoard = useCallback(id => {
    setSelectedIds(resolveNextSelectedBoardIds(id));
    setBoardFocus(null);
  }, []);

  const clearMultiSelection = useCallback(() => {
    setSelectedIds([]);
    setBoardFocus(null);
  }, []);

  const board = selected ? model.boards.get(selected) : null;
  const floatingTarget = useMemo(() => {
    if (selectedList.length >= 2) {
      const boards = selectedList.map(id => model.boards.get(id)).filter(Boolean);
      return groupBounds(boards);
    }
    return board;
  }, [selectedList, model.boards, board]);

  const handleRestoreProperty = useCallback((restoredIds, entry, redo) => {
    if (entry?.kind !== 'deleteScenes') return;
    const { inspectorPinned, inspectorOpen, showingBoard, setInspectorOpen, setShowingBoard } = actionsRef.current;
    setSelectedIds(restoredIds);
    setBoardFocus(null);
    if (mode === 'preview') {
      const next = selectBoardInspectorState(
        { pinned: inspectorPinned, open: inspectorOpen, showingBoard },
        { id: restoredIds.length === 1 ? restoredIds[0] : null, count: restoredIds.length, mode, user: true },
      );
      setShowingBoard?.(next.showingBoard);
      setInspectorOpen?.(next.open);
    }
    if (redo && !restoredIds.length) {
      setShowingBoard?.(false);
      setInspectorOpen?.(false);
    }
  }, [mode]);

  function handlePickElement({ boardId: pickedBoardId, enterEdit } = {}) {
    const { review, setShowingBoard, setInspectorOpen } = actionsRef.current;
    if (pickedBoardId && pickedBoardId !== selected) {
      if (selected) bridges.get(selected)?.request?.(BRIDGE_COMMANDS.CLEAR_SELECTION).catch(() => {});
      selectBoard(pickedBoardId);
    }
    if (enterEdit || mode !== 'edit') {
      review?.leave();
      setShowingBoard?.(false);
      setMode('edit');
    }
    setInspectorOpen?.(true);
  }

  function changeMode(next) {
    const { review, styles, drawerLayout, setShowingBoard, setInspectorOpen } = actionsRef.current;
    if (next !== mode) {
      review?.leave();
      styles?.dismissSelection();
    }
    if (next === 'edit') {
      setShowingBoard?.(false);
      setInspectorOpen?.(!drawerLayout || !styles?.frame?.ready);
      const editPrompt = board ? buildDirectConnectPrompt(board, runtimeServices, 'edit') : null;
      setDirectPrompt(prev => resolveDirectPromptNext({
        prevPrompt: prev,
        nextPrompt: editPrompt,
        boardId: board?.id,
      }));
    } else {
      setShowingBoard?.(false);
      setInspectorOpen?.(false);
      setDirectPrompt(null);
    }
    setMode(next);
  }

  function handleSelectBoard(nextOrId, user = true, options = {}) {
    const {
      styles,
      inspectorPinned,
      inspectorOpen,
      showingBoard,
      setShowingBoard,
      setInspectorOpen,
    } = actionsRef.current;
    if (!nextOrId && styles?.dismissSelection() && mode === 'edit') return;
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
      setDirectPrompt(prev => resolveDirectPromptNext({
        prevPrompt: prev,
        nextPrompt,
        boardId: singleId,
      }));
    } else if (singleId !== directPrompt?.boardId) {
      setDirectPrompt(null);
    }
    if (mode === 'preview') {
      const next = selectBoardInspectorState(
        { pinned: inspectorPinned, open: inspectorOpen, showingBoard },
        { id: singleId, count: nextIds.length, mode, user },
      );
      setShowingBoard?.(next.showingBoard);
      setInspectorOpen?.(next.open);
    }
  }

  const handleUnbridgedEditAttempt = useCallback((targetBoardId, trigger = 'edit') => {
    const targetBoard = model.boards.get(targetBoardId);
    if (!targetBoard) return;
    const prompt = buildDirectConnectPrompt(targetBoard, runtimeServices, trigger);
    if (!prompt) return;
    setDirectPrompt(prev => resolveDirectPromptNext({
      prevPrompt: prev,
      nextPrompt: prompt,
      boardId: targetBoardId,
    }));
  }, [model.boards, runtimeServices]);

  const handleConnectDirectBoard = useCallback(async prompt => {
    if (!prompt?.boardId || !prompt?.origin) return;
    setDirectPrompt(prev => (prev && prev.boardId === prompt.boardId ? { ...prev, busy: true } : prev));
    try {
      const result = await connectBoardProxy({
        boardId: prompt.boardId,
        origin: prompt.origin,
      });
      if (!result?.ok) {
        setDirectPrompt(prev => (prev && prev.boardId === prompt.boardId ? { ...prev, busy: false } : prev));
        showTransientStatus(result?.message || result?.error || '接入画布代理失败，请检查本机服务后重试', 4000);
        return;
      }
      const proxyOrigin = result.service?.proxyOrigin;
      const needsCspReload = !proxyOrigin || !initialCspFrameOrigins.has(proxyOrigin);
      if (needsCspReload) {
        saveConnectProxyResume(sessionStorage, data.scope, {
          boardId: prompt.boardId,
          mode: 'edit',
        });
        cameraSession.flush();
        window.location.reload();
        return;
      }
      await refreshData?.();
      setDirectPrompt(null);
      setSelectedIds(selectSingleBoard(prompt.boardId));
      actionsRef.current.setShowingBoard?.(false);
      setMode('edit');
      actionsRef.current.setInspectorOpen?.(true);
    } catch {
      setDirectPrompt(prev => (prev && prev.boardId === prompt.boardId ? { ...prev, busy: false } : prev));
      showTransientStatus('接入画布代理失败，请检查画板服务连接', 4000);
    }
  }, [cameraSession, data.scope, initialCspFrameOrigins, refreshData, sessionStorage, showTransientStatus]);

  const directPromptToast = useMemo(() => (
    directPrompt
      ? directPromptToToast(directPrompt, {
          onConnect: handleConnectDirectBoard,
          onClose: () => setDirectPrompt(null),
        })
      : null
  ), [directPrompt, handleConnectDirectBoard]);

  async function handleDeleteSelectedBoards() {
    const { history } = actionsRef.current;
    if (selectedList.length < 2 || history?.pending) return;
    const result = await history.removeBatch(selectedList);
    if (result?.ok) handleSelectBoard(null, true);
    else if (result) history.report(result);
  }

  useEffect(() => {
    if (!canvasActive || mode !== 'preview') return;
    const role = ':is([role="menu"],[role="dialog"],[role="listbox"])';
    function onKeydown(event) {
      if (event.defaultPrevented || composingEvent(event) || event.repeat) return;
      if (event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return;
      if (event.key.toLowerCase() !== 'v') return;
      if (actionsRef.current.helpOpen || editingEvent(event)) return;
      if (document.querySelector('dialog[open], [popover]:popover-open' + role + ', [popover]:popover-open ' + role)) return;
      if (!board) return;
      const prompt = buildDirectConnectPrompt(board, runtimeServices, 'v-key');
      if (!prompt) return;
      event.preventDefault();
      setDirectPrompt(prev => resolveDirectPromptNext({
        prevPrompt: prev,
        nextPrompt: prompt,
        boardId: board.id,
      }));
    }
    window.addEventListener('keydown', onKeydown);
    return () => window.removeEventListener('keydown', onKeydown);
  }, [board, canvasActive, mode, runtimeServices]);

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
    selected,
    board,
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
    bindSelectionActions(actions) {
      actionsRef.current = actions;
    },
  };
}
