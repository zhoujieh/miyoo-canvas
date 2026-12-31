// @ts-check
import { disposeQuietly } from '@miyoo/schema/errors';
import { recordSessionTurn } from '../../agent-sessions.mjs';
import { settleDirectPresence } from '../../orca-direct-queue.mjs';
import { extractTurnReplyMarkdown, saveThreadTurn } from '../../thread-store.mjs';
import {
  buildDirectFailureMessage,
  catchDirectNull,
  catchDirectVoid,
  estimateTurnTokens,
  logDirectError,
  ORCA_DIRECT_EXPANDED_READ_LIMIT,
  ORCA_DIRECT_OBSERVER_READ_LIMIT,
} from './orca-cli-exec.mjs';

export const READ_OBSERVER_BACKOFF_MS = Object.freeze([2000, 4000, 8000, 15000]);

/**
 * 创建游标推进与轮询退避纯状态
 * @param {any} [cursorBefore]
 */
export function createObserverPollingState(cursorBefore = null) {
  return {
    step: 0,
    cursor: cursorBefore,
    lastText: '',
    /** @type {any[]} */
    accumulatedMessages: [],
  };
}

/** @param {{ step: number }} state */
export function currentObserverDelayMs(state) {
  return READ_OBSERVER_BACKOFF_MS[Math.min(state.step, READ_OBSERVER_BACKOFF_MS.length - 1)];
}

/**
 * 根据增量会话读取结果纯推演下一步游标、退避步进与是否需要推送流式事件
 * @param {{ step: number, cursor: any, lastText: string, accumulatedMessages: any[] }} state
 * @param {{ ok?: boolean, deltaMessages?: any[], cursorAfter?: any } | null | undefined} obs
 */
export function advanceObserverPollingState(state, obs) {
  const hasNewSlice = Boolean(obs?.ok && Array.isArray(obs.deltaMessages) && obs.deltaMessages.length > 0);
  if (!hasNewSlice) {
    return {
      state: { ...state, step: Math.min(state.step + 1, READ_OBSERVER_BACKOFF_MS.length - 1) },
      shouldEmit: false,
      text: state.lastText,
      delta: [],
    };
  }
  const delta = /** @type {any[]} */ (obs?.deltaMessages);
  const nextCursor = obs?.cursorAfter ?? state.cursor;
  const nextMessages = [...state.accumulatedMessages, ...delta];
  const text = extractTurnReplyMarkdown(nextMessages, 16000);
  const shouldEmit = text !== state.lastText || delta.length > 0;
  return {
    state: {
      step: 0,
      cursor: nextCursor,
      lastText: shouldEmit ? text : state.lastText,
      accumulatedMessages: nextMessages,
    },
    shouldEmit,
    text,
    delta,
  };
}

/**
 * 启动按需自适应退避流式观察器（无活跃 SSE 客户端零调用），返回停止函数
 * @param {Record<string, any>} ctx
 */
