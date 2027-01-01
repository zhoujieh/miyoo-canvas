// @ts-check
import { useMemo } from 'react';

/**
 * @typedef {Record<string, unknown>} CanvasBagRecord
 * @typedef {{
 *   canEditCanvas?: boolean,
 *   canWriteAnnotation?: boolean,
 *   canManageAnnotation?: boolean,
 *   canManageChanges?: boolean,
 *   canCollaborateAgent?: boolean,
 *   canManageScenarios?: boolean,
 * }} WorkspaceCapabilitiesLike
 * @typedef {{
 *   review: unknown,
 *   overlays: unknown,
 *   toggleOverlays: unknown,
 *   suppressedAnnotationBoardIds: unknown,
 *   changeItemsByAnnotationId: unknown,
 *   capabilities: WorkspaceCapabilitiesLike,
 *   isPublicReview: boolean,
 *   handleVerifyNote: unknown,
 *   handleCompleteNote: unknown,
 *   handleCanvasMarkHandled: unknown,
 *   companion: {
 *     worldPinLayer?: unknown,
 *     parkedDraftHandlers?: unknown,
 *     handleResumeInterruptedBoard?: unknown,
 *     openFreeCanvasChat?: unknown,
 *   },
 *   agents: unknown,
 *   connectedAgents: unknown,
 *   workspaceActivity: {
 *     effectiveAgents?: unknown,
 *     activeGlowBoardIds?: unknown,
 *     effectiveChangeBatches?: unknown,
 *   },
 *   changeSheet: { state: { items?: unknown } },
 *   hasWakeableAgent: boolean,
 *   agentLaunch: { available?: boolean },
 *   commentTargetAgent: unknown,
 *   commentNeedsAgentPick: boolean,
 *   directLaunchContext: unknown,
 *   mergedAgents: unknown,
 *   emptyAgents: readonly unknown[],
 *   handleSelectTargetAgent: unknown,
 *   changeSheetTrigger: unknown,
 *   selectedList: readonly unknown[],
 *   inspectorOpen: boolean,
 *   showingBoard: boolean,
 *   selected: unknown,
 *   selectedSection: unknown,
 *   handleCanvasSelect: unknown,
 *   handleUnbridgedEditAttempt: unknown,
 *   handleCanvasDeleteSelected: unknown,
 *   inspectBoard: unknown,
 *   styles: {
 *     inspecting?: unknown,
 *     selectedNodeId?: unknown,
 *     selectSurfaceNode?: unknown,
 *     element?: unknown,
 *   },
 *   boardMoves: unknown,
 *   restoreCanvas: unknown,
 *   history: unknown,
 *   canvasHistory: { engine?: unknown, notice?: unknown, agentStepCount?: number, pending?: boolean, undoAgent?: unknown },
 *   cameraSession: unknown,
 *   current: { id?: unknown },
 *   model: { initialGroup?: unknown },
 *   data: { layout?: { view?: unknown } },
 *   cameraOrigin: unknown,
 *   cameraControlRef: unknown,
 *   boardFocus: unknown,
 *   showEmptyCanvasChat: boolean,
 *   chooseScene: unknown,
 *   refreshCurrentScene: unknown,
 *   refreshingScene: boolean,
 *   refreshData: unknown,
 *   showOpenExternal: boolean,
 *   handleOpenExternal: unknown,
 *   expandBoard: {
 *     expandSelectedElement?: unknown,
 *     expandElementBranches?: unknown,
 *     expanding?: boolean,
 *   },
 *   frameCreation: { createFromRect?: unknown },
 *   figmaImport: { handleFigmaPaste?: unknown },
 *   openHelp: unknown,
 *   openCanvasSettings: unknown,
 * }} WorkspaceCanvasBagInput
 */

/**
 * @param {CanvasBagRecord} bag
 * @param {CanvasBagRecord} flat
 * @param {string} key
 * @param {unknown} fallback
 */
function pickProp(bag, flat, key, fallback = undefined) {
  if (bag && bag[key] !== undefined) return bag[key];
  if (flat && flat[key] !== undefined) return flat[key];
  return fallback;
}

/**
 * 构建评审与评注领域稳定聚合对象（`reviewBag`）。
 * @param {WorkspaceCanvasBagInput} p
 */
