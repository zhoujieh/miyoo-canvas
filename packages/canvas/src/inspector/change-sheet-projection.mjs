// @ts-check
import {
  CHANGE_STATUS,
  DELIVERY_PHASE,
  UNIFIED_CHANGE_STATE,
  canVerifyItem,
  itemRoute,
  resolveUnifiedChangeItemState,
} from './change-sheet-state.mjs';
import {
  pickEffectiveLatestBatch,
  selectDeliverableItems,
} from './change-sheet-delivery.mjs';

/**
 * 按画板成组。同一画板在不同页面各有样式草稿时，样式按完整路由各自成组，
 * 评论等其他条目挂到路由相同的一组，没有对应路由时挂到该画板第一个样式页面。
 */
export function groupChangeItems(/** @type {any} */ items = []) {
  const styleRoutes = new Map();
  for (const item of items) {
    if (item.kind !== 'style') continue;
    if (!styleRoutes.has(item.sceneId)) styleRoutes.set(item.sceneId, []);
    const routes = styleRoutes.get(item.sceneId);
    if (!routes.includes(itemRoute(item.route))) routes.push(itemRoute(item.route));
  }
  const groupKey = (/** @type {any} */ item) => {
    const routes = styleRoutes.get(item.sceneId);
    if (!routes || routes.length < 2) return JSON.stringify([item.sceneId]);
    const route = routes.includes(itemRoute(item.route)) ? itemRoute(item.route) : routes[0];
    return JSON.stringify([item.sceneId, route]);
  };
  const pageMap = new Map();
  for (const item of items) {
    const key = groupKey(item);
    if (!pageMap.has(key)) {
      pageMap.set(key, {
        sceneId: item.sceneId,
        sceneTitle: item.sceneTitle || item.sceneId,
        route: itemRoute(item.route),
        device: item.device ?? null,
        serviceId: item.serviceId ?? null,
        elementsMap: new Map(),
      });
    }
    const page = pageMap.get(key);
    // 页面路由以样式草稿为准，评论的路由是画板入口，可能与实际预览页不同。
    if (item.kind === 'style' && !page.styleRoute) {
      page.styleRoute = true;
      page.route = itemRoute(item.route);
      page.device = item.device ?? page.device;
      page.serviceId = item.serviceId ?? page.serviceId;
    }
    const selector = item.selector || item.anchor?.target?.css || '';
    const elKey = selector || item.elementKey || item.id;
    if (!page.elementsMap.has(elKey)) {
      page.elementsMap.set(elKey, {
        elementKey: elKey,
        selector,
        tag: item.tag || '',
        elementText: item.elementText || '页面标注',
        items: [],
      });
    }
    page.elementsMap.get(elKey).items.push(item);
  }

  return [...pageMap.values()].map((/** @type {any} */ { elementsMap, styleRoute: _styleRoute, ...page }) => ({
    ...page,
    elements: [...elementsMap.values()],
  }));
}

