// @ts-check
import { AGENT_BRAND_RULES } from '../agents/agent-target.mjs';

export const CHANGE_STATUS = Object.freeze({
  PENDING: 'pending',
  NOTIFIED: 'notified',
  ACKED: 'acked',
  REPLIED: 'replied',
  DONE: 'done',
  VERIFIED: 'verified',
});

export const UNIFIED_CHANGE_STATE = Object.freeze({
  PENDING: 'pending',
  QUEUED: 'queued',
  PROCESSING: 'processing',
  AWAITING_VERIFY: 'awaiting_verify',
  VERIFIED: 'verified',
});

export const UNIFIED_STATE_LABELS = Object.freeze({
  [UNIFIED_CHANGE_STATE.PENDING]: '待发送',
  [UNIFIED_CHANGE_STATE.QUEUED]: '排队中',
  [UNIFIED_CHANGE_STATE.PROCESSING]: '处理中',
  [UNIFIED_CHANGE_STATE.AWAITING_VERIFY]: '待验证',
  [UNIFIED_CHANGE_STATE.VERIFIED]: '已验证',
});

function inferUnifiedAgentBrand(/** @type {any} */ agent) {
  if (typeof agent?.brand === 'string' && agent.brand.trim()) {
    const rawBrand = agent.brand.trim().toLowerCase();
    if (AGENT_BRAND_RULES.some(entry => entry.brand === rawBrand)) return rawBrand;
  }
  const candidates = [agent?.clientInfo?.name, agent?.agentType, agent?.name, agent?.label, agent?.agentLabel, agent?.agentId]
    .filter(value => typeof value === 'string' && value.trim());
  for (const text of candidates) {
    const matched = AGENT_BRAND_RULES.find(entry => entry.pattern.test(text));
    if (matched) return matched.brand;
  }
  return null;
}

export function resolveUnifiedChangeItemState(/** @type {any} */ item, /** @type {any} */ { batchesById = null, lastBatchByItemId = null, agentsById = null } = {}) {
  if (!item || typeof item !== 'object') return null;
  const activeBatch = item.activeBatchId && batchesById ? (batchesById.get(item.activeBatchId) ?? null) : null;
  const lastBatch = activeBatch ?? (lastBatchByItemId ? (lastBatchByItemId.get(item.id) ?? null) : null);

  /** @type {string} */
  let unifiedState = UNIFIED_CHANGE_STATE.PENDING;
  if (item.status === CHANGE_STATUS.VERIFIED) {
    unifiedState = UNIFIED_CHANGE_STATE.VERIFIED;
  } else if (item.status === CHANGE_STATUS.DONE || item.status === CHANGE_STATUS.REPLIED) {
    const upToDate = !item.hasUnverifiedFollowUp && (item.revision ?? 1) <= (item.deliveredRevision ?? 0);
    if (upToDate) {
      unifiedState = UNIFIED_CHANGE_STATE.AWAITING_VERIFY;
    } else if (activeBatch?.status === 'acked') {
      unifiedState = UNIFIED_CHANGE_STATE.PROCESSING;
    } else if (item.activeBatchId) {
      unifiedState = UNIFIED_CHANGE_STATE.QUEUED;
    } else {
      unifiedState = UNIFIED_CHANGE_STATE.PENDING;
    }
  } else if (item.status === CHANGE_STATUS.ACKED) {
    unifiedState = (activeBatch?.status === 'done' || activeBatch?.status === 'replied')
      ? UNIFIED_CHANGE_STATE.AWAITING_VERIFY
      : UNIFIED_CHANGE_STATE.PROCESSING;
  } else if (item.status === CHANGE_STATUS.NOTIFIED) {
    if (activeBatch?.status === 'acked' || (activeBatch?.dispatchOptions?.dispatchMode === 'orca-direct' && activeBatch?.hasHostReceipt)) {
      unifiedState = UNIFIED_CHANGE_STATE.PROCESSING;
    } else if (activeBatch?.status === 'done' || activeBatch?.status === 'replied') {
      unifiedState = UNIFIED_CHANGE_STATE.AWAITING_VERIFY;
    } else {
      unifiedState = UNIFIED_CHANGE_STATE.QUEUED;
    }
  } else if (item.activeBatchId) {
    unifiedState = activeBatch?.status === 'acked'
      ? UNIFIED_CHANGE_STATE.PROCESSING
      : UNIFIED_CHANGE_STATE.QUEUED;
  }

  const batchSummary = activeBatch
    ? {
        batchId: activeBatch.batchId,
        status: activeBatch.status,
        frozenAt: activeBatch.frozenAt ?? null,
        ackedAt: activeBatch.ackedAt ?? null,
        reportedAt: activeBatch.reportedAt ?? null,
        recallable: item.status === CHANGE_STATUS.NOTIFIED && activeBatch.status === 'notified',
      }
    : (item.batch ?? (lastBatch
        ? {
            batchId: lastBatch.batchId,
            status: lastBatch.status,
            frozenAt: lastBatch.frozenAt ?? null,
            ackedAt: lastBatch.ackedAt ?? null,
            reportedAt: lastBatch.reportedAt ?? null,
            recallable: false,
          }
        : null));

  const resolvedAgentId = activeBatch?.agentId || item.agent?.agentId || item.handledBy || lastBatch?.agentId || null;
  const connected = resolvedAgentId && agentsById ? (agentsById.get(resolvedAgentId) ?? null) : null;
  const resolvedLabel = connected?.name || activeBatch?.agentLabel || item.agent?.agentLabel || lastBatch?.agentLabel || resolvedAgentId;
  const brand = connected
    ? inferUnifiedAgentBrand(connected)
    : (item.agent?.brand ?? (resolvedLabel ? inferUnifiedAgentBrand({ name: resolvedLabel }) : null));
  const boardId = item.boardId ?? item.sceneId ?? null;

  return {
    unifiedState,
    unifiedLabel: unifiedState === UNIFIED_CHANGE_STATE.AWAITING_VERIFY && item.status === CHANGE_STATUS.REPLIED
      ? 'AI 已回复，待你验收'
      : (/** @type {Record<string, string>} */ (UNIFIED_STATE_LABELS)[unifiedState] ?? '待发送'),
    boardId,
    anchorInfo: item.anchorInfo ?? {
      boardId,
      sceneId: item.sceneId ?? null,
      route: item.route ?? '/',
      selector: item.selector || null,
      elementText: item.elementText || null,
      elementKey: item.elementKey || null,
      point: item.point ?? null,
      anchor: item.anchor ?? null,
      anchorState: item.anchorState ?? 'located',
    },
    batch: batchSummary,
    agent: resolvedAgentId
      ? {
          agentId: resolvedAgentId,
          agentLabel: resolvedLabel,
          agentType: connected?.agentType ?? item.agent?.agentType ?? null,
          brand,
          color: connected?.displayColor ?? connected?.color ?? item.agent?.color ?? null,
        }
      : null,
  };
}

