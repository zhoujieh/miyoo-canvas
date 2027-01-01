// @ts-check
import { defaultOrcaDirectManager } from '../agents-host/orca-direct.mjs';
import { disposeQuietly } from '@miyoo/schema/errors';
import { reconcileZombiePresence } from '../collab/presence.mjs';
import { readThreadTurn, saveThreadTurn } from '../storage/thread-store.mjs';

export const DEFAULT_UNACKED_TIMEOUT_MS = 10 * 60 * 1000;
export const DEFAULT_ACKED_STALE_TIMEOUT_MS = 30 * 60 * 1000;

function laterIsoTimestamp(/** @type {string | null | undefined} */ a, /** @type {string | null | undefined} */ b) {
  const tsA = Date.parse(a ?? '');
  const tsB = Date.parse(b ?? '');
  if (Number.isFinite(tsA) && Number.isFinite(tsB)) return tsA >= tsB ? a : b;
  if (Number.isFinite(tsA)) return a;
  if (Number.isFinite(tsB)) return b;
  return null;
}

/** @param {any} deps @param {{ projectDir: string, profileDir: any, projectId: string, batches: any[], nextState: string, errorReason?: string | null, now: string }} params */
async function syncBatchesReceipts(deps, { projectDir, profileDir, projectId, batches, nextState, errorReason = null, now }) {
  /** @type {any[]} */
  const receipts = [];
  for (const batch of batches) {
    let existing = null;
    try {
      existing = await deps.readDeliveryReceipt({ projectDir, profileDir, batchId: batch.batchId });
    } catch (err) {
      console.warn('[miyoo-changes-recovery] 读取投递回执失败:', /** @type {Error} */ (err)?.message ?? err);
    }
    if (!existing) continue;
    receipts.push(existing);
    await disposeQuietly(() => deps.saveDeliveryReceipt({
      projectDir,
      profileDir,
      projectId,
      receipt: {
        ...existing,
        state: nextState,
        ...(errorReason ? { errorReason } : {}),
        updatedAt: now,
      },
    }), err => console.warn('[miyoo-changes-recovery] 保存投递回执失败:', /** @type {Error} */ (err)?.message ?? err));
  }
  return receipts;
}

/** @param {any} presenceHub @param {any} doc @param {any[]} batches */
function cleanupPresenceForSettledBatches(presenceHub, doc, batches) {
  if (!presenceHub) return;
  for (const batch of batches) {
    const agentId = batch?.agentId;
    if (!agentId) continue;
    const hasActive = (doc.batches ?? []).some(
      (/** @type {any} */ entry) => entry?.agentId === agentId && (entry.status === 'acked' || entry.status === 'notified'),
    );
    if (!hasActive) disposeQuietly(() => presenceHub.removeIfPresent?.(agentId));
  }
  reconcileZombiePresence(presenceHub, doc);
}
/** @param {any} presenceHub @param {string} agentId @param {number} nowMs */
function hasActivePresenceHeartbeat(presenceHub, agentId, nowMs) {
  if (!presenceHub || !agentId || typeof presenceHub.snapshot !== 'function') return false;
  const agents = presenceHub.snapshot()?.agents ?? [];
  const live = agents.find((/** @type {any} */ entry) => entry && entry.agentId === agentId);
  if (!live) return false;
  if (typeof live.expiresAt === 'number' && Number.isFinite(live.expiresAt)) {
    return live.expiresAt > nowMs;
  }
  return true;
}

/** @param {{ items?: any[], batches?: any[], receipts?: any[] }} params */
function collectTurnIds({ items = [], batches = [], receipts = [] }) {
  /** @type {Set<string>} */
  const turnIds = new Set();
  for (const item of items) {
    if (typeof item?.turnId === 'string' && item.turnId) turnIds.add(item.turnId);
  }
  for (const batch of batches) {
    if (typeof batch?.turnId === 'string' && batch.turnId) turnIds.add(batch.turnId);
    for (const fi of batch?.frozenItems ?? []) {
      if (typeof fi?.turnId === 'string' && fi.turnId) turnIds.add(fi.turnId);
    }
  }
  for (const receipt of receipts) {
    if (typeof receipt?.turnId === 'string' && receipt.turnId) turnIds.add(receipt.turnId);
  }
  return turnIds;
}

