// @ts-check
import { randomUUID } from 'node:crypto';
import { formatErrorMessage } from '@miyoo/schema/errors';
import {
  clearSessionProtocolSent,
  hasSessionProtocolSent,
  markSessionProtocolSent,
  pruneOrphanGroupBindings,
  readAgentSessions,
} from '../agents-host/agent-sessions.mjs';
import {
  createBotCheckpoint,
  DEFAULT_BOT_MCP_SERVER_NAME,
  ensureBotToolsOnce,
  hasBotProtocolSent,
  markBotProtocolSent,
  readBotLifecycleState,
} from '../agents-host/bot-lifecycle.mjs';
import { attachBotProjectContext } from '../agents-host/bot-session-leases.mjs';
import {
  buildBotTargetInfo,
  buildMergedBatchTransition,
  buildPreparedBatchTransition,
  buildQueuedOrMergedResponse,
  evaluateBatchDeliveryPlan,
  filterDeliverableItems,
  resolveEffectiveDeliveryMode,
  validateNotifyRequestBody,
} from './changes-delivery-planner.mjs';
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
} from '../agents-host/host-wakeup.mjs';
import {
  aggregateSplitNotifyResults,
  defaultOrcaDirectManager,
  enqueueQueuedDirectDelivery,
  resumePendingDirectWaitsForProject,
} from '../agents-host/orca-direct.mjs';
import { redactHeadersAndSecrets } from '../security-public/public-proxy-policy.mjs';
import { persistInitialRunningTurn } from '../storage/thread-store.mjs';
import {
  formatWakeupBatchMessage,
  getCachedPreflight,
  prefetchQueuedTargetPreflight,
  resolveDispatchPlan,
  resolveDispatchRouting,
} from '../agents-host/wakeup-message.mjs';

/** @param {string} scope @param {unknown} error */
function logDeliveryError(scope, error) {
  console.warn(`[miyoo-changes-delivery] ${scope}: ${redactHeadersAndSecrets(formatErrorMessage(error))}`);
}
/** @template T @param {string} scope @param {T} fallback @returns {(error: unknown) => T} */
const catchDelivery = (scope, fallback) => error => { logDeliveryError(scope, error); return fallback; };

const readAgentSessionsDynamic = /** @type {(args: Record<string, any>) => Promise<any>} */ (readAgentSessions);
const readBotLifecycleDynamic = /** @type {(args: Record<string, any>) => Promise<any>} */ (readBotLifecycleState);
const markBotProtocolSentDynamic = /** @type {(args: Record<string, any>) => Promise<any>} */ (markBotProtocolSent);
const ensureBotToolsOnceDynamic = /** @type {(args: Record<string, any>) => Promise<any>} */ (ensureBotToolsOnce);
const createBotCheckpointDynamic = /** @type {(args: Record<string, any>) => Promise<any>} */ (createBotCheckpoint);
const formatWakeupDynamic = /** @type {(args: Record<string, any>) => string} */ (formatWakeupBatchMessage);
const enqueueDirectDynamic = /** @type {(args: Record<string, any>) => any} */ (enqueueQueuedDirectDelivery);
const resolveDispatchPlanDynamic = /** @type {(args: Record<string, any>) => any} */ (resolveDispatchPlan);
const prefetchTargetPreflightDynamic = /** @type {(args: Record<string, any>) => Promise<any>} */ (prefetchQueuedTargetPreflight);

export const DEFAULT_INFLIGHT_LEASE_MS = 30000;
export const DEFAULT_MERGE_MAX_AGE_MS = 10 * 60 * 1000;
export const DEFAULT_REMINDER_THROTTLE_MS = 60 * 1000;
export { resolveDispatchRouting };

