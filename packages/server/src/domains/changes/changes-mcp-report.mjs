// @ts-check
import { disposeQuietly } from '@miyoo/schema/errors';
import { isPlainObject as isObject } from '@miyoo/schema/runtime-primitives';
import { recordSessionTurn } from '../agents-host/agent-sessions.mjs';
import {
  assertDelegatedExecutorUncontested,
  persistReceiptExecutorUpdate,
  resolveDelegatedExecutorSid,
} from './changes-delegation.mjs';
import { releaseQueuedBatchesForAgent } from './changes-recovery.mjs';
import { BATCH_STATUS, CHANGE_STATUS, syncDocumentWithAnnotations } from './changes-sync.mjs';
import { createDefaultHostAdapter, readDeliveryReceipt } from '../agents-host/host-wakeup.mjs';
import { normalizeOrcaSessionId } from '../agents-host/orca-workspace.mjs';
import { syncAggregatedBatchPresence } from '../collab/presence-batch.mjs';
import { readThreadTurn, saveThreadTurn } from '../storage/thread-store.mjs';
import { resolveAutoBatchIdForReport } from '../agents-host/wakeup-message.mjs';
import {
  allocateFallbackTurnId,
  buildUserMessagesFromFrozenItems,
  logMcpChangesError,
  summarizeMcpResults,
} from './changes-mcp-shared.mjs';

/**
 * @param {any} item
 * @param {Record<string, any>} ctx
 */
function applyReportedItemTransition(item, ctx) {
  const { reportById, frozenById, batchId, resolvedTurnId, resolvedSessionId, bound, now, applied, ignored } = ctx;
  const entry = reportById.get(item.id);
  if (!entry) return item;

  const frozen = frozenById.get(item.id);
  if (!frozen) {
    ignored.push({ id: item.id, reason: 'not_in_batch' });
    return item;
  }
  if (item.status === CHANGE_STATUS.VERIFIED) {
    ignored.push({ id: item.id, reason: 'already_verified' });
    return item;
  }
  const currentRev = item.revision ?? 1;
  if (entry.revision !== frozen.revision) {
    ignored.push({ id: item.id, reason: 'stale_batch_revision', frozenRevision: frozen.revision, reportedRevision: entry.revision });
    return item;
  }
  if (item.legacyResolved || entry.revision < currentRev) {
    ignored.push({ id: item.id, reason: 'stale_revision', currentRevision: currentRev, reportedRevision: entry.revision });
    return item;
  }
  if (item.activeBatchId !== batchId) {
    ignored.push({ id: item.id, reason: 'stale_batch' });
    return item;
  }

  applied.push(item.id);
  const nextSummary = typeof entry.summary === 'string' ? entry.summary : (item.agentSummary ?? '');
  return {
    ...item,
    status: CHANGE_STATUS.DONE,
    turnId: resolvedTurnId,
    sessionId: resolvedSessionId ?? item.sessionId ?? null,
    deliveredRevision: Math.max(item.deliveredRevision ?? 0, entry.revision),
    deliveredReplyCount: item.kind === 'comment' ? (frozen.replyCount ?? item.syncedReplyCount ?? 0) : 0,
    hasUnverifiedFollowUp: false,
    activeBatchId: null,
    pendingDeliveredRevision: null,
    handledBy: bound.agentId,
    agentSummary: nextSummary,
    agentReplyExcerpt: nextSummary || item.agentReplyExcerpt || '',
    updatedAt: now,
  };
}

