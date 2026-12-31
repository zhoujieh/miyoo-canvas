// @ts-check
import React, { Suspense, lazy, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Center, LayoutPanel as RawLayoutPanel, Text as RawText } from './ui/workspace-controls';
import { Canvas as RawCanvas } from './canvas/canvas';
import { BACK_BOUNDARY_NOTICE, useBoardBridges } from './board/board-bridge';
import { useBoardMoves, useCanvasData } from './canvas/canvas-data';
import { useCanvasHistory } from './history/use-canvas-history';
import { createBoardMoveCommand } from './history/canvas-commands.mjs';
import { pruneDeliveredSheetCommands } from './history/comment-commands.mjs';
import { mergeConnectedAndPresence } from './agents/agent-target.mjs';
import { deriveWorkspaceAgentActivity } from './agents/agent-activity-selector.mjs';
import { shouldShowEmptyCanvasChat } from './agents/companion-workspace-model.mjs';
import { EmptySceneAgentBanner as RawEmptySceneAgentBanner } from './agents/empty-scene-agent-banner';
import { useAgentSessionActions } from './agents/agent-session-manager';
import { useAgentLaunch } from './agents/use-agent-launch';
import { useCompanionWorkspace } from './agents/use-companion-workspace';
import { useCanvasReview } from './review/canvas-review';
import { useVoiceComment } from './review/use-voice-comment';
import { usePropertyHistory } from './board/use-property-history.mjs';
import { useReviewShortcuts } from './review/review-shortcuts.mjs';
import { consumeConnectProxyResume } from './board/direct-board-connect.mjs';
import { useFloatingPanel } from './workspace/floating-panel.jsx';
import { Scenes } from './workspace/scene-nav';
import { formatProjectDisplayTitle } from './workspace/project-list-model.mjs';
import { WorkspaceShell } from './workspace/workspace-shell';
import { useWorkspaceExtensions } from './workspace/use-workspace-extensions';
import { useWorkspaceLayout } from './workspace/use-workspace-layout';
import { workspaceLeftTopSlots, workspaceNewMenu, workspaceRightPanes, workspaceSlots } from './workspace/workspace-slots';
import { isEmbeddedHostBrowser } from './workspace/host-browser.mjs';
import { createCommandBus } from './lib/command-bus.mjs';
import { useStoreSelector } from './lib/create-store.mjs';
import { countChangeSheetEntryItems, hasChangeSheetDeliveryFallback, isChangeSheetVisibleInViewport, selectChangeSheetBacklogItems, toggleChangeSheetInViewport } from './inspector/change-sheet-visibility.mjs';
import { ChangeSheetToolbarButton as RawChangeSheetToolbarButton } from './inspector/change-sheet-trigger';
import { useChangeSheet } from './inspector/use-change-sheet';
import { useStyleDrafts } from './inspector/style-drafts';
import { PanelClose, ToolButton as RawToolButton } from './ui/workspace-ui';
import { MOTION_PRESETS, MotionPanel as RawMotionPanel } from './ui/motion';
import { projectSlugFromLocation } from './canvas/project-path.mjs';
import { resolveRestoreSceneTarget, resolveSceneEntryById } from './workspace/scene-navigation-model.mjs';
import { EmptyScenesGuide } from './workspace/empty-scenes-guide';
import { WorkspaceChangeSheetContent, createWorkspaceNoteHandlers, locateWorkspaceChangeItem } from './workspace/workspace-change-sheet';
import { applySceneRestoreTransition, useSceneActions, useSceneNavigation } from './workspace/use-scene-navigation';
import { useSelectionMode } from './workspace/use-selection-mode';
import { usePanelToggles } from './workspace/use-panel-toggles';
import { useBoardRefresh } from './workspace/use-board-refresh';
import { useServiceLogin } from './workspace/use-service-login';
import { useAgentSelection } from './workspace/use-agent-selection';
import { createCapabilityGate } from './workspace/capabilities.mjs';
import { confirmReviewerEntry, hasConfirmedReviewerEntry, shouldShowReviewerEntry } from './review/review-author.mjs';
import { useExpandBoard } from './flow/use-expand-board';
import { useFrameCreation } from './frame/use-frame-creation';
import { FigmaImportOverlays, useFigmaImportController } from './figma/use-figma-import-controller';
import { WORKSPACE_COMMANDS, createWorkspaceStore } from './workspace/workspace-store.mjs';
import {
  clearWorkspaceSelectedChangeItem,
  dispatchWorkspaceComment,
  useOpenExternalBrowser,
  useWorkspaceBusWiring,
  useWorkspaceRightTabSync,
  useWorkspaceTransientStatus,
} from './workspace/use-workspace-bus-wiring';
import './tokens.css';
import './workspace.css';
import './ui/shell.css';