/** @param {Record<string, any>} opts */
function resolveNotifyRoutingWithMode({ body, profile, projectReal = null, projectId, deliverable, canvas, agentSessions, availableBots, connectedAgents, synced, latestDeliveries, hostAdapter, derivePersistedBoardOwners, reject }) {
  const explicitDeliveryMode = (body.deliveryMode === 'steer' || body.deliveryMode === 'enqueue') ? body.deliveryMode : null;
  const targetAgentId = typeof body.targetAgentId === 'string' && body.targetAgentId.trim() ? body.targetAgentId.trim() : null;
  const targetBotId = typeof body.targetBotId === 'string' && body.targetBotId.trim() ? body.targetBotId.trim() : null;
  const initialRouting = resolveDispatchRouting({
    profile, projectId, items: deliverable, canvas, agentSessions, availableBots, serviceId: body.serviceId ?? null,
    targetAgentId, targetBotId, mode: explicitDeliveryMode ?? 'enqueue', connectedAgents,
    boardOwners: derivePersistedBoardOwners({ doc: synced, deliveries: latestDeliveries, hostAdapter }), hostAdapter,
  });
  if (!initialRouting.ok) reject(422, initialRouting.reason.toUpperCase(), initialRouting.message, { reason: initialRouting.reason, deliveryState: 'failed_not_sent' });
  const { mode: effectiveMode, explicit } = resolveEffectiveDeliveryMode({ explicitDeliveryMode, deliverable, batches: synced.batches, routing: initialRouting, availableBots });
  const effectiveNow = explicit ? (effectiveMode === 'steer') : (effectiveMode === 'steer' || Boolean(initialRouting.now));
  return attachBotProjectContext({ ...initialRouting, mode: effectiveMode, now: effectiveNow }, {
    projectDir: projectReal,
    projectName: profile?.name ?? null,
    agentSessions,
    deliveries: latestDeliveries,
  });
}

/**
 * 构建修改单批次投递、路由、重试与结算能力，依赖由核心状态存储模块注入以避免循环引用。
 * @param {Record<string, any>} deps
 */