export function deriveSheetSummary(/** @type {any} */ state) {
  const items = state?.items ?? [];
  const activeItems = items.filter((/** @type {any} */ item) =>
    !item.legacyResolved
    && !item.removedFromSource
    && !(item.anchorState === 'orphaned' && item.status === CHANGE_STATUS.PENDING));
  const legacyItems = items.filter((/** @type {any} */ item) =>
    item.legacyResolved && !item.removedFromSource && item.status !== CHANGE_STATUS.VERIFIED);
  const openItems = activeItems.filter((/** @type {any} */ item) => item.status !== CHANGE_STATUS.VERIFIED);
  const verifiedItems = activeItems.filter((/** @type {any} */ item) => item.status === CHANGE_STATUS.VERIFIED);

  const counts = {
    total: activeItems.length,
    remaining: openItems.length,
    pending: 0,
    notified: 0,
    acked: 0,
    done: 0,
    verified: verifiedItems.length,
    legacy: legacyItems.length,
    orphaned: items.filter((/** @type {any} */ item) => item.anchorState === 'orphaned' && !item.removedFromSource).length,
    missing: items.filter((/** @type {any} */ item) => item.anchorState === 'missing' && !item.removedFromSource).length,
    removed: items.filter((/** @type {any} */ item) => item.removedFromSource === true).length,
  };

  for (const item of openItems) {
    if (item.status === CHANGE_STATUS.PENDING) counts.pending += 1;
    else if (item.status === CHANGE_STATUS.NOTIFIED) counts.notified += 1;
    else if (item.status === CHANGE_STATUS.ACKED) counts.acked += 1;
    else if (item.status === CHANGE_STATUS.DONE || item.status === CHANGE_STATUS.REPLIED) counts.done += 1;
  }

  const batchesById = Array.isArray(state?.batches)
    ? new Map(state.batches.map((/** @type {any} */ batch) => [batch.batchId, batch]))
    : null;
  const unifiedCounts = {
    pending: 0,
    queued: 0,
    processing: 0,
    awaiting_verify: 0,
    verified: verifiedItems.length,
  };
  for (const item of openItems) {
    const unified = item.unifiedState ?? /** @type {any} */ (resolveUnifiedChangeItemState(item, { batchesById })).unifiedState;
    if (unified === UNIFIED_CHANGE_STATE.QUEUED) unifiedCounts.queued += 1;
    else if (unified === UNIFIED_CHANGE_STATE.PROCESSING) unifiedCounts.processing += 1;
    else if (unified === UNIFIED_CHANGE_STATE.AWAITING_VERIFY) unifiedCounts.awaiting_verify += 1;
    else unifiedCounts.pending += 1;
  }

  const deliverable = selectDeliverableItems(state);
  const hasDeliveredUnverified = openItems.some((/** @type {any} */ item) => (item.deliveredRevision ?? 0) > 0);
  const hasReworkDelta = hasDeliveredUnverified && deliverable.length > 0;
  const latestBatch = state?.latestBatch ?? state?.serverSummary?.latestBatch ?? pickEffectiveLatestBatch(state?.batches ?? []) ?? null;
  const unconfirmedBatch = latestBatch?.status === 'unconfirmed' ? latestBatch : null;
  const failedBatch = latestBatch?.status === 'delivery_failed' ? latestBatch : null;
  const delivery = state?.delivery ?? {};

  let primaryAction = 'none';
  if (activeItems.length > 0 && counts.remaining === 0) {
    primaryAction = 'all_verified';
  } else if (unconfirmedBatch) {
    primaryAction = 'unconfirmed_batch';
  } else if (hasReworkDelta) {
    primaryAction = 'notify_rework';
  } else if (deliverable.length > 0) {
    primaryAction = 'notify_agent';
  } else if (counts.done > 0) {
    primaryAction = 'refresh_verify';
  } else if (delivery.inFlight || counts.notified > 0 || counts.acked > 0) {
    primaryAction = 'waiting_agent';
  }

  return {
    ...counts,
    unifiedCounts,
    deliverableCount: deliverable.length,
    hasReworkDelta,
    shouldShowEntryPill: counts.remaining > 0,
    canVerifyItems: openItems.some(canVerifyItem),
    latestBatch,
    unconfirmedBatch,
    failedBatch,
    primaryAction,
  };
}