/** @param {{ projectDir?: string | null, profileDir?: any, projectId?: string | null, turnIds: Iterable<string>, nextStatus: string, systemNotice?: string }} params */
async function settleRunningThreadTurns({ projectDir, profileDir, projectId = null, turnIds, nextStatus, systemNotice = '' }) {
  if (!profileDir) return;
  for (const turnId of turnIds) {
    if (typeof turnId !== 'string' || !turnId) continue;
    let existing = null;
    try {
      existing = await readThreadTurn({ projectDir, profileDir, turnId });
    } catch (err) {
      console.warn('[miyoo-changes-recovery] 读取线程轮次失败:', /** @type {Error} */ (err)?.message ?? err);
      continue;
    }
    if (!existing || (existing.status !== 'running' && existing.status !== 'streaming')) continue;
    await disposeQuietly(() => saveThreadTurn({
      projectDir,
      profileDir,
      projectId: projectId ?? existing.projectId ?? null,
      turn: {
        ...existing,
        status: nextStatus,
        ...(systemNotice ? { systemNotice } : {}),
      },
    }), err => console.warn('[miyoo-changes-recovery] 结算线程轮次失败:', /** @type {Error} */ (err)?.message ?? err));
  }
}

/**
 * 当某个 Agent 的 acked 批次全部完结时，刷新其排队中 notified 批次的计时基准，
 * 避免前一批处理耗时超过超时阈值后，刚轮到的下一批在 0 秒内被误解锁。
 */
export function releaseQueuedBatchesForAgent(/** @type {any} */ batches, /** @type {string} */ agentId, /** @type {string} */ now) {
  if (!Array.isArray(batches) || !agentId || !now) return batches;
  const hasRemainingAcked = batches.some(
    entry => entry && entry.agentId === agentId && entry.status === 'acked',
  );
  if (hasRemainingAcked) return batches;
  let changed = false;
  const next = batches.map(entry => {
    if (!entry || entry.agentId !== agentId || entry.status !== 'notified') return entry;
    const nextReleasedAt = laterIsoTimestamp(entry.queueReleasedAt, now);
    if (nextReleasedAt === entry.queueReleasedAt) return entry;
    changed = true;
    return { ...entry, queueReleasedAt: nextReleasedAt };
  });
  return changed ? next : batches;
}

