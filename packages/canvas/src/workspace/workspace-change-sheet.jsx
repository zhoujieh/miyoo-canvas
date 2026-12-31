// @ts-check
import React, { Suspense, lazy } from 'react';
import { BRIDGE_COMMANDS } from '@miyoo/schema/bridge-messages';
import { resolveChangeItemLocateAction } from '../agents/use-companion-workspace';
import { isMiniappSurface } from '../board/surface-drivers.mjs';
import { hasOfflineSurfaceUiTree } from '../canvas/board-selection.mjs';
import { waitForFrame } from '../review/canvas-review';
import { buildSurfaceNodePayload, createSurfaceTreeSession } from '../review/surface-tree-overlay-model.mjs';
import { measureViewport } from './viewport-insets.mjs';
import { computeElementLocatePan } from './scene-navigation-model.mjs';
import { filterRemainingPendingStyleItems } from './board-refresh-model.mjs';
import { styleItemOnOtherPage } from '../inspector/change-sheet-model.mjs';
import { Presence as RawPresence } from '../ui/motion';

const UnifiedChangeSheet = /** @type {import('react').ComponentType<any>} */ (
  lazy(() => import('../inspector/unified-change-sheet').then(m => ({ default: m.UnifiedChangeSheet })))
);
const Presence = /** @type {import('react').ComponentType<any>} */ (RawPresence);

/** @param {{ review: any, changeSheet: any, changeItemsByAnnotationId: Map<string, any>, clearSelectedChangeItem: () => any }} params */
export function createWorkspaceNoteHandlers({ review, changeSheet, changeItemsByAnnotationId, clearSelectedChangeItem }) {
  /** @param {string | null | undefined} annotationId */
  function clearAnnotationHighlights(annotationId) {
    if (!annotationId) return;
    if (review.active === annotationId) review.closeActive();
    if (review.pinHighlight === annotationId) review.setPinHighlight(null);
    if (review.rowHighlight === annotationId) review.setRowHighlight(null);
  }

  /** @param {string} id */
  async function handleVerifyItem(id) {
    const target = changeSheet.state.items.find((/** @type {any} */ entry) => entry.id === id);
    const ok = await changeSheet.verifyItem(id);
    if (ok) clearAnnotationHighlights(target?.annotationId);
    return ok;
  }

  /** @param {any} note */
  async function handleVerifyNote(note) {
    const item = changeItemsByAnnotationId.get(note?.id);
    if (!item) return false;
    if (changeSheet.state.selectedItemId === item.id) clearSelectedChangeItem();
    const ok = await changeSheet.verifyItem(item.id);
    if (ok) clearAnnotationHighlights(note.id);
    return ok;
  }

  /** @param {any} note */
  async function handleCompleteNote(note) {
    const item = changeItemsByAnnotationId.get(note?.id);
    if (!item) return Boolean(await review.resolveComment(note?.id));
    if (changeSheet.state.selectedItemId === item.id) clearSelectedChangeItem();
    const ok = await changeSheet.completeItem(item.id);
    if (ok) clearAnnotationHighlights(note.id);
    return ok;
  }

  return { handleVerifyItem, handleVerifyNote, handleCompleteNote };
}

/** @param {any} board */
function hasLiveMiniappIframeSource(board) {
  return isMiniappSurface(board)
    && Boolean(board.source?.url || (board.source?.service && board.source?.path));
}

