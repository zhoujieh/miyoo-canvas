// @ts-check
import { createHash } from 'node:crypto';
import { lstatSync, watch } from 'node:fs';
import { lstat, readFile, readdir, realpath } from 'node:fs/promises';
import path from 'node:path';
import { disposeQuietly, ignoreExpectedError } from '@miyoo/schema/errors';
import { AGENT_SESSIONS_FILENAME } from './agent-sessions.mjs';
import { computeMocksEtag, mocksDirFor } from './mock-engine.mjs';

export const DEFAULT_DELTA_RING_SIZE = 256;
export const DEFAULT_WATCH_DEBOUNCE_MS = 25;

const IGNORED_WATCH_FILE_RE = /^(?:\.miyoo-|\.DS_Store)|(?:\.lock|\.tmp|\.sqlite(?:-wal|-shm)?|-wal|-shm)$/i;
const PUBLIC_ETAG_DOCS = Object.freeze(['canvas', 'layout', 'annotations', 'profile', 'mocks']);

/** @param {Buffer | Uint8Array | string} buffer */
function sha256Hex(buffer) {
  return createHash('sha256').update(buffer).digest('hex');
}

/** @param {import('node:fs').Stats} st */
function statSignature(st) {
  return `${st.mtimeMs}:${st.size}`;
}

/** @param {any} cached @param {any} st */
function sameStat(cached, st) {
  return Boolean(
    cached
    && cached.mtimeMs === st.mtimeMs
    && cached.size === st.size
    && (cached.ino === undefined || st.ino === undefined || cached.ino === st.ino),
  );
}

/**
 * 零轮询内存权威项目状态机：内存热缓存 ETag 与 stat 签名（mtimeMs:size + ino），自写 0ms 直推 SSE，静置零读盘
 * @param {Record<string, any>} [options]
 */
