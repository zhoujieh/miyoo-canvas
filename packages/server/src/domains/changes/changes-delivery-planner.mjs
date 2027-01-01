// @ts-check
import { hashDeliveryPayload } from '../agents-host/host-wakeup.mjs';
import { allocateBatchTurnId } from '../storage/thread-store.mjs';
import { computeReminderThrottleState, isAgentIdleFromPreflight } from '../agents-host/wakeup-message.mjs';

const ALLOWED_NOTIFY_BODY_KEYS = new Set(['projectId', 'serviceId', 'sceneIds', 'itemIds', 'targetAgentId', 'targetBotId', 'deliveryMode']);
const ALLOWED_DELIVERY_MODES = new Set(['enqueue', 'steer']);

/**
 * 校验通知请求体允许字段与基础格式。
 * @param {Record<string, any>} body
 * @param {{ assertNoForbiddenCanvasFields: (v: any) => void, projectIdPattern: RegExp, sceneIdPattern: RegExp, reject: (status: number, code: string, msg: string, extra?: any) => never }} deps
 */
export function validateNotifyRequestBody(body, { assertNoForbiddenCanvasFields, projectIdPattern, sceneIdPattern, reject }) {
  assertNoForbiddenCanvasFields(body);
  for (const key of Object.keys(body)) {
    if (!ALLOWED_NOTIFY_BODY_KEYS.has(key)) reject(422, 'PATCH_INVALID', `通知参数无效：${key}`);
  }
  if (body.serviceId !== undefined && body.serviceId !== null && (typeof body.serviceId !== 'string' || !projectIdPattern.test(body.serviceId))) {
    reject(422, 'PATCH_INVALID', 'serviceId 格式无效');
  }
  if (body.sceneIds !== undefined && (!Array.isArray(body.sceneIds) || body.sceneIds.some(id => typeof id !== 'string' || !sceneIdPattern.test(id)))) {
    reject(422, 'PATCH_INVALID', 'sceneIds 格式无效');
  }
  if (body.itemIds !== undefined) {
    if (!Array.isArray(body.itemIds) || body.itemIds.some(id => typeof id !== 'string' || !id.length)) {
      reject(422, 'PATCH_INVALID', 'itemIds 格式无效');
    }
    if (body.itemIds.length === 0) reject(422, 'PATCH_INVALID', 'itemIds 不能为空数组');
  }
  if (body.targetBotId !== undefined && body.targetBotId !== null && (typeof body.targetBotId !== 'string' || !body.targetBotId.trim() || body.targetBotId.trim().length > 160)) {
    reject(422, 'PATCH_INVALID', 'targetBotId 格式无效');
  }
  if (body.deliveryMode !== undefined && body.deliveryMode !== null && (typeof body.deliveryMode !== 'string' || !ALLOWED_DELIVERY_MODES.has(body.deliveryMode))) {
    reject(422, 'PATCH_INVALID', 'deliveryMode 仅支持 enqueue 或 steer');
  }
}

/**
 * 按「消息意图 × 目标角色」解析本次投递模式：
 * 1) 调用方显式传 deliveryMode 时严格遵从；
 * 2) 在途（NOTIFIED / ACKED）条目的追评/补评纠偏默认 steer (--now)；
 * 3) 目标为 workers 调度模式的 Bot 总管新派单默认 steer (--now)；
 * 4) 普通单会话新单或主工作区直改同画板在途单默认 enqueue。
 * @param {{ explicitDeliveryMode?: string | null, deliverable?: any[], batches?: any[], routing?: any, availableBots?: any[] | null }} [opts]
 * @returns {{ mode: 'enqueue' | 'steer', explicit: boolean }}
 */
export function resolveEffectiveDeliveryMode({
  explicitDeliveryMode = null,
  deliverable = [],
  batches = [],
  routing = null,
  availableBots = null,
} = {}) {
  if (explicitDeliveryMode === 'steer' || explicitDeliveryMode === 'enqueue') {
    return { mode: explicitDeliveryMode, explicit: true };
  }
  const batchStatusById = new Map((batches ?? []).map(b => [b?.batchId, b?.status]));
  const hasInFlightFollowUp = (deliverable ?? []).some(item => {
    if (!item) return false;
    if (item.status === 'notified' || item.status === 'acked') return true;
    if (item.hasUnverifiedFollowUp === true && item.activeBatchId) {
      const batchStatus = batchStatusById.get(item.activeBatchId);
      if (batchStatus === 'notified' || batchStatus === 'acked') return true;
    }
    return false;
  });
  if (hasInFlightFollowUp) {
    return { mode: 'steer', explicit: false };
  }
  if (routing?.kind === 'bot') {
    const codeWork = routing.codeWork
      ?? (Array.isArray(availableBots) ? availableBots.find(b => b && b.id === routing.botId)?.codeWork : null)
      ?? null;
    if (codeWork === 'workers') {
      return { mode: 'steer', explicit: false };
    }
  }
  return { mode: 'enqueue', explicit: false };
}