/** @param {any} session @param {any} item */
function findOfflineSurfaceStyleNode(session, item) {
  const nodes = session?.tree?.nodes;
  if (!Array.isArray(nodes) || !nodes.length) return null;
  const targetNodeId = item?.nodeId ?? item?.anchor?.element?.nodeId ?? null;
  if (targetNodeId) {
    const byId = nodes.find(node => node.nodeId === targetNodeId);
    if (byId) return byId;
  }
  const selector = typeof item?.selector === 'string' && item.selector.trim()
    ? item.selector.trim()
    : (typeof item?.elementKey === 'string' ? item.elementKey.trim() : '');
  if (!selector) return null;
  for (const node of nodes) {
    if (node.nodeId === selector) return node;
    if (node.testId && (node.testId === selector || `[data-testid="${node.testId}"]` === selector)) return node;
    if (node.accessibilityId && (node.accessibilityId === selector || `[accessibility-id="${node.accessibilityId}"]` === selector)) return node;
    const loc = node.nativeLocator;
    if (loc) {
      if (loc.selector === selector || loc.xpath === selector) return node;
      if (loc.accessibilityId && (loc.accessibilityId === selector || `[accessibility-id="${loc.accessibilityId}"]` === selector)) return node;
      if (loc.resourceId && (loc.resourceId === selector || `[resource-id="${loc.resourceId}"]` === selector)) return node;
      if (loc.testId && (loc.testId === selector || `[data-testid="${loc.testId}"]` === selector)) return node;
    }
    const payload = buildSurfaceNodePayload(session, node);
    if (payload?.selector === selector) return node;
  }
  return null;
}

