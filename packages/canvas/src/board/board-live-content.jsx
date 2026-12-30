// @ts-check
import React, { useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { BRIDGE_COMMANDS, BRIDGE_PAGE_TYPES } from '@miyoo/schema/bridge-messages';
import { AppTabBar } from './app-tab-bar';
import { matchesSnapshot } from './route-recovery.mjs';
import { PageRecovery, LiveFrame, useAppStackState } from './board-bridge';
import {
  boardLoadDeadline, boardSlowAfter, buildBoardSnapshotKey, canCaptureLiveSnapshot, resolveSnapshotFetchPlan,
} from './board-status.mjs';
import { projectUrl } from '../canvas/project-path.mjs';
import { preferencesStore } from '../workspace/preferences.mjs';
import { createSnapshotCaptureScheduler } from './snapshot-capture.mjs';
import { decodeAndCommitSnapshotBlob, resolveSnapshotTaskPriority } from './snapshot-pipeline.mjs';
import { scheduleSnapshotFetch, snapshotRequestQueue } from './snapshot-request-queue.mjs';
import { canAdoptHydratedSnapshot } from './snapshot-store.mjs';
import { LayerCover, imageUrl, useLiveLoadStatus } from './board-content-layers';

const DEPARTURE_FREEZE_TIMEOUT_MS = 800;
const DEPARTURE_FETCH_BUDGET_MS = 450;

const noopSubscribe = () => () => {};
function selectLayerStackSignature(/** @type {any} */ bridges, /** @type {any} */ ctx) {
  const stack = bridges?.getStack?.(ctx.boardId);
  const frame = bridges?.getLayer?.(ctx.boardId, ctx.layerId) ?? (ctx.isTop ? bridges?.get?.(ctx.boardId) : null);
  const route = frame?.state?.route ?? '';
  return stack ? `${stack.activeTabId ?? ''}|${stack.activeLayerId ?? ''}|${stack.depth ?? 0}|${stack.exitingLayer?.id ?? ''}|${route}` : route;
}

const useBridgeSelector = (/** @type {any} */ bridges, /** @type {any} */ selector) =>
  useSyncExternalStore(bridges?.subscribe ?? noopSubscribe, selector, selector);

function LiveLayer(/** @type {any} */ {
  board, source, layer, index, isTop, isParked, exiting, stackActive, showTab, tabBar,
  activeTabId, display, interactive, mode, bridges, isPublicReview, snapshot, snapshotStatus, poster,
  fallback, onRetrySnapshot, onPosterError, onSelectTab, onClearExit,
  effectiveSafeAreaMode = 'cover', declaredSafeAreaMode = 'auto',
  frameOverride = null, skipFrameContext = false,
}) {
  const [liveAttempt, setLiveAttempt] = useState(0);
  const handleLayerDeadline = useCallback(() => {
    bridges?.getLayer?.(board.id, layer.id)?.markFailed?.();
    if (isTop) bridges?.get?.(board.id)?.markFailed?.();
  }, [bridges, board.id, layer.id, isTop]);
  const [status, liveStatus, loadError] = useLiveLoadStatus(true, liveAttempt, handleLayerDeadline);
  const layerBoard = useMemo(
    () => (showTab ? { ...board, device: { ...board.device, bottom: 0 } } : board),
    [board, showTab],
  );
  const { top: deviceTop, right: deviceRight, bottom: deviceBottom, left: deviceLeft } = board.device;
  const deviceSafeArea = useMemo(
    () => ({ top: deviceTop, right: deviceRight, bottom: deviceBottom, left: deviceLeft }),
    [deviceTop, deviceRight, deviceBottom, deviceLeft],
  );
  useBridgeSelector(bridges, () => selectLayerStackSignature(bridges, { boardId: board.id, layerId: layer.id, isTop }));
  const ready = status === 'ready';
  const showSnapshot = index === 0 ? snapshot : null;
  const loadStatus = status;
  const layerFallback = index === 0 ? fallback : false;
  const failure = loadStatus === 'failed' && !layerFallback;
  const handleStackEvent = useCallback((/** @type {any} */ event) => {
    // 首层返回边界对普通画板同样有效，不依赖页面栈是否启用。
    if (event.type === BRIDGE_PAGE_TYPES.BACK_BOUNDARY) {
      if (isTop) bridges.emitBackBoundary(board.id);
      return;
    }
    if (!isTop || !stackActive) return;
    if (event.type === BRIDGE_PAGE_TYPES.PUSH_PAGE) bridges.pushPage(board.id, { url: event.url, source, presentation: event.presentation });
    else if (event.type === BRIDGE_PAGE_TYPES.POP_PAGE) bridges.popPage(board.id);
  }, [isTop, stackActive, bridges, board.id, source]);
  const retry = () => {
    setLiveAttempt((/** @type {any} */ value) => value + 1);
    if (index === 0 && display === 'snapshot') onRetrySnapshot();
  };
  return (
    <div
      className="device-stack-layer"
      data-stack-layer={index}
      data-stack-top={isTop ? 'true' : undefined}
      data-stack-enter={layer.animateEnter ? 'true' : undefined}
      data-stack-presentation={layer.presentation === 'present' ? 'present' : undefined}
      data-stack-exiting={exiting ? 'true' : undefined}
      data-stack-parked={isParked ? 'true' : undefined}
      inert={!isTop}
      onTransitionEnd={exiting ? (/** @type {any} */ event) => {
        if (event.target === event.currentTarget && event.propertyName === 'transform') onClearExit?.();
      } : undefined}
    >
      <div className="device-layer-body">
        <LiveFrame
          key={liveAttempt}
          board={layerBoard}
          source={source}
          url={layer.url}
          layerId={layer.id}
          isTop={isTop}
          stackEnabled={stackActive && Boolean(source.bridgeOrigin)}
          hasStackParent={index > 0}
          deviceSafeArea={deviceSafeArea}
          effectiveSafeAreaMode={effectiveSafeAreaMode}
          declaredSafeAreaMode={declaredSafeAreaMode}
          frameOverride={frameOverride}
          skipFrameContext={skipFrameContext}
          interactive={interactive}
          mode={mode}
          bridges={bridges}
          hidden={!ready}
          onStatus={liveStatus}
          onStackEvent={handleStackEvent}
        />
        <LayerCover
          ready={ready && !(display === 'warm' && showSnapshot)}
          snapshot={showSnapshot}
          failure={failure}
          fallback={layerFallback}
          paused={false}
          board={board}
          source={source}
          loadError={loadError}
          bridges={bridges}
          isPublicReview={isPublicReview}
          poster={poster}
          title={board.title}
          loadStatus={index === 0 ? (status === 'ready' ? snapshotStatus : status) : loadStatus}
          showCover={true}
          retry={retry}
          onPosterError={onPosterError}
        />
      </div>
      {showTab && (
        <AppTabBar
          tabBar={tabBar}
          activeId={activeTabId}
          interactive={interactive && isTop}
          mode={mode}
          theme={board.theme}
          bottomInset={effectiveSafeAreaMode === 'inset' ? 0 : deviceBottom}
          onSelectTab={onSelectTab}
        />
      )}
    </div>
  );
}

export function LiveContent(/** @type {any} */ {
  board, source, display, interactive, mode, bridges, isPublicReview, tabBar, stackActive,
  selected = false, visible = undefined, curtainRetryNonce = 0, suppressFailureOverlay = false, onFrameStatus = null,
  effectiveSafeAreaMode = 'cover', declaredSafeAreaMode = 'auto',
  frameOverride = null, skipFrameContext = false, disableSnapshots = false,
}) {
  const [attempt, setAttempt] = useState(0);
  const [liveAttempt, setLiveAttempt] = useState(0);
  const [localSnapshot, setLocalSnapshot] = useState(/** @type {any} */ (null));
  const [snapshotStatus, setSnapshotStatus] = useState(isPublicReview ? 'empty' : 'loading');
  const [refreshing, setRefreshing] = useState(false);
  const [posterBroken, setPosterBroken] = useState(false);
  const refresh = useRef(false);
  const pendingRefreshRef = useRef(false);
  const image = useRef(/** @type {any} */ (null));
  const schedulerRef = useRef(/** @type {any} */ (null));
  const captureSeqRef = useRef(0);
  const adoptedSeqRef = useRef(0);
  const warm = display === 'warm';
  const live = warm || display === 'live';
  const queued = display === 'queued';
  const appContainer = Boolean(tabBar || stackActive);
  const snapshotScale = board.device?.kind === 'phone' ? 2 : 1;
  const taskPriority = resolveSnapshotTaskPriority({
    selected: Boolean(selected), visible: visible !== undefined ? Boolean(visible) : (display === 'live' || display === 'snapshot'),
  });
  const priorityRef = useRef(taskPriority);
  priorityRef.current = taskPriority;
  const { top, bottom, left, right } = board.device;
  const deviceSafeArea = useMemo(() => ({ top, right, bottom, left }), [top, right, bottom, left]);
  const poster = board.poster && !posterBroken ? imageUrl(board.poster) : null;
  useEffect(() => setPosterBroken(false), [board.poster]);
  const stack = useAppStackState(bridges, board.id);
  const pages = /** @type {any} */ (useContext(PageRecovery));
  const entry = stack?.layers.at(-1)?.url ?? source.url;
  const basePage = matchesSnapshot(source, entry, pages?.get(stack?.activeLayerId));
  const hideDeviceNotch = useSyncExternalStore(
    preferencesStore?.subscribe ?? noopSubscribe, () => preferencesStore?.getSnapshot()?.hideDeviceNotch ?? true, () => true,
  );
  const snapshotKey = buildBoardSnapshotKey(board.id, { source, context: board.context, theme: board.theme, device: board.device, hideDeviceNotch });
  const hasControllerSnapshots = typeof bridges?.peekSnapshot === 'function';
  const controllerSnapshot = useBridgeSelector(bridges, () => (hasControllerSnapshots ? bridges.peekSnapshot(snapshotKey) : (bridges?.getSnapshot?.(snapshotKey) ?? null)));
  const cached = controllerSnapshot ?? localSnapshot;
  image.current = cached;
  const snapshot = basePage ? cached : null;
  const canCaptureNow = Boolean(source.bridgeOrigin) && basePage && (!appContainer || (stack?.layers.length ?? 1) <= 1);
  const [prevLive, setPrevLive] = useState(live);
  const [flushing, setFlushing] = useState(false);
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
  const handleBoardDeadline = useCallback(() => { bridges?.get?.(board.id)?.markFailed?.(); }, [bridges, board.id]);
  const [status, liveStatus, loadError] = useLiveLoadStatus(effectiveLive && !appContainer, liveAttempt + curtainRetryNonce, handleBoardDeadline);
  const snapshotRevision = useBridgeSelector(bridges, () => bridges?.snapshotRevision?.(board.id) ?? 0);
  const snapshotEpoch = useBridgeSelector(bridges, () => bridges?.snapshotEpoch?.() ?? 0);
  const frameReady = useBridgeSelector(bridges, () => Boolean(bridges?.get?.(board.id)?.ready));
  useEffect(() => { onFrameStatus?.(frameReady ? 'ready' : status, loadError); }, [frameReady, status, loadError, onFrameStatus]);
  const frameCanCapture = useBridgeSelector(bridges, () => bridges?.get?.(board.id)?.canCaptureSnapshot !== false);
  const frameDocKey = useBridgeSelector(bridges, () => bridges?.get?.(board.id)?.documentKey ?? '');
  const frameRoute = useBridgeSelector(bridges, () => bridges?.get?.(board.id)?.state?.route ?? '');
  const basePageRef = useRef(basePage);
  basePageRef.current = basePage;
  const activeCaptureKeyRef = useRef('');
  const [hydratingPersistent, setHydratingPersistent] = useState(false);
  const lastRevisionRef = useRef(snapshotRevision);
  if (lastRevisionRef.current !== snapshotRevision) {
    lastRevisionRef.current = snapshotRevision;
    pendingRefreshRef.current = true;
  }

  useEffect(() => {
    bridges?.updateSnapshotPriority?.(snapshotKey, taskPriority);
  }, [bridges, snapshotKey, taskPriority]);

  useLayoutEffect(() => {
    const activeKey = `${snapshotKey}\0${snapshotRevision}\0${snapshotEpoch}`;
    activeCaptureKeyRef.current = activeKey;
    const remembered = bridges?.getSnapshot?.(snapshotKey) ?? null;
    image.current = remembered;
    if (!hasControllerSnapshots) setLocalSnapshot(remembered);
    setRefreshing(false);
    setSnapshotStatus(remembered ? 'ready' : (isPublicReview || bridges?.hasLoadedLive?.(snapshotKey)) ? 'empty' : 'loading');
    let cancelled = false;
    if (!remembered && typeof bridges?.loadPersistentSnapshot === 'function') {
      const hydrateSeq = ++captureSeqRef.current;
      const canAdopt = () => canAdoptHydratedSnapshot({
        activeKey, currentActiveKey: activeCaptureKeyRef.current, hydrateSeq,
        adoptedSeq: adoptedSeqRef.current, hasCurrentImage: Boolean(image.current), cancelled,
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
            adoptedSeqRef.current = hydrateSeq;
            image.current = url;
            if (!hasControllerSnapshots) setLocalSnapshot(url);
            setSnapshotStatus('ready');
            return true;
          },
        });
      }).then(
        () => undefined,
        () => undefined,
      ).finally(() => {
        if (!cancelled && activeCaptureKeyRef.current === activeKey) setHydratingPersistent(false);
      });
    } else {
      setHydratingPersistent(false);
    }
    return () => {
      cancelled = true;
      activeCaptureKeyRef.current = '';
      image.current = null;
    };
  }, [bridges, hasControllerSnapshots, isPublicReview, snapshotKey, snapshotRevision, snapshotEpoch]);
  useLayoutEffect(() => {
    if (!cached || !bridges?.retainSnapshot) return undefined;
    bridges.retainSnapshot(cached);
    return () => bridges.releaseSnapshot(cached);
  }, [bridges, cached]);
  useLayoutEffect(() => {
    if (effectiveLive) bridges?.markLoadedLive?.(snapshotKey);
  }, [bridges, effectiveLive, snapshotKey]);
  const effectiveWarmRef = useRef(effectiveWarm);
  effectiveWarmRef.current = effectiveWarm;
  useEffect(() => {
    if (disableSnapshots || !canCaptureLive || !frameReady || !canCaptureNow || !frameCanCapture) {
      schedulerRef.current?.dispose();
      schedulerRef.current = null;
      return undefined;
    }
    const activeKey = `${snapshotKey}\0${snapshotRevision}\0${snapshotEpoch}`;
    const doFreeze = async (/** @type {any} */ _rev, /** @type {any} */ { departure = false } = {}) => {
      const frame = bridges?.get?.(board.id);
      if (!frame?.ready || frame.canCaptureSnapshot === false || !basePageRef.current || activeCaptureKeyRef.current !== activeKey) {
        return false;
      }
      const timeoutMs = departure ? DEPARTURE_FREEZE_TIMEOUT_MS : 6000;
      const payload = departure
        ? { scale: snapshotScale, fetchBudgetMs: DEPARTURE_FETCH_BUDGET_MS }
        : { scale: snapshotScale };
      const frozen = await frame.request(BRIDGE_COMMANDS.CAPTURE_SNAPSHOT, payload, timeoutMs).then((/** @type {any} */ v) => v, () => null);
      if (!frozen || activeCaptureKeyRef.current !== activeKey || !basePageRef.current) {
        return false;
      }
      adoptedSeqRef.current = ++captureSeqRef.current;
      pendingRefreshRef.current = false;
      if (typeof bridges?.submitFrozenSnapshot === 'function') {
        void bridges.submitFrozenSnapshot({
          snapshotKey,
          boardId: board.id,
          frozen,
          priority: priorityRef.current,
        });
        return true;
      }
      return false;
    };
    const scheduler = createSnapshotCaptureScheduler({
      mode: effectiveWarmRef.current ? 'warm' : 'live',
      shouldRecaptureOnResource: () => bridges?.getSnapshotQuality?.(snapshotKey) !== 'good',
      capture: doFreeze,
    });
    schedulerRef.current = scheduler;
    scheduler.markDirty('initial');
    const frame = bridges?.get?.(board.id);
    const unsubscribe = frame?.subscribeContentChange?.((/** @type {any} */ reason) => scheduler.markDirty(reason));
    return () => {
      unsubscribe?.();
      scheduler.dispose();
      if (schedulerRef.current === scheduler) schedulerRef.current = null;
    };
  }, [disableSnapshots, canCaptureLive, frameReady, frameCanCapture, frameDocKey, canCaptureNow, bridges, board.id, snapshotKey, snapshotRevision, snapshotEpoch, snapshotScale]);
  const prevDisplayRef = useRef(display);
  useEffect(() => {
    const prevDisplay = prevDisplayRef.current;
    prevDisplayRef.current = display;
    const scheduler = schedulerRef.current;
    if (!scheduler) return;
    if (prevDisplay === 'live' && display === 'warm' && scheduler.isDirty()) {
      void scheduler.flush({ departure: true });
    }
    scheduler.setMode(effectiveWarm ? 'warm' : 'live');
  }, [display, effectiveWarm]);
  const prevRouteRef = useRef('');
  useEffect(() => {
    const prev = prevRouteRef.current;
    prevRouteRef.current = frameRoute;
    if (prev && frameRoute && prev !== frameRoute && canCaptureLive && frameReady && canCaptureNow) {
      schedulerRef.current?.markDirty('route');
    }
  }, [frameRoute, canCaptureLive, frameReady, canCaptureNow]);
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
      forceRefresh: refresh.current || pendingRefreshRef.current,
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
    const params = new URLSearchParams({ id: board.id, hideDeviceNotch: hideDeviceNotch ? '1' : '0' });
    if (useCacheOnly) params.set('cached', '1');
    else if (forceRefresh) params.set('refresh', '1');
    if (!isQueued) {
      refresh.current = false;
      pendingRefreshRef.current = false;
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
            image.current = url;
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
  }, [disableSnapshots, display, effectiveLive, isPublicReview, board.id, bridges, cached, hasControllerSnapshots, snapshotKey, snapshotRevision, snapshotEpoch, attempt, basePage, hydratingPersistent, hideDeviceNotch]);

  useLayoutEffect(() => {
    if (appContainer) bridges.syncStack(board.id, source.url, tabBar, stackActive);
    else bridges.clearStack(board.id);
  }, [appContainer, bridges, board.id, source.url, tabBar, stackActive]);
  useLayoutEffect(() => {
    if (appContainer && !effectiveLive) bridges.markStackUnloaded(board.id);
  }, [appContainer, bridges, board.id, effectiveLive]);

  const loadedBefore = Boolean(bridges?.hasLoadedLive?.(snapshotKey));
  const effectiveSnapshotStatus = snapshot ? 'ready' : (loadedBefore && !refreshing && !queued) ? 'empty' : snapshotStatus;
  const fallback = basePage && !effectiveLive && (effectiveSnapshotStatus === 'failed' || effectiveSnapshotStatus === 'empty') && poster;
  const paused = !effectiveLive && !queued && basePage && !snapshot && !fallback && effectiveSnapshotStatus === 'empty' && display !== 'prefetch' && !refreshing;
  const retrySnapshot = () => {
    if (isPublicReview) return;
    bridges?.clearLoadedLive?.(snapshotKey);
    refresh.current = true;
    setRefreshing(true);
    setAttempt((/** @type {any} */ value) => value + 1);
  };

  // 无法验证路由或设备上下文时保留设备底色，不发起错误的入口请求，也不显示旧海报。
  if (!effectiveLive && !basePage) return null;
  if (appContainer) {
    const activeStack = stack ?? bridges.peekOrInitStack(board.id, source.url, tabBar, stackActive);
    if (!effectiveLive) {
      const failure = display === 'snapshot' && effectiveSnapshotStatus === 'failed' && !fallback;
      return <LayerCover
        ready={false}
        snapshot={snapshot}
        failure={failure}
        fallback={fallback}
        paused={paused}
        board={board}
        source={source}
        loadError={null}
        bridges={bridges}
        isPublicReview={isPublicReview}
        poster={poster}
        title={board.title}
        loadStatus={effectiveSnapshotStatus}
        showCover={(display === 'snapshot' || display === 'deferred' || display === 'queued') && effectiveSnapshotStatus !== 'empty'}
        retry={retrySnapshot}
        onPosterError={() => setPosterBroken(true)}
      />;
    }
    const mounted = [];
    for (let idx = 0; idx < activeStack.layers.length; idx++) {
      if (idx >= activeStack.minMountedIndex) {
        mounted.push({ layer: activeStack.layers[idx], index: idx, exiting: false });
      }
    }
    if (activeStack.exitingLayer) {
      mounted.push({ layer: activeStack.exitingLayer, index: activeStack.layers.length, exiting: true });
    }
    return (
      <div className="device-stack">
        {mounted.map((/** @type {any} */ { layer, index, exiting }) => {
          const isTop = !exiting && index === activeStack.layers.length - 1;
          const isParked = !exiting && index < activeStack.layers.length - 2;
          const showTab = index === 0 && Boolean(tabBar);
          return (
            <LiveLayer
              key={layer.id}
              board={board}
              source={source}
              layer={layer}
              index={index}
              isTop={isTop}
              isParked={isParked}
              exiting={exiting}
              stackActive={stackActive}
              showTab={showTab}
              tabBar={tabBar}
              activeTabId={activeStack.activeTabId}
              display={flushing ? 'warm' : display}
              interactive={interactive && !flushing}
              mode={mode}
              bridges={bridges}
              isPublicReview={isPublicReview}
              snapshot={snapshot}
              snapshotStatus={effectiveSnapshotStatus}
              poster={poster}
              fallback={fallback}
              onRetrySnapshot={retrySnapshot}
              onPosterError={() => setPosterBroken(true)}
              onSelectTab={(/** @type {any} */ item) => bridges.selectTab(board.id, item, source)}
              onClearExit={() => bridges.clearExit(board.id)}
              effectiveSafeAreaMode={effectiveSafeAreaMode}
              declaredSafeAreaMode={declaredSafeAreaMode}
              frameOverride={frameOverride}
              skipFrameContext={skipFrameContext}
            />
          );
        })}
      </div>
    );
  }

  const ready = effectiveLive && status === 'ready' && !(effectiveWarm && snapshot);
  const loadStatus = live ? status : effectiveSnapshotStatus;
  const failure = !suppressFailureOverlay && (live || display === 'snapshot') && loadStatus === 'failed' && !fallback;
  const retry = () => { if (live) setLiveAttempt((/** @type {any} */ value) => value + 1); else retrySnapshot(); };
  return <>
    {effectiveLive && <LiveFrame key={`${liveAttempt}:${curtainRetryNonce}`} board={board} source={source} interactive={interactive && !flushing} mode={mode} bridges={bridges}
      hidden={!ready} onStatus={liveStatus} deviceSafeArea={deviceSafeArea}
      effectiveSafeAreaMode={effectiveSafeAreaMode} declaredSafeAreaMode={declaredSafeAreaMode}
      frameOverride={frameOverride} skipFrameContext={skipFrameContext} />}
    <LayerCover
      ready={ready}
      snapshot={snapshot}
      failure={failure}
      fallback={fallback}
      paused={paused}
      board={board}
      source={source}
      loadError={live ? loadError : null}
      bridges={bridges}
      isPublicReview={isPublicReview}
      poster={poster}
      title={board.title}
      loadStatus={loadStatus}
      showCover={live || ((display === 'snapshot' || display === 'deferred' || display === 'queued') && effectiveSnapshotStatus !== 'empty')}
      retry={retry}
      onPosterError={() => setPosterBroken(true)}
    />
  </>;
}
