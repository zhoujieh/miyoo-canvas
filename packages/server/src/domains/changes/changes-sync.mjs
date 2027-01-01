// @ts-check
import { createHash } from 'node:crypto';
import { SCHEMA_VERSION } from '@miyoo/schema';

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

const UNIFIED_STATE_LABELS = /** @type {Readonly<Record<string, string>>} */ (Object.freeze({
  [UNIFIED_CHANGE_STATE.PENDING]: '待发送',
  [UNIFIED_CHANGE_STATE.QUEUED]: '排队中',
  [UNIFIED_CHANGE_STATE.PROCESSING]: '处理中',
  [UNIFIED_CHANGE_STATE.AWAITING_VERIFY]: '待验证',
  [UNIFIED_CHANGE_STATE.VERIFIED]: '已验证',
}));

export const BATCH_STATUS = Object.freeze({
  PREPARING: 'preparing',
  SENDING: 'sending',
  NOTIFIED: 'notified',
  ACKED: 'acked',
  REPLIED: 'replied',
  DONE: 'done',
  DELIVERY_FAILED: 'delivery_failed',
  UNCONFIRMED: 'unconfirmed',
  SUPERSEDED: 'superseded',
});

export function commentItemKey(/** @type {string} */ annotationId) {
  return `comment:${annotationId}`;
}

export function annotationDigest(/** @type {any} */ note) {
  return createHash('sha256').update(JSON.stringify({
    text: note?.text ?? '',
    replies: Array.isArray(note?.['x-replies']) ? note['x-replies'] : [],
    attachments: Array.isArray(note?.['x-attachments']) ? note['x-attachments'] : [],
  })).digest('hex');
}

/**
 * 构建容器映射表：同时覆盖 `canvas.scenes` 与 `canvas.groups`，
 * 避免自由画布场景级指令被误判为 `scene_missing`。
 */
export function buildSceneMap(/** @type {any} */ canvas) {
  /** @type {Map<string, any>} */
  const map = new Map();
  for (const scene of canvas?.scenes ?? []) {
    if (scene?.id) map.set(scene.id, scene);
  }
  for (const group of canvas?.groups ?? []) {
    if (group?.id && !map.has(group.id)) map.set(group.id, group);
  }
  return map;
}

function isNonCommentAnchorLocated(/** @type {any} */ item, /** @type {Map<string, any>} */ sceneMap) {
  if (!item) return true;
  if (item.sceneId === ':overview') return true;
  if (item.targetType === 'project') return true;
  if (sceneMap.has(item.sceneId)) return true;
  if (item.targetType === 'scene' && item.worldPoint && typeof item.worldPoint === 'object') {
    return true;
  }
  return false;
}

function resolveAnnotationTrustDomain(/** @type {any} */ note, /** @type {any} */ existing = null) {
  if (note?.['x-trust-domain'] === 'public' || note?.['x-anchor']?.['x-trust-domain'] === 'public') {
    return 'public';
  }
  if (note?.['x-trust-domain'] === 'local' || note?.['x-anchor']?.['x-trust-domain'] === 'local') {
    return 'local';
  }
  if (existing?.['x-trust-domain'] === 'public' || existing?.anchor?.['x-trust-domain'] === 'public') {
    return 'public';
  }
  return 'local';
}

