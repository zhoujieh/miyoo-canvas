// @ts-check
import { disposeQuietly } from '@miyoo/schema/errors';
import { projectUrl } from '../canvas/project-path.mjs';
import { boardIdFromSnapshotKey, createSnapshotCache } from './snapshot-cache.mjs';
import { createExternalImageCache } from './snapshot-capture.mjs';
import {
  createSnapshotDevelopQueue,
  createSnapshotExternalQueue,
} from './snapshot-pipeline.mjs';
import {
  buildPersistentSnapshotBucket,
  createSnapshotStore,
  defaultLocalStorage,
  defaultOrigin,
  defaultProjectSlug,
  defaultSessionStorage,
  isSnapshotStale,
  normalizeStoredSnapshotQuality,
  readStoredAuthEpoch,
  readStoredViewerScope,
  writeStoredAuthEpoch,
  writeStoredViewerScope,
} from './snapshot-store.mjs';

const MAX_PREWARM_CONCURRENCY = 2;

async function defaultPrewarmDecode(/** @type {any} */ url) {
  if (typeof Image !== 'function') return;
  const decoded = new Image();
  decoded.src = url;
  await decoded.decode();
}

/**
 * 为单个画布实例创建快照控制器（挂在 bridges 实例上）：
 * - 统一管理内存快照缓存（零全局 Map 耦合）、IndexedDB 持久化、质量档位（good / partial）与超龄判定；
 * - 挂载画布级冲印队列（组件卸载不取消、仅快照键失效时取消）与全局外链资源队列（≤3 并发、同 URL 合并）；
 * - 维护实例级 hasSnapshot / hasGoodSnapshot / hasFreshSnapshot（仅认 good）/ 悬停预热与 snapshotStateVersion。
 */
