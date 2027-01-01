// @ts-check
import { disposeQuietly } from '@miyoo/schema/errors';
import {
  assertDelegatedExecutorUncontested,
  persistReceiptExecutorUpdate,
  resolveDelegatedExecutorSid,
} from './changes-delegation.mjs';
import { BATCH_STATUS, CHANGE_STATUS, syncCommentResolutions } from './changes-sync.mjs';
import { createDefaultHostAdapter, readDeliveryReceipt } from '../agents-host/host-wakeup.mjs';
import { normalizeOrcaSessionId } from '../agents-host/orca-workspace.mjs';
import { syncAggregatedBatchPresence } from '../collab/presence-batch.mjs';
import { readThreadTurn, saveThreadTurn } from '../storage/thread-store.mjs';
import { resolveAutoBatchIdForAck } from '../agents-host/wakeup-message.mjs';
import {
  allocateFallbackTurnId,
  buildUserMessagesFromFrozenItems,
  logMcpChangesError,
} from './changes-mcp-shared.mjs';

const ACKABLE_BATCH_STATUSES = [
  BATCH_STATUS.SENDING,
  BATCH_STATUS.NOTIFIED,
  BATCH_STATUS.UNCONFIRMED,
  BATCH_STATUS.ACKED,
  BATCH_STATUS.DONE,
];

/** @param {Record<string, any>} ctx */
function buildAckChangesMutator(ctx) {
  const {
    annotationsFile, batchId, bound, delegatedExecutorSid,
    payloadHash, note, now, deps, state,
  } = ctx;
  const { reject, readOptionalDoc, attachSharedStyleGuidance } = deps;

  return async (/** @type {any} */ rawCurrent) => {
    const source = await readOptionalDoc(annotationsFile);
    const current = syncCommentResolutions(rawCurrent, source?.data, now);
    state.ackedCount = 0;
    state.idempotent = false;
    const batchIndex = (current.batches ?? []).findIndex((/** @type {any} */ entry) => entry.batchId === batchId);
    if (batchIndex < 0) reject(404, 'BATCH_NOT_FOUND', `找不到冻结批次 ${batchId}`);
    const batch = current.batches[batchIndex];
    if (batch.agentId !== bound.agentId) {
      reject(403, 'AGENT_MISMATCH', `批次 ${batchId} 归属其他 Agent，拒绝接单`);
    }
    assertDelegatedExecutorUncontested({ batch, delegatedExecutorSid, batchId, actionLabel: '接单', reject });
    if (batch.status === BATCH_STATUS.SUPERSEDED) {
      reject(409, 'BATCH_SUPERSEDED', `批次 ${batchId} 已被废止失效，拒绝接单`);
    }
    if (!ACKABLE_BATCH_STATUSES.includes(batch.status)) {
      reject(409, 'BATCH_NOT_DISPATCHED', `批次 ${batchId} 当前状态 (${batch.status}) 不允许接单`);
    }
    if (payloadHash !== undefined) {
      if (typeof payloadHash !== 'string' || !payloadHash || payloadHash !== batch.payloadHash) {
        reject(409, 'BATCH_PAYLOAD_CHANGED', '批次内容已在接单前变更，请重新调用 miyoo_get_changes 核对最新 items 与 payloadHash 后再接单', {
          batchId: batch.batchId,
          payloadHash: batch.payloadHash,
          items: attachSharedStyleGuidance(batch.frozenItems),
        });
      }
    }
    state.resolvedTurnId = batch.turnId || allocateFallbackTurnId(batchId);
    if (batch.status === BATCH_STATUS.DONE) {
      state.idempotent = true;
      return current;
    }

    const frozenIds = new Set((batch.frozenItems ?? []).map((/** @type {any} */ fi) => fi.id));
    const nextItems = (current.items ?? []).map((/** @type {any} */ item) => {
      if (item.activeBatchId !== batchId && !frozenIds.has(item.id)) return item;
      if (item.activeBatchId !== batchId || item.legacyResolved) return item;
      if ([CHANGE_STATUS.ACKED, CHANGE_STATUS.DONE, CHANGE_STATUS.VERIFIED].includes(item.status)) return item;
      state.ackedCount += 1;
      return {
        ...item,
        status: CHANGE_STATUS.ACKED,
        turnId: item.turnId ?? state.resolvedTurnId,
        handledBy: bound.agentId,
        updatedAt: now,
      };
    });

    const needsExecutorLeaseWrite = Boolean(
      delegatedExecutorSid && normalizeOrcaSessionId(batch.executorSessionId) !== normalizeOrcaSessionId(delegatedExecutorSid),
    );
    if (batch.status === BATCH_STATUS.ACKED && state.ackedCount === 0 && !needsExecutorLeaseWrite) {
      state.idempotent = true;
      return current;
    }

    const nextBatches = [...current.batches];
    nextBatches[batchIndex] = {
      ...batch,
      turnId: state.resolvedTurnId,
      status: BATCH_STATUS.ACKED,
      deliveryState: 'acked',
      hasHostReceipt: true,
      ackedAt: batch.ackedAt ?? now,
      updatedAt: now,
      ...(needsExecutorLeaseWrite ? { executorSessionId: delegatedExecutorSid } : {}),
      ...(note ? { ackNote: String(note).slice(0, 500) } : {}),
    };
    return { ...current, items: nextItems, batches: nextBatches };
  };
}

