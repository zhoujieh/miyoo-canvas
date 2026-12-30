// @ts-check
import { randomUUID } from 'node:crypto';
import {
  buildDirectFailureMessage,
  createOrcaSessionCliExecutor,
  dispatchWithMode,
  isAbortLikeError,
  logDirectError,
  normalizeDeliveryMode,
  ORCA_DIRECT_MAX_CONCURRENT_WAITS,
  ORCA_DIRECT_MAX_WAIT_ROUNDS,
  ORCA_DIRECT_WAIT_TIMEOUT_SEC,
} from './domains/agents-host/orca-cli-exec.mjs';
import {
  settleDirectFailedOutcome,
  settleDirectRepliedOutcome,
  startAdaptiveDirectObserver,
} from './domains/agents-host/orca-observer-state.mjs';
import {
  aggregateSplitNotifyResults,
  enqueueQueuedDirectDelivery,
  resumePendingDirectWaitsForProject as resumePendingDirectWaitsHelper,
} from './orca-direct-queue.mjs';
import { normalizeOrcaSessionId } from './orca-workspace.mjs';

export {
  aggregateSplitNotifyResults,
  buildDirectFailureMessage,
  dispatchWithMode,
  enqueueQueuedDirectDelivery,
  normalizeDeliveryMode,
  ORCA_DIRECT_MAX_CONCURRENT_WAITS,
  ORCA_DIRECT_MAX_WAIT_ROUNDS,
  ORCA_DIRECT_WAIT_TIMEOUT_SEC,
};

/** @param {Record<string, any>} opts */
function createPureChangesMutatorRunner({ mutateAtomicChanges, retryAtomicChanges, changesFile, projectId, withInternalWrite }) {
  return async (/** @type {(current: any) => any} */ pureMutator) => {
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
    if (!saved) throw new Error('changes.json 原子落盘未返回结果');
    return { persisted: !aborted, doc: saved.data, etag: saved.etag ?? null, decision: committedDecision };
  };
}

/**
 * @param {ReturnType<typeof createOrcaSessionCliExecutor>} cliExec
 * @param {() => boolean} isClosed
 * @param {{ defaultTimeoutSec: number, defaultRounds: number }} defaults
 * @param {Record<string, any>} opts
 */
async function executeDirectWaitLifecycle(cliExec, isClosed, defaults, opts) {
  const {
    projectReal, profileDir, projectId, changesFile, annotationsFile,
    batchId, sessionId, requestId, environment = null, adapter,
    onMutated = null, presenceHub = null, onDirectSettled = null,
    retryAtomicChanges, mutateAtomicChanges = null, withInternalWrite = null,
    readOptionalDoc, syncCommentResolutions, restoreItemFromNotSentBatch,
    readDeliveryReceipt, saveDeliveryReceipt, onFenced = null,
    turnId: explicitTurnId = null, cursorBefore = null, sceneGroupId = null,
    agentId: explicitAgentId = null, itemId: explicitItemId = null,
    hasActiveSseClients = null, onObserverUpdate = null, signal,
    timeoutSec = defaults.defaultTimeoutSec, rounds = defaults.defaultRounds,
  } = opts;
  if (!adapter?.waitForRequest || !requestId) return null;

  const runPureChangesMutation = createPureChangesMutatorRunner({
    mutateAtomicChanges, retryAtomicChanges, changesFile, projectId, withInternalWrite,
  });
  const turnId = explicitTurnId || `turn_${batchId.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 40)}_${randomUUID().slice(0, 6)}`;

  const stopObserver = startAdaptiveDirectObserver({
    cliExec, adapter, sessionId, environment, signal, isClosed,
    hasActiveSseClients, onObserverUpdate, cursorBefore,
    projectReal, profileDir, projectId, turnId, batchId,
    sceneGroupId, explicitAgentId, explicitItemId,
  });

  /** @type {any} */ let finalWait = null;
  try {
    finalWait = await cliExec.runWaitRounds({
      adapter, requestId, changesFile, batchId, timeoutSec, rounds,
      environment, signal, isClosed, readOptionalDoc,
    });
  } finally {
    stopObserver();
  }
  if (isClosed() || signal?.aborted || !finalWait) return null;

  const settleNow = new Date().toISOString();
  const succeeded = Boolean(finalWait.ok && (finalWait.state === 'done' || finalWait.state === 'shared'));
  const baseSettleCtx = {
    cliExec, adapter, sessionId, cursorBefore, environment, signal,
    runPureChangesMutation, readOptionalDoc, annotationsFile, syncCommentResolutions,
    restoreItemFromNotSentBatch, batchId, turnId, settleNow,
    projectReal, profileDir, projectId, readDeliveryReceipt, saveDeliveryReceipt,
    onMutated, presenceHub, onObserverUpdate, onDirectSettled,
    sceneGroupId, explicitAgentId, explicitItemId,
  };
  return succeeded
    ? settleDirectRepliedOutcome(baseSettleCtx)
    : settleDirectFailedOutcome({ ...baseSettleCtx, finalWait, onFenced });
}

