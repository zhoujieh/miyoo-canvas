// @ts-check
export const DEFAULT_SNAPSHOT_REQUEST_CONCURRENCY = 4;

/**
 * 轻量快照请求并发调度器：
 * - 仅限制完整截屏（POST /api/board-snapshot）在途并发数，避免同时打爆服务端渲染队列；
 * - cached=1 缓存探测应绕过此队列直发，不占槽位也不阻塞完整截屏；
 * - 支持优先级（数值越小越优先，同优先级 FIFO）；
 * - 支持取消/卸载：排队中任务立即移除跳过；在途任务取消时立即释放槽位并唤醒下一项。
 */
export function createSnapshotRequestQueue(/** @type {any} */ { concurrency = DEFAULT_SNAPSHOT_REQUEST_CONCURRENCY } = {}) {
  const maxConcurrency = Number.isFinite(concurrency) && concurrency >= 1
    ? Math.trunc(concurrency)
    : DEFAULT_SNAPSHOT_REQUEST_CONCURRENCY;
  let active = 0;
  let nextSeq = 0;
  /** @type {any[]} */
  const pending = [];

  function insertSorted(/** @type {any} */ entry) {
    let index = pending.length;
    for (let i = 0; i < pending.length; i++) {
      const current = pending[i];
      if (entry.priority < current.priority || (entry.priority === current.priority && entry.seq < current.seq)) {
        index = i;
        break;
      }
    }
    pending.splice(index, 0, entry);
  }

  function removeEntry(/** @type {any} */ entry) {
    const idx = pending.indexOf(entry);
    if (idx !== -1) pending.splice(idx, 1);
  }

  function drain() {
    while (active < maxConcurrency && pending.length > 0) {
      const entry = pending.shift();
      if (entry.cancelled || entry.signal?.aborted) {
        entry.onAbortCleanup();
        entry.resolve(undefined);
        continue;
      }
      if (entry.signal && entry.onPendingAbort) {
        entry.signal.removeEventListener('abort', entry.onPendingAbort);
        entry.onPendingAbort = null;
      }
      entry.started = true;
      active += 1;
      let released = false;
      const release = () => {
        if (released) return;
        released = true;
        entry.onAbortCleanup();
        active = Math.max(0, active - 1);
        drain();
      };
      if (entry.signal) {
        entry.onActiveAbort = () => {
          release();
          entry.resolve(undefined);
        };
        entry.signal.addEventListener('abort', entry.onActiveAbort, { once: true });
      }
      let result;
      try {
        result = entry.run(entry.signal);
      } catch (error) {
        release();
        entry.reject(error);
        continue;
      }
      Promise.resolve(result).then(
        (/** @type {any} */ value) => {
          release();
          entry.resolve(value);
        },
        (/** @type {any} */ error) => {
          release();
          entry.reject(error);
        },
      );
    }
  }

  function schedule(/** @type {any} */ run, /** @type {any} */ { priority = 1, signal = null } = {}) {
    if (typeof run !== 'function') {
      return Promise.reject(new TypeError('run 必须是函数'));
    }
    if (signal?.aborted) return Promise.resolve(undefined);

    return new Promise((/** @type {any} */ resolve, /** @type {any} */ reject) => {
      const entry = {
        run,
        priority: Number.isFinite(priority) ? priority : 1,
        seq: ++nextSeq,
        signal,
        cancelled: false,
        started: false,
        onPendingAbort: null,
        onActiveAbort: null,
        resolve,
        reject,
        onAbortCleanup() {
          if (signal && entry.onPendingAbort) {
            signal.removeEventListener('abort', entry.onPendingAbort);
            entry.onPendingAbort = null;
          }
          if (signal && entry.onActiveAbort) {
            signal.removeEventListener('abort', entry.onActiveAbort);
            entry.onActiveAbort = null;
          }
        },
      };

      if (signal) {
        /** @type {any} */ (entry).onPendingAbort = () => {
          if (entry.started) return;
          entry.cancelled = true;
          removeEntry(entry);
          entry.onAbortCleanup();
          entry.resolve(undefined);
        };
        signal.addEventListener('abort', entry.onPendingAbort, { once: true });
      }

      insertSorted(entry);
      drain();
    });
  }

  return {
    get activeCount() { return active; },
    get pendingCount() { return pending.length; },
    get maxConcurrency() { return maxConcurrency; },
    schedule,
    clear() {
      while (pending.length > 0) {
        const entry = pending.shift();
        entry.cancelled = true;
        entry.onAbortCleanup();
        entry.resolve(undefined);
      }
    },
  };
}

export const snapshotRequestQueue = createSnapshotRequestQueue();

/**
 * 调度一次画板快照请求：
 * - useCacheOnly (cached=1) 直接发起，绕过并发队列且不启动超时；
 * - 完整截屏进入并发队列，仅在获得槽位真正发出请求时才启动 slow / deadline 定时器；
 * - 返回 stopTimers 清理函数供 effect 卸载/重跑时取消定时器。
 */
export function scheduleSnapshotFetch(/** @type {any} */ {
  url,
  signal,
  queue = snapshotRequestQueue,
  useCacheOnly = false,
  startDeadline = false,
  priority = 1,
  slowAfterMs = 1500,
  deadlineMs = 15_000,
  fetchImpl = (/** @type {any[]} */ ...args) => /** @type {any} */ (fetch)(...args),
  isActive = () => true,
  onStatus,
  onTimeout,
  onEmpty,
  onBlob,
  onFinally,
}) {
  /** @type {any} */
  let slow = null;
  /** @type {any} */
  let deadline = null;
  const stopTimers = () => {
    if (slow !== null) {
      clearTimeout(slow);
      slow = null;
    }
    if (deadline !== null) {
      clearTimeout(deadline);
      deadline = null;
    }
  };
  const startTimers = () => {
    if (!startDeadline || signal.aborted || slow !== null || deadline !== null) return;
    slow = setTimeout(() => onStatus?.('slow'), slowAfterMs);
    deadline = setTimeout(() => {
      onStatus?.('failed');
      onTimeout?.();
    }, deadlineMs);
  };
  const runFetch = async (/** @type {any} */ activeSignal) => {
    if (activeSignal.aborted || !isActive()) return;
    startTimers();
    try {
      const response = await fetchImpl(url, { method: 'POST', signal: activeSignal });
      if (response.status === 204) {
        onEmpty?.();
        return;
      }
      if (!response.ok) throw new Error('画板快照请求失败');
      const blob = await response.blob();
      if (activeSignal.aborted || !isActive()) return;
      await onBlob?.(blob, activeSignal);
    } catch {
      if (!activeSignal.aborted && !useCacheOnly) onStatus?.('failed');
    } finally {
      stopTimers();
      onFinally?.();
    }
  };
  if (useCacheOnly) {
    void runFetch(signal);
  } else {
    void queue.schedule(runFetch, { priority, signal });
  }
  return stopTimers;
}