/** @param {Record<string, any>} ctx */
async function settleAckSideEffects(ctx) {
  const {
    saved, batchId, bound, state, projectReal, profileDir, projectId,
    trustedCaller, note, now, presenceHub, onPresence, onObserverUpdate,
  } = ctx;
  const existingReceipt = await readDeliveryReceipt({ projectDir: projectReal, profileDir, batchId }).catch(error => {
    logMcpChangesError('agentAckChanges-readReceipt', error);
    return null;
  });
  const resolvedSessionId = existingReceipt?.sessionId ?? trustedCaller?.sessionId ?? null;
  await persistReceiptExecutorUpdate({
    projectReal,
    profileDir,
    projectId,
    existingReceipt,
    trustedCaller,
    turnId: state.resolvedTurnId,
    forceSave: state.ackedCount > 0,
    nextState: state.ackedCount > 0 ? 'acked' : null,
    now,
    scope: 'agentAckChanges-saveReceipt',
    onError: logMcpChangesError,
  });

  const ackedBatch = (saved.data.batches ?? []).find((/** @type {any} */ entry) => entry.batchId === batchId);
  const effectiveTurnId = ackedBatch?.turnId ?? state.resolvedTurnId ?? existingReceipt?.turnId ?? null;
  if (profileDir && effectiveTurnId && ackedBatch && ackedBatch.status !== BATCH_STATUS.DONE) {
    const existingTurn = await readThreadTurn({ projectDir: projectReal, profileDir, turnId: effectiveTurnId }).catch(error => {
      logMcpChangesError('agentAckChanges-readThreadTurn', error);
      return null;
    });
    const frozen = Array.isArray(ackedBatch.frozenItems) ? ackedBatch.frozenItems : [];
    const baseMessages = Array.isArray(existingTurn?.messages) && existingTurn.messages.length
      ? existingTurn.messages
      : buildUserMessagesFromFrozenItems(frozen, ackedBatch.frozenAt ?? now);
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
        messages: baseMessages,
        replyExcerpt: note ? String(note).trim().slice(0, 600) : (existingTurn?.replyExcerpt ?? ''),
        status: 'running',
        source: 'mcp',
        createdAt: existingTurn?.createdAt ?? ackedBatch.frozenAt ?? now,
      },
    }).catch(error => logMcpChangesError('agentAckChanges-saveThreadTurn', error));
  }

  if (ackedBatch && ackedBatch.status !== BATCH_STATUS.DONE) {
    disposeQuietly(() => onObserverUpdate?.({
      sceneGroupId: existingReceipt?.sceneGroupId ?? null,
      agentId: bound.agentId,
      turnId: effectiveTurnId,
      batchId,
      itemId: ackedBatch.frozenItems?.[0]?.id ?? null,
      sessionId: resolvedSessionId,
      text: (typeof note === 'string' && note.trim()) ? note.trim() : '已接单，正在处理中…',
      status: 'streaming',
      updatedAt: now,
    }), error => logMcpChangesError('agentAckChanges-onObserverUpdate', error));
  }

  if (ackedBatch && ackedBatch.status !== BATCH_STATUS.DONE && (presenceHub || onPresence)) {
    const liveById = new Map((saved.data.items ?? []).map((/** @type {any} */ item) => [item.id, item]));
    const batchItems = (ackedBatch.frozenItems ?? []).map((/** @type {any} */ fi) => {
      const live = liveById.get(fi.id);
      return {
        ...fi,
        status: live?.status ?? CHANGE_STATUS.ACKED,
        legacyResolved: Boolean(live?.legacyResolved),
      };
    });
    await syncAggregatedBatchPresence({
      bound,
      batch: ackedBatch,
      doc: saved.data,
      batchItems,
      presenceHub,
      onPresence,
      logError: logMcpChangesError,
      scope: 'agentAckChanges-presence',
    });
  }
  return { ackedBatch, effectiveTurnId };
}