/** @param {any} doc @param {{ now?: string, unackedTimeoutMs?: number, directManager?: any }} [opts] */
export function applyExpiredUnackedUnlock(doc, {
  now = new Date().toISOString(),
  unackedTimeoutMs = DEFAULT_UNACKED_TIMEOUT_MS,
  directManager = defaultOrcaDirectManager,
} = {}) {
  if (!doc || typeof doc !== 'object' || !Number.isFinite(unackedTimeoutMs) || unackedTimeoutMs <= 0) {
    return { changed: false, doc, unlockedBatchIds: [], unlockedItemIds: [], notice: null };
  }
  const nowMs = Date.parse(now) || Date.now();
  const ackedAgentIds = new Set(
    (doc.batches ?? [])
      .filter((/** @type {any} */ batch) => batch && batch.status === 'acked' && batch.agentId)
      .map((/** @type {any} */ batch) => batch.agentId),
  );
  const expiredIds = new Set();
  for (const batch of doc.batches ?? []) {
    if (!batch || batch.status !== 'notified') continue;
    if (directManager?.isActiveBatch?.(batch.batchId)) continue;
    if (batch.agentId && ackedAgentIds.has(batch.agentId)) continue;
    const frozenTs = Date.parse(batch.frozenAt ?? batch.updatedAt ?? '');
    const releasedTs = Date.parse(batch.queueReleasedAt ?? '');
    const refTs = Number.isFinite(frozenTs) && Number.isFinite(releasedTs)
      ? Math.max(frozenTs, releasedTs)
      : (Number.isFinite(releasedTs) ? releasedTs : frozenTs);
    if (!Number.isFinite(refTs)) continue;
    if ((nowMs - refTs) >= unackedTimeoutMs) {
      expiredIds.add(batch.batchId);
    }
  }
  if (!expiredIds.size) {
    return { changed: false, doc, unlockedBatchIds: [], unlockedItemIds: [], notice: null };
  }

  /** @type {string[]} */
  const unlockedItemIds = [];
  const nextItems = (doc.items ?? []).map((/** @type {any} */ item) => {
    if (!item || !expiredIds.has(item.activeBatchId)) return item;
    if (item.status !== 'notified') return item;
    unlockedItemIds.push(item.id);
    return {
      ...item,
      status: 'pending',
      activeBatchId: null,
      pendingDeliveredRevision: null,
      updatedAt: now,
    };
  });

  const nextBatches = (doc.batches ?? []).map((/** @type {any} */ batch) => {
    if (!batch || !expiredIds.has(batch.batchId)) return batch;
    return {
      ...batch,
      status: 'superseded',
      deliveryState: 'superseded',
      supersededAt: batch.supersededAt ?? now,
      errorReason: 'unacked_timeout',
      errorMessage: '超时无人接单，已自动解锁，可重新派单或手动操作',
      updatedAt: now,
    };
  });

  return {
    changed: true,
    doc: { ...doc, items: nextItems, batches: nextBatches },
    unlockedBatchIds: Array.from(expiredIds),
    unlockedItemIds,
    notice: `已有 ${unlockedItemIds.length || expiredIds.size} 项修改单超时无人接单，已自动解锁，可重新派单或手动操作`,
  };
}

/** @param {any[]} batches @param {any[]} settledBatches @param {string} now @param {boolean} [onlyAcked] */
function releaseQueuedForSettled(batches, settledBatches, now, onlyAcked = true) {
  let released = batches;
  const agentIds = new Set(
    settledBatches
      .filter((/** @type {any} */ b) => b?.agentId && (!onlyAcked || b.status === 'acked'))
      .map((/** @type {any} */ b) => b.agentId),
  );
  for (const agentId of agentIds) {
    released = releaseQueuedBatchesForAgent(released, agentId, now);
  }
  return released;
}

