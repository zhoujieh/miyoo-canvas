import { randomUUID } from 'node:crypto';
import {
  clearSessionProtocolSent,
  hasSessionProtocolSent,
  markSessionProtocolSent,
  pruneOrphanGroupBindings,
  readAgentSessions,
} from './agent-sessions.mjs';
import {
  aggregateSplitNotifyResults,
  defaultOrcaDirectManager,
  enqueueQueuedDirectDelivery,
  resumePendingDirectWaitsForProject,
} from './orca-direct.mjs';
import { applyNotifiedBatchPresenceHelper, sendWithDirectSilentResume } from './orca-direct-queue.mjs';
import { resolveCropPathsForItems } from './changes-prompt.mjs';
import { allocateBatchTurnId, isRecoverableSessionOfflineError, persistInitialRunningTurn, settleFailedTurnAndNotify } from './thread-store.mjs';
import { confirmedRetryResult, createChangesDeliveryRetry } from './changes-delivery-retry.mjs';
import {
  computeReminderThrottleState,
  formatWakeupBatchMessage,
  getCachedPreflight,
  isAgentIdleFromPreflight,
  prefetchQueuedTargetPreflight,
  resolveDispatchPlan,
  resolveDispatchRouting,
} from './wakeup-message.mjs';
import {
  createDefaultHostAdapter,
  hashDeliveryPayload,
  hashDeliveryText,
  readAllDeliveryReceipts,
  readDeliveryReceipt,
  resolveHostAdapter,
  sanitizeOrcaErrorMessage,
  saveDeliveryReceipt,
} from './host-wakeup.mjs';

export const DEFAULT_INFLIGHT_LEASE_MS = 30000;
export const DEFAULT_MERGE_MAX_AGE_MS = 10 * 60 * 1000;
export const DEFAULT_REMINDER_THROTTLE_MS = 60 * 1000;
export { resolveDispatchRouting };

/**
 * 构建修改单批次投递、路由、重试与结算能力，依赖由核心状态存储模块注入以避免循环引用。
 */
