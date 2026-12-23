import { useEffect, useReducer, useRef, useState } from 'react';
import { BRIDGE_PAGE_TYPES } from '@miyoo/schema/bridge-messages';
import { subscribeAllBridgeInspections } from '../board/board-bridge';
import { percent, pixel, useResizable } from '../ui/controls';
import { createPositionTransition } from '../ui/motion';
import { inspectorPinKey } from './floating-panel';
import {
  closeInspectorState,
  initialInspectorState,
  inspectBoardInspectorState,
  togglePinInspectorState,
} from './inspector-state.mjs';
import {
  dispatchBridgeShortcut,
  resolveCanvasRestoreTarget,
  resolveEscapeInspectorPlan,
  resolveOverlayVisibilityAction,
  resolveScenePanelToggle,
} from './panel-toggles-model.mjs';
import { initialWorkspaceVisibility, workspaceVisibility } from './workspace-visibility.mjs';

const matchDrawerLayout = '(max-width: 600px), (pointer: coarse) and (hover: none), (any-pointer: coarse) and (any-hover: none)';
const scenePanelExpandedKey = 'miyoo-scene-panel-expanded';
const sidebarWidths = {
  scene: { defaultSize: 240, minSize: 200, maxSize: 360 },
  inspector: { defaultSize: 280, minSize: 240, maxSize: percent(100, { max: pixel(400) }) },
};

function useMediaQuery(query) {
  const [matches, setMatches] = useState(() => matchMedia(query).matches);
  useEffect(() => {
    const media = matchMedia(query);
    const update = () => setMatches(media.matches);
    media.addEventListener('change', update);
    update();
    return () => media.removeEventListener('change', update);
  }, [query]);
  return matches;
}

function readScenePanelExpanded(storage) {
  try {
    const raw = storage?.getItem(scenePanelExpandedKey);
    return raw === null ? true : raw === 'true';
  } catch {
    return true;
  }
}

/**
 * 画板工作区「面板开关与快捷键」状态领域 hook：管理侧栏、浮层、检查器钉住/显隐与页面内快捷键。
 */