/** @param {Record<string, any>} ctx */
function buildReportChangesMutator(ctx) {
  const {
    batchId, bound, delegatedReportExecSid, results, existingReceipt,
    resolvedSessionId, projectId, annotationsFile, canvasFile, now, deps, state,
  } = ctx;
  const { reject, readOptionalDoc } = deps;

  return async (/** @type {any} */ current) => {
    state.applied.length = 0;
    state.ignored.length = 0;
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

    const batchIndex = (synced.batches ?? []).findIndex((/** @type {any} */ entry) => entry.batchId === batchId);
    if (batchIndex < 0) reject(404, 'BATCH_NOT_FOUND', `找不到冻结批次 ${batchId}`);
    const batch = synced.batches[batchIndex];
    if (batch.agentId !== bound.agentId) {
      reject(403, 'AGENT_MISMATCH', `批次 ${batchId} 归属其他 Agent，拒绝提交修改回执`);
    }
    assertDelegatedExecutorUncontested({ batch, delegatedExecutorSid: delegatedReportExecSid, batchId, actionLabel: '回报', reject });
    if (batch.status === BATCH_STATUS.SUPERSEDED) {
      reject(409, 'BATCH_SUPERSEDED', `批次 ${batchId} 已被废止失效，拒绝接受旧批次回执`);
    }
    if (![BATCH_STATUS.ACKED, BATCH_STATUS.DONE].includes(batch.status)) {
      reject(409, 'BATCH_NOT_ACKED', `批次 ${batchId} 尚未经过 miyoo_ack_changes 确认接单（当前状态：${batch.status}）`);
    }

    state.resolvedTurnId = batch.turnId ?? existingReceipt?.turnId ?? allocateFallbackTurnId(batchId);
    const frozenById = new Map((batch.frozenItems ?? []).map((/** @type {any} */ fi) => [fi.id, fi]));
    const reportById = new Map();
    for (const entry of results) {
      if (!isObject(entry) || typeof entry.id !== 'string' || !Number.isInteger(entry.revision) || entry.revision < 1) {
        reject(422, 'PATCH_INVALID', 'results 每项必须包含有效的 id 与整数 revision');
      }
      if (Object.hasOwn(entry, 'status')) {
        reject(403, 'VERIFY_USER_ONLY', 'Agent 回执不得指定核验或自定义 status（verified 为人工验证专属）');
      }
      reportById.set(entry.id, entry);
    }

    const itemCtx = {
      reportById,
      frozenById,
      batchId,
      resolvedTurnId: state.resolvedTurnId,
      resolvedSessionId,
      bound,
      now,
      applied: state.applied,
      ignored: state.ignored,
    };
    const nextItems = synced.items.map((/** @type {any} */ item) => applyReportedItemTransition(item, itemCtx));
    for (const [id] of reportById) {
      if (!synced.items.some((/** @type {any} */ item) => item.id === id)) {
        state.ignored.push({ id, reason: 'item_not_found' });
      }
    }

    const itemById = new Map(nextItems.map((/** @type {any} */ item) => [item.id, item]));
    const allBatchItemsHandled = (batch.frozenItems ?? []).every((/** @type {any} */ fi) => {
      const live = itemById.get(fi.id);
      return !live
        || live.status === CHANGE_STATUS.VERIFIED
        || (live.status === CHANGE_STATUS.DONE && (live.deliveredRevision ?? 0) >= fi.revision)
        || (live.revision ?? 1) > fi.revision;
    });
    state.batchAllHandled = allBatchItemsHandled;

    const needsReportExecLease = Boolean(delegatedReportExecSid && !normalizeOrcaSessionId(batch.executorSessionId));
    const nextBatches = [...synced.batches];
    nextBatches[batchIndex] = {
      ...batch,
      turnId: state.resolvedTurnId,
      status: allBatchItemsHandled ? BATCH_STATUS.DONE : BATCH_STATUS.ACKED,
      deliveryState: allBatchItemsHandled ? 'done' : 'acked',
      ...(needsReportExecLease ? { executorSessionId: delegatedReportExecSid } : {}),
      reportedAt: now,
      updatedAt: now,
    };
    const releasedBatches = allBatchItemsHandled
      ? releaseQueuedBatchesForAgent(nextBatches, batch.agentId, now)
      : nextBatches;
    return { ...synced, items: nextItems, batches: releasedBatches };
  };
}

