// @ts-check
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { projectUrl } from '../canvas/project-path.mjs';
import { boardLoadDeadline, boardSlowAfter, resolveSnapshotFetchPlan } from './board-status.mjs';
import { decodeAndCommitSnapshotBlob } from './snapshot-pipeline.mjs';
import { scheduleSnapshotFetch, snapshotRequestQueue } from './snapshot-request-queue.mjs';
import { canAdoptHydratedSnapshot } from './snapshot-store.mjs';

/** @param {any} params */
function hydratePersistentSnapshot(params) {
  const {
    bridges,
    snapshotKey,
    activeKey,
    activeCaptureKeyRef,
    seqRef,
    imageRef,
    hasControllerSnapshots,
    setLocalSnapshot,
    setSnapshotStatus,
    setHydratingPersistent,
    isCancelled,
  } = params;
  const hydrateSeq = ++seqRef.current.capture;
  const canAdopt = () => canAdoptHydratedSnapshot({
    activeKey,
    currentActiveKey: activeCaptureKeyRef.current,
    hydrateSeq,
    adoptedSeq: seqRef.current.adopted,
    hasCurrentImage: Boolean(imageRef.current),
    cancelled: isCancelled(),
  });
  setHydratingPersistent(true);
  void bridges.loadPersistentSnapshot(snapshotKey).then(async (/** @type {any} */ loaded) => {
    if (!loaded?.blob || !canAdopt()) return;
    await decodeAndCommitSnapshotBlob(loaded.blob, {
      canCommit: canAdopt,
      commit: (/** @type {any} */ url) => {
        const ok = bridges.setSnapshot
          ? bridges.setSnapshot(snapshotKey, url, { capturedAt: loaded.capturedAt, quality: loaded.quality, persist: false })
          : true;
        if (ok === false) return false;
        seqRef.current.adopted = hydrateSeq;
        imageRef.current = url;
        if (!hasControllerSnapshots) setLocalSnapshot(url);
        setSnapshotStatus('ready');
        return true;
      },
    });
  }).then(
    () => undefined,
    () => undefined,
  ).finally(() => {
    if (!isCancelled() && activeCaptureKeyRef.current === activeKey) setHydratingPersistent(false);
  });
}

/**
 * 管理画板静态快照的本地回退态、持久化水合、句柄引用计数与重试状态。
 * @param {any} params
 */
export function useLiveContentSnapshotState({
  bridges,
  snapshotKey,
  snapshotRevision,
  snapshotEpoch,
  hasControllerSnapshots,
  controllerSnapshot,
  isPublicReview,
  taskPriority,
  basePage,
}) {
  const [attempt, setAttempt] = useState(0);
  const [localSnapshot, setLocalSnapshot] = useState(/** @type {any} */ (null));
  const [snapshotStatus, setSnapshotStatus] = useState(isPublicReview ? 'empty' : 'loading');
  const [refreshing, setRefreshing] = useState(false);
  const [hydratingPersistent, setHydratingPersistent] = useState(false);

  const refreshStateRef = useRef({ refresh: false, pending: false, lastRevision: snapshotRevision });
  const imageRef = useRef(/** @type {any} */ (null));
  const seqRef = useRef({ capture: 0, adopted: 0 });
  const activeCaptureKeyRef = useRef('');

  const cached = controllerSnapshot ?? localSnapshot;
  imageRef.current = cached;
  const snapshot = basePage ? cached : null;

  if (refreshStateRef.current.lastRevision !== snapshotRevision) {
    refreshStateRef.current.lastRevision = snapshotRevision;
    refreshStateRef.current.pending = true;
  }

  useEffect(() => {
    bridges?.updateSnapshotPriority?.(snapshotKey, taskPriority);
  }, [bridges, snapshotKey, taskPriority]);

  useLayoutEffect(() => {
    const activeKey = `${snapshotKey}\0${snapshotRevision}\0${snapshotEpoch}`;
    activeCaptureKeyRef.current = activeKey;
    const remembered = bridges?.getSnapshot?.(snapshotKey) ?? null;
    imageRef.current = remembered;
    if (!hasControllerSnapshots) setLocalSnapshot(remembered);
    setRefreshing(false);
    setSnapshotStatus(remembered ? 'ready' : (isPublicReview || bridges?.hasLoadedLive?.(snapshotKey)) ? 'empty' : 'loading');
    let cancelled = false;
    if (!remembered && typeof bridges?.loadPersistentSnapshot === 'function') {
      hydratePersistentSnapshot({
        bridges,
        snapshotKey,
        activeKey,
        activeCaptureKeyRef,
        seqRef,
        imageRef,
        hasControllerSnapshots,
        setLocalSnapshot,
        setSnapshotStatus,
        setHydratingPersistent,
        isCancelled: () => cancelled,
      });
    } else {
      setHydratingPersistent(false);
    }
    return () => {
      cancelled = true;
      activeCaptureKeyRef.current = '';
      imageRef.current = null;
    };
  }, [bridges, hasControllerSnapshots, isPublicReview, snapshotKey, snapshotRevision, snapshotEpoch]);

  useLayoutEffect(() => {
    if (!cached || !bridges?.retainSnapshot) return undefined;
    bridges.retainSnapshot(cached);
    return () => bridges.releaseSnapshot(cached);
  }, [bridges, cached]);

  const markCaptured = useCallback(() => {
    seqRef.current.adopted = ++seqRef.current.capture;
    refreshStateRef.current.pending = false;
  }, []);

  const retrySnapshot = useCallback(() => {
    if (isPublicReview) return;
    bridges?.clearLoadedLive?.(snapshotKey);
    refreshStateRef.current.refresh = true;
    setRefreshing(true);
    setAttempt((/** @type {any} */ value) => value + 1);
  }, [bridges, isPublicReview, snapshotKey]);

  return {
    attempt,
    cached,
    snapshot,
    snapshotStatus,
    setSnapshotStatus,
    setLocalSnapshot,
    refreshing,
    setRefreshing,
    hydratingPersistent,
    refreshStateRef,
    imageRef,
    activeCaptureKeyRef,
    markCaptured,
    retrySnapshot,
  };
}

