import {
  createConcurrencyLimiter,
  normalizeOrcaSessionId,
  sanitizeOrcaCliErrorMessage,
} from './orca-workspace.mjs';
import { deriveBatchPresence } from './presence.mjs';

function settleDirectPresence({ presenceHub, agentId, doc }) {
  if (!presenceHub || !agentId) return;
  const batches = Array.isArray(doc?.batches) ? doc.batches : [];
  const nextActive = batches.find(entry => entry?.agentId === agentId && entry.status === 'acked')
    ?? batches.find(entry => entry?.agentId === agentId && entry.status === 'notified');
  if (!nextActive) {
    try { presenceHub.removeIfPresent?.(agentId); } catch {}
    return;
  }
  const live = presenceHub.snapshot?.()?.agents?.find(agent => agent?.agentId === agentId);
  const items = Array.isArray(doc?.items) ? doc.items : [];
  const itemById = new Map(items.filter(Boolean).map(item => [item.id, item]));
  const batchItems = (nextActive.frozenItems ?? [])
    .map(fi => itemById.get(fi.id) ?? fi)
    .filter(Boolean);
  const derived = deriveBatchPresence({
    agentId,
    name: live?.name || nextActive.agentLabel || agentId,
    color: live?.color,
    agentType: live?.agentType,
    batchId: nextActive.batchId,
    items: batchItems,
    action: nextActive.status === 'acked' ? 'editing' : 'thinking',
  });
  if (derived.mode === 'active') {
    try { presenceHub.upsert?.(derived.payload); } catch {}
    return;
  }
  try { presenceHub.removeIfPresent?.(agentId); } catch {}
}

export const ORCA_DIRECT_WAIT_TIMEOUT_SEC = 600;
export const ORCA_DIRECT_MAX_WAIT_ROUNDS = 12;
export const ORCA_DIRECT_MAX_CONCURRENT_WAITS = 3;

function buildDirectFailureMessage(state, rawMessage = null) {
  if (state === 'refused') {
    return 'Agent 拒绝了本次直发消息，修改已退回「待发送」，请改发其他会话或改绑场景';
  }
  if (state === 'fenced') {
    return '目标 Orca 会话上下文已被重置，修改已退回「待发送」，请改发或重新绑定场景';
  }
  if (state === 'unproven') {
    return '无法确认该会话是否处理了本次消息，修改已退回「待发送」，请改发或改绑场景';
  }
  const cleanMsg = sanitizeOrcaCliErrorMessage(rawMessage ?? '', 160);
  return cleanMsg
    ? `直发等待未成功完成（${cleanMsg}），修改已退回「待发送」，请改发或改绑场景`
    : '直发等待未成功完成，修改已退回「待发送」，请改发其他会话或改绑场景';
}

/**
 * 免 MCP 直发状态机管理器（`orca-direct`）：
 * - 同一会话同一时间仅允许 1 个直发批次在跑，后续自动排队；
 * - 限制并发 wait 上限（≤ 3，为交互命令预留总上限 4 中的余量）；
 * - 收到 accepted 后后台运行 `orca agent wait <requestId>`（最长 600s，超时续等，不定时轮询）；
 * - `done + success` 后 `orca agent read` 提取最后一段助手回复作为摘要，将条目推进为 `replied`（「Agent 已回复，待你验收」，绝不直接标成 `done`）；
 * - `refused / fenced / unproven` 或失败结果时将批次退回「待发送」并明确提示用户改发或改绑。
 */