/**
 * 创建 `miyoo_ack_changes` 处理器
 * @param {Record<string, any>} deps
 * @param {{ findBatchMatch: any, assertAuthorizedBoundAgent: any }} auth
 */
export function createAgentAckChanges(deps, auth) {
  const {
    reject,
    assertSafeProjectDir,
    readSafeProfile,
    readOptionalDoc,
    retryAtomicChanges,
    attachSharedStyleGuidance,
    acquireProjectDocsLock = async (/** @type {any} */ _p, /** @type {any} */ _d, /** @type {any} */ fn) => fn(),
    runWithChangesWriteContext = async (/** @type {any} */ _c, /** @type {any} */ fn) => fn(),
  } = deps;
  const { findBatchMatch, assertAuthorizedBoundAgent } = auth;

  /** @param {Record<string, any>} [opts] */
  return async function agentAckChanges({
    projectDir,
    profileDir,
    agentId,
    trustedCaller = null,
    projectId: reqProjectId,
    batchId: rawBatchId,
    payloadHash,
    note = '',
    hostAdapter = createDefaultHostAdapter(),
    now = new Date().toISOString(),
    presenceHub = null,
    onPresence = null,
    onObserverUpdate = null,
    withInternalWrite = null,
    onMutated = null,
  } = {}) {
    const { projectReal, projectId, changesFile, annotationsFile } = await assertSafeProjectDir(projectDir);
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
          allowDoneExecutor: true,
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
        const delegatedExecutorSid = resolveDelegatedExecutorSid(dynamicMatch, trustedCaller);
        const batchId = explicitBatchId ?? resolveAutoBatchIdForAck(existingChanges?.data?.batches ?? [], bound.agentId);
        if (!batchId) {
          reject(404, 'BATCH_NOT_FOUND', '当前没有待接单的修改单批次');
        }

        const state = { ackedCount: 0, idempotent: false, /** @type {string | null} */ resolvedTurnId: null };
        const saved = await retryAtomicChanges({
          changesFile,
          projectId,
          mutator: buildAckChangesMutator({
            annotationsFile,
            batchId,
            bound,
            delegatedExecutorSid,
            payloadHash,
            note,
            now,
            deps,
            state,
          }),
        });

        const { ackedBatch, effectiveTurnId } = await settleAckSideEffects({
          saved,
          batchId,
          bound,
          state,
          projectReal,
          profileDir,
          projectId,
          trustedCaller,
          note,
          now,
          presenceHub,
          onPresence,
          onObserverUpdate,
        });

        if (!state.idempotent) {
          onMutated?.({ doc: 'changes', etag: saved.etag, stat: saved.stat ?? null, patch: { op: 'ack_changes', batchId } });
        }
        return {
          ok: true,
          idempotent: state.idempotent,
          projectId,
          batchId,
          turnId: effectiveTurnId,
          agentId: bound.agentId,
          ackedCount: state.ackedCount,
          status: 'acked',
          items: attachSharedStyleGuidance(ackedBatch?.frozenItems),
        };
      }),
    );
  };
}