/** @param {Record<string, any>} ctx */
async function settleReportSideEffects(ctx) {
  const {
    savedReport, batchId, bound, state, results, existingReceipt, resolvedSessionId,
    projectReal, profileDir, projectId, trustedCaller, now, presenceHub, onPresence, onObserverUpdate,
  } = ctx;
  const reportedBatch = (savedReport.data.batches ?? []).find((/** @type {any} */ entry) => entry.batchId === batchId);
  const effectiveTurnId = reportedBatch?.turnId ?? state.resolvedTurnId;

  if (state.applied.length > 0 && effectiveTurnId) {
    const appliedSet = new Set(state.applied);
    const replySummary = summarizeMcpResults(results.filter((/** @type {any} */ r) => appliedSet.has(r?.id)));
    const frozen = Array.isArray(reportedBatch?.frozenItems) ? reportedBatch.frozenItems : [];

    if (profileDir) {
      const existingTurn = await readThreadTurn({ projectDir: projectReal, profileDir, turnId: effectiveTurnId }).catch(error => {
        logMcpChangesError('agentReportChanges-readThreadTurn', error);
        return null;
      });
      const baseMessages = Array.isArray(existingTurn?.messages) && existingTurn.messages.length
        ? existingTurn.messages.filter((/** @type {any} */ m) => m?.role === 'user')
        : buildUserMessagesFromFrozenItems(frozen, reportedBatch?.frozenAt ?? now);
      const assistantMsg = {
        index: baseMessages.length,
        id: `mcp_report_${batchId}_${state.applied.length}`,
        role: 'assistant',
        kind: 'message',
        text: replySummary,
        ts: now,
      };
      await saveThreadTurn({
        projectDir: projectReal,
        profileDir,
        projectId,
        turn: {
          turnId: effectiveTurnId,
          batchId,
          sessionId: resolvedSessionId,
          agentId: bound.agentId,
          itemIds: frozen.map((/** @type {any} */ fi) => fi?.id).filter(Boolean),
          anchorIds: frozen.map((/** @type {any} */ fi) => fi?.anchorId).filter(Boolean),
          messages: [...baseMessages, assistantMsg],
          replyExcerpt: replySummary,
          status: state.batchAllHandled ? 'done' : 'running',
          source: 'mcp',
          createdAt: existingTurn?.createdAt ?? reportedBatch?.frozenAt ?? now,
        },
      }).catch(error => logMcpChangesError('agentReportChanges-saveThreadTurn', error));

      if (resolvedSessionId) {
        const promptLen = typeof existingReceipt?.messageText === 'string' ? existingReceipt.messageText.length : 0;
        await recordSessionTurn({
          projectDir: projectReal,
          profileDir,
          projectId,
          sessionId: resolvedSessionId,
          addedTokens: Math.max(1, Math.ceil((promptLen + replySummary.length) / 3)),
          now,
        }).catch(error => logMcpChangesError('agentReportChanges-recordSessionTurn', error));
      }
      await persistReceiptExecutorUpdate({
        projectReal,
        profileDir,
        projectId,
        existingReceipt,
        trustedCaller,
        turnId: existingReceipt?.turnId ?? effectiveTurnId,
        forceSave: Boolean(existingReceipt && !existingReceipt.turnId),
        nextState: null,
        now,
        scope: 'agentReportChanges-saveReceipt',
        onError: logMcpChangesError,
      });
    }

    disposeQuietly(() => onObserverUpdate?.({
      sceneGroupId: existingReceipt?.sceneGroupId ?? null,
      agentId: bound.agentId,
      turnId: effectiveTurnId,
      batchId,
      itemId: state.applied[0] ?? reportedBatch?.frozenItems?.[0]?.id ?? null,
      sessionId: resolvedSessionId,
      text: replySummary,
      status: state.batchAllHandled ? 'done' : 'streaming',
      updatedAt: now,
    }), error => logMcpChangesError('agentReportChanges-onObserverUpdate', error));
  }

  if ((presenceHub || onPresence) && reportedBatch) {
    const liveById = new Map((savedReport.data.items ?? []).map((/** @type {any} */ item) => [item.id, item]));
    const batchItems = (reportedBatch.frozenItems ?? []).map((/** @type {any} */ fi) => {
      const live = liveById.get(fi.id);
      return {
        ...fi,
        status: live?.status ?? (reportedBatch.status === BATCH_STATUS.DONE ? CHANGE_STATUS.DONE : CHANGE_STATUS.ACKED),
        legacyResolved: Boolean(live?.legacyResolved),
      };
    });
    await syncAggregatedBatchPresence({
      bound,
      batch: reportedBatch,
      doc: savedReport.data,
      batchItems,
      presenceHub,
      onPresence,
      logError: logMcpChangesError,
      scope: 'agentReportChanges-presence',
    });
  }
  return effectiveTurnId;
}

/**
 * 创建 `miyoo_report_changes` 处理器
 * @param {Record<string, any>} deps
 * @param {{ findBatchMatch: any, assertAuthorizedBoundAgent: any }} auth
 */
