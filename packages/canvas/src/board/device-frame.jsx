import { Presence } from '../ui/motion';
import { BRIDGE_COMMANDS, BRIDGE_PAGE_TYPES } from '@miyoo/schema/bridge-messages';
import React, { useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { Button, HStack, Text } from '../ui/controls';
import { StateView } from '../ui';
import cellular from '../../assets/status-cellular.svg';
import wifi from '../../assets/status-wifi.svg';
import battery from '../../assets/status-battery.svg';
import { AppTabBar } from './app-tab-bar';
import { isAppTabBarActive, isStackActive, normalizeTabBar } from './app-stack.mjs';
import { matchesSnapshot } from './route-recovery.mjs';
import { PageRecovery, LiveFrame, useAppStackState, useBridgeShell, useBridgeUpdates } from './board-bridge';
import { openBoardInNewTab, resolveBoardOpenUrl } from './board-open-url.mjs';
import {
  boardLoadDeadline,
  boardLoadLabels,
  boardSlowAfter,
  buildBoardSnapshotKey,
  canCaptureLiveSnapshot,
  resolveLockedStatusAppearance,
  resolveSnapshotFetchPlan,
} from './board-status.mjs';
import { contrastTone, parseStatusBarColor } from './devices.mjs';
import { projectUrl } from '../canvas/project-path.mjs';
import { preferencesStore } from '../workspace/preferences.mjs';
import { createSnapshotCaptureScheduler } from './snapshot-capture.mjs';
import { decodeAndCommitSnapshotBlob, resolveSnapshotTaskPriority } from './snapshot-pipeline.mjs';
import { scheduleSnapshotFetch, snapshotRequestQueue } from './snapshot-request-queue.mjs';
import { canAdoptHydratedSnapshot } from './snapshot-store.mjs';
import { BoardCurtainOverlay, BoardInterruptedOverlay, useCurtainReveal } from './curtain-reveal';
import { CURTAIN_PHASES, isCurtainHoldingLoad } from './curtain-reveal-model.mjs';

const DEPARTURE_FREEZE_TIMEOUT_MS = 800;
const DEPARTURE_FETCH_BUDGET_MS = 450;

export function sourceLabel(source) {
  if (source.kind === 'url') return source.url ?? (source.service + ' · ' + source.path);
  if (source.kind === 'image') return source.src;
  return source.reason;
}

function imageUrl(value) {
  if (/^https?:\/\//i.test(value)) return value;
  const parts = value.replaceAll('\\', '/').split('/').filter(part => part !== '.');
  if (parts[0] !== 'assets' || parts.length < 2 || parts.some(part => !part || part === '..')) return null;
  return projectUrl('/' + parts.map(encodeURIComponent).join('/'));
}

function BoardContent({ board, isPublicReview = false }) {
  const [broken, setBroken] = useState(false);
  const [imgAttempt, setImgAttempt] = useState(0);
  const url = board.source.kind === 'image' ? imageUrl(board.source.src) : null;
  if (url && !broken) {
    return <img key={imgAttempt} className="board-image" src={url} alt={board.title} draggable={false}
      referrerPolicy="no-referrer" onError={() => setBroken(true)} />;
  }
  const isImage = board.source.kind === 'image';
  return <StateView isCompact kind={isImage ? 'image-failed' : 'unconnected'} theme={board.theme} isPublicReview={isPublicReview}
    diagnostic={{
      boardTitle: board.title, boardId: board.id, filePath: isImage ? board.source.src : '',
      summary: isImage ? (url ? '图片资源加载失败' : '图片路径无效或不在项目素材目录中') : (board.source?.reason || '尚未配置有效的页面地址'),
    }}
    onRetry={isImage ? () => { setBroken(false); setImgAttempt(value => value + 1); } : undefined} />;
}

function PreviewOffline({ board, previewId, isPublicReview = false, onRetry }) {
  return <StateView isCompact kind="preview-offline" theme={board.theme} isPublicReview={isPublicReview}
    diagnostic={{ boardTitle: board.title, boardId: board.id, service: board.source?.service || '', route: board.source?.path || '', previewId, summary: '对应的分支预览已结束或未注册' }}
    onRetry={onRetry} />;
}

function LoadStatus({ status, retry, board, source, loadError, bridges, isPublicReview = false, isOverlay = false }) {
  const failed = status === 'failed';
  if (failed) {
    const isUpstreamDown = loadError?.kind === 'upstream-down';
    const openUrl = !isPublicReview && !isUpstreamDown ? resolveBoardOpenUrl(source, bridges?.get?.(board?.id)) : null;
    return <StateView
      isCompact
      isOverlay={isOverlay}
      kind={isUpstreamDown ? 'upstream-down' : 'page-load-failed'}
      theme={board?.theme}
      isPublicReview={isPublicReview}
      diagnostic={{
        boardTitle: board?.title,
        boardId: board?.id,
        service: loadError?.serviceId || board?.source?.service || '',
        target: loadError?.target || '',
        port: loadError?.port || '',
        route: loadError?.route || board?.source?.path || '',
        previewId: source?.previewId || '',
        summary: loadError?.summary || (isUpstreamDown ? '上游服务连接失败' : '页面加载超时或发生异常'),
      }}
      onRetry={retry}
      onOpenExternal={openUrl ? () => { openBoardInNewTab(openUrl); } : undefined}
    />;
  }
  return <section className="pending-board" data-content-state={status}
    role="status"
    aria-label={boardLoadLabels.loading}>
    <div aria-hidden="true" style={{ width: '70%', display: 'grid', gap: 'var(--spacing-3)' }}>
      {['100%', '82%', '54%'].map(width => <div key={width} style={{
        width, height: 'var(--spacing-4)', background: 'currentColor', opacity: 0.18, borderRadius: 'var(--spacing-1)',
      }} />)}
    </div>
  </section>;
}

function useLiveLoadStatus(active, attempt, onDeadline = null) {
  const [status, setStatus] = useState('loading');
  const [loadError, setLoadError] = useState(null);
  const timers = useRef(null);
  const deadlineRef = useRef(onDeadline);
  deadlineRef.current = onDeadline;
  const stopTimers = useCallback(() => {
    timers.current?.forEach(clearTimeout);
    timers.current = null;
  }, []);
  const liveStatus = useCallback((next, errorMeta = null) => {
    if (next === 'loading' && timers.current) return;
    stopTimers();
    setStatus(next);
    setLoadError(next === 'failed' ? (errorMeta ?? null) : null);
    if (next === 'loading') {
      timers.current = [
        setTimeout(() => setStatus('slow'), boardSlowAfter),
        setTimeout(() => { setStatus('failed'); deadlineRef.current?.(); }, boardLoadDeadline),
      ];
    }
  }, [stopTimers]);
  useLayoutEffect(() => {
    if (active) liveStatus('loading');
    return stopTimers;
  }, [active, attempt, liveStatus, stopTimers]);
  return [status, liveStatus, loadError];
}

const noopSubscribe = () => () => {};
const useBridgeSelector = (bridges, selector) =>
  useSyncExternalStore(bridges?.subscribe ?? noopSubscribe, selector, selector);

function PausedBoard({ board, onRefresh, isPublicReview = false }) {
  return <section className="pending-board" data-content-state="paused">
    <Text weight="semibold">{board.title}</Text>
    {sourceLabel(board.source) && <Text className="board-source" size="sm">{sourceLabel(board.source)}</Text>}
    {!isPublicReview && <Button size="sm" className="nodrag" style={{ position: 'relative', zIndex: 1 }}
      onClick={onRefresh}>加载快照</Button>}
  </section>;
}

export function LayerCover({ ready, snapshot, failure, fallback, paused, board, source, loadError, bridges, isPublicReview, poster, title, loadStatus, showCover, retry, onPosterError }) {
  return <>
    <Presence initial={false} show={!ready && !failure && Boolean(snapshot)} className="ui-board-content-cover" motion="content">
      {snapshot && <img className="board-image" data-content-state="snapshot" src={snapshot}
        alt={title + '的页面快照'} draggable={false} />}
    </Presence>
    {!ready && failure && <div style={{ position: 'absolute', inset: 0 }}>
      <LoadStatus status="failed" isOverlay retry={retry} board={board} source={source} loadError={loadError} bridges={bridges} isPublicReview={isPublicReview} />
    </div>}
    {fallback && !snapshot && <img className="board-image" data-content-state="poster" src={poster}
      alt={title} draggable={false} referrerPolicy="no-referrer" onError={onPosterError} />}
    {!ready && !snapshot && !failure && !fallback && paused && <PausedBoard board={board} onRefresh={retry} isPublicReview={isPublicReview} />}
    {/* 挂载即显示占位，页面就绪后再淡出，避免加载时出现两次过渡。 */}
    <Presence initial={false} show={!ready && !snapshot && !failure && !fallback && !paused && showCover}
      className="ui-board-content-cover" motion="content">
      <LoadStatus status={loadStatus === 'slow' ? 'slow' : 'loading'} />
    </Presence>
  </>;
}

function LiveLayer({
  board, source, layer, index, isTop, isParked, exiting, stackActive, showTab, tabBar,
  activeTabId, display, interactive, mode, bridges, isPublicReview, snapshot, snapshotStatus, paused, poster,
  fallback, onRetrySnapshot, onPosterError, onSelectTab, onClearExit,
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
  useBridgeUpdates(bridges);
  const ready = status === 'ready';
  const showSnapshot = index === 0 ? snapshot : null;
  const loadStatus = status;
  const layerFallback = index === 0 ? fallback : false;
  const failure = loadStatus === 'failed' && !layerFallback;
  const handleStackEvent = useCallback(event => {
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
    setLiveAttempt(value => value + 1);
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
      onTransitionEnd={exiting ? event => {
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
          bottomInset={deviceBottom}
          onSelectTab={onSelectTab}
        />
      )}
    </div>
  );
}

function LiveContent({
  board, source, display, interactive, mode, bridges, isPublicReview, tabBar, stackActive,
  selected = false, visible = undefined, curtainRetryNonce = 0, suppressFailureOverlay = false, onFrameStatus = null,
}) {
  const [attempt, setAttempt] = useState(0);
  const [liveAttempt, setLiveAttempt] = useState(0);
  const [localSnapshot, setLocalSnapshot] = useState(null);
  const [snapshotStatus, setSnapshotStatus] = useState(isPublicReview ? 'empty' : 'loading');
  const [refreshing, setRefreshing] = useState(false);
  const [posterBroken, setPosterBroken] = useState(false);
  const refresh = useRef(false);
  const pendingRefreshRef = useRef(false);
  const image = useRef(null);
  const schedulerRef = useRef(null);
  const captureSeqRef = useRef(0);
  const adoptedSeqRef = useRef(0);
  const warm = display === 'warm';
  const live = warm || display === 'live';
  const queued = display === 'queued';
  const appContainer = Boolean(tabBar || stackActive);
  const snapshotScale = board.device?.kind === 'phone' ? 2 : 1;
  const taskPriority = resolveSnapshotTaskPriority({
    selected: Boolean(selected),
    visible: visible !== undefined ? Boolean(visible) : (display === 'live' || display === 'snapshot'),
  });
  const priorityRef = useRef(taskPriority);
  priorityRef.current = taskPriority;

  const { top, bottom, left, right } = board.device;
  const deviceSafeArea = useMemo(
    () => ({ top, right, bottom, left }),
    [top, right, bottom, left],
  );
  const poster = board.poster && !posterBroken ? imageUrl(board.poster) : null;
  useEffect(() => setPosterBroken(false), [board.poster]);
  const stack = useAppStackState(bridges, board.id);
  const pages = useContext(PageRecovery);
  const entry = stack?.layers.at(-1)?.url ?? source.url;
  const basePage = matchesSnapshot(source, entry, pages?.get(stack?.activeLayerId));
  const hideDeviceNotch = useSyncExternalStore(
    preferencesStore?.subscribe ?? noopSubscribe,
    () => preferencesStore?.getSnapshot()?.hideDeviceNotch ?? true,
    () => true,
  );
  const snapshotKey = buildBoardSnapshotKey(board.id, {
    source, context: board.context, theme: board.theme, device: board.device, hideDeviceNotch,
  });
  const hasControllerSnapshots = typeof bridges?.peekSnapshot === 'function';
  const controllerSnapshot = useBridgeSelector(
    bridges,
    () => (hasControllerSnapshots ? bridges.peekSnapshot(snapshotKey) : (bridges?.getSnapshot?.(snapshotKey) ?? null)),
  );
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
      void bridges.loadPersistentSnapshot(snapshotKey).then(async loaded => {
        if (!loaded?.blob || !canAdopt()) return;
        await decodeAndCommitSnapshotBlob(loaded.blob, {
          canCommit: canAdopt,
          commit: url => {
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
      }).catch(() => {}).finally(() => {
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
  useEffect(() => {
    if (!canCaptureLive || !frameReady || !canCaptureNow || !frameCanCapture) {
      schedulerRef.current?.dispose();
      schedulerRef.current = null;
      return undefined;
    }
    const activeKey = `${snapshotKey}\0${snapshotRevision}\0${snapshotEpoch}`;
    const doFreeze = async (_rev, { departure = false } = {}) => {
      const frame = bridges?.get?.(board.id);
      if (!frame?.ready || frame.canCaptureSnapshot === false || !basePageRef.current || activeCaptureKeyRef.current !== activeKey) {
        return false;
      }
      const timeoutMs = departure ? DEPARTURE_FREEZE_TIMEOUT_MS : 6000;
      const payload = departure
        ? { scale: snapshotScale, fetchBudgetMs: DEPARTURE_FETCH_BUDGET_MS }
        : { scale: snapshotScale };
      const frozen = await frame.request(BRIDGE_COMMANDS.CAPTURE_SNAPSHOT, payload, timeoutMs).catch(() => null);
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
      mode: effectiveWarm ? 'warm' : 'live',
      shouldRecaptureOnResource: () => bridges?.getSnapshotQuality?.(snapshotKey) !== 'good',
      capture: doFreeze,
    });
    schedulerRef.current = scheduler;
    scheduler.markDirty('initial');
    const frame = bridges?.get?.(board.id);
    const unsubscribe = frame?.subscribeContentChange?.(reason => scheduler.markDirty(reason));
    return () => {
      unsubscribe?.();
      scheduler.dispose();
      if (schedulerRef.current === scheduler) schedulerRef.current = null;
    };
  }, [canCaptureLive, frameReady, frameCanCapture, frameDocKey, canCaptureNow, bridges, board.id, snapshotKey, snapshotRevision, snapshotEpoch, snapshotScale]);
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
    if (hydratingPersistent) return;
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
    setSnapshotStatus(initialStatus);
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
      onBlob: async (blob, signal) => {
        await decodeAndCommitSnapshotBlob(blob, {
          canCommit: () => !signal.aborted && activeCaptureKeyRef.current === activeKey,
          commit: url => {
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
  }, [display, effectiveLive, isPublicReview, board.id, bridges, cached, hasControllerSnapshots, snapshotKey, snapshotRevision, snapshotEpoch, attempt, basePage, hydratingPersistent]);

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
    setAttempt(value => value + 1);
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
        {mounted.map(({ layer, index, exiting }) => {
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
              onSelectTab={item => bridges.selectTab(board.id, item, source)}
              onClearExit={() => bridges.clearExit(board.id)}
            />
          );
        })}
      </div>
    );
  }

  const ready = effectiveLive && status === 'ready' && !(effectiveWarm && snapshot);
  const loadStatus = live ? status : effectiveSnapshotStatus;
  const failure = !suppressFailureOverlay && (live || display === 'snapshot') && loadStatus === 'failed' && !fallback;
  const retry = () => { if (live) setLiveAttempt(value => value + 1); else retrySnapshot(); };
  return <>
    {effectiveLive && <LiveFrame key={`${liveAttempt}:${curtainRetryNonce}`} board={board} source={source} interactive={interactive && !flushing} mode={mode} bridges={bridges}
      hidden={!ready} onStatus={liveStatus} deviceSafeArea={deviceSafeArea} />}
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

export function DeviceFrame({
  board, source, display: state, interactive: enabled, mode, bridges,
  isPublicReview = false, onRetryBoard = null, onResumeInterruptedBoard = null, selected = false, visible = undefined, children,
}) {
  const warm = state === 'warm';
  const [curtainRetryNonce, setCurtainRetryNonce] = useState(0);
  const [frameStatusInfo, setFrameStatusInfo] = useState({ status: null, error: null });
  const handleFrameStatus = useCallback((nextStatus, nextError) => {
    setFrameStatusInfo(prev => (prev.status === nextStatus && prev.error === nextError ? prev : { status: nextStatus, error: nextError }));
  }, []);
  const handleSilentRetry = useCallback(() => { setCurtainRetryNonce(n => n + 1); }, []);
  const curtain = useCurtainReveal({
    board,
    frameStatus: source ? frameStatusInfo.status : null,
    loadError: frameStatusInfo.error,
    onSilentRetry: handleSilentRetry,
  });
  // 保活时设备外壳沿用实时布局，避免安全区跳变；内容层仍按原始状态处理快照与交互。
  const display = warm ? 'live' : state;
  const content = useRef(null);
  useLayoutEffect(() => {
    if (warm && content.current.contains(document.activeElement)) document.activeElement.blur();
  }, [warm]);
  const { w, h, kind, top, bottom, left, right, island, statusPosition, cameraCutout } = board.device;
  const tabBar = useMemo(
    () => (isAppTabBarActive(board, source) ? normalizeTabBar(board.context?.tabBar) : null),
    [board, source],
  );
  const stackActive = isStackActive(board, source);
  const stack = useAppStackState(bridges, board.id);
  const activeLayerIndex = stack ? stack.activeLayerIndex : 0;
  const activeLayerId = stack?.activeLayerId ?? ':single';
  const shell = useBridgeShell(bridges, board.id);
  const appearanceCacheRef = useRef({ byLayer: new Map(), lastLive: null });
  const appearance = resolveLockedStatusAppearance(state, activeLayerId, shell.statusAppearance, appearanceCacheRef.current);

  const defaultTone = board.theme === 'dark' ? 'light' : 'dark';
  const overrideColor = activeLayerIndex === 0 ? parseStatusBarColor(board.context?.statusBarColor) : null;
  let stripBg;
  let leftTone = defaultTone;
  let rightTone = defaultTone;
  if (overrideColor) {
    stripBg = overrideColor.hex;
    const tone = contrastTone(overrideColor.rgb);
    leftTone = tone;
    rightTone = tone;
  } else {
    leftTone = appearance?.leftTone ?? defaultTone;
    rightTone = appearance?.rightTone ?? defaultTone;
  }
  const bottomTone = tabBar && activeLayerIndex === 0 ? defaultTone : (appearance?.bottomTone ?? defaultTone);

  return <div className="device-screen" data-device={kind} data-board-theme={board.theme}
    style={{ '--screen-width': w + 'px', '--device-safe-bottom': bottom + 'px', width: w, height: h }}>
    {statusPosition !== 'right' && top > 0 && <div className="device-status" data-overlay="true"
      style={{ height: top, ...(stripBg && { background: stripBg }) }} aria-hidden="true">
      {kind !== 'none' && <>
        <span className="device-status-slot" data-slot="left" data-tone={leftTone}><Text>9:41</Text></span>
        {island && <div className="device-island" />}
        <HStack className="device-status-end device-status-slot" data-slot="right" data-tone={rightTone} align="center">
          <img src={cellular} alt="" /><img src={wifi} alt="" /><img src={battery} alt="" />
        </HStack>
      </>}
    </div>}
    {statusPosition === 'right' && right > 0 && <div className="device-duo-status" data-overlay="true"
      style={{ width: right, ...(stripBg && { background: stripBg }) }} aria-hidden="true">
      <span className="device-status-slot" data-slot="left" data-tone={leftTone}><Text>9:41</Text></span>
      {cameraCutout && <div className="device-duo-camera" />}
      <div className="device-duo-icons device-status-slot" data-slot="right" data-tone={rightTone}>
        <img src={cellular} alt="" /><img src={wifi} alt="" /><img src={battery} alt="" />
      </div>
    </div>}
    {renderContent(state, enabled && !warm)}
    {bottom > 0 && kind === 'phone' && <div className="device-home" data-overlay="true" data-tone={bottomTone}
      style={{ height: bottom }} aria-hidden="true" />}
  </div>;

  function renderContent(display, interactive) {
    const holdingCurtain = isCurtainHoldingLoad(curtain.phase);
    const interrupted = curtain.phase === CURTAIN_PHASES.INTERRUPTED;
    return <div className="device-content" ref={content} inert={warm} style={{ width: w, height: h }}>
      {source?.offline ? <PreviewOffline key={'offline:' + source.previewId} board={board} previewId={source.previewId}
          isPublicReview={isPublicReview} onRetry={() => { if (onRetryBoard) onRetryBoard(); else bridges?.changed?.(); }} />
        : source ? <LiveContent key={source.configHash ? `${source.url}\0${source.configHash}` : source.url}
          board={board} source={source} display={display} interactive={interactive} mode={mode} bridges={bridges}
          isPublicReview={isPublicReview} tabBar={tabBar} stackActive={stackActive} selected={selected} visible={visible}
          curtainRetryNonce={curtainRetryNonce} suppressFailureOverlay={holdingCurtain} onFrameStatus={handleFrameStatus} />
        : interrupted ? <BoardInterruptedOverlay board={board} isPublicReview={isPublicReview} onResume={onResumeInterruptedBoard} />
        : <BoardContent key={board.source.src ?? board.source.kind} board={board} isPublicReview={isPublicReview} />}
      <BoardCurtainOverlay phase={curtain.phase} />
      {children}
    </div>;
  }
}