export function resolveUnifiedChangeState(/** @type {any} */ item, /** @type {any} */ batches = []) {
  if (!item) return UNIFIED_CHANGE_STATE.PENDING;
  const batchesById = batches?.length ? new Map(batches.map((/** @type {any} */ b) => [b.batchId, b])) : null;
  return /** @type {any} */ (resolveUnifiedChangeItemState(item, { batchesById })).unifiedState;
}

export const DELIVERY_PHASE = Object.freeze({
  IDLE: 'idle',
  NOTIFYING: 'notifying',
  NOTIFIED: 'notified',
  ACKED: 'acked',
  DONE: 'done',
  UNCONFIRMED: 'unconfirmed',
  ERROR: 'error',
});

const KIND_DESCRIPTORS = /** @type {Record<string, any>} */ (Object.freeze({
  style: Object.freeze({ kind: 'style', badgeLabel: '属性', iconName: 'PaintbrushVertical' }),
  comment: Object.freeze({ kind: 'comment', badgeLabel: '评论', iconName: 'MessageSquare' }),
  layout: Object.freeze({ kind: 'layout', badgeLabel: '布局', iconName: 'Layers' }),
  content: Object.freeze({ kind: 'content', badgeLabel: '文案', iconName: 'FileText' }),
}));

export function describeChangeKind(/** @type {any} */ kind, /** @type {any} */ customLabel) {
  const known = KIND_DESCRIPTORS[kind];
  if (known) return known;
  return {
    kind: kind || 'custom',
    badgeLabel: customLabel || '变更',
    iconName: 'FileText',
  };
}

export const styleItemKey = (/** @type {any} */ sceneId, /** @type {any} */ selector, /** @type {any} */ prop) => `style:${sceneId}::${selector}::${prop}`;

export const itemRoute = (/** @type {any} */ route) => route || '/';

/**
 * 样式草稿按 画板 + 完整路由 + 选择器 + 属性 区分。
 * 旧数据的 id 不含路由，沿用并按其记录的路由匹配；同一画板另一页面出现相同选择器和属性时，
 * id 追加路由后缀。服务端使用同一规则，保证两端 id 一致。
 */