export function usePanelToggles({
  storage,
  resumeEdit,
  hasInitialBoard,
  bridges,
  canvasActive,
}) {
  const [{ overlays }, dispatchVisibility] = useReducer(workspaceVisibility, initialWorkspaceVisibility);
  const [scenesExpanded, setScenesExpandedState] = useState(() => readScenePanelExpanded(storage));
  const desktopScenesOpen = scenesExpanded && overlays;
  const [navigation, setNavigation] = useState(false);
  const [temporaryScenes, setTemporaryScenes] = useState(false);
  const [helpOpen, setHelpOpen] = useState(false);
  const [floatingHidden, setFloatingHidden] = useState(false);
  const [titleFocusRequest, setTitleFocusRequest] = useState(null);
  const [inspectorPinned, setInspectorPinned] = useState(() => {
    try { return storage?.getItem(inspectorPinKey) === 'true'; } catch { return false; }
  });
  const [inspectorOpen, setInspectorOpen] = useState(() => (
    resumeEdit ? true : initialInspectorState({ pinned: inspectorPinned, hasBoard: hasInitialBoard }).open
  ));
  const [showingBoard, setShowingBoard] = useState(() => (
    resumeEdit ? false : initialInspectorState({ pinned: inspectorPinned, hasBoard: hasInitialBoard }).showingBoard
  ));
  const inspectorRef = useRef(null);
  const [inspectorMotion] = useState(createPositionTransition);
  const drawerLayout = useMediaQuery(matchDrawerLayout);
  const scenePanel = useResizable({ ...sidebarWidths.scene, autoSaveId: 'miyoo-canvas-scene-panel' });
  const editorPanel = useResizable({ ...sidebarWidths.inspector, autoSaveId: 'miyoo-canvas-editor-panel' });
  const actionsRef = useRef({});

  function setSceneExpanded(next) {
    setScenesExpandedState(next);
    try { storage?.setItem(scenePanelExpandedKey, String(next)); } catch { /* 本机存储不可写时沿用会话状态。 */ }
  }

  function toggleInspectorPin() {
    inspectorMotion.snapshot(inspectorRef.current);
    const next = togglePinInspectorState({ pinned: inspectorPinned, open: inspectorOpen, showingBoard });
    setInspectorPinned(next.pinned);
    try { storage?.setItem(inspectorPinKey, String(next.pinned)); } catch { /* 本机存储不可写时沿用会话状态。 */ }
  }

  function toggleScenePanel() {
    const plan = resolveScenePanelToggle({
      drawerLayout,
      overlays,
      temporaryScenes,
      scenesExpanded,
    });
    if (plan.kind === 'drawer') {
      setInspectorOpen(false);
      setNavigation(open => !open);
      return;
    }
    setTemporaryScenes(false);
    if (plan.kind === 'desktop-show-workspace') {
      dispatchVisibility('show-workspace');
      setSceneExpanded(plan.nextExpanded);
      return;
    }
    setSceneExpanded(plan.nextExpanded);
  }

  function togglePanels() {
    if (drawerLayout) return toggleScenePanel();
    setTemporaryScenes(false);
    dispatchVisibility(resolveOverlayVisibilityAction({ temporaryScenes, drawerLayout: false }));
  }

  function toggleOverlays() {
    if (!drawerLayout) setTemporaryScenes(false);
    dispatchVisibility(resolveOverlayVisibilityAction({ temporaryScenes, drawerLayout }));
  }

  function closeInspector() {
    const next = closeInspectorState();
    setInspectorOpen(next.open);
    setShowingBoard(next.showingBoard);
    setTitleFocusRequest(null);
    if (inspectorPinned) {
      setInspectorPinned(next.pinned);
      try { storage?.setItem(inspectorPinKey, 'false'); } catch { /* 本机存储不可写时沿用会话状态。 */ }
    }
    document.querySelector('.canvas-plane')?.focus({ preventScroll: true });
  }

  function inspectBoard(id, { keepOpen = false, focusTitle = false } = {}) {
    const { mode, selected, selectBoard, changeMode, styles } = actionsRef.current;
    if (mode === 'comment') changeMode('preview');
    else if (focusTitle && mode === 'edit' && styles?.element) styles.dismissSelection();
    if (id !== selected) selectBoard(id);
    const next = inspectBoardInspectorState(
      { pinned: inspectorPinned, open: inspectorOpen && showingBoard, showingBoard },
      { id, prevSelected: selected, keepOpen },
    );
    setShowingBoard(next.showingBoard);
    setInspectorOpen(next.open);
    if (focusTitle && next.open) setTitleFocusRequest(prev => ({ id, seq: (prev?.seq ?? 0) + 1 }));
    else setTitleFocusRequest(null);
  }

  function escapeInspector() {
    const {
      changeSheet,
      clearSelectedChangeItem,
      mode,
      selectedListLength,
      clearMultiSelection,
      selectBoard,
      changeMode,
    } = actionsRef.current;
    const plan = resolveEscapeInspectorPlan({
      changeSheetOpen: changeSheet?.open,
      mode,
      selectedCount: selectedListLength,
      inspectorOpen,
    });
    if (plan.action === 'close-change-sheet') {
      clearSelectedChangeItem?.();
      changeSheet.setOpen(false);
      return true;
    }
    if (plan.action === 'clear-multi-selection') {
      clearMultiSelection?.();
      setShowingBoard(false);
      setInspectorOpen(false);
      return true;
    }
    if (plan.action === 'close-inspector') {
      closeInspector();
      return true;
    }
    if (plan.action === 'exit-non-preview-mode') {
      if (plan.clearBoard) selectBoard?.(null);
      changeMode?.('preview');
      return true;
    }
    return false;
  }

  function restoreCanvas(redo) {
    const { canvasHistory, history, boardMoves, styles, mode } = actionsRef.current;
    if (canvasHistory) {
      void canvasHistory.restore(Boolean(redo));
      return true;
    }
    const order = redo ? 'redoOrder' : 'undoOrder';
    const target = resolveCanvasRestoreTarget({
      historyPending: history.pending,
      boardMovesPending: boardMoves.pending,
      stylePending: styles.pending,
      boardMovesOrder: boardMoves[order],
      historyOrder: history[order],
      styleOrder: styles[order],
      hasStyleElement: Boolean(styles.element),
      mode,
    });
    if (target === 'busy') return true;
    if (target === 'styles') return styles.restore(redo);
    if (target === 'boardMoves') return boardMoves.restore(redo);
    return history.restore(redo);
  }

  const frameShortcut = useRef(null);
  frameShortcut.current = function runShortcut(key, redo) {
    const { mode, clearSelectedChangeItem, styles, review, changeMode } = actionsRef.current;
    return dispatchBridgeShortcut(key, redo, {
      canvasActive,
      mode,
      togglePanels,
      restoreCanvas,
      dismissExpanded: () => clearSelectedChangeItem?.() || review.voice?.handleEscape?.() || styles.dismissSelection() || review.dismissExpanded(),
      escapeInspector,
      changeMode,
    });
  };
  useEffect(() => {
    if (!canvasActive) return;
    return subscribeAllBridgeInspections(bridges, (_boardId, _frame, message) => {
      if (message.type === BRIDGE_PAGE_TYPES.SHORTCUT) frameShortcut.current(message.key, message.redo);
    });
  }, [bridges, canvasActive]);

  const openHelp = () => setHelpOpen(true);

  return {
    overlays,
    scenesExpanded,
    desktopScenesOpen,
    navigation,
    setNavigation,
    temporaryScenes,
    setTemporaryScenes,
    helpOpen,
    setHelpOpen,
    openHelp,
    floatingHidden,
    setFloatingHidden,
    titleFocusRequest,
    inspectorPinned,
    setInspectorPinned,
    inspectorOpen,
    setInspectorOpen,
    showingBoard,
    setShowingBoard,
    inspectorRef,
    inspectorMotion,
    drawerLayout,
    scenePanel,
    editorPanel,
    toggleInspectorPin,
    toggleScenePanel,
    togglePanels,
    toggleOverlays,
    closeInspector,
    inspectBoard,
    escapeInspector,
    restoreCanvas,
    bindPanelActions(actions) {
      actionsRef.current = actions;
    },
  };
}
