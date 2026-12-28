import { useEffect, useReducer, useRef, useState } from 'react';
import { BRIDGE_PAGE_TYPES } from '@miyoo/schema/bridge-messages';
import { subscribeAllBridgeInspections } from '../board/board-bridge';
import { percent, pixel, useResizable } from '../ui/controls';
import { createPositionTransition } from '../ui/motion';
import { inspectorPinKey } from './floating-panel.jsx';
import {
  closeInspectorState,
  initialInspectorState,
  inspectBoardInspectorState,
  readInspectorPinned,
  togglePinInspectorState,
} from './inspector-state.mjs';
import {
  dispatchBridgeShortcut,
  resolveEscapeInspectorPlan,
  resolveOverlayVisibilityAction,
  resolveScenePanelToggle,
} from './panel-toggles-model.mjs';
import { WORKSPACE_COMMANDS } from './workspace-store.mjs';
import { initialWorkspaceVisibility, workspaceVisibility } from './workspace-visibility.mjs';

const matchDrawerLayout = '(max-width: 600px), (pointer: coarse) and (hover: none), (any-pointer: coarse) and (any-hover: none)';
const scenePanelExpandedKey = 'miyoo-scene-panel-expanded';
const sidebarWidths = {
  scene: { defaultSize: 240, minSize: 200, maxSize: 360 },
  inspector: { defaultSize: 280, minSize: 240, maxSize: percent(100, { max: pixel(400) }) },
};

/** @param {string} query */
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

/** @param {Storage | null | undefined} storage */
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
 * @param {{
 *   storage: Storage | null | undefined,
 *   resumeEdit: boolean,
 *   hasInitialBoard: boolean,
 *   bridges: any,
 *   canvasActive: boolean,
 *   workspaceStore?: import('../lib/create-store.mjs').ExternalStore<import('./workspace-store.mjs').WorkspaceStoreState> | null,
 *   commandBus?: import('../lib/command-bus.mjs').CommandBus | null,
 * }} params
 */
