import { readAgentSessions } from './agent-sessions.mjs';
import { applyBatchPresence, deriveBatchPresence, PRESENCE_MAX_TTL_MS } from './presence.mjs';
import {
  isRecoverableSessionOfflineError,
  listThreadTurns,
  silentResumeOrcaSession,
} from './thread-store.mjs';

export function applyNotifiedBatchPresenceHelper({ presenceHub, doc, batch, connectedAgents = [], accepted = false, BATCH_STATUS, CHANGE_STATUS }) {
  const canShowThinking = batch?.status === BATCH_STATUS.NOTIFIED
    || (accepted && batch?.status === BATCH_STATUS.UNCONFIRMED);
  if (!presenceHub || !batch || !canShowThinking || !batch.agentId) return;
  try {
    const hasAckedBatch = (doc?.batches ?? []).some(
      b => b.agentId === batch.agentId && b.batchId !== batch.batchId && b.status === BATCH_STATUS.ACKED,
    );
    if (hasAckedBatch) return;
    const live = presenceHub.snapshot?.()?.agents?.find(a => a.agentId === batch.agentId);
    if (live && live.batchId !== batch.batchId && ['editing', 'generating', 'reviewing'].includes(live.action)) {
      return;
    }
    const liveById = new Map((doc?.items ?? []).map(item => [item.id, item]));
    const batchItems = (batch.frozenItems ?? []).map(fi => {
      const item = liveById.get(fi.id);
      return {
        ...fi,
        status: item?.status ?? CHANGE_STATUS.NOTIFIED,
        legacyResolved: Boolean(item?.legacyResolved),
      };
    });
    const conn = connectedAgents.find(a => a.agentId === batch.agentId);
    applyBatchPresence(presenceHub, {
      agentId: batch.agentId,
      name: conn?.name || batch.agentLabel || batch.agentId,
      agentType: conn?.agentType ?? undefined,
      color: conn?.color ?? undefined,
      batchId: batch.batchId,
      items: batchItems,
      action: 'thinking',
      ttlMs: PRESENCE_MAX_TTL_MS,
    });
  } catch {}
}

