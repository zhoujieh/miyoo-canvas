// @ts-check
import { disposeQuietly, formatErrorMessage } from '@miyoo/schema/errors';
import { formatConflictMessage } from './footprint.mjs';

export const MAX_HISTORY_STEPS = 100;
export const DEFAULT_COALESCE_WINDOW_MS = 1500;

/** @param {unknown} value */
function normalizeActorKind(value) {
  return value === 'agent' ? 'agent' : 'human';
}

/**
 * @param {any} command
 * @param {string | undefined} actorFilter
 */
function matchesActor(command, actorFilter) {
  if (!actorFilter || actorFilter === 'all') return true;
  return normalizeActorKind(command?.actorKind) === actorFilter;
}

/**
 * @param {any[]} stack
 * @param {string | undefined} actorFilter
 */
function findLastMatchingIndex(stack, actorFilter) {
  for (let i = stack.length - 1; i >= 0; i -= 1) {
    if (matchesActor(stack[i], actorFilter)) return i;
  }
  return -1;
}

/**
 * @template T
 * @param {T[]} list
 * @param {number} idx
 * @returns {T[]}
 */
function removeAt(list, idx) {
  return [...list.slice(0, idx), ...list.slice(idx + 1)];
}

/**
 * 统一单时间线画布撤销/重做引擎：
 * - 唯一内存态 past[] / future[]（上限 100 步），绝不持久化到 localStorage/sessionStorage；
 * - 支持命令级 `actorKind: 'human' | 'agent'`（默认 `'human'`）：人类撤销/重做自动跳过并保留交错的 Agent 操作；
 * - 非重入 FIFO 串行队列：保存中触发撤销/重做按序串行执行；
 * - 实体+字段级精确足迹校验：真冲突时弹出已失效步骤；外部 Agent 修改无关节点时跳过冲突、保留 Agent 成果。
 * @param {{
 *   maxSteps?: number,
 *   coalesceWindowMs?: number,
 *   getSnapshot?: () => any,
 *   onEvict?: ((evicted: any[], remaining: { past: any[], future: any[] }) => void) | null,
 *   onAfterRestore?: ((command: any, meta: { redo: boolean, result: any }) => any) | null,
 *   onNotice?: ((message: string, meta?: any) => void) | null,
 *   now?: () => number,
 * }} [options]
 */
