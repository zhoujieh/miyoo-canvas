// @ts-check
import { useEffect, useRef, useState } from 'react';
import { BRIDGE_COMMANDS } from '@miyoo/schema/bridge-messages';
import { canCaptureLiveSnapshot } from './board-status.mjs';
import { createSnapshotCaptureScheduler } from './snapshot-capture.mjs';

const DEPARTURE_FREEZE_TIMEOUT_MS = 800;
const DEPARTURE_FETCH_BUDGET_MS = 450;

/** @param {any} params */
function createLiveFreezeHandler({
  boardId,
  bridges,
  snapshotKey,
  snapshotScale,
  activeKey,
  activeCaptureKeyRef,
  metaRef,
  markCaptured,
}) {
  return async (/** @type {any} */ _rev, /** @type {any} */ { departure = false } = {}) => {
    const frame = bridges?.get?.(boardId);
    if (!frame?.ready || frame.canCaptureSnapshot === false || !metaRef.current.basePage || activeCaptureKeyRef.current !== activeKey) {
      return false;
    }
    const timeoutMs = departure ? DEPARTURE_FREEZE_TIMEOUT_MS : 6000;
    const payload = departure
      ? { scale: snapshotScale, fetchBudgetMs: DEPARTURE_FETCH_BUDGET_MS }
      : { scale: snapshotScale };
    const frozen = await frame.request(BRIDGE_COMMANDS.CAPTURE_SNAPSHOT, payload, timeoutMs).then((/** @type {any} */ v) => v, () => null);
    if (!frozen || activeCaptureKeyRef.current !== activeKey || !metaRef.current.basePage) {
      return false;
    }
    markCaptured();
    if (typeof bridges?.submitFrozenSnapshot === 'function') {
      void bridges.submitFrozenSnapshot({
        snapshotKey,
        boardId,
        frozen,
        priority: metaRef.current.priority,
      });
      return true;
    }
    return false;
  };
}

/**
 * 管理活页内嵌截图调度、离开前离场冻结冲洗（departure flush）及路由/可见性脏标记。
 * @param {any} params
 */
export function useLiveContentCapture({
  boardId,
  bridges,
  display,
  live,
  warm,
  canCaptureNow,
  disableSnapshots,
  frameReady,
  frameCanCapture,
  frameDocKey,
  frameRoute,
  snapshotKey,
  snapshotRevision,
  snapshotEpoch,
  snapshotScale,
  taskPriority,
  basePage,
  activeCaptureKeyRef,
  markCaptured,
}) {
  const [prevLive, setPrevLive] = useState(live);
  const [flushing, setFlushing] = useState(false);
  const schedulerRef = useRef(/** @type {any} */ (null));
  const metaRef = useRef({
    priority: taskPriority,
    basePage,
    effectiveWarm: warm,
    prevDisplay: display,
    prevRoute: '',
  });

  if (prevLive !== live) {
    setPrevLive(live);
    if (live && flushing) setFlushing(false);
    else if (!live && canCaptureNow && schedulerRef.current?.isDirty?.()) setFlushing(true);
  } else if (flushing && !canCaptureNow) {
    setFlushing(false);
  }

  const effectiveLive = live || flushing;
  const effectiveWarm = warm || flushing;
  // 放开公网评审模式客户端活页截图，严禁触发服务端 /api/board-snapshot（由 resolveSnapshotFetchPlan 守门）。
  const canCaptureLive = canCaptureLiveSnapshot({ display, flushing });

  metaRef.current.priority = taskPriority;
  metaRef.current.basePage = basePage;
  metaRef.current.effectiveWarm = effectiveWarm;

  useEffect(() => {
    if (disableSnapshots || !canCaptureLive || !frameReady || !canCaptureNow || !frameCanCapture) {
      schedulerRef.current?.dispose();
      schedulerRef.current = null;
      return undefined;
    }
    const activeKey = `${snapshotKey}\0${snapshotRevision}\0${snapshotEpoch}`;
    const doFreeze = createLiveFreezeHandler({
      boardId, bridges, snapshotKey, snapshotScale, activeKey, activeCaptureKeyRef, metaRef, markCaptured,
    });
    const scheduler = createSnapshotCaptureScheduler({
      mode: metaRef.current.effectiveWarm ? 'warm' : 'live',
      shouldRecaptureOnResource: () => bridges?.getSnapshotQuality?.(snapshotKey) !== 'good',
      capture: doFreeze,
    });
    schedulerRef.current = scheduler;
    scheduler.markDirty('initial');
    const frame = bridges?.get?.(boardId);
    const unsubscribe = frame?.subscribeContentChange?.((/** @type {any} */ reason) => scheduler.markDirty(reason));
    return () => {
      unsubscribe?.();
      scheduler.dispose();
      if (schedulerRef.current === scheduler) schedulerRef.current = null;
    };
  }, [
    disableSnapshots, canCaptureLive, frameReady, frameCanCapture, frameDocKey, canCaptureNow,
    bridges, boardId, snapshotKey, snapshotRevision, snapshotEpoch, snapshotScale, activeCaptureKeyRef, markCaptured,
  ]);

  useEffect(() => {
    const prevDisplay = metaRef.current.prevDisplay;
    metaRef.current.prevDisplay = display;
    const scheduler = schedulerRef.current;
    if (scheduler) {
      if (prevDisplay === 'live' && display === 'warm' && scheduler.isDirty()) {
        void scheduler.flush({ departure: true });
      }
      scheduler.setMode(effectiveWarm ? 'warm' : 'live');
    }
    const prevRoute = metaRef.current.prevRoute;
    metaRef.current.prevRoute = frameRoute;
    if (prevRoute && frameRoute && prevRoute !== frameRoute && canCaptureLive && frameReady && canCaptureNow) {
      schedulerRef.current?.markDirty('route');
    }
  }, [display, effectiveWarm, frameRoute, canCaptureLive, frameReady, canCaptureNow]);

  useEffect(() => {
    if (!canCaptureLive || !frameReady || !canCaptureNow) return undefined;
    const onVisibility = () => {
      if (document.hidden && schedulerRef.current?.isDirty?.()) {
        void schedulerRef.current.flush({ departure: true });
      }
    };
    document.addEventListener('visibilitychange', onVisibility);
    return () => document.removeEventListener('visibilitychange', onVisibility);
  }, [canCaptureLive, frameReady, canCaptureNow]);

  useEffect(() => {
    if (!flushing) return undefined;
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      setFlushing(false);
    };
    const timer = setTimeout(finish, DEPARTURE_FREEZE_TIMEOUT_MS);
    void (schedulerRef.current?.flush({ departure: true }) ?? Promise.resolve()).finally(finish);
    return () => {
      done = true;
      clearTimeout(timer);
    };
  }, [flushing]);

  return { flushing, effectiveLive, effectiveWarm };
}