/** @param {any} doc @param {{ now?: string, ackedStaleTimeoutMs?: number, directManager?: any, presenceHub?: any }} [opts] */
export function applyExpiredAckedUnlock(doc, { now = new Date().toISOString(), ackedStaleTimeoutMs = DEFAULT_ACKED_STALE_TIMEOUT_MS, directManager = defaultOrcaDirectManager, presenceHub = null } = {}) {
  const empty = { changed: false, doc, unlockedBatchIds: [], unlockedItemIds: [], unlockedBatches: [], notice: null };
  if (!doc || typeof doc !== 'object' || !Number.isFinite(ackedStaleTimeoutMs) || ackedStaleTimeoutMs <= 0) return empty;
  const nowMs = Date.parse(now) || Date.now();
  /** @type {Set<string>} */ const expiredIds = new Set();
  /** @type {any[]} */ const unlockedBatches = [];
  for (const batch of doc.batches ?? []) {
    if (!batch || batch.status !== 'acked') continue;
    if (directManager?.isActiveBatch?.(batch.batchId)) continue;
    if (batch.agentId && hasActivePresenceHeartbeat(presenceHub, batch.agentId, nowMs)) continue;
    const ackedTs = Date.parse(batch.ackedAt ?? '');
    const updatedTs = Date.parse(batch.updatedAt ?? '');
    const refTs = Number.isFinite(ackedTs) && Number.isFinite(updatedTs)
      ? Math.max(ackedTs, updatedTs)
      : (Number.isFinite(ackedTs) ? ackedTs : updatedTs);
    if (!Number.isFinite(refTs) || (nowMs - refTs) < ackedStaleTimeoutMs) continue;
    expiredIds.add(batch.batchId);
    unlockedBatches.push(batch);
  }
  if (!expiredIds.size) return empty;

  /** @type {string[]} */ const unlockedItemIds = [];
  const nextItems = (doc.items ?? []).map((/** @type {any} */ item) => {
    if (!item || !expiredIds.has(item.activeBatchId) || item.status !== 'acked') return item;
    unlockedItemIds.push(item.id);
    return {
      ...item, status: 'pending', activeBatchId: null, pendingDeliveredRevision: null,
      errorReason: 'acked_timeout', errorMessage: 'Agent 接单后长时间未回报，可重新发送或清除', updatedAt: now,
    };
  });
  const nextBatches = (doc.batches ?? []).map((/** @type {any} */ batch) => {
    if (!batch || !expiredIds.has(batch.batchId)) return batch;
    return {
      ...batch, status: 'superseded', deliveryState: 'superseded', supersededAt: batch.supersededAt ?? now,
      errorReason: 'acked_timeout', errorMessage: 'Agent 接单后长时间未回报，已自动解锁，可重试或清除', updatedAt: now,
    };
  });
  const releasedBatches = releaseQueuedForSettled(nextBatches, unlockedBatches, now, false);
  return {
    changed: true,
    doc: { ...doc, items: nextItems, batches: releasedBatches },
    unlockedBatchIds: Array.from(expiredIds),
    unlockedItemIds,
    unlockedBatches,
    notice: `已有 ${unlockedItemIds.length || expiredIds.size} 项修改单接单后长时间未回报，已自动解锁，可重新发送或清除`,
  };
}

