import {
  clearSessionProtocolSent,
  markSessionProtocolSent,
} from './agent-sessions.mjs';
import { markBotProtocolSent } from './bot-lifecycle.mjs';
import { confirmedRetryResult } from './changes-delivery-retry.mjs';
import { resolveCropPathsForItems } from './changes-prompt.mjs';
import {
  hashDeliveryText,
  readAllDeliveryReceipts,
  readDeliveryReceipt,
  resolveHostAdapter,
  sanitizeOrcaErrorMessage,
  saveDeliveryReceipt,
} from './host-wakeup.mjs';
import { defaultOrcaDirectManager } from './orca-direct.mjs';
import { applyNotifiedBatchPresenceHelper, sendWithDirectSilentResume } from './orca-direct-queue.mjs';
import {
  allocateBatchTurnId,
  isRecoverableSessionOfflineError,
  settleFailedTurnAndNotify,
} from './thread-store.mjs';
import { formatWakeupBatchMessage } from './wakeup-message.mjs';

export function createHostDeliverySettler(deps) {
  const {
    CHANGE_STATUS,
    BATCH_STATUS,
    DEFAULT_INFLIGHT_LEASE_MS,
    ChangesError,
    reject,
    activeInFlightDeliveries,
    readOptionalDoc,
    retryAtomicChanges,
    withLockedAnnotations,
    syncCommentResolutions,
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
      let directCursorBefore = null;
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
            if (acceptedDuringReplay(batch)) return current;
            requireOwner(batch, replayMode ? BATCH_STATUS.SENDING : BATCH_STATUS.PREPARING);
            const owned = new Map(current.items.filter(item => item.activeBatchId === batchId)
              .map(item => [item.id, item.pendingDeliveredRevision]));
            if (batch.frozenItems.some(item => owned.get(item.id) !== item.revision)) {
              reject(409, 'BATCH_SUPERSEDED', '冻结条目已不属于当前批次，禁止重复派发');
            }
            if (!replayMode) {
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
              if (!hostResult) delivery = sendToHost();
            });
          } catch (error) {
            if (error instanceof ChangesError) throw error;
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
      if (activeRouting.kind === 'bot' && !protocolSent && hostResult?.ok) {
        await markBotProtocolSent({ projectDir: projectReal, profileDir, projectId, bot: activeRouting }).catch(() => {});
      } else if (!isDirect && !protocolSent && hostResult?.ok && activeRouting.sessionId) {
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

  return { assertHostAdapterSupported, applyNotifiedBatchPresence, executeHostDeliveryAndSettle };
}
