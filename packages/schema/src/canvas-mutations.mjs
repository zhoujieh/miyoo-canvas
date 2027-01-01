// @ts-check
export {
  mergeBoardContextPatch,
  normalizeBoardSourceWithServices,
} from './canvas-context-ops.mjs';
export {
  applyCascadeRemoveToDraft,
  applyRemoveElementToDraft,
  applyUpsertBoardToDraft,
  applyUpsertElementToDraft,
  applyUpsertLinkToDraft,
  collectBoardDiagnosticWarnings,
  computePinnedUnplacedNodes,
  createWebProjectImageBoardWarning,
  deepEqualJson,
  generateCanvasLinkId,
  hasProxiedWebService,
  setLayoutNodePosition,
  validateBoardUiTree,
} from './canvas-mutation-ops.mjs';
export {
  MAX_BATCH_MUTATE_OPS,
  buildBatchMutationDraft,
  collectBatchMutationOps,
  realignBatchLayoutDraft,
} from './canvas-batch-ops.mjs';
export {
  buildScopedCanvasStateView,
  filterComponentLibraryComponents,
  formatRequirementBoardView,
  resolveCanvasBoardGroupId,
} from './canvas-state-view.mjs';
export {
  applySequentialLayoutPlan,
  buildPlanBoardsDraft,
  buildPlanNextStepHint,
  recordPlanPlacedRow,
  resolvePlanContainerRowState,
  validatePlanItems,
} from './canvas-plan-ops.mjs';
