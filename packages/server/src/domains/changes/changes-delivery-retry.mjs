// @ts-check
import { clearSessionProtocolSent } from '../agents-host/agent-sessions.mjs';
import { hydrateBotProjectContext } from '../agents-host/bot-session-leases.mjs';
import { disposeQuietly } from '@miyoo/schema/errors';
import {
  createDefaultHostAdapter,
  hashDeliveryText,
  readDeliveryReceipt,
  resolveHostAdapter,
  saveDeliveryReceipt,
} from '../agents-host/host-wakeup.mjs';
import { defaultOrcaDirectManager, enqueueQueuedDirectDelivery } from '../agents-host/orca-direct.mjs';
import { formatWakeupBatchMessage, resolveDispatchRouting } from '../agents-host/wakeup-message.mjs';

export function confirmedRetryResult(/** @type {string} */ projectId, /** @type {any} */ batch, /** @type {string | null} */ etag) {
  return {
    ok: true,
    idempotent: true,
    statusCode: 200,
    projectId,
    batchId: batch.batchId,
    deliveryState: batch.deliveryState ?? batch.status,
    etag,
    batch,
    message: '批次已确认送达，无需重复发送',
  };
}

/**
 * 构建修改单批次幂等重试（`retryBatchDelivery`）与显式废止（`supersedeUnconfirmedBatch`）能力。
 */
