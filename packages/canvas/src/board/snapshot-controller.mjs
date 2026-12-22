import { projectUrl } from '../canvas/project-path.mjs';
import { boardIdFromSnapshotKey, createSnapshotCache } from './snapshot-cache.mjs';
import { createExternalImageCache } from './snapshot-capture.mjs';
import {
  buildPersistentSnapshotBucket,
  createSnapshotStore,
  defaultLocalStorage,
  defaultOrigin,
  defaultProjectSlug,
  defaultSessionStorage,
  isSnapshotStale,
  readStoredAuthEpoch,
  readStoredViewerScope,
  writeStoredAuthEpoch,
  writeStoredViewerScope,
} from './snapshot-store.mjs';

/**
 * 为单个画布实例创建快照控制器（挂在 bridges 实例上）：
 * - 统一管理内存快照缓存（零全局 Map 耦合）、IndexedDB 持久化与 capturedAt 超龄判定；
 * - 维护实例级 hasSnapshot / hasFreshSnapshot / authEpoch 与 snapshotStateVersion。
 */
export function createBoardSnapshotController({
  isPublicReviewRef,
  changed = () => {},
  store = createSnapshotStore(),
  cache = createSnapshotCache({ trackGlobal: false }),
  snapshotImages = createExternalImageCache(),
  localStorage = defaultLocalStorage(),
  sessionStorage = defaultSessionStorage(),
  fetchImpl = null,
  now = () => Date.now(),
} = {}) {
  const snapshotRevisions = new Map();
  const loadedLive = new Set();
  const memoryBoardCapturedAt = new Map();
  const persistedBoardCapturedAt = new Map();
  let stateVersion = 0;
  let hydrateToken = 0;
  let config = {
    origin: defaultOrigin(),
    projectSlug: defaultProjectSlug(),
    isPublicReview: Boolean(isPublicReviewRef?.current),
    viewerScope: '',
    authEpoch: 0,
  };
  let configuredBucketKey = '';

  const epochStorage = isPublic => (isPublic ? sessionStorage : (localStorage ?? sessionStorage));
  const getCurrentContext = () => ({
    ...config,
    isPublicReview: isPublicReviewRef ? Boolean(isPublicReviewRef.current) : config.isPublicReview,
  });

  const bumpStateVersion = () => {
    stateVersion += 1;
    changed();
  };

  function hydratePersistedIndex() {
    const token = ++hydrateToken;
    const ctx = getCurrentContext();
    void store.listBoardStates({ context: ctx }).then(boardMap => {
      if (token !== hydrateToken) return;
      persistedBoardCapturedAt.clear();
      for (const [boardId, ts] of boardMap) {
        persistedBoardCapturedAt.set(boardId, ts);
      }
      if (boardMap.size > 0) bumpStateVersion();
    }).catch(() => {});
  }

  return {
    get isPublicReview() {
      return isPublicReviewRef ? Boolean(isPublicReviewRef.current) : config.isPublicReview;
    },
    snapshotImages,
    snapshotStateVersion: () => stateVersion,
    snapshotEpoch: () => config.authEpoch,
    getSnapshot: key => cache.get(key),
    setSnapshot(key, url, { blob = null, capturedAt = now(), persist = true } = {}) {
      const boardId = boardIdFromSnapshotKey(key);
      const isPublic = getCurrentContext().isPublicReview;
      const hadBefore = boardId ? (cache.hasBoard(boardId) || persistedBoardCapturedAt.has(boardId)) : false;
      const prevTs = boardId ? (memoryBoardCapturedAt.get(boardId) ?? persistedBoardCapturedAt.get(boardId)) : undefined;
      const wasStale = prevTs !== undefined && isSnapshotStale(prevTs, { isPublicReview: isPublic, now: now() });
      const nowStale = isSnapshotStale(capturedAt, { isPublicReview: isPublic, now: now() });
      cache.set(key, url);
      if (boardId) {
        memoryBoardCapturedAt.set(boardId, capturedAt);
        if (persist && blob) {
          persistedBoardCapturedAt.set(boardId, capturedAt);
          void store.set(key, blob, { capturedAt, context: getCurrentContext() }).catch(() => {});
        }
        if (!hadBefore || wasStale !== nowStale) {
          bumpStateVersion();
        }
      }
    },
    async loadPersistentSnapshot(key) {
      const ctx = getCurrentContext();
      const loaded = await store.get(key, { context: ctx });
      if (!loaded) return null;
      const boardId = boardIdFromSnapshotKey(key);
      if (boardId) {
        const prev = persistedBoardCapturedAt.get(boardId);
        persistedBoardCapturedAt.set(boardId, loaded.capturedAt);
        if (prev !== loaded.capturedAt) bumpStateVersion();
      }
      return loaded;
    },
    hasSnapshot(boardId) {
      return Boolean(boardId && (cache.hasBoard(boardId) || persistedBoardCapturedAt.has(boardId)));
    },
    hasFreshSnapshot(boardId, nowMs = now()) {
      if (!boardId) return false;
      const isPublic = getCurrentContext().isPublicReview;
      if (cache.hasBoard(boardId)) {
        const ts = memoryBoardCapturedAt.get(boardId);
        return ts === undefined ? true : !isSnapshotStale(ts, { isPublicReview: isPublic, now: nowMs });
      }
      if (persistedBoardCapturedAt.has(boardId)) {
        const ts = persistedBoardCapturedAt.get(boardId);
        return !isSnapshotStale(ts, { isPublicReview: isPublic, now: nowMs });
      }
      return false;
    },
    configureSnapshotStore({ origin, projectSlug, isPublicReview, viewerScope = '' } = {}) {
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
        cache.clear();
        memoryBoardCapturedAt.clear();
        persistedBoardCapturedAt.clear();
        loadedLive.clear();
        store.rotateSessionKey({ context: info });
        void store.clearProject({ context: info }).catch(() => {});
        bumpStateVersion();
        return;
      }
      persistedBoardCapturedAt.clear();
      hydratePersistedIndex();
    },
    bumpAuthEpoch({ clearStore = false } = {}) {
      const ctx = getCurrentContext();
      const info = buildPersistentSnapshotBucket(ctx);
      const nextEpoch = config.authEpoch + 1;
      config = { ...config, authEpoch: nextEpoch };
      writeStoredAuthEpoch(epochStorage(info.isPublicReview), info.projectKey, info.isPublicReview, nextEpoch);
      hydrateToken += 1;
      cache.clear();
      memoryBoardCapturedAt.clear();
      persistedBoardCapturedAt.clear();
      loadedLive.clear();
      if (clearStore) {
        if (info.isPublicReview) store.rotateSessionKey({ context: ctx });
        void store.clearProject({ context: ctx }).catch(() => {});
      }
      bumpStateVersion();
      return nextEpoch;
    },
    clearPersistentSnapshots() {
      const ctx = getCurrentContext();
      const info = buildPersistentSnapshotBucket(ctx);
      hydrateToken += 1;
      cache.clear();
      memoryBoardCapturedAt.clear();
      persistedBoardCapturedAt.clear();
      if (info.isPublicReview) store.rotateSessionKey({ context: ctx });
      void store.clearProject({ context: ctx }).catch(() => {});
      bumpStateVersion();
    },
    deleteSnapshot: key => cache.delete(key),
    retainSnapshot: url => cache.retain(url),
    releaseSnapshot: url => cache.release(url),
    clearSnapshots: () => {
      cache.clear();
      snapshotImages.clear();
      memoryBoardCapturedAt.clear();
    },
    snapshotRevision: id => snapshotRevisions.get(id) ?? 0,
    invalidateSnapshots(id) {
      cache.deleteByPrefix(id + '\0');
      memoryBoardCapturedAt.delete(id);
      persistedBoardCapturedAt.delete(id);
      void store.deleteByBoard(id, { context: getCurrentContext() }).catch(() => {});
      snapshotRevisions.set(id, (snapshotRevisions.get(id) ?? 0) + 1);
      bumpStateVersion();
      const doFetch = fetchImpl ?? (typeof globalThis.fetch === 'function' ? globalThis.fetch : null);
      if (!getCurrentContext().isPublicReview && typeof doFetch === 'function') {
        void doFetch(projectUrl('/api/board-snapshot?id=' + encodeURIComponent(id) + '&invalidate=1'), { method: 'POST' }).catch(() => {});
      }
    },
    hasLoadedLive: key => loadedLive.has(key),
    markLoadedLive(key) {
      loadedLive.add(key);
    },
    clearLoadedLive(key) {
      loadedLive.delete(key);
    },
  };
}