/** @param {any} c @returns {import('react').ComponentType<any>} */
const asAnyComp = c => c;
const [Canvas, LayoutPanel, Text, EmptySceneAgentBanner, ChangeSheetToolbarButton, ToolButton, MotionPanel] = [
  RawCanvas, RawLayoutPanel, RawText, RawEmptySceneAgentBanner, RawChangeSheetToolbarButton, RawToolButton, RawMotionPanel,
].map(asAnyComp);
const VoiceRecordingBeacon = /** @type {import('react').ComponentType<any>} */ (lazy(() => import('./ui/voice-pill').then(m => ({ default: m.VoiceRecordingBeacon }))));
const EmptyCanvasChatLanding = /** @type {import('react').ComponentType<any>} */ (lazy(() => import('./agents/empty-canvas-chat').then(m => ({ default: m.EmptyCanvasChatLanding }))));
const ShortcutGuide = /** @type {import('react').ComponentType<any>} */ (lazy(() => import('./review/review-tools').then(m => ({ default: m.ShortcutGuide }))));
const StateView = /** @type {import('react').ComponentType<any>} */ (lazy(() => import('./ui/state-view').then(m => ({ default: m.StateView }))));
const GlobalSettingsMenu = /** @type {import('react').ComponentType<any>} */ (lazy(() => import('./workspace/global-settings-menu').then(m => ({ default: m.GlobalSettingsMenu }))));
const WorkspaceInspector = /** @type {import('react').ComponentType<any>} */ (lazy(() => import('./workspace/workspace-inspector').then(m => ({ default: m.WorkspaceInspector }))));
const ServiceLoginOverlay = /** @type {import('react').ComponentType<any>} */ (lazy(() => import('./workspace/service-login-modal').then(m => ({ default: m.ServiceLoginOverlay }))));
const PublicAuthGate = /** @type {import('react').ComponentType<any>} */ (lazy(() => import('./workspace/public-review-gates').then(m => ({ default: m.PublicAuthGate }))));
const PublicReviewerEntryDialog = /** @type {import('react').ComponentType<any>} */ (lazy(() => import('./workspace/public-review-gates').then(m => ({ default: m.PublicReviewerEntryDialog }))));
const EMPTY_AGENTS = /** @type {readonly any[]} */ (Object.freeze([]));

function storage() { try { return window.localStorage; } catch { return undefined; } }
function sessionStorageSafe() { try { return window.sessionStorage; } catch { return undefined; } }

/** @param {any} props */
function WorkspaceOverlaysFooter({ helpOpen, setHelpOpen, capabilities, serviceLogin, overlaysNode, figmaImport, reviewerEntryOpen, setReviewerEntryOpen, review, scope }) {
  return (
    <>
      {helpOpen && <Suspense fallback={null}><ShortcutGuide open={helpOpen} setOpen={setHelpOpen} capabilities={capabilities} /></Suspense>}
      {(serviceLogin.guideOpen || Boolean(serviceLogin.activeService)) && <Suspense fallback={null}><ServiceLoginOverlay login={serviceLogin} /></Suspense>}
      {overlaysNode}
      <FigmaImportOverlays controller={figmaImport} />
      {reviewerEntryOpen && (
        <Suspense fallback={null}>
          <PublicReviewerEntryDialog isOpen profile={review.authorProfile} defaultName={review.defaultAuthorName}
            onChangeName={review.changeAuthorName} onSelectPreset={review.selectAuthorPreset}
            onUploadFile={review.uploadAuthorAvatar} onResetAvatar={review.resetAuthorAvatar}
            onEnter={() => { review.confirmAuthorProfile?.(); confirmReviewerEntry(storage(), scope); setReviewerEntryOpen(false); }} />
        </Suspense>
      )}
    </>
  );
}