/** @param {any} doc @param {{ itemIds?: string[], now?: string }} [opts] */
export function applyForceDismissItems(doc, { itemIds = [], now = new Date().toISOString() } = {}) {
  const targetIds = new Set((Array.isArray(itemIds) ? itemIds : []).filter(id => typeof id === 'string' && id.length > 0));
  const empty = { changed: false, doc, dismissedIds: [], missingIds: [], dismissedAnnotationIds: [], supersededBatches: [], touchedItems: [] };
  if (!doc || typeof doc !== 'object' || !targetIds.size) return empty;
  const existingIds = new Set((doc.items ?? []).filter(Boolean).map((/** @type {any} */ item) => item.id));
  const missingIds = Array.from(targetIds).filter(id => !existingIds.has(id));
  if (missingIds.length) return { ...empty, missingIds };

  /** @type {string[]} */ const dismissedIds = [];
  /** @type {any[]} */ const touchedItems = [];
  /** @type {Set<string>} */ const affectedBatchIds = new Set();
  /** @type {Set<string>} */ const dismissedAnnotationIds = new Set();
  let itemsChanged = false;

  const nextItems = (doc.items ?? []).map((/** @type {any} */ item) => {
    if (!item || !targetIds.has(item.id)) return item;
    dismissedIds.push(item.id);
    touchedItems.push(item);
    if (item.activeBatchId) affectedBatchIds.add(item.activeBatchId);
    if (item.kind === 'comment' && item.annotationId) dismissedAnnotationIds.add(item.annotationId);
    if (item.status === 'verified' && !item.activeBatchId && !item.pendingDeliveredRevision && !item.hasUnverifiedFollowUp) return item;
    itemsChanged = true;
    return {
      ...item, status: 'verified', legacyResolved: false, hasUnverifiedFollowUp: false,
      activeBatchId: null, pendingDeliveredRevision: null, verifiedAt: item.verifiedAt ?? now,
      verifiedBy: 'user_force_dismiss', updatedAt: now,
    };
  });

  const itemById = new Map(nextItems.map((/** @type {any} */ item) => [item.id, item]));
  /** @type {any[]} */ const supersededBatches = [];
  const nextBatches = (doc.batches ?? []).map((/** @type {any} */ batch) => {
    if (!batch || !['notified', 'acked', 'sending', 'unconfirmed'].includes(batch.status)) return batch;
    const touchesBatch = affectedBatchIds.has(batch.batchId) || (batch.frozenItems ?? []).some((/** @type {any} */ fi) => targetIds.has(fi?.id));
    if (!touchesBatch) return batch;
    const allTerminated = (batch.frozenItems ?? []).every((/** @type {any} */ fi) => {
      const live = itemById.get(fi.id);
      return !live || live.legacyResolved || ['verified', 'done'].includes(live.status) || live.activeBatchId !== batch.batchId;
    });
    if (!allTerminated) return batch;
    supersededBatches.push(batch);
    return {
      ...batch, status: 'superseded', deliveryState: 'superseded', supersededAt: batch.supersededAt ?? now,
      errorReason: 'dismissed_by_user', errorMessage: '用户已手动终止并清除', updatedAt: now,
    };
  });

  const releasedBatches = releaseQueuedForSettled(nextBatches, supersededBatches, now, true);
  const nextSelectedId = targetIds.has(doc.selectedItemId) ? null : doc.selectedItemId;
  const changed = itemsChanged || supersededBatches.length > 0 || nextSelectedId !== doc.selectedItemId;
  return {
    changed,
    doc: changed ? { ...doc, items: nextItems, batches: releasedBatches, selectedItemId: nextSelectedId } : doc,
    dismissedIds,
    missingIds: [],
    dismissedAnnotationIds: Array.from(dismissedAnnotationIds),
    supersededBatches,
    touchedItems,
  };
}

