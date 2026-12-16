import { randomUUID } from 'node:crypto';
import { applyBatchPresence, PRESENCE_MAX_TTL_MS } from './presence.mjs';
import { formatWakeupBatchMessage, getCachedPreflight, isAgentIdleFromPreflight } from './wakeup-message.mjs';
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

function collectAgentTargets(primary, extraList) {
  const set = new Set();
  if (primary) set.add(primary);
  if (Array.isArray(extraList)) {
    for (const value of extraList) {
      if (value) set.add(value);
    }
  }
  return set;
}

function setsIntersect(a, b) {
  for (const value of a) {
    if (b.has(value)) return true;
  }
  return false;
}

export function resolveDispatchRouting({
  profile,
  projectId,
  items = [],
  serviceId = null,
  targetAgentId = null,
  connectedAgents = [],
  boardOwners = null,
  hostAdapter = null,
} = {}) {
  const adapter = resolveHostAdapter(hostAdapter);
  if (targetAgentId) {
    const connected = connectedAgents.find(agent => agent.agentId === targetAgentId);
    if (connected) {
      if (connected.hasMiyooMcp === false || connected.mcpCapable === false) {
        return { ok: false, reason: 'mcp_unavailable', message: '目标 Agent 会话未挂载 MiYoo 画板工具，无法领取修改单；请确认该会话已启用 miyoo MCP 后再试' };
      }
      return adapter.resolveConnectedTarget(connected);
    }
    const bound = adapter.resolveBatchBinding({ profile, projectId, items, serviceId });
    if (bound.ok && bound.agentId === targetAgentId) return bound;
    return { ok: false, reason: 'unbound', message: `未找到已连接的 Agent (${targetAgentId})` };
  }
  const explicitBound = adapter.resolveBatchBinding({ profile, projectId, items, serviceId, includeDefault: false });
  if (explicitBound.ok) return explicitBound;
  if (explicitBound.reason !== 'unbound' && explicitBound.reason !== 'empty') return explicitBound;
  if (connectedAgents.length > 0) {
    const wakeable = connectedAgents.filter(agent => adapter.isWakeableAgent(agent));
    if (wakeable.length === 1) return adapter.resolveConnectedTarget(wakeable[0]);
    if (wakeable.length > 1) {
      const itemBoardIds = new Set(items.map(item => item.boardId ?? item.sceneId).filter(Boolean));
      const itemSceneIds = new Set(items.map(item => item.sceneId).filter(Boolean));
      const workingMatch = wakeable.filter(agent =>
        agent.working && (
          (agent.workingBoardId && itemBoardIds.has(agent.workingBoardId))
          || (agent.workingSceneId && itemSceneIds.has(agent.workingSceneId))
        ),
      );
      if (workingMatch.length === 1) return adapter.resolveConnectedTarget(workingMatch[0]);
      if (boardOwners && typeof boardOwners === 'object') {
        const persistedOwnerIds = new Set();
        for (const id of [...itemBoardIds, ...itemSceneIds]) {
          const owner = boardOwners[id];
          for (const ownerId of adapter.extractOwnerAgentIds(owner)) {
            persistedOwnerIds.add(ownerId);
          }
        }
        const persistedMatches = wakeable.filter(agent => persistedOwnerIds.has(agent.agentId));
        if (persistedMatches.length === 1) return adapter.resolveConnectedTarget(persistedMatches[0]);
      }
      const ownedMatch = wakeable.filter(agent =>
        setsIntersect(collectAgentTargets(null, agent.ownedBoardIds), itemBoardIds)
        || setsIntersect(collectAgentTargets(null, agent.ownedSceneIds), itemSceneIds),
      );
      if (ownedMatch.length === 1) return adapter.resolveConnectedTarget(ownedMatch[0]);
      const lastMatch = wakeable.filter(agent =>
        setsIntersect(collectAgentTargets(agent.lastBoardId, agent.recentBoardIds), itemBoardIds)
        || setsIntersect(collectAgentTargets(agent.lastSceneId, agent.recentSceneIds), itemSceneIds),
      );
      if (lastMatch.length === 1) return adapter.resolveConnectedTarget(lastMatch[0]);
      const bound = adapter.resolveBatchBinding({ profile, projectId, items, serviceId });
      if (bound.ok) return bound;
      return { ok: false, reason: 'ambiguous', message: '有多个已连接的 Agent，请点选左下角头像指定发送对象' };
    }
  }
  return adapter.resolveBatchBinding({ profile, projectId, items, serviceId });
}