export function startAdaptiveDirectObserver(ctx) {
  const {
    cliExec, adapter, sessionId, environment, signal, isClosed,
    hasActiveSseClients, onObserverUpdate, cursorBefore,
    projectReal, profileDir, projectId, turnId, batchId,
    sceneGroupId, explicitAgentId, explicitItemId,
  } = ctx;
  let stopped = false;
  /** @type {ReturnType<typeof setTimeout> | null} */
  let timer = null;
  let pollState = createObserverPollingState(cursorBefore);

  const schedule = () => {
    if (stopped || isClosed() || signal?.aborted || typeof adapter?.readSession !== 'function') return;
    if (typeof hasActiveSseClients !== 'function' || !hasActiveSseClients()) return;
    if (typeof onObserverUpdate !== 'function') return;
    const delayMs = currentObserverDelayMs(pollState);
    timer = setTimeout(async () => {
      timer = null;
      if (stopped || isClosed() || signal?.aborted || !hasActiveSseClients()) return;
      /** @type {any} */ let obs = null;
      try {
        obs = await cliExec.readIncrementalSessionMessages({
          adapter,
          sessionId,
          initialLimit: ORCA_DIRECT_OBSERVER_READ_LIMIT,
          cursorBefore: pollState.cursor,
          environment,
          signal,
        });
      } catch { /* 忽略观察器瞬态读取异常 */ }
      const stepRes = advanceObserverPollingState(pollState, obs);
      pollState = stepRes.state;
      if (stepRes.shouldEmit) {
        saveThreadTurn({
          projectDir: projectReal,
          profileDir,
          projectId,
          turn: {
            turnId,
            batchId,
            sessionId,
            agentId: explicitAgentId,
            itemIds: explicitItemId ? [explicitItemId] : [],
            cursorBefore,
            cursorAfter: pollState.cursor,
            messages: pollState.accumulatedMessages.slice(-ORCA_DIRECT_EXPANDED_READ_LIMIT),
            replyExcerpt: stepRes.text.slice(0, 400),
            status: 'streaming',
            source: 'cursor-slice',
          },
        }).catch(catchDirectVoid('observer-saveThreadTurn'));
        onObserverUpdate({
          sceneGroupId,
          agentId: explicitAgentId,
          turnId,
          batchId,
          itemId: explicitItemId,
          sessionId,
          text: stepRes.text,
          status: 'streaming',
          updatedAt: new Date().toISOString(),
          delta: stepRes.delta,
        });
      }
      schedule();
    }, delayMs);
    timer.unref?.();
  };

  schedule();
  return () => {
    stopped = true;
    if (timer) clearTimeout(timer);
  };
}