export function settleDirectPresence({ presenceHub, agentId, doc }) {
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

export async function resumePendingDirectWaitsForProject({
  projectReal,
  profileDir,
  projectId,
  changesFile,
  annotationsFile,
  adapter,
  directManager,
  onMutated = null,
  presenceHub = null,
  onDirectSettled = null,
  hasActiveSseClients = null,
  onObserverUpdate = null,
  onSessionReplaced = null,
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
      turnId: receipt.turnId ?? batch.turnId ?? null,
      sessionId,
      requestId,
      environment: receipt.environment ?? batch.dispatchOptions?.environment ?? null,
      cursorBefore: receipt.cursorBefore ?? null,
      sceneGroupId: receipt.sceneGroupId ?? null,
      agentId: receipt.agentId ?? batch.agentId ?? null,
      itemId: receipt.itemId ?? batch.frozenItems?.[0]?.id ?? null,
      hasActiveSseClients,
      onObserverUpdate,
      onSessionReplaced,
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

export async function trySilentResumeDirectTarget({
  adapter,
  projectReal,
  profileDir,
  projectId,
  routing,
  messageText,
  frozenItems = [],
  onSessionReplaced = null,
}) {
  if (!adapter || typeof adapter.launchSession !== 'function' || !routing?.sessionId) {
    return { ok: false, reason: 'launch_unavailable' };
  }
  const sessDoc = await readAgentSessions({ projectDir: projectReal, profileDir, projectId }).catch(() => null);
  const oldSession = sessDoc?.sessions?.[routing.sessionId] ?? { sessionId: routing.sessionId, provider: 'claude' };
  const recentTurns = await listThreadTurns({ projectDir: projectReal, profileDir, sessionId: routing.sessionId, limit: 3 }).catch(() => []);
  const resumed = await silentResumeOrcaSession({
    adapter,
    projectDir: projectReal,
    profileDir,
    projectId,
    oldSession,
    routing,
    recentTurns,
    pendingItems: frozenItems,
    promptText: messageText,
    environment: routing.environment ?? null,
    onSessionReplaced,
  });
  if (!resumed.ok) return resumed;
  if (!resumed.requestId) {
    return {
      ok: false,
      reason: 'missing_request_id',
      message: '后台续跑新会话未返回有效 requestId',
      sessionId: resumed.sessionId,
      agentId: resumed.agentId ?? null,
    };
  }
  return {
    ok: true,
    sessionId: resumed.sessionId,
    requestId: resumed.requestId,
    routing: resumed.routing ?? {
      ...routing,
      sessionId: resumed.sessionId,
      targetAddress: resumed.sessionId,
      agentId: resumed.agentId || routing.agentId,
    },
  };
}

export async function sendWithDirectSilentResume({
  adapter,
  directManager,
  projectReal,
  profileDir,
  projectId,
  batchId,
  routing,
  messageText,
  retryRequestId,
  frozenItems = [],
  isDirect = false,
  replayMode = false,
  allowSilentResume = true,
  preflightOfflineResume = false,
  onSessionReplaced = null,
  sanitizeError,
}) {
  const attemptResume = async fallbackResult => {
    const prevSid = routing.sessionId;
    const resumed = await trySilentResumeDirectTarget({
      adapter, projectReal, profileDir, projectId, routing, messageText, frozenItems, onSessionReplaced,
    });
    if (!resumed.ok) {
      return {
        routing,
        result: fallbackResult ?? {
          ok: false, definiteNotSent: true, unconfirmed: false,
          reason: resumed.reason || 'offline', message: resumed.message || '后台续跑会话启动失败',
        },
      };
    }
    const nextRouting = resumed.routing;
    if (prevSid && prevSid !== nextRouting.sessionId) {
      directManager?.releaseReservation?.(prevSid, batchId);
      directManager?.reserveSession?.(nextRouting.sessionId, batchId);
    }
    return { routing: nextRouting, result: { ok: true, requestId: resumed.requestId, accepted: true } };
  };

  if (preflightOfflineResume) return attemptResume(null);
  let result;
  try {
    result = await adapter.sendToTarget(routing, { text: messageText, retryRequestId });
  } catch (err) {
    result = {
      ok: false, definiteNotSent: false, unconfirmed: true, requestId: null,
      reason: 'send_exception', message: sanitizeError(err?.message, '宿主投递调用异常中断，无法确认是否已发送'),
    };
  }
  if (!result || typeof result !== 'object') {
    result = {
      ok: false, definiteNotSent: false, unconfirmed: true, requestId: null,
      reason: 'empty_host_result', message: '发送后暂未收到有效回执，无法确认是否已送达',
    };
  }
  if (!result.ok && allowSilentResume && isDirect && !replayMode && isRecoverableSessionOfflineError(result) && typeof adapter.launchSession === 'function') {
    return attemptResume(result);
  }
  return { routing, result };
}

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
  onSessionReplaced = null,
  hasActiveSseClients = null,
  onObserverUpdate = null,
  sceneGroupId = null,
}) {
  return directManager.enqueueSessionTask({
    sessionId: routing.sessionId,
    batchId,
    run: async signal => {
      if (signal?.aborted) return;
      const curDoc = await readOptionalDoc(changesFile).catch(() => null);
      const curBatch = curDoc?.data?.batches?.find(b => b.batchId === batchId);
      if (!curBatch || curBatch.status !== 'notified' || curBatch.hasHostReceipt) return;

      let effectiveCursorBefore = await directManager.captureSessionCursor?.({
        adapter,
        sessionId: routing.sessionId,
        environment: routing.environment ?? null,
        signal,
      }).catch(() => null);

      let activeRouting = routing;
      let sendRes;
      try {
        sendRes = await adapter.sendToTarget(activeRouting, { text: messageText, retryRequestId: null });
      } catch (error) {
        sendRes = { ok: false, definiteNotSent: true, reason: 'send_exception', message: error?.message || '直发排队发送失败' };
      }

      if (!sendRes?.ok && isRecoverableSessionOfflineError(sendRes)) {
        const resumed = await trySilentResumeDirectTarget({
          adapter,
          projectReal,
          profileDir,
          projectId,
          routing: activeRouting,
          messageText,
          frozenItems: curBatch.frozenItems ?? [],
          onSessionReplaced,
        });
        if (resumed.ok) {
          if (resumed.routing?.sessionId !== activeRouting?.sessionId) effectiveCursorBefore = null;
          activeRouting = resumed.routing;
          sendRes = { ok: true, requestId: resumed.requestId };
        }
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
              ? { ...b, agentId: activeRouting.agentId, hasHostReceipt: true, sendingAt: nowIso, updatedAt: nowIso }
              : b)),
          }),
        }).catch(() => {});
        await saveDeliveryReceipt({
          projectDir: projectReal,
          profileDir,
          projectId,
          receipt: {
            batchId,
            turnId: curBatch.turnId ?? null,
            caller,
            ...adapter.buildReceiptTarget(activeRouting),
            requestId: sendRes.requestId,
            state: 'notified',
            cursorBefore: effectiveCursorBefore,
            sceneGroupId: sceneGroupId ?? activeRouting.groupId ?? null,
            agentId: activeRouting.agentId ?? null,
            itemId: curBatch.frozenItems?.[0]?.id ?? null,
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
          turnId: curBatch.turnId ?? null,
          sessionId: activeRouting.sessionId,
          requestId: sendRes.requestId,
          environment: activeRouting.environment ?? null,
          cursorBefore: effectiveCursorBefore,
          hasActiveSseClients,
          onObserverUpdate,
          onSessionReplaced,
          sceneGroupId: sceneGroupId ?? activeRouting.groupId ?? null,
          agentId: activeRouting.agentId ?? null,
          itemId: curBatch.frozenItems?.[0]?.id ?? null,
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
