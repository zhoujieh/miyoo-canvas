// @ts-check
import { CHANGE_STATUS, DELIVERY_PHASE, UNIFIED_CHANGE_STATE } from './change-sheet-model.mjs';

function hasFinitePoint(/** @type {any} */ pt) {
  return Boolean(pt && Number.isFinite(pt.x) && Number.isFinite(pt.y));
}

/**
 * 判断条目是否为无画布坐标、无具体画板元素定位的场景级条目（已从画布左上角停靠气泡收归「修改单」入口）。
 */
export function isUnanchoredSceneChangeItem(/** @type {any} */ item) {
  if (!item || typeof item !== 'object') return false;
  if (item.targetType !== 'scene') return false;
  if (hasFinitePoint(item.worldPoint) || hasFinitePoint(item.anchor?.worldPoint) || hasFinitePoint(item.anchor?.element?.worldPoint)) {
    return false;
  }
  if (hasFinitePoint(item.point)) {
    return false;
  }
  if (
    (typeof item.selector === 'string' && item.selector.trim())
    || (typeof item.anchor?.element?.selector === 'string' && item.anchor.element.selector.trim())
    || (typeof item.anchor?.target?.css === 'string' && item.anchor.target.css.trim())
    || item.anchor?.element?.bbox
  ) {
    return false;
  }
  return true;
}

/**
 * 筛选独立「修改单」应展示的条目（Issue #133 显隐边界）：
 * - 已直接发给 Agent 且正常处理中/待验收/已验收的条目不再在此展示（无坐标场景级未验收条目例外，收归此处）；
 * - 保留：
 *   1. 单独保存、未发送给 Agent 的评论（含未发送补评）；
 *   2. 单独保存、未发送给 Agent 的样式/属性修改（含未发送新修订）；
 *   3. 直发 Agent 失败或超时未改成功（unconfirmed / delivery_failed / 回退为 pending）而留存的条目；
 *   4. 无画布坐标的场景级未验收条目。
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
    if (isUnanchoredSceneChangeItem(item)) {
      return true;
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
 * 统计工具栏「修改单」入口角标总数（与 `shouldShowChangeSheetEntry` 同源，含 backlog、失效补评与孤立标注）。
 */
export function countChangeSheetEntryItems(/** @type {any} */ { state = null, backlogItems = null, reviewStored = null } = {}) {
  const items = backlogItems ?? selectChangeSheetBacklogItems(state);
  const stateItems = Array.isArray(state?.items) ? state.items : [];
  let detachedReplies = 0;
  if (state?.styleReplies?.size) {
    for (const [key] of state.styleReplies) {
      const matched = stateItems.some(
        (/** @type {any} */ item) => item.kind === 'style' && `${item.sceneId}::${item.route || '/'}::${item.selector}::${item.prop}` === key,
      );
      if (!matched) detachedReplies += 1;
    }
  }
  let orphans = 0;
  if (Array.isArray(reviewStored)) {
    for (const note of reviewStored) {
      if (note?.status === 'orphaned' && !stateItems.some((/** @type {any} */ item) => item.annotationId === note.id)) orphans += 1;
    }
  }
  return items.length + detachedReplies + orphans;
}

/**
 * 判断「修改单」当前在视口中是否真正可见（全屏模式下须同时处于 rightPeek 态）。
 */
export function isChangeSheetVisibleInViewport(/** @type {any} */ { drawerLayout, open, layout }) {
  return drawerLayout ? Boolean(open) : Boolean(open && layout.rightOpen && layout.activeRightTab?.kind === 'changes' && (!layout.canvasFullscreen || layout.canvasFullscreenRightPeek));
}

/**
 * 统一处理工具栏「修改单」点击切换（桌面全屏下临时拉出/收起右栏，非全屏防反转开关）。
 */
export function toggleChangeSheetInViewport(/** @type {any} */ { drawerLayout, visible, changeSheet, layout }) {
  if (drawerLayout) return changeSheet.toggleOpen();
  if (layout.canvasFullscreen) {
    if (!visible) { changeSheet.setOpen(true); layout.peekRightTab('changes', { title: '修改单' }); }
    else layout.setCanvasFullscreenRightPeek(false);
    return;
  }
  if (!visible) { changeSheet.setOpen(true); layout.openTab('changes', { title: '修改单' }); }
  else changeSheet.setOpen(false);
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
  if (detachedRepliesCount > 0 || orphansCount > 0) return true;
  return countChangeSheetEntryItems({ state, backlogItems, reviewStored }) > 0;
}