// 来源的 resolved 是独立于人工验收的暂停状态。修改单的「转为待改」不会改写
// 旧标注文件，因此只对本次 resolved 保留显式重开标记，看到新的来源状态即撤销。
/** @param {any} doc @param {any} annotations @param {string} now @param {any} [event] */
export function syncCommentResolutions(doc, annotations, now, event = null) {
  const notes = new Map((annotations?.items ?? []).filter(Boolean).map((/** @type {any} */ note) => [note.id, note]));
  let changed = false;
  const items = (doc.items ?? []).map((/** @type {any} */ item) => {
    if (item.kind !== 'comment' || item.removedFromSource) return item;
    if (item.status === CHANGE_STATUS.VERIFIED) return item;
    const note = notes.get(item.annotationId);
    if (!note) return item;
    const reopened = item['x-miyoo-reopened'] === true;
    const explicit = event?.id === note.id && event.status === note.status;
    // 外部处理后立刻从标注入口重开，中间可能还没有任何一次修改单读取。
    const wasResolved = explicit && event.previousStatus === 'resolved' && !reopened;
    if (!item.legacyResolved && note['x-verified'] !== true && (wasResolved || (note.status === 'resolved' && (!reopened || explicit)))) {
      changed = true;
      return {
        ...item,
        legacyStatus: note.status,
        legacyResolved: true,
        'x-miyoo-reopened': false,
        // 旧回报只能结算原批次，不能再修改当前条目。
        revision: (item.revision ?? 1) + 1,
        hasUnverifiedFollowUp: false,
        updatedAt: now,
      };
    }
    if (reopened && note.status !== 'resolved') {
      changed = true;
      return { ...item, 'x-miyoo-reopened': false };
    }
    return item;
  });
  return changed ? { ...doc, items } : doc;
}