export function hydrateServerChangeSheet(/** @type {any} */ payload, /** @type {any} */ local = {}) {
  const data = payload?.data ?? {};
  const batches = Array.isArray(data.batches) ? data.batches : [];
  const batchesById = new Map(batches.map((/** @type {any} */ batch) => [batch.batchId, batch]));
  const lastBatchByItemId = new Map();
  for (const batch of batches) {
    if (!batch || batch.status === 'delivery_failed' || batch.status === 'superseded') continue;
    for (const fi of batch.frozenItems ?? []) {
      if (fi?.id) lastBatchByItemId.set(fi.id, batch);
    }
  }
  const rawItems = Array.isArray(data.items) ? data.items : [];
  const items = rawItems.map((/** @type {any} */ item) => ({
    ...item,
    ...resolveUnifiedChangeItemState(item, { batchesById, lastBatchByItemId, agentsById: local.agentsById ?? null }),
  }));
  const latestBatch = payload?.summary?.latestBatch ?? pickEffectiveLatestBatch(batches) ?? null;
  const inFlight = Boolean(local.inFlight) || latestBatch?.status === 'preparing' || latestBatch?.status === 'sending';
  const localError = typeof local.error === 'string' && local.error.trim() ? local.error.trim() : '';

  /** @type {string} */
  let phase = DELIVERY_PHASE.IDLE;
  let message = '';
  if (inFlight) {
    phase = DELIVERY_PHASE.NOTIFYING;
    message = '正在通过宿主通知 Agent 修改…';
  } else if (localError) {
    phase = DELIVERY_PHASE.ERROR;
    message = localError;
  } else if (latestBatch?.status === 'delivery_failed') {
    phase = DELIVERY_PHASE.ERROR;
    message = latestBatch.errorMessage || '通知未能发出，原修改单已保留';
  } else if (latestBatch?.status === 'unconfirmed') {
    phase = DELIVERY_PHASE.UNCONFIRMED;
    message = latestBatch.errorMessage || '消息已发出，但暂未收到确认回执';
  } else if (latestBatch?.status === 'notified') {
    phase = DELIVERY_PHASE.NOTIFIED;
    message = `已派发给 ${latestBatch.agentLabel || latestBatch.agentId || 'Agent'}，等待接单…`;
  } else if (latestBatch?.status === 'acked') {
    phase = DELIVERY_PHASE.ACKED;
    message = `${latestBatch.agentLabel || latestBatch.agentId || 'Agent'} 已接单修改中…`;
  } else if (latestBatch?.status === 'done') {
    phase = DELIVERY_PHASE.DONE;
    message = '';
  }

  return {
    schema: data.schema || 'miyoo-unified-change-sheet/1',
    projectId: payload?.projectId ?? data.projectId ?? local.projectId ?? 'default',
    etag: payload?.etag ?? null,
    selectedItemId: local.selectedItemId ?? data.selectedItemId ?? null,
    items,
    batches,
    latestBatch,
    serverSummary: payload?.summary ?? null,
    bindingSummary: payload?.bindingSummary ?? null,
    boardOwners: payload?.boardOwners ?? null,
    delivery: {
      phase,
      inFlight,
      batchId: latestBatch?.batchId ?? null,
      requestId: null,
      agentId: latestBatch?.agentId ?? null,
      agentLabel: latestBatch?.agentLabel ?? null,
      reason: latestBatch?.errorReason ?? null,
      message,
      updatedAt: latestBatch?.updatedAt ?? null,
    },
  };
}

/**
 * 刷新当前页并验收前分离「待验证真实状态」与「未发送本地新草稿」，
 * 确保验收时不会被本地预览草稿样式覆盖真实修改结果，且保留同单、选中项与视口滚动位置。
 */
export function buildRefreshAcceptanceSnapshot(/** @type {any} */ state, /** @type {any} */ {
  sceneId,
  viewport = null,
  scroll = null,
} = {}) {
  const unsentDraftItems = state.items.filter((/** @type {any} */ item) =>
    item.sceneId === sceneId
    && item.status === CHANGE_STATUS.PENDING
    && (item.deliveredRevision ?? 0) === 0);

  return {
    sceneId,
    projectId: state.projectId,
    selectedItemId: state.selectedItemId,
    viewport,
    scroll,
    preserveSheet: true,
    // 仅清理当前页已交付待验元素的本地临时草稿样式，保留未发送新草稿记录待后续独立重放。
    suppressDraftOverlayForDelivered: true,
    unsentDraftIds: unsentDraftItems.map((/** @type {any} */ item) => item.id),
    // 画布按 路由 + 选择器 + 属性 匹配本地草稿，避免多页面共用同一 id 时误保留。
    unsentDrafts: unsentDraftItems
      .filter((/** @type {any} */ item) => item.kind === 'style')
      .map((/** @type {any} */ item) => ({ sceneId: item.sceneId, route: itemRoute(item.route), selector: item.selector, prop: item.prop })),
  };
}