// 样式条目属于完整路由。其他页面的草稿不能当作当前页面的已有条目。
export function sameStyleRoute(/** @type {any} */ item, /** @type {any} */ route) {
  return itemRoute(item?.route) === itemRoute(route);
}

// 定位样式条目前核对当前预览页面，条目没有记录路由或页面尚未上报路由时不拦截。
export function styleItemOnOtherPage(/** @type {any} */ item, /** @type {any} */ frameRoute) {
  return item?.kind === 'style' && Boolean(item.route) && Boolean(frameRoute) && item.route !== frameRoute;
}

export function resolveStyleItemId(/** @type {any} */ items, /** @type {any} */ {
  sceneId,
  selector,
  prop,
  route,
  serviceId = null,
  scopeMode = null,
  ruleSelector = null,
  fallbackSignature = null,
}) {
  if (scopeMode === 'rule' || scopeMode === 'fallback' || ruleSelector || fallbackSignature) {
    const sharedIdx = items.findIndex((/** @type {any} */ item) => {
      if (item?.kind !== 'style' || item.prop !== prop) return false;
      if ((item.serviceId ?? null) !== (serviceId ?? null)) return false;
      if (ruleSelector) return item.ruleSelector === ruleSelector;
      if (fallbackSignature) return item.fallbackSignature === fallbackSignature;
      return false;
    });
    if (sharedIdx >= 0) return { id: items[sharedIdx].id, index: sharedIdx };
  }
  const base = styleItemKey(sceneId, selector, prop);
  const wanted = itemRoute(route);
  const legacy = items.findIndex((/** @type {any} */ item) => item.id === base);
  if (legacy >= 0 && itemRoute(items[legacy].route) === wanted) return { id: base, index: legacy };
  const suffixed = `${base}@${wanted}`;
  const index = items.findIndex((/** @type {any} */ item) => item.id === suffixed);
  if (index >= 0) return { id: suffixed, index };
  return { id: legacy < 0 ? base : suffixed, index: -1 };
}
export const commentItemKey = (/** @type {any} */ annotationId) => `comment:${annotationId}`;

export function isOpenChangeItem(/** @type {any} */ item) {
  if (!item || item.legacyResolved || item.removedFromSource) return false;
  if (item.anchorState === 'orphaned' && item.status === CHANGE_STATUS.PENDING) return false;
  return item.status !== CHANGE_STATUS.VERIFIED;
}

export function canVerifyItem(/** @type {any} */ item) {
  if (!item || item.legacyResolved || item.removedFromSource) return false;
  return (item.status === CHANGE_STATUS.DONE || item.status === CHANGE_STATUS.REPLIED)
    && !item.hasUnverifiedFollowUp
    && (item.revision ?? 1) <= (item.deliveredRevision ?? 0);
}

export function sameReviewVersion(/** @type {any} */ item, /** @type {any} */ latest) {
  return canVerifyItem(item) && canVerifyItem(latest) && item.id === latest.id
    && item.projectId === latest.projectId && item.createdAt === latest.createdAt
    && item.revision === latest.revision && item.deliveredRevision === latest.deliveredRevision
    && item.updatedAt === latest.updatedAt;
}

export const styleReplyKey = (/** @type {any} */ item) => JSON.stringify([item.id, item.createdAt]);

export function canReplyToItem(/** @type {any} */ item) {
  return item && !item.legacyResolved && !item.removedFromSource && item.status !== CHANGE_STATUS.VERIFIED
    && (item.kind !== 'style' || !['missing', 'orphaned'].includes(item.anchorState))
    && ((item.deliveredRevision ?? 0) > 0 || item.status === CHANGE_STATUS.DONE || item.status === CHANGE_STATUS.REPLIED || item.hasUnverifiedFollowUp);
}

export function createChangeSheetState(/** @type {any} */ {
  projectId,
  items = [],
  delivery = null,
  selectedItemId = null,
} = {}) {
  if (!projectId || typeof projectId !== 'string') {
    throw new Error('修改单必须绑定明确的 projectId');
  }
  return {
    schema: 'miyoo-unified-change-sheet/1',
    projectId,
    items: items.map((/** @type {any} */ item) => ({ ...item })),
    selectedItemId,
    delivery: delivery ?? {
      phase: DELIVERY_PHASE.IDLE,
      inFlight: false,
      batchId: null,
      requestId: null,
      agentId: null,
      agentLabel: null,
      reason: null,
      message: '',
      updatedAt: null,
    },
  };
}