export function createOrcaDirectManager({
  waitTimeoutSec = ORCA_DIRECT_WAIT_TIMEOUT_SEC,
  maxWaitRounds = ORCA_DIRECT_MAX_WAIT_ROUNDS,
  maxConcurrentWaits = ORCA_DIRECT_MAX_CONCURRENT_WAITS,
} = {}) {
  const activeBySession = new Map();
  const queueBySession = new Map();
  const activeBatchIds = new Set();
  const queuedBatchIds = new Set();
  const inFlightPromises = new Set();
  const waitLimiter = createConcurrencyLimiter(maxConcurrentWaits, {
    maxQueueSize: 64,
    queueTimeoutMs: 0,
  });
  let closed = false;

  function trackPromise(promise) {
    inFlightPromises.add(promise);
    promise.finally(() => inFlightPromises.delete(promise));
    return promise;
  }

  function drainSession(sessionKey) {
    if (closed || !sessionKey || activeBySession.has(sessionKey)) return;
    const queue = queueBySession.get(sessionKey);
    if (!queue || !queue.length) {
      queueBySession.delete(sessionKey);
      return;
    }
    const nextEntry = queue.shift();
    if (!queue.length) queueBySession.delete(sessionKey);
    if (nextEntry) {
      queuedBatchIds.delete(nextEntry.batchId);
      const controller = new AbortController();
      activeBySession.set(sessionKey, { batchId: nextEntry.batchId, controller, reserved: false });
      activeBatchIds.add(nextEntry.batchId);
      trackPromise(
        Promise.resolve()
          .then(() => nextEntry.run(controller.signal))
          .catch(() => {})
          .finally(() => {
            activeBatchIds.delete(nextEntry.batchId);
            if (activeBySession.get(sessionKey)?.batchId === nextEntry.batchId) {
              activeBySession.delete(sessionKey);
            }
            drainSession(sessionKey);
          }),
      );
    }
  }

  async function executeWaitAndSettle({
    projectReal,
    profileDir,
    projectId,
    changesFile,
    annotationsFile,
    batchId,
    sessionId,
    requestId,
    environment = null,
    adapter,
    onMutated = null,
    presenceHub = null,
    onDirectSettled = null,
    retryAtomicChanges,
    readOptionalDoc,
    syncCommentResolutions,
    restoreItemFromNotSentBatch,
    readDeliveryReceipt,
    saveDeliveryReceipt,
    onFenced = null,
    signal,
    timeoutSec = waitTimeoutSec,
    rounds = maxWaitRounds,
  }) {
    if (!adapter?.waitForRequest || !requestId) return null;

    let finalWait = null;
    for (let round = 0; round < rounds; round += 1) {
      if (closed || signal?.aborted) return null;
      const currentDoc = await readOptionalDoc(changesFile).catch(() => null);
      const currentBatch = currentDoc?.data?.batches?.find(b => b.batchId === batchId);
      if (!currentBatch || !['notified', 'acked'].includes(currentBatch.status)) {
        return null;
      }

      let waitRes;
      try {
        waitRes = await waitLimiter.run(
          () => adapter.waitForRequest({ requestId, timeoutSec, environment, signal }),
          { signal },
        );
      } catch (error) {
        if (error?.name === 'AbortError' || error?.code === 'ABORT_ERR' || closed || signal?.aborted) {
          return null;
        }
        waitRes = { ok: false, state: 'error', message: error?.message ?? '等待失败' };
      }

      if (waitRes?.state === 'timed_out') {
        finalWait = waitRes;
        continue;
      }
      finalWait = waitRes;
      break;
    }

    if (closed || signal?.aborted || !finalWait) return null;

    const settleNow = new Date().toISOString();
    const succeeded = Boolean(finalWait.ok && (finalWait.state === 'done' || finalWait.state === 'shared'));

    if (succeeded) {
      let replySummary = '';
      if (typeof adapter.readSession === 'function') {
        try {
          const readRes = await adapter.readSession({ sessionId, limit: 20, environment, signal });
          if (readRes?.ok && typeof readRes.reply === 'string') {
            replySummary = readRes.reply.trim();
          }
        } catch (error) {
          if (error?.name === 'AbortError' || error?.code === 'ABORT_ERR') return null;
        }
      }
      const summaryText = replySummary || 'Agent 已回复，请前往 Orca 会话查看并验收';

      let transitioned = false;
      let settledAgentId = null;
      let settledDoc = null;
      const saved = await retryAtomicChanges({
        changesFile,
        projectId,
        mutator: async current => {
          transitioned = false;
          settledAgentId = null;
          settledDoc = null;
          const source = await readOptionalDoc(annotationsFile).catch(() => null);
          const synced = syncCommentResolutions(current, source?.data, settleNow);
          const batchIdx = (synced.batches ?? []).findIndex(b => b.batchId === batchId);
          const batch = batchIdx >= 0 ? synced.batches[batchIdx] : null;
          if (!batch || !['notified', 'acked'].includes(batch.status)) return synced;

          transitioned = true;
          settledAgentId = batch.agentId ?? null;
          const frozenIds = new Set((batch.frozenItems ?? []).map(fi => fi.id));
          const nextItems = (synced.items ?? []).map(item => {
            if (!frozenIds.has(item.id) && item.activeBatchId !== batchId) return item;
            if (item.status === 'verified' || item.legacyResolved) return item;
            return {
              ...item,
              status: 'replied',
              handledBy: batch.agentId ?? item.handledBy ?? null,
              agentSummary: summaryText,
              deliveredRevision: item.pendingDeliveredRevision ?? item.revision ?? 1,
              pendingDeliveredRevision: null,
              hasUnverifiedFollowUp: false,
              activeBatchId: null,
              updatedAt: settleNow,
            };
          });
          const nextBatches = synced.batches.map(entry => (entry.batchId === batchId
            ? {
                ...entry,
                status: 'replied',
                deliveryState: 'replied',
                reportedAt: settleNow,
                errorReason: null,
                errorMessage: null,
                updatedAt: settleNow,
              }
            : entry));
          settledDoc = { ...synced, items: nextItems, batches: nextBatches };
          return settledDoc;
        },
      }).catch(() => null);

      if (transitioned) {
        const existingReceipt = await readDeliveryReceipt({ projectDir: projectReal, profileDir, batchId }).catch(() => null);
        if (existingReceipt) {
          await saveDeliveryReceipt({
            projectDir: projectReal,
            profileDir,
            projectId,
            receipt: { ...existingReceipt, state: 'replied', updatedAt: settleNow },
          }).catch(() => {});
        }
        onMutated?.();
        settleDirectPresence({
          presenceHub,
          agentId: settledAgentId,
          doc: saved?.data ?? settledDoc,
        });
        try {
          onDirectSettled?.({ sessionId, agentId: settledAgentId, state: 'replied' });
        } catch {}
      }
      return { ok: true, state: 'replied', summary: summaryText };
    }

    // refused / fenced / unproven / wait failed -> 批次退回「待发送」并明确提示用户改发或改绑
    const reason = finalWait.state === 'timed_out' ? 'unproven' : (finalWait.state || 'wait_failed');
    const isUnconfirmedOutcome = reason === 'unproven';
    const nextDeliveryState = isUnconfirmedOutcome ? 'notified_unconfirmed' : 'failed_not_sent';
    const nextReceiptState = isUnconfirmedOutcome ? 'unconfirmed' : 'failed_not_sent';
    const errorMessage = buildDirectFailureMessage(reason, finalWait.message);
    let rolledBack = false;
    let failedAgentId = null;
    let failedDoc = null;

    if (reason === 'fenced') {
      await onFenced?.();
    }

    const saved = await retryAtomicChanges({
      changesFile,
      projectId,
      mutator: async current => {
        rolledBack = false;
        failedAgentId = null;
        failedDoc = null;
        const source = await readOptionalDoc(annotationsFile).catch(() => null);
        const synced = syncCommentResolutions(current, source?.data, settleNow);
        const batch = (synced.batches ?? []).find(b => b.batchId === batchId);
        if (!batch || !['notified', 'acked'].includes(batch.status)) return synced;

        rolledBack = true;
        failedAgentId = batch.agentId ?? null;
        const nextItems = (synced.items ?? []).map(item => (
          item.activeBatchId === batchId ? restoreItemFromNotSentBatch(item, settleNow) : item
        ));
        const nextBatches = synced.batches.map(entry => (entry.batchId === batchId
          ? {
              ...entry,
              status: 'delivery_failed',
              deliveryState: nextDeliveryState,
              errorReason: reason,
              errorMessage,
              updatedAt: settleNow,
            }
          : entry));
        failedDoc = { ...synced, items: nextItems, batches: nextBatches };
        return failedDoc;
      },
    }).catch(() => null);

    if (rolledBack) {
      const existingReceipt = await readDeliveryReceipt({ projectDir: projectReal, profileDir, batchId }).catch(() => null);
      if (existingReceipt) {
        await saveDeliveryReceipt({
          projectDir: projectReal,
          profileDir,
          projectId,
          receipt: { ...existingReceipt, state: nextReceiptState, errorReason: reason, updatedAt: settleNow },
        }).catch(() => {});
      }
      onMutated?.();
      settleDirectPresence({
        presenceHub,
        agentId: failedAgentId,
        doc: saved?.data ?? failedDoc,
      });
      try {
        onDirectSettled?.({ sessionId, agentId: failedAgentId, state: 'delivery_failed' });
      } catch {}
    }
    return { ok: false, state: reason, errorMessage };
  }

  function enqueueSessionTask({ sessionId, batchId, run }) {
    if (closed) return false;
    const sessionKey = normalizeOrcaSessionId(sessionId) ?? sessionId;
    if (!sessionKey || !batchId || typeof run !== 'function') return false;
    let queue = queueBySession.get(sessionKey);
    if (!queue) {
      queue = [];
      queueBySession.set(sessionKey, queue);
    }
    queuedBatchIds.add(batchId);
    queue.push({ batchId, run });
    if (!activeBySession.has(sessionKey)) {
      drainSession(sessionKey);
    }
    return true;
  }

  return {
    hasActiveForSession(sessionId) {
      const key = normalizeOrcaSessionId(sessionId) ?? sessionId;
      return Boolean(key && activeBySession.has(key));
    },
    isActiveBatch(batchId) {
      return Boolean(batchId && (activeBatchIds.has(batchId) || queuedBatchIds.has(batchId)));
    },
    reserveSession(sessionId, batchId) {
      if (closed) return false;
      const sessionKey = normalizeOrcaSessionId(sessionId) ?? sessionId;
      if (!sessionKey || !batchId) return false;
      if (activeBySession.has(sessionKey)) return false;
      activeBySession.set(sessionKey, { batchId, controller: new AbortController(), reserved: true });
      activeBatchIds.add(batchId);
      return true;
    },
    releaseReservation(sessionId, batchId) {
      const sessionKey = normalizeOrcaSessionId(sessionId) ?? sessionId;
      if (!sessionKey || !batchId) return;
      const current = activeBySession.get(sessionKey);
      if (current?.batchId === batchId && current.reserved) {
        activeBySession.delete(sessionKey);
        activeBatchIds.delete(batchId);
        drainSession(sessionKey);
      }
    },
    startBatchWait(params) {
      if (closed) return null;
      const sessionKey = normalizeOrcaSessionId(params.sessionId) ?? params.sessionId;
      if (!sessionKey || !params.batchId) return null;
      const existing = activeBySession.get(sessionKey);
      if (existing) {
        if (existing.batchId !== params.batchId) {
          // 同会话已有其他 active 批次：改为入队串行，绝不覆盖在途 controller
          enqueueSessionTask({
            sessionId: sessionKey,
            batchId: params.batchId,
            run: signal => executeWaitAndSettle({ ...params, signal }),
          });
          return null;
        }
        if (!existing.reserved) {
          return null;
        }
        existing.reserved = false;
        const { controller } = existing;
        return trackPromise(
          executeWaitAndSettle({ ...params, signal: controller.signal })
            .catch(() => null)
            .finally(() => {
              activeBatchIds.delete(params.batchId);
              if (activeBySession.get(sessionKey)?.batchId === params.batchId) {
                activeBySession.delete(sessionKey);
              }
              drainSession(sessionKey);
            }),
        );
      }
      const controller = new AbortController();
      activeBySession.set(sessionKey, { batchId: params.batchId, controller, reserved: false });
      activeBatchIds.add(params.batchId);
      return trackPromise(
        executeWaitAndSettle({ ...params, signal: controller.signal })
          .catch(() => null)
          .finally(() => {
            activeBatchIds.delete(params.batchId);
            if (activeBySession.get(sessionKey)?.batchId === params.batchId) {
              activeBySession.delete(sessionKey);
            }
            drainSession(sessionKey);
          }),
      );
    },
    enqueueSessionTask,
    executeWaitAndSettle,
    async waitForIdle() {
      while (inFlightPromises.size > 0) {
        await Promise.allSettled([...inFlightPromises]);
      }
    },
    close() {
      closed = true;
      for (const entry of activeBySession.values()) {
        entry.controller.abort();
      }
      activeBySession.clear();
      queueBySession.clear();
      activeBatchIds.clear();
      queuedBatchIds.clear();
    },
    reset() {
      for (const entry of activeBySession.values()) {
        entry.controller.abort();
      }
      activeBySession.clear();
      queueBySession.clear();
      activeBatchIds.clear();
      queuedBatchIds.clear();
      closed = false;
    },
  };
}

