import React, { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { BRIDGE_COMMANDS } from '@miyoo/schema/bridge-messages';
import { createRoot } from 'react-dom/client';
import { Center, Drawer, LayoutPanel, MiYooProvider, ResizeHandle, SizeProvider, Text, canvasTheme } from './ui/controls';
import { Canvas } from './canvas/canvas';
import { useBoardBridges } from './board/board-bridge';
import { BACK_BOUNDARY_NOTICE } from './board/back-boundary.mjs';
import { useBoardMoves, useCanvasData } from './canvas/canvas-data';
import { useCanvasHistory } from './history/use-canvas-history';
import { createBoardMoveCommand } from './history/canvas-commands.mjs';
import { pruneDeliveredSheetCommands } from './history/comment-commands.mjs';
import { mergeConnectedAndPresence } from './agents/agent-target.mjs';
import { deriveWorkspaceAgentActivity } from './agents/agent-activity-selector.mjs';
import { EmptySceneAgentBanner } from './agents/empty-scene-agent-banner';
import { useAgentSessionActions } from './agents/agent-session-manager';
import { useAgentLaunch } from './agents/use-agent-launch';
import { resolveChangeItemLocateAction, useCompanionWorkspace } from './agents/use-companion-workspace';
import { useCanvasReview, waitForFrame } from './review/canvas-review';
import { useVoiceComment } from './review/use-voice-comment';
import { VoiceRecordingBeacon } from './ui/voice-pill';
import { usePropertyHistory } from './board/board-properties';
import { selectSingleBoard } from './canvas/board-selection.mjs';
import { ShortcutGuide, useReviewShortcuts } from './review/review-tools';
import { consumeConnectProxyResume } from './board/direct-board-connect.mjs';
import { useFloatingPanel } from './workspace/floating-panel';
import { measureViewport } from './workspace/viewport-insets.mjs';
import { WorkspaceInspector } from './workspace/workspace-inspector';
import { Scenes } from './workspace/scene-nav';
import { DesktopScenePanel, ScenePanelHeader, WorkspaceHeader } from './workspace/workspace-header';
import { GlobalSettingsMenu, useGlobalSettingsSections } from './workspace/global-settings-menu';
import { StatusBar } from './workspace/status-bar';
import { themeStore } from './workspace/theme.mjs';
import { installInputModalityListeners, preferencesStore } from './workspace/preferences.mjs';
import { CompanionFloatSlot, RightDock, WorkspaceSlot, workspaceSlots } from './workspace/workspace-slots';
import { TabRegistry, WorkspaceTabPanels, WorkspaceTabs, useWorkspaceTabs } from './workspace/workspace-tabs';
import { canvasTabId } from './workspace/workspace-registry.mjs';
import { styleItemOnOtherPage } from './inspector/change-sheet-model.mjs';
import { hasChangeSheetDeliveryFallback, selectChangeSheetBacklogItems, shouldShowChangeSheetEntry } from './inspector/change-sheet-visibility.mjs';
import { ChangeSheetToolbarButton, UnifiedChangeSheet } from './inspector/unified-change-sheet';
import { useChangeSheet } from './inspector/use-change-sheet';
import { useStyleDrafts } from './inspector/style-drafts';
import { LiquidGlassDefs, PanelShell, PanelClose, StateView, ToolButton } from './ui';
import { ErrorBoundary } from './ui/error-boundary';
import { MOTION_PRESETS, MotionPanel, Presence } from './ui/motion';
import { projectSlugFromLocation } from './canvas/project-path.mjs';
import { ProjectListPage } from './workspace/project-list';
import { computeElementLocatePan, resolveRestoreSceneTarget, resolveSceneEntryById } from './workspace/scene-navigation-model.mjs';
import { EmptyScenesGuide } from './workspace/empty-scenes-guide';
import { filterRemainingPendingStyleItems } from './workspace/board-refresh-model.mjs';
import { applySceneRestoreTransition, useSceneActions, useSceneNavigation } from './workspace/use-scene-navigation';
import { useSelectionMode } from './workspace/use-selection-mode';
import { usePanelToggles } from './workspace/use-panel-toggles';
import { useBoardRefresh } from './workspace/use-board-refresh';
import { useServiceLogin } from './workspace/use-service-login';
import { ServiceLoginOverlay } from './workspace/service-login-modal';
import { useAgentSelection } from './workspace/use-agent-selection';
import { createCapabilityGate } from './workspace/capabilities.mjs';
import { PublicAuthGate, PublicReviewerEntryDialog, shouldShowReviewerEntry } from './workspace/public-review-gates';
import { confirmReviewerEntry, hasConfirmedReviewerEntry } from './review/review-author.mjs';
import { useExpandBoard } from './flow/use-expand-board';
import './tokens.css';
import './workspace.css';
import './ui/shell.css';

function storage() {
  try { return window.localStorage; } catch { return undefined; }
}

function sessionStorageSafe() {
  try { return window.sessionStorage; } catch { return undefined; }
}

function Workspace({ data, patchDocument, refreshData, fileError, connected, changesEventKey = 0, agents = [], connectedAgents = [], previews = [], oversizedServices = [], slots = workspaceSlots, rightDockOpen = false }) {
  const capabilities = useMemo(() => createCapabilityGate(data.runtime), [data.runtime]);
  const isPublicReview = capabilities.serverMode === 'public-review';
  const [reviewerEntryOpen, setReviewerEntryOpen] = useState(() => shouldShowReviewerEntry({
    serverMode: capabilities.serverMode,
    canWriteAnnotation: capabilities.canWriteAnnotation,
    confirmed: hasConfirmedReviewerEntry(storage(), data.scope),
  }));
  const title = data.view.title ?? 'MiYoo 画布';
  const [connectResume] = useState(() => consumeConnectProxyResume(sessionStorageSafe(), data.scope));
  const [statusControls, setStatusControls] = useState(null);
  const [browserStatus, setBrowserStatus] = useState('');
  const statusTimerRef = useRef(null);
  useEffect(() => () => clearTimeout(statusTimerRef.current), []);
  const clearBrowserStatus = useCallback(() => {
    clearTimeout(statusTimerRef.current);
    setBrowserStatus('');
  }, []);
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
  const bridges = useBoardBridges({ isPublicReview });
  // 首层页面请求返回但无可退历史：原地不动，仅用状态栏轻提示。
  useEffect(() => bridges.onBackBoundary(() => showTransientStatus(BACK_BOUNDARY_NOTICE)), [bridges, showTransientStatus]);
  const sceneNav = useSceneNavigation({ data, storage: storage(), connectResume, tabs });
  const {
    model,
    entries,
    cameraSession,
    resumeBoardId,
    resumeEdit,
    current,
    scene,
    cameraOrigin,
    cameraControlRef,
    firstBoard,
    chooseScene,
    locateBoard,
    bindNavigationActions,
  } = sceneNav;

  const selectionMode = useSelectionMode({
    data,
    model,
    scene,
    firstBoard,
    resumeBoardId,
    resumeEdit,
    bridges,
    cameraSession,
    refreshData,
    sessionStorage: sessionStorageSafe(),
    canvasActive,
    showTransientStatus,
    capabilities,
  });
  const {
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
    bindSelectionActions,
  } = selectionMode;

  const panelToggles = usePanelToggles({
    storage: storage(),
    resumeEdit,
    hasInitialBoard: Boolean(selected),
    bridges,
    canvasActive,
  });
  const {
    overlays,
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
    bindPanelActions,
  } = panelToggles;

  const mergedAgents = useMemo(() => mergeConnectedAndPresence(connectedAgents, agents), [connectedAgents, agents]);
  const changeSheet = useChangeSheet({
    projectIdHint: data.scope, changesEventKey, annotationsEtag: data.etags?.annotations,
    canvasEtag: data.etags?.canvas, connected, patchDocument, agents: mergedAgents,
    enabled: capabilities.canManageChanges,
  });
  const workspaceActivity = useMemo(() => deriveWorkspaceAgentActivity({ canCollaborateAgent: capabilities.canCollaborateAgent, presenceAgents: agents, connectedAgents, changeItems: changeSheet.state.items, changeBatches: changeSheet.state.batches, model }), [capabilities.canCollaborateAgent, agents, connectedAgents, changeSheet.state.items, changeSheet.state.batches, model]);
  const changeItemsByAnnotationId = useMemo(() => {
    const map = new Map();
    for (const item of changeSheet.state.items) {
      if (item.kind === 'comment' && item.annotationId) {
        map.set(item.annotationId, item);
      }
    }
    return map;
  }, [changeSheet.state.items]);
  const reviewBridgeRef = useRef({});
  const companionVoiceRef = useRef(null);
  const voice = useVoiceComment({
    serverMode: capabilities.serverMode, voiceSummarizeEnabled: Boolean(data?.runtime?.voiceSummarizeEnabled), voiceSummarizeProtocol: data?.runtime?.voiceSummarizeProtocol ?? null, voiceSttSource: data?.runtime?.voiceSttSource ?? 'none', browserStt: data?.runtime?.browserStt ?? null, currentSceneTabId: current.id, mode, showTransientStatus,
    onCommitVoice: payload => (payload?.snapshot?.targetKind === 'prompt' ? companionVoiceRef.current?.(payload) : reviewBridgeRef.current.commitVoice?.(payload)),
    onFallbackToText: snap => reviewBridgeRef.current.fallbackVoiceToText?.(snap),
    onJumpToVoice: snap => { if (snap?.sceneTabId && snap.sceneTabId !== current.id) { const entry = resolveSceneEntryById(snap.sceneTabId, entries); if (entry) chooseScene(entry); } const note = snap?.targetKind === 'reply' && snap.replyNoteId ? reviewBridgeRef.current.stored?.find(item => item.id === snap.replyNoteId) : null; if (note) void reviewBridgeRef.current.open?.(note, false, locateBoard, true); else if (snap?.anchor?.scene) locateBoard(snap.anchor.scene); },
  });

  const canvasHistory = useCanvasHistory({
    getLatestSnapshot: () => patchDocument.getLatestSnapshot?.() ?? { data, etags: data.etags ?? {} },
    canEditCanvas: capabilities.canEditCanvas,
    canWriteAnnotation: capabilities.canWriteAnnotation,
    isPublicReview,
    onAfterRestore: command => {
      const targetScene = resolveRestoreSceneTarget({ command, currentId: current.id, entries, sceneBoards: scene?.boards ?? [], model });
      if (targetScene) chooseScene(targetScene);
    },
  });
  useEffect(() => {
    pruneDeliveredSheetCommands(canvasHistory.engine, changeSheet.state.items, changeItemsByAnnotationId);
  }, [changeSheet.state.items, changeItemsByAnnotationId, canvasHistory.engine]);

  const review = useCanvasReview({
    data, patchDocument, storage: storage(), selectBoard, boards: model.boards, bridges, mode, selected,
    changeItemsByAnnotationId, capabilities, voice, currentSceneTabId: current.id, historyEngine: canvasHistory.engine,
    onDirectDispatchComment: capabilities.canCollaborateAgent ? handleDirectDispatchComment : undefined,
    onRecallItem: capabilities.canManageChanges ? (id => changeSheet.recallItems([id])) : undefined,
    onDismissActive: () => {
      if (changeSheet.state.selectedItemId) { ++locating.current; changeSheet.selectItem(null); }
    },
  });
  reviewBridgeRef.current = review;
  const handleRestoreWithScene = useCallback((ids, entry, redo) => {
    handleRestoreProperty(ids, entry, redo);
    applySceneRestoreTransition(entry, redo, { currentId: current.id, entries, chooseScene });
  }, [handleRestoreProperty, chooseScene, current.id, entries]);
  const history = usePropertyHistory(data, patchDocument, {
    onRestore: handleRestoreWithScene,
    historyEngine: canvasHistory.engine,
    sceneScopeId: current.id,
  });
  const boardMoves = useBoardMoves(data, model, patchDocument, {
    historyEngine: canvasHistory.engine,
    sceneScopeId: current.id,
    createMoveCommand: ({ entry, sceneScopeId }) => createBoardMoveCommand({
      entry,
      sceneScopeId,
      patchDocument,
      getModel: () => model,
    }),
  });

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
    historyEngine: canvasHistory.engine,
    sceneScopeId: current.id,
  });
  const hasInspector = capabilities.canEditCanvas
    ? (mode === 'edit'
      ? (Boolean(styles.element) || (showingBoard && (Boolean(board) || Boolean(sectionItem))))
      : (mode === 'preview' && (Boolean(board) || Boolean(sectionItem) || selectedBoardIds.length >= 2)))
    : (capabilities.canManageScenarios && mode === 'preview' && Boolean(board) && Boolean(selected));
  const floating = !inspectorPinned && !drawerLayout && (mode === 'edit' || showingBoard || !inspectorOpen);
  useFloatingPanel(inspectorRef, floating && inspectorOpen && canvasActive, floatingTarget,
    mode === 'edit' ? styles.anchorRect : null, inspectorMotion, setFloatingHidden, changeSheet.open, floating);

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

  useReviewShortcuts({
    active: canvasActive, mode, changeMode, togglePanels, openHelp,
    canEditCanvas: capabilities.canEditCanvas,
    canWriteAnnotation: capabilities.canWriteAnnotation,
    canManageScenarios: capabilities.canManageScenarios,
    dismissInspector: escapeInspector,
    dismissExpanded: () => clearSelectedChangeItem() || voice.handleEscape() || styles.dismissSelection() || review.dismissExpanded() || companionRef.current?.dismissSceneEntry?.(),
    restore: restoreCanvas,
  });

  useEffect(() => {
    document.title = title;
  }, [title]);

  bindNavigationActions({
    closeNavigationDrawers: () => {
      setNavigation(false);
      setTemporaryScenes(false);
    },
    onLeaveReview: () => review.leave(),
    onSwitchSceneBoard: boardId => {
      setBoardFocus(null);
      setSelectedIds(selectSingleBoard(boardId));
    },
    onLocateBoard: (id, animate) => {
      setSelectedIds(selectSingleBoard(id));
      setBoardFocus({ id, animate });
    },
  });

  bindSelectionActions({
    helpOpen,
    drawerLayout,
    inspectorPinned,
    inspectorOpen,
    showingBoard,
    setInspectorOpen,
    setShowingBoard,
    review,
    styles,
    history,
  });

  bindPanelActions({
    mode,
    selected: selected ?? selectedSection,
    selectedListLength: selectedList.length,
    changeSheet,
    review,
    styles,
    history,
    boardMoves,
    canvasHistory,
    selectBoard,
    changeMode,
    clearSelectedChangeItem,
    clearMultiSelection,
  });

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
    const locateAction = resolveChangeItemLocateAction({ item, model, entries });
    if (locateAction.kind === 'missing') return missing();
    if (locateAction.kind === 'section') {
      review.leave();
      if (locateAction.sceneEntry && locateAction.sceneEntry.id !== current.id) chooseScene(locateAction.sceneEntry);
      setSelectedIds([locateAction.sectionId]);
      return;
    }
    if (locateAction.kind === 'scene') {
      review.leave();
      if (locateAction.sceneEntry.id !== current.id) chooseScene(locateAction.sceneEntry);
      return;
    }
    if (item.kind === 'comment' && mode === 'edit') changeMode('comment');
    if (item.kind === 'style' && mode === 'comment') changeMode('preview');
    if (drawerLayout && item.kind === 'comment') changeSheet.setOpen(false);
    if (item.kind === 'comment') {
      const note = review.stored.find(entry => entry.id === item.annotationId);
      if (!note) return missing();
      const result = await review.open(note, true, locateBoard);
      if (!result?.ok || !result.located) missing();
      else if (capabilities.canCollaborateAgent) companion.focusChangeItem?.(item);
      return;
    }
    review.leave();
    locateBoard(item.sceneId);
    if (item.kind !== 'style') {
      if (capabilities.canCollaborateAgent) companion.focusChangeItem?.(item);
      return;
    }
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
    const { dx, dy } = computeElementLocatePan({
      elementRect: found.rect,
      boardRect: rect,
      viewport,
      bounds,
    });
    if (dx || dy) cameraControlRef.current?.pan(dx, dy);
  }

  const { refreshingBoardIds, refreshingScene, refreshScene, refreshCurrentScene, handleRefreshCurrentPage, suppressedAnnotationBoardIds } = useBoardRefresh({ bridges, changeSheet, styles, board, scene, allBoards: model?.boards, agents });
  const serviceLogin = useServiceLogin({ scope: data.scope, runtimeServices: data.runtime?.services, allBoards: model?.boards, bridges, refreshScene, reviewerEntryOpen, onStatus: showTransientStatus });

  function clearAnnotationHighlights(annotationId) {
    if (!annotationId) return;
    if (review.active === annotationId) review.closeActive();
    if (review.pinHighlight === annotationId) review.setPinHighlight(null);
    if (review.rowHighlight === annotationId) review.setRowHighlight(null);
  }

  async function handleVerifyItem(id) {
    const target = changeSheet.state.items.find(entry => entry.id === id);
    const ok = await changeSheet.verifyItem(id);
    if (ok) clearAnnotationHighlights(target?.annotationId);
    return ok;
  }

  async function handleVerifyNote(note) {
    const item = changeItemsByAnnotationId.get(note?.id);
    if (!item) return false;
    if (changeSheet.state.selectedItemId === item.id) clearSelectedChangeItem();
    const ok = await changeSheet.verifyItem(item.id);
    if (ok) clearAnnotationHighlights(note.id);
    return ok;
  }

  async function handleCompleteNote(note) {
    const item = changeItemsByAnnotationId.get(note?.id);
    if (!item) return Boolean(await review.resolveComment(note?.id));
    if (changeSheet.state.selectedItemId === item.id) clearSelectedChangeItem();
    const ok = await changeSheet.completeItem(item.id);
    if (ok) clearAnnotationHighlights(note.id);
    return ok;
  }

  const sessionActions = useAgentSessionActions({ onNotify: showTransientStatus });
  const agentLaunch = useAgentLaunch({ connected, enabled: capabilities.canCollaborateAgent, storage: storage(), onNotify: showTransientStatus });

  const {
    activeSelectedTargetAgentId, selectedBoardTargetAgentId, pendingTargetPick, setPendingTargetPick,
    hasWakeableAgent, targetResolution, commentTargetAgent, commentNeedsAgentPick, inspectorTargetAgent,
    changeSheetAgents, dispatchTargetItems, handleLaunchedSession, handleNotifyAgent, handleSelectTargetAgent,
  } = useAgentSelection({
    mergedAgents, changeSheet, review, styles, tabs, model, entries,
    selected, board, currentGroupId: current.id, currentGroupTitle: current.title,
    canCreateSession: capabilities.canCollaborateAgent && agentLaunch.available,
    showTransientStatus, clearBrowserStatus,
  });

  const backlogItems = useMemo(() => selectChangeSheetBacklogItems(changeSheet.state), [changeSheet.state]);
  const showChangeSheetEntry = capabilities.canManageChanges && shouldShowChangeSheetEntry({
    state: changeSheet.state,
    backlogItems,
    reviewStored: review.stored,
  });
  const hasChangeSheetError = hasChangeSheetDeliveryFallback(changeSheet.state);
  const hasActiveDelivery = Boolean(
    changeSheet.state.delivery?.inFlight
    || changeSheet.state.items.some(item => item.unifiedState === 'queued' || item.unifiedState === 'processing'),
  );

  useEffect(() => {
    if (changeSheet.open && !showChangeSheetEntry && !pendingTargetPick) {
      changeSheet.setOpen(false);
    }
  }, [changeSheet.open, showChangeSheetEntry, pendingTargetPick, changeSheet.setOpen]);

  const directLaunchContext = useMemo(() => ({
    launchState: agentLaunch,
    currentGroupId: current.id,
    currentGroupTitle: current.title,
    storage: storage(),
  }), [agentLaunch, current.id, current.title]);

  async function handleDirectDispatchComment(annotationId, targetAgentId = null, options = null) {
    if (!capabilities.canCollaborateAgent || !annotationId) return { ok: false };
    if (options?.launchConfig && agentLaunch.launchSession) {
      const boardId = options.boardId ?? selected ?? null;
      const inferredGroupId = (boardId && model?.groupOf?.(boardId)) || current.id || null;
      const inferredGroupTitle = entries.find(entry => entry.id === inferredGroupId)?.title ?? current.title ?? null;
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
      itemIds: [`comment:${annotationId}`], refreshFirst: true, targetAgentId,
      createNewSession: Boolean(options?.createNewSession),
      onDispatched: () => { if (review.active === annotationId) review.closeActive(); else review.leave(); },
    });
    if (ok) { if (review.active === annotationId) review.closeActive(); else review.leave(); }
    return { ok };
  }

  const sceneActions = useSceneActions({
    data,
    model,
    history,
    current,
    entries: sceneNav.entries,
    chooseScene,
    selectedList,
    onClearSelection: () => handleSelectBoard(null, true),
  });
  const companionRef = useRef(null);
  const handleSwitchSceneNav = target => { chooseScene(target); if (target?.id && !String(target.id).startsWith(':')) companionRef.current?.activateSceneEntry?.(target.id); };
  const scenes = <Scenes scope={data.scope} current={current} onSwitch={handleSwitchSceneNav} onPrewarmScene={target => { if (target?.id && target.id !== current.id) void bridges?.prewarmBoardSnapshots?.(model.scene(target.id)?.boards?.map(b => b.id)); }} onRenameGroup={capabilities.canEditCanvas ? sceneActions.renameScene : undefined} onUpdateGroupIcon={capabilities.canEditCanvas ? sceneActions.updateSceneIcon : undefined} onDeleteGroup={capabilities.canEditCanvas ? sceneActions.deleteScene : undefined} onReorderGroups={capabilities.canEditCanvas ? sceneActions.reorderScenes : undefined} onRenameCategory={capabilities.canEditCanvas ? sceneActions.renameCategory : undefined} onDeleteCategory={capabilities.canEditCanvas ? sceneActions.deleteCategory : undefined} onMoveSceneToCategory={capabilities.canEditCanvas ? sceneActions.moveSceneToCategory : undefined} groups={model.navigation} editingId={sceneActions.editingSceneId} onEditingIdChange={sceneActions.setEditingSceneId} sceneActivityById={workspaceActivity.sceneActivityById} categoryActivityById={workspaceActivity.categoryActivityById} settledSceneIds={workspaceActivity.settledSceneIds} canCollaborateAgent={capabilities.canCollaborateAgent} />;
  const inspectorClose = <ToolButton size={16} label="关闭检查器" icon="X" className="workspace-inspector-close" onClick={closeInspector} />;
  const inspectorActions = <>
    {(mode === 'edit' || showingBoard) && <ToolButton size={16} label={inspectorPinned ? '取消固定' : '固定到右侧'} icon={inspectorPinned ? 'PinOff' : 'Pin'} morph="pin"
      selected={inspectorPinned} onClick={toggleInspectorPin} />}
    {inspectorClose}
  </>;
  const statusToast = browserStatus || directPromptToast;

  const expandBoard = useExpandBoard({ data, model, scene, styles, history, patchDocument, locateBoard, changeMode, showTransientStatus });
  const companionSuppressedBoardIds = useMemo(() => new Set([...refreshingBoardIds, ...workspaceActivity.activeGlowBoardIds]), [refreshingBoardIds, workspaceActivity.activeGlowBoardIds]);
  const companion = useCompanionWorkspace({
    canvasActive, overlays, connected, canCollaborateAgent: capabilities.canCollaborateAgent, isPublicReview, mode,
    current, scene, model, bridges, styles, review, changeSheet, mergedAgents,
    activeAgents: workspaceActivity.effectiveAgents, suppressedBoardIds: companionSuppressedBoardIds,
    targetAgent: inspectorTargetAgent ?? commentTargetAgent,
    agentLaunch, storage: storage(), voice, selectedBoardIds, selectedSection,
    editingSceneId: sceneActions.editingSceneId, isSceneWorking: Boolean(workspaceActivity.sceneActivityById[current.id]?.active),
    settledSceneIds: workspaceActivity.settledSceneIds,
    dispatchTargetItems, handleSelectTargetAgent, handleLaunchedSession, handleVerifyItem, locateBoard, cameraControlRef, showTransientStatus,
  });
  companionRef.current = companion;
  companionVoiceRef.current = companion.handlePromptVoiceResult;

  const inspector = <WorkspaceInspector mode={mode} showingBoard={showingBoard} styles={styles} fileError={fileError} history={history} boardMoves={boardMoves} data={data} model={model} bridges={bridges} selected={selected} selectedBoardIds={selectedBoardIds} selectedSection={selectedSection} board={board} sectionItem={sectionItem} titleFocusRequest={titleFocusRequest} expandBoard={expandBoard} canEditCanvas={capabilities.canEditCanvas} canManageScenarios={capabilities.canManageScenarios} />;
  const scenePanelHeader = <ScenePanelHeader onToggle={toggleScenePanel} narrow={drawerLayout} onCreateScene={capabilities.canEditCanvas ? sceneActions.createScene : undefined} onCreateCategory={capabilities.canEditCanvas ? sceneActions.createCategory : undefined} />;
  const emptyGuide = <EmptyScenesGuide canEditCanvas={capabilities.canEditCanvas} onCreateScene={sceneActions.createScene} />;
  const scenePanelContent = <>
    <WorkspaceSlot name="left-entry" registry={slots} />
    <div className="workspace-scene-directory">{entries.length === 0 ? emptyGuide : scenes}</div>
    <WorkspaceSlot name="left-footer" registry={slots} />
  </>;
  const globalSettingsSections = useGlobalSettingsSections({ serverMode: capabilities.serverMode, voiceSummarizeEnabled: Boolean(data?.runtime?.voiceSummarizeEnabled), voiceSummarizeSource: data?.runtime?.voiceSummarizeSource ?? 'none', voiceSttSource: data?.runtime?.voiceSttSource ?? 'none', browserStt: data?.runtime?.browserStt ?? null });
  return <div className="workspace">
    <main className="workspace-core" data-right-dock={capabilities.canCollaborateAgent && rightDockOpen && slots.has('right-dock') || undefined}
      style={{ '--workspace-scene-width': scenePanel.size + 'px' }}>
      <WorkspaceHeader title={title} scenesOpen={drawerLayout ? navigation : desktopScenesOpen || temporaryScenes}
        onToggleScenes={toggleScenePanel} narrow={drawerLayout} sceneId={current.id} onStatus={setBrowserStatus} serviceLogin={serviceLogin.headerAction}
        globalSettings={<div className="workspace-top-action-chip" data-testid="comment-author-chip"
          onClick={event => event.stopPropagation()}>
          <GlobalSettingsMenu profile={review.authorProfile}
            onChangeName={review.changeAuthorName} onSelectPreset={review.selectAuthorPreset}
            onUploadFile={review.uploadAuthorAvatar} onResetAvatar={review.resetAuthorAvatar}
            sections={globalSettingsSections}
            placement="below" alignment="end" />
        </div>} />
      <WorkspaceTabs registry={TabRegistry} tabs={tabs} hidden />
      {/* 标签条暂时隐藏期间 #workspace-tab-canvas 不存在，aria-labelledby 会指向空 id，改为直接命名；标签条恢复后改回 aria-labelledby="workspace-tab-canvas"。 */}
      <section className="canvas-scene-slot" role="tabpanel" id="workspace-panel-canvas" aria-label="画布"
        inert={!canvasActive}>
        {voice.shouldShowBeacon(review.active) && <VoiceRecordingBeacon elapsedMs={voice.state.elapsedMs} onJumpBack={voice.jumpBack} />}
        {capabilities.canCollaborateAgent && <EmptySceneAgentBanner scene={scene} agents={workspaceActivity.emptySceneAgentsById[current.id]} canCollaborateAgent={capabilities.canCollaborateAgent} />}
        <Canvas data={data} model={model} onChooseScene={chooseScene} scene={scene} agents={agents} connectedAgents={connectedAgents} derivedAgents={workspaceActivity.effectiveAgents} activeGlowBoardIds={workspaceActivity.activeGlowBoardIds}
            changeItems={changeSheet.state.items} changeBatches={workspaceActivity.effectiveChangeBatches} selected={selectedList}
            inspectedBoardId={inspectorOpen && showingBoard ? (selectedList.length >= 2 ? selectedList : (selected ?? selectedSection)) : null}
            onSelect={(next, user, opts) => { if (!next && user !== false) companionRef.current?.dismissSceneEntry?.(); handleSelectBoard(next, user, opts); }}
            onUnbridgedEditAttempt={handleUnbridgedEditAttempt}
            onDeleteSelected={handleDeleteSelectedBoards}
            onInspectBoard={capabilities.canEditCanvas || capabilities.canManageScenarios ? inspectBoard : undefined} title={current.title}
            active={canvasActive} overlays={overlays} onToggleOverlays={toggleOverlays}
            isPublicReview={capabilities.serverMode === 'public-review'}
            suppressedBoardIds={suppressedAnnotationBoardIds}
            mode={mode} onMode={changeMode} review={review} bridges={bridges} runtime={data.runtime} previews={previews}
            inspecting={styles.inspecting} boardFocus={boardFocus}
            mobile={drawerLayout}
            cameraControlRef={cameraControlRef}
            worldPinLayer={companion.worldPinLayer}
            changeItemsByAnnotationId={changeItemsByAnnotationId}
            hasWakeableAgent={capabilities.canCollaborateAgent && hasWakeableAgent} canCreateSession={capabilities.canCollaborateAgent && agentLaunch.available}
            directTargetAgent={capabilities.canCollaborateAgent ? commentTargetAgent : null} directNeedsAgentPick={capabilities.canCollaborateAgent && commentNeedsAgentPick} directLaunchContext={capabilities.canCollaborateAgent ? directLaunchContext : null} directAgents={capabilities.canCollaborateAgent ? mergedAgents : []} onSelectDirectTargetAgent={capabilities.canCollaborateAgent ? handleSelectTargetAgent : null}
            onMarkVerified={capabilities.canManageAnnotation ? handleVerifyNote : undefined} onCompleteComment={capabilities.canManageAnnotation ? handleCompleteNote : undefined}
            onMarkHandled={capabilities.canManageChanges && capabilities.canManageAnnotation ? (note => { const item = changeItemsByAnnotationId.get(note?.id); if (item) void changeSheet.markHandled([item.id]); }) : undefined}
            onRefreshScene={refreshCurrentScene}
            refreshingScene={refreshingScene}
            onRefreshAll={refreshData}
            onExpandElement={capabilities.canEditCanvas ? expandBoard.expandSelectedElement : null}
            expandingElement={expandBoard.expanding}
            onResumeInterruptedBoard={capabilities.canCollaborateAgent ? companion.handleResumeInterruptedBoard : null}
            onFreeCanvasChat={capabilities.canCollaborateAgent && !isPublicReview ? companion.openFreeCanvasChat : null}
            statusControls={statusControls} history={styles.element ? styles : history} propertyHistory={history} styleHistory={styles} historyEngine={canvasHistory.engine} historyNotice={canvasHistory.notice} onHelp={openHelp}
            scope={data.scope} cameraSession={cameraSession}
            boardMoves={boardMoves} restoreCanvas={restoreCanvas} canMoveBoards={capabilities.canEditCanvas}
            canWriteAnnotation={capabilities.canWriteAnnotation} canCollaborateAgent={capabilities.canCollaborateAgent} canManageScenarios={capabilities.canManageScenarios}
            cameraOrigin={cameraOrigin.current} initialView={current.id === model.initialGroup ? data.layout?.view : undefined}
            changeSheetTrigger={showChangeSheetEntry ? <ChangeSheetToolbarButton
              count={backlogItems.length}
              open={canvasActive && changeSheet.open}
              hasError={hasChangeSheetError}
              onToggle={() => {
                if (!canvasActive) {
                  tabs.activate(canvasTabId);
                  changeSheet.setOpen(true);
                  return;
                }
                changeSheet.toggleOpen();
              }}
            /> : null} />
        {!drawerLayout && hasInspector && <MotionPanel id="canvas-inspector" panelRef={inspectorRef}
          className={'desktop-panel desktop-panel--' + (floating ? 'floating' : 'right')}
          data-viewport-edge={floating ? undefined : 'right'}
          preset={floating ? MOTION_PRESETS.panelFloating : MOTION_PRESETS.panelRight}
          visible={inspectorOpen && (mode !== 'preview' || showingBoard) && (mode !== 'edit' || Boolean(styles.element) || showingBoard) && !(floating && floatingHidden)}>
          {!floating && <ResizeHandle isReversed resizable={editorPanel} label="调整检查器宽度"><></></ResizeHandle>}
          <LayoutPanel padding={0} isScrollable={false} resizable={floating ? undefined : editorPanel} role="complementary" label="检查器"
            className="desktop-panel-surface workspace-inspector">
            <PanelClose.Provider value={inspectorActions}>{inspector}</PanelClose.Provider>
          </LayoutPanel>
        </MotionPanel>}
      </section>
      <WorkspaceTabPanels registry={TabRegistry} tabs={tabs} />
      <RightDock open={capabilities.canCollaborateAgent && rightDockOpen} registry={slots} />
      <CompanionFloatSlot registry={slots} />
      {companion.overlay}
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
      showConnectionStatus={false} />
    <Presence show={canvasActive && capabilities.canManageChanges && changeSheet.open} motion="sheet" className="change-sheet-popover-layer">
      <UnifiedChangeSheet
        styles={styles} review={review} narrow={drawerLayout}
        state={changeSheet.state}
        authorProfile={review.authorProfile}
        projectName={title}
        targetMode={selectedBoardTargetAgentId && targetResolution.mode === 'pick' ? 'auto' : targetResolution.mode}
        agents={changeSheetAgents}
        selectedTargetAgentId={selectedBoardTargetAgentId ?? targetResolution.agentId ?? null}
        onSelectTargetAgent={handleSelectTargetAgent}
        pickingTarget={Boolean(pendingTargetPick)}
        missingTargetIds={changeSheet.missingTargetIds}
        otherPageIds={changeSheet.otherPageIds}
        backlogOnly
        launchState={agentLaunch}
        currentGroupId={current.id}
        currentGroupTitle={current.title}
        storage={storage()}
        onLaunched={res => { handleLaunchedSession(res, selected); void changeSheet.refresh(); }}
        onClose={() => { clearSelectedChangeItem(); setPendingTargetPick(null); changeSheet.setOpen(false); }}
        onLocateItem={item => void handleLocateChangeItem(item)}
        onDeselectItem={clearSelectedChangeItem}
        onNotifyAgent={handleNotifyAgent}
        onRecallItems={id => changeSheet.recallItems([id])}
        onRetryBatch={batchId => void changeSheet.retryBatch(batchId)}
        onSupersedeBatch={batchId => void changeSheet.supersedeBatch(batchId)}
        onRefreshCurrentPage={handleRefreshCurrentPage}
        onVerifyItem={id => void handleVerifyItem(id)} onMarkHandled={id => void changeSheet.markHandled([id])}
        onCompleteItem={async item => {
          if (changeSheet.state.selectedItemId === item.id) clearSelectedChangeItem();
          const ok = await changeSheet.completeItem(item.id);
          if (ok && item.kind === 'style' && item.sceneId) {
            const remaining = filterRemainingPendingStyleItems(changeSheet.getLatestItems(), {
              sceneId: item.sceneId,
              excludedItemId: item.id,
            });
            styles.pruneDeliveredForScene?.(item.sceneId, remaining);
          }
        }}
        onAddFollowUpReply={(item, text) => changeSheet.addFollowUpReply(item, text, review.authorProfile)}
        onDeleteStyleItem={async item => {
          if (changeSheet.state.selectedItemId === item.id) clearSelectedChangeItem();
          const allowDelivered = Boolean((item.deliveredRevision ?? 0) > 0 || item.status !== 'pending');
          const ok = await changeSheet.deleteStyleItem(item.id, { allowDelivered });
          if (ok && item.sceneId) {
            if (!allowDelivered) {
              styles.recordDeleteStyleItem?.(item);
              styles.clearDeletedStylePreview?.(item);
            }
            const remaining = filterRemainingPendingStyleItems(changeSheet.getLatestItems(), { sceneId: item.sceneId, excludedItemId: item.id });
            styles.pruneDeliveredForScene?.(item.sceneId, remaining, { preserveDeleteHistory: !allowDelivered });
          }
        }}
        onDeleteCommentItem={item => {
          if (changeSheet.state.selectedItemId === item.id) clearSelectedChangeItem();
          review.requestDelete({ id: item.annotationId });
        }}
        onChangeAuthorName={review.changeAuthorName}
        onSelectAuthorPreset={review.selectAuthorPreset}
        onUploadAuthorAvatar={review.uploadAuthorAvatar}
        onResetAuthorAvatar={review.resetAuthorAvatar}
      />
    </Presence>
    <ShortcutGuide open={helpOpen} setOpen={setHelpOpen} capabilities={capabilities} />
    <ServiceLoginOverlay login={serviceLogin} />
    {reviewerEntryOpen && <PublicReviewerEntryDialog isOpen profile={review.authorProfile} defaultName={review.defaultAuthorName}
      onChangeName={review.changeAuthorName} onSelectPreset={review.selectAuthorPreset}
      onUploadFile={review.uploadAuthorAvatar} onResetAvatar={review.resetAuthorAvatar}
      onEnter={() => { review.confirmAuthorProfile?.(); confirmReviewerEntry(storage(), data.scope); setReviewerEntryOpen(false); }} />}
    <LiquidGlassDefs />
  </div>;
}