/** @param {any} doc @param {{ projectId: string, canvas?: any, annotations?: any, now: string }} opts */
export function syncDocumentWithAnnotations(doc, { projectId, canvas, annotations, now }) {
  doc = syncCommentResolutions(doc, annotations, now);
  const sceneMap = buildSceneMap(canvas);
  const canvasLoaded = Boolean(canvas && (Array.isArray(canvas.scenes) || Array.isArray(canvas.groups)));
  const annotationsLoaded = Boolean(annotations && Array.isArray(annotations.items));
  const existingItems = Array.isArray(doc.items) ? doc.items : [];
  /** @type {any[]} */
  const nextNonComments = [];
  /** @type {Map<string, any>} */
  const commentByAnnotationId = new Map();

  for (const item of existingItems) {
    if (!item || typeof item !== 'object') continue;
    if (item.kind === 'comment' && item.annotationId) {
      commentByAnnotationId.set(item.annotationId, item);
    } else {
      const anchorState = canvasLoaded
        ? (isNonCommentAnchorLocated(item, sceneMap) ? 'located' : 'scene_missing')
        : (item.anchorState ?? 'located');
      nextNonComments.push({
        ...item,
        anchorState,
      });
    }
  }

  /** @type {any[]} */
  const nextComments = [];
  /** @type {Set<string>} */
  const seenAnnotationIds = new Set();

  for (const note of annotations?.items ?? []) {
    if (!note?.id) continue;
    seenAnnotationIds.add(note.id);
    const existing = commentByAnnotationId.get(note.id);
    const trustDomain = resolveAnnotationTrustDomain(note, existing);

    if (note.status === 'deleted' || note.status === 'removed') {
      if (existing) {
        nextComments.push({
          ...existing,
          'x-trust-domain': trustDomain,
          anchorState: 'removed',
          removedFromSource: true,
          legacyStatus: note.status,
          textSnapshot: note.text ?? existing.textSnapshot ?? '',
        });
      }
      continue;
    }

    if (note.status === 'orphaned') {
      if (existing) {
        const board = sceneMap.get(note.scene);
        const replies = Array.isArray(note['x-replies']) ? note['x-replies'] : [];
        nextComments.push({
          ...existing,
          'x-trust-domain': trustDomain,
          sceneTitle: board?.title ?? note.sceneTitle ?? existing.sceneTitle ?? note.scene,
          route: note.route ?? board?.source?.path ?? existing.route ?? '/',
          point: note.point ?? existing.point ?? null,
          anchor: note['x-anchor'] ?? existing.anchor ?? null,
          anchorState: 'orphaned',
          removedFromSource: Boolean(existing.removedFromSource),
          legacyStatus: 'orphaned',
          textSnapshot: note.text ?? existing.textSnapshot ?? '',
          syncedReplyCount: replies.length,
        });
      }
      continue;
    }

    const id = commentItemKey(note.id);
    const board = sceneMap.get(note.scene);
    const serviceId = board?.source?.service ?? existing?.serviceId ?? null;
    const replies = Array.isArray(note['x-replies']) ? note['x-replies'] : [];
    const currentHash = annotationDigest(note);

    if (!existing) {
      const isVerifiedNote = note['x-verified'] === true;
      const isLegacyResolved = !isVerifiedNote && note.status === 'resolved';
      nextComments.push({
        id,
        kind: 'comment',
        projectId,
        annotationId: note.id,
        'x-trust-domain': trustDomain,
        sceneId: note.scene,
        sceneTitle: board?.title ?? note.sceneTitle ?? note.scene,
        route: note.route ?? board?.source?.path ?? '/',
        device: note.device ?? null,
        serviceId,
        selector: note['x-anchor']?.selector || note['x-anchor']?.target?.css || '',
        elementText: note['x-anchor']?.text || note['x-anchor']?.target?.text || '页面标注',
        elementKey: note['x-anchor']?.selector || note['x-anchor']?.target?.css || note['x-anchor']?.text || note['x-anchor']?.target?.text || `point:${note.id}`,
        point: note.point ?? null,
        anchor: note['x-anchor'] ?? null,
        anchorState: 'located',
        removedFromSource: false,
        textSnapshot: note.text ?? '',
        legacyStatus: note.status ?? 'open',
        legacyResolved: isLegacyResolved,
        sourceHash: currentHash,
        syncedReplyCount: replies.length,
        status: isVerifiedNote ? CHANGE_STATUS.VERIFIED : CHANGE_STATUS.PENDING,
        revision: 1,
        deliveredRevision: 0,
        pendingDeliveredRevision: null,
        deliveredReplyCount: 0,
        hasUnverifiedFollowUp: false,
        activeBatchId: null,
        handledBy: null,
        agentSummary: '',
        createdAt: note.createdAt ?? now,
        updatedAt: note.createdAt ?? now,
        verifiedAt: null,
        verifiedBy: null,
      });
      continue;
    }

    if (existing.removedFromSource) {
      // 已明确删除的历史条目不得静默复活。
      nextComments.push(existing);
      continue;
    }

    const contentChanged = existing.sourceHash !== currentHash || (existing.syncedReplyCount ?? 0) !== replies.length;
    const hadDelivery = (existing.deliveredRevision ?? 0) > 0 || Boolean(existing.activeBatchId);
    const nextRevision = contentChanged ? (existing.revision ?? 1) + 1 : (existing.revision ?? 1);
    const nextFollowUp = contentChanged && hadDelivery && !existing.legacyResolved
      ? true
      : Boolean(existing.hasUnverifiedFollowUp);
    let nextStatus = existing.status;
    if (contentChanged && !existing.legacyResolved && [CHANGE_STATUS.VERIFIED, CHANGE_STATUS.DONE, CHANGE_STATUS.REPLIED].includes(nextStatus)) {
      nextStatus = CHANGE_STATUS.PENDING;
    }

    nextComments.push({
      ...existing,
      projectId,
      'x-trust-domain': trustDomain,
      sceneId: note.scene,
      sceneTitle: board?.title ?? note.sceneTitle ?? existing.sceneTitle ?? note.scene,
      route: note.route ?? board?.source?.path ?? existing.route ?? '/',
      device: note.device ?? existing.device ?? null,
      serviceId: serviceId ?? existing.serviceId ?? null,
      selector: note['x-anchor']?.selector || note['x-anchor']?.target?.css || existing.selector || '',
      elementText: note['x-anchor']?.text || note['x-anchor']?.target?.text || existing.elementText || '页面标注',
      point: note.point ?? existing.point ?? null,
      anchor: note['x-anchor'] ?? existing.anchor ?? null,
      anchorState: 'located',
      removedFromSource: false,
      textSnapshot: note.text ?? existing.textSnapshot ?? '',
      legacyStatus: note.status ?? 'open',
      legacyResolved: Boolean(existing.legacyResolved),
      sourceHash: currentHash,
      syncedReplyCount: replies.length,
      status: nextStatus,
      revision: nextRevision,
      hasUnverifiedFollowUp: nextFollowUp,
      updatedAt: contentChanged ? now : (existing.updatedAt ?? now),
      verifiedAt: nextStatus === CHANGE_STATUS.VERIFIED ? existing.verifiedAt ?? null : null,
      verifiedBy: nextStatus === CHANGE_STATUS.VERIFIED ? existing.verifiedBy ?? null : null,
    });
  }

  for (const [annotationId, existing] of commentByAnnotationId.entries()) {
    if (seenAnnotationIds.has(annotationId)) continue;
    if (existing.removedFromSource) {
      nextComments.push({
        ...existing,
        anchorState: 'removed',
        removedFromSource: true,
      });
      continue;
    }
    // 仅从源文件中缺席（无明确删除事件或删除标记）时只标 missing，完整保留原记录、核验与批次历史。
    nextComments.push({
      ...existing,
      anchorState: annotationsLoaded ? 'missing' : (existing.anchorState === 'orphaned' ? 'orphaned' : 'missing'),
      removedFromSource: false,
    });
  }

  return {
    ...doc,
    schema: SCHEMA_VERSION,
    projectId,
    items: [...nextNonComments, ...nextComments],
    batches: Array.isArray(doc.batches) ? doc.batches : [],
  };
}

