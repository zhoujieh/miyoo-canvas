// @ts-check
import { createHash } from 'node:crypto';
import { lstatSync } from 'node:fs';
import { lstat, readFile, readdir } from 'node:fs/promises';
import path from 'node:path';
import { disposeQuietly, ignoreExpectedError } from '@miyoo/schema/errors';
import { AGENT_SESSIONS_FILENAME } from '../agents-host/agent-sessions.mjs';
import {
  createStateDeltaRing,
  DEFAULT_DELTA_RING_SIZE,
  normalizeStateDocKey,
} from './state-delta-ring.mjs';
import {
  createStateDirWatchers,
  DEFAULT_WATCH_DEBOUNCE_MS,
} from './state-dir-watchers.mjs';
import { computeMocksEtag, mocksDirFor } from '../surfaces/mock-engine.mjs';

export { DEFAULT_DELTA_RING_SIZE, DEFAULT_WATCH_DEBOUNCE_MS };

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
 * @param {{
 *   descDir: string | undefined,
 *   etags: Record<string, string | null>,
 *   metrics: { diskReads: number },
 *   computeMocksEtagFn: (dir: string) => Promise<string | null>,
 *   ensureDirWatcher: (key: string, dir: string) => Promise<void>,
 *   isPrimed: () => boolean,
 *   getMocksSig: () => string,
 *   setMocksSig: (sig: string) => void,
 * }} ctx
 */
async function inspectMocksDirChanged(ctx) {
  const { descDir, etags, metrics, computeMocksEtagFn, ensureDirWatcher, isPrimed, getMocksSig, setMocksSig } = ctx;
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
  if (isPrimed() && nextMocksSig === getMocksSig()) {
    return { doc: 'mocks', changed: false, etag: etags.mocks };
  }
  setMocksSig(nextMocksSig);
  if (nextMocksSig) metrics.diskReads += 1;
  let nextEtag = null;
  if (nextMocksSig) {
    try { nextEtag = await computeMocksEtagFn(descDir); } catch { nextEtag = null; }
  }
  const changed = nextEtag !== etags.mocks;
  etags.mocks = nextEtag;
  return { doc: 'mocks', changed, etag: nextEtag };
}

/** @param {Record<string, any>} ctx */
function createDocStatInspector(ctx) {
  const {
    descDir, trackedWritable, isPublicReview, getEffectiveProfileDir,
    etags, statCache, metrics, computeMocksEtagFn, dirWatchers,
    enqueueFlush, isDisposed, isPrimed,
  } = ctx;
  let mocksSignature = '';

  /** @param {string} doc */
  function resolveDocFilePath(doc) {
    if (trackedWritable.includes(doc) || doc === 'changes') {
      return descDir ? path.join(descDir, `${doc}.json`) : null;
    }
    if (doc === 'requirementBoard') return descDir ? path.join(descDir, 'requirement-board.json') : null;
    if (doc === 'metricsSnapshots') return descDir ? path.join(descDir, 'metrics-snapshots.json') : null;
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

  /** @param {string} docKey @param {string} knownEtag @param {any} st */
  function cacheKnownStat(docKey, knownEtag, st) {
    const file = resolveDocFilePath(docKey);
    if (!file || isDisposed() || !st || typeof st.isFile !== 'function' || !st.isFile() || st.isSymbolicLink?.()) {
      return false;
    }
    statCache.set(file, { mtimeMs: st.mtimeMs, size: st.size, ino: st.ino, sig: statSignature(st), etag: knownEtag });
    return true;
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
      } catch { /* 忽略同步探针缺失 */ }
    }
    return enqueueFlush(async () => {
      if (!file || isDisposed() || etags[docKey] !== knownEtag) return;
      try {
        const st = await lstat(file);
        if (isDisposed() || etags[docKey] !== knownEtag || !st.isFile() || st.isSymbolicLink()) return;
        const prev = statCache.get(file);
        if (expectedIno !== null && st.ino !== expectedIno) return;
        if (prev && prev.etag === knownEtag && prev.ino !== undefined && st.ino !== prev.ino) return;
        statCache.set(file, { mtimeMs: st.mtimeMs, size: st.size, ino: st.ino, sig: statSignature(st), etag: knownEtag });
      } catch (error) {
        if (/** @type {any} */ (error)?.code === 'ENOENT' && etags[docKey] === knownEtag) statCache.delete(file);
      }
    });
  }

  /** @param {string} rawDoc */
  async function readSingleDocIfChanged(rawDoc) {
    const docKey = normalizeStateDocKey(rawDoc);
    if (isDisposed()) return { doc: docKey, changed: false, etag: etags[docKey] ?? null };
    if (isPublicReview && (docKey === 'profile' || docKey === 'changes' || docKey === 'agentSessions')) {
      return { doc: docKey, changed: false, etag: null };
    }
    if (docKey === 'mocks') {
      return inspectMocksDirChanged({
        descDir, etags, metrics, computeMocksEtagFn,
        ensureDirWatcher: dirWatchers.ensureDirWatcher,
        isPrimed,
        getMocksSig: () => mocksSignature,
        setMocksSig: sig => { mocksSignature = sig; },
      });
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
    statCache.set(file, { mtimeMs: st.mtimeMs, size: st.size, ino: st.ino, sig: statSignature(st), etag: nextEtag });
    const changed = nextEtag !== etags[docKey];
    etags[docKey] = nextEtag;
    return { doc: docKey, changed, etag: nextEtag };
  }

  return { resolveDocFilePath, cacheKnownStat, queueStatRefresh, readSingleDocIfChanged };
}

