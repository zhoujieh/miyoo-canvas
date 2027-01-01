// @ts-check
import { formatErrorMessage } from '@miyoo/schema/errors';
import { resolveHostAdapter } from './host-wakeup.mjs';
import {
  createConcurrencyLimiter,
  sanitizeOrcaCliErrorMessage,
} from './orca-workspace.mjs';
import { redactHeadersAndSecrets } from '../security-public/public-proxy-policy.mjs';
import {
  computeMessageCursor,
  extractSessionMessages,
  extractTurnReplyExcerpt,
  hasCursorAnchorMatch,
  sliceIncrementalMessages,
} from '../storage/thread-store.mjs';

export const ORCA_DIRECT_WAIT_TIMEOUT_SEC = 600;
export const ORCA_DIRECT_MAX_WAIT_ROUNDS = 12;
export const ORCA_DIRECT_MAX_CONCURRENT_WAITS = 3;
export const ORCA_DIRECT_INITIAL_READ_LIMIT = 40;
export const ORCA_DIRECT_OBSERVER_READ_LIMIT = 30;
export const ORCA_DIRECT_EXPANDED_READ_LIMIT = 160;

/** @param {string} scope @param {unknown} error */
export function logDirectError(scope, error) {
  console.warn(`[miyoo-orca-direct] ${scope}: ${redactHeadersAndSecrets(formatErrorMessage(error))}`);
}

/** @param {string} scope */
export const catchDirectVoid = scope => (/** @type {unknown} */ error) => logDirectError(scope, error);

/** @param {string} scope */
export const catchDirectNull = scope => (/** @type {unknown} */ error) => {
  logDirectError(scope, error);
  return null;
};

/** @param {unknown} mode */
export function normalizeDeliveryMode(mode) {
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
export function estimateTurnTokens({ promptText = '', deltaMessages = [], summaryText = '' } = {}) {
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

/** @param {string} state @param {any} [rawMessage] */
export function buildDirectFailureMessage(state, rawMessage = null) {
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

/** @param {any} error */
export function isAbortLikeError(error) {
  return error?.name === 'AbortError' || error?.code === 'ABORT_ERR';
}

/** @param {ReturnType<typeof createConcurrencyLimiter>} readObserverLimiter @param {Record<string, any>} [opts] */
async function readIncrementalWithLimiter(readObserverLimiter, {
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
      if (!isAbortLikeError(error)) logDirectError('readSession-expanded', error);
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

/** @param {ReturnType<typeof createConcurrencyLimiter>} waitLimiter @param {Record<string, any>} opts */
async function runWaitRoundsWithLimiter(waitLimiter, {
  adapter, requestId, changesFile, batchId, timeoutSec, rounds,
  environment, signal, isClosed, readOptionalDoc,
}) {
  /** @type {any} */ let finalWait = null;
  for (let round = 0; round < rounds; round += 1) {
    if (isClosed() || signal?.aborted) return null;
    const currentDoc = await readOptionalDoc(changesFile).catch(catchDirectNull('wait-loop-readOptionalDoc'));
    const currentBatch = currentDoc?.data?.batches?.find((/** @type {any} */ b) => b.batchId === batchId);
    if (!currentBatch || !['notified', 'acked'].includes(currentBatch.status)) return null;

    let waitRes;
    try {
      waitRes = await waitLimiter.run(
        () => adapter.waitForRequest({ requestId, timeoutSec, environment, signal }),
        { signal },
      );
    } catch (error) {
      if (isAbortLikeError(error) || isClosed() || signal?.aborted) return null;
      waitRes = { ok: false, state: 'error', message: /** @type {Error} */ (error)?.message ?? '等待失败' };
    }

    finalWait = waitRes;
    if (waitRes?.state === 'timed_out') continue;
    break;
  }
  return finalWait;
}

/**
 * 创建受并发限流器保护的 Orca 会话读取与请求等待执行器
 * @param {{ maxConcurrentWaits?: number }} [options]
 */
export function createOrcaSessionCliExecutor({
  maxConcurrentWaits = ORCA_DIRECT_MAX_CONCURRENT_WAITS,
} = {}) {
  const waitLimiter = createConcurrencyLimiter(maxConcurrentWaits, {
    maxQueueSize: 64,
    queueTimeoutMs: 0,
  });
  const readObserverLimiter = createConcurrencyLimiter(1, {
    maxQueueSize: 32,
    queueTimeoutMs: 0,
  });

  /** @param {Record<string, any>} [opts] */
  const readIncrementalSessionMessages = (opts = {}) => readIncrementalWithLimiter(readObserverLimiter, opts);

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

  /** @param {Record<string, any>} opts */
  const runWaitRounds = opts => runWaitRoundsWithLimiter(waitLimiter, opts);

  /** @param {Record<string, any>} opts */
  async function readSettledReply({ adapter, sessionId, cursorBefore, environment, signal }) {
    let replySummary = '';
    /** @type {any[]} */ let deltaMessages = [];
    /** @type {any} */ let cursorAfter = null;
    if (typeof adapter?.readSession === 'function') {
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
        if (isAbortLikeError(error)) return { aborted: true, summaryText: '', deltaMessages: [], cursorAfter: null };
      }
    }
    return {
      aborted: false,
      summaryText: replySummary || 'Agent 已回复，请前往 Orca 会话查看并验收',
      deltaMessages,
      cursorAfter,
    };
  }

  return {
    readIncrementalSessionMessages,
    captureSessionCursor,
    runWaitRounds,
    readSettledReply,
  };
}
