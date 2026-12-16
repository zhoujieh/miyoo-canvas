import React, { useCallback, useEffect, useMemo, useReducer, useRef, useState, useSyncExternalStore } from 'react';
import { BRIDGE_COMMANDS, BRIDGE_PAGE_TYPES } from '@miyoo/schema/bridge-messages';
import { createRoot } from 'react-dom/client';
import { Center, Drawer, HStack, LayoutPanel, ResizeHandle, SegmentedControl, SegmentedControlItem, Text, Theme, VStack, neutralTheme, percent, pixel, useResizable } from './ui/controls';
import { Canvas } from './canvas/canvas';
import { subscribeAllBridgeInspections, useBoardBridges } from './board/board-bridge';
import { useBoardMoves, useCanvasData } from './canvas/canvas-data';
import { mergeConnectedAndPresence, resolveDispatchTargetAgent, selectChangeSheetTarget } from './agents/agent-target.mjs';
import { useCanvasReview, waitForFrame } from './review/canvas-review';
import { BoardProperties, usePropertyHistory } from './board/board-properties';
import { BatchBoardProperties } from './board/batch-board-properties';
import {
  groupBounds,
  normalizeSelection,
  selectSingleBoard,
  toggleBoardSelection,
} from './canvas/board-selection.mjs';
import { ShortcutGuide, composingEvent, editingEvent, useReviewShortcuts } from './review/review-tools';
import {
  buildDirectConnectPrompt,
  classifyUnbridgedDirectBoard,
  connectBoardProxy,
  consumeConnectProxyResume,
  directPromptToToast,
  saveConnectProxyResume,
} from './board/direct-board-connect.mjs';
import { createCameraSession } from './canvas/camera-session.mjs';
import { inspectorPinKey, useFloatingPanel } from './workspace/floating-panel';
import {
  closeInspectorState,
  initialInspectorState,
  inspectBoardInspectorState,
  selectBoardInspectorState,
  togglePinInspectorState,
} from './workspace/inspector-state.mjs';
import { measureViewport } from './workspace/viewport-insets.mjs';
import { InspectorPanel } from './inspector/inspector-panel';
import { createSceneModel, overviewId } from './workspace/scene-model.mjs';
import { Scenes, useSceneOrder } from './workspace/scene-nav';
import { ScenePanelHeader, WorkspaceHeader, sceneFromAddress } from './workspace/workspace-header';
import { GlobalSettingsMenu } from './workspace/global-settings-menu';
import { StatusBar } from './workspace/status-bar';
import { themeStore } from './workspace/theme.mjs';
import { preferencesStore } from './workspace/preferences.mjs';
import { RightDock, WorkspaceSlot, workspaceSlots } from './workspace/workspace-slots';
import { TabRegistry, WorkspaceTabPanels, WorkspaceTabs, useWorkspaceTabs } from './workspace/workspace-tabs';
import { canvasTabId } from './workspace/workspace-registry.mjs';
import { DraftRefresh, StyleInspector } from './inspector/style-inspector';
import { buildRefreshAcceptanceSnapshot, sameStyleRoute, selectDeliverableItems, styleItemOnOtherPage } from './inspector/change-sheet-model.mjs';
import { ChangeSheetTriggerPill, UnifiedChangeSheet } from './inspector/unified-change-sheet';
import { createDebouncedSceneRefresher, createDoneSceneTracker, useChangeSheet } from './inspector/use-change-sheet';
import { mountedFrames } from './inspector/draft-playback.mjs';
import { useStyleDrafts } from './inspector/style-drafts';
import { PanelShell, PanelClose, ToolButton } from './ui';
import { Glyph } from './ui/icons';
import { createPositionTransition, Presence, useSelectionMarker } from './ui/motion';
import { initialWorkspaceVisibility, workspaceVisibility } from './workspace/workspace-visibility.mjs';
import { projectSlugFromLocation } from './canvas/project-path.mjs';
import { ProjectListPage } from './workspace/project-list';
import './tokens.css';
import './workspace.css';
import './ui/shell.css';