function CanvasApp() {
  const state = useCanvasData();
  if (state.authRequired) return <PublicAuthGate onSubmit={state.submitAuthToken} error={state.authError} pending={state.authPending} />;
  if (state.data) return <Workspace key={state.data.scope} data={state.data} refreshData={state.refresh} agents={state.agents} connectedAgents={state.connectedAgents} previews={state.previews} oversizedServices={state.oversizedServices} patchDocument={state.patchDocument} fileError={state.error} connected={state.connected} changesEventKey={state.changesEventKey} />;
  return <Center axis="both" minHeight="100dvh" padding={4}>
    {state.error ? <StateView kind="canvas-open-failed" diagnostic={{ project: projectSlugFromLocation(), summary: state.error }} onReload={() => window.location.reload()} onBackToProjects={() => { window.location.href = '/'; }} /> : <Text role="status">正在读取场景…</Text>}
  </Center>;
}

function App() {
  const { mode } = useSyncExternalStore(themeStore.subscribe, themeStore.getSnapshot);
  const { fontSize } = useSyncExternalStore(preferencesStore.subscribe, preferencesStore.getSnapshot);
  const slug = projectSlugFromLocation();

  return <MiYooProvider theme={canvasTheme} mode={mode}>
    <SizeProvider value={fontSize === 'standard' ? 'md' : 'lg'}>
      <ErrorBoundary kind={slug ? 'canvas-open-failed' : 'project-list-failed'} project={slug}>
        {slug ? <CanvasApp /> : <ProjectListPage />}
      </ErrorBoundary>
    </SizeProvider>
  </MiYooProvider>;
}

installInputModalityListeners(document);
document.addEventListener('DOMContentLoaded', () => {
  createRoot(document.getElementById('workspace')).render(<App />);
}, { once: true });
