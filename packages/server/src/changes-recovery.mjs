import { defaultOrcaDirectManager } from './orca-direct.mjs';
import { reconcileZombiePresence } from './presence.mjs';

export const DEFAULT_UNACKED_TIMEOUT_MS = 10 * 60 * 1000;

function laterIsoTimestamp(a, b) {
  const tsA = Date.parse(a ?? '');
  const tsB = Date.parse(b ?? '');
  if (Number.isFinite(tsA) && Number.isFinite(tsB)) return tsA >= tsB ? a : b;
  if (Number.isFinite(tsA)) return a;
  if (Number.isFinite(tsB)) return b;
  return null;
}

/**
 * 当某个 Agent 的 acked 批次全部完结时，刷新其排队中 notified 批次的计时基准，
 * 避免前一批处理耗时超过超时阈值后，刚轮到的下一批在 0 秒内被误解锁。
 */
export function releaseQueuedBatchesForAgent(batches, agentId, now) {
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
      .filter(batch => batch && batch.status === 'acked' && batch.agentId)
      .map(batch => batch.agentId),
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

  const unlockedItemIds = [];
  const nextItems = (doc.items ?? []).map(item => {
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

  const nextBatches = (doc.batches ?? []).map(batch => {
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

export function applyMarkItemsHandled(doc, { itemIds = [], now = new Date().toISOString() } = {}) {
  const targetIds = new Set((Array.isArray(itemIds) ? itemIds : []).filter(id => typeof id === 'string' && id.length > 0));
  if (!doc || typeof doc !== 'object' || !targetIds.size) {
    return { changed: false, doc, markedIds: [], completedBatches: [] };
  }
  const markedIds = [];
  const affectedBatchIds = new Set();
  const nextItems = (doc.items ?? []).map(item => {
    if (!item || !targetIds.has(item.id) || item.legacyResolved) return item;
    if (!['pending', 'notified', 'acked'].includes(item.status)) return item;
    markedIds.push(item.id);
    if (item.activeBatchId) affectedBatchIds.add(item.activeBatchId);
    return {
      ...item,
      status: 'done',
      handledBy: item.handledBy ?? 'manual',
      agentSummary: item.agentSummary || '用户手动标记已处理',
      deliveredRevision: item.revision ?? 1,
      pendingDeliveredRevision: null,
      updatedAt: now,
    };
  });

  if (!markedIds.length) {
    return { changed: false, doc, markedIds: [], completedBatches: [] };
  }

  const itemById = new Map(nextItems.map(item => [item.id, item]));
  const completedBatches = [];
  const nextBatches = (doc.batches ?? []).map(batch => {
    if (!batch || !affectedBatchIds.has(batch.batchId)) return batch;
    if (!['notified', 'acked', 'unconfirmed', 'sending'].includes(batch.status)) return batch;
    const allDone = (batch.frozenItems ?? []).every(fi => {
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
      .filter(batch => batch?.status === 'acked' && batch.agentId)
      .map(batch => batch.agentId),
  );
  for (const agentId of completedAgentIds) {
    releasedBatches = releaseQueuedBatchesForAgent(releasedBatches, agentId, now);
  }

  return {
    changed: true,
    doc: { ...doc, items: nextItems, batches: releasedBatches },
    markedIds,
    completedBatches,
  };
}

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
  let outcome = null;
  const saved = await deps.retryAtomicChanges({
    changesFile,
    projectId,
    expectedEtag,
    mutator: async current => {
      const source = await deps.readOptionalDoc(annotationsFile);
      const synced = deps.syncCommentResolutions(current, source?.data, now);
      outcome = applyMarkItemsHandled(synced, { itemIds, now });
      return outcome.doc;
    },
  });
  if (presenceHub && (outcome?.completedBatches?.length ?? 0) > 0) {
    reconcileZombiePresence(presenceHub, saved.data);
  }
  for (const batch of outcome?.completedBatches ?? []) {
    const existing = await deps.readDeliveryReceipt({ projectDir: projectReal, profileDir, batchId: batch.batchId }).catch(() => null);
    if (existing) {
      await deps.saveDeliveryReceipt({
        projectDir: projectReal,
        profileDir,
        projectId,
        receipt: { ...existing, state: 'done', updatedAt: now },
      }).catch(() => {});
    }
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

export async function reconcileAndUnlockChanges(deps, {
  changesRes,
  changesFile,
  projectId,
  serverInstanceId,
  now,
  unackedTimeoutMs,
  presenceHub,
  directManager = defaultOrcaDirectManager,
} = {}) {
  if (!changesRes?.data) return { changesRes, autoUnlockedNotice: null };
  if (changesRes.data.projectId !== projectId) {
    deps.reject(403, 'PROJECT_MISMATCH', 'changes.json 所属项目与工作区不一致');
  }
  const checkStale = deps.reconcileInFlightDoc(changesRes.data, { serverInstanceId });
  const checkExpired = applyExpiredUnackedUnlock(checkStale.doc, { now, unackedTimeoutMs, directManager });
  if (!checkStale.changed && !checkExpired.changed) {
    reconcileZombiePresence(presenceHub, changesRes.data);
    return { changesRes, autoUnlockedNotice: null };
  }
  let autoUnlockedNotice = null;
  let unlockedBatches = [];
  const nextRes = await deps.retryAtomicChanges({
    changesFile,
    projectId,
    mutator: current => {
      const r1 = deps.reconcileInFlightDoc(current, { serverInstanceId }).doc;
      const r2 = applyExpiredUnackedUnlock(r1, { now, unackedTimeoutMs, directManager });
      if (r2.changed) {
        autoUnlockedNotice = r2.notice;
        unlockedBatches = r2.unlockedBatchIds;
      }
      return r2.doc;
    },
  });
  if (presenceHub) {
    if (unlockedBatches.length) {
      for (const bid of unlockedBatches) {
        const b = (nextRes.data.batches ?? []).find(entry => entry.batchId === bid);
        if (b?.agentId) {
          const hasActive = (nextRes.data.batches ?? []).some(
            entry => entry?.agentId === b.agentId && (entry.status === 'acked' || entry.status === 'notified'),
          );
          if (!hasActive) try { presenceHub.removeIfPresent?.(b.agentId); } catch {}
        }
      }
    }
    reconcileZombiePresence(presenceHub, nextRes.data);
  }
  return { changesRes: nextRes, autoUnlockedNotice };
}