export function createChangesDeliveryRetry(/** @type {any} */ deps) {
  const {
    CHANGE_STATUS,
    BATCH_STATUS,
    DEFAULT_INFLIGHT_LEASE_MS,
    reject,
    assertSafeProjectDir,
    assertProjectMatches,
    assertNoForbiddenCanvasFields,
    readSafeProfile,
    readOptionalDoc,
    saveChangesWithEtag,
    retryAtomicChanges,
    lockBatchInFlightMutation,
    reconcileInFlightDoc,
    syncDocumentWithAnnotations,
    syncCommentResolutions,
    restoreItemFromNotSentBatch,
    hydrateItemsForView,
    summarizeView,
    derivePersistedBoardOwners,
    buildSharedStyleGuidance,
    assertHostAdapterSupported,
    executeHostDeliveryAndSettle,
    notifyChanges,
  } = deps;

  /** @param {Record<string, any>} [opts] */
  async function retryBatchDelivery({
    projectDir,
    profileDir,
    body = {},
    hostAdapter = createDefaultHostAdapter(),
    caller = 'miyoo-server',
    serverInstanceId = null,
    leaseMs = DEFAULT_INFLIGHT_LEASE_MS,
    now = new Date().toISOString(),
    connectedAgents = [],
    presenceHub = null,
    onMutated = null,
    onDirectSettled = null,
    hasActiveSseClients = null,
    onObserverUpdate = null,
    media = null,
    directManager = defaultOrcaDirectManager,
  } = {}) {
    assertNoForbiddenCanvasFields(body);
    const { projectId: reqProjectId, batchId } = body;
    if (typeof batchId !== 'string' || !batchId.trim()) {
      reject(422, 'PATCH_INVALID', '重试需要指定 batchId');
    }

    const { projectReal, projectId, changesFile, annotationsFile, canvasFile } = await assertSafeProjectDir(projectDir);
    assertProjectMatches(reqProjectId, projectId);
    const profile = await readSafeProfile({ projectReal, profileDir, projectId });

    /** @type {any} */
    let changesRes = await readOptionalDoc(changesFile);
    if (!changesRes) reject(404, 'BATCH_NOT_FOUND', '修改单不存在');
    const staleCheck = reconcileInFlightDoc(changesRes.data, { serverInstanceId, now });
    if (staleCheck.changed) {
      changesRes = await retryAtomicChanges({
        changesFile,
        projectId,
        mutator: (/** @type {any} */ current) => reconcileInFlightDoc(current, { serverInstanceId, now }).doc,
      });
    }

    const batch = (changesRes.data.batches ?? []).find((/** @type {any} */ b) => b.batchId === batchId);
    if (!batch) reject(404, 'BATCH_NOT_FOUND', `找不到批次：${batchId}`);

    if ([BATCH_STATUS.NOTIFIED, BATCH_STATUS.ACKED, BATCH_STATUS.REPLIED, BATCH_STATUS.DONE].includes(batch.status)) {
      return confirmedRetryResult(projectId, batch, changesRes.etag);
    }
    if (batch.status === BATCH_STATUS.PREPARING || batch.status === BATCH_STATUS.SENDING) {
      reject(409, 'IN_FLIGHT', '该批次正在投递中，请勿重复重试');
    }
    if (batch.status === BATCH_STATUS.SUPERSEDED) {
      reject(409, 'BATCH_SUPERSEDED', '该批次已被废止失效，请重新发起通知');
    }
    if (![BATCH_STATUS.UNCONFIRMED, BATCH_STATUS.DELIVERY_FAILED].includes(batch.status)) {
      reject(409, 'BATCH_NOT_RETRYABLE', `当前批次状态 (${batch.status}) 不支持重试`);
    }

    const adapter = resolveHostAdapter(hostAdapter);
    const rawRouting = resolveDispatchRouting({ profile, projectId, items: batch.frozenItems ?? [], serviceId: batch.serviceId ?? null, targetAgentId: batch.agentId ?? null, connectedAgents, hostAdapter });
    if (!rawRouting.ok) reject(422, rawRouting.reason.toUpperCase(), rawRouting.message, { reason: rawRouting.reason });
    const routing = await hydrateBotProjectContext({ routing: rawRouting, projectDir: projectReal, profileDir, projectId, projectName: profile?.name ?? null });
    assertHostAdapterSupported(routing, hostAdapter);
    if (routing.agentId !== batch.agentId) {
      reject(409, 'REPLAY_TARGET_MISMATCH', '当前绑定 Agent 已变化，禁止向新目标重放旧批次');
    }

    const receipt = await readDeliveryReceipt({ projectDir: projectReal, profileDir, batchId });
    let retryRequestId = null;
    let messageText = '';
    let textHash = '';
    let dispatchRouting = routing;
    let runPreflight = false;

    if (batch.status === BATCH_STATUS.UNCONFIRMED) {
      const expectedTextHash = batch.textHash ?? (receipt?.textHash ?? '');
      if (batch.dispatchOptions) {
        if (
          batch.dispatchOptions.host !== routing.host
          || (batch.dispatchOptions.environment ?? null) !== (routing.environment ?? null)
          || Boolean(batch.dispatchOptions.now) !== Boolean(routing.now)
        ) {
          reject(409, 'REPLAY_MISMATCH', '宿主或发送选项（host/environment/now）与首发不一致，已拒绝盲发重放', {
            reason: 'replay_mismatch',
            deliveryState: 'notified_unconfirmed',
            batchId,
          });
        }
      }
      if (!adapter.canReplayDelivery(receipt, {
        caller,
        routing,
        payloadHash: batch.payloadHash,
        textHash: expectedTextHash,
      })) {
        const reason = receipt?.state === 'receipt_expired'
          ? 'receipt_expired'
          : (receipt?.requestId ? 'replay_mismatch' : 'receipt_missing');
        reject(409, reason.toUpperCase(), '缺少与当前发送一致的有效确认回执，为避免重复发送已拦截本次重发', {
          reason,
          deliveryState: 'notified_unconfirmed',
          batchId,
        });
      }
      retryRequestId = receipt.requestId;
      messageText = receipt.messageText;
      textHash = receipt.textHash;
      dispatchRouting = {
        ...routing,
        environment: receipt.environment ?? null,
        now: Boolean(receipt.now),
      };

      await lockBatchInFlightMutation({
        changesFile,
        projectId,
        batchId,
        mutator: (/** @type {any} */ current) => {
          const curBatch = (current.batches ?? []).find((/** @type {any} */ b) => b.batchId === batchId);
          if (!curBatch || curBatch.status !== BATCH_STATUS.UNCONFIRMED) {
            reject(409, 'IN_FLIGHT', '该批次状态已变更或正在重放中');
          }
          return {
            ...current,
            batches: (current.batches ?? []).map((/** @type {any} */ b) => (b.batchId === batchId
              ? {
                  ...b,
                  status: BATCH_STATUS.SENDING,
                  deliveryState: 'sending',
                  ownerInstanceId: serverInstanceId,
                  ownerPid: process.pid,
                  leaseExpiresAt: new Date(Date.now() + leaseMs).toISOString(),
                  updatedAt: now,
                }
              : b)),
          };
        },
      });
    } else {
      runPreflight = true;
      const batchFrozenItems = batch.frozenItems ?? [];
      messageText = formatWakeupBatchMessage({
        projectName: profile?.name ?? null,
        batchId,
        frozenItems: batchFrozenItems,
        sharedGuidances: batchFrozenItems.map(buildSharedStyleGuidance).filter(Boolean),
        connectionMode: routing.connectionMode === 'orca-direct' ? 'orca-direct' : 'mcp',
      });
      textHash = hashDeliveryText(messageText);

      const isDirectRetry = dispatchRouting?.connectionMode === 'orca-direct';
      let retryDirectQueued = false;
      /** @type {string | null} */
      let retryReservedSessionId = null;
      let queuedLockResult = null;
      let queuedAnnotations = null;
      try {
        queuedLockResult = await lockBatchInFlightMutation({
          changesFile,
          annotationsFile,
          projectId,
          batchId,
          mutator: async (/** @type {any} */ current) => {
            const [annotationsRes, canvasRes] = await Promise.all([
              readOptionalDoc(annotationsFile),
              readOptionalDoc(canvasFile),
            ]);
            queuedAnnotations = annotationsRes?.data ?? null;
            const synced = syncDocumentWithAnnotations(current, {
              projectId,
              canvas: canvasRes?.data ?? null,
              annotations: queuedAnnotations,
              now,
            });

          const curBatchIndex = (synced.batches ?? []).findIndex((/** @type {any} */ b) => b.batchId === batchId);
          const curBatch = curBatchIndex >= 0 ? synced.batches[curBatchIndex] : null;
          if (!curBatch) reject(404, 'BATCH_NOT_FOUND', `找不到批次：${batchId}`);
          if (curBatch.status === BATCH_STATUS.SUPERSEDED) {
            reject(409, 'BATCH_SUPERSEDED', '该批次已被废止失效，请重新发起通知');
          }
          if (curBatch.status === BATCH_STATUS.PREPARING || curBatch.status === BATCH_STATUS.SENDING) {
            reject(409, 'IN_FLIGHT', '该批次正在投递中，请勿重复重试');
          }
          if (curBatch.status !== BATCH_STATUS.DELIVERY_FAILED) {
            reject(409, 'IN_FLIGHT', '该批次状态已变化，无法重试');
          }

          const frozenItems = curBatch.frozenItems ?? [];
          const targetIds = new Set(frozenItems.map((/** @type {any} */ fi) => fi.id));
          const frozenRevisionById = new Map(frozenItems.map((/** @type {any} */ fi) => [fi.id, fi.revision ?? 1]));
          const itemById = new Map((synced.items ?? []).filter(Boolean).map((/** @type {any} */ it) => [it.id, it]));

          for (let idx = 0; idx < (synced.batches ?? []).length; idx++) {
            const otherBatch = synced.batches[idx];
            if (!otherBatch || otherBatch.batchId === batchId) continue;
            const overlaps = (otherBatch.frozenItems ?? []).some((/** @type {any} */ fi) => targetIds.has(fi.id));
            if (!overlaps) continue;
            const isOlderInFlightBatch = [
              BATCH_STATUS.PREPARING,
              BATCH_STATUS.SENDING,
              BATCH_STATUS.UNCONFIRMED,
            ].includes(otherBatch.status);
            if (idx > curBatchIndex || isOlderInFlightBatch) {
              reject(409, 'BATCH_SUPERSEDED', '原批次中已有条目被后续更新批次认领，该旧失败批次已永久失效');
            }
          }

          for (const fi of frozenItems) {
            const item = itemById.get(fi.id);
            const expectedRev = frozenRevisionById.get(fi.id) ?? 1;
            if (!item) reject(409, 'BATCH_SUPERSEDED', `原条目 ${fi.id} 已不存在，旧批次已失效`);
            if (item.legacyResolved) reject(409, 'BATCH_SUPERSEDED', `条目 ${item.id} 已处理，旧批次已失效`);
            if (item.removedFromSource || item.anchorState === 'removed' || item.anchorState === 'missing' || item.anchorState === 'orphaned') {
              reject(409, 'BATCH_SUPERSEDED', `条目 ${item.id} 当前处于 ${item.anchorState ?? 'removed'} 状态，旧批次已失效`);
            }
            if (item.activeBatchId !== null && item.activeBatchId !== undefined) {
              reject(409, 'BATCH_SUPERSEDED', `条目 ${item.id} 当前归属批次 ${item.activeBatchId}，禁止重发旧失败批次`);
            }
            if (item.status !== CHANGE_STATUS.PENDING) {
              reject(409, 'BATCH_SUPERSEDED', `条目 ${item.id} 状态为 ${item.status}，禁止重试旧失败批次`);
            }
            if ((item.revision ?? 1) !== expectedRev) {
              reject(409, 'BATCH_SUPERSEDED', '原条目已发生新修改，请重新发起通知而非重试旧批次');
            }
            if ((item.deliveredRevision ?? 0) >= expectedRev) {
              reject(409, 'BATCH_SUPERSEDED', `条目 ${item.id} 修订版 ${expectedRev} 已被后续批次投递，旧批次已失效`);
            }
          }

          let queueRetryDirect = false;
          if (isDirectRetry && dispatchRouting?.sessionId) {
            if (retryReservedSessionId === dispatchRouting.sessionId) {
              queueRetryDirect = false;
            } else if (directManager.hasActiveForSession(dispatchRouting.sessionId)) {
              queueRetryDirect = true;
            } else if (directManager.reserveSession?.(dispatchRouting.sessionId, batchId)) {
              retryReservedSessionId = dispatchRouting.sessionId;
              queueRetryDirect = false;
            } else {
              queueRetryDirect = directManager.hasActiveForSession(dispatchRouting.sessionId);
            }
          }
          retryDirectQueued = queueRetryDirect;

          return {
            ...synced,
            items: (synced.items ?? []).map((/** @type {any} */ item) => {
              if (!targetIds.has(item.id)) return item;
              const frozenRev = frozenRevisionById.get(item.id) ?? (item.revision ?? 1);
              return {
                ...item,
                status: CHANGE_STATUS.NOTIFIED,
                activeBatchId: batchId,
                pendingDeliveredRevision: frozenRev,
                hasUnverifiedFollowUp: (item.revision ?? 1) > frozenRev,
                updatedAt: now,
              };
            }),
            batches: (synced.batches ?? []).map((/** @type {any} */ b) => (b.batchId === batchId
              ? {
                  ...b,
                  status: queueRetryDirect ? BATCH_STATUS.NOTIFIED : BATCH_STATUS.PREPARING,
                  deliveryState: queueRetryDirect ? 'notified' : 'preparing',
                  textHash,
                  dispatchOptions: {
                    host: routing.host,
                    environment: routing.environment ?? null,
                    now: Boolean(routing.now),
                    dispatchMode: routing.connectionMode === 'orca-direct' ? 'orca-direct' : 'mcp',
                  },
                  hasHostReceipt: false,
                  ownerInstanceId: queueRetryDirect ? null : (serverInstanceId ?? null),
                  ownerPid: queueRetryDirect ? null : process.pid,
                  leaseExpiresAt: queueRetryDirect ? null : new Date(Date.now() + leaseMs).toISOString(),
                  errorReason: null,
                  errorMessage: null,
                  updatedAt: now,
                }
              : b)),
          };
        },
        });
      } catch (error) {
        if (retryReservedSessionId) {
          directManager.releaseReservation?.(retryReservedSessionId, batchId);
        }
        throw error;
      }

      if (retryDirectQueued && queuedLockResult) {
        const adapter = resolveHostAdapter(hostAdapter);
        const targetBatch = (queuedLockResult.data.batches ?? []).find((/** @type {any} */ b) => b.batchId === batchId);
        enqueueQueuedDirectDelivery({
          directManager,
          projectReal,
          profileDir,
          projectId,
          changesFile,
          annotationsFile,
          batchId,
          routing: dispatchRouting,
          messageText,
          textHash,
          payloadHash: batch.payloadHash,
          caller,
          adapter,
          onMutated,
          presenceHub,
          onDirectSettled,
          hasActiveSseClients,
          onObserverUpdate,
          sceneGroupId: dispatchRouting.groupId ?? null,
          retryAtomicChanges,
          readOptionalDoc,
          syncCommentResolutions,
          restoreItemFromNotSentBatch,
          readDeliveryReceipt,
          saveDeliveryReceipt,
          onFenced: /** @type {any} */ (() => disposeQuietly(() => clearSessionProtocolSent({
            projectDir: projectReal,
            profileDir,
            projectId,
            sessionId: dispatchRouting.sessionId,
          }))),
        });
        const hydratedItems = hydrateItemsForView(queuedLockResult.data, queuedAnnotations, { connectedAgents });
        const boardOwners = typeof derivePersistedBoardOwners === 'function'
          ? derivePersistedBoardOwners({ doc: queuedLockResult.data, deliveries: {}, hostAdapter })
          : {};
        return {
          ok: true,
          statusCode: 200,
          queued: true,
          projectId,
          batchId,
          deliveryState: 'notified',
          connectionMode: 'orca-direct',
          reason: null,
          message: `已加入 ${dispatchRouting.agentLabel} 的直发排队队列，将在当前任务完成后自动发送`,
          etag: queuedLockResult.etag,
          batch: targetBatch,
          boardOwners,
          data: { ...queuedLockResult.data, items: hydratedItems },
          summary: summarizeView(hydratedItems, queuedLockResult.data.batches),
        };
      }
    }

    return executeHostDeliveryAndSettle({
      projectReal,
      profileDir,
      projectId,
      changesFile,
      annotationsFile,
      hasComments: batch.frozenItems.some((/** @type {any} */ item) => item.kind === 'comment'),
      batchId,
      routing: dispatchRouting,
      messageText,
      textHash,
      payloadHash: batch.payloadHash,
      caller,
      retryRequestId,
      runPreflight,
      hostAdapter,
      existingReceipt: receipt ?? { createdAt: batch.frozenAt },
      serverInstanceId,
      leaseMs,
      replayMode: batch.status === BATCH_STATUS.UNCONFIRMED,
      connectedAgents,
      presenceHub,
      onMutated,
      onDirectSettled,
      hasActiveSseClients,
      onObserverUpdate,
      media,
      directManager,
      projectName: profile?.name ?? null,
      frozenItems: batch.frozenItems ?? [],
    });
  }

  /** @param {Record<string, any>} [opts] */
  async function supersedeUnconfirmedBatch({
    projectDir,
    profileDir,
    expectedEtag,
    body = {},
    hostAdapter = createDefaultHostAdapter(),
    caller = 'miyoo-server',
    serverInstanceId = null,
    leaseMs = DEFAULT_INFLIGHT_LEASE_MS,
    connectedAgents = [],
    presenceHub = null,
    onMutated = null,
    onDirectSettled = null,
    now = new Date().toISOString(),
  } = {}) {
    assertNoForbiddenCanvasFields(body);
    const { projectId: reqProjectId, batchId, confirmDuplicateRisk, confirm, renotify = false } = body;
    if (typeof batchId !== 'string' || !batchId.trim()) {
      reject(422, 'PATCH_INVALID', '废止未确认批次必须指定 batchId');
    }
    if (confirmDuplicateRisk !== true && confirm !== true) {
      reject(422, 'CONFIRMATION_REQUIRED', '废止未确认批次可能引发重复送达风险，必须显式确认 confirmDuplicateRisk: true');
    }

    const { projectReal, projectId, changesFile, annotationsFile, canvasFile } = await assertSafeProjectDir(projectDir);
    assertProjectMatches(reqProjectId, projectId);
    await readSafeProfile({ projectReal, profileDir, projectId });

    const [annotationsRes, canvasRes] = await Promise.all([
      readOptionalDoc(annotationsFile),
      readOptionalDoc(canvasFile),
    ]);
    const annotations = annotationsRes?.data ?? null;
    const canvas = canvasRes?.data ?? null;

    const result = await saveChangesWithEtag({
      changesFile,
      projectId,
      expectedEtag,
      mutator: (/** @type {any} */ current) => {
        const recovered = reconcileInFlightDoc(current, { serverInstanceId, now }).doc;
        const synced = syncDocumentWithAnnotations(recovered, { projectId, canvas, annotations, now });
        const batchIndex = (synced.batches ?? []).findIndex((/** @type {any} */ b) => b.batchId === batchId);
        if (batchIndex < 0) reject(404, 'BATCH_NOT_FOUND', `找不到批次：${batchId}`);
        const batch = synced.batches[batchIndex];

        if (batch.status === BATCH_STATUS.PREPARING || batch.status === BATCH_STATUS.SENDING) {
          reject(409, 'IN_FLIGHT', '批次仍在投递中，请等待结算后再处理');
        }
        if ([BATCH_STATUS.ACKED, BATCH_STATUS.REPLIED, BATCH_STATUS.DONE].includes(batch.status)) {
          reject(409, 'BATCH_ALREADY_ACKED', 'Agent 已接单或完成回执，不能废止该批次');
        }
        if (batch.status === BATCH_STATUS.SUPERSEDED) {
          reject(409, 'BATCH_SUPERSEDED', '该批次已被废止，无需重复操作');
        }
        if (batch.status !== BATCH_STATUS.UNCONFIRMED) {
          reject(409, 'BATCH_NOT_SUPERSEDABLE', `仅未确认（unconfirmed）批次允许确认风险后废止，当前状态：${batch.status}`);
        }

        const frozenRevisionById = new Map((batch.frozenItems ?? []).map((/** @type {any} */ fi) => [fi.id, fi.revision]));
        for (const item of synced.items) {
          if (item.activeBatchId === batchId && item.status !== CHANGE_STATUS.NOTIFIED) {
            reject(409, 'BATCH_ALREADY_ACKED', `条目 ${item.id} 状态已推进为 ${item.status}，不能废止该批次`);
          }
        }

        const nextBatches = [...synced.batches];
        nextBatches[batchIndex] = {
          ...batch,
          status: BATCH_STATUS.SUPERSEDED,
          deliveryState: 'superseded',
          supersededAt: now,
          errorReason: 'superseded_by_user',
          errorMessage: '用户已确认重复送达风险并废止该未确认批次',
          updatedAt: now,
        };

        const nextItems = synced.items.map((/** @type {any} */ item) => {
          if (item.activeBatchId !== batchId) return item;
          const frozenRev = frozenRevisionById.get(item.id);
          const restored = restoreItemFromNotSentBatch(item, now);
          if (frozenRev !== undefined && (item.revision ?? 1) > frozenRev) {
            return { ...restored, hasUnverifiedFollowUp: true };
          }
          return restored;
        });

        return { ...synced, items: nextItems, batches: nextBatches };
      },
    });

    let existingReceipt = null;
    try {
      existingReceipt = await readDeliveryReceipt({ projectDir: projectReal, profileDir, batchId });
    } catch (err) {
      console.warn('[miyoo-changes-retry] 读取投递回执失败:', /** @type {Error} */ (err)?.message ?? err);
    }
    if (existingReceipt) {
      await disposeQuietly(() => saveDeliveryReceipt({
        projectDir: projectReal,
        profileDir,
        projectId,
        receipt: {
          ...existingReceipt,
          state: 'superseded',
          errorReason: 'superseded_by_user',
          updatedAt: now,
        },
      }), err => console.warn('[miyoo-changes-retry] 保存投递回执失败:', /** @type {Error} */ (err)?.message ?? err));
    }

    if (renotify) {
      const nextNotification = await notifyChanges({
        projectDir: projectReal,
        profileDir,
        body: {
          ...(reqProjectId !== undefined ? { projectId: reqProjectId } : {}),
          ...(body.serviceId ? { serviceId: body.serviceId } : {}),
          ...(body.sceneIds ? { sceneIds: body.sceneIds } : {}),
          ...(body.itemIds ? { itemIds: body.itemIds } : {}),
        },
        hostAdapter,
        caller,
        serverInstanceId,
        leaseMs,
        connectedAgents,
        presenceHub,
        onMutated,
        onDirectSettled,
        now: new Date().toISOString(),
      });
      return { ...nextNotification, supersededBatchId: batchId };
    }

    const hydratedItems = hydrateItemsForView(result.data, annotations, { connectedAgents });
    return {
      ok: true,
      statusCode: 200,
      projectId,
      supersededBatchId: batchId,
      etag: result.etag,
      batch: result.data.batches.find((/** @type {any} */ b) => b.batchId === batchId),
      data: { ...result.data, items: hydratedItems },
      summary: summarizeView(hydratedItems, result.data.batches),
    };
  }

  return { retryBatchDelivery, supersedeUnconfirmedBatch };
}