/** @param {any} deps @param {{ projectDir?: string, profileDir?: any, expectedEtag?: string | null, body?: any, connectedAgents?: any[], presenceHub?: any, now?: string }} [opts] */
export async function runForceDismissChangeItems(deps, { projectDir, profileDir, expectedEtag = null, body = {}, connectedAgents = [], presenceHub = null, now = new Date().toISOString() } = {}) {
  deps.assertNoForbiddenCanvasFields?.(body);
  const itemIds = Array.isArray(body?.itemIds) ? body.itemIds : (typeof body?.id === 'string' ? [body.id] : []);
  if (!itemIds.length || itemIds.some((/** @type {any} */ id) => typeof id !== 'string' || !id)) {
    deps.reject(422, 'PATCH_INVALID', 'force-dismiss 需要非空 itemIds 数组');
  }
  const { projectReal, projectId, changesFile, annotationsFile, canvasFile } = await deps.assertSafeProjectDir(projectDir);
  deps.assertProjectMatches?.(body?.projectId, projectId);
  await deps.readSafeProfile?.({ projectReal, profileDir, projectId });

  const [annotationsRes, canvasRes] = await Promise.all([deps.readOptionalDoc(annotationsFile), deps.readOptionalDoc(canvasFile)]);
  const annotations = annotationsRes?.data ?? null;
  const canvas = canvasRes?.data ?? null;
  /** @type {any} */ let outcome = null;

  const saved = await deps.saveChangesWithEtag({
    changesFile,
    projectId,
    expectedEtag,
    mutator: (/** @type {any} */ current) => {
      const synced = deps.syncDocumentWithAnnotations(current, { projectId, canvas, annotations, now });
      outcome = applyForceDismissItems(synced, { itemIds, now });
      if (outcome.missingIds.length) deps.reject(404, 'ITEM_NOT_FOUND', `找不到待清除条目：${outcome.missingIds[0]}`);
      return outcome.doc;
    },
  });

  let nextAnnotations = annotations;
  const dismissedAnnotationIds = new Set(outcome?.dismissedAnnotationIds ?? []);
  if (dismissedAnnotationIds.size > 0 && annotationsRes && typeof deps.withLockedAnnotations === 'function') {
    try {
      await deps.withLockedAnnotations(annotationsFile, async (/** @type {any} */ annotationsDoc) => {
        for (const note of annotationsDoc.items ?? []) {
          if (!note || !dismissedAnnotationIds.has(note.id)) continue;
          note.status = 'resolved';
          note['x-verified'] = true;
        }
        nextAnnotations = annotationsDoc;
      });
    } catch (error) {
      if (/** @type {NodeJS.ErrnoException} */ (error)?.code !== 'FILE_MISSING') throw error;
    }
  }

  const touchedReceipts = await syncBatchesReceipts(deps, {
    projectDir: projectReal, profileDir, projectId, batches: outcome?.supersededBatches ?? [],
    nextState: 'superseded', errorReason: 'dismissed_by_user', now,
  });
  const turnIds = collectTurnIds({ items: outcome?.touchedItems ?? [], batches: outcome?.supersededBatches ?? [], receipts: touchedReceipts });
  await settleRunningThreadTurns({ projectDir: projectReal, profileDir, projectId, turnIds, nextStatus: 'cancelled', systemNotice: '用户已手动终止并清除' });
  cleanupPresenceForSettledBatches(presenceHub, saved.data, outcome?.supersededBatches ?? []);

  const hydratedItems = deps.hydrateItemsForView(saved.data, nextAnnotations, { connectedAgents });
  return {
    ok: true, projectId, etag: saved.etag,
    dismissedIds: outcome?.dismissedIds ?? [],
    supersededBatchIds: (outcome?.supersededBatches ?? []).map((/** @type {any} */ b) => b.batchId),
    data: { ...saved.data, items: hydratedItems },
    summary: deps.summarizeView(hydratedItems, saved.data.batches),
  };
}

/** @param {any} doc @param {{ itemIds?: string[], now?: string }} [opts] */
export function applyMarkItemsHandled(doc, { itemIds = [], now = new Date().toISOString() } = {}) {
  const targetIds = new Set((Array.isArray(itemIds) ? itemIds : []).filter(id => typeof id === 'string' && id.length > 0));
  if (!doc || typeof doc !== 'object' || !targetIds.size) {
    return { changed: false, doc, markedIds: [], completedBatches: [] };
  }
  /** @type {string[]} */
  const markedIds = [];
  /** @type {any[]} */
  const markedItems = [];
  /** @type {Set<string>} */
  const affectedBatchIds = new Set();
  const nextItems = (doc.items ?? []).map((/** @type {any} */ item) => {
    if (!item || !targetIds.has(item.id) || item.legacyResolved) return item;
    if (!['pending', 'notified', 'acked'].includes(item.status)) return item;
    markedIds.push(item.id);
    markedItems.push(item);
    if (item.activeBatchId) affectedBatchIds.add(item.activeBatchId);
    return {
      ...item,
      status: 'done',
      activeBatchId: null,
      handledBy: item.handledBy ?? 'manual',
      agentSummary: item.agentSummary || '用户手动标记已处理',
      deliveredRevision: item.revision ?? 1,
      pendingDeliveredRevision: null,
      updatedAt: now,
    };
  });

  if (!markedIds.length) {
    return { changed: false, doc, markedIds: [], markedItems: [], completedBatches: [] };
  }

  const itemById = new Map(nextItems.map((/** @type {any} */ item) => [item.id, item]));
  /** @type {any[]} */
  const completedBatches = [];
  const nextBatches = (doc.batches ?? []).map((/** @type {any} */ batch) => {
    if (!batch || !affectedBatchIds.has(batch.batchId)) return batch;
    if (!['notified', 'acked', 'unconfirmed', 'sending'].includes(batch.status)) return batch;
    const allDone = (batch.frozenItems ?? []).every((/** @type {any} */ fi) => {
      const live = itemById.get(fi.id);
      return !live || live.legacyResolved || ['done', 'verified'].includes(live.status);
    });
    if (!allDone) return batch;
    completedBatches.push(batch);
    return {
      ...batch,
      status: 'done',
      deliveryState: 'done',
      reportedAt: batch.reportedAt ?? now,
      updatedAt: now,
    };
  });

  let releasedBatches = nextBatches;
  const completedAgentIds = new Set(
    completedBatches
      .filter((/** @type {any} */ batch) => batch?.status === 'acked' && batch.agentId)
      .map((/** @type {any} */ batch) => batch.agentId),
  );
  for (const agentId of completedAgentIds) {
    releasedBatches = releaseQueuedBatchesForAgent(releasedBatches, agentId, now);
  }

  return {
    changed: true,
    doc: { ...doc, items: nextItems, batches: releasedBatches },
    markedIds,
    markedItems,
    completedBatches,
  };
}