function useReviewBag(p) {
  const {
    review,
    overlays,
    toggleOverlays,
    suppressedAnnotationBoardIds,
    changeItemsByAnnotationId,
    capabilities,
    handleVerifyNote,
    handleCompleteNote,
    handleCanvasMarkHandled,
    companion,
  } = p;
  const canWriteAnnotation = capabilities.canWriteAnnotation;
  const onMarkVerified = capabilities.canManageAnnotation ? handleVerifyNote : undefined;
  const onCompleteComment = capabilities.canManageAnnotation ? handleCompleteNote : undefined;
  const onMarkHandled = capabilities.canManageChanges && capabilities.canManageAnnotation ? handleCanvasMarkHandled : undefined;
  const worldPinLayer = companion.worldPinLayer;
  const parkedDraftHandlers = companion.parkedDraftHandlers;
  return useMemo(() => ({
    review,
    overlays,
    onToggleOverlays: toggleOverlays,
    suppressedBoardIds: suppressedAnnotationBoardIds,
    changeItemsByAnnotationId,
    canWriteAnnotation,
    onMarkVerified,
    onCompleteComment,
    onMarkHandled,
    worldPinLayer,
    parkedDraftHandlers,
  }), [
    review,
    overlays,
    toggleOverlays,
    suppressedAnnotationBoardIds,
    changeItemsByAnnotationId,
    canWriteAnnotation,
    onMarkVerified,
    onCompleteComment,
    onMarkHandled,
    worldPinLayer,
    parkedDraftHandlers,
  ]);
}

/**
 * 构建协作与 Agent 领域稳定聚合对象（`collabBag`）。
 * @param {WorkspaceCanvasBagInput} p
 */
function useCollabBag(p) {
  const {
    agents,
    connectedAgents,
    workspaceActivity,
    changeSheet,
    capabilities,
    isPublicReview,
    hasWakeableAgent: rawWakeable,
    agentLaunch,
    commentTargetAgent,
    commentNeedsAgentPick,
    directLaunchContext,
    mergedAgents,
    emptyAgents,
    handleSelectTargetAgent,
    companion,
    changeSheetTrigger,
  } = p;
  const derivedAgents = workspaceActivity.effectiveAgents;
  const activeGlowBoardIds = workspaceActivity.activeGlowBoardIds;
  const changeItems = changeSheet.state.items;
  const changeBatches = workspaceActivity.effectiveChangeBatches;
  const canCollaborateAgent = Boolean(capabilities.canCollaborateAgent);
  const hasWakeableAgent = canCollaborateAgent && rawWakeable;
  const canCreateSession = canCollaborateAgent && Boolean(agentLaunch.available);
  const directTargetAgent = canCollaborateAgent ? commentTargetAgent : null;
  const directNeedsAgentPick = canCollaborateAgent && commentNeedsAgentPick;
  const resolvedLaunchContext = canCollaborateAgent ? directLaunchContext : null;
  const directAgents = canCollaborateAgent ? mergedAgents : emptyAgents;
  const onSelectDirectTargetAgent = canCollaborateAgent ? handleSelectTargetAgent : null;
  const onResumeInterruptedBoard = canCollaborateAgent ? companion.handleResumeInterruptedBoard : null;
  const onFreeCanvasChat = canCollaborateAgent && !isPublicReview ? companion.openFreeCanvasChat : null;
  return useMemo(() => ({
    agents,
    connectedAgents,
    derivedAgents,
    activeGlowBoardIds,
    changeItems,
    changeBatches,
    canCollaborateAgent,
    hasWakeableAgent,
    canCreateSession,
    directTargetAgent,
    directNeedsAgentPick,
    directLaunchContext: resolvedLaunchContext,
    directAgents,
    onSelectDirectTargetAgent,
    onResumeInterruptedBoard,
    onFreeCanvasChat,
    changeSheetTrigger,
  }), [
    agents,
    connectedAgents,
    derivedAgents,
    activeGlowBoardIds,
    changeItems,
    changeBatches,
    canCollaborateAgent,
    hasWakeableAgent,
    canCreateSession,
    directTargetAgent,
    directNeedsAgentPick,
    resolvedLaunchContext,
    directAgents,
    onSelectDirectTargetAgent,
    onResumeInterruptedBoard,
    onFreeCanvasChat,
    changeSheetTrigger,
  ]);
}

/**
 * 构建选区、检查器与画板编辑领域稳定聚合对象（`inspectorBag`）。
 * @param {WorkspaceCanvasBagInput} p
 */