/**
 * 调度 `/api/board-snapshot` 远端快照拉取并解码提交到控制器缓存。
 * @param {any} params
 */
export function useLiveContentSnapshotFetch({
  snapState,
  disableSnapshots,
  display,
  effectiveLive,
  isPublicReview,
  boardId,
  bridges,
  hasControllerSnapshots,
  snapshotKey,
  snapshotRevision,
  snapshotEpoch,
  basePage,
  hideDeviceNotch,
}) {
  const {
    attempt,
    cached,
    hydratingPersistent,
    refreshStateRef,
    imageRef,
    activeCaptureKeyRef,
    setLocalSnapshot,
    setSnapshotStatus,
    setRefreshing,
  } = snapState;

  useEffect(() => {
    if (disableSnapshots || hydratingPersistent) return;
    const prefetch = display === 'prefetch';
    const isQueued = display === 'queued';
    const plan = resolveSnapshotFetchPlan({
      display,
      effectiveLive,
      basePage,
      isPublicReview,
      hasImage: Boolean(cached),
      hasLoadedLive: Boolean(bridges?.hasLoadedLive?.(snapshotKey)),
      forceRefresh: refreshStateRef.current.refresh || refreshStateRef.current.pending,
      snapshotRevision,
    });
    if (!plan.shouldFetch) {
      if (plan.initialStatus !== null) setSnapshotStatus(plan.initialStatus);
      return;
    }
    const activeKey = `${snapshotKey}\0${snapshotRevision}\0${snapshotEpoch}`;
    const { useCacheOnly, startDeadline, initialStatus, forceRefresh } = plan;
    const controller = new AbortController();
    setSnapshotStatus(/** @type {any} */ (initialStatus));
    const params = new URLSearchParams({ id: boardId, hideDeviceNotch: hideDeviceNotch ? '1' : '0' });
    if (useCacheOnly) params.set('cached', '1');
    else if (forceRefresh) params.set('refresh', '1');
    if (!isQueued) {
      refreshStateRef.current.refresh = false;
      refreshStateRef.current.pending = false;
    }
    const stopTimers = scheduleSnapshotFetch({
      url: projectUrl('/api/board-snapshot?' + params),
      signal: controller.signal,
      queue: bridges?.snapshotQueue ?? snapshotRequestQueue,
      useCacheOnly,
      startDeadline,
      priority: forceRefresh ? 0 : (display === 'snapshot' ? 1 : 2),
      slowAfterMs: boardSlowAfter,
      deadlineMs: boardLoadDeadline,
      isActive: () => activeCaptureKeyRef.current === activeKey,
      onStatus: setSnapshotStatus,
      onTimeout: () => controller.abort(),
      onEmpty: () => { if (!prefetch && !isQueued) setSnapshotStatus('empty'); },
      onBlob: async (/** @type {any} */ blob, /** @type {any} */ signal) => {
        await decodeAndCommitSnapshotBlob(blob, {
          canCommit: () => !signal.aborted && activeCaptureKeyRef.current === activeKey,
          commit: (/** @type {any} */ url) => {
            const ok = bridges?.setSnapshot
              ? bridges.setSnapshot(snapshotKey, url, { blob, capturedAt: Date.now(), quality: 'good' })
              : true;
            if (ok === false) return false;
            imageRef.current = url;
            if (!hasControllerSnapshots) setLocalSnapshot(url);
            setSnapshotStatus('ready');
            return true;
          },
        });
      },
      onFinally: () => setRefreshing(false),
    });
    return () => {
      stopTimers();
      controller.abort();
    };
  }, [
    disableSnapshots, display, effectiveLive, isPublicReview, boardId, bridges, cached,
    hasControllerSnapshots, snapshotKey, snapshotRevision, snapshotEpoch, attempt, basePage,
    hydratingPersistent, hideDeviceNotch, refreshStateRef, imageRef, activeCaptureKeyRef,
    setLocalSnapshot, setSnapshotStatus, setRefreshing,
  ]);
}
