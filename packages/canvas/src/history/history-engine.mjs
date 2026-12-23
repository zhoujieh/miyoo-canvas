import { formatConflictMessage } from './footprint.mjs';

export const MAX_HISTORY_STEPS = 100;
export const DEFAULT_COALESCE_WINDOW_MS = 1500;

/**
 * 统一单时间线画布撤销/重做引擎：
 * - 唯一内存态 past[] / future[]（上限 100 步），绝不持久化到 localStorage/sessionStorage；
 * - 非重入 FIFO 串行队列：保存中触发撤销/重做按序串行执行，彻底废除三栈仲裁与 deferredRestores；
 * - 实体+字段级精确足迹校验：真冲突时提示冲突对象并自动弹出已失效栈顶，绝不锁死后续无冲突步骤；
 * - 支持 coalesceKey 合并高频连续编辑、pruneWhere 剔除已派发条目、onEvict 驱动延迟资产/媒体清理。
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
  let past = [];
  let future = [];
  let pendingCount = 0;
  let queue = Promise.resolve();
  const listeners = new Set();

  const buildState = () => ({
    past,
    future,
    canUndo: past.length > 0,
    canRedo: future.length > 0,
    pending: pendingCount > 0,
    size: past.length,
    redoSize: future.length,
  });
  let cachedState = buildState();

  const emit = () => {
    cachedState = buildState();
    for (const listener of listeners) {
      try { listener(cachedState); } catch { /* 订阅方异常不影响引擎状态 */ }
    }
  };

  const notifyEvict = entries => {
    if (!entries?.length || typeof onEvict !== 'function') return;
    try {
      onEvict(entries, { past: [...past], future: [...future] });
    } catch { /* 淘汰清理回调异常不影响撤销栈 */ }
  };

  function getState() {
    return cachedState;
  }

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
    queue = run.catch(() => {});
    return run;
  }

  function push(command, options = {}) {
    if (!command || typeof command !== 'object') return false;
    const ts = Number.isFinite(command.timestamp) ? command.timestamp : now();
    const coalesceKey = options.coalesceKey ?? command.coalesceKey ?? null;
    const windowMs = Number.isFinite(options.coalesceWindowMs) ? options.coalesceWindowMs : coalesceWindowMs;
    const normalized = { ...command, timestamp: ts, ...(coalesceKey ? { coalesceKey } : {}) };

    const droppedFuture = future.length ? future : [];
    future = [];

    const last = past.at(-1);
    if (
      coalesceKey
      && last?.coalesceKey === coalesceKey
      && ts - (last.timestamp ?? 0) <= windowMs
      && typeof normalized.merge === 'function'
    ) {
      const merged = normalized.merge(last, normalized);
      if (merged) {
        past = [...past.slice(0, -1), { ...merged, timestamp: ts, coalesceKey }];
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
   */
  function runAndPush(executor, options = {}) {
    return enqueue(async () => {
      const outcome = await executor(getSnapshot());
      if (outcome?.ok && outcome.command) {
        push(outcome.command, {
          coalesceKey: options.coalesceKey ?? outcome.command.coalesceKey,
          coalesceWindowMs: options.coalesceWindowMs,
        });
      }
      return outcome;
    });
  }

  function step(redo = false) {
    return enqueue(async () => {
      const stack = redo ? future : past;
      if (!stack.length) return { ok: false, reason: 'empty' };
      const command = stack.at(-1);
      const snapshot = getSnapshot();

      if (typeof command.validate === 'function') {
        const verdict = await command.validate(snapshot, { redo });
        if (verdict && verdict.ok === false) {
          if (verdict.conflict !== false) {
            if (redo) future = future.slice(0, -1);
            else past = past.slice(0, -1);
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
        if (redo) future = future.slice(0, -1);
        else past = past.slice(0, -1);
        emit();
        notifyEvict([command]);
        return { ok: false, reason: 'invalid', popped: true };
      }

      let result;
      try {
        result = await runner({ snapshot, getSnapshot, redo });
      } catch (error) {
        const message = error?.message || (redo ? '重做失败，请检查画板服务连接。' : '撤销失败，请检查画板服务连接。');
        onNotice?.(message, { kind: 'error', command, redo });
        return { ok: false, reason: 'network', message, command };
      }

      if (!result || result.ok === false) {
        if (result?.conflict) {
          if (redo) future = future.slice(0, -1);
          else past = past.slice(0, -1);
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
        future = future.slice(0, -1);
        past = [...past, command];
      } else {
        past = past.slice(0, -1);
        future = [...future, command];
      }
      emit();
      onNotice?.('', { kind: 'clear', command, redo });
      await onAfterRestore?.(command, { redo, result });
      return { ok: true, command, result };
    });
  }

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

  function subscribe(listener) {
    listeners.add(listener);
    return () => listeners.delete(listener);
  }

  return {
    getState,
    subscribe,
    enqueue,
    push,
    runAndPush,
    undo: () => step(false),
    redo: () => step(true),
    restore: redo => step(Boolean(redo)),
    pruneWhere,
    clear,
    flush: () => queue,
  };
}