/** @param {any} deps @param {{ projectDir?: string, profileDir?: any, expectedEtag?: string | null, body?: any, connectedAgents?: any[], presenceHub?: any, now?: string }} [opts] */
export async function runMarkChangeItemsHandled(deps, {
  projectDir,
  profileDir,
  expectedEtag = null,
  body = {},
  connectedAgents = [],
  presenceHub = null,
  now = new Date().toISOString(),
} = {}) {
  const itemIds = Array.isArray(body?.itemIds) ? body.itemIds : (typeof body?.id === 'string' ? [body.id] : []);
  if (!itemIds.length) deps.reject(422, 'PATCH_INVALID', 'mark-handled 必须提供 itemIds');
  const { projectReal, projectId, changesFile, annotationsFile } = await deps.assertSafeProjectDir(projectDir);
  /** @type {any} */
  let outcome = null;
  const saved = await deps.retryAtomicChanges({
    changesFile,
    projectId,
    expectedEtag,
    mutator: async (/** @type {any} */ current) => {
      const source = await deps.readOptionalDoc(annotationsFile);
      const synced = deps.syncCommentResolutions(current, source?.data, now);
      outcome = applyMarkItemsHandled(synced, { itemIds, now });
      return outcome.doc;
    },
  });
  if (presenceHub && (outcome?.completedBatches?.length ?? 0) > 0) {
    reconcileZombiePresence(presenceHub, saved.data);
  }
  const touchedReceipts = await syncBatchesReceipts(deps, {
    projectDir: projectReal,
    profileDir,
    projectId,
    batches: outcome?.completedBatches ?? [],
    nextState: 'done',
    now,
  });
  if ((outcome?.completedBatches?.length ?? 0) > 0 || (outcome?.markedItems?.length ?? 0) > 0) {
    const turnIds = collectTurnIds({
      items: outcome?.markedItems ?? [],
      batches: outcome?.completedBatches ?? [],
      receipts: touchedReceipts,
    });
    await settleRunningThreadTurns({
      projectDir: projectReal,
      profileDir,
      projectId,
      turnIds,
      nextStatus: 'done',
      systemNotice: '用户已手动标记已处理',
    });
  }
  const annotations = (await deps.readOptionalDoc(annotationsFile))?.data ?? null;
  const hydratedItems = deps.hydrateItemsForView(saved.data, annotations, { connectedAgents });
  return {
    ok: true,
    etag: saved.etag,
    markedIds: outcome?.markedIds ?? [],
    data: { ...saved.data, items: hydratedItems },
    summary: deps.summarizeView(hydratedItems, saved.data.batches),
  };
}