const AGENT_BRAND_PATTERNS = [
  { brand: 'claude', pattern: /claude|anthropic/i },
  { brand: 'antigravity', pattern: /antigravity|\bagy\b/i },
  { brand: 'codex', pattern: /codex|openai/i },
  { brand: 'cursor', pattern: /cursor/i },
  { brand: 'copilot', pattern: /copilot/i },
];

function inferAgentBrand(/** @type {any} */ agent) {
  const candidates = [agent?.clientInfo?.name, agent?.agentType, agent?.name]
    .filter(v => typeof v === 'string' && v.trim());
  for (const text of candidates) {
    const matched = AGENT_BRAND_PATTERNS.find(entry => entry.pattern.test(text));
    if (matched) return matched.brand;
  }
  return null;
}

/** @param {any} item @param {{ batchesById?: Map<string, any> | null, lastBatchByItemId?: Map<string, any> | null, agentsById?: Map<string, any> | null }} [opts] */
export function resolveUnifiedChangeItemState(item, { batchesById = null, lastBatchByItemId = null, agentsById = null } = {}) {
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
    } else if (activeBatch?.status === BATCH_STATUS.ACKED) {
      unifiedState = UNIFIED_CHANGE_STATE.PROCESSING;
    } else if (item.activeBatchId) {
      unifiedState = UNIFIED_CHANGE_STATE.QUEUED;
    } else {
      unifiedState = UNIFIED_CHANGE_STATE.PENDING;
    }
  } else if (item.status === CHANGE_STATUS.ACKED) {
    unifiedState = [BATCH_STATUS.DONE, BATCH_STATUS.REPLIED].includes(activeBatch?.status)
      ? UNIFIED_CHANGE_STATE.AWAITING_VERIFY
      : UNIFIED_CHANGE_STATE.PROCESSING;
  } else if (item.status === CHANGE_STATUS.NOTIFIED) {
    if (activeBatch?.status === BATCH_STATUS.ACKED || (activeBatch?.dispatchOptions?.dispatchMode === 'orca-direct' && activeBatch?.hasHostReceipt)) {
      unifiedState = UNIFIED_CHANGE_STATE.PROCESSING;
    } else if ([BATCH_STATUS.DONE, BATCH_STATUS.REPLIED].includes(activeBatch?.status)) {
      unifiedState = UNIFIED_CHANGE_STATE.AWAITING_VERIFY;
    } else {
      unifiedState = UNIFIED_CHANGE_STATE.QUEUED;
    }
  } else if (item.activeBatchId) {
    unifiedState = activeBatch?.status === BATCH_STATUS.ACKED
      ? UNIFIED_CHANGE_STATE.PROCESSING
      : UNIFIED_CHANGE_STATE.QUEUED;
  }

  const resolvedAgentId = activeBatch?.agentId || item.handledBy || lastBatch?.agentId || null;
  const connected = resolvedAgentId && agentsById ? (agentsById.get(resolvedAgentId) ?? null) : null;
  const resolvedAgentLabel = connected?.name || activeBatch?.agentLabel || lastBatch?.agentLabel || resolvedAgentId;
  const brand = connected ? inferAgentBrand(connected) : (resolvedAgentLabel ? inferAgentBrand({ name: resolvedAgentLabel }) : null);
  const boardId = item.boardId ?? item.sceneId ?? null;

  const unifiedLabel = unifiedState === UNIFIED_CHANGE_STATE.AWAITING_VERIFY && item.status === CHANGE_STATUS.REPLIED
    ? 'Agent 已回复，待你验收'
    : (UNIFIED_STATE_LABELS[unifiedState] ?? '待发送');
  return {
    unifiedState,
    unifiedLabel,
    boardId,
    anchorInfo: {
      boardId,
      sceneId: item.sceneId ?? null,
      route: item.route ?? '/',
      selector: item.selector || null,
      elementText: item.elementText || null,
      elementKey: item.elementKey || null,
      point: item.point ?? null,
      ...(item.worldPoint ? { worldPoint: item.worldPoint } : {}),
      anchor: item.anchor ?? null,
      anchorState: item.anchorState ?? 'located',
    },
    batch: activeBatch
      ? {
          batchId: activeBatch.batchId,
          status: activeBatch.status,
          frozenAt: activeBatch.frozenAt ?? null,
          ackedAt: activeBatch.ackedAt ?? null,
          reportedAt: activeBatch.reportedAt ?? null,
          recallable: item.status === CHANGE_STATUS.NOTIFIED && activeBatch.status === BATCH_STATUS.NOTIFIED,
        }
      : (lastBatch
          ? {
              batchId: lastBatch.batchId,
              status: lastBatch.status,
              frozenAt: lastBatch.frozenAt ?? null,
              ackedAt: lastBatch.ackedAt ?? null,
              reportedAt: lastBatch.reportedAt ?? null,
              recallable: false,
            }
          : null),
    agent: resolvedAgentId
      ? {
          agentId: resolvedAgentId,
          agentLabel: resolvedAgentLabel,
          agentType: connected?.agentType ?? null,
          brand,
          color: connected?.color ?? null,
        }
      : null,
  };
}

