// @ts-check
import { randomUUID } from 'node:crypto';
import { disposeQuietly, formatErrorMessage } from '@miyoo/schema/errors';
import { recordSessionTurn } from './agent-sessions.mjs';
import { resolveHostAdapter } from './host-wakeup.mjs';
import {
  aggregateSplitNotifyResults,
  enqueueQueuedDirectDelivery,
  resumePendingDirectWaitsForProject as resumePendingDirectWaitsHelper,
  settleDirectPresence,
} from './orca-direct-queue.mjs';
import {
  createConcurrencyLimiter,
  normalizeOrcaSessionId,
  sanitizeOrcaCliErrorMessage,
} from './orca-workspace.mjs';
import { redactHeadersAndSecrets } from './public-proxy-policy.mjs';
import {
  computeMessageCursor,
  extractSessionMessages, extractTurnReplyExcerpt, extractTurnReplyMarkdown, hasCursorAnchorMatch, saveThreadTurn, sliceIncrementalMessages,
} from './thread-store.mjs';

function logDirectError(/** @type {string} */ scope, /** @type {unknown} */ error) {
  console.warn(`[miyoo-orca-direct] ${scope}: ${redactHeadersAndSecrets(formatErrorMessage(error))}`);
}
const catchDirectVoid = (/** @type {string} */ scope) => (/** @type {unknown} */ error) => logDirectError(scope, error);
const catchDirectNull = (/** @type {string} */ scope) => (/** @type {unknown} */ error) => { logDirectError(scope, error); return null; };

export { aggregateSplitNotifyResults, enqueueQueuedDirectDelivery };

export const ORCA_DIRECT_WAIT_TIMEOUT_SEC = 600;
export const ORCA_DIRECT_MAX_WAIT_ROUNDS = 12;
export const ORCA_DIRECT_MAX_CONCURRENT_WAITS = 3;
export const ORCA_DIRECT_INITIAL_READ_LIMIT = 40;
export const ORCA_DIRECT_OBSERVER_READ_LIMIT = 30;
export const ORCA_DIRECT_EXPANDED_READ_LIMIT = 160;
export const READ_OBSERVER_BACKOFF_MS = Object.freeze([2000, 4000, 8000, 15000]);

export function normalizeDeliveryMode(/** @type {unknown} */ mode) {
  return mode === 'steer' ? 'steer' : 'enqueue';
}

/** @param {Record<string, any>} [opts] */
export async function dispatchWithMode({
  adapter,
  routing,
  text,
  mode = 'enqueue',
  retryRequestId = null,
  subject = undefined,
  type = undefined,
} = {}) {
  const normalizedMode = normalizeDeliveryMode(mode ?? routing?.mode);
  const effectiveRouting = {
    ...routing,
    mode: normalizedMode,
    now: normalizedMode === 'steer' || Boolean(routing?.now),
  };
  const resolvedAdapter = typeof adapter?.sendToTarget === 'function' ? adapter : resolveHostAdapter(adapter);
  return resolvedAdapter.sendToTarget(effectiveRouting, {
    text,
    mode: normalizedMode,
    retryRequestId,
    subject,
    type,
  });
}

/** @param {{ promptText?: any, deltaMessages?: any[], summaryText?: any }} [opts] */
function estimateTurnTokens({ promptText = '', deltaMessages = [], summaryText = '' } = {}) {
  const promptChars = typeof promptText === 'string' ? promptText.length : 0;
  let deltaChars = 0;
  if (Array.isArray(deltaMessages) && deltaMessages.length > 0) {
    for (const msg of deltaMessages) {
      if (typeof msg?.text === 'string') deltaChars += msg.text.length;
    }
  }
  const replyChars = deltaChars > 0 ? deltaChars : (typeof summaryText === 'string' ? summaryText.length : 0);
  return Math.max(1, Math.ceil((promptChars + replyChars) / 3));
}

export function buildDirectFailureMessage(/** @type {string} */ state, /** @type {any} */ rawMessage = null) {
  if (state === 'refused') {
    return '当前会话拒绝了本次请求，已退回待发送，请换个会话重试';
  }
  if (state === 'fenced') {
    return '当前会话已重置，已退回待发送，请重新选择会话重试';
  }
  if (state === 'unproven') {
    return '暂未确认会话是否收到消息，已退回待发送，请换个会话重试';
  }
  const cleanMsg = sanitizeOrcaCliErrorMessage(rawMessage ?? '', 160);
  return cleanMsg
    ? `发送未完成（${cleanMsg}），已退回待发送，请换个会话重试`
    : '发送超时未响应，已退回待发送，请换个会话重试';
}

