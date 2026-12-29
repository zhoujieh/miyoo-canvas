// @ts-check
import { CHANGE_STATUS, DELIVERY_PHASE, UNIFIED_CHANGE_STATE } from './change-sheet-model.mjs';

/**
 * 筛选独立「修改单」应展示的条目（Issue #133 显隐边界）：
 * - 已直接发给 Agent 且正常处理中/待验收/已验收的条目不再在此展示；
 * - 仅保留：
 *   1. 单独保存、未发送给 Agent 的评论（含未发送补评）；
 *   2. 单独保存、未发送给 Agent 的样式/属性修改（含未发送新修订）；
 *   3. 直发 Agent 失败或超时未改成功（unconfirmed / delivery_failed / 回退为 pending）而留存的条目。
 */
export function selectChangeSheetBacklogItems(/** @type {any} */ state) {
  const items = Array.isArray(state?.items) ? state.items : [];
  const batches = Array.isArray(state?.batches) ? state.batches : [];
  const batchById = new Map(batches.map((/** @type {any} */ batch) => [batch.batchId, batch]));

  return items.filter((/** @type {any} */ item) => {
    if (!item || item.removedFromSource || item.legacyResolved || item.status === CHANGE_STATUS.VERIFIED) {
      return false;
    }
    if (item.anchorState === 'orphaned' && item.status === CHANGE_STATUS.PENDING) {
      return false;
    }

    if (item.unifiedState === UNIFIED_CHANGE_STATE.PENDING) {
      return true;
    }
    if (item.status === CHANGE_STATUS.PENDING && !item.activeBatchId) {
      return true;
    }

    const hasUnsentFollowUp = Boolean(item.hasUnverifiedFollowUp)
      || (item.revision ?? 1) > (item.deliveredRevision ?? 0);
    if (hasUnsentFollowUp && !item.activeBatchId && (item.status === CHANGE_STATUS.DONE || item.status === CHANGE_STATUS.REPLIED)) {
      return true;
    }

    const activeBatch = item.activeBatchId ? batchById.get(item.activeBatchId) : null;
    if (activeBatch && (activeBatch.status === 'unconfirmed' || activeBatch.status === 'delivery_failed')) {
      return true;
    }
    return false;
  });
}

/**
 * 判断是否存在需要用户关注的发送失败 / 超时未确认状态。
 */
export function hasChangeSheetDeliveryFallback(/** @type {any} */ state) {
  const phase = state?.delivery?.phase;
  if (phase === DELIVERY_PHASE.ERROR || phase === DELIVERY_PHASE.UNCONFIRMED) {
    return true;
  }
  const batches = Array.isArray(state?.batches) ? state.batches : [];
  return batches.some((/** @type {any} */ batch) => batch && batch.status === 'unconfirmed');
}

/**
 * 判断右侧工具栏的独立「修改单」入口是否应当显示：
 * 平时完全隐藏；仅当存在待发留存条目、发送失败/超时未确认回退条目、孤立标注或失效补评时显示。
 */
export function shouldShowChangeSheetEntry(/** @type {any} */ {
  state = null,
  backlogItems = null,
  detachedRepliesCount = 0,
  orphansCount = 0,
  reviewStored = null,
} = {}) {
  const items = backlogItems ?? selectChangeSheetBacklogItems(state);
  if (items.length > 0) return true;
  if (detachedRepliesCount > 0 || orphansCount > 0) return true;
  const stateItems = Array.isArray(state?.items) ? state.items : [];
  if (state?.styleReplies?.size) {
    for (const [key] of state.styleReplies) {
      const matched = stateItems.some(
        (/** @type {any} */ item) => item.kind === 'style' && `${item.sceneId}::${item.route || '/'}::${item.selector}::${item.prop}` === key,
      );
      if (!matched) return true;
    }
  }
  if (Array.isArray(reviewStored) && reviewStored.some(
    note => note?.status === 'orphaned' && !stateItems.some((/** @type {any} */ item) => item.annotationId === note.id),
  )) {
    return true;
  }
  return false;
}