export function createProjectStateEngine({
  descDir,
  profileDir = null,
  resolveProfileDir = null,
  writableDocs = ['canvas', 'layout', 'annotations'],
  isPublicReview = false,
  debounceMs = DEFAULT_WATCH_DEBOUNCE_MS,
  maxDeltas = DEFAULT_DELTA_RING_SIZE,
  computeMocksEtagFn = computeMocksEtag,
  onEvent = null,
} = {}) {
  const trackedWritable = Array.isArray(writableDocs) && writableDocs.length
    ? [...writableDocs]
    : ['canvas', 'layout', 'annotations'];
  const ringCapacity = Math.max(16, Number(maxDeltas) || DEFAULT_DELTA_RING_SIZE);
  const waitMs = Math.max(5, Number(debounceMs) || DEFAULT_WATCH_DEBOUNCE_MS);

  /** @type {Record<string, string | null>} */
  const etags = {
    canvas: null,
    layout: null,
    annotations: null,
    profile: null,
    mocks: null,
    changes: null,
    agentSessions: null,
  };
  for (const doc of trackedWritable) {
    if (!Object.hasOwn(etags, doc)) etags[doc] = null;
  }

  /** @type {Map<string, { mtimeMs: number, size: number, ino: number, sig: string, etag: string }>} */
  const statCache = new Map();
  const metrics = { diskReads: 0, statChecks: 0, mutations: 0, externalChanges: 0 };
  let mocksSignature = '';
  let rev = 0;
  /** @type {any} */
  let lastDelta = null;
  /** @type {any[]} */
  const deltaLog = [];
  let primed = false;
  /** @type {Promise<any> | null} */
  let primingPromise = null;
  let disposed = false;

  /** @type {Map<string, { dirPath: string, watcher: import('node:fs').FSWatcher }>} */
  const watchers = new Map();
  /** @type {Set<string>} */
  const pendingDocs = new Set();
  /** @type {Map<string, number>} */
  const internalWriteCounts = new Map();
  /** @type {Set<string>} */
  const deferredWatchDocs = new Set();
  /** @type {NodeJS.Timeout | null} */
  let debounceTimer = null;
  /** @type {Promise<void>} */
  let flushChain = Promise.resolve();

  /** @param {string} docKey */
  function isWriteSuppressed(docKey) {
    return (internalWriteCounts.get(docKey) ?? 0) > 0;
  }

  function getEffectiveProfileDir() {
    if (isPublicReview) return null;
    const dynamic = typeof resolveProfileDir === 'function' ? resolveProfileDir() : undefined;
    return dynamic ?? profileDir ?? null;
  }

  /** @param {string} doc */
  function resolveDocFilePath(doc) {
    if (trackedWritable.includes(doc) || doc === 'changes') {
      return descDir ? path.join(descDir, `${doc}.json`) : null;
    }
    if (doc === 'profile') {
      const pDir = getEffectiveProfileDir();
      return pDir ? path.join(pDir, 'profile.json') : null;
    }
    if (doc === 'agentSessions' || doc === 'agent-sessions') {
      const pDir = getEffectiveProfileDir();
      return pDir ? path.join(pDir, AGENT_SESSIONS_FILENAME) : null;
    }
    return null;
  }

  /** @param {string} doc */
  function normalizeDocKey(doc) {
    if (doc === 'agent-sessions') return 'agentSessions';
    return doc;
  }

  function getPublicEtags() {
    /** @type {Record<string, string | null>} */
    const out = {};
    for (const key of PUBLIC_ETAG_DOCS) {
      out[key] = isPublicReview && key === 'profile' ? null : (etags[key] ?? null);
    }
    for (const key of trackedWritable) {
      if (!Object.hasOwn(out, key)) out[key] = etags[key] ?? null;
    }
    return out;
  }

  function getAllEtags() {
    return { ...etags, ...(isPublicReview ? { profile: null, changes: null, agentSessions: null } : {}) };
  }

  /** @param {any} [deltaOverride] */
  function getSsePayload(deltaOverride = undefined) {
    const pubEtags = getPublicEtags();
    const delta = deltaOverride !== undefined ? deltaOverride : lastDelta;
    return {
      ...pubEtags,
      rev,
      etags: pubEtags,
      delta: isPublicReview && delta
        ? { rev: delta.rev, doc: delta.doc, etag: delta.etag, source: delta.source }
        : (delta ?? null),
    };
  }

  /** @param {{ doc: string, etag: string | null | undefined, patch?: any, source?: string }} params */
  function recordDelta({ doc, etag, patch = null, source = 'mutation' }) {
    if (source === 'mutation') metrics.mutations += 1;
    else metrics.externalChanges += 1;
    rev += 1;
    const entry = {
      rev,
      doc,
      etag: etag ?? null,
      patch: patch ?? null,
      source,
      timestamp: Date.now(),
    };
    deltaLog.push(entry);
    if (deltaLog.length > ringCapacity) {
      deltaLog.splice(0, deltaLog.length - ringCapacity);
    }
    lastDelta = entry;
    return entry;
  }

  /** @param {any} entry @param {{ publicEtagsChanged?: boolean }} [options] */
  function emitChange(entry, { publicEtagsChanged = false } = {}) {
    if (disposed || typeof onEvent !== 'function') return;
    onEvent({
      type: entry.source === 'mutation' ? 'mutation' : 'external-change',
      rev: entry.rev,
      doc: entry.doc,
      etag: entry.etag,
      patch: entry.patch,
      source: entry.source,
      publicEtagsChanged,
      etags: getPublicEtags(),
      allEtags: getAllEtags(),
      delta: entry,
      ssePayload: getSsePayload(entry),
    });
  }

  /** @param {string} docKey @param {string} knownEtag @param {any} st */
  function cacheKnownStat(docKey, knownEtag, st) {
    const file = resolveDocFilePath(docKey);
    if (!file || disposed || !st || typeof st.isFile !== 'function' || !st.isFile() || st.isSymbolicLink?.()) {
      return false;
    }
    statCache.set(file, {
      mtimeMs: st.mtimeMs,
      size: st.size,
      ino: st.ino,
      sig: statSignature(st),
      etag: knownEtag,
    });
    return true;
  }

  /** @param {string} docKey @param {string} knownEtag @param {number | null} [expectedIno] */
  async function refreshFileStatOnly(docKey, knownEtag, expectedIno = null) {
    const file = resolveDocFilePath(docKey);
    if (!file || disposed || etags[docKey] !== knownEtag) return;
    try {
      const st = await lstat(file);
      if (disposed || etags[docKey] !== knownEtag || !st.isFile() || st.isSymbolicLink()) return;
      const prev = statCache.get(file);
      if (expectedIno !== null && st.ino !== expectedIno) return;
      if (prev && prev.etag === knownEtag && prev.ino !== undefined && st.ino !== prev.ino) return;
      statCache.set(file, { mtimeMs: st.mtimeMs, size: st.size, ino: st.ino, sig: statSignature(st), etag: knownEtag });
    } catch (error) {
      if (/** @type {any} */ (error)?.code === 'ENOENT' && etags[docKey] === knownEtag) statCache.delete(file);
    }
  }

  /** @param {string} docKey @param {string} knownEtag */
  function queueStatRefresh(docKey, knownEtag) {
    const file = resolveDocFilePath(docKey);
    /** @type {number | null} */
    let expectedIno = null;
    if (file) {
      try {
        const snap = lstatSync(file);
        if (snap.isFile() && !snap.isSymbolicLink()) expectedIno = snap.ino;
      } catch { /* ignore */ }
    }
    const run = () => refreshFileStatOnly(docKey, knownEtag, expectedIno);
    const next = flushChain.then(run, run);
    flushChain = Promise.resolve(disposeQuietly(next));
    return next;
  }

  /** @param {string} rawDoc */
  async function readSingleDocIfChanged(rawDoc) {
    const docKey = normalizeDocKey(rawDoc);
    if (disposed) return { doc: docKey, changed: false, etag: etags[docKey] ?? null };
    if (isPublicReview && (docKey === 'profile' || docKey === 'changes' || docKey === 'agentSessions')) {
      return { doc: docKey, changed: false, etag: null };
    }

    if (docKey === 'mocks') {
      if (!descDir) return { doc: 'mocks', changed: false, etag: etags.mocks };
      const mocksDir = mocksDirFor(descDir);
      let entries = null;
      try {
        const dirSt = await lstat(mocksDir);
        if (dirSt.isDirectory() && !dirSt.isSymbolicLink()) {
          await ensureDirWatcher('mocks', mocksDir);
          const rawEntries = await readdir(mocksDir, { withFileTypes: true });
          const sigParts = [];
          for (const entry of rawEntries) {
            if (!entry.name.endsWith('.json')) continue;
            const full = path.join(mocksDir, entry.name);
            const st = await ignoreExpectedError(lstat(full), ['ENOENT', 'ENOTDIR', 'ELOOP', 'EACCES'], null);
            if (st && st.isFile() && !st.isSymbolicLink()) {
              sigParts.push(`${entry.name}:${st.mtimeMs}:${st.size}:${st.ino}`);
            }
          }
          sigParts.sort();
          entries = sigParts.join('|');
        }
      } catch (error) {
        if (/** @type {any} */ (error)?.code !== 'ENOENT') entries = null;
      }
      const nextMocksSig = entries || '';
      if (primed && nextMocksSig === mocksSignature) {
        return { doc: 'mocks', changed: false, etag: etags.mocks };
      }
      mocksSignature = nextMocksSig;
      if (nextMocksSig) metrics.diskReads += 1;
      let nextEtag = null;
      if (nextMocksSig) {
        try {
          nextEtag = await computeMocksEtagFn(descDir);
        } catch {
          nextEtag = null;
        }
      }
      const changed = nextEtag !== etags.mocks;
      etags.mocks = nextEtag;
      return { doc: 'mocks', changed, etag: nextEtag };
    }

    const file = resolveDocFilePath(docKey);
    if (!file) {
      const changed = etags[docKey] !== null;
      etags[docKey] = null;
      return { doc: docKey, changed, etag: null };
    }

    let st = null;
    try {
      metrics.statChecks += 1;
      st = await lstat(file);
    } catch (error) {
      if (/** @type {any} */ (error)?.code !== 'ENOENT') return { doc: docKey, changed: false, etag: etags[docKey] ?? null };
    }

    if (!st || !st.isFile() || st.isSymbolicLink()) {
      statCache.delete(file);
      const changed = etags[docKey] !== null;
      etags[docKey] = null;
      return { doc: docKey, changed, etag: null };
    }

    const cached = statCache.get(file);
    if (cached && sameStat(cached, st)) {
      return { doc: docKey, changed: false, etag: cached.etag };
    }

    let bytes;
    try {
      metrics.diskReads += 1;
      bytes = await readFile(file);
    } catch (error) {
      if (/** @type {any} */ (error)?.code === 'ENOENT') {
        statCache.delete(file);
        const changed = etags[docKey] !== null;
        etags[docKey] = null;
        return { doc: docKey, changed, etag: null };
      }
      return { doc: docKey, changed: false, etag: etags[docKey] ?? null };
    }

    const nextEtag = sha256Hex(bytes);
    statCache.set(file, {
      mtimeMs: st.mtimeMs,
      size: st.size,
      ino: st.ino,
      sig: statSignature(st),
      etag: nextEtag,
    });
    const changed = nextEtag !== etags[docKey];
    etags[docKey] = nextEtag;
    return { doc: docKey, changed, etag: nextEtag };
  }

  /** @param {string} watchKey @param {string | null | undefined} filename */
  function mapWatchedFilenameToDocs(watchKey, filename) {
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
    // filename 缺失时仅触发 lstat 比对（未改动文件不会触发 readFile）
    if (watchKey === 'mocks') return ['mocks'];
    if (watchKey === 'profile') return isPublicReview ? [] : ['profile', 'agentSessions'];
    return [...trackedWritable, 'mocks', ...(isPublicReview ? [] : ['changes'])];
  }

  /** @param {string[]} docs */
  function scheduleWatchedDocs(docs) {
    if (disposed || !docs.length) return;
    let addedPending = false;
    for (const d of docs) {
      const docKey = normalizeDocKey(d);
      if (isWriteSuppressed(docKey)) {
        deferredWatchDocs.add(docKey);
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
        if (isWriteSuppressed(docKey)) {
          deferredWatchDocs.add(docKey);
        } else {
          batch.push(docKey);
        }
      }
      pendingDocs.clear();
      if (!disposed && batch.length) {
        void checkNow(batch, { source: 'fs-watch' });
      }
    }, waitMs);
    debounceTimer.unref?.();
  }

  /** @param {string | string[]} [docs] */
  function beginInternalWrite(docs = trackedWritable) {
    if (disposed) return;
    const list = Array.isArray(docs) ? docs : [docs];
    for (const rawDoc of list) {
      if (!rawDoc) continue;
      const docKey = normalizeDocKey(rawDoc);
      internalWriteCounts.set(docKey, (internalWriteCounts.get(docKey) ?? 0) + 1);
      if (pendingDocs.delete(docKey)) {
        deferredWatchDocs.add(docKey);
      }
    }
  }

  /** @param {string | string[]} [docs] */
  function endInternalWrite(docs = trackedWritable) {
    if (disposed) return;
    const list = Array.isArray(docs) ? docs : [docs];
    const toFlush = [];
    for (const rawDoc of list) {
      if (!rawDoc) continue;
      const docKey = normalizeDocKey(rawDoc);
      const prev = internalWriteCounts.get(docKey) ?? 0;
      if (prev <= 1) {
        internalWriteCounts.delete(docKey);
        if (deferredWatchDocs.delete(docKey)) {
          toFlush.push(docKey);
        }
      } else {
        internalWriteCounts.set(docKey, prev - 1);
      }
    }
    if (toFlush.length) {
      scheduleWatchedDocs(toFlush);
    }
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

  /** @param {string} watchKey @param {string | null | undefined} targetDir */
  async function ensureDirWatcher(watchKey, targetDir) {
    if (disposed || !targetDir) return;
    let realDir;
    try {
      const st = await lstat(targetDir);
      if (!st.isDirectory() || st.isSymbolicLink()) return;
      realDir = await realpath(targetDir);
    } catch {
      return;
    }
    const current = watchers.get(watchKey);
    if (current && current.dirPath === realDir) return;
    if (current) {
      try { current.watcher.close(); } catch { /* ignore */ }
      watchers.delete(watchKey);
    }
    if (disposed) return;
    try {
      const watcher = watch(realDir, { persistent: false }, (_eventType, filename) => {
        if (disposed) return;
        const nameStr = Buffer.isBuffer(filename) ? filename.toString('utf8') : filename;
        const docs = mapWatchedFilenameToDocs(watchKey, nameStr);
        scheduleWatchedDocs(docs);
      });
      watcher.on('error', () => {
        const held = watchers.get(watchKey);
        if (held?.watcher === watcher) {
          try { watcher.close(); } catch { /* ignore */ }
          watchers.delete(watchKey);
        }
      });
      watcher.unref?.();
      watchers.set(watchKey, { dirPath: realDir, watcher });
    } catch {
      // 某些受限沙箱或已删除目录无法挂载 fs.watch 时静默降级
    }
  }

  async function syncWatchers() {
    if (disposed) return;
    await ensureDirWatcher('desc', descDir);
    if (descDir) {
      await ensureDirWatcher('mocks', mocksDirFor(descDir));
    }
    const pDir = getEffectiveProfileDir();
    if (pDir) {
      await ensureDirWatcher('profile', pDir);
    }
  }

  /**
   * @param {string[] | null} [docs]
   * @param {{ source?: string, patch?: any }} [opts]
   */
  function checkNow(docs = null, { source = 'fs-watch', patch = null } = {}) {
    const targets = Array.isArray(docs) && docs.length
      ? [...new Set(docs.map(normalizeDocKey))]
      : [...trackedWritable, 'mocks', ...(isPublicReview ? [] : ['profile', 'changes', 'agentSessions'])];
    const run = async () => {
      if (disposed) return [];
      const activeTargets = [];
      for (const docKey of targets) {
        if (source === 'fs-watch' && isWriteSuppressed(docKey)) {
          deferredWatchDocs.add(docKey);
          continue;
        }
        activeTargets.push(docKey);
      }
      if (!activeTargets.length) return [];
      await syncWatchers();
      const results = [];
      for (const docKey of activeTargets) {
        const res = await readSingleDocIfChanged(docKey);
        if (res.changed) results.push(res);
      }
      for (const changedItem of results) {
        const isPublicDoc = PUBLIC_ETAG_DOCS.includes(changedItem.doc) || trackedWritable.includes(changedItem.doc);
        const entry = recordDelta({
          doc: changedItem.doc,
          etag: changedItem.etag,
          patch,
          source,
        });
        emitChange(entry, { publicEtagsChanged: isPublicDoc });
      }
      return results;
    };
    const next = flushChain.then(run, run);
    flushChain = Promise.resolve(disposeQuietly(next));
    return next;
  }

  async function prime() {
    if (primed) return getSsePayload();
    if (primingPromise) return primingPromise;
    primingPromise = (async () => {
      await syncWatchers();
      const allTargets = [
        ...trackedWritable,
        'mocks',
        ...(isPublicReview ? [] : ['profile', 'changes', 'agentSessions']),
      ];
      await Promise.all(allTargets.map(docKey => readSingleDocIfChanged(docKey)));
      await syncWatchers();
      if (rev === 0) rev = 1;
      primed = true;
      return getSsePayload();
    })();
    return primingPromise;
  }

  /**
   * 服务端已知写入通知：
   * - 若携带已知 `etag`，**0ms 同步**推进 `rev`、写入 `deltaLog` 并触发 SSE 广播，后台仅 `lstat` 刷新签名缓存（零 `readFile`）；
   * - 若未携带 `etag`（例如异步投递结算回调），立即单文件 `lstat` + 按需重读该文档并推送。
   * @param {{ doc?: string, etag?: string | null, patch?: any, stat?: any }} [params]
   */
  function notifyMutation({ doc, etag, patch = null, stat = null } = {}) {
    if (disposed || !doc) return null;
    const docKey = normalizeDocKey(doc);
    const pDir = getEffectiveProfileDir();
    if (pDir && !watchers.has('profile')) {
      void ensureDirWatcher('profile', pDir);
    }

    if (typeof etag === 'string' || etag === null) {
      const prevEtag = etags[docKey];
      etags[docKey] = etag;
      const isPublicDoc = PUBLIC_ETAG_DOCS.includes(docKey) || trackedWritable.includes(docKey);
      const entry = recordDelta({
        doc: docKey,
        etag,
        patch,
        source: 'mutation',
      });
      if (etag !== null) {
        if (!cacheKnownStat(docKey, etag, stat)) {
          void queueStatRefresh(docKey, etag);
        }
      } else {
        const file = resolveDocFilePath(docKey);
        if (file) statCache.delete(file);
      }
      emitChange(entry, { publicEtagsChanged: isPublicDoc && etag !== prevEtag });
      return entry;
    }

    void checkNow([docKey], { source: 'mutation', patch });
    return null;
  }

  /** @param {string} doc @param {string} knownEtag @param {any} [stat] */
  function acknowledgeKnownStat(doc, knownEtag, stat = null) {
    if (disposed || !doc || typeof knownEtag !== 'string') return;
    const docKey = normalizeDocKey(doc);
    if (etags[docKey] !== knownEtag) return;
    if (!cacheKnownStat(docKey, knownEtag, stat)) {
      void queueStatRefresh(docKey, knownEtag);
    }
  }

  /** @param {number} sinceRev */
  function getDeltaSince(sinceRev) {
    if (!Number.isInteger(sinceRev) || sinceRev < 0 || sinceRev > rev) {
      return { fullReloadRequired: true, currentRev: rev, deltas: [], etags: getPublicEtags() };
    }
    if (sinceRev === rev) {
      return { fullReloadRequired: false, currentRev: rev, deltas: [], etags: getPublicEtags() };
    }
    if (!deltaLog.length || sinceRev < deltaLog[0].rev - 1) {
      return { fullReloadRequired: true, currentRev: rev, deltas: [], etags: getPublicEtags() };
    }
    return {
      fullReloadRequired: false,
      currentRev: rev,
      deltas: deltaLog.filter(item => item.rev > sinceRev),
      etags: getPublicEtags(),
    };
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    if (debounceTimer) {
      clearTimeout(debounceTimer);
      debounceTimer = null;
    }
    pendingDocs.clear();
    internalWriteCounts.clear();
    deferredWatchDocs.clear();
    for (const { watcher } of watchers.values()) {
      try { watcher.close(); } catch { /* ignore */ }
    }
    watchers.clear();
    statCache.clear();
  }

  return {
    prime,
    checkNow,
    notifyMutation,
    acknowledgeKnownStat,
    beginInternalWrite,
    endInternalWrite,
    withInternalWrite,
    getRev: () => rev,
    getEtags: getPublicEtags,
    getAllEtags,
    getSsePayload,
    getDeltaSince,
    getStatCacheSize: () => statCache.size,
    getWatcherCount: () => watchers.size,
    getStats: () => ({ ...metrics }),
    dispose,
  };
}