export function createChangesDelivery(deps) {
  const {
    CHANGE_STATUS, BATCH_STATUS, sceneIdPattern, projectIdPattern, reject,
    activeInFlightDeliveries, readBatchTimestamps, readBatchKey,
    assertSafeProjectDir, assertProjectMatches, assertNoForbiddenCanvasFields,
    readSafeProfile, readOptionalDoc, ensureCanvasProjectUuid, retryAtomicChanges, lockBatchInFlightMutation,
    reconcileInFlightDoc, syncDocumentWithAnnotations, syncCommentResolutions,
    selectDeliverableItems, makeFrozenSnapshotItem, restoreItemFromNotSentBatch,
    hydrateItemsForView, summarizeView, buildSharedStyleGuidance, derivePersistedBoardOwners,
  } = deps;

  const {
    assertHostAdapterSupported,
    applyNotifiedBatchPresence,
    executeHostDeliveryAndSettle,
  } = createHostDeliverySettler({ ...deps, DEFAULT_INFLIGHT_LEASE_MS });

  /**
   * 尝试将多目标通知按路由分组拆分为独立批次，无需拆分时返回 null。
   * @param {Record<string, any>} ctx
   * @returns {Promise<any>}
   */
  async function trySplitMultiTargetNotify(ctx) {
    const {
      projectReal, profileDir, projectId, changesFile, annotationsFile, preCanvasRes,
      body, profile, agentSessions, availableBots, deliveries, connectedAgents, hostAdapter,
      serverInstanceId, now, caller, leaseMs, mergeMaxAgeMs, reminderThrottleMs,
      presenceHub, onMutated, onDirectSettled, hasActiveSseClients, onObserverUpdate,
      onSessionReplaced, media, directManager, miyooHomeDir,
    } = ctx;
    const [preChangesRes, preAnnotationsRes] = await Promise.all([
      readOptionalDoc(changesFile),
      readOptionalDoc(annotationsFile),
    ]);
    const preBaseDoc = preChangesRes?.data ?? (preAnnotationsRes?.data ? { schema: 'miyoo/0', projectId, items: [], batches: [] } : null);
    if (!preBaseDoc) return null;
    const preRecovered = reconcileInFlightDoc(preBaseDoc, { serverInstanceId, now }).doc;
    const preSynced = syncDocumentWithAnnotations(preRecovered, {
      projectId, canvas: preCanvasRes?.data ?? null, annotations: preAnnotationsRes?.data ?? null, now,
    });
    const preDeliverable = filterDeliverableItems(selectDeliverableItems(preSynced.items), body);
    if (preDeliverable.length <= 1) return null;
    const plan = resolveDispatchPlanDynamic({
      profile, projectId, items: preDeliverable, canvas: preCanvasRes?.data ?? null,
      agentSessions, availableBots, serviceId: body.serviceId ?? null, targetAgentId: null,
      connectedAgents, boardOwners: derivePersistedBoardOwners({ doc: preSynced, deliveries, hostAdapter }), hostAdapter,
    });
    if (!plan.ok || plan.groups.length <= 1) return null;
    /** @type {any[]} */
    const splitResults = [];
    for (const group of plan.groups) {
      splitResults.push(await notifyChanges({
        projectDir: projectReal, profileDir,
        body: {
          ...(body.projectId !== undefined ? { projectId: body.projectId } : {}),
          ...(body.serviceId !== undefined ? { serviceId: body.serviceId } : {}),
          ...(body.deliveryMode !== undefined ? { deliveryMode: body.deliveryMode } : {}),
          itemIds: group.items.map((/** @type {any} */ i) => i.id),
        },
        hostAdapter, caller, serverInstanceId, leaseMs, mergeMaxAgeMs, reminderThrottleMs, now,
        connectedAgents, presenceHub, onMutated, onDirectSettled, hasActiveSseClients,
        onObserverUpdate, onSessionReplaced, media, directManager, miyooHomeDir,
        _skipSplitCheck: true, _availableBots: availableBots,
      }));
    }
    return aggregateSplitNotifyResults(splitResults, projectId);
  }

  /**
   * 处理合并或排队分支的副作用（释放直发占位、发送空闲提醒、入队直发、更新回执与在线态）。
   * @param {Record<string, any>} ctx
   * @returns {Promise<any>}
   */
  async function finalizeQueuedOrMerged(ctx) {
    const {
      projectReal, profileDir, projectId, changesFile, annotationsFile, profile,
      adapter, hostAdapter, caller, deliveries, lockResult, batchId, directManager,
      directReservedSessionId, connectedAgents, presenceHub, onMutated, onDirectSettled,
      hasActiveSseClients, onObserverUpdate, onSessionReplaced, now,
    } = ctx;
    const { mergedResult, queuedResult, routing, messageText, textHash, directQueued, usedProtocolSent } = lockResult.decision;
    if (directReservedSessionId) directManager.releaseReservation?.(directReservedSessionId, batchId);
    activeInFlightDeliveries.delete(batchId);
    const targetBatch = (mergedResult ?? queuedResult).batch;
    const targetAnnotations = (mergedResult ?? queuedResult).annotations;
    let wakeupSkipped = true;

    if (mergedResult?.sendIdleReminder && adapter.canSend) {
      const allQueuedItems = (lockResult.data.batches ?? [])
        .filter((/** @type {any} */ b) => b.agentId === routing.agentId && b.status === BATCH_STATUS.NOTIFIED && b.hasHostReceipt)
        .flatMap((/** @type {any} */ b) => b.frozenItems ?? []);
      const reminderItems = allQueuedItems.length ? allQueuedItems : (targetBatch.frozenItems ?? []);
      const isReminderBot = routing.kind === 'bot';
      const reminderText = formatWakeupDynamic({
        projectName: profile?.name ?? null, batchId: targetBatch.batchId, frozenItems: reminderItems,
        sharedGuidances: reminderItems.map(buildSharedStyleGuidance).filter(Boolean),
        isReminder: true, protocolSent: usedProtocolSent,
        connectionMode: routing.connectionMode === 'orca-direct' ? 'orca-direct' : 'mcp',
        isBotTarget: isReminderBot, bot: isReminderBot ? buildBotTargetInfo(routing) : null, hostAdapter,
      });
      const sent = await adapter.sendToTarget(routing, { text: reminderText, retryRequestId: null })
        .catch((/** @type {unknown} */ error) => { logDeliveryError('notifyChanges-sendIdleReminder', error); return null; });
      if (sent?.ok) {
        wakeupSkipped = false;
        if (isReminderBot && !usedProtocolSent) {
          await markBotProtocolSentDynamic({ projectDir: projectReal, profileDir, projectId, bot: routing })
            .catch((/** @type {unknown} */ error) => logDeliveryError('notifyChanges-markBotProtocolSent', error));
        } else if (routing.connectionMode !== 'orca-direct' && !usedProtocolSent && routing.sessionId) {
          await markSessionProtocolSent({ projectDir: projectReal, profileDir, projectId, sessionId: routing.sessionId, now })
            .catch((/** @type {unknown} */ error) => logDeliveryError('notifyChanges-markSessionProtocolSent', error));
        }
      }
    }

    if (directQueued) {
      enqueueDirectDynamic({
        directManager, projectReal, profileDir, projectId, changesFile, annotationsFile,
        batchId: targetBatch.batchId, routing, messageText, textHash, payloadHash: targetBatch.payloadHash,
        caller, adapter, onMutated, presenceHub, onDirectSettled, hasActiveSseClients, onObserverUpdate, onSessionReplaced,
        sceneGroupId: routing.groupId ?? null,
        retryAtomicChanges, readOptionalDoc, syncCommentResolutions, restoreItemFromNotSentBatch, readDeliveryReceipt, saveDeliveryReceipt,
        onFenced: () => clearSessionProtocolSent({ projectDir: projectReal, profileDir, projectId, sessionId: routing.sessionId })
          .catch((/** @type {unknown} */ error) => logDeliveryError('notifyChanges-clearSessionProtocolSent', error)),
      });
    }

    const existingReceipt = deliveries?.[targetBatch.batchId]
      ?? await readDeliveryReceipt({ projectDir: projectReal, profileDir, batchId: targetBatch.batchId })
        .catch((/** @type {unknown} */ error) => { logDeliveryError('notifyChanges-readReceipt', error); return null; });
    if (existingReceipt || queuedResult) {
      await saveDeliveryReceipt({
        projectDir: projectReal, profileDir, projectId,
        receipt: {
          ...(existingReceipt ?? { batchId: targetBatch.batchId, caller, ...adapter.buildReceiptTarget(routing), sceneGroupId: routing.groupId ?? null, agentId: routing.agentId ?? null, itemId: targetBatch.frozenItems?.[0]?.id ?? null, requestId: null, state: 'notified', createdAt: now }),
          turnId: targetBatch.turnId ?? existingReceipt?.turnId ?? null, payloadHash: targetBatch.payloadHash, updatedAt: now,
        },
      }).catch((/** @type {unknown} */ error) => logDeliveryError('notifyChanges-saveReceipt', error));
    }

    const hydratedItems = hydrateItemsForView(lockResult.data, targetAnnotations, { connectedAgents });
    const updatedDeliveries = await readAllDeliveryReceipts({ projectDir: projectReal, profileDir })
      .catch((/** @type {unknown} */ error) => { logDeliveryError('notifyChanges-updatedDeliveries', error); return deliveries; });
    const boardOwners = derivePersistedBoardOwners({ doc: lockResult.data, deliveries: updatedDeliveries, hostAdapter });
    if (!directQueued) {
      applyNotifiedBatchPresence({ presenceHub, doc: lockResult.data, batch: targetBatch, connectedAgents });
    }
    return buildQueuedOrMergedResponse({
      projectId, routing, targetBatch, lockResult, hydratedItems, boardOwners,
      mergedResult, directQueued, wakeupSkipped, summarizeView,
    });
  }

  /**
   * 冻结并投递修改单通知批次（支持多目标拆分、合并队列、空闲提醒与直发排队）。
   * @param {Record<string, any>} [options]
   * @returns {Promise<any>}
   */
  async function notifyChanges({
    projectDir, profileDir, body = {}, hostAdapter = createDefaultHostAdapter(),
    caller = 'miyoo-server', serverInstanceId = null, leaseMs = DEFAULT_INFLIGHT_LEASE_MS,
    mergeMaxAgeMs = DEFAULT_MERGE_MAX_AGE_MS, reminderThrottleMs = DEFAULT_REMINDER_THROTTLE_MS,
    now = new Date().toISOString(), connectedAgents = [], presenceHub = null,
    onMutated = null, onDirectSettled = null, hasActiveSseClients = null,
    onObserverUpdate = null, onSessionReplaced = null, media = null,
    allowSilentResume = true, directManager = defaultOrcaDirectManager, miyooHomeDir = null,
    _skipSplitCheck = false, _availableBots = undefined,
  } = {}) {
    validateNotifyRequestBody(body, { assertNoForbiddenCanvasFields, projectIdPattern, sceneIdPattern, reject });
    const { projectReal, projectId, projectUuid: initialProjectUuid, changesFile, annotationsFile, canvasFile } = await assertSafeProjectDir(projectDir); assertProjectMatches(body.projectId, projectId);
    if (!initialProjectUuid && typeof ensureCanvasProjectUuid === 'function') await ensureCanvasProjectUuid({ projectReal, canvasFile, profileDir, miyooHomeDir });
    const [profile, deliveries, preCanvasRes] = await Promise.all([
      readSafeProfile({ projectReal, profileDir, projectId }),
      readAllDeliveryReceipts({ projectDir: projectReal, profileDir }).catch(catchDelivery('notifyChanges-readAllReceipts', {})),
      readOptionalDoc(canvasFile),
    ]);
    if (profileDir && preCanvasRes?.data) {
      await pruneOrphanGroupBindings({ projectDir: projectReal, profileDir, projectId, canvas: preCanvasRes.data })
        .catch(catchDelivery('notifyChanges-pruneOrphanGroupBindings', undefined));
    }
    const agentSessions = profileDir
      ? await readAgentSessionsDynamic({ projectDir: projectReal, profileDir, projectId }).catch(catchDelivery('notifyChanges-readAgentSessions', null))
      : null;
    const botLifecycleState = profileDir
      ? await readBotLifecycleDynamic({ projectDir: projectReal, profileDir, projectId }).catch(catchDelivery('notifyChanges-readBotLifecycleState', null))
      : null;
    const adapter = /** @type {any} */ (resolveHostAdapter(hostAdapter));
    const availableBots = _availableBots !== undefined
      ? _availableBots
      : (adapter.canListBots && adapter.canSendToBot
          ? await adapter.listBots({ force: false })
              .then((/** @type {any} */ r) => (r?.ok && Array.isArray(r.bots) ? r.bots : null))
              .catch(catchDelivery('notifyChanges-listBots', null))
          : null);

    if (!_skipSplitCheck
      && !(typeof body.targetAgentId === 'string' && body.targetAgentId.trim())
      && !(typeof body.targetBotId === 'string' && body.targetBotId.trim())) {
      const splitResult = await trySplitMultiTargetNotify({
        projectReal, profileDir, projectId, changesFile, annotationsFile, preCanvasRes,
        body, profile, agentSessions, availableBots, deliveries, connectedAgents, hostAdapter,
        serverInstanceId, now, caller, leaseMs, mergeMaxAgeMs, reminderThrottleMs,
        presenceHub, onMutated, onDirectSettled, hasActiveSseClients, onObserverUpdate,
        onSessionReplaced, media, directManager, miyooHomeDir,
      });
      if (splitResult) return splitResult;
    }

    const batchId = `batch-${randomUUID().slice(0, 12)}`;
    const preflightCache = new Map();
    await prefetchTargetPreflightDynamic({
      adapter, changesFile, annotationsFile, canvasFile, projectId, profile, agentSessions, availableBots,
      deliveries, body, connectedAgents, hostAdapter, serverInstanceId, now, preflightCache,
      readOptionalDoc, reconcileInFlightDoc, syncDocumentWithAnnotations, selectDeliverableItems,
      resolveDispatchRouting: (/** @type {Record<string, any>} */ params) => attachBotProjectContext(resolveDispatchRouting(params), { projectDir: projectReal, projectName: profile?.name ?? null, agentSessions, deliveries }),
      derivePersistedBoardOwners, sanitizeError: sanitizeOrcaErrorMessage,
    });

    /** @type {any} */
    let lockResult = null;
    /** @type {string | null} */
    let directReservedSessionId = null;
    try {
      for (let attempt = 0; attempt < 2; attempt += 1) {
        lockResult = await lockBatchInFlightMutation({
          changesFile, annotationsFile, projectId, batchId, pure: true,
          mutator: async (/** @type {any} */ current) => {
            const [annotationsRes, canvasRes, latestDeliveries] = await Promise.all([
              readOptionalDoc(annotationsFile),
              readOptionalDoc(canvasFile),
              profileDir
                ? readAllDeliveryReceipts({ projectDir: projectReal, profileDir }).catch((/** @type {unknown} */ error) => {
                    logDeliveryError('notifyChanges-latestReceipts', error);
                    return deliveries;
                  })
                : Promise.resolve(deliveries),
            ]);
            const canvas = canvasRes?.data ?? null;
            const annotations = annotationsRes?.data ?? null;
            const noteById = new Map((annotations?.items ?? []).map((/** @type {any} */ note) => [note.id, note]));
            const recovered = reconcileInFlightDoc(current, { serverInstanceId, now }).doc;
            const synced = syncDocumentWithAnnotations(recovered, { projectId, canvas, annotations, now });

            if (synced.batches.some((/** @type {any} */ batch) => batch.status === BATCH_STATUS.PREPARING || batch.status === BATCH_STATUS.SENDING)) {
              reject(409, 'IN_FLIGHT', '已有通知请求正在发送中，请勿重复点击');
            }
            const deliverable = filterDeliverableItems(selectDeliverableItems(synced.items), body);
            if (!deliverable.length) {
              const pendingUnconfirmed = synced.batches.find((/** @type {any} */ batch) => batch.status === BATCH_STATUS.UNCONFIRMED);
              if (pendingUnconfirmed) {
                reject(409, 'UNCONFIRMED_BATCH_PENDING', '上一批消息暂未收到确认回执，请先重新确认或放弃重发后再通知', { batchId: pendingUnconfirmed.batchId });
              }
              reject(422, 'EMPTY_DELIVERY', '当前没有需要通知的新增修改或新补评');
            }

            const baseRouting = resolveNotifyRoutingWithMode({
              body, profile, projectReal, projectId, deliverable, canvas, agentSessions, availableBots,
              connectedAgents, synced, latestDeliveries, hostAdapter, derivePersistedBoardOwners, reject,
            });
            assertHostAdapterSupported(baseRouting, hostAdapter);
            const isDirect = baseRouting.connectionMode === 'orca-direct';
            const isBotTarget = baseRouting.kind === 'bot';
            const isSteerMode = baseRouting.mode === 'steer';
            const usedProtocolSent = isBotTarget
              ? hasBotProtocolSent(botLifecycleState, baseRouting)
              : hasSessionProtocolSent(agentSessions, baseRouting.sessionId);
            const plan = evaluateBatchDeliveryPlan({
              synced, routing: baseRouting, adapter, isDirect, serviceId: body.serviceId, profileDir,
              latestDeliveries, projectId, readBatchTimestamps, readBatchKey, preflightCache,
              nowMs: Date.parse(now) || Date.now(), mergeMaxAgeMs, reminderThrottleMs, BATCH_STATUS,
            });
            if (plan.needsPreflightRouting) return { abort: true, decision: { needsPreflightRouting: plan.needsPreflightRouting } };
            const { routing, mergeCandidate, pendingNotifiedBatches, preflight, shouldSendIdleReminder } = plan;
            if (mergeCandidate) {
              return buildMergedBatchTransition({
                synced, mergeCandidate, deliverable, noteById, annotations, projectId, routing,
                usedProtocolSent, shouldSendIdleReminder, now, makeFrozenSnapshotItem, CHANGE_STATUS,
              });
            }

            const frozenItems = deliverable.map((/** @type {any} */ item) => makeFrozenSnapshotItem(item, noteById));
            const payloadHash = hashDeliveryPayload({ projectId, agentId: routing.agentId, frozenItems });
            const hasActiveDirect = Boolean(isDirect && routing.sessionId && directReservedSessionId !== routing.sessionId && (
              directManager.hasActiveForSession(routing.sessionId)
              || !(directManager.reserveSession?.(routing.sessionId, batchId) && (directReservedSessionId = routing.sessionId))
            ));
            const queueOnly = Boolean(isDirect
              ? hasActiveDirect
              : (!isSteerMode && pendingNotifiedBatches.length > 0 && !shouldSendIdleReminder && (!preflight || preflight.ok)));
            const directQueued = Boolean(isDirect && hasActiveDirect);
            const isReminderSend = Boolean(!isDirect && shouldSendIdleReminder && pendingNotifiedBatches.length > 0);
            const reminderItems = isReminderSend
              ? [...pendingNotifiedBatches.flatMap((/** @type {any} */ b) => b.frozenItems ?? []), ...frozenItems]
              : frozenItems;
            const cropPathById = (queueOnly && !directQueued) ? null : await resolveCropPathsForItems(reminderItems, { media });
            const messageText = (queueOnly && !directQueued)
              ? ''
              : formatWakeupDynamic({
                  projectName: profile?.name ?? null, batchId, frozenItems: reminderItems,
                  sharedGuidances: reminderItems.map(buildSharedStyleGuidance).filter(Boolean),
                  isReminder: isReminderSend, protocolSent: usedProtocolSent,
                  connectionMode: isDirect ? 'orca-direct' : 'mcp',
                  skills: body.skills, preferredMcps: body.preferredMcps,
                  isBotTarget, bot: isBotTarget ? buildBotTargetInfo(routing) : null,
                  hostAdapter, cropPathById,
                });
            return buildPreparedBatchTransition({
              synced, deliverable, frozenItems, annotations, batchId, projectId, routing,
              serviceId: body.serviceId, isDirect, queueOnly, directQueued, isReminderSend,
              usedProtocolSent, payloadHash, messageText, textHash: hashDeliveryText(messageText),
              leaseMs, now, serverInstanceId, pid: process.pid, CHANGE_STATUS, BATCH_STATUS,
            });
          },
        });
        const needsPreflightRouting = lockResult.decision?.needsPreflightRouting ?? null;
        if (!needsPreflightRouting || attempt === 1) break;
        await getCachedPreflight(adapter, needsPreflightRouting, preflightCache, sanitizeOrcaErrorMessage);
      }
    } catch (error) {
      if (directReservedSessionId) directManager.releaseReservation?.(directReservedSessionId, batchId);
      throw error;
    }

    const { preparedBatch, mergedResult, queuedResult, routing, messageText, textHash, usedProtocolSent, isReminderSend } = lockResult.decision;
    await persistInitialRunningTurn({ projectDir: projectReal, profileDir, projectId, batch: (mergedResult ?? queuedResult)?.batch ?? preparedBatch, routing, now });
    if (mergedResult || queuedResult) {
      return finalizeQueuedOrMerged({
        projectReal, profileDir, projectId, changesFile, annotationsFile, profile,
        adapter, hostAdapter, caller, deliveries, lockResult, batchId, directManager,
        directReservedSessionId, connectedAgents, presenceHub, onMutated, onDirectSettled,
        hasActiveSseClients, onObserverUpdate, onSessionReplaced, now,
      });
    }

    if (routing?.kind === 'bot') {
      const botInfo = buildBotTargetInfo(routing);
      await ensureBotToolsOnceDynamic({ hostAdapter: adapter, bot: botInfo, serverName: DEFAULT_BOT_MCP_SERVER_NAME, miyooHomeDir })
        .catch((/** @type {unknown} */ error) => logDeliveryError('notifyChanges-ensureBotToolsOnce', error));
      await createBotCheckpointDynamic({ projectDir: projectReal, profileDir, projectId, batchId: preparedBatch.batchId, bot: botInfo, hostAdapter: adapter, now })
        .catch((/** @type {unknown} */ error) => logDeliveryError('notifyChanges-createBotCheckpoint', error));
    }

    const targetCacheKey = adapter.getTargetCacheKey(routing);
    const executeSettleDynamic = /** @type {(args: Record<string, any>) => Promise<any>} */ (executeHostDeliveryAndSettle);
    return executeSettleDynamic({
      projectReal, profileDir, projectId, changesFile, annotationsFile,
      hasComments: preparedBatch.frozenItems.some((/** @type {any} */ item) => item.kind === 'comment'),
      batchId: preparedBatch.batchId, turnId: preparedBatch.turnId, routing, messageText, textHash,
      payloadHash: preparedBatch.payloadHash, caller, retryRequestId: null, runPreflight: true,
      hostAdapter, existingReceipt: { createdAt: preparedBatch.frozenAt }, serverInstanceId, leaseMs,
      replayMode: false, precomputedPreflight: targetCacheKey ? (preflightCache.get(targetCacheKey) ?? null) : null,
      connectedAgents, presenceHub, onMutated, onDirectSettled, hasActiveSseClients, onObserverUpdate,
      onSessionReplaced, media, allowSilentResume, directManager, protocolSent: usedProtocolSent,
      projectName: profile?.name ?? null, frozenItems: preparedBatch.frozenItems,
      sharedGuidances: preparedBatch.frozenItems.map(buildSharedStyleGuidance).filter(Boolean),
      isReminder: isReminderSend, now,
    });
  }

  const { retryBatchDelivery, supersedeUnconfirmedBatch } = createChangesDeliveryRetry({
    ...deps, DEFAULT_INFLIGHT_LEASE_MS, assertHostAdapterSupported, executeHostDeliveryAndSettle, notifyChanges,
  });

  /** @param {Record<string, any>} [options] */
  const resumePendingDirectWaits = async ({ projectDir, profileDir, hostAdapter = createDefaultHostAdapter(), directManager = defaultOrcaDirectManager, onMutated = null, presenceHub = null, onDirectSettled = null, hasActiveSseClients = null, onObserverUpdate = null, onSessionReplaced = null } = {}) => {
    if (!projectDir || !profileDir || !directManager) return { resumedBatchIds: [] };
    const { projectReal, projectId, changesFile, annotationsFile } = await assertSafeProjectDir(projectDir);
    return resumePendingDirectWaitsForProject({
      projectReal, profileDir, projectId, changesFile, annotationsFile, adapter: resolveHostAdapter(hostAdapter), directManager, onMutated, presenceHub, onDirectSettled, hasActiveSseClients, onObserverUpdate, onSessionReplaced,
      readOptionalDoc, readAllDeliveryReceipts, retryAtomicChanges, syncCommentResolutions, restoreItemFromNotSentBatch, readDeliveryReceipt, saveDeliveryReceipt,
      onFencedForSession: (/** @type {string} */ sessionId) => clearSessionProtocolSent({ projectDir: projectReal, profileDir, projectId, sessionId })
        .catch((/** @type {unknown} */ error) => logDeliveryError('resumePendingDirectWaits-clearSessionProtocolSent', error)),
    });
  };

  return { assertHostAdapterSupported, resolveDispatchRouting, executeHostDeliveryAndSettle, notifyChanges, retryBatchDelivery, supersedeUnconfirmedBatch, resumePendingDirectWaits };
}