export function createAgentReportChanges(deps, auth) {
  const {
    reject,
    assertSafeProjectDir,
    readSafeProfile,
    readOptionalDoc,
    retryAtomicChanges,
    acquireProjectDocsLock = async (/** @type {any} */ _p, /** @type {any} */ _d, /** @type {any} */ fn) => fn(),
    runWithChangesWriteContext = async (/** @type {any} */ _c, /** @type {any} */ fn) => fn(),
  } = deps;
  const { findBatchMatch, assertAuthorizedBoundAgent } = auth;

  /** @param {Record<string, any>} [opts] */
  return async function agentReportChanges({
    projectDir,
    profileDir,
    agentId,
    trustedCaller = null,
    projectId: reqProjectId,
    batchId: rawBatchId,
    results = [],
    hostAdapter = createDefaultHostAdapter(),
    now = new Date().toISOString(),
    presenceHub = null,
    onPresence = null,
    onObserverUpdate = null,
    withInternalWrite = null,
    onMutated = null,
  } = {}) {
    if (!Array.isArray(results) || !results.length) {
      reject(422, 'PATCH_INVALID', 'miyoo_report_changes 必须提供非空 results 数组');
    }
    const { projectReal, projectId, changesFile, annotationsFile, canvasFile } = await assertSafeProjectDir(projectDir);
    return acquireProjectDocsLock(projectReal, ['annotations', 'changes'], () =>
      runWithChangesWriteContext({ withInternalWrite, onMutated, projectDir: projectReal }, async () => {
        const profile = await readSafeProfile({ projectReal, profileDir, projectId });
        const existingChanges = await readOptionalDoc(changesFile);
        const explicitBatchId = typeof rawBatchId === 'string' && rawBatchId.trim() ? rawBatchId.trim() : null;
        const dynamicMatch = await findBatchMatch({
          projectDir: projectReal,
          profileDir,
          batches: existingChanges?.data?.batches ?? [],
          trustedCaller,
          batchId: explicitBatchId,
          hostAdapter,
        });
        const bound = assertAuthorizedBoundAgent({
          profile,
          projectId,
          requestedProjectId: reqProjectId,
          agentId,
          trustedCaller,
          dynamicMatch,
          hostAdapter,
        });
        const delegatedReportExecSid = resolveDelegatedExecutorSid(dynamicMatch, trustedCaller);
        const batchId = explicitBatchId ?? resolveAutoBatchIdForReport(existingChanges?.data?.batches ?? [], bound.agentId, results);
        if (!batchId) {
          reject(404, 'BATCH_NOT_FOUND', '当前没有已接单待回报的修改单批次');
        }

        const existingReceipt = await readDeliveryReceipt({ projectDir: projectReal, profileDir, batchId }).catch(error => {
          logMcpChangesError('agentReportChanges-readReceipt', error);
          return null;
        });
        const resolvedSessionId = existingReceipt?.sessionId ?? trustedCaller?.sessionId ?? null;
        const state = {
          /** @type {any[]} */ applied: [],
          /** @type {any[]} */ ignored: [],
          /** @type {string | null} */ resolvedTurnId: null,
          batchAllHandled: false,
        };

        const savedReport = await retryAtomicChanges({
          changesFile,
          projectId,
          mutator: buildReportChangesMutator({
            batchId,
            bound,
            delegatedReportExecSid,
            results,
            existingReceipt,
            resolvedSessionId,
            projectId,
            annotationsFile,
            canvasFile,
            now,
            deps,
            state,
          }),
        });

        const effectiveTurnId = await settleReportSideEffects({
          savedReport,
          batchId,
          bound,
          state,
          results,
          existingReceipt,
          resolvedSessionId,
          projectReal,
          profileDir,
          projectId,
          trustedCaller,
          now,
          presenceHub,
          onPresence,
          onObserverUpdate,
        });

        const pendingBatches = (savedReport.data.batches ?? []).filter((/** @type {any} */ entry) => (
          entry.agentId === bound.agentId
          && [BATCH_STATUS.NOTIFIED, BATCH_STATUS.SENDING, BATCH_STATUS.UNCONFIRMED].includes(entry.status)
        ));
        if (state.applied.length > 0) {
          onMutated?.({
            doc: 'changes',
            etag: savedReport.etag,
            stat: savedReport.stat ?? null,
            patch: { op: 'report_changes', batchId, applied: state.applied },
          });
        }
        return {
          ok: state.applied.length > 0,
          projectId,
          batchId,
          turnId: effectiveTurnId,
          agentId: bound.agentId,
          applied: state.applied,
          ignored: state.ignored,
          nextStatus: state.applied.length > 0 ? CHANGE_STATUS.DONE : null,
          pendingBatchCount: pendingBatches.length,
          nextBatchIds: pendingBatches.map((/** @type {any} */ entry) => entry.batchId),
        };
      }),
    );
  };
}