/** @param {any} item @param {any} ctx */
export async function locateWorkspaceChangeItem(item, {
  locating,
  changeSheet,
  clearSelectedChangeItem,
  review,
  model,
  entries,
  current,
  chooseScene,
  setSelectedIds,
  mode,
  changeMode,
  drawerLayout,
  locateBoard,
  capabilities,
  companion,
  bridges,
  styles,
  onPickSurfaceNode = null,
  cameraControlRef,
}) {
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
    const note = review.stored.find((/** @type {any} */ entry) => entry.id === item.annotationId);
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
  const targetBoard = model?.boards?.get?.(item.sceneId) ?? null;
  const locateOfflineSurface = async () => {
    setSelectedIds?.([item.sceneId]);
    const viewport = targetBoard?.device ? { w: targetBoard.device.w, h: targetBoard.device.h } : null;
    const session = createSurfaceTreeSession(targetBoard, /** @type {any} */ ({ viewport }));
    if (!session) return missing();
    if (item.route && item.route !== '/' && styleItemOnOtherPage(item, session.route)) {
      changeSheet.markOtherPage(item.id, true);
      return;
    }
    const matchedNode = findOfflineSurfaceStyleNode(session, item);
    if (!matchedNode) return missing();
    const payload = buildSurfaceNodePayload(session, matchedNode, /** @type {any} */ ({
      boardId: targetBoard.id,
      sceneTitle: targetBoard.title,
      route: session.route,
    }));
    if (!payload) return missing();
    const pickSurfaceNode = onPickSurfaceNode ?? styles?.selectSurfaceNode;
    pickSurfaceNode?.(targetBoard, payload, { enterEdit: !drawerLayout });
    if (typeof requestAnimationFrame === 'function' && typeof document !== 'undefined' && payload.rect && session.viewport) {
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      if (request !== locating.current) return;
      const escapedId = typeof CSS !== 'undefined' && typeof CSS.escape === 'function' ? CSS.escape(item.sceneId) : item.sceneId;
      const content = document.querySelector?.(`[data-board="${escapedId}"] .device-content`);
      const rect = content?.getBoundingClientRect?.();
      const plane = content?.closest?.('.canvas-plane');
      if (rect && plane) {
        const { bounds } = measureViewport(plane);
        const sheet = document.getElementById?.('unified-change-sheet-popover');
        if (drawerLayout && sheet) bounds.bottom = Math.min(bounds.bottom, sheet.getBoundingClientRect().top);
        const { dx, dy } = computeElementLocatePan({
          elementRect: payload.rect,
          boardRect: rect,
          viewport: session.viewport,
          bounds,
        });
        if (dx || dy) cameraControlRef?.current?.pan(dx, dy);
      }
    }
  };
  if (hasOfflineSurfaceUiTree(targetBoard) && !bridges?.get?.(item.sceneId)?.ready && !hasLiveMiniappIframeSource(targetBoard)) {
    await locateOfflineSurface();
    return;
  }
  const targetFrame = await waitForFrame(bridges, item.sceneId);
  if (request !== locating.current) return;
  if (!targetFrame?.ready) {
    if (hasOfflineSurfaceUiTree(targetBoard)) {
      await locateOfflineSurface();
      return;
    }
    return missing();
  }
  if (styleItemOnOtherPage(item, targetFrame.state?.route)) {
    changeSheet.markOtherPage(item.id, true);
    return;
  }
  let found = null;
  try {
    found = await targetFrame.request(BRIDGE_COMMANDS.SELECT_ELEMENT, { selector: item.selector });
  } catch {
    found = null;
  }
  if (!found) return missing();
  if (mode === 'edit' && !drawerLayout) styles.locate({ sceneId: item.sceneId, route: item.route || '/' }, item);
  await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  if (request !== locating.current) return;
  const content = document.querySelector(`[data-board="${CSS.escape(item.sceneId)}"] .device-content`);
  const rect = content?.getBoundingClientRect();
  const plane = content?.closest('.canvas-plane');
  const viewport = targetFrame.state?.viewport;
  if (!rect || !plane || !found.rect || !viewport) return;
  const { bounds } = measureViewport(plane);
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

/** @param {any} props */
export function WorkspaceChangeSheetContent({
  styles,
  review,
  narrow = false,
  embedded = false,
  changeSheet,
  projectName,
  selectedBoardTargetAgentId,
  targetResolution,
  changeSheetAgents,
  handleSelectTargetAgent,
  pendingTargetPick,
  setPendingTargetPick,
  agentLaunch,
  current,
  storage,
  handleLaunchedSession,
  selected,
  clearSelectedChangeItem,
  handleLocateChangeItem,
  handleNotifyAgent,
  handleRefreshCurrentPage,
  handleVerifyItem,
  onClose,
}) {
  return (
    <Suspense fallback={null}>
      <UnifiedChangeSheet
        styles={styles}
      review={review}
      narrow={narrow}
      embedded={embedded}
      state={changeSheet.state}
      authorProfile={review.authorProfile}
      projectName={projectName}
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
      storage={storage}
      onLaunched={(/** @type {any} */ res) => { handleLaunchedSession(res, selected); void changeSheet.refresh(); }}
      onClose={onClose ?? (() => { clearSelectedChangeItem(); setPendingTargetPick(null); changeSheet.setOpen(false); })}
      onLocateItem={(/** @type {any} */ item) => void handleLocateChangeItem(item)}
      onDeselectItem={clearSelectedChangeItem}
      onNotifyAgent={handleNotifyAgent}
      onRecallItems={(/** @type {string} */ id) => changeSheet.recallItems([id])}
      onRetryBatch={(/** @type {string} */ batchId) => void changeSheet.retryBatch(batchId)}
      onSupersedeBatch={(/** @type {string} */ batchId) => void changeSheet.supersedeBatch(batchId)}
      onRefreshCurrentPage={handleRefreshCurrentPage}
      onVerifyItem={(/** @type {string} */ id) => void handleVerifyItem(id)}
      onMarkHandled={(/** @type {string} */ id) => void changeSheet.markHandled([id])}
      onCompleteItem={async (/** @type {any} */ item) => {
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
      onAddFollowUpReply={(/** @type {any} */ item, /** @type {string} */ text) => changeSheet.addFollowUpReply(item, text, review.authorProfile)}
      onDeleteStyleItem={async (/** @type {any} */ item) => {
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
      onDeleteCommentItem={(/** @type {any} */ item) => {
        if (changeSheet.state.selectedItemId === item.id) clearSelectedChangeItem();
        review.requestDelete({ id: item.annotationId });
      }}
      onChangeAuthorName={review.changeAuthorName}
      onSelectAuthorPreset={review.selectAuthorPreset}
      onUploadAuthorAvatar={review.uploadAuthorAvatar}
      onResetAuthorAvatar={review.resetAuthorAvatar}
    />
    </Suspense>
  );
}

/** @param {any} props */
export function WorkspaceChangeSheetLayer({ show, ...props }) {
  return (
    <Presence show={show} motion="sheet" className="change-sheet-popover-layer">
      <WorkspaceChangeSheetContent {...props} />
    </Presence>
  );
}
