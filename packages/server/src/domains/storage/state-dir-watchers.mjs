// @ts-check
import { watch } from 'node:fs';
import { lstat, realpath } from 'node:fs/promises';
import path from 'node:path';
import { AGENT_SESSIONS_FILENAME } from '../agents-host/agent-sessions.mjs';
import { mocksDirFor } from '../surfaces/mock-engine.mjs';
import { normalizeStateDocKey } from './state-delta-ring.mjs';

export const DEFAULT_WATCH_DEBOUNCE_MS = 25;
const IGNORED_WATCH_FILE_RE = /^(?:\.miyoo-|\.DS_Store)|(?:\.lock|\.tmp|\.sqlite(?:-wal|-shm)?|-wal|-shm)$/i;

/**
 * @param {{
 *   watchKey: string,
 *   filename: string | null | undefined,
 *   trackedWritable: string[],
 *   isPublicReview: boolean,
 * }} opts
 */
export function mapWatchedFilenameToDocs({ watchKey, filename, trackedWritable, isPublicReview }) {
  if (typeof filename === 'string' && filename) {
    const base = path.basename(filename);
    if (IGNORED_WATCH_FILE_RE.test(base)) return [];
    if (watchKey === 'mocks') {
      return base.endsWith('.json') ? ['mocks'] : [];
    }
    if (watchKey === 'desc') {
      if (base === 'mocks' || filename.startsWith(`mocks${path.sep}`) || filename.startsWith('mocks/')) {
        return ['mocks'];
      }
      if (base === 'changes.json') return isPublicReview ? [] : ['changes'];
      if (base === 'requirement-board.json') return ['requirementBoard'];
      if (base === 'metrics-snapshots.json') return ['metricsSnapshots'];
      if (base.endsWith('.json')) {
        const stem = base.slice(0, -5);
        if (trackedWritable.includes(stem)) return [stem];
      }
      return [];
    }
    if (watchKey === 'profile') {
      if (base === 'profile.json') return ['profile'];
      if (base === AGENT_SESSIONS_FILENAME) return ['agentSessions'];
      return [];
    }
  }
  if (watchKey === 'mocks') return ['mocks'];
  if (watchKey === 'profile') return isPublicReview ? [] : ['profile', 'agentSessions'];
  return [...trackedWritable, 'mocks', ...(isPublicReview ? [] : ['changes'])];
}

/**
 * @param {{
 *   trackedWritable: string[],
 *   isDisposed: () => boolean,
 *   pendingDocs: Set<string>,
 *   scheduleWatchedDocs: (docs: string[]) => void,
 * }} opts
 */
function createInternalWriteTracker({ trackedWritable, isDisposed, pendingDocs, scheduleWatchedDocs }) {
  /** @type {Map<string, number>} */
  const internalWriteCounts = new Map();
  /** @type {Set<string>} */
  const deferredWatchDocs = new Set();

  /** @param {string} docKey */
  const isWriteSuppressed = docKey => (internalWriteCounts.get(docKey) ?? 0) > 0;

  /** @param {string} docKey */
  const deferWatchDoc = docKey => { deferredWatchDocs.add(docKey); };

  /** @param {string | string[]} [docs] */
  function beginInternalWrite(docs = trackedWritable) {
    if (isDisposed()) return;
    const list = Array.isArray(docs) ? docs : [docs];
    for (const rawDoc of list) {
      if (!rawDoc) continue;
      const docKey = normalizeStateDocKey(rawDoc);
      internalWriteCounts.set(docKey, (internalWriteCounts.get(docKey) ?? 0) + 1);
      if (pendingDocs.delete(docKey)) deferredWatchDocs.add(docKey);
    }
  }

  /** @param {string | string[]} [docs] */
  function endInternalWrite(docs = trackedWritable) {
    if (isDisposed()) return;
    const list = Array.isArray(docs) ? docs : [docs];
    const toFlush = [];
    for (const rawDoc of list) {
      if (!rawDoc) continue;
      const docKey = normalizeStateDocKey(rawDoc);
      const prev = internalWriteCounts.get(docKey) ?? 0;
      if (prev <= 1) {
        internalWriteCounts.delete(docKey);
        if (deferredWatchDocs.delete(docKey)) toFlush.push(docKey);
      } else {
        internalWriteCounts.set(docKey, prev - 1);
      }
    }
    if (toFlush.length) scheduleWatchedDocs(toFlush);
  }

  /** @param {any} docs @param {any} [fn] */
  async function withInternalWrite(docs, fn) {
    const actualFn = typeof docs === 'function' ? docs : fn;
    const targetDocs = typeof docs === 'function' ? trackedWritable : docs;
    beginInternalWrite(targetDocs);
    try {
      return await actualFn();
    } finally {
      endInternalWrite(targetDocs);
    }
  }

  function clear() {
    internalWriteCounts.clear();
    deferredWatchDocs.clear();
  }

  return { isWriteSuppressed, deferWatchDoc, beginInternalWrite, endInternalWrite, withInternalWrite, clear };
}

/**
 * @param {{
 *   isDisposed: () => boolean,
 *   watchers: Map<string, { dirPath: string, watcher: import('node:fs').FSWatcher }>,
 *   onWatchedFile: (watchKey: string, filename: string | null | undefined) => void,
 * }} state
 * @param {string} watchKey
 * @param {string | null | undefined} targetDir
 */