/** @param {Record<string, any>} ctx @param {string[] | null} [docs] @param {{ source?: string, patch?: any }} [opts] */
function executeStateEngineCheck(ctx, docs = null, { source = 'fs-watch', patch = null } = {}) {
  const { trackedWritable, isPublicReview, enqueueFlush, isDisposed, dirWatchers, inspector, ring, emitChange } = ctx;
  const targets = Array.isArray(docs) && docs.length
    ? [...new Set(docs.map(normalizeStateDocKey))]
    : [...trackedWritable, 'mocks', ...(isPublicReview ? [] : ['profile', 'changes', 'agentSessions'])];
  return enqueueFlush(async () => {
    if (isDisposed()) return [];
    const activeTargets = [];
    for (const docKey of targets) {
      if (source === 'fs-watch' && dirWatchers.isWriteSuppressed(docKey)) {
        dirWatchers.deferWatchDoc(docKey);
        continue;
      }
      activeTargets.push(docKey);
    }
    if (!activeTargets.length) return [];
    await dirWatchers.syncWatchers();
    const results = [];
    for (const docKey of activeTargets) {
      const res = await inspector.readSingleDocIfChanged(docKey);
      if (res.changed) results.push(res);
    }
    for (const item of results) {
      const entry = ring.recordDelta({ doc: item.doc, etag: item.etag, patch, source });
      emitChange(entry, { publicEtagsChanged: ring.isPublicDoc(item.doc) });
    }
    return results;
  });
}