export function createChangesDelivery(deps) {
  const {
    CHANGE_STATUS,
    BATCH_STATUS,
    sceneIdPattern,
    projectIdPattern,
    ChangesError,
    reject,
    activeInFlightDeliveries,
    readBatchTimestamps,
    readBatchKey,
    assertSafeProjectDir,
    assertProjectMatches,
    assertNoForbiddenCanvasFields,
    readSafeProfile,
    readOptionalDoc,
    saveChangesWithEtag,
    retryAtomicChanges,
    lockBatchInFlightMutation,
    withLockedAnnotations,
    reconcileInFlightDoc,
    syncDocumentWithAnnotations,
    syncCommentResolutions,
    selectDeliverableItems,
    makeFrozenSnapshotItem,
    restoreItemFromNotSentBatch,
    hydrateItemsForView,
    summarizeView,
    buildSharedStyleGuidance,
    derivePersistedBoardOwners,
  } = deps;

  function assertHostAdapterSupported(routing, hostAdapter) {
    const adapter = resolveHostAdapter(hostAdapter);
    if (!adapter.canSend) {
      reject(422, 'CHANNEL_UNAVAILABLE', '当前环境未挂载可用的本地宿主唤醒适配器', {
        reason: 'channel_unavailable',
        deliveryState: 'failed_not_sent',
      });
    }
    const host = routing?.host;
    if (!adapter.supportsHost(host)) {
      reject(422, 'CHANNEL_UNAVAILABLE', `不支持或未挂载目标宿主通道：${host || 'unknown'}`, {
        reason: 'channel_unavailable',
        deliveryState: 'failed_not_sent',
      });
    }
  }

  const applyNotifiedBatchPresence = opts => applyNotifiedBatchPresenceHelper({ ...opts, BATCH_STATUS, CHANGE_STATUS });

  async function executeHostDeliveryAndSettle({
    projectReal,
    profileDir,
    projectId,
    changesFile,
    annotationsFile,
    hasComments,
    batchId,
    turnId = null,
    routing,
    messageText,
    textHash,
    payloadHash,
    caller,
    retryRequestId = null,
    runPreflight = false,
    hostAdapter,
    existingReceipt = null,
    serverInstanceId = null,
    leaseMs = DEFAULT_INFLIGHT_LEASE_MS,
    replayMode = false,
    precomputedPreflight = null,
    connectedAgents = [],
    presenceHub = null,
    onMutated = null,
    onDirectSettled = null,
    hasActiveSseClients = null,
    onObserverUpdate = null,
    onSessionReplaced = null,
    media = null,
    allowSilentResume = true,
    directManager = defaultOrcaDirectManager,
    protocolSent = false,
    projectName = null,
    frozenItems = null,
    sharedGuidances = null,
    isReminder = false,
    now = null,
  }) {
    let hostResult = null;
    let preflightOfflineResume = false;
    let activeRouting = routing;
    let activeMessageText = messageText;
    let activeTextHash = textHash;
    const adapter = resolveHostAdapter(hostAdapter);
    const isTargetLaunching = () => Boolean(activeRouting?.sessionId && connectedAgents.some(a => a?.sessionId === activeRouting.sessionId && a?.launching === true));
    const silentResumeAllowed = () => Boolean(allowSilentResume !== false && !isTargetLaunching());
    const canSilentResume = res => Boolean(
      silentResumeAllowed() && activeRouting.connectionMode === 'orca-direct' && !replayMode
      && isRecoverableSessionOfflineError(res) && typeof adapter.launchSession === 'function',
    );
    try {
      let resolvedPreflight = null;
      if (runPreflight && precomputedPreflight) {
        resolvedPreflight = precomputedPreflight;
        if (!precomputedPreflight.ok) {
          if (canSilentResume(precomputedPreflight)) preflightOfflineResume = true;
          else hostResult = { ...precomputedPreflight, definiteNotSent: precomputedPreflight.definiteNotSent !== false, unconfirmed: false };
        }
      } else if (runPreflight && adapter.canInspectTarget) {
        let preflight;
        try {
          preflight = await adapter.inspectTarget(activeRouting);
        } catch (err) {
          preflight = {
            ok: false,
            definiteNotSent: true,
            unconfirmed: false,
            reason: 'preflight_failed',
            message: sanitizeOrcaErrorMessage(err?.message, '宿主会话预检异常，消息尚未发出'),
          };
        }
        resolvedPreflight = preflight;
        if (preflight && !preflight.ok) {
          if (canSilentResume(preflight)) preflightOfflineResume = true;
          else hostResult = { ...preflight, definiteNotSent: preflight.definiteNotSent !== false, unconfirmed: false };
        }
      }
      if (!replayMode && resolvedPreflight?.ok && (resolvedPreflight.hasMiyooMcp === false || resolvedPreflight.connectionMode === 'orca-direct') && activeRouting.connectionMode !== 'orca-direct') {
        activeRouting = { ...activeRouting, connectionMode: 'orca-direct' };
        if (Array.isArray(frozenItems)) {
          const cropPathById = await resolveCropPathsForItems(frozenItems, { media });
          activeMessageText = formatWakeupBatchMessage({
            projectName,
            frozenItems,
            sharedGuidances: sharedGuidances ?? frozenItems.map(buildSharedStyleGuidance).filter(Boolean),
            isReminder,
            protocolSent,
            connectionMode: 'orca-direct',
            cropPathById,
          });
          activeTextHash = hashDeliveryText(activeMessageText);
        }
      }
      const isDirect = activeRouting.connectionMode === 'orca-direct';

      const sendingNow = new Date().toISOString();
      let delivery;
      async function sendToHost() {
        const outcome = await sendWithDirectSilentResume({
          adapter, directManager, projectReal, profileDir, projectId, batchId, routing: activeRouting,
          messageText: activeMessageText, retryRequestId, frozenItems: frozenItems ?? [],
          isDirect, replayMode, allowSilentResume: silentResumeAllowed(), preflightOfflineResume,
          onSessionReplaced, sanitizeError: sanitizeOrcaErrorMessage,
        });
        activeRouting = outcome.routing;
        if (activeRouting?.sessionId !== routing?.sessionId) directCursorBefore = null;
        return outcome.result;
      }

      function requireOwner(batch, phase) {
        if (!batch || batch.status !== phase || batch.ownerPid !== process.pid ||
            batch.ownerInstanceId !== serverInstanceId || !activeInFlightDeliveries.has(batchId)) {
          reject(409, 'BATCH_SUPERSEDED', '批次已失去派发权，不能继续发送或写回旧回执');
        }
      }

      const acceptedDuringReplay = batch => replayMode &&
        (batch?.status === BATCH_STATUS.ACKED || batch?.status === BATCH_STATUS.DONE);

      async function markSending(annotations) {
        const nextLease = new Date(Date.now() + leaseMs).toISOString();
        const sending = await retryAtomicChanges({
          changesFile,
          projectId,
          mutator: async current => {
            const batch = current.batches.find(entry => entry.batchId === batchId);
            // 重放等待本机账本期间，原消息可能已被接单。按锁内最新状态判定，
            // 显式重开后已废止的批次仍须经过归属校验并拒绝。
            if (acceptedDuringReplay(batch)) return current;
            requireOwner(batch, replayMode ? BATCH_STATUS.SENDING : BATCH_STATUS.PREPARING);
            const owned = new Map(current.items.filter(item => item.activeBatchId === batchId)
              .map(item => [item.id, item.pendingDeliveredRevision]));
            if (batch.frozenItems.some(item => owned.get(item.id) !== item.revision)) {
              reject(409, 'BATCH_SUPERSEDED', '冻结条目已不属于当前批次，禁止重复派发');
            }
            if (!replayMode) {
              // 预检期间来源还可能改变。尚未发送的整批一旦含已处理项就停止，
              // 绝不删改其中一项后沿用原批次标识或哈希。
              const source = annotations ?? (await readOptionalDoc(annotationsFile))?.data;
              current = syncCommentResolutions(current, source, sendingNow);
              const resolvedIds = new Set(current.items.filter(item => item.legacyResolved).map(item => item.id));
              if (batch.frozenItems.some(item => resolvedIds.has(item.id))) return current;
            }
            return {
              ...current,
              batches: (current.batches ?? []).map(b => {
                if (b.batchId !== batchId) return b;
                return {
                  ...b,
                  status: BATCH_STATUS.SENDING,
                  deliveryState: 'sending',
                  sendingAt: b.sendingAt ?? sendingNow,
                  leaseExpiresAt: nextLease,
                  updatedAt: sendingNow,
                };
              }),
            };
          },
        });
        const committed = sending.data.batches.find(entry => entry.batchId === batchId);
        if (acceptedDuringReplay(committed)) return confirmedRetryResult(projectId, committed, sending.etag);
        if (committed?.status === BATCH_STATUS.PREPARING) {
          hostResult = {
            ok: false, definiteNotSent: true, reason: 'batch_superseded',
            message: '发送前有评论已处理，本批次未发出，请重新发起通知',
          };
          return;
        }
        requireOwner(committed, BATCH_STATUS.SENDING);
      }

      let directCursorBefore = null;
      if (isDirect && !replayMode && activeRouting.sessionId) {
        directCursorBefore = await directManager.captureSessionCursor?.({ adapter, sessionId: activeRouting.sessionId, environment: activeRouting.environment ?? null }).catch(() => null);
      }

      const effectiveTurnId = turnId ?? existingReceipt?.turnId ?? allocateBatchTurnId(batchId);
      const receiptMeta = {
        turnId: effectiveTurnId,
        cursorBefore: directCursorBefore ?? existingReceipt?.cursorBefore ?? null,
        sceneGroupId: activeRouting.groupId ?? existingReceipt?.sceneGroupId ?? null,
        agentId: activeRouting.agentId ?? existingReceipt?.agentId ?? null,
        itemId: frozenItems?.[0]?.id ?? existingReceipt?.itemId ?? null,
      };

      // 在账本等待之后提交发送权，提交成功至调用宿主之间不再等待其它 I/O。
      const guardComments = hasComments && !replayMode;
      if (!hostResult) {
        await saveDeliveryReceipt({
          projectDir: projectReal, profileDir, projectId,
          receipt: {
            ...(existingReceipt ?? {}), ...receiptMeta, batchId, caller, ...adapter.buildReceiptTarget(routing),
            payloadHash, textHash, messageText, requestId: existingReceipt?.requestId ?? null,
            state: 'sending', createdAt: existingReceipt?.createdAt ?? sendingNow, updatedAt: sendingNow,
          },
        }).catch(() => {});

        if (guardComments) {
          try {
            await withLockedAnnotations(annotationsFile, async annotations => {
              await markSending(annotations);
              // 在锁内同步调用 send，不能在锁内等待宿主回执。
              if (!hostResult) delivery = sendToHost();
            });
          } catch (error) {
            if (error instanceof ChangesError) throw error;
            // 调用开始后的锁清理或外部文件冲突不能把已发批次当成未发重试。
            if (!delivery) {
              hostResult = {
                ok: false, definiteNotSent: true, reason: 'annotation_check_failed',
                message: '发送前无法确认评论状态，本批次未发出，请重新检查修改单',
              };
            }
          }
        } else {
          const confirmed = await markSending();
          if (confirmed) return confirmed;
          if (!hostResult) delivery = sendToHost();
        }
        if (delivery) hostResult = await delivery;
      }

      const settleNow = now || new Date().toISOString();
      async function saveHostResult() {
        const receipt = {
          ...(existingReceipt ?? {}),
          ...receiptMeta,
          batchId,
          caller,
          ...adapter.buildReceiptTarget(activeRouting),
          cursorBefore: directCursorBefore ?? existingReceipt?.cursorBefore ?? null,
          sceneGroupId: activeRouting.groupId ?? receiptMeta.sceneGroupId,
          agentId: activeRouting.agentId ?? receiptMeta.agentId,
          payloadHash,
          textHash: activeTextHash,
          messageText: activeMessageText,
          createdAt: existingReceipt?.createdAt ?? settleNow,
          updatedAt: settleNow,
        };
        if (hostResult.ok) {
          receipt.requestId = hostResult.requestId;
          receipt.state = 'notified';
        } else if (hostResult.unconfirmed || hostResult.receiptExpired) {
          receipt.requestId = hostResult.receiptExpired
            ? (existingReceipt?.requestId ?? null)
            : (hostResult.requestId ?? existingReceipt?.requestId ?? null);
          receipt.state = hostResult.receiptExpired ? 'receipt_expired' : 'unconfirmed';
          receipt.errorReason = hostResult.reason ?? 'unconfirmed';
        } else if (hostResult.definiteNotSent) {
          receipt.requestId = existingReceipt?.requestId ?? null;
          receipt.state = 'failed_not_sent';
          receipt.errorReason = hostResult.reason ?? 'delivery_failed';
        } else {
          return;
        }
        const saved = saveDeliveryReceipt({ projectDir: projectReal, profileDir, projectId, receipt });
        await (hostResult.ok ? saved : saved.catch(() => {}));
      }

      const finalSaved = await retryAtomicChanges({
        changesFile,
        projectId,
        mutator: async current => {
          if (!replayMode) {
            const source = await readOptionalDoc(annotationsFile);
            current = syncCommentResolutions(current, source?.data, settleNow);
          }
          const currentBatch = (current.batches ?? []).find(b => b.batchId === batchId);
          // 在同一修改单事务内先确认归属，再写本机回执，避免迟到结果覆盖已接单、
          // 已完成或已废止的记录。宿主调用与等待均在本事务之外。
          if ([BATCH_STATUS.ACKED, BATCH_STATUS.DONE].includes(currentBatch?.status)) return current;
          requireOwner(currentBatch, delivery ? BATCH_STATUS.SENDING : BATCH_STATUS.PREPARING);
          await saveHostResult();

          const batches = (current.batches ?? []).map(batch => {
            if (batch.batchId !== batchId) return batch;
            if (hostResult.ok) {
              return {
                ...batch,
                status: BATCH_STATUS.NOTIFIED,
                deliveryState: 'notified',
                textHash: activeTextHash,
                agentId: activeRouting.agentId ?? batch.agentId,
                dispatchOptions: { ...(batch.dispatchOptions ?? {}), dispatchMode: isDirect ? 'orca-direct' : 'mcp' },
                hasHostReceipt: true,
                lastReminderAt: settleNow,
                errorReason: null,
                errorMessage: null,
                updatedAt: settleNow,
              };
            }
            if (hostResult.unconfirmed || hostResult.receiptExpired) {
              return {
                ...batch,
                status: BATCH_STATUS.UNCONFIRMED,
                deliveryState: 'notified_unconfirmed',
                hasHostReceipt: Boolean(hostResult.requestId ?? existingReceipt?.requestId),
                errorReason: hostResult.reason ?? 'unconfirmed',
                errorMessage: hostResult.message ?? '已发送至宿主但未收到可确认回执',
                updatedAt: settleNow,
              };
            }
            return {
              ...batch,
              status: BATCH_STATUS.DELIVERY_FAILED,
              deliveryState: 'failed_not_sent',
              hasHostReceipt: false,
              errorReason: hostResult.reason ?? 'delivery_failed',
              errorMessage: hostResult.message ?? '通知未能发出，原修改单已保留',
              updatedAt: settleNow,
            };
          });

          const items = hostResult.definiteNotSent
            ? (current.items ?? []).map(item => (
                item.activeBatchId === batchId ? restoreItemFromNotSentBatch(item, settleNow) : item
              ))
            : current.items;

          return { ...current, items, batches };
        },
      });

      const annotationsRes = await readOptionalDoc(annotationsFile);
      const hydratedItems = hydrateItemsForView(finalSaved.data, annotationsRes?.data ?? null, { connectedAgents });
      const finalBatch = finalSaved.data.batches.find(b => b.batchId === batchId);
      const deliveries = await readAllDeliveryReceipts({ projectDir: projectReal, profileDir }).catch(() => ({}));
      const boardOwners = derivePersistedBoardOwners({ doc: finalSaved.data, deliveries, hostAdapter });

      const isDelivered = [BATCH_STATUS.NOTIFIED, BATCH_STATUS.ACKED, BATCH_STATUS.REPLIED, BATCH_STATUS.DONE].includes(finalBatch.status);
      if (!isDelivered && finalBatch?.status === BATCH_STATUS.DELIVERY_FAILED) {
        await settleFailedTurnAndNotify({
          projectDir: projectReal, profileDir, projectId, turnId: finalBatch.turnId ?? effectiveTurnId, batchId,
          sessionId: activeRouting.sessionId ?? null, agentId: activeRouting.agentId ?? finalBatch.agentId ?? null,
          sceneGroupId: activeRouting.groupId ?? receiptMeta.sceneGroupId ?? null,
          itemId: frozenItems?.[0]?.id ?? receiptMeta.itemId ?? null,
          errorMessage: finalBatch.errorMessage ?? '通知未能发出，原修改单已保留', updatedAt: settleNow, onObserverUpdate,
        });
      }
      const hostAccepted = Boolean(
        hostResult?.ok
        || hostResult?.accepted === true
        || hostResult?.status === 'accepted'
        || hostResult?.raw?.status === 'accepted'
        || hostResult?.raw?.result?.status === 'accepted',
      );
      if (!isDirect && !protocolSent && hostResult?.ok && activeRouting.sessionId) {
        await markSessionProtocolSent({ projectDir: projectReal, profileDir, projectId, sessionId: activeRouting.sessionId, now: settleNow }).catch(() => {});
      }
      if (!isDirect && (finalBatch.status === BATCH_STATUS.NOTIFIED || (finalBatch.status === BATCH_STATUS.UNCONFIRMED && hostAccepted))) {
        applyNotifiedBatchPresence({
          presenceHub,
          doc: finalSaved.data,
          batch: finalBatch,
          connectedAgents,
          accepted: hostAccepted,
        });
      }
      if (isDirect && hostResult?.ok && hostResult.requestId && adapter.canWaitForRequest) {
        directManager.startBatchWait({
          projectReal, profileDir, projectId, changesFile, annotationsFile, batchId,
          turnId: finalBatch?.turnId ?? effectiveTurnId, sessionId: activeRouting.sessionId,
          requestId: hostResult.requestId, environment: activeRouting.environment ?? null,
          cursorBefore: directCursorBefore, sceneGroupId: activeRouting.groupId ?? null,
          agentId: activeRouting.agentId ?? null, itemId: frozenItems?.[0]?.id ?? null,
          hasActiveSseClients, onObserverUpdate, onSessionReplaced, adapter, onMutated,
          presenceHub, onDirectSettled, retryAtomicChanges, readOptionalDoc, syncCommentResolutions,
          restoreItemFromNotSentBatch, readDeliveryReceipt, saveDeliveryReceipt,
          onFenced: () => clearSessionProtocolSent({ projectDir: projectReal, profileDir, projectId, sessionId: activeRouting.sessionId }).catch(() => {}),
        });
      }
      const statusCode = isDelivered
        ? 200
        : ((finalBatch.status === BATCH_STATUS.UNCONFIRMED)
            ? (replayMode ? 409 : 202)
            : (['terminal_unsupported', 'offline', 'mcp_unavailable'].includes(finalBatch.errorReason) ? 422 : 502));

      return {
        ok: isDelivered,
        statusCode,
        projectId,
        batchId,
        deliveryState: finalBatch.deliveryState,
        connectionMode: isDirect ? 'orca-direct' : 'mcp',
        reason: finalBatch.errorReason,
        message: finalBatch.errorMessage || (isDirect
          ? `已通过直发模式发送给 ${activeRouting.agentLabel}，正在等待回复`
          : `已通过 ${activeRouting.host} 唤醒 ${activeRouting.agentLabel}，等待 MCP 接单`),
        etag: finalSaved.etag,
        batch: finalBatch,
        boardOwners,
        data: { ...finalSaved.data, items: hydratedItems },
        summary: summarizeView(hydratedItems, finalSaved.data.batches),
      };
    } finally {
      directManager.releaseReservation?.(routing?.sessionId, batchId);
      if (activeRouting?.sessionId && activeRouting.sessionId !== routing?.sessionId) {
        directManager.releaseReservation?.(activeRouting.sessionId, batchId);
      }
      activeInFlightDeliveries.delete(batchId);
    }
  }

  /**
   * 冻结待改项与新补评并经受支持的本地宿主通道主动通知绑定 Agent：
   * - 先以 preparing 持久化批次并做可恢复检查；
   * - 预检通过后落盘 sending 状态再调宿主，首次调用严禁传 --retry-request；
   * - 仅将宿主返回的真实 requestId 写入本机 profileDir 回执账本；
   * - 区分 failed_not_sent（确定未发出）与 notified_unconfirmed（已开始投递但未确认）。
   */
  async function notifyChanges({
    projectDir,
    profileDir,
    body = {},
    hostAdapter = createDefaultHostAdapter(),
    caller = 'miyoo-server',
    serverInstanceId = null,
    leaseMs = DEFAULT_INFLIGHT_LEASE_MS,
    mergeMaxAgeMs = DEFAULT_MERGE_MAX_AGE_MS,
    reminderThrottleMs = DEFAULT_REMINDER_THROTTLE_MS,
    now = new Date().toISOString(),
    connectedAgents = [],
    presenceHub = null,
    onMutated = null,
    onDirectSettled = null,
    hasActiveSseClients = null,
    onObserverUpdate = null,
    onSessionReplaced = null,
    media = null,
    allowSilentResume = true,
    directManager = defaultOrcaDirectManager,
    _skipSplitCheck = false,
  } = {}) {
    assertNoForbiddenCanvasFields(body);
    const allowedBodyKeys = new Set(['projectId', 'serviceId', 'sceneIds', 'itemIds', 'targetAgentId']);
    for (const key of Object.keys(body)) {
      if (!allowedBodyKeys.has(key)) reject(422, 'PATCH_INVALID', `通知参数无效：${key}`);
    }
    const { projectReal, projectId, changesFile, annotationsFile, canvasFile } = await assertSafeProjectDir(projectDir);
    assertProjectMatches(body.projectId, projectId);
    const [profile, deliveries, preCanvasRes] = await Promise.all([
      readSafeProfile({ projectReal, profileDir, projectId }),
      readAllDeliveryReceipts({ projectDir: projectReal, profileDir }).catch(() => ({})),
      readOptionalDoc(canvasFile),
    ]);
    if (profileDir && preCanvasRes?.data) {
      await pruneOrphanGroupBindings({ projectDir: projectReal, profileDir, projectId, canvas: preCanvasRes.data }).catch(() => {});
    }
    let agentSessions = profileDir
      ? await readAgentSessions({ projectDir: projectReal, profileDir, projectId }).catch(() => null)
      : null;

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
      if (body.itemIds.length === 0) {
        reject(422, 'PATCH_INVALID', 'itemIds 不能为空数组');
      }
    }

    if (!_skipSplitCheck && !(typeof body.targetAgentId === 'string' && body.targetAgentId.trim())) {
      const [preChangesRes, preAnnotationsRes] = await Promise.all([
        readOptionalDoc(changesFile),
        readOptionalDoc(annotationsFile),
      ]);
      const preBaseDoc = preChangesRes?.data ?? (preAnnotationsRes?.data ? { schema: 'miyoo/0', projectId, items: [], batches: [] } : null);
      if (preBaseDoc) {
        const preRecovered = reconcileInFlightDoc(preBaseDoc, { serverInstanceId, now }).doc;
        const preSynced = syncDocumentWithAnnotations(preRecovered, {
          projectId,
          canvas: preCanvasRes?.data ?? null,
          annotations: preAnnotationsRes?.data ?? null,
          now,
        });
        let preDeliverable = selectDeliverableItems(preSynced.items);
        if (body.serviceId) preDeliverable = preDeliverable.filter(item => item.serviceId === body.serviceId);
        if (body.sceneIds?.length) {
          const sceneSet = new Set(body.sceneIds);
          preDeliverable = preDeliverable.filter(item => sceneSet.has(item.sceneId));
        }
        if (body.itemIds?.length) {
          const itemSet = new Set(body.itemIds);
          preDeliverable = preDeliverable.filter(item => itemSet.has(item.id));
        }
        if (preDeliverable.length > 1) {
          const plan = resolveDispatchPlan({
            profile,
            projectId,
            items: preDeliverable,
            canvas: preCanvasRes?.data ?? null,
            agentSessions,
            serviceId: body.serviceId ?? null,
            targetAgentId: null,
            connectedAgents,
            boardOwners: derivePersistedBoardOwners({ doc: preSynced, deliveries, hostAdapter }),
            hostAdapter,
          });
          if (plan.ok && plan.groups.length > 1) {
            const splitResults = [];
            for (const group of plan.groups) {
              const subRes = await notifyChanges({
                projectDir: projectReal,
                profileDir,
                body: {
                  ...(body.projectId !== undefined ? { projectId: body.projectId } : {}),
                  ...(body.serviceId !== undefined ? { serviceId: body.serviceId } : {}),
                  itemIds: group.items.map(i => i.id),
                },
                hostAdapter,
                caller,
                serverInstanceId,
                leaseMs,
                mergeMaxAgeMs,
                reminderThrottleMs,
                now,
                connectedAgents,
                presenceHub,
                onMutated,
                onDirectSettled,
                hasActiveSseClients,
                onObserverUpdate,
                onSessionReplaced,
                media,
                directManager,
                _skipSplitCheck: true,
              });
              splitResults.push(subRes);
            }
            return aggregateSplitNotifyResults(splitResults, projectId);
          }
        }
      }
    }

    const adapter = resolveHostAdapter(hostAdapter);
    let preparedBatch = null;
    let mergedResult = null;
    let routing = null;
    let messageText = '';
    let textHash = '';
    let directQueued = false;
    let usedProtocolSent = false;
    let isReminderSend = false;
    const batchId = `batch-${randomUUID().slice(0, 12)}`;
    let queuedResult = null;
    const preflightCache = new Map();

    // 在进入 changes.json 写锁事务之前先短读一次并完成外部 `orca agent show` 探活预检，
    // 避免持有文件写锁期间阻塞长达 8 秒的外部子进程调用。
    await prefetchQueuedTargetPreflight({
      adapter,
      changesFile,
      annotationsFile,
      canvasFile,
      projectId,
      profile,
      agentSessions,
      deliveries,
      body,
      connectedAgents,
      hostAdapter,
      serverInstanceId,
      now,
      preflightCache,
      readOptionalDoc,
      reconcileInFlightDoc,
      syncDocumentWithAnnotations,
      selectDeliverableItems,
      resolveDispatchRouting,
      derivePersistedBoardOwners,
      sanitizeError: sanitizeOrcaErrorMessage,
    });

    let lockResult = null;
    let directReservedSessionId = null;
    try {
      for (let attempt = 0; attempt < 2; attempt += 1) {
        let needsPreflightRouting = null;
        lockResult = await lockBatchInFlightMutation({
        changesFile,
        annotationsFile,
        projectId,
        batchId,
        mutator: async current => {
        mergedResult = null;
        queuedResult = null;
        preparedBatch = null;
        const [annotationsRes, canvasRes, latestDeliveries] = await Promise.all([
          readOptionalDoc(annotationsFile),
          readOptionalDoc(canvasFile),
          profileDir
            ? readAllDeliveryReceipts({ projectDir: projectReal, profileDir }).catch(() => deliveries)
            : Promise.resolve(deliveries),
        ]);
        const canvas = canvasRes?.data ?? null;
        const annotations = annotationsRes?.data ?? null;
        const noteById = new Map((annotations?.items ?? []).map(note => [note.id, note]));

        const recovered = reconcileInFlightDoc(current, { serverInstanceId, now }).doc;
        const synced = syncDocumentWithAnnotations(recovered, { projectId, canvas, annotations, now });

        if (synced.batches.some(batch => batch.status === BATCH_STATUS.PREPARING || batch.status === BATCH_STATUS.SENDING)) {
          reject(409, 'IN_FLIGHT', '已有通知请求正在发送中，请勿重复点击');
        }

        let deliverable = selectDeliverableItems(synced.items);
        if (body.serviceId) {
          deliverable = deliverable.filter(item => item.serviceId === body.serviceId);
        }
        if (body.sceneIds?.length) {
          const sceneSet = new Set(body.sceneIds);
          deliverable = deliverable.filter(item => sceneSet.has(item.sceneId));
        }
        if (body.itemIds?.length) {
          const itemSet = new Set(body.itemIds);
          deliverable = deliverable.filter(item => itemSet.has(item.id));
        }

        if (!deliverable.length) {
          const pendingUnconfirmed = synced.batches.find(batch => batch.status === BATCH_STATUS.UNCONFIRMED);
          if (pendingUnconfirmed) {
            reject(409, 'UNCONFIRMED_BATCH_PENDING', '上一批消息暂未收到确认回执，请先重新确认或放弃重发后再通知', {
              batchId: pendingUnconfirmed.batchId,
            });
          }
          reject(422, 'EMPTY_DELIVERY', '当前没有需要通知的新增修改或新补评');
        }

        routing = resolveDispatchRouting({
          profile,
          projectId,
          items: deliverable,
          canvas,
          agentSessions,
          serviceId: body.serviceId ?? null,
          targetAgentId: typeof body.targetAgentId === 'string' && body.targetAgentId.trim() ? body.targetAgentId.trim() : null,
          connectedAgents,
          boardOwners: derivePersistedBoardOwners({ doc: synced, deliveries: latestDeliveries, hostAdapter }),
          hostAdapter,
        });
        if (!routing.ok) {
          reject(422, routing.reason.toUpperCase(), routing.message, {
            reason: routing.reason,
            deliveryState: 'failed_not_sent',
          });
        }
        assertHostAdapterSupported(routing, hostAdapter);
        const isDirect = routing.connectionMode === 'orca-direct';
        usedProtocolSent = hasSessionProtocolSent(agentSessions, routing.sessionId);
        directQueued = false;

        const isBatchRead = targetBatchId => (
          Boolean(latestDeliveries?.[targetBatchId]?.readAt)
          || readBatchTimestamps.has(readBatchKey(projectId, targetBatchId))
        );

        // 若同一目标会话已有正在处理中的 acked 批次或已被 Agent 读走的 notified 批次，
        // 新直发作为下一批排队且绝不传 --now 打断当前轮工作。
        if (synced.batches.some(batch => (
          batch.agentId === routing.agentId
          && (
            batch.status === BATCH_STATUS.ACKED
            || (batch.status === BATCH_STATUS.NOTIFIED && isBatchRead(batch.batchId))
          )
        ))) {
          routing = { ...routing, now: false };
        }

        const nowMs = Date.parse(now) || Date.now();
        const isBatchExpired = candidate => {
          if (!Number.isFinite(mergeMaxAgeMs)) return false;
          const refTs = Date.parse(candidate.frozenAt ?? candidate.updatedAt ?? '');
          if (!Number.isFinite(refTs)) return false;
          return mergeMaxAgeMs <= 0 ? (nowMs - refTs) >= 0 : (nowMs - refTs) > mergeMaxAgeMs;
        };

        // 若同一目标会话已有尚未被 Agent 读走且未 ack、未超龄的 notified 批次（且宿主已受理回执），
        // 在确认目标会话仍存活后合并进该排队批次且不重复唤醒。直发模式（orca-direct）不能合并进已发批次。
        const rawMergeCandidate = isDirect ? null : (() => {
          for (let idx = synced.batches.length - 1; idx >= 0; idx -= 1) {
            const candidate = synced.batches[idx];
            if (!candidate || candidate.status !== BATCH_STATUS.NOTIFIED) continue;
            if (!candidate.hasHostReceipt) continue;
            if (candidate.agentId !== routing.agentId) continue;
            if ((candidate.dispatchOptions?.host ?? adapter.defaultHost) !== routing.host) continue;
            if ((candidate.dispatchOptions?.environment ?? null) !== (routing.environment ?? null)) continue;
            if (body.serviceId && candidate.serviceId && candidate.serviceId !== body.serviceId) continue;
            if (isBatchRead(candidate.batchId)) continue;
            if (isBatchExpired(candidate)) continue;
            const receipt = latestDeliveries?.[candidate.batchId] ?? null;
            if (profileDir && adapter.hasTargetAddress(routing)) {
              if (!adapter.matchesDeliveryReceipt(receipt, routing)) continue;
              if (['acked', 'done', 'superseded'].includes(receipt.state)) continue;
            }
            return candidate;
          }
          return null;
        })();

        let mergeCandidate = rawMergeCandidate;
        const pendingNotifiedBatches = synced.batches.filter(b => (
          b.agentId === routing.agentId && b.status === BATCH_STATUS.NOTIFIED && b.hasHostReceipt
        ));
        const targetCacheKey = adapter.getTargetCacheKey(routing);
        const needsPreflight = Boolean((mergeCandidate || pendingNotifiedBatches.length > 0) && adapter.canInspectTarget && targetCacheKey);
        if (needsPreflight && !preflightCache.has(targetCacheKey)) {
          needsPreflightRouting = routing;
          return current;
        }
        const preflight = needsPreflight ? (preflightCache.get(targetCacheKey) ?? null) : null;
        if (mergeCandidate && preflight && !preflight.ok) {
          mergeCandidate = null;
        }
        const hasAckedBatch = synced.batches.some(b => b.agentId === routing.agentId && b.status === BATCH_STATUS.ACKED);
        const agentIsIdle = !hasAckedBatch && isAgentIdleFromPreflight(preflight);
        const { shouldSendIdleReminder } = computeReminderThrottleState({
          pendingNotifiedBatches,
          agentIsIdle,
          nowMs,
          reminderThrottleMs,
        });

        if (mergeCandidate) {
          const nextSnapById = new Map(deliverable.map(item => [item.id, makeFrozenSnapshotItem(item, noteById)]));
          const seenMerged = new Set();
          const nextFrozenItems = (mergeCandidate.frozenItems ?? []).map(fi => {
            if (nextSnapById.has(fi.id)) {
              seenMerged.add(fi.id);
              return nextSnapById.get(fi.id);
            }
            return fi;
          });
          for (const [id, snap] of nextSnapById.entries()) {
            if (!seenMerged.has(id)) nextFrozenItems.push(snap);
          }
          const mergedSceneIds = Array.from(new Set(nextFrozenItems.map(fi => fi.sceneId)));
          const mergedPayloadHash = hashDeliveryPayload({
            projectId,
            agentId: routing.agentId,
            frozenItems: nextFrozenItems,
          });
          const mergedTurnId = mergeCandidate.turnId || allocateBatchTurnId(mergeCandidate.batchId);
          const mergedBatch = {
            ...mergeCandidate,
            turnId: mergedTurnId,
            sceneIds: mergedSceneIds,
            payloadHash: mergedPayloadHash,
            frozenItems: nextFrozenItems,
            ...(shouldSendIdleReminder ? { lastReminderAt: now } : {}),
            updatedAt: now,
          };
          const targetIds = new Set(deliverable.map(item => item.id));
          mergedResult = { batch: mergedBatch, annotations, sendIdleReminder: shouldSendIdleReminder };
          return {
            ...synced,
            items: synced.items.map(item => (
              targetIds.has(item.id)
                ? {
                    ...item,
                    status: CHANGE_STATUS.NOTIFIED,
                    activeBatchId: mergedBatch.batchId,
                    pendingDeliveredRevision: item.revision ?? 1,
                    hasUnverifiedFollowUp: false,
                    updatedAt: now,
                  }
                : item
            )),
            batches: synced.batches.map(b => (b.batchId === mergedBatch.batchId ? mergedBatch : b)),
          };
        }

        const frozenItems = deliverable.map(item => makeFrozenSnapshotItem(item, noteById));
        const payloadHash = hashDeliveryPayload({
          projectId,
          agentId: routing.agentId,
          frozenItems,
        });
        const hasActiveDirect = Boolean(isDirect && routing.sessionId && directReservedSessionId !== routing.sessionId && (
          directManager.hasActiveForSession(routing.sessionId)
          || !(directManager.reserveSession?.(routing.sessionId, batchId) && (directReservedSessionId = routing.sessionId))
        ));
        const queueOnly = isDirect
          ? hasActiveDirect
          : (pendingNotifiedBatches.length > 0 && !shouldSendIdleReminder && (!preflight || preflight.ok));
        directQueued = Boolean(isDirect && hasActiveDirect);
        isReminderSend = !isDirect && shouldSendIdleReminder && pendingNotifiedBatches.length > 0;
        const reminderItems = isReminderSend
          ? [...pendingNotifiedBatches.flatMap(b => b.frozenItems ?? []), ...frozenItems]
          : frozenItems;
        const cropPathById = (queueOnly && !directQueued) ? null : await resolveCropPathsForItems(reminderItems, { media });
        messageText = (queueOnly && !directQueued)
          ? ''
          : formatWakeupBatchMessage({
              projectName: profile?.name ?? null,
              frozenItems: reminderItems,
              sharedGuidances: reminderItems.map(buildSharedStyleGuidance).filter(Boolean),
              isReminder: isReminderSend,
              protocolSent: usedProtocolSent,
              connectionMode: isDirect ? 'orca-direct' : 'mcp',
              skills: body.skills,
              preferredMcps: body.preferredMcps,
              cropPathById,
            });
        textHash = hashDeliveryText(messageText);

        const targetIds = new Set(deliverable.map(item => item.id));
        const sceneIds = Array.from(new Set(deliverable.map(item => item.sceneId)));
        const leaseExpiresAt = queueOnly ? null : new Date((Date.parse(now) || Date.now()) + leaseMs).toISOString();
        const batchTurnId = allocateBatchTurnId(batchId);
        preparedBatch = {
          batchId,
          turnId: batchTurnId,
          projectId,
          agentId: routing.agentId,
          agentLabel: routing.agentLabel,
          serviceId: body.serviceId ?? deliverable[0]?.serviceId ?? null,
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
          ownerPid: queueOnly ? null : process.pid,
          leaseExpiresAt,
          errorReason: null,
          errorMessage: null,
          hasHostReceipt: queueOnly && !directQueued,
          ...(queueOnly ? {} : { lastReminderAt: now }),
          frozenAt: now,
          sendingAt: null,
          supersededAt: null,
          updatedAt: now,
          ackedAt: null,
          reportedAt: null,
          frozenItems,
        };
        if (queueOnly) {
          queuedResult = { batch: preparedBatch, annotations };
        }

        return {
          ...synced,
          items: synced.items.map(item => (
            targetIds.has(item.id)
              ? {
                  ...item,
                  status: CHANGE_STATUS.NOTIFIED,
                  activeBatchId: batchId,
                  pendingDeliveredRevision: item.revision ?? 1,
                  hasUnverifiedFollowUp: false,
                  updatedAt: now,
                }
              : item
          )),
          batches: [...synced.batches, preparedBatch],
        };
      },
    });
        if (!needsPreflightRouting || attempt === 1) break;
        await getCachedPreflight(adapter, needsPreflightRouting, preflightCache, sanitizeOrcaErrorMessage);
      }
    } catch (error) {
      if (directReservedSessionId) {
        directManager.releaseReservation?.(directReservedSessionId, batchId);
      }
      throw error;
    }

    await persistInitialRunningTurn({ projectDir: projectReal, profileDir, projectId, batch: (mergedResult ?? queuedResult)?.batch ?? preparedBatch, routing, now });

    if (mergedResult || queuedResult) {
      if (directReservedSessionId) {
        directManager.releaseReservation?.(directReservedSessionId, batchId);
      }
      activeInFlightDeliveries.delete(batchId);
      const targetBatch = (mergedResult ?? queuedResult).batch;
      const targetAnnotations = (mergedResult ?? queuedResult).annotations;
      let wakeupSkipped = true;
      if (mergedResult?.sendIdleReminder && adapter.canSend) {
        const allQueuedItems = (lockResult.data.batches ?? [])
          .filter(b => b.agentId === routing.agentId && b.status === BATCH_STATUS.NOTIFIED && b.hasHostReceipt)
          .flatMap(b => b.frozenItems ?? []);
        const reminderItems = allQueuedItems.length ? allQueuedItems : (targetBatch.frozenItems ?? []);
        const reminderText = formatWakeupBatchMessage({
          projectName: profile?.name ?? null,
          frozenItems: reminderItems,
          sharedGuidances: reminderItems.map(buildSharedStyleGuidance).filter(Boolean),
          isReminder: true,
          protocolSent: usedProtocolSent,
          connectionMode: routing.connectionMode === 'orca-direct' ? 'orca-direct' : 'mcp',
        });
        const sent = await adapter.sendToTarget(routing, { text: reminderText, retryRequestId: null }).catch(() => null);
        if (sent?.ok) {
          wakeupSkipped = false;
          if (routing.connectionMode !== 'orca-direct' && !usedProtocolSent && routing.sessionId) {
            await markSessionProtocolSent({ projectDir: projectReal, profileDir, projectId, sessionId: routing.sessionId, now }).catch(() => {});
          }
        }
      }
      if (directQueued) {
        enqueueQueuedDirectDelivery({
          directManager,
          projectReal,
          profileDir,
          projectId,
          changesFile,
          annotationsFile,
          batchId: targetBatch.batchId,
          routing,
          messageText,
          textHash,
          payloadHash: targetBatch.payloadHash,
          caller,
          adapter,
          onMutated,
          presenceHub,
          onDirectSettled,
          hasActiveSseClients,
          onObserverUpdate,
          onSessionReplaced,
          sceneGroupId: routing.groupId ?? null,
          retryAtomicChanges,
          readOptionalDoc,
          syncCommentResolutions,
          restoreItemFromNotSentBatch,
          readDeliveryReceipt,
          saveDeliveryReceipt,
          onFenced: () => clearSessionProtocolSent({ projectDir: projectReal, profileDir, projectId, sessionId: routing.sessionId }).catch(() => {}),
        });
      }
      const existingReceipt = deliveries?.[targetBatch.batchId]
        ?? await readDeliveryReceipt({ projectDir: projectReal, profileDir, batchId: targetBatch.batchId }).catch(() => null);
      if (existingReceipt || queuedResult) {
        await saveDeliveryReceipt({
          projectDir: projectReal, profileDir, projectId,
          receipt: {
            ...(existingReceipt ?? { batchId: targetBatch.batchId, caller, ...adapter.buildReceiptTarget(routing), sceneGroupId: routing.groupId ?? null, agentId: routing.agentId ?? null, itemId: targetBatch.frozenItems?.[0]?.id ?? null, requestId: null, state: 'notified', createdAt: now }),
            turnId: targetBatch.turnId ?? existingReceipt?.turnId ?? null, payloadHash: targetBatch.payloadHash, updatedAt: now,
          },
        }).catch(() => {});
      }
      const hydratedItems = hydrateItemsForView(lockResult.data, targetAnnotations, { connectedAgents });
      const updatedDeliveries = await readAllDeliveryReceipts({ projectDir: projectReal, profileDir }).catch(() => deliveries);
      const boardOwners = derivePersistedBoardOwners({ doc: lockResult.data, deliveries: updatedDeliveries, hostAdapter });
      if (!directQueued) {
        applyNotifiedBatchPresence({
          presenceHub,
          doc: lockResult.data,
          batch: targetBatch,
          connectedAgents,
        });
      }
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

    return executeHostDeliveryAndSettle({
      projectReal,
      profileDir,
      projectId,
      changesFile,
      annotationsFile,
      hasComments: preparedBatch.frozenItems.some(item => item.kind === 'comment'),
      batchId: preparedBatch.batchId,
      turnId: preparedBatch.turnId,
      routing,
      messageText,
      textHash,
      payloadHash: preparedBatch.payloadHash,
      caller,
      retryRequestId: null,
      runPreflight: true,
      hostAdapter,
      existingReceipt: { createdAt: preparedBatch.frozenAt },
      serverInstanceId,
      leaseMs,
      replayMode: false,
      precomputedPreflight: (() => {
        const targetCacheKey = adapter.getTargetCacheKey(routing);
        return targetCacheKey ? (preflightCache.get(targetCacheKey) ?? null) : null;
      })(),
      connectedAgents,
      presenceHub,
      onMutated,
      onDirectSettled,
      hasActiveSseClients,
      onObserverUpdate,
      onSessionReplaced,
      media,
      allowSilentResume,
      directManager,
      protocolSent: usedProtocolSent,
      projectName: profile?.name ?? null,
      frozenItems: preparedBatch.frozenItems,
      sharedGuidances: preparedBatch.frozenItems.map(buildSharedStyleGuidance).filter(Boolean),
      isReminder: isReminderSend,
      now,
    });
  }

  const { retryBatchDelivery, supersedeUnconfirmedBatch } = createChangesDeliveryRetry({
    ...deps,
    DEFAULT_INFLIGHT_LEASE_MS,
    assertHostAdapterSupported,
    executeHostDeliveryAndSettle,
    notifyChanges,
  });

  const resumePendingDirectWaits = async ({ projectDir, profileDir, hostAdapter = createDefaultHostAdapter(), directManager = defaultOrcaDirectManager, onMutated = null, presenceHub = null, onDirectSettled = null, hasActiveSseClients = null, onObserverUpdate = null, onSessionReplaced = null } = {}) => {
    if (!projectDir || !profileDir || !directManager) return { resumedBatchIds: [] };
    const { projectReal, projectId, changesFile, annotationsFile } = await assertSafeProjectDir(projectDir);
    return resumePendingDirectWaitsForProject({
      projectReal, profileDir, projectId, changesFile, annotationsFile, adapter: resolveHostAdapter(hostAdapter), directManager, onMutated, presenceHub, onDirectSettled, hasActiveSseClients, onObserverUpdate, onSessionReplaced,
      readOptionalDoc, readAllDeliveryReceipts, retryAtomicChanges, syncCommentResolutions, restoreItemFromNotSentBatch, readDeliveryReceipt, saveDeliveryReceipt,
      onFencedForSession: sessionId => clearSessionProtocolSent({ projectDir: projectReal, profileDir, projectId, sessionId }).catch(() => {}),
    });
  };
  return { assertHostAdapterSupported, resolveDispatchRouting, executeHostDeliveryAndSettle, notifyChanges, retryBatchDelivery, supersedeUnconfirmedBatch, resumePendingDirectWaits };
}