export const defaultOrcaDirectManager = createOrcaDirectManager();

/**
 * 汇总跨分组/多目标拆批派单结果，前端统一提示「已分别发给 N 个会话」。
 */
export function aggregateSplitNotifyResults(results, projectId) {
  const succeeded = results.filter(r => r?.ok);
  const failed = results.filter(r => !r?.ok);
  const last = results.at(-1) ?? {};
  const first = results[0] ?? {};
  const allOk = failed.length === 0 && succeeded.length > 0;
  const message = allOk
    ? `已分别发给 ${succeeded.length} 个会话`
    : (succeeded.length > 0
        ? `已发给 ${succeeded.length} 个会话，另有 ${failed.length} 个会话发送失败：${failed[0]?.message || '请重试'}`
        : (failed[0]?.message || '批量派发失败'));
  return {
    ok: allOk,
    statusCode: allOk ? 200 : (failed[0]?.statusCode ?? 502),
    split: true,
    targetCount: results.length,
    succeededCount: succeeded.length,
    failedCount: failed.length,
    projectId,
    batchId: first.batchId ?? null,
    batch: first.batch ?? null,
    batchIds: results.map(r => r.batchId).filter(Boolean),
    batches: results.map(r => r.batch).filter(Boolean),
    results,
    deliveryState: allOk ? (first.deliveryState ?? 'notified') : (failed[0]?.deliveryState ?? 'failed_not_sent'),
    reason: allOk ? null : (failed[0]?.reason ?? 'partial_failure'),
    message,
    etag: last.etag ?? null,
    boardOwners: last.boardOwners ?? {},
    data: last.data ?? null,
    summary: last.summary ?? null,
  };
}