export function createBoardSnapshotController(/** @type {any} */ {
  isPublicReviewRef,
  changed = () => {},
  store = createSnapshotStore(),
  cache = createSnapshotCache({ trackGlobal: false }),
  snapshotImages = null,
  externalQueue: injectedExternalQueue = null,
  developQueueOptions = null,
  prewarmOptions = null,
  localStorage = defaultLocalStorage(),
  sessionStorage = defaultSessionStorage(),
  fetchImpl = null,
  now = () => Date.now(),
} = {}) {
  const imageCache = snapshotImages ?? createExternalImageCache({ limit: 256, ttlMs: 30 * 60_000, now });
  const externalQueue = injectedExternalQueue ?? createSnapshotExternalQueue({
    imageCache,
    ...(typeof fetchImpl === 'function' ? { fetchFn: fetchImpl } : {}),
    now,
  });

  const snapshotRevisions = new Map();
  const loadedLive = new Set();
  const memoryKeyMeta = new Map();
  const memoryBoardMeta = new Map();
  const persistedKeyMeta = new Map();
  const persistedBoardMeta = new Map();
  const prewarmingKeys = new Set();
  const prewarmCreateUrl = prewarmOptions?.createObjectURL ?? developQueueOptions?.createObjectURL ?? ((/** @type {any} */ blob) => URL.createObjectURL(blob));
  const prewarmRevokeUrl = prewarmOptions?.revokeObjectURL ?? developQueueOptions?.revokeObjectURL ?? ((/** @type {any} */ url) => URL.revokeObjectURL(url));
  const prewarmDecodeImage = prewarmOptions?.decodeImage !== undefined
    ? prewarmOptions.decodeImage
    : (developQueueOptions?.decodeImage !== undefined ? developQueueOptions.decodeImage : defaultPrewarmDecode);
  let prewarmActive = 0;
  /** @type {any[]} */
  const prewarmPending = [];
  let stateVersion = 0;
  let hydrateToken = 0;
  /** @type {any} */
  let hydratePromise = null;
  let config = {
    origin: defaultOrigin(),
    projectSlug: defaultProjectSlug(),
    isPublicReview: Boolean(isPublicReviewRef?.current),
    viewerScope: '',
    authEpoch: 0,
  };
  let configuredBucketKey = '';

  const epochStorage = (/** @type {any} */ isPublic) => (isPublic ? sessionStorage : (localStorage ?? sessionStorage));
  const getCurrentContext = () => ({
    ...config,
    isPublicReview: isPublicReviewRef ? Boolean(isPublicReviewRef.current) : config.isPublicReview,
  });

  const getResourceCacheScope = () => {
    const ctx = getCurrentContext();
    if (!ctx.isPublicReview) return '';
    const info = buildPersistentSnapshotBucket(ctx);
    return `${info.projectKey}\0${info.viewer}`;
  };

  const bumpStateVersion = () => {
    stateVersion += 1;
    changed();
  };

  const clearMetaByPrefix = (/** @type {any} */ map, /** @type {any} */ prefix) => {
    for (const key of [...map.keys()]) {
      if (key.startsWith(prefix)) map.delete(key);
    }
  };

  const clearPrewarmPending = () => {
    while (prewarmPending.length > 0) {
      const task = prewarmPending.shift();
      prewarmingKeys.delete(task.key);
      task.resolve(false);
    }
  };

  const clearAllMeta = () => {
    clearPrewarmPending();
    memoryKeyMeta.clear();
    memoryBoardMeta.clear();
    persistedKeyMeta.clear();
    persistedBoardMeta.clear();
  };

  const isBoardGood = (/** @type {any} */ boardId) => {
    if (!boardId) return false;
    if (cache.hasBoard(boardId)) {
      const meta = memoryBoardMeta.get(boardId);
      return !meta || meta.quality === 'good';
    }
    const persisted = persistedBoardMeta.get(boardId);
    return Boolean(persisted && persisted.quality === 'good');
  };

  const isBoardFreshAt = (/** @type {any} */ boardId, /** @type {any} */ nowMs) => {
    if (!boardId) return false;
    const isPublic = getCurrentContext().isPublicReview;
    if (cache.hasBoard(boardId)) {
      const meta = memoryBoardMeta.get(boardId);
      if (!meta) return true;
      if (meta.quality !== 'good') return false;
      return !isSnapshotStale(meta.capturedAt, { isPublicReview: isPublic, now: nowMs });
    }
    const persisted = persistedBoardMeta.get(boardId);
    if (persisted) {
      if (persisted.quality !== 'good') return false;
      return !isSnapshotStale(persisted.capturedAt, { isPublicReview: isPublic, now: nowMs });
    }
    return false;
  };

  const canAcceptSnapshot = (/** @type {any} */ key, quality = 'good') => {
    if (!key || quality === 'bad') return false;
    const normQuality = normalizeStoredSnapshotQuality(quality);
    if (normQuality === 'good') return true;
    const existing = memoryKeyMeta.get(key)?.quality ?? persistedKeyMeta.get(key)?.quality ?? null;
    return existing !== 'good';
  };

  function hydratePersistedIndex() {
    const token = ++hydrateToken;
    const ctx = getCurrentContext();
    const loader = typeof store.listSnapshotMeta === 'function'
      ? store.listSnapshotMeta({ context: ctx }).then((/** @type {any} */ entries) => ({ kind: 'meta', entries }))
      : store.listBoardStates({ context: ctx }).then((/** @type {any} */ boardMap) => ({ kind: 'boardMap', boardMap }));

    const currentHydrate = loader.then((/** @type {any} */ payload) => {
      if (token !== hydrateToken) return;
      persistedKeyMeta.clear();
      persistedBoardMeta.clear();
      let hasAny = false;
      if (payload.kind === 'meta') {
        for (const item of payload.entries) {
          if (!item?.boardId) continue;
          hasAny = true;
          const quality = normalizeStoredSnapshotQuality(item.quality);
          if (item.snapshotKey) {
            persistedKeyMeta.set(item.snapshotKey, { capturedAt: item.capturedAt, quality });
          }
          const prev = persistedBoardMeta.get(item.boardId);
          if (!prev || item.capturedAt > prev.capturedAt || (item.capturedAt === prev.capturedAt && quality === 'good')) {
            persistedBoardMeta.set(item.boardId, { capturedAt: item.capturedAt, quality });
          }
        }
      } else {
        for (const [boardId, ts] of payload.boardMap) {
          hasAny = true;
          persistedBoardMeta.set(boardId, { capturedAt: ts, quality: 'good' });
        }
      }
      if (hasAny) bumpStateVersion();
    }).then(() => undefined, () => undefined).finally(() => {
      if (hydratePromise === currentHydrate) hydratePromise = null;
    });
    hydratePromise = currentHydrate;
  }

  function findLatestPersistedKey(/** @type {any} */ boardId) {
    if (!boardId) return null;
    const prefix = boardId + '\0';
    let bestKey = null;
    let bestMeta = null;
    for (const [key, meta] of persistedKeyMeta) {
      if (!key.startsWith(prefix)) continue;
      if (!bestMeta || meta.capturedAt > bestMeta.capturedAt || (meta.capturedAt === bestMeta.capturedAt && meta.quality === 'good')) {
        bestKey = key;
        bestMeta = meta;
      }
    }
    return bestKey;
  }

  function drainPrewarmQueue() {
    while (prewarmActive < MAX_PREWARM_CONCURRENCY && prewarmPending.length > 0) {
      const task = prewarmPending.shift();
      prewarmActive += 1;
      void (async () => {
        let prewarmed = false;
        try {
          if (task.token !== hydrateToken || controller.snapshotRevision(task.boardId) !== task.rev || cache.peek(task.key)) {
            return false;
          }
          const loaded = await controller.loadPersistentSnapshot(task.key);
          if (!loaded?.blob || task.token !== hydrateToken || controller.snapshotRevision(task.boardId) !== task.rev || cache.peek(task.key)) {
            return false;
          }
          const url = prewarmCreateUrl(loaded.blob);
          let adopted = false;
          try {
            if (prewarmDecodeImage) await prewarmDecodeImage(url);
            if (task.token !== hydrateToken || controller.snapshotRevision(task.boardId) !== task.rev || cache.peek(task.key)) {
              return false;
            }
            const accepted = controller.setSnapshot(task.key, url, {
              capturedAt: loaded.capturedAt,
              quality: loaded.quality,
              persist: false,
            });
            if (accepted !== false) {
              adopted = true;
              prewarmed = true;
            }
          } finally {
            if (!adopted) prewarmRevokeUrl(url);
          }
          return prewarmed;
        } catch {
          return false;
        } finally {
          prewarmingKeys.delete(task.key);
          prewarmActive = Math.max(0, prewarmActive - 1);
          task.resolve(prewarmed);
          drainPrewarmQueue();
        }
      })();
    }
  }

  /** @type {any} */
  let developQueue = null;

  const controller = {
    get isPublicReview() {
      return isPublicReviewRef ? Boolean(isPublicReviewRef.current) : config.isPublicReview;
    },
    snapshotImages: imageCache,
    snapshotExternalQueue: externalQueue,
    get snapshotDevelopQueue() { return developQueue; },
    getResourceCacheScope,
    snapshotStateVersion: () => stateVersion,
    snapshotEpoch: () => config.authEpoch,
    peekSnapshot: (/** @type {any} */ key) => cache.peek(key),
    getSnapshot: (/** @type {any} */ key) => cache.get(key),
    getSnapshotQuality: (/** @type {any} */ key) => memoryKeyMeta.get(key)?.quality ?? persistedKeyMeta.get(key)?.quality ?? null,
    canAcceptSnapshot,
    setSnapshot(/** @type {any} */ key, /** @type {any} */ url, /** @type {any} */ { blob = null, capturedAt = now(), quality = 'good', persist = true } = {}) {
      if (!canAcceptSnapshot(key, quality)) return false;
      const normQuality = normalizeStoredSnapshotQuality(quality);
      const boardId = boardIdFromSnapshotKey(key);
      const checkTime = now();
      const hadBefore = boardId ? (cache.hasBoard(boardId) || persistedBoardMeta.has(boardId)) : false;
      const wasGood = boardId ? isBoardGood(boardId) : false;
      const wasFresh = boardId ? isBoardFreshAt(boardId, checkTime) : false;
      const prevUrl = cache.peek(key);
      const prevKeyQuality = memoryKeyMeta.get(key)?.quality ?? null;

      cache.set(key, url);
      memoryKeyMeta.set(key, { capturedAt, quality: normQuality });
      if (boardId) {
        memoryBoardMeta.set(boardId, { capturedAt, quality: normQuality });
        if (persist && blob) {
          persistedKeyMeta.set(key, { capturedAt, quality: normQuality });
          persistedBoardMeta.set(boardId, { capturedAt, quality: normQuality });
          void disposeQuietly(store.set(key, blob, {
            capturedAt,
            quality: normQuality,
            context: getCurrentContext(),
          }));
        }
        const nowGood = isBoardGood(boardId);
        const nowFresh = isBoardFreshAt(boardId, checkTime);
        if (!hadBefore || wasGood !== nowGood || wasFresh !== nowFresh) {
          bumpStateVersion();
        } else if (prevUrl !== url || prevKeyQuality !== normQuality) {
          changed();
        }
      } else if (prevUrl !== url) {
        changed();
      }
      return true;
    },
    async loadPersistentSnapshot(/** @type {any} */ key) {
      const ctx = getCurrentContext();
      const loaded = await store.get(key, { context: ctx });
      if (!loaded) return null;
      const quality = normalizeStoredSnapshotQuality(loaded.quality);
      const boardId = boardIdFromSnapshotKey(key);
      persistedKeyMeta.set(key, { capturedAt: loaded.capturedAt, quality });
      if (boardId) {
        const prev = persistedBoardMeta.get(boardId);
        persistedBoardMeta.set(boardId, { capturedAt: loaded.capturedAt, quality });
        if (!prev || prev.capturedAt !== loaded.capturedAt || prev.quality !== quality) {
          bumpStateVersion();
        }
      }
      return { ...loaded, quality };
    },
    submitFrozenSnapshot(/** @type {any} */ { snapshotKey, boardId, frozen, priority } = {}) {
      const resolvedBoardId = boardId || boardIdFromSnapshotKey(snapshotKey);
      return developQueue.submit({ snapshotKey, boardId: resolvedBoardId, frozen, priority });
    },
    updateSnapshotPriority(/** @type {any} */ snapshotKey, /** @type {any} */ priority) {
      developQueue.updatePriority(snapshotKey, priority);
    },
    hasSnapshot(/** @type {any} */ boardId) {
      return Boolean(boardId && (cache.hasBoard(boardId) || persistedBoardMeta.has(boardId)));
    },
    hasGoodSnapshot(/** @type {any} */ boardId) {
      return isBoardGood(boardId);
    },
    hasFreshSnapshot(/** @type {any} */ boardId, /** @type {any} */ nowMs = now()) {
      return isBoardFreshAt(boardId, nowMs);
    },
    async prewarmBoardSnapshots(/** @type {any} */ boardIds, /** @type {any} */ { limit = 16 } = {}) {
      if (!Array.isArray(boardIds) || !boardIds.length) return 0;
      const maxBoards = Number.isFinite(limit) && limit >= 1 ? Math.trunc(limit) : 16;
      if (hydratePromise && persistedKeyMeta.size === 0) {
        await hydratePromise;
      }
      const seenBoards = new Set();
      const tasks = [];
      for (const boardId of boardIds) {
        if (seenBoards.size >= maxBoards) break;
        if (typeof boardId !== 'string' || !boardId || seenBoards.has(boardId)) continue;
        seenBoards.add(boardId);
        const key = findLatestPersistedKey(boardId);
        if (!key || cache.peek(key) || prewarmingKeys.has(key)) continue;
        prewarmingKeys.add(key);
        let resolveTask;
        const promise = new Promise((/** @type {any} */ resolve) => { resolveTask = resolve; });
        prewarmPending.push({
          key,
          boardId,
          token: hydrateToken,
          rev: controller.snapshotRevision(boardId),
          resolve: resolveTask,
        });
        tasks.push(promise);
      }
      if (!tasks.length) return 0;
      drainPrewarmQueue();
      const results = await Promise.all(tasks);
      return results.filter(Boolean).length;
    },
    configureSnapshotStore(/** @type {any} */ { origin, projectSlug, isPublicReview, viewerScope = '' } = {}) {
      const nextPublic = isPublicReview !== undefined
        ? Boolean(isPublicReview)
        : (isPublicReviewRef ? Boolean(isPublicReviewRef.current) : config.isPublicReview);
      const nextOrigin = origin !== undefined ? origin : defaultOrigin();
      const nextSlug = projectSlug !== undefined ? projectSlug : defaultProjectSlug();
      const nextViewer = typeof viewerScope === 'string' ? viewerScope.trim() : '';
      const info = buildPersistentSnapshotBucket({
        origin: nextOrigin,
        projectSlug: nextSlug,
        isPublicReview: nextPublic,
        viewerScope: nextViewer,
        authEpoch: 0,
      });
      const baseKey = `${info.projectKey}\0${info.mode}\0${info.viewer}`;
      if (baseKey === configuredBucketKey) return;
      const prevInfo = configuredBucketKey ? buildPersistentSnapshotBucket(config) : null;
      const prevPublicViewer = (prevInfo && prevInfo.isPublicReview && prevInfo.projectKey === info.projectKey)
        ? prevInfo.viewer
        : readStoredViewerScope(sessionStorage, info.projectKey);
      const viewerChanged = nextPublic && Boolean(prevPublicViewer) && prevPublicViewer !== info.viewer;
      configuredBucketKey = baseKey;
      let storedEpoch = readStoredAuthEpoch(epochStorage(nextPublic), info.projectKey, nextPublic);
      if (viewerChanged) {
        storedEpoch = 0;
        writeStoredAuthEpoch(epochStorage(true), info.projectKey, true, 0);
      }
      if (nextPublic) {
        writeStoredViewerScope(sessionStorage, info.projectKey, info.viewer);
      }
      config = {
        origin: info.origin,
        projectSlug: info.projectSlug,
        isPublicReview: nextPublic,
        viewerScope: nextViewer,
        authEpoch: storedEpoch,
      };
      if (viewerChanged) {
        hydrateToken += 1;
        developQueue.cancelAll();
        externalQueue.clearCaches();
        cache.clear();
        clearAllMeta();
        loadedLive.clear();
        store.rotateSessionKey({ context: info });
        void disposeQuietly(store.clearProject({ context: info }));
        bumpStateVersion();
        return;
      }
      persistedKeyMeta.clear();
      persistedBoardMeta.clear();
      hydratePersistedIndex();
    },
    bumpAuthEpoch(/** @type {any} */ { clearStore = false } = {}) {
      const ctx = getCurrentContext();
      const info = buildPersistentSnapshotBucket(ctx);
      const nextEpoch = config.authEpoch + 1;
      config = { ...config, authEpoch: nextEpoch };
      writeStoredAuthEpoch(epochStorage(info.isPublicReview), info.projectKey, info.isPublicReview, nextEpoch);
      hydrateToken += 1;
      developQueue.cancelAll();
      cache.clear();
      clearAllMeta();
      loadedLive.clear();
      if (clearStore) {
        externalQueue.clearCaches();
        if (info.isPublicReview) store.rotateSessionKey({ context: ctx });
        void disposeQuietly(store.clearProject({ context: ctx }));
      }
      bumpStateVersion();
      return nextEpoch;
    },
    clearPersistentSnapshots() {
      const ctx = getCurrentContext();
      const info = buildPersistentSnapshotBucket(ctx);
      hydrateToken += 1;
      developQueue.cancelAll();
      externalQueue.clearCaches();
      cache.clear();
      clearAllMeta();
      if (info.isPublicReview) store.rotateSessionKey({ context: ctx });
      void disposeQuietly(store.clearProject({ context: ctx }));
      bumpStateVersion();
    },
    deleteSnapshot(/** @type {any} */ key) {
      developQueue.cancelByKey(key);
      memoryKeyMeta.delete(key);
      const boardId = boardIdFromSnapshotKey(key);
      const removed = cache.delete(key);
      if (boardId && !cache.hasBoard(boardId)) {
        memoryBoardMeta.delete(boardId);
      }
      return removed;
    },
    retainSnapshot: (/** @type {any} */ url) => cache.retain(url),
    releaseSnapshot: (/** @type {any} */ url) => cache.release(url),
    clearSnapshots: () => {
      clearPrewarmPending();
      developQueue.cancelAll();
      externalQueue.clear();
      cache.clear();
      memoryKeyMeta.clear();
      memoryBoardMeta.clear();
    },
    snapshotRevision: (/** @type {any} */ id) => snapshotRevisions.get(id) ?? 0,
    invalidateSnapshots(/** @type {any} */ id) {
      developQueue.cancelByBoard(id);
      const prefix = id + '\0';
      cache.deleteByPrefix(prefix);
      clearMetaByPrefix(memoryKeyMeta, prefix);
      clearMetaByPrefix(persistedKeyMeta, prefix);
      memoryBoardMeta.delete(id);
      persistedBoardMeta.delete(id);
      void disposeQuietly(store.deleteByBoard(id, { context: getCurrentContext() }));
      snapshotRevisions.set(id, (snapshotRevisions.get(id) ?? 0) + 1);
      bumpStateVersion();
      const doFetch = fetchImpl ?? (typeof globalThis.fetch === 'function' ? globalThis.fetch : null);
      if (!getCurrentContext().isPublicReview && typeof doFetch === 'function') {
        void disposeQuietly(doFetch(projectUrl('/api/board-snapshot?id=' + encodeURIComponent(id) + '&invalidate=1'), { method: 'POST' }));
      }
    },
    hasLoadedLive: (/** @type {any} */ key) => loadedLive.has(key),
    markLoadedLive(/** @type {any} */ key) {
      loadedLive.add(key);
    },
    clearLoadedLive(/** @type {any} */ key) {
      loadedLive.delete(key);
    },
  };

  developQueue = createSnapshotDevelopQueue({
    controller,
    externalQueue,
    now,
    ...developQueueOptions,
  });

  return controller;
}