/**
 * 按 serviceId / sceneIds / itemIds 过滤待投递条目。
 * @param {any[]} items
 * @param {{ serviceId?: string | null, sceneIds?: string[], itemIds?: string[] }} body
 * @returns {any[]}
 */
export function filterDeliverableItems(items, body) {
  let result = items;
  if (body.serviceId) result = result.filter(item => item.serviceId === body.serviceId);
  if (body.sceneIds?.length) {
    const sceneSet = new Set(body.sceneIds);
    result = result.filter(item => sceneSet.has(item.sceneId));
  }
  if (body.itemIds?.length) {
    const itemSet = new Set(body.itemIds);
    result = result.filter(item => itemSet.has(item.id));
  }
  return result;
}

/** @param {any} routing */
export function buildBotTargetInfo(routing) {
  return {
    id: routing.botId ?? null,
    botId: routing.botId ?? null,
    host: routing.host,
    name: routing.agentLabel,
    targetAddress: routing.targetAddress ?? null,
  };
}

/**
 * 判断批次是否已被 Agent 读取（回执 readAt 或内存已读索引命中）。
 * @param {string} targetBatchId
 * @param {{ projectId: string, latestDeliveries: Record<string, any> | null, readBatchTimestamps: Set<string> | Map<string, any>, readBatchKey: (p: string, b: string) => string }} ctx
 */
export function isBatchMarkedRead(targetBatchId, { projectId, latestDeliveries, readBatchTimestamps, readBatchKey }) {
  return Boolean(latestDeliveries?.[targetBatchId]?.readAt)
    || readBatchTimestamps.has(readBatchKey(projectId, targetBatchId));
}

/**
 * 判断待合并候选批次是否超过合并时间窗。
 * @param {any} candidate
 * @param {{ nowMs: number, mergeMaxAgeMs: number }} ctx
 */
export function isBatchMergeExpired(candidate, { nowMs, mergeMaxAgeMs }) {
  if (!Number.isFinite(mergeMaxAgeMs)) return false;
  const refTs = Date.parse(candidate.frozenAt ?? candidate.updatedAt ?? '');
  if (!Number.isFinite(refTs)) return false;
  return mergeMaxAgeMs <= 0 ? (nowMs - refTs) >= 0 : (nowMs - refTs) > mergeMaxAgeMs;
}

/**
 * 在已有批次中查找可合并的未读待接单批次（orca-direct 模式不合并）。
 * @param {Record<string, any>} input
 * @returns {any | null}
 */
export function findMergeCandidate({
  batches, routing, adapter, isDirect, serviceId, profileDir,
  latestDeliveries, projectId, readBatchTimestamps, readBatchKey,
  nowMs, mergeMaxAgeMs, BATCH_STATUS,
}) {
  if (isDirect) return null;
  for (let idx = batches.length - 1; idx >= 0; idx -= 1) {
    const candidate = batches[idx];
    if (!candidate || candidate.status !== BATCH_STATUS.NOTIFIED) continue;
    if (!candidate.hasHostReceipt) continue;
    if (candidate.agentId !== routing.agentId) continue;
    if ((candidate.dispatchOptions?.host ?? adapter.defaultHost) !== routing.host) continue;
    if ((candidate.dispatchOptions?.environment ?? null) !== (routing.environment ?? null)) continue;
    if (serviceId && candidate.serviceId && candidate.serviceId !== serviceId) continue;
    if (isBatchMarkedRead(candidate.batchId, { projectId, latestDeliveries, readBatchTimestamps, readBatchKey })) continue;
    if (isBatchMergeExpired(candidate, { nowMs, mergeMaxAgeMs })) continue;
    const receipt = latestDeliveries?.[candidate.batchId] ?? null;
    if (profileDir && adapter.hasTargetAddress(routing)) {
      if (!adapter.matchesDeliveryReceipt(receipt, routing)) continue;
      if (['acked', 'done', 'superseded'].includes(receipt.state)) continue;
    }
    return candidate;
  }
  return null;
}

/**
 * 基于已存批次与预检状态计算合并候选、空闲提醒及是否需要额外预检。
 * @param {Record<string, any>} input
 */