/** @param {Record<string, any>} ctx */
export async function settleDirectRepliedOutcome(ctx) {
  const {
    cliExec, adapter, sessionId, cursorBefore, environment, signal,
    runPureChangesMutation, readOptionalDoc, annotationsFile, syncCommentResolutions,
    batchId, turnId, settleNow, projectReal, profileDir, projectId,
    readDeliveryReceipt, saveDeliveryReceipt, onMutated, presenceHub,
    onObserverUpdate, onDirectSettled, sceneGroupId, explicitAgentId, explicitItemId,
  } = ctx;
  const reply = await cliExec.readSettledReply({ adapter, sessionId, cursorBefore, environment, signal });
  if (reply.aborted) return null;
  const { summaryText, deltaMessages, cursorAfter } = reply;

  /** @type {any} */ let outcome;
  try {
    outcome = await runPureChangesMutation(async (/** @type {any} */ current) => {
      const source = await readOptionalDoc(annotationsFile).catch(catchDirectNull('settle-replied-readAnnotations'));
      const synced = syncCommentResolutions(current, source?.data, settleNow);
      const batchIdx = (synced.batches ?? []).findIndex((/** @type {any} */ b) => b.batchId === batchId);
      const batch = batchIdx >= 0 ? synced.batches[batchIdx] : null;
      if (!batch || !['notified', 'acked'].includes(batch.status)) {
        return { abort: true, decision: { transitioned: false } };
      }
      const settledAgentId = batch.agentId ?? null;
      const frozenIds = new Set((batch.frozenItems ?? []).map((/** @type {any} */ fi) => fi.id));
      const batchItemIds = [...frozenIds];
      const batchAnchorIds = (batch.frozenItems ?? []).map((/** @type {any} */ fi) => fi?.anchorId).filter(Boolean);
      const nextItems = (synced.items ?? []).map((/** @type {any} */ item) => {
        if (!frozenIds.has(item.id) && item.activeBatchId !== batchId) return item;
        if (item.status === 'verified' || item.legacyResolved) return item;
        if (item.status === 'done' && item.agentSummary) {
          return { ...item, turnId: item.turnId ?? turnId, sessionId: item.sessionId ?? sessionId, agentReplyExcerpt: item.agentReplyExcerpt || item.agentSummary };
        }
        return {
          ...item,
          status: 'replied', turnId, sessionId, handledBy: batch.agentId ?? item.handledBy ?? null,
          agentSummary: summaryText, agentReplyExcerpt: summaryText,
          deliveredRevision: item.pendingDeliveredRevision ?? item.revision ?? 1,
          pendingDeliveredRevision: null, hasUnverifiedFollowUp: false, activeBatchId: null, updatedAt: settleNow,
        };
      });
      const nextBatches = synced.batches.map((/** @type {any} */ entry) => (entry.batchId === batchId
        ? { ...entry, turnId, status: 'replied', deliveryState: 'replied', reportedAt: settleNow, errorReason: null, errorMessage: null, updatedAt: settleNow }
        : entry));
      return {
        nextDoc: { ...synced, items: nextItems, batches: nextBatches },
        decision: { transitioned: true, settledAgentId, batchItemIds, batchAnchorIds },
      };
    });
  } catch (error) {
    logDirectError('settle-replied-persist', error);
    return { ok: false, state: 'persist_failed', turnId, errorMessage: '修改单状态落盘失败，未写入回复归档' };
  }

  if (outcome.persisted && outcome.decision?.transitioned) {
    const { settledAgentId, batchItemIds, batchAnchorIds } = outcome.decision;
    await saveThreadTurn({
      projectDir: projectReal, profileDir, projectId,
      turn: {
        turnId, batchId, sessionId, agentId: settledAgentId, itemIds: batchItemIds, anchorIds: batchAnchorIds,
        cursorBefore, cursorAfter, messages: deltaMessages, replyExcerpt: summaryText, status: 'replied', source: 'cursor-slice',
      },
    }).catch(catchDirectVoid('settle-replied-saveThreadTurn'));
    const existingReceipt = await readDeliveryReceipt({ projectDir: projectReal, profileDir, batchId }).catch(catchDirectNull('settle-replied-readReceipt'));
    await recordSessionTurn({
      projectDir: projectReal, profileDir, projectId, sessionId,
      addedTokens: estimateTurnTokens({ promptText: existingReceipt?.messageText ?? '', deltaMessages, summaryText }),
      now: settleNow,
    }).catch(catchDirectVoid('settle-replied-recordSessionTurn'));
    if (existingReceipt) {
      await saveDeliveryReceipt({
        projectDir: projectReal, profileDir, projectId,
        receipt: { ...existingReceipt, turnId, state: 'replied', updatedAt: settleNow },
      }).catch(catchDirectVoid('settle-replied-saveReceipt'));
    }
    onMutated?.();
    settleDirectPresence({ presenceHub, agentId: settledAgentId, doc: outcome.doc });
    disposeQuietly(() => onObserverUpdate?.({
      sceneGroupId, agentId: settledAgentId ?? explicitAgentId, turnId, batchId,
      itemId: batchItemIds[0] ?? explicitItemId, sessionId,
      text: extractTurnReplyMarkdown(deltaMessages, 16000) || summaryText,
      status: 'done', updatedAt: settleNow, delta: deltaMessages,
    }), catchDirectVoid('settle-replied-onObserverUpdate'));
    disposeQuietly(
      () => onDirectSettled?.({ sessionId, agentId: settledAgentId, state: 'replied', turnId }),
      catchDirectVoid('settle-replied-onDirectSettled'),
    );
  }
  return { ok: true, state: 'replied', turnId, summary: summaryText, deltaMessages };
}