/** @param {any} props */
function Workspace({
  data, patchDocument, refreshData, fileError, connected, changesEventKey = 0, requirementBoardEventKey = 0, componentLibraryEventKey = 0, componentLibraryRecommendation = null,
  agents = [], connectedAgents = [], previews = [],
  slots = workspaceSlots, leftTopSlots = workspaceLeftTopSlots, rightPanes = workspaceRightPanes, newMenu = workspaceNewMenu,
}) {
  const [workspaceStore] = useState(() => createWorkspaceStore(data.scope));
  const [commandBus] = useState(() => createCommandBus());
  const capabilities = useMemo(() => createCapabilityGate(data.runtime), [data.runtime]);
  const isPublicReview = capabilities.serverMode === 'public-review';
  const [reviewerEntryOpen, setReviewerEntryOpen] = useState(() => shouldShowReviewerEntry({
    serverMode: capabilities.serverMode, canWriteAnnotation: capabilities.canWriteAnnotation,
    confirmed: hasConfirmedReviewerEntry(storage(), data.scope),
  }));
  const rawTitle = data.view.title ?? 'MiYoo 画布';
  const iteration = typeof data.view.iteration === 'string' ? data.view.iteration.trim() : '';
  const title = formatProjectDisplayTitle(rawTitle, iteration) || rawTitle;
  const [connectResume] = useState(() => consumeConnectProxyResume(sessionStorageSafe(), data.scope));
  const { browserStatus, clearBrowserStatus, showTransientStatus } = useWorkspaceTransientStatus();
  const hasActiveOverlay = useStoreSelector(workspaceStore, s => Boolean(s.activeOverlayId));

  const bridges = useBoardBridges({ isPublicReview });
  useEffect(() => { const off = bridges.onBackBoundary(() => showTransientStatus(BACK_BOUNDARY_NOTICE)); return () => { off?.(); }; }, [bridges, showTransientStatus]);
  const onActivateCanvas = useCallback(() => { commandBus.dispatch(WORKSPACE_COMMANDS.ACTIVATE_CANVAS); }, [commandBus]);

  const sceneNav = useSceneNavigation({ data, storage: storage(), connectResume, commandBus, onActivateCanvas });
  const { model, entries, cameraSession, resumeBoardId, resumeEdit, current, scene, cameraOrigin, cameraControlRef, chooseScene, locateBoard } = sceneNav;

  const extensions = useWorkspaceExtensions({
    rightPanes, leftTopSlots, newMenu, capabilities, isPublicReview, data, model, previews,
    storage: storage(), sessionStorage: sessionStorageSafe(),
    requirementBoardEventKey, componentLibraryEventKey, componentLibraryRecommendation,
    showTransientStatus, projectTitle: title, workspaceStore, commandBus,
  });
  const { rightPaneRegistry, addablePaneItems } = extensions;

  const selectionMode = useSelectionMode({
    data, model, scene, resumeBoardId, resumeEdit, bridges, cameraSession, refreshData,
    sessionStorage: sessionStorageSafe(), showTransientStatus, capabilities, workspaceStore, commandBus,
  });
  const {
    setSelectedIds, selectedList, selectedBoardIds, selectedSection, selected, board, sectionItem, floatingTarget,
    mode, boardFocus, selectBoard, changeMode, handlePickElement, handleSelectBoard, handleUnbridgedEditAttempt,
    handleRestoreProperty, handleDeleteSelectedBoards, directPromptToast,
  } = selectionMode;

  const panelToggles = usePanelToggles({
    storage: storage(), resumeEdit, hasInitialBoard: Boolean(selected), bridges, canvasActive: !hasActiveOverlay, workspaceStore, commandBus,
  });
  const {
    overlays, navigation, setNavigation, helpOpen, setHelpOpen, openHelp, floatingHidden, setFloatingHidden,
    titleFocusRequest, inspectorPinned, inspectorOpen, setInspectorOpen, showingBoard, inspectorRef, inspectorMotion,
    drawerLayout, toggleInspectorPin, toggleScenePanel, togglePanels, toggleOverlays, closeInspector, inspectBoard,
    escapeInspector, restoreCanvas,
  } = panelToggles;

  const layout = useWorkspaceLayout({ storage: storage(), rightPaneRegistry, drawerLayout, scope: data.scope });
  const canvasActive = !hasActiveOverlay && !(!drawerLayout && layout.rightOpen && layout.rightPane?.fullscreen);
  const mergedAgents = useMemo(() => mergeConnectedAndPresence(connectedAgents, agents), [connectedAgents, agents]);
  const changeSheet = useChangeSheet(/** @type {any} */ ({
    projectIdHint: data.scope, changesEventKey, annotationsEtag: data.etags?.annotations,
    canvasEtag: data.etags?.canvas, connected, patchDocument, agents: mergedAgents,
    enabled: capabilities.canManageChanges,
  }));
  const workspaceActivity = useMemo(() => /** @type {any} */ (deriveWorkspaceAgentActivity(/** @type {any} */ ({
    canCollaborateAgent: capabilities.canCollaborateAgent, presenceAgents: agents, connectedAgents,
    changeItems: changeSheet.state.items, changeBatches: changeSheet.state.batches, model,
  }))), [capabilities.canCollaborateAgent, agents, connectedAgents, changeSheet.state.items, changeSheet.state.batches, model]);
  const changeItemsByAnnotationId = useMemo(() => {
    const map = new Map();
    for (const item of changeSheet.state.items) if (item.kind === 'comment' && item.annotationId) map.set(item.annotationId, item);
    return map;
  }, [changeSheet.state.items]);

  /** @type {import('react').MutableRefObject<any>} */ const reviewBridgeRef = useRef({});
  /** @type {import('react').MutableRefObject<any>} */ const companionVoiceRef = useRef(null);
  const voice = useVoiceComment(/** @type {any} */ ({
    serverMode: capabilities.serverMode, voiceSummarizeEnabled: Boolean(data?.runtime?.voiceSummarizeEnabled),
    voiceSummarizeProtocol: data?.runtime?.voiceSummarizeProtocol ?? null, voiceSttSource: data?.runtime?.voiceSttSource ?? 'none',
    browserStt: data?.runtime?.browserStt ?? null, currentSceneTabId: current.id, mode, showTransientStatus,
    onCommitVoice: (/** @type {any} */ payload) => (payload?.snapshot?.targetKind === 'prompt' ? companionVoiceRef.current?.(payload) : reviewBridgeRef.current.commitVoice?.(payload)),
    onFallbackToText: (/** @type {any} */ snap) => reviewBridgeRef.current.fallbackVoiceToText?.(snap),
    onJumpToVoice: (/** @type {any} */ snap) => {
      if (snap?.sceneTabId && snap.sceneTabId !== current.id) { const entry = resolveSceneEntryById(snap.sceneTabId, entries); if (entry) chooseScene(entry); }
      const note = snap?.targetKind === 'reply' && snap.replyNoteId ? reviewBridgeRef.current.stored?.find((/** @type {any} */ item) => item.id === snap.replyNoteId) : null;
      if (note) void reviewBridgeRef.current.open?.(note, false, locateBoard, true);
      else if (snap?.anchor?.scene) locateBoard(snap.anchor.scene);
    },
  }));

  const canvasHistory = useCanvasHistory({
    getLatestSnapshot: () => patchDocument.getLatestSnapshot?.() ?? { data, etags: data.etags ?? {} },
    canEditCanvas: capabilities.canEditCanvas, canWriteAnnotation: capabilities.canWriteAnnotation, isPublicReview,
    onAfterRestore: command => {
      const targetScene = resolveRestoreSceneTarget({ command, currentId: current.id, entries, sceneBoards: scene?.boards ?? [], model });
      if (targetScene) chooseScene(targetScene);
    },
  });
  useEffect(() => { pruneDeliveredSheetCommands(canvasHistory.engine, changeSheet.state.items, changeItemsByAnnotationId); }, [changeSheet.state.items, changeItemsByAnnotationId, canvasHistory.engine]);

  const locating = useRef(0);
  const review = useCanvasReview(/** @type {any} */ ({
    data, patchDocument, storage: storage(), selectBoard, boards: model.boards, bridges, mode, selected,
    changeItemsByAnnotationId, capabilities, voice, currentSceneTabId: current.id, historyEngine: canvasHistory.engine,
    onDirectDispatchComment: capabilities.canCollaborateAgent ? handleDirectDispatchComment : undefined,
    onRecallItem: capabilities.canManageChanges ? ((/** @type {string} */ id) => changeSheet.recallItems([id])) : undefined,
    onDismissActive: () => { if (changeSheet.state.selectedItemId) { ++locating.current; changeSheet.selectItem(null); } },
  }));
  reviewBridgeRef.current = review;

  const handleRestoreWithScene = useCallback((/** @type {string[]} */ ids, /** @type {any} */ entry, /** @type {boolean} */ redo) => {
    handleRestoreProperty(ids, entry, redo);
    applySceneRestoreTransition(entry, redo, { currentId: current.id, entries, chooseScene });
  }, [handleRestoreProperty, chooseScene, current.id, entries]);
  const history = usePropertyHistory(data, patchDocument, /** @type {any} */ ({
    onRestore: handleRestoreWithScene, historyEngine: canvasHistory.engine, sceneScopeId: current.id,
  }));
  const boardMoves = useBoardMoves(data, model, patchDocument, /** @type {any} */ ({
    historyEngine: canvasHistory.engine, sceneScopeId: current.id,
    createMoveCommand: (/** @type {{ entry: any, sceneScopeId: string }} */ { entry, sceneScopeId }) => createBoardMoveCommand({ entry, sceneScopeId, patchDocument, getModel: () => model }),
  }));
  const styles = useStyleDrafts(/** @type {any} */ ({
    bridges, board, locateBoard, mode, active: canvasActive, onPick: handlePickElement,
    onSyncDraftChange: changeSheet.syncStyleChange, onSyncNoteChange: changeSheet.syncStyleNote,
    onSyncClearDrafts: changeSheet.clearPendingStyleDrafts, sheetItems: changeSheet.state.items,
    sheetLoaded: changeSheet.loaded, boards: model.boards, historyEngine: canvasHistory.engine, sceneScopeId: current.id,
  }));

  const hasInspector = capabilities.canEditCanvas
    ? (mode === 'frame'
      || (mode === 'edit' ? (Boolean(styles.element) || (showingBoard && (Boolean(board) || Boolean(sectionItem)))) : (mode === 'preview' && (Boolean(board) || Boolean(sectionItem) || selectedBoardIds.length >= 2))))
    : (capabilities.canManageScenarios && mode === 'preview' && Boolean(board) && Boolean(selected));
  const inspectorVisible = hasInspector && inspectorOpen && (mode !== 'preview' || showingBoard) && (mode !== 'edit' || Boolean(styles.element) || showingBoard);
  const floating = !inspectorPinned && !drawerLayout && (mode === 'edit' || showingBoard || !inspectorOpen);
  useFloatingPanel(inspectorRef, floating && inspectorVisible && canvasActive, floatingTarget,
    mode === 'edit' ? styles.anchorRect : null, inspectorMotion, setFloatingHidden, changeSheet.open, floating);

  const { open: changeSheetOpen, setOpen: setChangeSheetOpen } = changeSheet;
  useWorkspaceRightTabSync({
    drawerLayout, inspectorPinned, inspectorVisible, canManageChanges: capabilities.canManageChanges,
    changeSheetOpen, setChangeSheetOpen, layout,
  });

  const clearSelectedChangeItem = useCallback(() => clearWorkspaceSelectedChangeItem({
    changeSheet, locating, review, styles, bridges,
  }), [changeSheet, review, styles, bridges]);

  useReviewShortcuts(/** @type {any} */ ({
    active: canvasActive, mode, changeMode, togglePanels, toggleOverlays, openHelp,
    canEditCanvas: capabilities.canEditCanvas, canWriteAnnotation: capabilities.canWriteAnnotation,
    canManageScenarios: capabilities.canManageScenarios, dismissInspector: escapeInspector,
    dismissExpanded: () => commandBus.dispatch(WORKSPACE_COMMANDS.ESCAPE_DISMISS_EXPANDED),
    restore: restoreCanvas,
  }));
  useEffect(() => { document.title = title; }, [title]);

  const handleLocateChangeItem = (/** @type {any} */ item) => locateWorkspaceChangeItem(item, {
    locating, changeSheet, clearSelectedChangeItem, review, model, entries, current, chooseScene,
    setSelectedIds, mode, changeMode, drawerLayout, locateBoard, capabilities, companion, bridges, styles, cameraControlRef,
  });
  const { refreshingBoardIds, refreshingScene, refreshScene, refreshCurrentScene, handleRefreshCurrentPage, suppressedAnnotationBoardIds } = useBoardRefresh({ bridges, changeSheet, styles, board, scene, allBoards: model?.boards, agents });
  const serviceLogin = useServiceLogin({ scope: data.scope, runtimeServices: data.runtime?.services, allBoards: model?.boards, selectedBoard: board, isPublicReview, bridges, refreshScene, onConfigSaved: refreshData, reviewerEntryOpen, onStatus: showTransientStatus });
  const { handleVerifyItem, handleVerifyNote, handleCompleteNote } = useMemo(
    () => createWorkspaceNoteHandlers({ review, changeSheet, changeItemsByAnnotationId, clearSelectedChangeItem }),
    [review, changeSheet, changeItemsByAnnotationId, clearSelectedChangeItem],
  );

  useAgentSessionActions(/** @type {any} */ ({ onNotify: showTransientStatus }));
  const agentLaunch = useAgentLaunch(/** @type {any} */ ({ connected, enabled: capabilities.canCollaborateAgent, storage: storage(), onNotify: showTransientStatus }));
  const {
    selectedBoardTargetAgentId, pendingTargetPick, setPendingTargetPick, hasWakeableAgent, targetResolution,
    commentTargetAgent, commentNeedsAgentPick, inspectorTargetAgent, changeSheetAgents, dispatchTargetItems,
    handleLaunchedSession, handleNotifyAgent, handleSelectTargetAgent,
  } = useAgentSelection({
    mergedAgents, changeSheet, review, styles, onActivateCanvas, model, entries, selected, board,
    currentGroupId: current.id, currentGroupTitle: current.title,
    canCreateSession: capabilities.canCollaborateAgent && agentLaunch.available,
    showTransientStatus, clearBrowserStatus,
  });

  const backlogItems = useMemo(() => selectChangeSheetBacklogItems(changeSheet.state), [changeSheet.state]);
  const changeSheetEntryCount = useMemo(() => countChangeSheetEntryItems(/** @type {any} */ ({ state: changeSheet.state, backlogItems, reviewStored: review.stored })), [changeSheet.state, backlogItems, review.stored]);
  const hasChangeSheetError = hasChangeSheetDeliveryFallback(changeSheet.state);
  const showChangeSheetEntry = capabilities.canManageChanges && (!review.pending || hasChangeSheetError) && changeSheetEntryCount > 0;
  const isChangeSheetCurrentlyVisible = isChangeSheetVisibleInViewport({ drawerLayout, open: changeSheet.open, layout });
  const canvasActionsRef = useRef(/** @type {any} */ (null));
  const handleToggleChangeSheet = useCallback(() => {
    const cur = canvasActionsRef.current;
    toggleChangeSheetInViewport({ drawerLayout: cur.drawerLayout, visible: cur.isChangeSheetCurrentlyVisible, changeSheet: cur.changeSheet, layout: cur.layout });
  }, []);
  const handleCanvasSelect = useCallback((/** @type {any} */ next, /** @type {any} */ user, /** @type {any} */ opts) => {
    if (!next && user !== false) canvasActionsRef.current.companion?.dismissSceneEntry?.();
    canvasActionsRef.current.handleSelectBoard(next, user, opts);
  }, []);
  const handleCanvasDeleteSelected = useCallback((/** @type {string[] | null} */ explicitIds) => (
    canvasActionsRef.current.handleDeleteSelectedBoards(canvasActionsRef.current.history, explicitIds)
  ), []);
  const handleCanvasMarkHandled = useCallback((/** @type {any} */ note) => {
    const item = canvasActionsRef.current.changeItemsByAnnotationId.get(note?.id);
    if (item) void canvasActionsRef.current.changeSheet.markHandled([item.id]);
  }, []);
  const changeSheetTrigger = useMemo(
    () => (showChangeSheetEntry ? <ChangeSheetToolbarButton count={changeSheetEntryCount} open={isChangeSheetCurrentlyVisible} hasError={hasChangeSheetError} onToggle={handleToggleChangeSheet} /> : null),
    [showChangeSheetEntry, changeSheetEntryCount, isChangeSheetCurrentlyVisible, hasChangeSheetError, handleToggleChangeSheet],
  );
  useEffect(() => { if (changeSheetOpen && !showChangeSheetEntry && !pendingTargetPick) setChangeSheetOpen(false); }, [changeSheetOpen, showChangeSheetEntry, pendingTargetPick, setChangeSheetOpen]);

  const directLaunchContext = useMemo(() => ({
    launchState: agentLaunch, currentGroupId: current.id, currentGroupTitle: current.title, storage: storage(),
  }), [agentLaunch, current.id, current.title]);

  /** @param {string} annotationId @param {string | null} [targetAgentId] @param {any} [options] */
  function handleDirectDispatchComment(annotationId, targetAgentId = null, options = null) {
    return dispatchWorkspaceComment({
      canCollaborateAgent: capabilities.canCollaborateAgent, agentLaunch, selected, model, entries, current,
      handleLaunchedSession, review, changeSheet, showTransientStatus, dispatchTargetItems,
    }, annotationId, targetAgentId, options);
  }

  const sceneActions = useSceneActions({
    data, model, history, current, entries: sceneNav.entries, chooseScene, selectedList,
    onClearSelection: () => handleSelectBoard(null, true),
  });
  const expandBoard = useExpandBoard(/** @type {any} */ ({ data, model, scene, styles, history, patchDocument, locateBoard, changeMode, showTransientStatus }));
  const frameCreation = useFrameCreation({ data, scene, current, history, changeMode, onSelect: handleSelectBoard, showTransientStatus, canEditCanvas: capabilities.canEditCanvas });
  const figmaImport = useFigmaImportController({ enabled: capabilities.canEditCanvas && !isPublicReview, currentSceneId: current.id, entries, model, chooseScene, selectBoard: handleSelectBoard, refreshData, showTransientStatus });
  const companionSuppressedBoardIds = useMemo(() => new Set([...refreshingBoardIds, ...workspaceActivity.activeGlowBoardIds]), [refreshingBoardIds, workspaceActivity.activeGlowBoardIds]);
  const showEmptyCanvasChat = shouldShowEmptyCanvasChat(/** @type {any} */ ({ entries, scene, canCollaborateAgent: capabilities.canCollaborateAgent, isPublicReview }));
  const companion = useCompanionWorkspace(/** @type {any} */ ({
    canvasActive, overlays, connected, canCollaborateAgent: capabilities.canCollaborateAgent, isPublicReview, mode,
    current, scene, model, bridges, styles, review, changeSheet, mergedAgents,
    activeAgents: workspaceActivity.effectiveAgents, suppressedBoardIds: companionSuppressedBoardIds,
    targetAgent: inspectorTargetAgent ?? commentTargetAgent, agentLaunch, storage: storage(), voice,
    selectedBoardIds, selectedSection, editingSceneId: sceneActions.editingSceneId,
    isSceneWorking: Boolean(workspaceActivity.sceneActivityById[current.id]?.active),
    suppressEmptySceneEntry: showEmptyCanvasChat, settledSceneIds: workspaceActivity.settledSceneIds,
    expandBoard, dispatchTargetItems, handleSelectTargetAgent, handleLaunchedSession, handleVerifyItem,
    locateBoard, cameraControlRef, showTransientStatus,
  }));
  companionVoiceRef.current = companion.handlePromptVoiceResult;
  canvasActionsRef.current = { companion, handleSelectBoard, handleDeleteSelectedBoards, history, changeItemsByAnnotationId, changeSheet, drawerLayout, isChangeSheetCurrentlyVisible, layout };

  useWorkspaceBusWiring({
    workspaceStore, commandBus, layout, model, entries, current, chooseScene, locateBoard,
    selectionMode, panelToggles, changeSheet, review, voice, styles, history, boardMoves,
    canvasHistory, companion, mergedAgents, inspectorTargetAgent, commentTargetAgent, agentLaunch,
    handleLaunchedSession, clearSelectedChangeItem,
  });

  const showOpenExternal = isEmbeddedHostBrowser();
  const handleOpenExternal = useOpenExternalBrowser({ currentId: current.id, clearBrowserStatus, showTransientStatus });
  const handleCloseRightTab = useCallback((/** @type {string} */ tabId) => {
    const target = layout.rightPane.tabs.find(tab => tab.id === tabId);
    if (target?.kind === 'inspector') { closeInspector(); return; }
    if (target?.kind === 'changes') { clearSelectedChangeItem(); setPendingTargetPick(null); changeSheet.setOpen(false); return; }
    layout.closeTab(tabId);
  }, [layout, closeInspector, clearSelectedChangeItem, setPendingTargetPick, changeSheet]);

  const handleSwitchSceneNav = (/** @type {any} */ target) => {
    if (hasActiveOverlay) commandBus.dispatch(WORKSPACE_COMMANDS.CLOSE_OVERLAY); chooseScene(target);
    if (target?.id && !String(target.id).startsWith(':')) companion.activateSceneEntry?.(target.id);
  };
  const scenes = <Scenes scope={data.scope} current={current} suppressActive={hasActiveOverlay} onSwitch={handleSwitchSceneNav} onPrewarmScene={(/** @type {any} */ target) => { if (target?.id && target.id !== current.id) void bridges?.prewarmBoardSnapshots?.(model.scene(target.id)?.boards?.map((/** @type {any} */ b) => b.id)); }} onRenameGroup={capabilities.canEditCanvas ? sceneActions.renameScene : undefined} onUpdateGroupIcon={capabilities.canEditCanvas ? sceneActions.updateSceneIcon : undefined} onDeleteGroup={capabilities.canEditCanvas ? sceneActions.deleteScene : undefined} onReorderGroups={capabilities.canEditCanvas ? sceneActions.reorderScenes : undefined} onRenameCategory={capabilities.canEditCanvas ? sceneActions.renameCategory : undefined} onDeleteCategory={capabilities.canEditCanvas ? sceneActions.deleteCategory : undefined} onMoveSceneToCategory={capabilities.canEditCanvas ? sceneActions.moveSceneToCategory : undefined} groups={model.navigation} editingId={sceneActions.editingSceneId} onEditingIdChange={sceneActions.setEditingSceneId} sceneActivityById={workspaceActivity.sceneActivityById} categoryActivityById={workspaceActivity.categoryActivityById} settledSceneIds={workspaceActivity.settledSceneIds} canCollaborateAgent={capabilities.canCollaborateAgent} />;
  const inspectorClose = <ToolButton size={16} label="关闭检查器" icon="X" className="workspace-inspector-close" onClick={closeInspector} />;
  const inspectorActions = <>
    {(mode === 'edit' || showingBoard) && <ToolButton size={16} label={inspectorPinned ? '改为跟随画板' : '固定到右侧'} icon={inspectorPinned ? 'PinOff' : 'Pin'} morph="pin" selected={inspectorPinned} onClick={toggleInspectorPin} />}
    {inspectorClose}
  </>;
  const inspector = hasInspector ? (
    <Suspense fallback={null}>
      <WorkspaceInspector mode={mode} showingBoard={showingBoard} styles={styles} fileError={fileError} history={history} boardMoves={boardMoves} data={data} model={model} bridges={bridges} selected={selected} selectedBoardIds={selectedBoardIds} selectedSection={selectedSection} board={board} sectionItem={sectionItem} titleFocusRequest={titleFocusRequest} expandBoard={expandBoard} frameCreation={frameCreation} canEditCanvas={capabilities.canEditCanvas} canManageScenarios={capabilities.canManageScenarios} canLoginService={serviceLogin.canLoginService} onLoginService={serviceLogin.openLoginModal} />
    </Suspense>
  ) : null;
  const scenePanelContent = <div className="workspace-scene-directory">{entries.length === 0 ? <EmptyScenesGuide canEditCanvas={capabilities.canEditCanvas} onCreateScene={sceneActions.createScene} /> : scenes}</div>;

  /** @type {import('react').MutableRefObject<any>} */
  const globalSettingsRef = useRef(null);
  const globalSettingsAnchorRef = useRef(null);
  const openVoiceSettings = useCallback(() => globalSettingsRef.current?.openCategory?.('ai-voice'), []);
  const globalSettingsTrigger = (
    <div ref={globalSettingsAnchorRef} className="workspace-top-action-chip" data-testid="comment-author-chip">
      <Suspense fallback={null}><GlobalSettingsMenu profile={review.authorProfile}
        onChangeName={review.changeAuthorName} onSelectPreset={review.selectAuthorPreset}
        onUploadFile={review.uploadAuthorAvatar} onResetAvatar={review.resetAuthorAvatar}
        capabilities={capabilities} serverMode={capabilities.serverMode}
        voiceSummarizeEnabled={Boolean(data?.runtime?.voiceSummarizeEnabled)}
        browserStt={data?.runtime?.browserStt ?? null} appVersion={data?.runtime?.version ?? ''}
        agentLaunch={agentLaunch} projectId={data.scope} storage={storage()}
        anchorRef={globalSettingsAnchorRef} controllerRef={globalSettingsRef} /></Suspense>
    </div>
  );
  const changeSheetProps = {
    styles, review, narrow: drawerLayout, changeSheet, projectName: title,
    selectedBoardTargetAgentId, targetResolution, changeSheetAgents, handleSelectTargetAgent,
    pendingTargetPick, setPendingTargetPick, agentLaunch, current, storage: storage(),
    handleLaunchedSession, selected, clearSelectedChangeItem, handleLocateChangeItem,
    handleNotifyAgent, handleRefreshCurrentPage, handleVerifyItem,
  };

  /** @param {any} tab @param {{ active: boolean, paneActive?: boolean }} state */
  function renderRightTabContent(tab, { active, paneActive }) {
    if (tab.kind === 'inspector') return <div className="workspace-right-inspector" role="complementary" aria-label="检查器"><PanelClose.Provider value={inspectorActions}>{inspector}</PanelClose.Provider></div>;
    if (tab.kind === 'changes') return <WorkspaceChangeSheetContent {...changeSheetProps} embedded />;
    const def = rightPaneRegistry.get(tab.kind);
    return def?.render ? def.render({ tab, active, paneActive: paneActive ?? Boolean(active && !layout.rightCollapsed) }) : null;
  }

  const overlaysFooter = (
    <WorkspaceOverlaysFooter
      helpOpen={helpOpen} setHelpOpen={setHelpOpen} capabilities={capabilities} serviceLogin={serviceLogin}
      overlaysNode={extensions.overlaysNode} figmaImport={figmaImport} reviewerEntryOpen={reviewerEntryOpen}
      setReviewerEntryOpen={setReviewerEntryOpen} review={review} scope={data.scope}
    />
  );

  return (
    <WorkspaceShell
      title={title} projectTitle={rawTitle} projectIteration={iteration} projectIcon={data.projectIcon ?? null} layout={layout} drawerLayout={drawerLayout}
      isPublicReview={isPublicReview} navigation={navigation} setNavigation={setNavigation} toggleScenePanel={toggleScenePanel}
      onCreateScene={capabilities.canEditCanvas ? sceneActions.createScene : null}
      onCreateCategory={capabilities.canEditCanvas ? sceneActions.createCategory : null}
      onImportFigma={capabilities.canEditCanvas && !isPublicReview ? () => figmaImport.openDialog() : null}
      addablePaneItems={addablePaneItems} leftTopSlots={extensions.resolveLeftTopSlots(layout.activeRightTab?.kind)}
      serviceLoginAction={serviceLogin.headerAction} globalSettingsTrigger={globalSettingsTrigger}
      activeSceneTitle={current.title} scenePanelContent={scenePanelContent} scenesEmpty={entries.length === 0}
      rightPaneRegistry={rightPaneRegistry} onCloseRightTab={handleCloseRightTab} renderRightTabContent={renderRightTabContent}
      hasInspector={hasInspector} inspectorOpen={inspectorOpen} setInspectorOpen={setInspectorOpen}
      inspectorClose={inspectorClose} inspector={inspector} companionOverlay={companion.overlay}
      connected={connected} hasAgents={mergedAgents.length > 0} connectedAgents={mergedAgents} agents={workspaceActivity.effectiveAgents}
      slots={slots} statusToast={browserStatus || directPromptToast} projectId={data.scope}
      onOpenVoiceSettings={openVoiceSettings} canManageChanges={capabilities.canManageChanges}
      changeSheetOpen={changeSheet.open} changeSheetProps={changeSheetProps} stageOverlay={extensions.stageOverlaysNode} hasStageOverlay={extensions.hasStageOverlay} onCloseStageOverlay={() => commandBus.dispatch(WORKSPACE_COMMANDS.CLOSE_OVERLAY)} overlaysFooter={overlaysFooter}
    >
      {voice.shouldShowBeacon(review.active) && <Suspense fallback={null}><VoiceRecordingBeacon telemetryStore={voice.telemetryStore} elapsedMs={voice.state.elapsedMs} onJumpBack={voice.jumpBack} /></Suspense>}
      {capabilities.canCollaborateAgent && <EmptySceneAgentBanner scene={scene} agents={workspaceActivity.emptySceneAgentsById[current.id]} canCollaborateAgent={capabilities.canCollaborateAgent} />}
      {showEmptyCanvasChat && canvasActive && (
        <Suspense fallback={null}>
          <EmptyCanvasChatLanding
            visible sceneId={current.id} sceneTitle={current.title}
            canCollaborateAgent={capabilities.canCollaborateAgent} isPublicReview={isPublicReview}
            agents={mergedAgents} targetAgent={companion.selectedBot ?? companion.sceneBoundAgent ?? inspectorTargetAgent ?? commentTargetAgent}
            selectedBot={companion.selectedBot} launchState={agentLaunch} storage={storage()} voice={voice}
            promptVoiceResult={companion.promptVoiceResult} onSelectBot={companion.handleSelectBot}
            onSelectSession={(/** @type {any} */ agent) => companion.handleSelectSession(agent, null)}
            onConfirmLaunch={agentLaunch?.launchSession ? async (/** @type {any} */ cfg) => {
              const res = await agentLaunch.launchSession({ ...cfg, boardId: null, groupId: current?.id && !String(current.id).startsWith(':') ? current.id : null, groupTitle: current?.title ?? null });
              if (res?.ok) handleLaunchedSession?.(res, null);
              return res;
            } : null}
            onSubmitPrompt={companion.handleSubmitPrompt}
          />
        </Suspense>
      )}
      <Canvas data={data} model={model} onChooseScene={chooseScene} scene={scene} agents={agents} connectedAgents={connectedAgents} derivedAgents={workspaceActivity.effectiveAgents} activeGlowBoardIds={workspaceActivity.activeGlowBoardIds}
        changeItems={changeSheet.state.items} changeBatches={workspaceActivity.effectiveChangeBatches} selected={selectedList}
        inspectedBoardId={inspectorOpen && showingBoard ? (selectedList.length >= 2 ? selectedList : (selected ?? selectedSection)) : null}
        onSelect={handleCanvasSelect} onUnbridgedEditAttempt={handleUnbridgedEditAttempt} onDeleteSelected={handleCanvasDeleteSelected}
        onInspectBoard={capabilities.canEditCanvas || capabilities.canManageScenarios ? inspectBoard : undefined} title={current.title}
        active={canvasActive} suppressEmptyState={showEmptyCanvasChat} overlays={overlays} onToggleOverlays={toggleOverlays}
        isPublicReview={capabilities.serverMode === 'public-review'} suppressedBoardIds={suppressedAnnotationBoardIds}
        mode={mode} onMode={changeMode} review={review} bridges={bridges} runtime={data.runtime} previews={previews}
        inspecting={styles.inspecting} selectedNodeId={styles.selectedNodeId} onPickSurfaceNode={styles.selectSurfaceNode} boardFocus={boardFocus}
        mobile={drawerLayout} cameraControlRef={cameraControlRef} worldPinLayer={companion.worldPinLayer} parkedDraftHandlers={companion.parkedDraftHandlers}
        changeItemsByAnnotationId={changeItemsByAnnotationId}
        hasWakeableAgent={capabilities.canCollaborateAgent && hasWakeableAgent} canCreateSession={capabilities.canCollaborateAgent && agentLaunch.available}
        directTargetAgent={capabilities.canCollaborateAgent ? commentTargetAgent : null} directNeedsAgentPick={capabilities.canCollaborateAgent && commentNeedsAgentPick} directLaunchContext={capabilities.canCollaborateAgent ? directLaunchContext : null} directAgents={capabilities.canCollaborateAgent ? mergedAgents : EMPTY_AGENTS} onSelectDirectTargetAgent={capabilities.canCollaborateAgent ? handleSelectTargetAgent : null}
        onMarkVerified={capabilities.canManageAnnotation ? handleVerifyNote : undefined} onCompleteComment={capabilities.canManageAnnotation ? handleCompleteNote : undefined}
        onMarkHandled={capabilities.canManageChanges && capabilities.canManageAnnotation ? handleCanvasMarkHandled : undefined}
        onRefreshScene={refreshCurrentScene} refreshingScene={refreshingScene} onRefreshAll={refreshData}
        onOpenExternal={showOpenExternal ? handleOpenExternal : null}
        onExpandElement={capabilities.canEditCanvas ? expandBoard.expandSelectedElement : null}
        onExpandBranches={capabilities.canEditCanvas ? expandBoard.expandElementBranches : null}
        expandingElement={expandBoard.expanding}
        onResumeInterruptedBoard={capabilities.canCollaborateAgent ? companion.handleResumeInterruptedBoard : null}
        onFreeCanvasChat={capabilities.canCollaborateAgent && !isPublicReview ? companion.openFreeCanvasChat : null}
        onCreateFrame={capabilities.canEditCanvas ? frameCreation.createFromRect : null}
        onFigmaPaste={capabilities.canEditCanvas && !isPublicReview ? figmaImport.handleFigmaPaste : null}
        history={styles.element ? styles : history} propertyHistory={history} styleHistory={styles} historyEngine={canvasHistory.engine} historyNotice={canvasHistory.notice} onHelp={openHelp}
        scope={data.scope} cameraSession={cameraSession} boardMoves={boardMoves} restoreCanvas={restoreCanvas} canMoveBoards={capabilities.canEditCanvas}
        canWriteAnnotation={capabilities.canWriteAnnotation} canCollaborateAgent={capabilities.canCollaborateAgent} canManageScenarios={capabilities.canManageScenarios}
        cameraOrigin={cameraOrigin.current} initialView={current.id === model.initialGroup ? data.layout?.view : undefined}
        changeSheetTrigger={changeSheetTrigger} onOpenCanvasSettings={() => globalSettingsRef.current?.openCategory?.('appearance')} />
      {!drawerLayout && hasInspector && !inspectorPinned && (
        <MotionPanel id="canvas-inspector" panelRef={inspectorRef} className={mode === 'frame' ? 'desktop-panel frame-inspector-panel' : 'desktop-panel desktop-panel--floating'} preset={MOTION_PRESETS.panelFloating} visible={inspectorVisible && !floatingHidden}>
          <LayoutPanel padding={0} isScrollable={false} role="complementary" label="检查器" className="desktop-panel-surface workspace-inspector">
            <PanelClose.Provider value={inspectorActions}>{inspector}</PanelClose.Provider>
          </LayoutPanel>
        </MotionPanel>
      )}
    </WorkspaceShell>
  );
}

export function CanvasApp() {
  const state = /** @type {any} */ (useCanvasData());
  if (state.authRequired) return <Suspense fallback={null}><PublicAuthGate onSubmit={state.submitAuthToken} error={state.authError} pending={state.authPending} /></Suspense>;
  if (state.data) return <Workspace key={state.data.scope} data={state.data} refreshData={state.refresh} agents={state.agents} connectedAgents={state.connectedAgents} previews={state.previews} patchDocument={state.patchDocument} fileError={state.error} connected={state.connected} changesEventKey={state.changesEventKey} />;
  return <Center axis="both" minHeight="100dvh" padding={4}>
    {state.error ? <Suspense fallback={<Text role="alert">{state.error}</Text>}><StateView kind="canvas-open-failed" diagnostic={{ project: projectSlugFromLocation(), summary: state.error }} onReload={() => window.location.reload()} onBackToProjects={() => { window.location.href = '/'; }} /></Suspense> : <Text role="status">正在读取场景…</Text>}
  </Center>;
}