/** @param {any} doc @param {any} annotations @param {{ connectedAgents?: any[] }} [opts] */
export function hydrateItemsForView(doc, annotations, { connectedAgents = [] } = {}) {
  const noteById = new Map((annotations?.items ?? []).map((/** @type {any} */ note) => [note.id, note]));
  const batches = Array.isArray(doc?.batches) ? doc.batches : [];
  const batchesById = new Map(batches.map((/** @type {any} */ b) => [b.batchId, b]));
  const lastBatchByItemId = new Map();
  for (const batch of batches) {
    if (!batch || batch.status === BATCH_STATUS.DELIVERY_FAILED || batch.status === BATCH_STATUS.SUPERSEDED) continue;
    for (const fi of batch.frozenItems ?? []) {
      if (fi?.id) lastBatchByItemId.set(fi.id, batch);
    }
  }
  const agentsById = new Map((connectedAgents ?? []).filter(a => a?.agentId).map(a => [a.agentId, a]));

  return (doc.items ?? []).map((/** @type {any} */ item) => {
    const note = item.kind === 'comment' ? noteById.get(item.annotationId) : null;
    const base = item.kind !== 'comment'
      ? { ...item }
      : (!note
          ? {
              ...item,
              text: item.textSnapshot ?? '',
              author: null,
              attachments: [],
              replies: [],
            }
          : {
              ...item,
              text: note.text,
              author: note.author ?? '未署名',
              authorAvatar: note['x-author-avatar'] ?? null,
              attachments: Array.isArray(note['x-attachments']) ? note['x-attachments'] : [],
              replies: Array.isArray(note['x-replies']) ? note['x-replies'] : [],
              legacyStatus: note.status ?? item.legacyStatus ?? 'open',
            });
    const unified = resolveUnifiedChangeItemState(base, { batchesById, lastBatchByItemId, agentsById });
    return {
      ...base,
      ...unified,
    };
  });
}