async function mountSingleDirWatcher(state, watchKey, targetDir) {
  if (state.isDisposed() || !targetDir) return;
  let realDir;
  try {
    const st = await lstat(targetDir);
    if (!st.isDirectory() || st.isSymbolicLink()) return;
    realDir = await realpath(targetDir);
  } catch {
    return;
  }
  const current = state.watchers.get(watchKey);
  if (current && current.dirPath === realDir) return;
  if (current) {
    try { current.watcher.close(); } catch { /* 忽略旧监听句柄关闭异常 */ }
    state.watchers.delete(watchKey);
  }
  if (state.isDisposed()) return;
  try {
    const watcher = watch(realDir, { persistent: false }, (_eventType, filename) => {
      if (state.isDisposed()) return;
      const nameStr = Buffer.isBuffer(filename) ? filename.toString('utf8') : filename;
      state.onWatchedFile(watchKey, nameStr);
    });
    watcher.on('error', () => {
      const held = state.watchers.get(watchKey);
      if (held?.watcher === watcher) {
        try { watcher.close(); } catch { /* 忽略错误句柄关闭异常 */ }
        state.watchers.delete(watchKey);
      }
    });
    watcher.unref?.();
    state.watchers.set(watchKey, { dirPath: realDir, watcher });
  } catch {
    // 受限沙箱或已删除目录无法挂载 fs.watch 时静默降级
  }
}

/**
 * 创建 `fs.watch` 目录监听器与 `internalWriteCounts` 自写防抢跑抑制器
 * @param {{
 *   descDir: string | undefined,
 *   trackedWritable: string[],
 *   isPublicReview: boolean,
 *   waitMs: number,
 *   getEffectiveProfileDir: () => string | null,
 *   onFlushDocs: (docs: string[]) => void,
 * }} options
 */
export function createStateDirWatchers({
  descDir,
  trackedWritable,
  isPublicReview,
  waitMs,
  getEffectiveProfileDir,
  onFlushDocs,
}) {
  /** @type {Map<string, { dirPath: string, watcher: import('node:fs').FSWatcher }>} */
  const watchers = new Map();
  /** @type {Set<string>} */
  const pendingDocs = new Set();
  /** @type {NodeJS.Timeout | null} */
  let debounceTimer = null;
  let disposed = false;

  const tracker = createInternalWriteTracker({
    trackedWritable,
    isDisposed: () => disposed,
    pendingDocs,
    scheduleWatchedDocs,
  });

  /** @param {string[]} docs */
  function scheduleWatchedDocs(docs) {
    if (disposed || !docs.length) return;
    let addedPending = false;
    for (const d of docs) {
      const docKey = normalizeStateDocKey(d);
      if (tracker.isWriteSuppressed(docKey)) {
        tracker.deferWatchDoc(docKey);
      } else {
        pendingDocs.add(docKey);
        addedPending = true;
      }
    }
    if (!addedPending && !pendingDocs.size) return;
    if (debounceTimer) clearTimeout(debounceTimer);
    debounceTimer = setTimeout(() => {
      debounceTimer = null;
      const batch = [];
      for (const docKey of pendingDocs) {
        if (tracker.isWriteSuppressed(docKey)) {
          tracker.deferWatchDoc(docKey);
        } else {
          batch.push(docKey);
        }
      }
      pendingDocs.clear();
      if (!disposed && batch.length) onFlushDocs(batch);
    }, waitMs);
    debounceTimer.unref?.();
  }

  const watcherMountState = {
    isDisposed: () => disposed,
    watchers,
    onWatchedFile: (/** @type {string} */ watchKey, /** @type {string | null | undefined} */ nameStr) => {
      scheduleWatchedDocs(mapWatchedFilenameToDocs({ watchKey, filename: nameStr, trackedWritable, isPublicReview }));
    },
  };

  /** @param {string} watchKey @param {string | null | undefined} targetDir */
  const ensureDirWatcher = (watchKey, targetDir) => mountSingleDirWatcher(watcherMountState, watchKey, targetDir);

  async function syncWatchers() {
    if (disposed) return;
    await ensureDirWatcher('desc', descDir);
    if (descDir) await ensureDirWatcher('mocks', mocksDirFor(descDir));
    const pDir = getEffectiveProfileDir();
    if (pDir) await ensureDirWatcher('profile', pDir);
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    if (debounceTimer) {
      clearTimeout(debounceTimer);
      debounceTimer = null;
    }
    pendingDocs.clear();
    tracker.clear();
    for (const { watcher } of watchers.values()) {
      try { watcher.close(); } catch { /* 忽略关闭期异常 */ }
    }
    watchers.clear();
  }

  return {
    isWriteSuppressed: tracker.isWriteSuppressed,
    deferWatchDoc: tracker.deferWatchDoc,
    beginInternalWrite: tracker.beginInternalWrite,
    endInternalWrite: tracker.endInternalWrite,
    withInternalWrite: tracker.withInternalWrite,
    ensureDirWatcher,
    syncWatchers,
    hasWatcher: (/** @type {string} */ key) => watchers.has(key),
    getWatcherCount: () => watchers.size,
    dispose,
  };
}