/** @param {Record<string, any>} ctx @param {any} params */
function startOrQueueSessionBatch(ctx, params) {
  const { isClosed, activeBySession, activeBatchIds, enqueueSessionTask, executeWaitAndSettle, runTrackedSessionBatch } = ctx;
  const sessionKey = normalizeOrcaSessionId(params?.sessionId) ?? params?.sessionId;
  if (isClosed() || !sessionKey || !params?.batchId) return null;
  const existing = activeBySession.get(sessionKey);
  if (existing) {
    if (existing.batchId !== params.batchId) {
      enqueueSessionTask({ sessionId: sessionKey, batchId: params.batchId, run: (/** @type {AbortSignal} */ signal) => executeWaitAndSettle({ ...params, signal }) });
      return null;
    }
    if (!existing.reserved) return null;
    existing.reserved = false;
    return runTrackedSessionBatch({ sessionKey, batchId: params.batchId, controller: existing.controller, task: (/** @type {AbortSignal} */ signal) => executeWaitAndSettle({ ...params, signal }), label: 'startBatchWait-reserved' });
  }
  const controller = new AbortController();
  activeBySession.set(sessionKey, { batchId: params.batchId, controller, reserved: false });
  activeBatchIds.add(params.batchId);
  return runTrackedSessionBatch({ sessionKey, batchId: params.batchId, controller, task: (/** @type {AbortSignal} */ signal) => executeWaitAndSettle({ ...params, signal }), label: 'startBatchWait' });
}