/** @param {Record<string, any>} ctx */
export async function settleDirectFailedOutcome(ctx) {
  const {
    finalWait, onFenced, runPureChangesMutation, readOptionalDoc, annotationsFile,
    syncCommentResolutions, restoreItemFromNotSentBatch, batchId, turnId, settleNow,
    projectReal, profileDir, projectId, sessionId, readDeliveryReceipt, saveDeliveryReceipt,
    onMutated, presenceHub, onObserverUpdate, onDirectSettled,
    sceneGroupId, explicitAgentId, explicitItemId,
  } = ctx;
  const reason = finalWait.state === 'timed_out' ? 'unproven' : (finalWait.state || 'wait_failed');
  const isUnconfirmedOutcome = reason === 'unproven';
  const nextDeliveryState = isUnconfirmedOutcome ? 'notified_unconfirmed' : 'failed_not_sent';
  const nextReceiptState = isUnconfirmedOutcome ? 'unconfirmed' : 'failed_not_sent';
  const errorMessage = buildDirectFailureMessage(reason, finalWait.message);
  if (reason === 'fenced') await onFenced?.();

  /** @type {any} */ let rollbackOutcome;
  try {
    rollbackOutcome = await runPureChangesMutation(async (/** @type {any} */ current) => {
      const source = await readOptionalDoc(annotationsFile).catch(catchDirectNull('settle-rollback-readAnnotations'));
      const synced = syncCommentResolutions(current, source?.data, settleNow);
      const batch = (synced.batches ?? []).find((/** @type {any} */ b) => b.batchId === batchId);
      if (!batch || !['notified', 'acked'].includes(batch.status)) {
        return { abort: true, decision: { rolledBack: false } };
      }
      const failedAgentId = batch.agentId ?? null;
      const failedTurnId = batch.turnId ?? turnId;
      const failedItemIds = (batch.frozenItems ?? []).map((/** @type {any} */ fi) => fi?.id).filter(Boolean);
      const failedAnchorIds = (batch.frozenItems ?? []).map((/** @type {any} */ fi) => fi?.anchorId).filter(Boolean);
      const nextItems = (synced.items ?? []).map((/** @type {any} */ item) => (
        item.activeBatchId === batchId ? restoreItemFromNotSentBatch(item, settleNow) : item
      ));
      const nextBatches = synced.batches.map((/** @type {any} */ entry) => (entry.batchId === batchId
        ? { ...entry, status: 'delivery_failed', deliveryState: nextDeliveryState, errorReason: reason, errorMessage, updatedAt: settleNow }
        : entry));
      return {
        nextDoc: { ...synced, items: nextItems, batches: nextBatches },
        decision: { rolledBack: true, failedAgentId, failedTurnId, failedItemIds, failedAnchorIds },
      };
    });
  } catch (error) {
    logDirectError('settle-rollback-persist', error);
    return { ok: false, state: 'persist_failed', errorMessage: '修改单回退落盘失败，请稍后重试' };
  }

  if (rollbackOutcome.persisted && rollbackOutcome.decision?.rolledBack) {
    const { failedAgentId, failedTurnId, failedItemIds, failedAnchorIds } = rollbackOutcome.decision;
    if (failedTurnId) {
      await saveThreadTurn({
        projectDir: projectReal, profileDir, projectId,
        turn: {
          turnId: failedTurnId, batchId, sessionId, agentId: failedAgentId ?? explicitAgentId,
          itemIds: failedItemIds, anchorIds: failedAnchorIds, status: 'failed', replyExcerpt: errorMessage,
        },
      }).catch(catchDirectVoid('settle-rollback-saveThreadTurn'));
    }
    const existingReceipt = await readDeliveryReceipt({ projectDir: projectReal, profileDir, batchId }).catch(catchDirectNull('settle-rollback-readReceipt'));
    if (existingReceipt) {
      await saveDeliveryReceipt({
        projectDir: projectReal, profileDir, projectId,
        receipt: { ...existingReceipt, state: nextReceiptState, errorReason: reason, updatedAt: settleNow },
      }).catch(catchDirectVoid('settle-rollback-saveReceipt'));
    }
    onMutated?.();
    settleDirectPresence({ presenceHub, agentId: failedAgentId, doc: rollbackOutcome.doc });
    if (failedTurnId) {
      disposeQuietly(() => onObserverUpdate?.({
        sceneGroupId, agentId: failedAgentId ?? explicitAgentId, turnId: failedTurnId, batchId,
        itemId: failedItemIds[0] ?? explicitItemId, sessionId, text: errorMessage, status: 'failed', updatedAt: settleNow,
      }), catchDirectVoid('settle-rollback-onObserverUpdate'));
    }
    disposeQuietly(
      () => onDirectSettled?.({ sessionId, agentId: failedAgentId, state: 'delivery_failed' }),
      catchDirectVoid('settle-rollback-onDirectSettled'),
    );
  }
  return { ok: false, state: reason, errorMessage };
}