export function selectDeliverableItems(/** @type {any[]} */ items = []) {
  const openItems = items.filter(item => (
    item
    && !item.legacyResolved
    && !item.removedFromSource
    && item.anchorState !== 'orphaned'
    && item.anchorState !== 'missing'
    && item.status !== CHANGE_STATUS.VERIFIED
  ));
  return openItems.filter(item => {
    const rev = item.revision ?? 1;
    const pendingRev = item.pendingDeliveredRevision ?? 0;
    const deliveredRev = item.deliveredRevision ?? 0;
    if (item.activeBatchId && pendingRev >= rev && !item.hasUnverifiedFollowUp) {
      return false;
    }
    if (item.status === CHANGE_STATUS.PENDING) return true;
    if (item.hasUnverifiedFollowUp) return true;
    return rev > deliveredRev && rev > pendingRev;
  });
}

export function pickEffectiveLatestBatch(/** @type {any[]} */ batches = []) {
  for (let idx = batches.length - 1; idx >= 0; idx -= 1) {
    const batch = batches[idx];
    if (!batch) continue;
    if (batch.status === BATCH_STATUS.SUPERSEDED && batch.errorReason === 'recalled_by_user') {
      continue;
    }
    return batch;
  }
  return null;
}

/** @param {any[]} [items] @param {any[]} [batches] */
export function summarizeView(items = [], batches = []) {
  const isOrphanedPending = (/** @type {any} */ item) => item.anchorState === 'orphaned' && item.status === CHANGE_STATUS.PENDING;
  const active = items.filter(item => !item.legacyResolved && !item.removedFromSource && !isOrphanedPending(item));
  const legacy = items.filter(item => item.legacyResolved && !item.removedFromSource && item.status !== CHANGE_STATUS.VERIFIED);
  const open = active.filter(item => item.status !== CHANGE_STATUS.VERIFIED);
  const verifiedCount = items.filter(item => item.status === CHANGE_STATUS.VERIFIED).length;
  const orphanedCount = items.filter(item => item.anchorState === 'orphaned' && !item.removedFromSource).length;
  const missingCount = items.filter(item => item.anchorState === 'missing' && !item.removedFromSource).length;
  const removedCount = items.filter(item => item.removedFromSource === true).length;
  const counts = {
    total: active.length,
    remaining: open.length,
    pending: 0,
    notified: 0,
    acked: 0,
    done: 0,
    verified: verifiedCount,
    legacy: legacy.length,
    orphaned: orphanedCount,
    missing: missingCount,
    removed: removedCount,
  };
  const unifiedCounts = {
    pending: 0,
    queued: 0,
    processing: 0,
    awaiting_verify: 0,
    verified: verifiedCount,
  };
  for (const item of open) {
    if (item.status === CHANGE_STATUS.PENDING) counts.pending += 1;
    else if (item.status === CHANGE_STATUS.NOTIFIED) counts.notified += 1;
    else if (item.status === CHANGE_STATUS.ACKED) counts.acked += 1;
    else if (item.status === CHANGE_STATUS.DONE || item.status === CHANGE_STATUS.REPLIED) counts.done += 1;

    if (item.unifiedState === UNIFIED_CHANGE_STATE.QUEUED) unifiedCounts.queued += 1;
    else if (item.unifiedState === UNIFIED_CHANGE_STATE.PROCESSING) unifiedCounts.processing += 1;
    else if (item.unifiedState === UNIFIED_CHANGE_STATE.AWAITING_VERIFY) unifiedCounts.awaiting_verify += 1;
    else unifiedCounts.pending += 1;
  }
  const deliverable = selectDeliverableItems(items);
  const latestBatch = pickEffectiveLatestBatch(batches);
  return {
    ...counts,
    unifiedCounts,
    deliverableCount: deliverable.length,
    latestBatch: latestBatch
      ? {
          batchId: latestBatch.batchId,
          status: latestBatch.status,
          deliveryState: latestBatch.deliveryState ?? latestBatch.status,
          agentId: latestBatch.agentId ?? null,
          agentLabel: latestBatch.agentLabel ?? null,
          hasHostReceipt: Boolean(latestBatch.hasHostReceipt),
          errorReason: latestBatch.errorReason ?? null,
          errorMessage: latestBatch.errorMessage ?? null,
          updatedAt: latestBatch.updatedAt,
        }
      : null,
  };
}