/**
 * 免 MCP 直发状态机管理器（`orca-direct`）：
 * - 同一会话同一时间仅允许 1 个直发批次在跑，后续自动排队；
 * - 限制并发 wait 上限（≤ 3，为交互命令预留总上限 4 中的余量）；
 * - 收到 accepted 后后台运行 `orca agent wait <requestId>`（最长 600s，超时续等，不定时轮询）；
 * - `done + success` 后 `orca agent read` 提取最后一段助手回复作为摘要，将条目推进为 `replied`（「Agent 已回复，待你验收」，绝不直接标成 `done`）；
 * - `refused / fenced / unproven` 或失败结果时将批次退回「待发送」并明确提示用户改发或改绑。
 */
export function createOrcaDirectManager({
  waitTimeoutSec = ORCA_DIRECT_WAIT_TIMEOUT_SEC,
  maxWaitRounds = ORCA_DIRECT_MAX_WAIT_ROUNDS,
  maxConcurrentWaits = ORCA_DIRECT_MAX_CONCURRENT_WAITS,
} = {}) {
  /** @type {Map<string, any>} */ const activeBySession = new Map();
  /** @type {Map<string, any[]>} */ const queueBySession = new Map();
  /** @type {Set<string>} */ const activeBatchIds = new Set();
  /** @type {Set<string>} */ const queuedBatchIds = new Set();
  /** @type {Set<Promise<any>>} */ const inFlightPromises = new Set();
  const waitLimiter = createConcurrencyLimiter(maxConcurrentWaits, {
    maxQueueSize: 64,
    queueTimeoutMs: 0,
  });
  const readObserverLimiter = createConcurrencyLimiter(1, {
    maxQueueSize: 32,
    queueTimeoutMs: 0,
  });
  let closed = false;

  /** @param {Record<string, any>} [opts] */
  async function readIncrementalSessionMessages({
    adapter,
    sessionId,
    initialLimit = ORCA_DIRECT_INITIAL_READ_LIMIT,
    cursorBefore = null,
    environment = null,
    signal = null,
  } = {}) {
    if (!adapter || typeof adapter.readSession !== 'function' || !sessionId) {
      return { ok: false, readRes: null, allMessages: [], deltaMessages: [], cursorAfter: null };
    }
    let readRes = await readObserverLimiter.run(
      () => adapter.readSession({ sessionId, limit: initialLimit, environment, signal }),
      { signal },
    );
    if (!readRes?.ok) {
      return { ok: false, readRes, allMessages: [], deltaMessages: [], cursorAfter: null };
    }
    let allMessages = extractSessionMessages(readRes.raw ?? readRes);
    if (
      cursorBefore
      && !hasCursorAnchorMatch(allMessages, cursorBefore)
      && allMessages.length >= initialLimit
      && ORCA_DIRECT_EXPANDED_READ_LIMIT > initialLimit
    ) {
      const expanded = await readObserverLimiter.run(
        () => adapter.readSession({ sessionId, limit: ORCA_DIRECT_EXPANDED_READ_LIMIT, environment, signal }),
        { signal },
      ).catch(error => {
        if (/** @type {any} */ (error)?.name !== 'AbortError' && /** @type {any} */ (error)?.code !== 'ABORT_ERR') {
          logDirectError('readSession-expanded', error);
        }
        return null;
      });
      if (expanded?.ok) {
        readRes = expanded;
        allMessages = extractSessionMessages(expanded.raw ?? expanded);
      }
    }
    const cursorAfter = allMessages.length ? computeMessageCursor(allMessages) : null;
    const deltaMessages = cursorBefore
      ? sliceIncrementalMessages(allMessages, cursorBefore)
      : allMessages;
    return { ok: true, readRes, allMessages, deltaMessages, cursorAfter };
  }

  /** @param {Record<string, any>} [opts] */
  async function captureSessionCursor({ adapter, sessionId, environment = null, signal = null } = {}) {
    if (!adapter || typeof adapter.readSession !== 'function' || !sessionId) return null;
    try {
      const readRes = await readObserverLimiter.run(
        () => adapter.readSession({ sessionId, limit: ORCA_DIRECT_INITIAL_READ_LIMIT, environment, signal }),
        { signal },
      );
      if (!readRes?.ok) return null;
      const raw = readRes.raw ?? readRes;
      const root = raw?.result && typeof raw.result === 'object' ? raw.result : raw;
      const hasEntries = Array.isArray(root?.entries) || Array.isArray(root?.messages);
      if (!hasEntries) return null;
      return computeMessageCursor(extractSessionMessages(raw));
    } catch {
      return null;
    }
  }

  function trackPromise(/** @type {Promise<any>} */ promise) {
    inFlightPromises.add(promise);
    promise.finally(() => inFlightPromises.delete(promise));
    return promise;
  }

  function drainSession(/** @type {string} */ sessionKey) {
    if (closed || !sessionKey || activeBySession.has(sessionKey)) return;
    const queue = queueBySession.get(sessionKey);
    if (!queue || !queue.length) {
      queueBySession.delete(sessionKey);
      return;
    }
    const nextEntry = queue.shift();
    if (!queue.length) queueBySession.delete(sessionKey);
    if (nextEntry) {
      queuedBatchIds.delete(nextEntry.batchId);
      const controller = new AbortController();
      activeBySession.set(sessionKey, { batchId: nextEntry.batchId, controller, reserved: false });
      activeBatchIds.add(nextEntry.batchId);
      trackPromise(
        Promise.resolve()
          .then(() => nextEntry.run(controller.signal))
          .catch(error => {
            if (/** @type {any} */ (error)?.name !== 'AbortError' && /** @type {any} */ (error)?.code !== 'ABORT_ERR') {
              logDirectError(`drainSession(${nextEntry.batchId})`, error);
            }
          })
          .finally(() => {
            activeBatchIds.delete(nextEntry.batchId);
            if (activeBySession.get(sessionKey)?.batchId === nextEntry.batchId) {
              activeBySession.delete(sessionKey);
            }
            drainSession(sessionKey);
          }),
      );
    }
  }

  /** @param {Record<string, any>} opts */
  async function executeWaitAndSettle({
    projectReal,
    profileDir,
    projectId,
    changesFile,
    annotationsFile,
    batchId,
    sessionId,
    requestId,
    environment = null,
    adapter,
    onMutated = null,
    presenceHub = null,
    onDirectSettled = null,
    retryAtomicChanges,
    mutateAtomicChanges = null,
    withInternalWrite = null,
    readOptionalDoc,
    syncCommentResolutions,
    restoreItemFromNotSentBatch,
    readDeliveryReceipt,
    saveDeliveryReceipt,
    onFenced = null,
    turnId: explicitTurnId = null,
    cursorBefore = null,
    sceneGroupId = null,
    agentId: explicitAgentId = null,
    itemId: explicitItemId = null,
    hasActiveSseClients = null,
    onObserverUpdate = null,
    onSessionReplaced: _onSessionReplaced = null,
    signal,
    timeoutSec = waitTimeoutSec,
    rounds = maxWaitRounds,
  }) {
    if (!adapter?.waitForRequest || !requestId) return null;
    const runPureChangesMutation = async (/** @type {(current: any) => any} */ pureMutator) => {
      if (typeof mutateAtomicChanges === 'function') {
        return mutateAtomicChanges({ changesFile, projectId, withInternalWrite, mutator: pureMutator });
      }
      let committedDecision = null;
      let aborted = false;
      const saved = await retryAtomicChanges({
        changesFile,
        projectId,
        withInternalWrite,
        mutator: async (/** @type {any} */ current) => {
          const step = await pureMutator(current);
          committedDecision = step.decision;
          aborted = Boolean(step.abort);
          return aborted ? current : step.nextDoc;
        },
      });
      if (!saved) {
        throw new Error('changes.json 原子落盘未返回结果');
      }
      return { persisted: !aborted, doc: saved.data, etag: saved.etag ?? null, decision: committedDecision };
    };
    const turnId = explicitTurnId || `turn_${batchId.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 40)}_${randomUUID().slice(0, 6)}`;

    // 仅在存在活跃轮次、活跃 SSE 客户端且有观察回调时按需自适应退避观察（无活跃客户端零调用）
    let observerStopped = false;
    /** @type {ReturnType<typeof setTimeout> | null} */ let observerTimer = null;
    let observerStep = 0;
    let observerCursor = cursorBefore;
    let lastObserverText = '';
    /** @type {any[]} */ const accumulatedObserverMessages = [];
    const scheduleObserver = () => {
      if (observerStopped || closed || signal?.aborted || typeof adapter.readSession !== 'function') return;
      if (typeof hasActiveSseClients !== 'function' || !hasActiveSseClients()) return;
      if (typeof onObserverUpdate !== 'function') return;
      const delayMs = READ_OBSERVER_BACKOFF_MS[Math.min(observerStep, READ_OBSERVER_BACKOFF_MS.length - 1)];
      observerTimer = setTimeout(async () => {
        observerTimer = null;
        if (observerStopped || closed || signal?.aborted || !hasActiveSseClients()) return;
        let hasNewSlice = false;
        try {
          const obs = await readIncrementalSessionMessages({
            adapter,
            sessionId,
            initialLimit: ORCA_DIRECT_OBSERVER_READ_LIMIT,
            cursorBefore: observerCursor,
            environment,
            signal,
          });
          if (obs.ok && Array.isArray(obs.deltaMessages) && obs.deltaMessages.length > 0) {
            hasNewSlice = true;
            observerCursor = obs.cursorAfter ?? observerCursor;
            accumulatedObserverMessages.push(...obs.deltaMessages);
            const text = extractTurnReplyMarkdown(accumulatedObserverMessages, 16000);
            if (text !== lastObserverText || obs.deltaMessages.length > 0) {
              lastObserverText = text;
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
                  cursorAfter: observerCursor,
                  messages: accumulatedObserverMessages.slice(-ORCA_DIRECT_EXPANDED_READ_LIMIT),
                  replyExcerpt: text.slice(0, 400),
                  status: 'streaming',
                  source: 'cursor-slice',
                },
              }).catch(error => logDirectError('observer-saveThreadTurn', error));
              onObserverUpdate({
                sceneGroupId,
                agentId: explicitAgentId,
                turnId,
                batchId,
                itemId: explicitItemId,
                sessionId,
                text,
                status: 'streaming',
                updatedAt: new Date().toISOString(),
                delta: obs.deltaMessages,
              });
            }
          }
        } catch { /* ignore observer transient errors */ }
        observerStep = hasNewSlice ? 0 : Math.min(observerStep + 1, READ_OBSERVER_BACKOFF_MS.length - 1);
        scheduleObserver();
      }, delayMs);
      observerTimer.unref?.();
    };
    scheduleObserver();

    /** @type {any} */ let finalWait = null;
    try {
      for (let round = 0; round < rounds; round += 1) {
        if (closed || signal?.aborted) return null;
        const currentDoc = await readOptionalDoc(changesFile).catch(catchDirectNull('wait-loop-readOptionalDoc'));
        const currentBatch = currentDoc?.data?.batches?.find((/** @type {any} */ b) => b.batchId === batchId);
        if (!currentBatch || !['notified', 'acked'].includes(currentBatch.status)) {
          return null;
        }

        let waitRes;
        try {
          waitRes = await waitLimiter.run(
            () => adapter.waitForRequest({ requestId, timeoutSec, environment, signal }),
            { signal },
          );
        } catch (error) {
          if (/** @type {any} */ (error)?.name === 'AbortError' || /** @type {any} */ (error)?.code === 'ABORT_ERR' || closed || signal?.aborted) {
            return null;
          }
          waitRes = { ok: false, state: 'error', message: /** @type {Error} */ (error)?.message ?? '等待失败' };
        }

        if (waitRes?.state === 'timed_out') {
          finalWait = waitRes;
          continue;
        }
        finalWait = waitRes;
        break;
      }
    } finally {
      observerStopped = true;
      if (observerTimer) clearTimeout(observerTimer);
    }

    if (closed || signal?.aborted || !finalWait) return null;

    const settleNow = new Date().toISOString();
    const succeeded = Boolean(finalWait.ok && (finalWait.state === 'done' || finalWait.state === 'shared'));

    if (succeeded) {
      let replySummary = '';
      /** @type {any[]} */ let deltaMessages = [];
      /** @type {any} */ let cursorAfter = null;
      if (typeof adapter.readSession === 'function') {
        try {
          const inc = await readIncrementalSessionMessages({
            adapter,
            sessionId,
            initialLimit: ORCA_DIRECT_INITIAL_READ_LIMIT,
            cursorBefore,
            environment,
            signal,
          });
          if (inc.ok) {
            cursorAfter = inc.cursorAfter;
            deltaMessages = inc.deltaMessages;
            const slicedExcerpt = extractTurnReplyExcerpt(deltaMessages, 400);
            replySummary = slicedExcerpt || (typeof inc.readRes?.reply === 'string' && (!cursorBefore || !inc.allMessages.length) ? inc.readRes.reply.trim() : '');
          }
        } catch (error) {
          if (/** @type {any} */ (error)?.name === 'AbortError' || /** @type {any} */ (error)?.code === 'ABORT_ERR') return null;
        }
      }
      const summaryText = replySummary || 'Agent 已回复，请前往 Orca 会话查看并验收';

      /** @type {any} */ let outcome;
      try {
        outcome = await runPureChangesMutation(async current => {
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
          const batchAnchorIds = (batch.frozenItems ?? []).map((/** @type {any} */ fi) => fi.anchorId).filter(Boolean);
          const nextItems = (synced.items ?? []).map((/** @type {any} */ item) => {
            if (!frozenIds.has(item.id) && item.activeBatchId !== batchId) return item;
            if (item.status === 'verified' || item.legacyResolved) return item;
            // MCP `miyoo_report_changes` 逐项回执优先覆写，不降级已 done 的精准摘要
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
          itemId: batchItemIds[0] ?? explicitItemId, sessionId, text: extractTurnReplyMarkdown(deltaMessages, 16000) || summaryText, status: 'done', updatedAt: settleNow, delta: deltaMessages,
        }), catchDirectVoid('settle-replied-onObserverUpdate'));
        disposeQuietly(
          () => onDirectSettled?.({ sessionId, agentId: settledAgentId, state: 'replied', turnId }),
          catchDirectVoid('settle-replied-onDirectSettled'),
        );
      }
      return { ok: true, state: 'replied', turnId, summary: summaryText, deltaMessages };
    }

    // refused / fenced / unproven / wait failed -> 批次退回「待发送」并明确提示用户改发或改绑
    const reason = finalWait.state === 'timed_out' ? 'unproven' : (finalWait.state || 'wait_failed');
    const isUnconfirmedOutcome = reason === 'unproven';
    const nextDeliveryState = isUnconfirmedOutcome ? 'notified_unconfirmed' : 'failed_not_sent';
    const nextReceiptState = isUnconfirmedOutcome ? 'unconfirmed' : 'failed_not_sent';
    const errorMessage = buildDirectFailureMessage(reason, finalWait.message);

    if (reason === 'fenced') {
      await onFenced?.();
    }

    /** @type {any} */ let rollbackOutcome;
    try {
      rollbackOutcome = await runPureChangesMutation(async current => {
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
          turn: { turnId: failedTurnId, batchId, sessionId, agentId: failedAgentId ?? explicitAgentId, itemIds: failedItemIds, anchorIds: failedAnchorIds, status: 'failed', replyExcerpt: errorMessage },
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

  /** @param {{ sessionId: any, batchId: any, run: (signal: AbortSignal) => any, mode?: string }} opts */
  function enqueueSessionTask({ sessionId, batchId, run, mode = 'enqueue' }) {
    if (closed) return false;
    const sessionKey = normalizeOrcaSessionId(sessionId) ?? sessionId;
    if (!sessionKey || !batchId || typeof run !== 'function') return false;
    if (normalizeDeliveryMode(mode) === 'steer') {
      const controller = new AbortController();
      trackPromise(Promise.resolve().then(() => run(controller.signal)).catch(error => {
        if (/** @type {any} */ (error)?.name !== 'AbortError' && /** @type {any} */ (error)?.code !== 'ABORT_ERR') {
          logDirectError(`steerTask(${batchId})`, error);
        }
      }));
      return true;
    }
    let queue = queueBySession.get(sessionKey);
    if (!queue) {
      queue = [];
      queueBySession.set(sessionKey, queue);
    }
    queuedBatchIds.add(batchId);
    queue.push({ batchId, run });
    if (!activeBySession.has(sessionKey)) {
      drainSession(sessionKey);
    }
    return true;
  }

  return {
    hasActiveForSession(/** @type {any} */ sessionId) {
      const key = normalizeOrcaSessionId(sessionId) ?? sessionId;
      return Boolean(key && activeBySession.has(key));
    },
    isActiveBatch(/** @type {any} */ batchId) {
      return Boolean(batchId && (activeBatchIds.has(batchId) || queuedBatchIds.has(batchId)));
    },
    reserveSession(/** @type {any} */ sessionId, /** @type {any} */ batchId) {
      if (closed) return false;
      const sessionKey = normalizeOrcaSessionId(sessionId) ?? sessionId;
      if (!sessionKey || !batchId) return false;
      if (activeBySession.has(sessionKey)) return false;
      activeBySession.set(sessionKey, { batchId, controller: new AbortController(), reserved: true });
      activeBatchIds.add(batchId);
      return true;
    },
    releaseReservation(/** @type {any} */ sessionId, /** @type {any} */ batchId) {
      const sessionKey = normalizeOrcaSessionId(sessionId) ?? sessionId;
      if (!sessionKey || !batchId) return;
      const current = activeBySession.get(sessionKey);
      if (current?.batchId === batchId && current.reserved) {
        activeBySession.delete(sessionKey);
        activeBatchIds.delete(batchId);
        drainSession(sessionKey);
      }
    },
    startBatchWait(/** @type {any} */ params) {
      if (closed) return null;
      const sessionKey = normalizeOrcaSessionId(params.sessionId) ?? params.sessionId;
      if (!sessionKey || !params.batchId) return null;
      const existing = activeBySession.get(sessionKey);
      if (existing) {
        if (existing.batchId !== params.batchId) {
          // 同会话已有其他 active 批次：改为入队串行，绝不覆盖在途 controller
          enqueueSessionTask({
            sessionId: sessionKey,
            batchId: params.batchId,
            run: (/** @type {any} */ signal) => executeWaitAndSettle({ ...params, signal }),
          });
          return null;
        }
        if (!existing.reserved) {
          return null;
        }
        existing.reserved = false;
        const { controller } = existing;
        return trackPromise(
          executeWaitAndSettle({ ...params, signal: controller.signal })
            .catch(error => {
              logDirectError(`startBatchWait-reserved(${params.batchId})`, error);
              return null;
            })
            .finally(() => {
              activeBatchIds.delete(params.batchId);
              if (activeBySession.get(sessionKey)?.batchId === params.batchId) {
                activeBySession.delete(sessionKey);
              }
              drainSession(sessionKey);
            }),
        );
      }
      const controller = new AbortController();
      activeBySession.set(sessionKey, { batchId: params.batchId, controller, reserved: false });
      activeBatchIds.add(params.batchId);
      return trackPromise(
        executeWaitAndSettle({ ...params, signal: controller.signal })
          .catch(error => {
            logDirectError(`startBatchWait(${params.batchId})`, error);
            return null;
          })
          .finally(() => {
            activeBatchIds.delete(params.batchId);
            if (activeBySession.get(sessionKey)?.batchId === params.batchId) {
              activeBySession.delete(sessionKey);
            }
            drainSession(sessionKey);
          }),
      );
    },
    enqueueSessionTask,
    dispatchWithMode,
    /** @param {Record<string, any>} [opts] */
    sendWithMode({ adapter, routing, text, mode = 'enqueue', retryRequestId = null, subject = undefined, type = undefined } = {}) {
      return dispatchWithMode({ adapter, routing, text, mode, retryRequestId, subject, type });
    },
    captureSessionCursor,
    executeWaitAndSettle,
    async waitForIdle() {
      while (inFlightPromises.size > 0) {
        await Promise.allSettled([...inFlightPromises]);
      }
    },
    close() {
      closed = true;
      for (const entry of activeBySession.values()) {
        entry.controller.abort();
      }
      activeBySession.clear();
      queueBySession.clear();
      activeBatchIds.clear();
      queuedBatchIds.clear();
    },
    reset() {
      for (const entry of activeBySession.values()) {
        entry.controller.abort();
      }
      activeBySession.clear();
      queueBySession.clear();
      activeBatchIds.clear();
      queuedBatchIds.clear();
      closed = false;
    },
  };
}

export const defaultOrcaDirectManager = createOrcaDirectManager();

export function resumePendingDirectWaitsForProject(/** @type {Record<string, any>} */ options = {}) {
  return resumePendingDirectWaitsHelper({
    directManager: defaultOrcaDirectManager,
    ...options,
  });
}