function useInspectorBag(p) {
  const {
    selectedList,
    inspectorOpen,
    showingBoard,
    selected,
    selectedSection,
    handleCanvasSelect,
    handleUnbridgedEditAttempt,
    handleCanvasDeleteSelected,
    capabilities,
    inspectBoard,
    styles,
    boardMoves,
    restoreCanvas,
  } = p;
  const inspectedBoardId = inspectorOpen && showingBoard
    ? (selectedList.length >= 2 ? selectedList : (selected ?? selectedSection))
    : null;
  const onInspectBoard = capabilities.canEditCanvas || capabilities.canManageScenarios ? inspectBoard : undefined;
  const inspecting = styles.inspecting;
  const selectedNodeId = styles.selectedNodeId;
  const onPickSurfaceNode = styles.selectSurfaceNode;
  const canMoveBoards = capabilities.canEditCanvas;
  const canManageScenarios = capabilities.canManageScenarios;
  return useMemo(() => ({
    selected: selectedList,
    inspectedBoardId,
    onSelect: handleCanvasSelect,
    onInspectBoard,
    onUnbridgedEditAttempt: handleUnbridgedEditAttempt,
    onDeleteSelected: handleCanvasDeleteSelected,
    inspecting,
    selectedNodeId,
    onPickSurfaceNode,
    canMoveBoards,
    canManageScenarios,
    boardMoves,
    restoreCanvas,
  }), [
    selectedList,
    inspectedBoardId,
    handleCanvasSelect,
    onInspectBoard,
    handleUnbridgedEditAttempt,
    handleCanvasDeleteSelected,
    inspecting,
    selectedNodeId,
    onPickSurfaceNode,
    canMoveBoards,
    canManageScenarios,
    boardMoves,
    restoreCanvas,
  ]);
}

/**
 * 构建历史撤销/重做领域稳定聚合对象（`historyBag`）。
 * @param {WorkspaceCanvasBagInput} p
 */
function useHistoryBag(p) {
  const activeHistory = p.styles.element ? p.styles : p.history;
  const propertyHistory = p.history;
  const styleHistory = p.styles;
  const historyEngine = p.canvasHistory.engine;
  const historyNotice = p.canvasHistory.notice;
  const agentStepCount = p.canvasHistory.agentStepCount ?? 0;
  const undoAgentPending = Boolean(p.canvasHistory.pending);
  const onUndoAgent = p.canvasHistory.undoAgent ?? null;
  return useMemo(() => ({
    history: activeHistory,
    propertyHistory,
    styleHistory,
    historyEngine,
    historyNotice,
    agentStepCount,
    undoAgentPending,
    onUndoAgent,
  }), [activeHistory, propertyHistory, styleHistory, historyEngine, historyNotice, agentStepCount, undoAgentPending, onUndoAgent]);
}

/**
 * 构建视口与镜头领域稳定聚合对象（`viewportBag`）。
 * @param {WorkspaceCanvasBagInput} p
 */
function useViewportBag(p) {
  const { cameraSession, current, model, data, cameraOrigin, cameraControlRef, boardFocus, showEmptyCanvasChat } = p;
  const initialView = current.id === model.initialGroup ? data.layout?.view : undefined;
  return useMemo(() => ({
    cameraSession,
    initialView,
    cameraOrigin,
    cameraControlRef,
    boardFocus,
    suppressEmptyState: showEmptyCanvasChat,
  }), [cameraSession, initialView, cameraOrigin, cameraControlRef, boardFocus, showEmptyCanvasChat]);
}

/**
 * 构建工作区级快捷动作稳定聚合对象（`actionsBag`）。
 * @param {WorkspaceCanvasBagInput} p
 */
function useActionsBag(p) {
  const {
    chooseScene,
    refreshCurrentScene,
    refreshingScene,
    refreshData,
    showOpenExternal,
    handleOpenExternal,
    capabilities,
    isPublicReview,
    expandBoard,
    frameCreation,
    figmaImport,
    openHelp,
    openCanvasSettings,
  } = p;
  const onOpenExternal = showOpenExternal ? handleOpenExternal : null;
  const onExpandElement = capabilities.canEditCanvas ? expandBoard.expandSelectedElement : null;
  const onExpandBranches = capabilities.canEditCanvas ? expandBoard.expandElementBranches : null;
  const expandingElement = expandBoard.expanding;
  const onCreateFrame = capabilities.canEditCanvas ? frameCreation.createFromRect : null;
  const onFigmaPaste = capabilities.canEditCanvas && !isPublicReview ? figmaImport.handleFigmaPaste : null;
  return useMemo(() => ({
    onChooseScene: chooseScene,
    onRefreshScene: refreshCurrentScene,
    refreshingScene,
    onRefreshAll: refreshData,
    onOpenExternal,
    onExpandElement,
    onExpandBranches,
    expandingElement,
    onCreateFrame,
    onFigmaPaste,
    onHelp: openHelp,
    onOpenCanvasSettings: openCanvasSettings,
  }), [
    chooseScene,
    refreshCurrentScene,
    refreshingScene,
    refreshData,
    onOpenExternal,
    onExpandElement,
    onExpandBranches,
    expandingElement,
    onCreateFrame,
    onFigmaPaste,
    openHelp,
    openCanvasSettings,
  ]);
}