const matchDrawerLayout = '(max-width: 600px), (pointer: coarse) and (hover: none), (any-pointer: coarse) and (any-hover: none)';
const ACTIVE_AGENT_ACTIONS = new Set(['thinking', 'editing', 'generating', 'queued']);
const defaultPreferences = { a11y: false, fontSize: 'standard' };
const subscribePreferences = listener => (preferencesStore ? preferencesStore.subscribe(listener) : () => {});
const getPreferencesSnapshot = () => (preferencesStore ? preferencesStore.getSnapshot() : defaultPreferences);
const getPreferencesServerSnapshot = () => defaultPreferences;
const sidebarWidths = {
  scene: { defaultSize: 240, minSize: 200, maxSize: percent(100, { max: pixel(360) }) },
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

const scenePanelExpandedKey = 'miyoo-scene-panel-expanded';

function storage() {
  try { return window.localStorage; } catch { return undefined; }
}

function sessionStorageSafe() {
  try { return window.sessionStorage; } catch { return undefined; }
}

function readScenePanelExpanded() {
  try {
    const raw = storage()?.getItem(scenePanelExpandedKey);
    return raw === null ? true : raw === 'true';
  } catch {
    return true;
  }
}

function SceneEdgeTrigger({ open, onOpen, trigger }) {
  return <button ref={trigger} type="button" className="scene-edge-trigger"
    aria-label="打开场景菜单" aria-expanded={open} aria-controls="desktop-scenes"
    onFocus={onOpen} onClick={onOpen}
    onPointerEnter={event => { if (event.pointerType === 'mouse' && event.buttons === 0) onOpen(); }}>
      <span className="scene-edge-mark" aria-hidden="true"><Glyph name="ChevronRight" size={16} /></span>
  </button>;
}

function DesktopScenePanel({ expanded, temporary, setTemporary, resizable, header, empty, current, children }) {
  const trigger = useRef(null);
  const region = useRef(null);
  useSelectionMarker(region, current);
  useEffect(() => {
    if (expanded || !temporary) return;
    function escape(event) {
      if (event.key !== 'Escape' || event.defaultPrevented || document.querySelector('dialog[open], [popover]:popover-open')) return;
      if (region.current?.contains(document.activeElement)) trigger.current?.focus();
      event.preventDefault();
      setTemporary(false);
    }
    window.addEventListener('keydown', escape, true);
    return () => window.removeEventListener('keydown', escape, true);
  }, [expanded, temporary, setTemporary]);
  const open = expanded || temporary;
  return <div ref={region} className="scene-panel-region" onPointerLeave={event => {
    if (event.pointerType === 'mouse') setTemporary(false);
  }} onBlur={event => {
    if (!event.currentTarget.contains(event.relatedTarget)) setTemporary(false);
  }}>
    {!expanded && <SceneEdgeTrigger trigger={trigger} open={open} onOpen={() => setTemporary(true)} />}
    <div id="desktop-scenes" className="desktop-panel desktop-panel--left" data-viewport-edge="left" inert={!open}
      data-compact-scene-panel="">
      <LayoutPanel padding={0} resizable={resizable} className="desktop-panel-scene-resizable">
        <PanelShell className="workspace-scene-surface" header={header} data-design-empty-state={empty || undefined}>
          {children}
        </PanelShell>
      </LayoutPanel>
      <ResizeHandle resizable={resizable} label="调整场景栏宽度"><></></ResizeHandle>
    </div>
  </div>;
}

function Workspace({ data, patchDocument, refreshData, fileError, connected, changesEventKey = 0, agents = [], connectedAgents = [], previews = [], oversizedServices = [], slots = workspaceSlots, rightDockOpen = false }) {
  const title = data.view.title ?? 'MiYoo 画布';
  const model = useMemo(() => createSceneModel(data.view, data.layout, data.devices), [data]);
  const entries = useMemo(() => model.navigation.flatMap(group => group.items), [model]);
  const [cameraSession] = useState(() => createCameraSession(data.scope, entries, storage()));
  const [connectResume] = useState(() => consumeConnectProxyResume(sessionStorageSafe(), data.scope));
  const resumeBoardId = connectResume?.boardId && model.boards.has(connectResume.boardId) ? connectResume.boardId : null;
  const resumeEdit = Boolean(resumeBoardId && connectResume?.mode === 'edit');
  const [sceneId, setSceneId] = useState(() => {
    const requested = sceneFromAddress();
    if (entries.some(entry => entry.id === requested)) return requested;
    if (resumeBoardId) {
      const savedScene = cameraSession.initialScene;
      if (savedScene && model.scene(savedScene)?.boards?.some(item => item.id === resumeBoardId)) return savedScene;
      const groupId = model.groupOf(resumeBoardId);
      if (groupId && entries.some(entry => entry.id === groupId)) return groupId;
    }
    return cameraSession.initialScene ?? model.initialGroup;
  });
  const current = entries.find(item => item.id === sceneId) ?? entries[0] ?? { id: overviewId, title: '全部场景' };
  const scene = useMemo(() => model.scene(current.id), [current, model]);
  const firstBoard = item => item.boards.some(board => board.id === data.layout?.view?.focus)
    ? data.layout.view.focus : item.boards[0]?.id;
  const [selectedIds, setSelectedIds] = useState(() => selectSingleBoard(resumeBoardId ?? firstBoard(scene)));
  const selectedList = useMemo(() => selectedIds.filter(id => model.boards.has(id)), [selectedIds, model.boards]);
  const selected = selectedList.length === 1 ? selectedList[0] : null;
  const [{ overlays }, dispatchVisibility] = useReducer(workspaceVisibility, initialWorkspaceVisibility);
  const [scenesExpanded, setScenesExpandedState] = useState(readScenePanelExpanded);
  const desktopScenesOpen = scenesExpanded && overlays;
  const [mode, setMode] = useState(() => (resumeEdit ? 'edit' : 'preview'));
  const [navigation, setNavigation] = useState(false);
  const [temporaryScenes, setTemporaryScenes] = useState(false);
  const [helpOpen, setHelpOpen] = useState(false);
  const [floatingHidden, setFloatingHidden] = useState(false);
  const [inspectorPinned, setInspectorPinned] = useState(() => {
    try { return storage()?.getItem(inspectorPinKey) === 'true'; } catch { return false; }
  });
  const [inspectorOpen, setInspectorOpen] = useState(() => (
    resumeEdit ? true : initialInspectorState({ pinned: inspectorPinned, hasBoard: Boolean(selected) }).open
  ));
  const [showingBoard, setShowingBoard] = useState(() => (
    resumeEdit ? false : initialInspectorState({ pinned: inspectorPinned, hasBoard: Boolean(selected) }).showingBoard
  ));
  const inspectorRef = useRef(null);
  const cameraControlRef = useRef(null);
  const [inspectorMotion] = useState(createPositionTransition);
  const cameraOrigin = useRef(null);
  const [boardFocus, setBoardFocus] = useState(null);
  const [statusControls, setStatusControls] = useState(null);
  const [browserStatus, setBrowserStatus] = useState('');
  const [pendingTargetPick, setPendingTargetPick] = useState(null);
  const [selectedTargetAgentId, setSelectedTargetAgentId] = useState(null);
  const [connectGuideOpen, setConnectGuideOpen] = useState(false);
  const [directPrompt, setDirectPrompt] = useState(null);
  const runtimeServices = useMemo(
    () => new Map((data.runtime?.services ?? []).map(service => [service.id, service])),
    [data.runtime?.services],
  );
  const [initialCspFrameOrigins] = useState(() => new Set(
    (data.runtime?.services ?? [])
      .filter(service => service.proxy && service.proxyOrigin)
      .map(service => service.proxyOrigin),
  ));
  const statusTimerRef = useRef(null);
  useEffect(() => () => clearTimeout(statusTimerRef.current), []);
  const showTransientStatus = useCallback((message, durationMs = 3000) => {
    clearTimeout(statusTimerRef.current);
    setBrowserStatus(message);
    if (message && durationMs > 0) {
      statusTimerRef.current = setTimeout(() => {
        setBrowserStatus(prev => (prev === message ? '' : prev));
      }, durationMs);
    }
  }, []);
  const tabs = useWorkspaceTabs(TabRegistry);
  const canvasActive = tabs.active === canvasTabId;
  const drawerLayout = useMediaQuery(matchDrawerLayout);
  const order = useSceneOrder(data.scope, storage());
  const scenePanel = useResizable(sidebarWidths.scene);
  const editorPanel = useResizable({ ...sidebarWidths.inspector, autoSaveId: 'miyoo-canvas-editor-panel' });
  const selectBoard = useCallback(id => {
    setSelectedIds(Array.isArray(id) ? normalizeSelection(id) : selectSingleBoard(id));
    setBoardFocus(null);
  }, []);
  const bridges = useBoardBridges();
  const mergedAgents = useMemo(() => mergeConnectedAndPresence(connectedAgents, agents), [connectedAgents, agents]);
  const wakeableAgents = useMemo(() => mergedAgents.filter(agent => agent.canWake), [mergedAgents]);
  const activeSelectedTargetAgentId = useMemo(() => {
    if (selectedTargetAgentId && wakeableAgents.some(agent => agent.agentId === selectedTargetAgentId)) {
      return selectedTargetAgentId;
    }
    return null;
  }, [selectedTargetAgentId, wakeableAgents]);
  useEffect(() => {
    if (selectedTargetAgentId && !wakeableAgents.some(agent => agent.agentId === selectedTargetAgentId)) {
      setSelectedTargetAgentId(null);
    }
  }, [selectedTargetAgentId, wakeableAgents]);
  useEffect(() => {
    if (mergedAgents.length > 0 && connectGuideOpen) {
      setConnectGuideOpen(false);
    }
  }, [mergedAgents.length, connectGuideOpen]);
  const changeSheet = useChangeSheet({
    projectIdHint: data.scope,
    changesEventKey,
    annotationsEtag: data.etags?.annotations,
    canvasEtag: data.etags?.canvas,
    connected,
    patchDocument,
    agents: mergedAgents,
  });
  const changeItemsByAnnotationId = useMemo(() => {
    const map = new Map();
    for (const item of changeSheet.state.items) {
      if (item.kind === 'comment' && item.annotationId) {
        map.set(item.annotationId, item);
      }
    }
    return map;
  }, [changeSheet.state.items]);
  const hasHistory = changeSheet.state.items.some(item => !item.removedFromSource)
    || Boolean(data.annotations?.items?.some(item => item.status === 'orphaned'));
  const review = useCanvasReview({
    data,
    patchDocument,
    storage: storage(),
    selectBoard,
    boards: model.boards,
    bridges,
    mode,
    selected,
    changeItemsByAnnotationId,
    onDirectDispatchComment: handleDirectDispatchComment,
    onRecallItem: id => changeSheet.recallItems([id]),
    onDismissActive: () => {
      if (changeSheet.state.selectedItemId) {
        ++locating.current;
        changeSheet.selectItem(null);
      }
    },
  });
  const handleRestoreProperty = useCallback((restoredIds, entry, redo) => {
    if (entry?.kind !== 'deleteScenes') return;
    setSelectedIds(restoredIds);
    setBoardFocus(null);
    if (mode === 'preview') {
      const next = selectBoardInspectorState(
        { pinned: inspectorPinned, open: inspectorOpen, showingBoard },
        { id: restoredIds.length === 1 ? restoredIds[0] : null, count: restoredIds.length, mode, user: true },
      );
      setShowingBoard(next.showingBoard);
      setInspectorOpen(next.open);
    }
    if (redo && !restoredIds.length) {
      setShowingBoard(false);
      setInspectorOpen(false);
    }
  }, [mode, inspectorPinned, inspectorOpen, showingBoard]);
  const history = usePropertyHistory(data, patchDocument, { onRestore: handleRestoreProperty });
  const boardMoves = useBoardMoves(data, model, patchDocument);
  const board = selected ? model.boards.get(selected) : null;
  const floatingTarget = useMemo(() => {
    if (selectedList.length >= 2) {
      const boards = selectedList.map(id => model.boards.get(id)).filter(Boolean);
      return groupBounds(boards);
    }
    return board;
  }, [selectedList, model.boards, board]);
  function handlePickElement({ boardId: pickedBoardId, enterEdit } = {}) {
    if (pickedBoardId && pickedBoardId !== selected) {
      if (selected) bridges.get(selected)?.request?.(BRIDGE_COMMANDS.CLEAR_SELECTION).catch(() => {});
      selectBoard(pickedBoardId);
    }
    if (enterEdit || mode !== 'edit') {
      review.leave();
      setShowingBoard(false);
      setMode('edit');
    }
    setInspectorOpen(true);
  }

  const styles = useStyleDrafts({
    bridges,
    board,
    locateBoard,
    mode,
    active: canvasActive,
    onPick: handlePickElement,
    onSyncDraftChange: changeSheet.syncStyleChange,
    onSyncNoteChange: changeSheet.syncStyleNote,
    onSyncClearDrafts: changeSheet.clearPendingStyleDrafts,
    sheetItems: changeSheet.state.items,
    sheetLoaded: changeSheet.loaded,
    boards: model.boards,
  });
  const hasInspector = (mode === 'edit' || mode === 'preview') && (Boolean(board) || (mode === 'preview' && selectedList.length >= 2));
  const floating = (mode === 'edit' || showingBoard) && !inspectorPinned && !drawerLayout;
  useFloatingPanel(inspectorRef, floating && inspectorOpen && canvasActive, floatingTarget,
    mode === 'edit' ? styles.anchorRect : null, inspectorMotion, setFloatingHidden, changeSheet.open);

  function toggleInspectorPin() {
    inspectorMotion.snapshot(inspectorRef.current);
    const next = togglePinInspectorState({ pinned: inspectorPinned, open: inspectorOpen, showingBoard });
    setInspectorPinned(next.pinned);
    try { storage()?.setItem(inspectorPinKey, String(next.pinned)); } catch { /* 本机存储不可写时沿用会话状态。 */ }
  }

  function changeMode(next) {
    if (next !== mode) {
      review.leave();
      styles.dismissSelection();
    }
    if (next === 'edit') {
      setShowingBoard(false);
      setInspectorOpen(!drawerLayout || !styles.frame?.ready);
      const editPrompt = board ? buildDirectConnectPrompt(board, runtimeServices, 'edit') : null;
      setDirectPrompt(prev => (prev?.boardId && prev.boardId === board?.id && prev.busy ? prev : editPrompt));
    } else {
      setShowingBoard(false);
      setInspectorOpen(false);
      setDirectPrompt(null);
    }
    setMode(next);
  }

  function setSceneExpanded(next) {
    setScenesExpandedState(next);
    try { storage()?.setItem(scenePanelExpandedKey, String(next)); } catch { /* 本机存储不可写时沿用会话状态。 */ }
  }

  function toggleScenePanel() {
    if (drawerLayout) {
      setInspectorOpen(false);
      setNavigation(open => !open);
    } else {
      setTemporaryScenes(false);
      if (!overlays) {
        dispatchVisibility('show-workspace');
        setSceneExpanded(true);
      } else {
        setSceneExpanded(temporaryScenes ? false : !scenesExpanded);
      }
    }
  }

  function togglePanels() {
    if (drawerLayout) return toggleScenePanel();
    setTemporaryScenes(false);
    dispatchVisibility(temporaryScenes ? 'hide-overlays' : 'toggle-overlays');
  }

  function toggleOverlays() {
    if (!drawerLayout) setTemporaryScenes(false);
    dispatchVisibility(temporaryScenes && !drawerLayout ? 'hide-overlays' : 'toggle-overlays');
  }

  function closeInspector() {
    const next = closeInspectorState();
    setInspectorOpen(next.open);
    setShowingBoard(next.showingBoard);
    if (inspectorPinned) {
      setInspectorPinned(next.pinned);
      try { storage()?.setItem(inspectorPinKey, 'false'); } catch { /* 本机存储不可写时沿用会话状态。 */ }
    }
    document.querySelector('.canvas-plane')?.focus({ preventScroll: true });
  }

  function clearSelectedChangeItem() {
    const selectedId = changeSheet.state.selectedItemId;
    if (!selectedId) return false;
    const selectedItem = changeSheet.state.items.find(entry => entry.id === selectedId) ?? null;
    ++locating.current;
    changeSheet.selectItem(null);
    review.leave();
    review.setRowHighlight(null);
    review.setPinHighlight(null);
    styles.dismissSelection();
    const clearSelectionCmd = BRIDGE_COMMANDS.CLEAR_SELECTION;
    if (selectedItem?.sceneId) {
      bridges.get(selectedItem.sceneId)?.request?.(clearSelectionCmd).catch(() => {});
    } else {
      for (const bridge of bridges.values()) {
        bridge?.request?.(clearSelectionCmd).catch(() => {});
      }
    }
    return true;
  }

  function escapeInspector() {
    if (changeSheet.open) {
      clearSelectedChangeItem();
      changeSheet.setOpen(false);
      return true;
    }
    if (mode === 'preview') {
      if (selectedList.length >= 2) {
        setSelectedIds([]);
        setBoardFocus(null);
        setShowingBoard(false);
        setInspectorOpen(false);
        return true;
      }
      if (!inspectorOpen) return false;
      closeInspector();
    } else {
      if (mode === 'edit') selectBoard(null);
      changeMode('preview');
    }
    return true;
  }

  function restoreCanvas(redo) {
    const order = redo ? 'redoOrder' : 'undoOrder';
    if (history.pending || boardMoves.pending) return true;
    if (boardMoves[order] === undefined) return (styles.element && mode === 'edit' ? styles : history).restore(redo);
    return (boardMoves[order] > (history[order] ?? -Infinity) ? boardMoves : history).restore(redo);
  }
  const frameShortcut = useRef(null);
  frameShortcut.current = function runShortcut(key, redo) {
    if (!canvasActive) return false;
    if (key === 'toggle-panels') return togglePanels();
    if (key === 'undo-style') return restoreCanvas(redo);
    if (key === 'escape' && (clearSelectedChangeItem() || styles.dismissSelection() || review.dismissExpanded())) return true;
    if (key === 'escape') return escapeInspector();
    if (key === 'v' && mode !== 'preview') return changeMode('preview');
    if (key === 'c') return changeMode('comment');
    return false;
  };
  useEffect(() => {
    if (!canvasActive) return;
    return subscribeAllBridgeInspections(bridges, (_boardId, _frame, message) => {
      if (message.type === BRIDGE_PAGE_TYPES.SHORTCUT) frameShortcut.current(message.key, message.redo);
    });
  }, [bridges, canvasActive]);

  const openHelp = () => setHelpOpen(true);
  useReviewShortcuts({
    active: canvasActive, mode, changeMode, togglePanels, openHelp,
    dismissInspector: escapeInspector,
    dismissExpanded: () => clearSelectedChangeItem() || styles.dismissSelection() || review.dismissExpanded(),
    restore: restoreCanvas,
  });

  useEffect(() => {
    if (!canvasActive || mode !== 'preview') return;
    const role = ':is([role="menu"],[role="dialog"],[role="listbox"])';
    function onKeydown(event) {
      if (event.defaultPrevented || composingEvent(event) || event.repeat) return;
      if (event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return;
      if (event.key.toLowerCase() !== 'v') return;
      if (helpOpen || editingEvent(event)) return;
      if (document.querySelector('dialog[open], [popover]:popover-open' + role + ', [popover]:popover-open ' + role)) return;
      if (!board) return;
      const prompt = buildDirectConnectPrompt(board, runtimeServices, 'v-key');
      if (!prompt) return;
      event.preventDefault();
      setDirectPrompt(prev => (prev?.boardId === board.id && prev?.busy ? prev : prompt));
    }
    window.addEventListener('keydown', onKeydown);
    return () => window.removeEventListener('keydown', onKeydown);
  }, [board, canvasActive, helpOpen, mode, runtimeServices]);

  useEffect(() => {
    if (!directPrompt) return;
    const target = model.boards.get(directPrompt.boardId);
    if (!target || !scene.boards.some(item => item.id === directPrompt.boardId)) {
      setDirectPrompt(null);
      return;
    }
    if (directPrompt.busy) return;
    const nextInfo = classifyUnbridgedDirectBoard(target, runtimeServices);
    const frame = bridges.get(directPrompt.boardId);
    if (!nextInfo || frame?.ready) {
      setDirectPrompt(null);
    }
  }, [directPrompt, model.boards, scene.boards, runtimeServices, bridges]);

  useEffect(() => {
    document.title = title;
  }, [title]);

  useEffect(() => {
    cameraSession.select(current.id);
    window.addEventListener('pagehide', cameraSession.flush);
    return () => window.removeEventListener('pagehide', cameraSession.flush);
  }, [cameraSession, current.id]);

  function chooseScene(next) {
    tabs.activate(canvasTabId);
    setNavigation(false);
    setTemporaryScenes(false);
    if (next.id === current.id) return;
    review.leave();
    cameraOrigin.current = cameraSession.view(current.id);
    cameraSession.flush();
    cameraSession.select(next.id);
    setBoardFocus(null);
    setSelectedIds(selectSingleBoard(firstBoard(model.scene(next.id))));
    setSceneId(next.id);
  }

  function locateBoard(id, animate = false) {
    if (!model.boards.has(id)) return false;
    tabs.activate(canvasTabId);
    if (!scene.boards.some(item => item.id === id)) {
      const group = entries.find(item => item.id === model.groupOf(id));
      if (!group) return false;
      chooseScene(group);
    }
    setSelectedIds(selectSingleBoard(id));
    setBoardFocus({ id, animate });
    return true;
  }
  const agentScene = agent => entries.find(item => item.id === (model.groupOf(agent.boardId) ?? agent.sceneId));

  const locating = useRef(0);

  async function handleLocateChangeItem(item) {
    if (changeSheet.state.selectedItemId === item.id && (item.kind !== 'comment' || review.active?.id === item.annotationId)) {
      clearSelectedChangeItem();
      return;
    }
    const request = ++locating.current;
    changeSheet.selectItem(item.id);
    changeSheet.markMissingTarget(item.id, false);
    changeSheet.markOtherPage(item.id, false);
    const missing = () => {
      if (request === locating.current) changeSheet.markMissingTarget(item.id, true);
    };
    if (!item.sceneId || !model.boards.has(item.sceneId)) return missing();
    if (item.kind === 'comment' && mode === 'edit') changeMode('comment');
    if (item.kind === 'style' && mode === 'comment') changeMode('preview');
    if (drawerLayout && item.kind === 'comment') changeSheet.setOpen(false);
    if (item.kind === 'comment') {
      const note = review.stored.find(entry => entry.id === item.annotationId);
      if (!note) return missing();
      const result = await review.open(note, true, locateBoard);
      if (!result?.ok || !result.located) missing();
      return;
    }
    review.leave();
    locateBoard(item.sceneId);
    if (item.kind !== 'style') return;
    const targetFrame = await waitForFrame(bridges, item.sceneId);
    if (request !== locating.current) return;
    if (!targetFrame?.ready) return missing();
    // 样式条目属于完整路由。页面不同时不去当前页选取同名元素，提示先打开对应页面。
    if (styleItemOnOtherPage(item, targetFrame.state?.route)) {
      changeSheet.markOtherPage(item.id, true);
      return;
    }
    const found = await targetFrame.request(BRIDGE_COMMANDS.SELECT_ELEMENT, { selector: item.selector }).catch(() => null);
    if (!found) return missing();
    if (mode === 'edit' && !drawerLayout) styles.locate({ sceneId: item.sceneId, route: item.route || '/' }, item);
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    if (request !== locating.current) return;
    const content = document.querySelector(`[data-board="${CSS.escape(item.sceneId)}"] .device-content`);
    const rect = content?.getBoundingClientRect();
    const viewport = targetFrame.state?.viewport;
    if (!rect || !found.rect || !viewport) return;
    const { bounds } = measureViewport(content.closest('.canvas-plane'));
    // 窄屏仅为验收目标腾出空间，避免整板适配缩到实时加载阈值以下。
    const sheet = document.getElementById('unified-change-sheet-popover');
    if (drawerLayout && sheet) bounds.bottom = Math.min(bounds.bottom, sheet.getBoundingClientRect().top);
    const { x, y, w, h } = found.rect;
    const left = rect.left + x * rect.width / viewport.w;
    const top = rect.top + y * rect.height / viewport.h;
    function offset(start, size, min, max) {
      if (size > max - min - 24) return (min + max - size) / 2 - start;
      return Math.max(min + 12 - start, Math.min(0, max - 12 - start - size));
    }
    const dx = offset(left, w * rect.width / viewport.w, bounds.left, bounds.right);
    const dy = offset(top, h * rect.height / viewport.h, bounds.top, bounds.bottom);
    if (dx || dy) cameraControlRef.current?.pan(dx, dy);
  }

  const [refreshingBoardIds, setRefreshingBoardIds] = useState(() => new Set());

  async function refreshScene(targetSceneId, { silent = false } = {}) {
    const frame = bridges.get(targetSceneId);
    if (!frame?.ready) {
      bridges.invalidateSnapshots?.(targetSceneId);
      return;
    }
    setRefreshingBoardIds(prev => {
      if (prev.has(targetSceneId)) return prev;
      const next = new Set(prev);
      next.add(targetSceneId);
      return next;
    });
    try {
      const { scrollX: x, scrollY: y } = frame.state;
      const snapshot = buildRefreshAcceptanceSnapshot(changeSheet.state, { sceneId: targetSceneId });
      styles.pruneDeliveredForScene(targetSceneId, snapshot.unsentDrafts);
      const previousKey = frame.documentKey;
      const selector = targetSceneId === board?.id ? styles.element?.selector : null;
      const activeBefore = silent && typeof document !== 'undefined' ? document.activeElement : null;
      const editingSelector = 'input,textarea,select,[contenteditable]:not([contenteditable="false"]),[role="textbox"],[role="combobox"]';
      const editingBefore = Boolean(activeBefore?.closest?.(editingSelector));
      bridges.invalidateSnapshots?.(targetSceneId);
      await frame.request(BRIDGE_COMMANDS.NAVIGATE, { action: 'reload' }).catch(() => {});
      const next = await waitForFrame(bridges, targetSceneId, undefined, previousKey);
      if (!next) return;
      if (selector) await next.request(BRIDGE_COMMANDS.SELECT_ELEMENT, { selector }).catch(() => {});
      await next.request(BRIDGE_COMMANDS.SCROLL_TO, { x, y }).catch(() => {});
      if (silent && editingBefore && activeBefore && document.contains(activeBefore) && document.activeElement !== activeBefore) {
        activeBefore.focus?.({ preventScroll: true });
      }
    } finally {
      setRefreshingBoardIds(prev => {
        if (!prev.has(targetSceneId)) return prev;
        const next = new Set(prev);
        next.delete(targetSceneId);
        return next;
      });
    }
  }

  async function handleRefreshCurrentPage() {
    const targetSceneId = board?.id
      ?? scene.boards.find(entry => changeSheet.state.items.some(item => item.sceneId === entry.id && item.status === 'done'))?.id
      ?? scene.boards[0]?.id;
    await refreshScene(targetSceneId);
  }

  const refreshSceneRef = useRef(null);
  refreshSceneRef.current = refreshScene;
  const doneSceneTrackerRef = useRef(null);
  const sceneRefresherRef = useRef(null);

  useEffect(() => {
    const refresher = createDebouncedSceneRefresher(
      targetSceneId => refreshSceneRef.current?.(targetSceneId, { silent: true }),
      300,
    );
    sceneRefresherRef.current = refresher;
    return () => {
      refresher.clear();
      if (sceneRefresherRef.current === refresher) sceneRefresherRef.current = null;
    };
  }, []);

  useEffect(() => {
    if (!changeSheet.loaded) return;
    doneSceneTrackerRef.current ??= createDoneSceneTracker();
    const sceneIds = doneSceneTrackerRef.current({
      loaded: changeSheet.loaded,
      items: changeSheet.state.items,
    });
    for (const targetSceneId of sceneIds) {
      sceneRefresherRef.current?.schedule(targetSceneId);
    }
  }, [changeSheet.loaded, changeSheet.state.items]);

  async function handleVerifyItem(id) {
    const target = changeSheet.state.items.find(entry => entry.id === id);
    const ok = await changeSheet.verifyItem(id);
    if (ok && target?.annotationId) {
      if (review.active === target.annotationId) review.closeActive();
      if (review.pinHighlight === target.annotationId) review.setPinHighlight(null);
      if (review.rowHighlight === target.annotationId) review.setRowHighlight(null);
    }
    return ok;
  }

  async function handleVerifyNote(note) {
    const item = changeItemsByAnnotationId.get(note?.id);
    if (!item) return false;
    if (changeSheet.state.selectedItemId === item.id) clearSelectedChangeItem();
    const ok = await changeSheet.verifyItem(item.id);
    if (ok) {
      if (review.active === note.id) review.closeActive();
      if (review.pinHighlight === note.id) review.setPinHighlight(null);
      if (review.rowHighlight === note.id) review.setRowHighlight(null);
    }
    return ok;
  }

  async function handleCompleteNote(note) {
    const item = changeItemsByAnnotationId.get(note?.id);
    if (!item) return Boolean(await review.resolveComment(note?.id));
    if (changeSheet.state.selectedItemId === item.id) clearSelectedChangeItem();
    const ok = await changeSheet.completeItem(item.id);
    if (ok) {
      if (review.active === note.id) review.closeActive();
      if (review.pinHighlight === note.id) review.setPinHighlight(null);
      if (review.rowHighlight === note.id) review.setRowHighlight(null);
    }
    return ok;
  }

  const suppressedAnnotationBoardIds = useMemo(() => {
    const ids = new Set(refreshingBoardIds);
    for (const agent of agents ?? []) {
      if (agent?.boardId && ACTIVE_AGENT_ACTIONS.has(agent.action)) {
        ids.add(agent.boardId);
      }
    }
    for (const item of changeSheet.state?.items ?? []) {
      if (item?.removedFromSource || item?.legacyResolved) continue;
      if ((item?.status === 'notified' || item?.status === 'acked') && (item.sceneId || item.boardId)) {
        ids.add(item.sceneId ?? item.boardId);
      }
    }
    return ids;
  }, [refreshingBoardIds, agents, changeSheet.state?.items]);

  const hasWakeableAgent = wakeableAgents.length > 0 || Boolean(changeSheet.state?.bindingSummary?.bound);

  const openConnectGuide = useCallback(() => {
    clearTimeout(statusTimerRef.current);
    setBrowserStatus('');
    tabs.activate(canvasTabId);
    changeSheet.setOpen(true);
    setConnectGuideOpen(true);
  }, [tabs, changeSheet]);

  const targetResolution = useMemo(() => selectChangeSheetTarget({
    agents: mergedAgents,
    items: (changeSheet.state?.items ?? []).filter(item => !item.removedFromSource && !item.legacyResolved && item.status !== 'verified'),
    bindingSummary: changeSheet.state?.bindingSummary,
    boardOwners: changeSheet.state?.boardOwners,
  }), [mergedAgents, changeSheet.state?.items, changeSheet.state?.bindingSummary, changeSheet.state?.boardOwners]);

  const commentBoardId = review.draft?.type === 'add' ? (review.draft.anchor?.scene ?? selected) : selected;
  const commentTargetAgent = useMemo(() => resolveDispatchTargetAgent({
    agents: mergedAgents,
    bindingSummary: changeSheet.state?.bindingSummary,
    boardOwners: changeSheet.state?.boardOwners,
    selectedAgentId: activeSelectedTargetAgentId,
    sceneId: commentBoardId,
    boardId: commentBoardId,
  }), [mergedAgents, changeSheet.state?.bindingSummary, changeSheet.state?.boardOwners, activeSelectedTargetAgentId, commentBoardId]);

  const inspectorTargetBoardId = styles.selectedPage?.sceneId ?? board?.id ?? null;
  const inspectorTargetAgent = useMemo(() => (inspectorTargetBoardId ? resolveDispatchTargetAgent({
    agents: mergedAgents,
    bindingSummary: changeSheet.state?.bindingSummary,
    boardOwners: changeSheet.state?.boardOwners,
    selectedAgentId: activeSelectedTargetAgentId,
    sceneId: inspectorTargetBoardId,
    boardId: inspectorTargetBoardId,
  }) : null), [mergedAgents, changeSheet.state?.bindingSummary, changeSheet.state?.boardOwners, activeSelectedTargetAgentId, inspectorTargetBoardId]);

  async function dispatchTargetItems({ itemIds = null, serviceId = null, refreshFirst = false, targetAgentId = null } = {}) {
    const payload = refreshFirst ? await changeSheet.refresh().catch(() => null) : null;
    const sourceItems = payload?.data?.items ?? changeSheet.getLatestItems?.() ?? changeSheet.state?.items ?? [];
    const bindingSummary = payload?.bindingSummary ?? changeSheet.state?.bindingSummary;
    const boardOwners = payload?.data?.boardOwners ?? changeSheet.state?.boardOwners;

    const scopedItems = itemIds?.length
      ? sourceItems.filter(item => itemIds.includes(item.id))
      : sourceItems.filter(item => !item.removedFromSource && !item.legacyResolved && item.status !== 'verified');

    const resolution = selectChangeSheetTarget({
      agents: mergedAgents,
      items: scopedItems,
      bindingSummary,
      boardOwners,
    });

    const requestedAgentId = targetAgentId || activeSelectedTargetAgentId;
    const resolvedTargetId = requestedAgentId && wakeableAgents.some(agent => agent.agentId === requestedAgentId)
      ? requestedAgentId
      : null;

    if (resolvedTargetId && resolution.mode !== 'legacy_binding') {
      setPendingTargetPick(null);
      const ok = await changeSheet.notifyAgent({
        targetAgentId: resolvedTargetId,
        itemIds,
        serviceId,
      });
      if (!ok && itemIds?.length) {
        showTransientStatus(changeSheet.getLastError?.() || '派单失败，修改已保留在修改单');
      }
      return ok;
    }

    if (resolution.mode === 'auto' && resolution.agentId) {
      setPendingTargetPick(null);
      const ok = await changeSheet.notifyAgent({
        targetAgentId: resolution.agentId,
        itemIds,
        serviceId,
      });
      if (!ok && itemIds?.length) {
        showTransientStatus(changeSheet.getLastError?.() || '派单失败，修改已保留在修改单');
      }
      return ok;
    }

    if (resolution.mode === 'legacy_binding') {
      setPendingTargetPick(null);
      const ok = await changeSheet.notifyAgent({ itemIds, serviceId });
      if (!ok && itemIds?.length) {
        showTransientStatus(changeSheet.getLastError?.() || '派单失败，修改已保留在修改单');
      }
      return ok;
    }

    if (resolution.mode === 'pick') {
      setPendingTargetPick({ itemIds: itemIds?.length ? itemIds : null, serviceId });
      tabs.activate(canvasTabId);
      changeSheet.setOpen(true);
      showTransientStatus('请在修改单中选择要派发的 Agent');
      return false;
    }

    setPendingTargetPick(null);
    showTransientStatus({
      text: '已存到修改单，暂未连接 Agent',
      action: { label: '去连接', onClick: openConnectGuide },
    }, 3000);
    return false;
  }

  async function handleDirectDispatchComment(annotationId) {
    if (!annotationId) return false;
    const ok = await dispatchTargetItems({
      itemIds: [`comment:${annotationId}`],
      refreshFirst: true,
    });
    if (ok) {
      if (review.active === annotationId) review.closeActive();
      else review.leave();
    }
    return ok;
  }

  async function handleDirectDispatchElement({ sceneId, route, selector, serviceId = null } = {}) {
    if (!sceneId || !selector) return false;
    await styles.flush?.();
    const refreshed = await changeSheet.refresh().catch(() => null);
    const items = refreshed?.data?.items ?? changeSheet.getLatestItems?.() ?? [];
    const elementDeliverableIds = selectDeliverableItems({ items })
      .filter(item =>
        item.kind === 'style'
        && item.sceneId === sceneId
        && item.selector === selector
        && sameStyleRoute(item, route),
      )
      .map(item => item.id);
    if (!elementDeliverableIds.length) {
      showTransientStatus('当前选中元素没有未发送的修改');
      return false;
    }
    return dispatchTargetItems({
      itemIds: elementDeliverableIds,
      serviceId,
      refreshFirst: false,
    });
  }

  function handleNotifyAgent(_phase, targetAgentId = null) {
    void dispatchTargetItems({
      itemIds: null,
      refreshFirst: false,
      targetAgentId: targetAgentId ?? activeSelectedTargetAgentId,
    });
  }

  function handleSelectTargetAgent(agent) {
    if (!agent?.canWake) return;
    setSelectedTargetAgentId(agent.agentId);
    if (pendingTargetPick) {
      const pending = pendingTargetPick;
      setPendingTargetPick(null);
      setBrowserStatus('');
      void changeSheet.notifyAgent({
        targetAgentId: agent.agentId,
        itemIds: pending.itemIds ?? null,
        serviceId: pending.serviceId ?? null,
      }).then(ok => {
        if (!ok && pending.itemIds?.length) {
          showTransientStatus(changeSheet.getLastError?.() || '派单失败，修改已保留在修改单');
        }
      });
    }
  }

  const sceneNavProps = { scope: data.scope, current, onSwitch: chooseScene, order };
  const scenes = <Scenes {...sceneNavProps} groups={model.navigation} />;
  const inspectorClose = <ToolButton size={16} label="关闭检查器" icon="X" className="workspace-inspector-close" onClick={closeInspector} />;
  const inspectorActions = <>
    {(mode === 'edit' || showingBoard) && <ToolButton size={16} label={inspectorPinned ? '取消固定' : '固定到右侧'} icon={inspectorPinned ? 'PinOff' : 'Pin'} morph="pin"
      selected={inspectorPinned} onClick={toggleInspectorPin} />}
    {inspectorClose}
  </>;
  function handleSelectBoard(nextOrId, user = true, options = {}) {
    if (!nextOrId && styles.dismissSelection() && mode === 'edit') return;
    const nextIds = Array.isArray(nextOrId)
      ? normalizeSelection(nextOrId)
      : options.shiftKey && nextOrId && mode === 'preview'
        ? toggleBoardSelection(selectedList, nextOrId)
        : selectSingleBoard(nextOrId);
    setSelectedIds(nextIds);
    setBoardFocus(null);
    const singleId = nextIds.length === 1 ? nextIds[0] : null;
    if (mode === 'edit') {
      const nextBoard = singleId ? model.boards.get(singleId) : null;
      const nextPrompt = nextBoard ? buildDirectConnectPrompt(nextBoard, runtimeServices, 'edit') : null;
      setDirectPrompt(prev => (prev?.boardId === singleId && prev.busy ? prev : nextPrompt));
    } else if (singleId !== directPrompt?.boardId) {
      setDirectPrompt(null);
    }
    if (mode === 'preview') {
      const next = selectBoardInspectorState(
        { pinned: inspectorPinned, open: inspectorOpen, showingBoard },
        { id: singleId, count: nextIds.length, mode, user },
      );
      setShowingBoard(next.showingBoard);
      setInspectorOpen(next.open);
    }
  }

  const handleUnbridgedEditAttempt = useCallback((targetBoardId, trigger = 'edit') => {
    const targetBoard = model.boards.get(targetBoardId);
    if (!targetBoard) return;
    const prompt = buildDirectConnectPrompt(targetBoard, runtimeServices, trigger);
    if (!prompt) return;
    setDirectPrompt(prev => (prev?.boardId === targetBoardId && prev.busy ? prev : prompt));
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
        saveConnectProxyResume(sessionStorageSafe(), data.scope, {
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
      setShowingBoard(false);
      setMode('edit');
      setInspectorOpen(true);
    } catch {
      setDirectPrompt(prev => (prev && prev.boardId === prompt.boardId ? { ...prev, busy: false } : prev));
      showTransientStatus('接入画布代理失败，请检查画板服务连接', 4000);
    }
  }, [cameraSession, data.scope, initialCspFrameOrigins, refreshData, showTransientStatus]);

  const directPromptToast = useMemo(() => (
    directPrompt
      ? directPromptToToast(directPrompt, {
          onConnect: handleConnectDirectBoard,
          onClose: () => setDirectPrompt(null),
        })
      : null
  ), [directPrompt, handleConnectDirectBoard]);
  const statusToast = browserStatus || directPromptToast;

  async function handleDeleteSelectedBoards() {
    if (selectedList.length < 2 || history.pending) return;
    const result = await history.removeBatch(selectedList);
    if (result?.ok) handleSelectBoard(null, true);
    else if (result) history.report(result);
  }

  const inspector = mode === 'edit' && styles.element
    ? <StyleInspector styles={styles} notice={fileError || styles.notice}
      changeItems={changeSheet.state.items} targetAgent={inspectorTargetAgent} onDirectDispatch={handleDirectDispatchElement} />
    : selectedList.length >= 2
      ? <InspectorPanel title={`已选 ${selectedList.length} 个画板`} notice={fileError || history.notice || boardMoves.notice}>
        <BatchBoardProperties
          data={data}
          selectedIds={selectedList}
          boards={model.boards}
          history={history}
          boardMoves={boardMoves}
          canMoveBoards={scene.id !== overviewId}
          onAfterDelete={() => handleSelectBoard(null, true)}
        />
      </InspectorPanel>
      : board && <InspectorPanel title={board.title} notice={fileError || styles.notice || history.notice}>
        <DraftRefresh styles={styles} />
        <BoardProperties key={selected} data={data} id={selected} boards={model.boards} bridges={bridges} history={history}
          oversizedServices={oversizedServices} />
      </InspectorPanel>;
  const scenePanelHeader = <ScenePanelHeader onToggle={toggleScenePanel} narrow={drawerLayout} />;
  const scenePanelContent = <>
    <WorkspaceSlot name="left-entry" registry={slots} />
    <div className="workspace-scene-directory">{scenes}</div>
    <WorkspaceSlot name="left-footer" registry={slots} />
  </>;
  const preferences = useSyncExternalStore(subscribePreferences, getPreferencesSnapshot, getPreferencesServerSnapshot);
  const globalSettingsSections = useMemo(() => [
    {
      id: 'a11y',
      label: '无障碍模式',
      icon: <Glyph name="Focus" size={14} />,
      content: <VStack gap={0.5} className="global-settings-row">
        <HStack gap={1} align="center" justify="between">
          <VStack gap={0} align="start">
            <Text size="sm" weight="medium">无障碍模式</Text>
            <Text type="caption" color="secondary">始终显示聚焦环</Text>
          </VStack>
          <SegmentedControl size="sm" label="无障碍模式" data-testid="global-settings-a11y"
            value={preferences.a11y ? 'on' : 'off'}
            onChange={value => preferencesStore?.setA11y(value === 'on')}>
            <SegmentedControlItem value="off" label="关闭" />
            <SegmentedControlItem value="on" label="开启" />
          </SegmentedControl>
        </HStack>
      </VStack>,
    },
    {
      id: 'font-size',
      label: '字体大小',
      icon: <Glyph name="Type" size={14} />,
      content: <VStack gap={0.5} className="global-settings-row">
        <HStack gap={1} align="center" justify="between">
          <Text size="sm" weight="medium">字体大小</Text>
          <SegmentedControl size="sm" label="字体大小" data-testid="global-settings-font-size"
            value={preferences.fontSize}
            onChange={value => preferencesStore?.setFontSize(value)}>
            <SegmentedControlItem value="standard" label="标准" />
            <SegmentedControlItem value="large" label="大号" />
            <SegmentedControlItem value="xlarge" label="超大" />
          </SegmentedControl>
        </HStack>
      </VStack>,
    },
  ], [preferences.a11y, preferences.fontSize]);
  return <div className="workspace">
    <main className="workspace-core" data-right-dock={rightDockOpen && slots.has('right-dock') || undefined}
      style={{ '--workspace-scene-width': scenePanel.size + 'px' }}>
      <WorkspaceHeader title={title} scenesOpen={drawerLayout ? navigation : desktopScenesOpen || temporaryScenes}
        onToggleScenes={toggleScenePanel} narrow={drawerLayout} sceneId={current.id} onStatus={setBrowserStatus}
        globalSettings={<div className="workspace-top-action-chip" data-testid="comment-author-chip"
          onClick={event => event.stopPropagation()}>
          <GlobalSettingsMenu profile={review.authorProfile}
            onChangeName={review.changeAuthorName} onSelectPreset={review.selectAuthorPreset}
            onUploadFile={review.uploadAuthorAvatar} onResetAvatar={review.resetAuthorAvatar}
            sections={globalSettingsSections}
            placement="below" alignment="end" />
        </div>} />
      <WorkspaceTabs registry={TabRegistry} tabs={tabs} />
      <section className="canvas-scene-slot" role="tabpanel" id="workspace-panel-canvas" aria-labelledby="workspace-tab-canvas"
        inert={!canvasActive}>
        <Canvas key={scene.id} scene={scene} agents={agents} connectedAgents={connectedAgents}
            changeItems={changeSheet.state.items} changeBatches={changeSheet.state.batches} selected={selectedList}
            inspectedBoardId={inspectorOpen && (mode !== 'preview' || showingBoard) ? (selectedList.length >= 2 ? selectedList : selected) : null}
            onSelect={handleSelectBoard}
            onUnbridgedEditAttempt={handleUnbridgedEditAttempt}
            onDeleteSelected={handleDeleteSelectedBoards}
            onInspectBoard={id => {
              if (mode === 'comment') changeMode('preview');
              if (id !== selected) selectBoard(id);
              const next = inspectBoardInspectorState(
                { pinned: inspectorPinned, open: inspectorOpen && (mode !== 'preview' || showingBoard), showingBoard },
                { id, prevSelected: selected },
              );
              setShowingBoard(next.showingBoard);
              setInspectorOpen(next.open);
            }} title={current.title}
            active={canvasActive} overlays={overlays} onToggleOverlays={toggleOverlays}
            suppressedBoardIds={suppressedAnnotationBoardIds}
            mode={mode} onMode={changeMode} review={review} bridges={bridges} runtime={data.runtime} previews={previews}
            inspecting={styles.inspecting} boardFocus={boardFocus}
            mobile={drawerLayout}
            cameraControlRef={cameraControlRef}
            changeItemsByAnnotationId={changeItemsByAnnotationId}
            hasWakeableAgent={hasWakeableAgent}
            directTargetAgent={commentTargetAgent}
            onMarkVerified={handleVerifyNote}
            onCompleteComment={handleCompleteNote}
            statusControls={statusControls} history={styles.element ? styles : history} styleHistory={styles} onHelp={openHelp}
            scope={data.scope} cameraSession={cameraSession}
            boardMoves={boardMoves} restoreCanvas={restoreCanvas} canMoveBoards={scene.id !== overviewId}
            cameraOrigin={cameraOrigin.current} initialView={current.id === model.initialGroup ? data.layout?.view : undefined} />
        {!drawerLayout && hasInspector && <div id="canvas-inspector" ref={inspectorRef}
          className={'desktop-panel desktop-panel--' + (floating ? 'floating' : 'right')}
          data-viewport-edge={floating ? undefined : 'right'} inert={!inspectorOpen || (mode === 'preview' && !showingBoard) || (floating && floatingHidden)}>
          {!floating && <ResizeHandle isReversed resizable={editorPanel} label="调整检查器宽度"><></></ResizeHandle>}
          <LayoutPanel padding={0} isScrollable={false} resizable={floating ? undefined : editorPanel} role="complementary" label="检查器"
            className="desktop-panel-surface workspace-inspector">
            <PanelClose.Provider value={inspectorActions}>{inspector}</PanelClose.Provider>
          </LayoutPanel>
        </div>}
      </section>
      <WorkspaceTabPanels registry={TabRegistry} tabs={tabs} />
      <RightDock open={rightDockOpen} registry={slots} />
      {!drawerLayout && <DesktopScenePanel expanded={desktopScenesOpen} temporary={temporaryScenes} setTemporary={setTemporaryScenes}
        resizable={scenePanel} header={scenePanelHeader} current={current.id} empty={entries.length === 0}>{scenePanelContent}</DesktopScenePanel>}
      {drawerLayout && <Drawer isOpen={navigation} onOpenChange={setNavigation} side="start" label="场景" padding={0}
        className="workspace-glass workspace-drawer">
        <PanelShell className="workspace-scene-drawer-content" header={scenePanelHeader} data-design-empty-state={entries.length === 0 || undefined}>
          {scenePanelContent}
        </PanelShell>
      </Drawer>}
      {drawerLayout && hasInspector && <Drawer isOpen={canvasActive && inspectorOpen} onOpenChange={setInspectorOpen} side="end" label="检查器" padding={0}
        className="workspace-glass workspace-drawer workspace-review-drawer">
        <PanelClose.Provider value={inspectorClose}>{inspector}</PanelClose.Provider>
      </Drawer>}
    </main>
    <StatusBar connected={connected} hasAgents={mergedAgents.length > 0} registry={slots} controlsRef={setStatusControls} message={statusToast}
      changeSheetTrigger={<ChangeSheetTriggerPill
        connected={connected}
        agents={mergedAgents}
        count={changeSheet.summary.remaining}
        open={canvasActive && changeSheet.open}
        loadError={Boolean(changeSheet.loadError)}
        hasHistory={hasHistory}
        onToggle={() => {
          if (!canvasActive) {
            tabs.activate(canvasTabId);
            changeSheet.setOpen(true);
            if (mergedAgents.length === 0) setConnectGuideOpen(true);
            return;
          }
          if (!changeSheet.open && mergedAgents.length === 0) {
            setConnectGuideOpen(true);
          }
          changeSheet.toggleOpen();
        }}
      />} />
    <Presence show={canvasActive && changeSheet.open} motion="sheet" className="change-sheet-popover-layer">
      <UnifiedChangeSheet
        styles={styles} review={review} narrow={drawerLayout}
        state={changeSheet.state}
        authorProfile={review.authorProfile}
        projectName={title}
        targetMode={activeSelectedTargetAgentId && targetResolution.mode === 'pick' ? 'auto' : targetResolution.mode}
        agents={mergedAgents.map(agent => {
          const activeScene = agentScene(agent);
          const lastScene = agent.lastBoardId
            ? entries.find(item => item.id === model.groupOf(agent.lastBoardId))
            : (agent.lastSceneId ? model.scenes.find(item => item.id === agent.lastSceneId) : null);
          return {
            ...agent,
            boardTitle: agent.boardId ? model.boards.get(agent.boardId)?.title : null,
            sceneTitle: (activeScene ?? lastScene)?.title,
            lastBoardTitle: agent.lastBoardId ? model.boards.get(agent.lastBoardId)?.title : null,
            lastSceneTitle: lastScene?.title ?? null,
          };
        })}
        selectedTargetAgentId={activeSelectedTargetAgentId ?? targetResolution.agentId ?? null}
        onSelectTargetAgent={handleSelectTargetAgent}
        connectGuideOpen={connectGuideOpen}
        onToggleConnectGuide={setConnectGuideOpen}
        pickingTarget={Boolean(pendingTargetPick)}
        missingTargetIds={changeSheet.missingTargetIds}
        otherPageIds={changeSheet.otherPageIds}
        onClose={() => { clearSelectedChangeItem(); setPendingTargetPick(null); changeSheet.setOpen(false); }}
        onLocateItem={item => void handleLocateChangeItem(item)}
        onDeselectItem={clearSelectedChangeItem}
        onNotifyAgent={handleNotifyAgent}
        onRecallItems={id => changeSheet.recallItems([id])}
        onRetryBatch={batchId => void changeSheet.retryBatch(batchId)}
        onSupersedeBatch={batchId => void changeSheet.supersedeBatch(batchId)}
        onRefreshCurrentPage={handleRefreshCurrentPage}
        onVerifyItem={id => void handleVerifyItem(id)}
        onCompleteItem={async item => {
          if (changeSheet.state.selectedItemId === item.id) clearSelectedChangeItem();
          const ok = await changeSheet.completeItem(item.id);
          if (ok && item.kind === 'style' && item.sceneId) {
            const remaining = changeSheet.getLatestItems().filter(entry =>
              entry.kind === 'style' && entry.sceneId === item.sceneId && entry.id !== item.id && entry.status === 'pending' && !(entry.deliveredRevision > 0));
            styles.pruneDeliveredForScene?.(item.sceneId, remaining);
          }
        }}
        onAddFollowUpReply={(item, text) => changeSheet.addFollowUpReply(item, text, review.authorProfile)}
        onDeleteStyleItem={async item => {
          if (changeSheet.state.selectedItemId === item.id) clearSelectedChangeItem();
          const allowDelivered = Boolean((item.deliveredRevision ?? 0) > 0 || item.status !== 'pending');
          const ok = await changeSheet.deleteStyleItem(item.id, { allowDelivered });
          if (ok && item.sceneId) {
            if (!allowDelivered && item.selector && item.prop) {
              const isShared = (item.scopeMode === 'rule' || item.scopeMode === 'fallback')
                && Boolean(item.ruleSelector || item.fallbackSignature);
              const sharedPayload = isShared ? {
                ...(item.ruleSelector ? { ruleSelector: item.ruleSelector } : {}),
                ...(item.fallbackSignature ? { fallbackSignature: item.fallbackSignature } : {}),
              } : {};
              const targetRoute = item.route || '/';
              for (const targetFrame of mountedFrames(bridges, item.sceneId)) {
                if ((targetFrame.state?.route || '/') !== targetRoute) continue;
                targetFrame.request?.(BRIDGE_COMMANDS.APPLY_STYLES, {
                  selector: item.selector,
                  route: targetFrame.state?.route ?? item.route,
                  patch: { [item.prop]: null },
                  ...sharedPayload,
                }).catch(() => {});
              }
              if (isShared) {
                const originBoard = data.canvas?.scenes?.find(s => s.id === item.sceneId);
                const serviceId = item.serviceId ?? originBoard?.source?.service ?? null;
                for (const [bId, bFrame] of bridges.entries()) {
                  if (bId === item.sceneId || !bFrame?.ready) continue;
                  const bBoard = data.canvas?.scenes?.find(s => s.id === bId);
                  if ((bBoard?.source?.service ?? null) !== serviceId) continue;
                  bFrame.request(BRIDGE_COMMANDS.APPLY_STYLES, {
                    selector: item.selector,
                    route: bFrame.state.route,
                    patch: { [item.prop]: null },
                    ...sharedPayload,
                    highlightShared: false,
                  }).catch(() => {});
                }
              }
            }
            const remaining = changeSheet.getLatestItems().filter(entry =>
              entry.kind === 'style' && entry.sceneId === item.sceneId && entry.id !== item.id && entry.status === 'pending' && !(entry.deliveredRevision > 0));
            styles.pruneDeliveredForScene?.(item.sceneId, remaining);
          }
        }}
        onDeleteCommentItem={item => {
          if (changeSheet.state.selectedItemId === item.id) clearSelectedChangeItem();
          review.requestDelete({ id: item.annotationId });
        }}
        onRestoreLegacyItem={id => void changeSheet.reopenLegacyItem(id)}
        onChangeAuthorName={review.changeAuthorName}
        onSelectAuthorPreset={review.selectAuthorPreset}
        onUploadAuthorAvatar={review.uploadAuthorAvatar}
        onResetAuthorAvatar={review.resetAuthorAvatar}
      />
    </Presence>
    <ShortcutGuide open={helpOpen} setOpen={setHelpOpen} />
  </div>;
}

function CanvasApp() {
  const state = useCanvasData();
  return state.data ? <Workspace key={state.data.scope} data={state.data} refreshData={state.refresh} agents={state.agents} connectedAgents={state.connectedAgents} previews={state.previews}
    oversizedServices={state.oversizedServices} patchDocument={state.patchDocument} fileError={state.error}
    connected={state.connected} changesEventKey={state.changesEventKey} /> : <Center axis="both" minHeight="100dvh" padding={4}>
    <Text role="status">{state.error ? '无法打开画板：' + state.error : '正在读取场景…'}</Text>
  </Center>;
}

function App() {
  const { mode } = useSyncExternalStore(themeStore.subscribe, themeStore.getSnapshot);
  const slug = projectSlugFromLocation();

  return <Theme theme={neutralTheme} mode={mode}>
    {slug ? <CanvasApp /> : <ProjectListPage />}
  </Theme>;
}

if (!document.documentElement.dataset.inputModality) {
  document.documentElement.dataset.inputModality = 'pointer';
}
document.addEventListener('pointerdown', () => { document.documentElement.dataset.inputModality = 'pointer'; }, true);
document.addEventListener('keydown', event => {
  if (event.metaKey || event.ctrlKey || event.altKey) return;
  const target = event.target;
  const isTextEntry = target instanceof HTMLElement && (
    target.tagName === 'TEXTAREA' ||
    (target.tagName === 'INPUT' && !['button', 'checkbox', 'radio', 'file', 'range', 'submit', 'reset', 'image'].includes(target.type)) ||
    target.isContentEditable
  );
  if (isTextEntry && event.key !== 'Tab' && event.key !== 'Escape') return;
  if (['Tab', 'Escape', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Enter', ' '].includes(event.key)) {
    document.documentElement.dataset.inputModality = 'keyboard';
  }
}, true);
void preferencesStore;
document.addEventListener('DOMContentLoaded', () => {
  createRoot(document.getElementById('workspace')).render(<App />);
}, { once: true });