export function evaluateBatchDeliveryPlan({
  synced, routing, adapter, isDirect, serviceId, profileDir,
  latestDeliveries, projectId, readBatchTimestamps, readBatchKey,
  preflightCache, nowMs, mergeMaxAgeMs, reminderThrottleMs, BATCH_STATUS,
}) {
  const isSteerMode = routing.mode === 'steer';
  const hasActiveOrReadBatch = synced.batches.some((/** @type {any} */ batch) => (
    batch.agentId === routing.agentId
    && (
      batch.status === BATCH_STATUS.ACKED
      || (batch.status === BATCH_STATUS.NOTIFIED && isBatchMarkedRead(batch.batchId, { projectId, latestDeliveries, readBatchTimestamps, readBatchKey }))
    )
  ));
  const nextRouting = (hasActiveOrReadBatch && !isSteerMode) ? { ...routing, now: false } : routing;
  const rawMergeCandidate = isSteerMode ? null : findMergeCandidate({
    batches: synced.batches, routing: nextRouting, adapter, isDirect, serviceId, profileDir,
    latestDeliveries, projectId, readBatchTimestamps, readBatchKey, nowMs, mergeMaxAgeMs, BATCH_STATUS,
  });
  const pendingNotifiedBatches = synced.batches.filter((/** @type {any} */ b) => (
    b.agentId === nextRouting.agentId && b.status === BATCH_STATUS.NOTIFIED && b.hasHostReceipt
  ));
  const targetCacheKey = adapter.getTargetCacheKey(nextRouting);
  const needsPreflight = Boolean((rawMergeCandidate || pendingNotifiedBatches.length > 0) && adapter.canInspectTarget && targetCacheKey);
  if (needsPreflight && !preflightCache.has(targetCacheKey)) {
    return { needsPreflightRouting: nextRouting };
  }
  const preflight = needsPreflight ? (preflightCache.get(targetCacheKey) ?? null) : null;
  const mergeCandidate = (rawMergeCandidate && preflight && !preflight.ok) ? null : rawMergeCandidate;
  const hasAckedBatch = synced.batches.some((/** @type {any} */ b) => b.agentId === nextRouting.agentId && b.status === BATCH_STATUS.ACKED);
  const agentIsIdle = !hasAckedBatch && isAgentIdleFromPreflight(preflight);
  const { shouldSendIdleReminder } = computeReminderThrottleState({
    pendingNotifiedBatches, agentIsIdle, nowMs, reminderThrottleMs,
  });
  return { needsPreflightRouting: null, routing: nextRouting, mergeCandidate, pendingNotifiedBatches, preflight, shouldSendIdleReminder };
}

/**
 * 构建合并入既有待接单批次后的新文档与决策结果。
 * @param {Record<string, any>} input
 */
export function buildMergedBatchTransition({
  synced, mergeCandidate, deliverable, noteById, annotations,
  projectId, routing, usedProtocolSent, shouldSendIdleReminder, now,
  makeFrozenSnapshotItem, CHANGE_STATUS,
}) {
  const nextSnapById = new Map(deliverable.map((/** @type {any} */ item) => [item.id, makeFrozenSnapshotItem(item, noteById)]));
  const seenMerged = new Set();
  const nextFrozenItems = (mergeCandidate.frozenItems ?? []).map((/** @type {any} */ fi) => {
    if (nextSnapById.has(fi.id)) {
      seenMerged.add(fi.id);
      return nextSnapById.get(fi.id);
    }
    return fi;
  });
  for (const [id, snap] of nextSnapById.entries()) {
    if (!seenMerged.has(id)) nextFrozenItems.push(snap);
  }
  const mergedBatch = {
    ...mergeCandidate,
    turnId: mergeCandidate.turnId || allocateBatchTurnId(mergeCandidate.batchId),
    sceneIds: Array.from(new Set(nextFrozenItems.map((/** @type {any} */ fi) => fi.sceneId))),
    payloadHash: hashDeliveryPayload({ projectId, agentId: routing.agentId, frozenItems: nextFrozenItems }),
    frozenItems: nextFrozenItems,
    ...(shouldSendIdleReminder ? { lastReminderAt: now } : {}),
    updatedAt: now,
  };
  const targetIds = new Set(deliverable.map((/** @type {any} */ item) => item.id));
  return {
    nextDoc: {
      ...synced,
      items: synced.items.map((/** @type {any} */ item) => (
        targetIds.has(item.id)
          ? { ...item, status: CHANGE_STATUS.NOTIFIED, activeBatchId: mergedBatch.batchId, pendingDeliveredRevision: item.revision ?? 1, hasUnverifiedFollowUp: false, updatedAt: now }
          : item
      )),
      batches: synced.batches.map((/** @type {any} */ b) => (b.batchId === mergedBatch.batchId ? mergedBatch : b)),
    },
    decision: {
      needsPreflightRouting: null, routing, usedProtocolSent, directQueued: false, isReminderSend: false,
      messageText: '', textHash: '', preparedBatch: null, queuedResult: null,
      mergedResult: { batch: mergedBatch, annotations, sendIdleReminder: shouldSendIdleReminder },
    },
  };
}

