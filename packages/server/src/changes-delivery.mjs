import { randomUUID } from 'node:crypto';
import {
  clearSessionProtocolSent,
  hasSessionProtocolSent,
  markSessionProtocolSent,
  pruneOrphanGroupBindings,
  readAgentSessions,
} from './agent-sessions.mjs';
import {
  createBotCheckpoint,
  DEFAULT_BOT_MCP_SERVER_NAME,
  ensureBotToolsOnce,
  hasBotProtocolSent,
  markBotProtocolSent,
  readBotLifecycleState,
} from './bot-lifecycle.mjs';
import { createChangesDeliveryRetry } from './changes-delivery-retry.mjs';
import { createHostDeliverySettler } from './changes-delivery-settle.mjs';
import { resolveCropPathsForItems } from './changes-prompt.mjs';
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
import {
  aggregateSplitNotifyResults,
  defaultOrcaDirectManager,
  enqueueQueuedDirectDelivery,
  resumePendingDirectWaitsForProject,
} from './orca-direct.mjs';
import { allocateBatchTurnId, persistInitialRunningTurn } from './thread-store.mjs';
import {
  computeReminderThrottleState,
  formatWakeupBatchMessage,
  getCachedPreflight,
  isAgentIdleFromPreflight,
  prefetchQueuedTargetPreflight,
  resolveDispatchPlan,
  resolveDispatchRouting,
} from './wakeup-message.mjs';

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
    reject,
    activeInFlightDeliveries,
    readBatchTimestamps,
    readBatchKey,
    assertSafeProjectDir,
    assertProjectMatches,
    assertNoForbiddenCanvasFields,
    readSafeProfile,
    readOptionalDoc,
    retryAtomicChanges,
    lockBatchInFlightMutation,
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

  const {
    assertHostAdapterSupported,
    applyNotifiedBatchPresence,
    executeHostDeliveryAndSettle,
  } = createHostDeliverySettler({
    ...deps,
    DEFAULT_INFLIGHT_LEASE_MS,
  });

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
    miyooHomeDir = null,
    _skipSplitCheck = false,
    _availableBots = undefined,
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
    const agentSessions = profileDir
      ? await readAgentSessions({ projectDir: projectReal, profileDir, projectId }).catch(() => null)
      : null;
    const botLifecycleState = profileDir
      ? await readBotLifecycleState({ projectDir: projectReal, profileDir, projectId }).catch(() => null)
      : null;
    const adapter = resolveHostAdapter(hostAdapter);
    const availableBots = _availableBots !== undefined
      ? _availableBots
      : (adapter.canListBots && adapter.canSendToBot
          ? await adapter.listBots({ force: false }).then(r => (r?.ok && Array.isArray(r.bots) ? r.bots : null)).catch(() => null)
          : null);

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
            availableBots,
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
                miyooHomeDir,
                _skipSplitCheck: true,
                _availableBots: availableBots,
              });
              splitResults.push(subRes);
            }
            return aggregateSplitNotifyResults(splitResults, projectId);
          }
        }
      }
    }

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

    await prefetchQueuedTargetPreflight({
      adapter,
      changesFile,
      annotationsFile,
      canvasFile,
      projectId,
      profile,
      agentSessions,
      availableBots,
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
            if (body.serviceId) deliverable = deliverable.filter(item => item.serviceId === body.serviceId);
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
              availableBots,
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
            const isBotTarget = routing.kind === 'bot';
            usedProtocolSent = isBotTarget
              ? hasBotProtocolSent(botLifecycleState, routing)
              : hasSessionProtocolSent(agentSessions, routing.sessionId);
            directQueued = false;

            const isBatchRead = targetBatchId => (
              Boolean(latestDeliveries?.[targetBatchId]?.readAt)
              || readBatchTimestamps.has(readBatchKey(projectId, targetBatchId))
            );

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
            if (mergeCandidate && preflight && !preflight.ok) mergeCandidate = null;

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
            const botInfo = isBotTarget
              ? { id: routing.botId ?? null, botId: routing.botId ?? null, host: routing.host, name: routing.agentLabel, targetAddress: routing.targetAddress ?? null }
              : null;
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
                  isBotTarget,
                  bot: botInfo,
                  hostAdapter,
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
        const isReminderBot = routing.kind === 'bot';
        const reminderText = formatWakeupBatchMessage({
          projectName: profile?.name ?? null,
          frozenItems: reminderItems,
          sharedGuidances: reminderItems.map(buildSharedStyleGuidance).filter(Boolean),
          isReminder: true,
          protocolSent: usedProtocolSent,
          connectionMode: routing.connectionMode === 'orca-direct' ? 'orca-direct' : 'mcp',
          isBotTarget: isReminderBot,
          bot: isReminderBot ? { id: routing.botId ?? null, botId: routing.botId ?? null, host: routing.host, name: routing.agentLabel, targetAddress: routing.targetAddress ?? null } : null,
          hostAdapter,
        });
        const sent = await adapter.sendToTarget(routing, { text: reminderText, retryRequestId: null }).catch(() => null);
        if (sent?.ok) {
          wakeupSkipped = false;
          if (isReminderBot && !usedProtocolSent) {
            await markBotProtocolSent({ projectDir: projectReal, profileDir, projectId, bot: routing }).catch(() => {});
          } else if (routing.connectionMode !== 'orca-direct' && !usedProtocolSent && routing.sessionId) {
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

    if (routing?.kind === 'bot') {
      const botInfo = {
        id: routing.botId ?? null,
        botId: routing.botId ?? null,
        host: routing.host,
        name: routing.agentLabel,
        targetAddress: routing.targetAddress ?? null,
      };
      await ensureBotToolsOnce({
        hostAdapter: adapter,
        bot: botInfo,
        serverName: DEFAULT_BOT_MCP_SERVER_NAME,
        miyooHomeDir,
      }).catch(() => {});
      await createBotCheckpoint({
        projectDir: projectReal,
        profileDir,
        projectId,
        batchId: preparedBatch.batchId,
        bot: botInfo,
        hostAdapter: adapter,
        now,
      }).catch(() => {});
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