/** @param {Record<string, any>} ctx @param {{ doc?: string, etag?: string | null, patch?: any, stat?: any }} [params] */
function applyStateEngineMutation(ctx, { doc, etag, patch = null, stat = null } = {}) {
  const { isDisposed, getEffectiveProfileDir, dirWatchers, ring, inspector, statCache, emitChange, checkNow } = ctx;
  if (isDisposed() || !doc) return null;
  const docKey = normalizeStateDocKey(doc);
  const pDir = getEffectiveProfileDir();
  if (pDir && !dirWatchers.hasWatcher('profile')) void dirWatchers.ensureDirWatcher('profile', pDir);
  if (typeof etag === 'string' || etag === null) {
    const prevEtag = ring.etags[docKey];
    ring.etags[docKey] = etag;
    const entry = ring.recordDelta({ doc: docKey, etag, patch, source: 'mutation' });
    if (etag !== null) {
      if (!inspector.cacheKnownStat(docKey, etag, stat)) void inspector.queueStatRefresh(docKey, etag);
    } else {
      const file = inspector.resolveDocFilePath(docKey);
      if (file) statCache.delete(file);
    }
    emitChange(entry, { publicEtagsChanged: ring.isPublicDoc(docKey) && etag !== prevEtag });
    return entry;
  }
  void checkNow([docKey], { source: 'mutation', patch });
  return null;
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
  initialRev = 0,
  onRevChange = null,
  computeMocksEtagFn = computeMocksEtag,
  onEvent = null,
} = {}) {
  const trackedWritable = Array.isArray(writableDocs) && writableDocs.length
    ? [...writableDocs]
    : ['canvas', 'layout', 'annotations'];
  const waitMs = Math.max(5, Number(debounceMs) || DEFAULT_WATCH_DEBOUNCE_MS);
  const metrics = { diskReads: 0, statChecks: 0, mutations: 0, externalChanges: 0 };
  /** @type {Map<string, { mtimeMs: number, size: number, ino: number, sig: string, etag: string }>} */
  const statCache = new Map();
  let primed = false;
  /** @type {Promise<any> | null} */
  let primingPromise = null;
  let disposed = false;
  /** @type {Promise<void>} */
  let flushChain = Promise.resolve();

  /** @param {() => Promise<any>} run */
  const enqueueFlush = run => {
    const next = flushChain.then(run, run);
    flushChain = Promise.resolve(disposeQuietly(next));
    return next;
  };
  const getEffectiveProfileDir = () => {
    if (isPublicReview) return null;
    const dynamic = typeof resolveProfileDir === 'function' ? resolveProfileDir() : undefined;
    return dynamic ?? profileDir ?? null;
  };

  const ring = createStateDeltaRing({
    trackedWritable, isPublicReview, ringCapacity: maxDeltas, initialRev, metrics,
    onRevChange: typeof onRevChange === 'function' ? (nextRev, meta) => { if (!disposed) onRevChange(nextRev, meta); } : null,
  });
  const dirWatchers = createStateDirWatchers({
    descDir,
    trackedWritable,
    isPublicReview,
    waitMs,
    getEffectiveProfileDir,
    onFlushDocs: batch => { void checkNow(batch, { source: 'fs-watch' }); },
  });
  const inspector = createDocStatInspector({
    descDir, trackedWritable, isPublicReview, getEffectiveProfileDir,
    etags: ring.etags, statCache, metrics, computeMocksEtagFn, dirWatchers,
    enqueueFlush, isDisposed: () => disposed, isPrimed: () => primed,
  });

  /** @param {any} entry @param {{ publicEtagsChanged?: boolean }} [opts] */
  const emitChange = (entry, { publicEtagsChanged = false } = {}) => {
    if (disposed || typeof onEvent !== 'function') return;
    onEvent({
      type: entry.source === 'mutation' ? 'mutation' : 'external-change',
      rev: entry.rev, doc: entry.doc, etag: entry.etag, patch: entry.patch, source: entry.source,
      publicEtagsChanged, etags: ring.getPublicEtags(), allEtags: ring.getAllEtags(),
      delta: entry, ssePayload: ring.getSsePayload(entry),
    });
  };

  const engineCtx = {
    trackedWritable, isPublicReview, enqueueFlush, isDisposed: () => disposed,
    getEffectiveProfileDir, dirWatchers, inspector, ring, statCache, emitChange,
    /** @type {(docs?: string[] | null, opts?: { source?: string, patch?: any }) => Promise<any[]>} */
    checkNow: () => Promise.resolve([]),
  };

  /** @param {string[] | null} [docs] @param {{ source?: string, patch?: any }} [opts] */
  function checkNow(docs = null, opts = {}) {
    return executeStateEngineCheck(engineCtx, docs, opts);
  }
  engineCtx.checkNow = checkNow;

  async function prime() {
    if (primed) return ring.getSsePayload();
    if (primingPromise) return primingPromise;
    primingPromise = (async () => {
      await dirWatchers.syncWatchers();
      const allTargets = [...trackedWritable, 'mocks', ...(isPublicReview ? [] : ['profile', 'changes', 'agentSessions'])];
      await Promise.all(allTargets.map(docKey => inspector.readSingleDocIfChanged(docKey)));
      await dirWatchers.syncWatchers();
      ring.ensurePrimedRev();
      primed = true;
      return ring.getSsePayload();
    })();
    return primingPromise;
  }

  /** @param {{ doc?: string, etag?: string | null, patch?: any, stat?: any }} [params] */
  const notifyMutation = (params = {}) => applyStateEngineMutation(engineCtx, params);

  /** @param {string} doc @param {string} knownEtag @param {any} [stat] */
  function acknowledgeKnownStat(doc, knownEtag, stat = null) {
    if (disposed || !doc || typeof knownEtag !== 'string') return;
    const docKey = normalizeStateDocKey(doc);
    if (ring.etags[docKey] !== knownEtag) return;
    if (!inspector.cacheKnownStat(docKey, knownEtag, stat)) void inspector.queueStatRefresh(docKey, knownEtag);
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    dirWatchers.dispose();
    statCache.clear();
  }

  return {
    prime, checkNow, notifyMutation, acknowledgeKnownStat,
    beginInternalWrite: dirWatchers.beginInternalWrite,
    endInternalWrite: dirWatchers.endInternalWrite,
    withInternalWrite: dirWatchers.withInternalWrite,
    getRev: ring.getRev, getEtags: ring.getPublicEtags, getAllEtags: ring.getAllEtags,
    getSsePayload: ring.getSsePayload, getDeltaSince: ring.getDeltaSince,
    getStatCacheSize: () => statCache.size, getWatcherCount: dirWatchers.getWatcherCount,
    getStats: () => ({ ...metrics }), dispose,
  };
}