function confirmedRetryResult(projectId, batch, etag) {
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

  function applyNotifiedBatchPresence({ presenceHub, doc, batch, connectedAgents = [], accepted = false }) {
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

  async function executeHostDeliveryAndSettle({
    projectReal,
    profileDir,
    projectId,
    changesFile,
    annotationsFile,
    hasComments,
    batchId,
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
  }) {
    let hostResult = null;
    const adapter = resolveHostAdapter(hostAdapter);
    try {
      if (runPreflight && precomputedPreflight) {
        if (!precomputedPreflight.ok) {
          hostResult = {
            ...precomputedPreflight,
            definiteNotSent: precomputedPreflight.definiteNotSent !== false,
            unconfirmed: false,
          };
        }
      } else if (runPreflight && adapter.canInspectTarget) {
        let preflight;
        try {
          preflight = await adapter.inspectTarget(routing);
        } catch (err) {
          preflight = {
            ok: false,
            definiteNotSent: true,
            unconfirmed: false,
            reason: 'preflight_failed',
            message: sanitizeOrcaErrorMessage(err?.message, '宿主会话预检异常，消息尚未发出'),
          };
        }
        if (preflight && !preflight.ok) {
          hostResult = {
            ...preflight,
            definiteNotSent: preflight.definiteNotSent !== false,
            unconfirmed: false,
          };
        }
      }

      const sendingNow = new Date().toISOString();
      let delivery;
      async function sendToHost() {
        let result;
        try {
          result = await adapter.sendToTarget(routing, {
            text: messageText,
            retryRequestId,
          });
        } catch (err) {
          result = {
            ok: false,
            definiteNotSent: false,
            unconfirmed: true,
            requestId: null,
            reason: 'send_exception',
            message: sanitizeOrcaErrorMessage(err?.message, '宿主投递调用异常中断，无法确认是否已发送'),
          };
        }
        if (!result || typeof result !== 'object') {
          result = {
            ok: false,
            definiteNotSent: false,
            unconfirmed: true,
            requestId: null,
            reason: 'empty_host_result',
            message: '发送后暂未收到有效回执，无法确认是否已送达',
          };
        }
        return result;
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

      // 在账本等待之后提交发送权，提交成功至调用宿主之间不再等待其它 I/O。
      const guardComments = hasComments && !replayMode;
      if (!hostResult) {
        await saveDeliveryReceipt({
          projectDir: projectReal,
          profileDir,
          projectId,
          receipt: {
            ...(existingReceipt ?? {}),
            batchId,
            caller,
            ...adapter.buildReceiptTarget(routing),
            payloadHash,
            textHash,
            messageText,
            requestId: existingReceipt?.requestId ?? null,
            state: 'sending',
            createdAt: existingReceipt?.createdAt ?? sendingNow,
            updatedAt: sendingNow,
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

      const settleNow = new Date().toISOString();
      async function saveHostResult() {
        const receipt = {
          ...(existingReceipt ?? {}),
          batchId,
          caller,
          ...adapter.buildReceiptTarget(routing),
          payloadHash,
          textHash,
          messageText,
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
                hasHostReceipt: true,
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

      const isDelivered = [BATCH_STATUS.NOTIFIED, BATCH_STATUS.ACKED, BATCH_STATUS.DONE].includes(finalBatch.status);
      const hostAccepted = Boolean(
        hostResult?.ok
        || hostResult?.accepted === true
        || hostResult?.status === 'accepted'
        || hostResult?.raw?.status === 'accepted'
        || hostResult?.raw?.result?.status === 'accepted',
      );
      if (finalBatch.status === BATCH_STATUS.NOTIFIED || (finalBatch.status === BATCH_STATUS.UNCONFIRMED && hostAccepted)) {
        applyNotifiedBatchPresence({
          presenceHub,
          doc: finalSaved.data,
          batch: finalBatch,
          connectedAgents,
          accepted: hostAccepted,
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
        reason: finalBatch.errorReason,
        message: finalBatch.errorMessage || `已通过 ${routing.host} 唤醒 ${routing.agentLabel}，等待 MCP 接单`,
        etag: finalSaved.etag,
        batch: finalBatch,
        boardOwners,
        data: { ...finalSaved.data, items: hydratedItems },
        summary: summarizeView(hydratedItems, finalSaved.data.batches),
      };
    } finally {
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
    now = new Date().toISOString(),
    connectedAgents = [],
    presenceHub = null,
  } = {}) {
    assertNoForbiddenCanvasFields(body);
    const allowedBodyKeys = new Set(['projectId', 'serviceId', 'sceneIds', 'itemIds', 'targetAgentId']);
    for (const key of Object.keys(body)) {
      if (!allowedBodyKeys.has(key)) reject(422, 'PATCH_INVALID', `通知参数无效：${key}`);
    }
    const { projectReal, projectId, changesFile, annotationsFile, canvasFile } = await assertSafeProjectDir(projectDir);
    assertProjectMatches(body.projectId, projectId);
    const profile = await readSafeProfile({ projectReal, profileDir, projectId });
    const deliveries = await readAllDeliveryReceipts({ projectDir: projectReal, profileDir }).catch(() => ({}));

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

    const adapter = resolveHostAdapter(hostAdapter);
    let preparedBatch = null;
    let mergedResult = null;
    let routing = null;
    let messageText = '';
    let textHash = '';
    const batchId = `batch-${randomUUID().slice(0, 12)}`;
    let queuedResult = null;
    const preflightCache = new Map();

    const lockResult = await lockBatchInFlightMutation({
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
        // 在确认目标会话仍存活后合并进该排队批次且不重复唤醒。
        const rawMergeCandidate = (() => {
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
        const preflight = (mergeCandidate || pendingNotifiedBatches.length > 0)
          ? await getCachedPreflight(adapter, routing, preflightCache, sanitizeOrcaErrorMessage)
          : null;
        if (mergeCandidate && preflight && !preflight.ok) {
          mergeCandidate = null;
        }
        const hasAckedBatch = synced.batches.some(b => b.agentId === routing.agentId && b.status === BATCH_STATUS.ACKED);
        const agentIsIdle = !hasAckedBatch && isAgentIdleFromPreflight(preflight);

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
          const mergedBatch = {
            ...mergeCandidate,
            sceneIds: mergedSceneIds,
            payloadHash: mergedPayloadHash,
            frozenItems: nextFrozenItems,
            updatedAt: now,
          };
          const targetIds = new Set(deliverable.map(item => item.id));
          mergedResult = { batch: mergedBatch, annotations, sendIdleReminder: agentIsIdle };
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
        const queueOnly = pendingNotifiedBatches.length > 0 && !agentIsIdle && (!preflight || preflight.ok);
        const reminderItems = agentIsIdle && pendingNotifiedBatches.length > 0
          ? [...pendingNotifiedBatches.flatMap(b => b.frozenItems ?? []), ...frozenItems]
          : frozenItems;
        messageText = queueOnly
          ? ''
          : formatWakeupBatchMessage({
              projectName: profile?.name ?? null,
              frozenItems: reminderItems,
              sharedGuidances: reminderItems.map(buildSharedStyleGuidance).filter(Boolean),
              isReminder: agentIsIdle && pendingNotifiedBatches.length > 0,
            });
        textHash = hashDeliveryText(messageText);

        const targetIds = new Set(deliverable.map(item => item.id));
        const sceneIds = Array.from(new Set(deliverable.map(item => item.sceneId)));
        const leaseExpiresAt = queueOnly ? null : new Date((Date.parse(now) || Date.now()) + leaseMs).toISOString();
        preparedBatch = {
          batchId,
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
          },
          deliveryState: queueOnly ? 'notified' : 'preparing',
          ownerInstanceId: queueOnly ? null : (serverInstanceId ?? null),
          ownerPid: queueOnly ? null : process.pid,
          leaseExpiresAt,
          errorReason: null,
          errorMessage: null,
          hasHostReceipt: queueOnly,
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

    if (mergedResult || queuedResult) {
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
        });
        const sent = await adapter.sendToTarget(routing, { text: reminderText, retryRequestId: null }).catch(() => null);
        if (sent?.ok) wakeupSkipped = false;
      }
      const existingReceipt = deliveries?.[targetBatch.batchId]
        ?? await readDeliveryReceipt({ projectDir: projectReal, profileDir, batchId: targetBatch.batchId }).catch(() => null);
      if (existingReceipt || queuedResult) {
        await saveDeliveryReceipt({
          projectDir: projectReal,
          profileDir,
          projectId,
          receipt: {
            ...(existingReceipt ?? {
              batchId: targetBatch.batchId,
              caller,
              ...adapter.buildReceiptTarget(routing),
              requestId: null,
              state: 'notified',
              createdAt: now,
            }),
            payloadHash: targetBatch.payloadHash,
            updatedAt: now,
          },
        }).catch(() => {});
      }
      const hydratedItems = hydrateItemsForView(lockResult.data, targetAnnotations, { connectedAgents });
      const updatedDeliveries = await readAllDeliveryReceipts({ projectDir: projectReal, profileDir }).catch(() => deliveries);
      const boardOwners = derivePersistedBoardOwners({ doc: lockResult.data, deliveries: updatedDeliveries, hostAdapter });
      applyNotifiedBatchPresence({
        presenceHub,
        doc: lockResult.data,
        batch: targetBatch,
        connectedAgents,
      });
      return {
        ok: true,
        statusCode: 200,
        ...(mergedResult ? { merged: true } : { queued: true }),
        wakeupSkipped,
        projectId,
        batchId: targetBatch.batchId,
        deliveryState: targetBatch.deliveryState ?? 'notified',
        reason: null,
        message: mergedResult
          ? `已合并入 ${routing.agentLabel} 的待接单队列`
          : `已加入 ${routing.agentLabel} 的待接单队列，将在当前任务完成后自动领取`,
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
    });
  }

  /**
   * 幂等重试 / 重放已有批次：
   * - 仅当同调用方、同宿主、同会话、同发送选项（environment/now）、同文本哈希且本机保存真实 requestId 时才传 --retry-request；
   * - 严格原样复用首发时保存的 messageText/environment/now，绝不重新拼接变样命令；
   * - 若原批次未确认且缺失 requestId 或回执过期/目标变更，拒绝盲发第二条消息。
   */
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
  } = {}) {
    assertNoForbiddenCanvasFields(body);
    const { projectId: reqProjectId, batchId } = body;
    if (typeof batchId !== 'string' || !batchId.trim()) {
      reject(422, 'PATCH_INVALID', '重试需要指定 batchId');
    }

    const { projectReal, projectId, changesFile, annotationsFile, canvasFile } = await assertSafeProjectDir(projectDir);
    assertProjectMatches(reqProjectId, projectId);
    const profile = await readSafeProfile({ projectReal, profileDir, projectId });

    let changesRes = await readOptionalDoc(changesFile);
    if (!changesRes) reject(404, 'BATCH_NOT_FOUND', '修改单不存在');
    const staleCheck = reconcileInFlightDoc(changesRes.data, { serverInstanceId, now });
    if (staleCheck.changed) {
      changesRes = await retryAtomicChanges({
        changesFile,
        projectId,
        mutator: current => reconcileInFlightDoc(current, { serverInstanceId, now }).doc,
      });
    }

    const batch = (changesRes.data.batches ?? []).find(b => b.batchId === batchId);
    if (!batch) reject(404, 'BATCH_NOT_FOUND', `找不到批次：${batchId}`);

    if (batch.status === BATCH_STATUS.NOTIFIED || batch.status === BATCH_STATUS.ACKED || batch.status === BATCH_STATUS.DONE) {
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
    const routing = resolveDispatchRouting({
      profile,
      projectId,
      items: batch.frozenItems ?? [],
      serviceId: batch.serviceId ?? null,
      targetAgentId: batch.agentId ?? null,
      connectedAgents,
      hostAdapter,
    });
    if (!routing.ok) {
      reject(422, routing.reason.toUpperCase(), routing.message, { reason: routing.reason });
    }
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
        mutator: current => {
          const curBatch = (current.batches ?? []).find(b => b.batchId === batchId);
          if (!curBatch || curBatch.status !== BATCH_STATUS.UNCONFIRMED) {
            reject(409, 'IN_FLIGHT', '该批次状态已变更或正在重放中');
          }
          return {
            ...current,
            batches: (current.batches ?? []).map(b => (b.batchId === batchId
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
      // failed_not_sent：确认先前未曾发出，必须在同一原子事务内校验整批归属、状态、版本及是否有更新批次认领。
      runPreflight = true;
      const batchFrozenItems = batch.frozenItems ?? [];
      messageText = formatWakeupBatchMessage({
        projectName: profile?.name ?? null,
        frozenItems: batchFrozenItems,
        sharedGuidances: batchFrozenItems.map(buildSharedStyleGuidance).filter(Boolean),
      });
      textHash = hashDeliveryText(messageText);

      await lockBatchInFlightMutation({
        changesFile,
        annotationsFile,
        projectId,
        batchId,
        mutator: async current => {
          const [annotationsRes, canvasRes] = await Promise.all([
            readOptionalDoc(annotationsFile),
            readOptionalDoc(canvasFile),
          ]);
          const synced = syncDocumentWithAnnotations(current, {
            projectId,
            canvas: canvasRes?.data ?? null,
            annotations: annotationsRes?.data ?? null,
            now,
          });

          const curBatchIndex = (synced.batches ?? []).findIndex(b => b.batchId === batchId);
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
          const targetIds = new Set(frozenItems.map(fi => fi.id));
          const frozenRevisionById = new Map(frozenItems.map(fi => [fi.id, fi.revision ?? 1]));
          const itemById = new Map((synced.items ?? []).filter(Boolean).map(it => [it.id, it]));

          for (let idx = 0; idx < (synced.batches ?? []).length; idx++) {
            const otherBatch = synced.batches[idx];
            if (!otherBatch || otherBatch.batchId === batchId) continue;
            const overlaps = (otherBatch.frozenItems ?? []).some(fi => targetIds.has(fi.id));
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
            if (!item) {
              reject(409, 'BATCH_SUPERSEDED', `原条目 ${fi.id} 已不存在，旧批次已失效`);
            }
            if (item.legacyResolved) {
              reject(409, 'BATCH_SUPERSEDED', `条目 ${item.id} 已处理，旧批次已失效`);
            }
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

          return {
            ...synced,
            items: (synced.items ?? []).map(item => {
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
            batches: (synced.batches ?? []).map(b => (b.batchId === batchId
              ? {
                  ...b,
                  status: BATCH_STATUS.PREPARING,
                  deliveryState: 'preparing',
                  textHash,
                  dispatchOptions: {
                    host: routing.host,
                    environment: routing.environment ?? null,
                    now: Boolean(routing.now),
                  },
                  ownerInstanceId: serverInstanceId ?? null,
                  ownerPid: process.pid,
                  leaseExpiresAt: new Date(Date.now() + leaseMs).toISOString(),
                  updatedAt: now,
                }
              : b)),
          };
        },
      });
    }

    return executeHostDeliveryAndSettle({
      projectReal,
      profileDir,
      projectId,
      changesFile,
      annotationsFile,
      hasComments: batch.frozenItems.some(item => item.kind === 'comment'),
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
    });
  }

  /**
   * 显式废止未确认（unconfirmed）批次的安全恢复入口：
   * - 必须携带 If-Match ETag 与用户显式风险确认（confirmDuplicateRisk: true 或 confirm: true）；
   * - 严格校对当前条目状态与接单情况：若 Agent 已接单/回执则拒绝废止；
   * - 将旧批次置为 superseded 使其在 MCP 彻底失效，并回收 activeBatchId 以便安全重发；
   * - 可选 renotify: true 在废止后立即发起新一轮通知。
   */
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
      mutator: current => {
        const recovered = reconcileInFlightDoc(current, { serverInstanceId, now }).doc;
        const synced = syncDocumentWithAnnotations(recovered, { projectId, canvas, annotations, now });
        const batchIndex = (synced.batches ?? []).findIndex(b => b.batchId === batchId);
        if (batchIndex < 0) reject(404, 'BATCH_NOT_FOUND', `找不到批次：${batchId}`);
        const batch = synced.batches[batchIndex];

        if (batch.status === BATCH_STATUS.PREPARING || batch.status === BATCH_STATUS.SENDING) {
          reject(409, 'IN_FLIGHT', '批次仍在投递中，请等待结算后再处理');
        }
        if ([BATCH_STATUS.ACKED, BATCH_STATUS.DONE].includes(batch.status)) {
          reject(409, 'BATCH_ALREADY_ACKED', 'Agent 已接单或完成回执，不能废止该批次');
        }
        if (batch.status === BATCH_STATUS.SUPERSEDED) {
          reject(409, 'BATCH_SUPERSEDED', '该批次已被废止，无需重复操作');
        }
        if (batch.status !== BATCH_STATUS.UNCONFIRMED) {
          reject(409, 'BATCH_NOT_SUPERSEDABLE', `仅未确认（unconfirmed）批次允许确认风险后废止，当前状态：${batch.status}`);
        }

        const frozenRevisionById = new Map((batch.frozenItems ?? []).map(fi => [fi.id, fi.revision]));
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

        const nextItems = synced.items.map(item => {
          if (item.activeBatchId !== batchId) return item;
          const frozenRev = frozenRevisionById.get(item.id);
          const restored = restoreItemFromNotSentBatch(item, now);
          if (frozenRev !== undefined && (item.revision ?? 1) > frozenRev) {
            return {
              ...restored,
              hasUnverifiedFollowUp: true,
            };
          }
          return restored;
        });

        return { ...synced, items: nextItems, batches: nextBatches };
      },
    });

    const existingReceipt = await readDeliveryReceipt({ projectDir: projectReal, profileDir, batchId }).catch(() => null);
    if (existingReceipt) {
      await saveDeliveryReceipt({
        projectDir: projectReal,
        profileDir,
        projectId,
        receipt: {
          ...existingReceipt,
          state: 'superseded',
          errorReason: 'superseded_by_user',
          updatedAt: now,
        },
      }).catch(() => {});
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
        now: new Date().toISOString(),
      });
      return {
        ...nextNotification,
        supersededBatchId: batchId,
      };
    }

    const hydratedItems = hydrateItemsForView(result.data, annotations, { connectedAgents });
    return {
      ok: true,
      statusCode: 200,
      projectId,
      supersededBatchId: batchId,
      etag: result.etag,
      batch: result.data.batches.find(b => b.batchId === batchId),
      data: { ...result.data, items: hydratedItems },
      summary: summarizeView(hydratedItems, result.data.batches),
    };
  }

  return {
    assertHostAdapterSupported,
    resolveDispatchRouting,
    executeHostDeliveryAndSettle,
    notifyChanges,
    retryBatchDelivery,
    supersedeUnconfirmedBatch,
  };
}