/**
 * 构建新建批次（待发送或排队）后的新文档与决策结果。
 * @param {Record<string, any>} input
 */
export function buildPreparedBatchTransition({
  synced, deliverable, frozenItems, annotations, batchId, projectId, routing,
  serviceId, isDirect, queueOnly, directQueued, isReminderSend, usedProtocolSent,
  payloadHash, messageText, textHash, leaseMs, now, serverInstanceId, pid,
  CHANGE_STATUS, BATCH_STATUS,
}) {
  const targetIds = new Set(deliverable.map((/** @type {any} */ item) => item.id));
  const sceneIds = Array.from(new Set(deliverable.map((/** @type {any} */ item) => item.sceneId)));
  const leaseExpiresAt = queueOnly ? null : new Date((Date.parse(now) || Date.now()) + leaseMs).toISOString();
  const preparedBatch = {
    batchId,
    turnId: allocateBatchTurnId(batchId),
    projectId,
    agentId: routing.agentId,
    agentLabel: routing.agentLabel,
    serviceId: serviceId ?? deliverable[0]?.serviceId ?? null,
    sceneIds,
    status: queueOnly ? BATCH_STATUS.NOTIFIED : BATCH_STATUS.PREPARING,
    payloadHash,
    textHash,
    dispatchOptions: {
      host: routing.host,
      environment: routing.environment ?? null,
      now: Boolean(routing.now),
      dispatchMode: isDirect ? 'orca-direct' : 'mcp',
    },
    deliveryState: queueOnly ? 'notified' : 'preparing',
    ownerInstanceId: queueOnly ? null : (serverInstanceId ?? null),
    ownerPid: queueOnly ? null : pid,
    leaseExpiresAt,
    errorReason: null,
    errorMessage: null,
    hasHostReceipt: queueOnly && !directQueued,
    ...(queueOnly ? {} : { lastReminderAt: now }),
    frozenAt: now, sendingAt: null, supersededAt: null, updatedAt: now, ackedAt: null, reportedAt: null,
    frozenItems,
  };
  return {
    nextDoc: {
      ...synced,
      items: synced.items.map((/** @type {any} */ item) => (
        targetIds.has(item.id)
          ? { ...item, status: CHANGE_STATUS.NOTIFIED, activeBatchId: batchId, pendingDeliveredRevision: item.revision ?? 1, hasUnverifiedFollowUp: false, updatedAt: now }
          : item
      )),
      batches: [...synced.batches, preparedBatch],
    },
    decision: {
      needsPreflightRouting: null, routing, usedProtocolSent, directQueued, isReminderSend,
      messageText, textHash, preparedBatch,
      queuedResult: queueOnly ? { batch: preparedBatch, annotations } : null,
      mergedResult: null,
    },
  };
}

/**
 * 构建合并或排队场景的 HTTP/MCP 响应体。
 * @param {Record<string, any>} input
 */
export function buildQueuedOrMergedResponse({
  projectId, routing, targetBatch, lockResult, hydratedItems, boardOwners,
  mergedResult, directQueued, wakeupSkipped, summarizeView,
}) {
  return {
    ok: true,
    statusCode: 200,
    ...(mergedResult ? { merged: true } : { queued: true }),
    wakeupSkipped,
    projectId,
    batchId: targetBatch.batchId,
    deliveryState: targetBatch.deliveryState ?? 'notified',
    connectionMode: routing.connectionMode === 'orca-direct' ? 'orca-direct' : 'mcp',
    reason: null,
    message: mergedResult
      ? `已合并入 ${routing.agentLabel} 的待接单队列`
      : (directQueued
          ? `已加入 ${routing.agentLabel} 的直发排队队列，将在当前任务完成后自动发送`
          : `已加入 ${routing.agentLabel} 的待接单队列，将在当前任务完成后自动领取`),
    etag: lockResult.etag,
    batch: targetBatch,
    boardOwners,
    data: { ...lockResult.data, items: hydratedItems },
    summary: summarizeView(hydratedItems, lockResult.data.batches),
  };
}