/** @param {any} deps @param {{ changesRes?: any, changesFile?: string, projectId?: string, projectUuid?: string | null, projectDir?: string | null, profileDir?: any, serverInstanceId?: any, now?: string, unackedTimeoutMs?: number, ackedStaleTimeoutMs?: number, presenceHub?: any, directManager?: any }} [opts] */
export async function reconcileAndUnlockChanges(deps, {
  changesRes, changesFile, projectId, projectUuid = null, projectDir = null, profileDir = null,
  serverInstanceId, now, unackedTimeoutMs, ackedStaleTimeoutMs = DEFAULT_ACKED_STALE_TIMEOUT_MS,
  presenceHub, directManager = defaultOrcaDirectManager,
} = {}) {
  if (!changesRes?.data) return { changesRes, autoUnlockedNotice: null };
  if (typeof deps.assertChangesDocOwnership === 'function') deps.assertChangesDocOwnership(changesRes.data, { projectId, projectUuid });
  else if (changesRes.data.projectUuid && projectUuid && changesRes.data.projectUuid !== projectUuid && changesRes.data.projectId !== projectId) deps.reject(403, 'PROJECT_MISMATCH', 'changes.json 所属项目与工作区不一致');
  const checkStale = deps.reconcileInFlightDoc(changesRes.data, { serverInstanceId });
  const checkExpiredUnacked = applyExpiredUnackedUnlock(checkStale.doc, { now, unackedTimeoutMs, directManager });
  const checkExpiredAcked = applyExpiredAckedUnlock(checkExpiredUnacked.doc, { now, ackedStaleTimeoutMs, directManager, presenceHub });
  if (!checkStale.changed && !checkExpiredUnacked.changed && !checkExpiredAcked.changed) {
    reconcileZombiePresence(presenceHub, changesRes.data);
    return { changesRes, autoUnlockedNotice: null };
  }
  /** @type {string | null} */
  let autoUnlockedNotice = null;
  /** @type {string[]} */
  let unlockedBatches = [];
  /** @type {any[]} */
  let unlockedAckedBatches = [];
  const nextRes = await deps.retryAtomicChanges({
    changesFile,
    projectId,
    projectUuid,
    mutator: (/** @type {any} */ current) => {
      const r1 = deps.reconcileInFlightDoc(current, { serverInstanceId }).doc;
      const r2 = applyExpiredUnackedUnlock(r1, { now, unackedTimeoutMs, directManager });
      const r3 = applyExpiredAckedUnlock(r2.doc, { now, ackedStaleTimeoutMs, directManager, presenceHub });
      const notices = [r2.notice, r3.notice].filter(Boolean);
      autoUnlockedNotice = notices.length ? notices.join('；') : null;
      unlockedBatches = [...r2.unlockedBatchIds, ...r3.unlockedBatchIds];
      unlockedAckedBatches = r3.unlockedBatches;
      return r3.doc;
    },
  });
  if (unlockedAckedBatches.length && profileDir) {
    const unlockedIds = new Set(unlockedAckedBatches.map((/** @type {any} */ b) => b.batchId));
    const relatedItems = (changesRes.data.items ?? []).filter((/** @type {any} */ it) => it && unlockedIds.has(it.activeBatchId));
    const turnIds = collectTurnIds({ items: relatedItems, batches: unlockedAckedBatches });
    await settleRunningThreadTurns({
      projectDir,
      profileDir,
      projectId,
      turnIds,
      nextStatus: 'timeout',
      systemNotice: 'Agent 接单后长时间未回报，已自动解锁',
    });
  }
  const unlockedBatchEntries = unlockedBatches
    .map(bid => (nextRes.data.batches ?? []).find((/** @type {any} */ entry) => entry.batchId === bid))
    .filter(Boolean);
  cleanupPresenceForSettledBatches(presenceHub, nextRes.data, unlockedBatchEntries);
  return { changesRes: nextRes, autoUnlockedNotice };
}