export function usePanelToggles({
  storage,
  resumeEdit,
  hasInitialBoard,
  bridges,
  canvasActive,
  workspaceStore = null,
  commandBus = null,
}) {
  const [{ overlays }, dispatchVisibility] = useReducer(workspaceVisibility, initialWorkspaceVisibility);
  const [scenesExpanded, setScenesExpandedState] = useState(() => readScenePanelExpanded(storage));
  const desktopScenesOpen = scenesExpanded && overlays;
  const [navigation, setNavigation] = useState(false);
  const [temporaryScenes, setTemporaryScenes] = useState(false);
  const [helpOpen, setHelpOpen] = useState(false);
  const [floatingHidden, setFloatingHidden] = useState(false);
  /** @type {[{ id: string, seq: number } | null, import('react').Dispatch<import('react').SetStateAction<{ id: string, seq: number } | null>>]} */
  const [titleFocusRequest, setTitleFocusRequest] = useState(null);
  const [inspectorPinned, setInspectorPinned] = useState(() => readInspectorPinned(storage, inspectorPinKey));
  const [inspectorOpen, setInspectorOpen] = useState(() => (
    resumeEdit ? true : initialInspectorState({ pinned: inspectorPinned, hasBoard: hasInitialBoard }).open
  ));
  const [showingBoard, setShowingBoard] = useState(() => (
    resumeEdit ? false : initialInspectorState({ pinned: inspectorPinned, hasBoard: hasInitialBoard }).showingBoard
  ));
  /** @type {import('react').MutableRefObject<HTMLElement | null>} */
  const inspectorRef = useRef(null);
  const [inspectorMotion] = useState(createPositionTransition);
  const drawerLayout = useMediaQuery(matchDrawerLayout);
  const scenePanel = useResizable({ ...sidebarWidths.scene, autoSaveId: 'miyoo-canvas-scene-panel' });
  const editorPanel = useResizable({ ...sidebarWidths.inspector, autoSaveId: 'miyoo-canvas-editor-panel' });

  /** @param {boolean} next */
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
    if (commandBus?.dispatch(WORKSPACE_COMMANDS.TOGGLE_CANVAS_FULLSCREEN)) {
      return true;
    }
    setTemporaryScenes(false);
    dispatchVisibility(resolveOverlayVisibilityAction({ temporaryScenes, drawerLayout: false }));
    return true;
  }

  function toggleOverlays() {
    if (!drawerLayout) setTemporaryScenes(false);
    dispatchVisibility(resolveOverlayVisibilityAction({ temporaryScenes, drawerLayout }));
  }

  function closeInspector() {
    const next = closeInspectorState({ pinned: inspectorPinned, open: inspectorOpen, showingBoard });
    setInspectorPinned(next.pinned);
    setInspectorOpen(next.open);
    setShowingBoard(next.showingBoard);
    setTitleFocusRequest(null);
    /** @type {HTMLElement | null} */ (document.querySelector('.canvas-plane'))?.focus({ preventScroll: true });
  }

  /**
   * @param {string} id
   * @param {{ keepOpen?: boolean, focusTitle?: boolean }} [options]
   */
  function inspectBoard(id, { keepOpen = false, focusTitle = false } = {}) {
    const state = workspaceStore?.getState();
    const mode = state?.mode ?? 'preview';
    const selected = state?.selected ?? null;
    if (mode === 'comment') commandBus?.dispatch(WORKSPACE_COMMANDS.CHANGE_MODE, 'preview');
    else if (focusTitle && mode === 'edit' && state?.hasStyleElement) {
      commandBus?.dispatch(WORKSPACE_COMMANDS.DISMISS_STYLE_SELECTION);
    }
    if (id !== selected) commandBus?.dispatch(WORKSPACE_COMMANDS.SELECT_BOARD, id);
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
    const state = workspaceStore?.getState();
    const plan = resolveEscapeInspectorPlan({
      changeSheetOpen: Boolean(state?.changeSheetOpen),
      mode: state?.mode ?? 'preview',
      selectedCount: state?.selectedListLength ?? 0,
      inspectorOpen,
    });
    if (plan.action === 'close-change-sheet') {
      commandBus?.dispatch(WORKSPACE_COMMANDS.CLEAR_SELECTED_CHANGE_ITEM);
      commandBus?.dispatch(WORKSPACE_COMMANDS.CLOSE_CHANGE_SHEET);
      return true;
    }
    if (plan.action === 'clear-multi-selection') {
      commandBus?.dispatch(WORKSPACE_COMMANDS.CLEAR_MULTI_SELECTION);
      setShowingBoard(false);
      setInspectorOpen(false);
      return true;
    }
    if (plan.action === 'close-inspector') {
      closeInspector();
      return true;
    }
    if (plan.action === 'exit-non-preview-mode') {
      if (plan.clearBoard) commandBus?.dispatch(WORKSPACE_COMMANDS.SELECT_BOARD, null);
      commandBus?.dispatch(WORKSPACE_COMMANDS.CHANGE_MODE, 'preview');
      return true;
    }
    return false;
  }

  /** @param {boolean} [redo] */
  function restoreCanvas(redo) {
    return Boolean(commandBus?.dispatch(WORKSPACE_COMMANDS.RESTORE_CANVAS, { redo: Boolean(redo) }));
  }

  /** @type {import('react').MutableRefObject<((key: string, redo?: boolean) => any) | null>} */
  const frameShortcut = useRef(null);
  frameShortcut.current = function runShortcut(key, redo) {
    const state = workspaceStore?.getState();
    return dispatchBridgeShortcut(key, redo, {
      canvasActive,
      mode: state?.mode ?? 'preview',
      togglePanels,
      restoreCanvas,
      dismissExpanded: () => Boolean(commandBus?.dispatch(WORKSPACE_COMMANDS.ESCAPE_DISMISS_EXPANDED)),
      escapeInspector,
      changeMode: (/** @type {string} */ next) => {
        commandBus?.dispatch(WORKSPACE_COMMANDS.CHANGE_MODE, next);
      },
    });
  };
  useEffect(() => {
    if (!canvasActive) return undefined;
    return subscribeAllBridgeInspections(bridges, (/** @type {any} */ _boardId, /** @type {any} */ _frame, /** @type {any} */ message) => {
      if (message.type === BRIDGE_PAGE_TYPES.SHORTCUT) frameShortcut.current?.(message.key, message.redo);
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
  };
}