export function createHistoryEngine({
  maxSteps = MAX_HISTORY_STEPS,
  coalesceWindowMs = DEFAULT_COALESCE_WINDOW_MS,
  getSnapshot = () => ({ data: null, etags: {} }),
  onEvict = null,
  onAfterRestore = null,
  onNotice = null,
  now = () => Date.now(),
} = {}) {
  /** @type {any[]} */
  let past = [];
  /** @type {any[]} */
  let future = [];
  let pendingCount = 0;
  /** @type {Promise<void>} */
  let queue = Promise.resolve();
  /** @type {Set<(state: any) => void>} */
  const listeners = new Set();

  const buildState = () => {
    const humanUndoIdx = findLastMatchingIndex(past, 'human');
    const humanRedoIdx = findLastMatchingIndex(future, 'human');
    let agentStepCount = 0;
    for (let i = 0; i < past.length; i += 1) {
      if (normalizeActorKind(past[i]?.actorKind) === 'agent') agentStepCount += 1;
    }
    return {
      past,
      future,
      canUndo: humanUndoIdx >= 0,
      canRedo: humanRedoIdx >= 0,
      canUndoAny: past.length > 0,
      canRedoAny: future.length > 0,
      pending: pendingCount > 0,
      size: past.length,
      redoSize: future.length,
      humanStepCount: past.length - agentStepCount,
      agentStepCount,
    };
  };
  let cachedState = buildState();

  const emit = () => {
    cachedState = buildState();
    for (const listener of listeners) {
      try { listener(cachedState); } catch { /* 订阅方异常不影响引擎状态 */ }
    }
  };

  /** @param {any[]} entries */
  const notifyEvict = entries => {
    if (!entries?.length || typeof onEvict !== 'function') return;
    try {
      onEvict(entries, { past: [...past], future: [...future] });
    } catch { /* 淘汰清理回调异常不影响撤销栈 */ }
  };

  function getState() {
    return cachedState;
  }

  /**
   * @template T
   * @param {() => Promise<T> | T} task
   * @returns {Promise<T>}
   */
  function enqueue(task) {
    pendingCount += 1;
    emit();
    const run = queue.then(async () => {
      try {
        return await task();
      } finally {
        pendingCount = Math.max(0, pendingCount - 1);
        emit();
      }
    });
    queue = Promise.resolve(disposeQuietly(run));
    return run;
  }

  /**
   * @param {any} command
   * @param {{ actorKind?: string, coalesceKey?: string | null, coalesceWindowMs?: number }} [options]
   */
  function push(command, options = {}) {
    if (!command || typeof command !== 'object') return false;
    const ts = Number.isFinite(command.timestamp) ? command.timestamp : now();
    const actorKind = normalizeActorKind(options.actorKind ?? command.actorKind);
    const coalesceKey = options.coalesceKey ?? command.coalesceKey ?? null;
    const windowMs = Number.isFinite(options.coalesceWindowMs) ? Number(options.coalesceWindowMs) : coalesceWindowMs;
    const normalized = { ...command, actorKind, timestamp: ts, ...(coalesceKey ? { coalesceKey } : {}) };

    const droppedFuture = future.length ? future.filter(item => matchesActor(item, actorKind)) : [];
    future = droppedFuture.length ? future.filter(item => !matchesActor(item, actorKind)) : future;

    const lastIdx = findLastMatchingIndex(past, actorKind);
    const last = lastIdx >= 0 ? past[lastIdx] : null;
    if (
      lastIdx === past.length - 1
      && coalesceKey
      && last?.coalesceKey === coalesceKey
      && ts - (last.timestamp ?? 0) <= windowMs
      && typeof normalized.merge === 'function'
    ) {
      const merged = normalized.merge(last, normalized);
      if (merged) {
        past = [...past.slice(0, -1), { ...merged, actorKind, timestamp: ts, coalesceKey }];
        emit();
        if (droppedFuture.length) notifyEvict(droppedFuture);
        return true;
      }
    }

    const nextPast = [...past, normalized];
    const evicted = [];
    while (nextPast.length > maxSteps) {
      evicted.push(nextPast.shift());
    }
    past = nextPast;
    emit();
    if (droppedFuture.length || evicted.length) {
      notifyEvict([...evicted, ...droppedFuture]);
    }
    return true;
  }

  /**
   * 将「提交写入 + 入栈」封装到同一个 FIFO 串行队列内，确保保存期间触发的 ⌘Z 严格排在保存完成后执行。
   * @param {(snapshot: any) => Promise<any> | any} executor
   * @param {{ actorKind?: string, coalesceKey?: string | null, coalesceWindowMs?: number }} [options]
   */
  function runAndPush(executor, options = {}) {
    return enqueue(async () => {
      const outcome = await executor(getSnapshot());
      if (outcome?.ok && outcome.command) {
        push(outcome.command, {
          actorKind: options.actorKind ?? outcome.command.actorKind,
          coalesceKey: options.coalesceKey ?? outcome.command.coalesceKey,
          coalesceWindowMs: options.coalesceWindowMs,
        });
      }
      return outcome;
    });
  }

  /**
   * @param {boolean} [redo]
   * @param {{ actorKind?: string, actorFilter?: string }} [options]
   */
  function step(redo = false, options = {}) {
    const actorFilter = (options?.actorKind ?? options?.actorFilter) === 'all' ? 'all' : normalizeActorKind(options?.actorKind ?? options?.actorFilter);
    return enqueue(async () => {
      const stack = redo ? future : past;
      if (!stack.length) return { ok: false, reason: 'empty' };
      const targetIdx = findLastMatchingIndex(stack, actorFilter);
      if (targetIdx < 0) return { ok: false, reason: 'empty' };
      const command = stack[targetIdx];
      const hasInterleavedAgent = actorFilter === 'human' && targetIdx < stack.length - 1;
      const snapshot = getSnapshot();

      if (typeof command.validate === 'function') {
        const verdict = await command.validate(snapshot, { redo, actorKind: actorFilter, hasInterleavedAgent });
        const ignoreUnrelatedAgent = verdict
          && verdict.ok === false
          && (verdict.unrelatedAgentChange === true || verdict.agentOnly === true)
          && actorFilter === 'human';
        if (verdict && verdict.ok === false && !ignoreUnrelatedAgent) {
          if (verdict.conflict !== false) {
            if (redo) future = removeAt(future, targetIdx);
            else past = removeAt(past, targetIdx);
            emit();
            notifyEvict([command]);
            const message = verdict.message || formatConflictMessage(verdict.label ?? command.label);
            onNotice?.(message, { kind: 'conflict', command, redo });
            return { ok: false, reason: 'conflict', popped: true, message, command };
          }
          if (verdict.message) onNotice?.(verdict.message, { kind: 'blocked', command, redo });
          return { ok: false, reason: verdict.reason ?? 'blocked', popped: false, message: verdict.message, command };
        }
      }

      const runner = redo ? command.redo : command.undo;
      if (typeof runner !== 'function') {
        if (redo) future = removeAt(future, targetIdx);
        else past = removeAt(past, targetIdx);
        emit();
        notifyEvict([command]);
        return { ok: false, reason: 'invalid', popped: true };
      }

      let result;
      try {
        result = await runner({ snapshot, getSnapshot, redo, actorKind: actorFilter, hasInterleavedAgent });
      } catch (error) {
        const message = formatErrorMessage(error, redo ? '重做失败，请检查画板服务连接。' : '撤销失败，请检查画板服务连接。');
        onNotice?.(message, { kind: 'error', command, redo });
        return { ok: false, reason: 'network', message, command };
      }

      if (!result || result.ok === false) {
        if (result?.conflict) {
          if (redo) future = removeAt(future, targetIdx);
          else past = removeAt(past, targetIdx);
          emit();
          notifyEvict([command]);
          const message = result.message || formatConflictMessage(command.label);
          onNotice?.(message, { kind: 'conflict', command, redo });
          return { ok: false, reason: 'conflict', popped: true, message, command };
        }
        const message = result?.message || '';
        if (message) onNotice?.(message, { kind: 'error', command, redo });
        return { ok: false, reason: result?.reason ?? 'write', message, result: result?.result, command };
      }

      if (redo) {
        future = removeAt(future, targetIdx);
        past = [...past, command];
      } else {
        past = removeAt(past, targetIdx);
        future = [...future, command];
      }
      emit();
      onNotice?.('', { kind: 'clear', command, redo });
      await onAfterRestore?.(command, { redo, result });
      return { ok: true, command, result, skippedAgentSteps: hasInterleavedAgent ? stack.length - 1 - targetIdx : 0 };
    });
  }

  /** @param {(cmd: any) => boolean} predicate */
  function pruneWhere(predicate) {
    if (typeof predicate !== 'function') return [];
    const removed = [];
    const nextPast = [];
    const nextFuture = [];
    for (const cmd of past) {
      if (predicate(cmd)) removed.push(cmd);
      else nextPast.push(cmd);
    }
    for (const cmd of future) {
      if (predicate(cmd)) removed.push(cmd);
      else nextFuture.push(cmd);
    }
    if (!removed.length) return [];
    past = nextPast;
    future = nextFuture;
    emit();
    notifyEvict(removed);
    return removed;
  }

  function clear() {
    const removed = [...past, ...future];
    if (!removed.length) return;
    past = [];
    future = [];
    emit();
    notifyEvict(removed);
  }

  /** @param {(state: any) => void} listener */
  function subscribe(listener) {
    listeners.add(listener);
    return () => { listeners.delete(listener); };
  }

  return {
    getState,
    subscribe,
    enqueue,
    push,
    runAndPush,
    /** @param {{ actorKind?: string }} [options] */
    undo: options => step(false, options),
    /** @param {{ actorKind?: string }} [options] */
    redo: options => step(true, options),
    /** @param {boolean} [redo] @param {{ actorKind?: string }} [options] */
    restore: (redo, options) => step(Boolean(redo), options),
    pruneWhere,
    clear,
    flush: () => queue,
  };
}