/**
 * 扫描未结算的 `orca-direct` `notified` 批次与投递回执，恢复重启前的在途 wait 等待。
 */
export async function resumePendingDirectWaitsForProject({
  projectReal,
  profileDir,
  projectId,
  changesFile,
  annotationsFile,
  adapter,
  directManager = defaultOrcaDirectManager,
  onMutated = null,
  presenceHub = null,
  onDirectSettled = null,
  readOptionalDoc,
  readAllDeliveryReceipts,
  retryAtomicChanges,
  syncCommentResolutions,
  restoreItemFromNotSentBatch,
  readDeliveryReceipt,
  saveDeliveryReceipt,
  onFencedForSession = null,
}) {
  if (!profileDir || !directManager || !adapter?.canWaitForRequest) return { resumedBatchIds: [] };
  const [changesRes, deliveries] = await Promise.all([
    readOptionalDoc(changesFile),
    readAllDeliveryReceipts({ projectDir: projectReal, profileDir }).catch(() => ({})),
  ]);
  const doc = changesRes?.data;
  if (!doc || (doc.projectId && doc.projectId !== projectId)) return { resumedBatchIds: [] };
  const resumedBatchIds = [];
  for (const batch of doc.batches ?? []) {
    if (!batch || batch.status !== 'notified') continue;
    if (batch.dispatchOptions?.dispatchMode !== 'orca-direct') continue;
    if (directManager.isActiveBatch(batch.batchId)) continue;
    const receipt = deliveries?.[batch.batchId];
    if (!receipt || receipt.state !== 'notified') continue;
    const requestId = typeof receipt.requestId === 'string' && receipt.requestId.trim() ? receipt.requestId.trim() : null;
    const sessionId = typeof receipt.sessionId === 'string' && receipt.sessionId.trim()
      ? receipt.sessionId.trim()
      : (typeof receipt.targetAddress === 'string' && receipt.targetAddress.trim() ? receipt.targetAddress.trim() : null);
    if (!requestId || !sessionId) continue;
    directManager.startBatchWait({
      projectReal,
      profileDir,
      projectId,
      changesFile,
      annotationsFile,
      batchId: batch.batchId,
      sessionId,
      requestId,
      environment: receipt.environment ?? batch.dispatchOptions?.environment ?? null,
      adapter,
      onMutated,
      presenceHub,
      onDirectSettled,
      retryAtomicChanges,
      readOptionalDoc,
      syncCommentResolutions,
      restoreItemFromNotSentBatch,
      readDeliveryReceipt,
      saveDeliveryReceipt,
      onFenced: onFencedForSession ? () => onFencedForSession(sessionId) : null,
    });
    resumedBatchIds.push(batch.batchId);
  }
  return { resumedBatchIds };
}