/**
 * 将 `Workspace` 透传给 `<Canvas />` 的领域参数收拢为 6 个引用稳定的聚合对象：
 * `reviewBag` / `collabBag` / `inspectorBag` / `historyBag` / `viewportBag` / `actionsBag`。
 * @param {WorkspaceCanvasBagInput} input
 */
export function useCanvasBags(input) {
  const reviewBag = useReviewBag(input);
  const collabBag = useCollabBag(input);
  const inspectorBag = useInspectorBag(input);
  const historyBag = useHistoryBag(input);
  const viewportBag = useViewportBag(input);
  const actionsBag = useActionsBag(input);
  return { reviewBag, collabBag, inspectorBag, historyBag, viewportBag, actionsBag };
}

/**
 * 在 `<Canvas />` 入口统一解包领域 Bag，同时兼容测试或外部直接传平铺 Props。
 * @param {CanvasBagRecord} props
 * @param {{ noAgents: readonly unknown[], canvasCameraStore: unknown, canvasAnchorStore: unknown }} defaults
 */
export function resolveCanvasProps(props, { noAgents, canvasCameraStore, canvasAnchorStore }) {
  const reviewBag = /** @type {CanvasBagRecord} */ (props.reviewBag ?? {});
  const collabBag = /** @type {CanvasBagRecord} */ (props.collabBag ?? {});
  const inspectorBag = /** @type {CanvasBagRecord} */ (props.inspectorBag ?? {});
  const historyBag = /** @type {CanvasBagRecord} */ (props.historyBag ?? {});
  const viewportBag = /** @type {CanvasBagRecord} */ (props.viewportBag ?? {});
  const actionsBag = /** @type {CanvasBagRecord} */ (props.actionsBag ?? {});
  const history = pickProp(historyBag, props, 'history');

  return {
    data: props.data,
    model: props.model,
    scene: props.scene,
    title: props.title,
    scope: props.scope,
    active: props.active,
    mobile: props.mobile,
    isPublicReview: props.isPublicReview ?? false,
    runtime: props.runtime,
    previews: props.previews ?? [],
    bridges: props.bridges,
    mode: props.mode,
    onMode: props.onMode,
    statusControls: props.statusControls,
    review: pickProp(reviewBag, props, 'review'),
    overlays: pickProp(reviewBag, props, 'overlays'),
    onToggleOverlays: pickProp(reviewBag, props, 'onToggleOverlays'),
    suppressedBoardIds: pickProp(reviewBag, props, 'suppressedBoardIds', null),
    changeItemsByAnnotationId: pickProp(reviewBag, props, 'changeItemsByAnnotationId'),
    canWriteAnnotation: pickProp(reviewBag, props, 'canWriteAnnotation', true),
    onMarkVerified: pickProp(reviewBag, props, 'onMarkVerified'),
    onCompleteComment: pickProp(reviewBag, props, 'onCompleteComment'),
    onMarkHandled: pickProp(reviewBag, props, 'onMarkHandled'),
    worldPinLayer: pickProp(reviewBag, props, 'worldPinLayer', null),
    parkedDraftHandlers: pickProp(reviewBag, props, 'parkedDraftHandlers', null),
    agents: pickProp(collabBag, props, 'agents', noAgents),
    connectedAgents: pickProp(collabBag, props, 'connectedAgents', noAgents),
    derivedAgents: pickProp(collabBag, props, 'derivedAgents', null),
    activeGlowBoardIds: pickProp(collabBag, props, 'activeGlowBoardIds', null),
    changeItems: pickProp(collabBag, props, 'changeItems', noAgents),
    changeBatches: pickProp(collabBag, props, 'changeBatches', noAgents),
    canCollaborateAgent: pickProp(collabBag, props, 'canCollaborateAgent', true),
    hasWakeableAgent: pickProp(collabBag, props, 'hasWakeableAgent', true),
    canCreateSession: pickProp(collabBag, props, 'canCreateSession', false),
    directTargetAgent: pickProp(collabBag, props, 'directTargetAgent', null),
    directNeedsAgentPick: pickProp(collabBag, props, 'directNeedsAgentPick', false),
    directLaunchContext: pickProp(collabBag, props, 'directLaunchContext', null),
    directAgents: pickProp(collabBag, props, 'directAgents', noAgents),
    onSelectDirectTargetAgent: pickProp(collabBag, props, 'onSelectDirectTargetAgent', null),
    onResumeInterruptedBoard: pickProp(collabBag, props, 'onResumeInterruptedBoard', null),
    onFreeCanvasChat: pickProp(collabBag, props, 'onFreeCanvasChat', null),
    agentTrigger: pickProp(collabBag, props, 'agentTrigger', null),
    changeSheetTrigger: pickProp(collabBag, props, 'changeSheetTrigger', null),
    selected: pickProp(inspectorBag, props, 'selected'),
    inspectedBoardId: pickProp(inspectorBag, props, 'inspectedBoardId'),
    onSelect: pickProp(inspectorBag, props, 'onSelect'),
    onInspectBoard: pickProp(inspectorBag, props, 'onInspectBoard'),
    onUnbridgedEditAttempt: pickProp(inspectorBag, props, 'onUnbridgedEditAttempt'),
    onDeleteSelected: pickProp(inspectorBag, props, 'onDeleteSelected'),
    inspecting: pickProp(inspectorBag, props, 'inspecting'),
    selectedNodeId: pickProp(inspectorBag, props, 'selectedNodeId', null),
    onPickSurfaceNode: pickProp(inspectorBag, props, 'onPickSurfaceNode', null),
    canMoveBoards: pickProp(inspectorBag, props, 'canMoveBoards'),
    canManageScenarios: pickProp(inspectorBag, props, 'canManageScenarios', true),
    boardMoves: pickProp(inspectorBag, props, 'boardMoves'),
    restoreCanvas: pickProp(inspectorBag, props, 'restoreCanvas'),
    history,
    propertyHistory: pickProp(historyBag, props, 'propertyHistory', history),
    styleHistory: pickProp(historyBag, props, 'styleHistory'),
    historyEngine: pickProp(historyBag, props, 'historyEngine', null),
    historyNotice: pickProp(historyBag, props, 'historyNotice', ''),
    agentStepCount: pickProp(historyBag, props, 'agentStepCount', 0),
    undoAgentPending: pickProp(historyBag, props, 'undoAgentPending', false),
    onUndoAgent: pickProp(historyBag, props, 'onUndoAgent', null),
    cameraSession: pickProp(viewportBag, props, 'cameraSession'),
    initialView: pickProp(viewportBag, props, 'initialView'),
    cameraOrigin: pickProp(viewportBag, props, 'cameraOrigin'),
    cameraControlRef: pickProp(viewportBag, props, 'cameraControlRef'),
    cameraStore: pickProp(viewportBag, props, 'cameraStore', canvasCameraStore),
    anchorStore: pickProp(viewportBag, props, 'anchorStore', canvasAnchorStore),
    boardFocus: pickProp(viewportBag, props, 'boardFocus'),
    suppressEmptyState: pickProp(viewportBag, props, 'suppressEmptyState', false),
    onChooseScene: pickProp(actionsBag, props, 'onChooseScene'),
    onRefreshScene: pickProp(actionsBag, props, 'onRefreshScene', null),
    refreshingScene: pickProp(actionsBag, props, 'refreshingScene', false),
    onRefreshAll: pickProp(actionsBag, props, 'onRefreshAll', null),
    onOpenExternal: pickProp(actionsBag, props, 'onOpenExternal', null),
    onExpandElement: pickProp(actionsBag, props, 'onExpandElement', null),
    onExpandBranches: pickProp(actionsBag, props, 'onExpandBranches', null),
    expandingElement: pickProp(actionsBag, props, 'expandingElement', false),
    onCreateFrame: pickProp(actionsBag, props, 'onCreateFrame', null),
    onFigmaPaste: pickProp(actionsBag, props, 'onFigmaPaste', null),
    onHelp: pickProp(actionsBag, props, 'onHelp'),
    onOpenCanvasSettings: pickProp(actionsBag, props, 'onOpenCanvasSettings', null),
  };
}