/**
 * 免 MCP 直发状态机管理器（`orca-direct`）：同会话串行排队、并发 wait 限流、自适应退避观察与原子结算
 * @param {{ waitTimeoutSec?: number, maxWaitRounds?: number, maxConcurrentWaits?: number }} [options]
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
  const cliExec = createOrcaSessionCliExecutor({ maxConcurrentWaits });
  let closed = false;

  /** @param {Promise<any>} promise */
  const trackPromise = promise => {
    inFlightPromises.add(promise);
    promise.finally(() => inFlightPromises.delete(promise));
    return promise;
  };

  /** @param {Record<string, any>} opts */
  const executeWaitAndSettle = opts => executeDirectWaitLifecycle(
    cliExec,
    () => closed,
    { defaultTimeoutSec: waitTimeoutSec, defaultRounds: maxWaitRounds },
    opts,
  );

  /** @param {{ sessionKey: string, batchId: string, controller: AbortController, task: (signal: AbortSignal) => Promise<any>, label: string }} runOpts */
  const runTrackedSessionBatch = ({ sessionKey, batchId, controller, task, label }) => trackPromise(
    Promise.resolve()
      .then(() => task(controller.signal))
      .catch(error => {
        if (!isAbortLikeError(error)) logDirectError(`${label}(${batchId})`, error);
        return null;
      })
      .finally(() => {
        activeBatchIds.delete(batchId);
        if (activeBySession.get(sessionKey)?.batchId === batchId) activeBySession.delete(sessionKey);
        drainSession(sessionKey);
      }),
  );

  /** @param {string} sessionKey */
  function drainSession(sessionKey) {
    if (closed || !sessionKey || activeBySession.has(sessionKey)) return;
    const queue = queueBySession.get(sessionKey);
    if (!queue || !queue.length) {
      queueBySession.delete(sessionKey);
      return;
    }
    const nextEntry = queue.shift();
    if (!queue.length) queueBySession.delete(sessionKey);
    if (!nextEntry) return;
    queuedBatchIds.delete(nextEntry.batchId);
    const controller = new AbortController();
    activeBySession.set(sessionKey, { batchId: nextEntry.batchId, controller, reserved: false });
    activeBatchIds.add(nextEntry.batchId);
    runTrackedSessionBatch({ sessionKey, batchId: nextEntry.batchId, controller, task: nextEntry.run, label: 'drainSession' });
  }

  /** @param {{ sessionId: any, batchId: any, run: (signal: AbortSignal) => any, mode?: string }} opts */
  function enqueueSessionTask({ sessionId, batchId, run, mode = 'enqueue' }) {
    if (closed) return false;
    const sessionKey = normalizeOrcaSessionId(sessionId) ?? sessionId;
    if (!sessionKey || !batchId || typeof run !== 'function') return false;
    if (normalizeDeliveryMode(mode) === 'steer') {
      const controller = new AbortController();
      trackPromise(Promise.resolve().then(() => run(controller.signal)).catch(error => {
        if (!isAbortLikeError(error)) logDirectError(`steerTask(${batchId})`, error);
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
    if (!activeBySession.has(sessionKey)) drainSession(sessionKey);
    return true;
  }

  function abortAndClearAll() {
    for (const entry of activeBySession.values()) entry.controller.abort();
    activeBySession.clear();
    queueBySession.clear();
    activeBatchIds.clear();
    queuedBatchIds.clear();
  }

  const batchCtx = {
    isClosed: () => closed,
    activeBySession,
    activeBatchIds,
    enqueueSessionTask,
    executeWaitAndSettle,
    runTrackedSessionBatch,
  };

  return {
    hasActiveForSession: (/** @type {any} */ sid) => Boolean((normalizeOrcaSessionId(sid) ?? sid) && activeBySession.has(normalizeOrcaSessionId(sid) ?? sid)),
    isActiveBatch: (/** @type {any} */ batchId) => Boolean(batchId && (activeBatchIds.has(batchId) || queuedBatchIds.has(batchId))),
    reserveSession(/** @type {any} */ sessionId, /** @type {any} */ batchId) {
      const sessionKey = normalizeOrcaSessionId(sessionId) ?? sessionId;
      if (closed || !sessionKey || !batchId || activeBySession.has(sessionKey)) return false;
      activeBySession.set(sessionKey, { batchId, controller: new AbortController(), reserved: true });
      activeBatchIds.add(batchId);
      return true;
    },
    releaseReservation(/** @type {any} */ sessionId, /** @type {any} */ batchId) {
      const sessionKey = normalizeOrcaSessionId(sessionId) ?? sessionId;
      const current = sessionKey ? activeBySession.get(sessionKey) : null;
      if (current?.batchId === batchId && current.reserved) {
        activeBySession.delete(sessionKey);
        activeBatchIds.delete(batchId);
        drainSession(sessionKey);
      }
    },
    startBatchWait: (/** @type {any} */ params) => startOrQueueSessionBatch(batchCtx, params),
    enqueueSessionTask,
    dispatchWithMode,
    sendWithMode: (/** @type {Record<string, any>} */ opts = {}) => dispatchWithMode(opts),
    captureSessionCursor: cliExec.captureSessionCursor,
    executeWaitAndSettle,
    async waitForIdle() {
      while (inFlightPromises.size > 0) await Promise.allSettled([...inFlightPromises]);
    },
    close() { closed = true; abortAndClearAll(); },
    reset() { abortAndClearAll(); closed = false; },
  };
}

export const defaultOrcaDirectManager = createOrcaDirectManager();

/** @param {Record<string, any>} [options] */
export function resumePendingDirectWaitsForProject(options = {}) {
  return resumePendingDirectWaitsHelper({
    directManager: defaultOrcaDirectManager,
    ...options,
  });
}