/**
 * 将同一会话的后续直发批次排入队列，待前一批完成后自动发送并进入 wait -> read 闭环。
 */
export function enqueueQueuedDirectDelivery({
  directManager,
  projectReal,
  profileDir,
  projectId,
  changesFile,
  annotationsFile,
  batchId,
  routing,
  messageText,
  textHash,
  payloadHash,
  caller,
  adapter,
  onMutated = null,
  presenceHub = null,
  onDirectSettled = null,
  retryAtomicChanges,
  readOptionalDoc,
  syncCommentResolutions,
  restoreItemFromNotSentBatch,
  readDeliveryReceipt,
  saveDeliveryReceipt,
  onFenced = null,
}) {
  return directManager.enqueueSessionTask({
    sessionId: routing.sessionId,
    batchId,
    run: async signal => {
      if (signal?.aborted) return;
      const curDoc = await readOptionalDoc(changesFile).catch(() => null);
      const curBatch = curDoc?.data?.batches?.find(b => b.batchId === batchId);
      if (!curBatch || curBatch.status !== 'notified' || curBatch.hasHostReceipt) return;

      let sendRes;
      try {
        sendRes = await adapter.sendToTarget(routing, { text: messageText, retryRequestId: null });
      } catch (error) {
        sendRes = { ok: false, definiteNotSent: true, reason: 'send_exception', message: error?.message || '直发排队发送失败' };
      }
      if (signal?.aborted) return;
      const nowIso = new Date().toISOString();
      if (sendRes?.ok && sendRes.requestId) {
        await retryAtomicChanges({
          changesFile,
          projectId,
          mutator: current => ({
            ...current,
            batches: (current.batches ?? []).map(b => (b.batchId === batchId && b.status === 'notified'
              ? { ...b, hasHostReceipt: true, sendingAt: nowIso, updatedAt: nowIso }
              : b)),
          }),
        }).catch(() => {});
        await saveDeliveryReceipt({
          projectDir: projectReal,
          profileDir,
          projectId,
          receipt: {
            batchId,
            caller,
            ...adapter.buildReceiptTarget(routing),
            requestId: sendRes.requestId,
            state: 'notified',
            payloadHash,
            textHash,
            messageText,
            createdAt: nowIso,
            updatedAt: nowIso,
          },
        }).catch(() => {});
        onMutated?.();
        await directManager.executeWaitAndSettle({
          projectReal,
          profileDir,
          projectId,
          changesFile,
          annotationsFile,
          batchId,
          sessionId: routing.sessionId,
          requestId: sendRes.requestId,
          environment: routing.environment ?? null,
          adapter,
          onMutated,
          presenceHub,
          onDirectSettled,
          retryAtomicChanges,
          readOptionalDoc,
          syncCommentResolutions,
          restoreItemFromNotSentBatch,
          readDeliveryReceipt,
          saveDeliveryReceipt,
          onFenced,
          signal,
        });
        return;
      }

      const failMsg = sendRes?.message || '排队直发发送失败，修改已退回「待发送」';
      let failedAgentId = null;
      let failedDoc = null;
      const savedFailed = await retryAtomicChanges({
        changesFile,
        projectId,
        mutator: current => {
          failedAgentId = null;
          failedDoc = null;
          const b = (current.batches ?? []).find(entry => entry.batchId === batchId);
          if (!b || b.status !== 'notified') return current;
          failedAgentId = b.agentId ?? null;
          failedDoc = {
            ...current,
            items: (current.items ?? []).map(item => (
              item.activeBatchId === batchId ? restoreItemFromNotSentBatch(item, nowIso) : item
            )),
            batches: (current.batches ?? []).map(entry => (entry.batchId === batchId
              ? {
                  ...entry,
                  status: 'delivery_failed',
                  deliveryState: 'failed_not_sent',
                  errorReason: sendRes?.reason ?? 'delivery_failed',
                  errorMessage: failMsg,
                  updatedAt: nowIso,
                }
              : entry)),
          };
          return failedDoc;
        },
      }).catch(() => null);
      onMutated?.();
      if (failedAgentId) {
        settleDirectPresence({
          presenceHub,
          agentId: failedAgentId,
          doc: savedFailed?.data ?? failedDoc,
        });
        try {
          onDirectSettled?.({ sessionId: routing.sessionId, agentId: failedAgentId, state: 'delivery_failed' });
        } catch {}
      }
    },
  });
}

