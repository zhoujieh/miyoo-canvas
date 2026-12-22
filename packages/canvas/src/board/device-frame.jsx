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
import { createSnapshotCaptureScheduler, rasterizeSnapshotResult } from './snapshot-capture.mjs';
import { canAdoptHydratedSnapshot } from './snapshot-store.mjs';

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
  const kind = isImage ? 'image-failed' : 'unconnected';
  const diagnostic = {
    boardTitle: board.title,
    boardId: board.id,
    filePath: isImage ? board.source.src : '',
    summary: isImage ? (url ? '图片资源加载失败' : '图片路径无效或不在项目素材目录中') : (board.source?.reason || '尚未配置有效的页面地址'),
  };
  return <StateView
    isCompact
    kind={kind}
    theme={board.theme}
    isPublicReview={isPublicReview}
    diagnostic={diagnostic}
    onRetry={isImage ? () => { setBroken(false); setImgAttempt(value => value + 1); } : undefined}
  />;
}

function PreviewOffline({ board, previewId, isPublicReview = false, onRetry }) {
  return <StateView
    isCompact
    kind="preview-offline"
    theme={board.theme}
    isPublicReview={isPublicReview}
    diagnostic={{
      boardTitle: board.title,
      boardId: board.id,
      service: board.source?.service || '',
      route: board.source?.path || '',
      previewId,
      summary: '对应的分支预览已结束或未注册',
    }}
    onRetry={onRetry}
  />;
}

function LoadStatus({ status, retry, board, source, loadError, bridges, isPublicReview = false }) {
  const failed = status === 'failed';
  if (failed) {
    const isUpstreamDown = loadError?.kind === 'upstream-down';
    const openUrl = !isPublicReview && !isUpstreamDown ? resolveBoardOpenUrl(source, bridges?.get?.(board?.id)) : null;
    return <StateView
      isCompact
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

function PausedBoard({ board, onRefresh, isPublicReview = false }) {
  return <section className="pending-board" data-content-state="paused">
    <Text weight="semibold">{board.title}</Text>
    {sourceLabel(board.source) && <Text className="board-source" size="sm">{sourceLabel(board.source)}</Text>}
    {!isPublicReview && <Button size="sm" className="nodrag" style={{ position: 'relative', zIndex: 1 }}
      onClick={onRefresh}>加载快照</Button>}
  </section>;
}

function LayerCover({ ready, snapshot, failure, fallback, paused, board, source, loadError, bridges, isPublicReview, poster, title, loadStatus, showCover, retry, onPosterError }) {
  return <>
    <Presence show={!ready && Boolean(snapshot)} className="ui-board-content-cover" motion="content">
      {snapshot && <img className="board-image" data-content-state="snapshot" src={snapshot}
        alt={title + '的页面快照'} draggable={false} />}
    </Presence>
    {!ready && failure && <div style={{ position: 'absolute', inset: 0 }}>
      <LoadStatus status="failed" retry={retry} board={board} source={source} loadError={loadError} bridges={bridges} isPublicReview={isPublicReview} />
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

function LiveContent({ board, source, display, interactive, mode, bridges, isPublicReview, tabBar, stackActive, allowUnloadFlush = false }) {
  const [attempt, setAttempt] = useState(0);
  const [liveAttempt, setLiveAttempt] = useState(0);
  const [cached, setSnapshot] = useState(null);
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

  const { w, h, top, bottom, left, right } = board.device;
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
  const snapshot = basePage ? cached : null;
  const canCaptureNow = Boolean(source.bridgeOrigin) && basePage && (!appContainer || (stack?.layers.length ?? 1) <= 1);
  const [prevLive, setPrevLive] = useState(live);
  const [flushing, setFlushing] = useState(false);
  if (prevLive !== live) {
    setPrevLive(live);
    if (live && flushing) setFlushing(false);
    // 已有可用快照时缩出直接锁定展示，不再二次回切 flushing 造成揭开/重盖闪烁。
    else if (!live && allowUnloadFlush && display === 'snapshot' && !image.current && canCaptureNow && schedulerRef.current?.isDirty?.()) {
      setFlushing(true);
    }
  } else if (flushing && (!allowUnloadFlush || display !== 'snapshot' || !canCaptureNow)) {
    setFlushing(false);
  }
  const effectiveLive = live || flushing;
  const effectiveWarm = warm || flushing;
  // 放开公网评审模式客户端活页截图，严禁触发服务端 /api/board-snapshot（由 resolveSnapshotFetchPlan 守门）。
  const canCaptureLive = canCaptureLiveSnapshot({ display, flushing });
  const handleBoardDeadline = useCallback(() => {
    bridges?.get?.(board.id)?.markFailed?.();
  }, [bridges, board.id]);
  const [status, liveStatus, loadError] = useLiveLoadStatus(effectiveLive && !appContainer, liveAttempt, handleBoardDeadline);
  const hideDeviceNotch = useSyncExternalStore(
    preferencesStore?.subscribe ?? noopSubscribe,
    () => preferencesStore?.getSnapshot()?.hideDeviceNotch ?? true,
    () => true,
  );
  const snapshotKey = buildBoardSnapshotKey(board.id, {
    source,
    context: board.context,
    theme: board.theme,
    device: board.device,
    hideDeviceNotch,
  });
  const getSnapshotRevision = () => bridges?.snapshotRevision?.(board.id) ?? 0;
  const snapshotRevision = useSyncExternalStore(bridges?.subscribe ?? noopSubscribe, getSnapshotRevision, getSnapshotRevision);
  const getSnapshotEpoch = () => bridges?.snapshotEpoch?.() ?? 0;
  const snapshotEpoch = useSyncExternalStore(bridges?.subscribe ?? noopSubscribe, getSnapshotEpoch, getSnapshotEpoch);
  const getFrameReady = () => Boolean(bridges?.get?.(board.id)?.ready);
  const frameReady = useSyncExternalStore(bridges?.subscribe ?? noopSubscribe, getFrameReady, getFrameReady);
  const getFrameCanCapture = () => bridges?.get?.(board.id)?.canCaptureSnapshot !== false;
  const frameCanCapture = useSyncExternalStore(bridges?.subscribe ?? noopSubscribe, getFrameCanCapture, getFrameCanCapture);
  const getFrameDocKey = () => bridges?.get?.(board.id)?.documentKey ?? '';
  const frameDocKey = useSyncExternalStore(bridges?.subscribe ?? noopSubscribe, getFrameDocKey, getFrameDocKey);
  const getFrameRoute = () => bridges?.get?.(board.id)?.state?.route ?? '';
  const frameRoute = useSyncExternalStore(bridges?.subscribe ?? noopSubscribe, getFrameRoute, getFrameRoute);
  const basePageRef = useRef(basePage);
  basePageRef.current = basePage;
  const activeCaptureKeyRef = useRef('');
  const [hydratingPersistent, setHydratingPersistent] = useState(false);
  const lastRevisionRef = useRef(snapshotRevision);
  if (lastRevisionRef.current !== snapshotRevision) {
    lastRevisionRef.current = snapshotRevision;
    pendingRefreshRef.current = true;
  }

  useLayoutEffect(() => {
    const activeKey = `${snapshotKey}\0${snapshotRevision}\0${snapshotEpoch}`;
    activeCaptureKeyRef.current = activeKey;
    const remembered = bridges?.getSnapshot?.(snapshotKey) ?? null;
    image.current = remembered;
    setSnapshot(remembered);
    setRefreshing(false);
    setSnapshotStatus(remembered ? 'ready' : (isPublicReview || bridges?.hasLoadedLive?.(snapshotKey)) ? 'empty' : 'loading');
    let cancelled = false;
    if (!remembered && typeof bridges?.loadPersistentSnapshot === 'function') {
      const hydrateSeq = ++captureSeqRef.current;
      setHydratingPersistent(true);
      void bridges.loadPersistentSnapshot(snapshotKey).then(async loaded => {
        if (!loaded?.blob || !canAdoptHydratedSnapshot({
          activeKey, currentActiveKey: activeCaptureKeyRef.current, hydrateSeq,
          adoptedSeq: adoptedSeqRef.current, hasCurrentImage: Boolean(image.current), cancelled,
        })) return;
        const url = URL.createObjectURL(loaded.blob);
        let adopted = false;
        try {
          const decoded = new Image();
          decoded.src = url;
          await decoded.decode();
          if (!canAdoptHydratedSnapshot({
            activeKey, currentActiveKey: activeCaptureKeyRef.current, hydrateSeq,
            adoptedSeq: adoptedSeqRef.current, hasCurrentImage: Boolean(image.current), cancelled,
          })) return;
          adoptedSeqRef.current = hydrateSeq;
          image.current = url;
          bridges.setSnapshot?.(snapshotKey, url, { capturedAt: loaded.capturedAt, persist: false });
          adopted = true;
          setSnapshot(url);
          setSnapshotStatus('ready');
        } catch {
          // 持久化快照解码失败时静默降级常规加载。
        } finally {
          if (!adopted) URL.revokeObjectURL(url);
        }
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
  }, [bridges, isPublicReview, snapshotKey, snapshotRevision, snapshotEpoch]);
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
    const controller = new AbortController();
    const doCapture = async () => {
      const frame = bridges?.get?.(board.id);
      if (!frame?.ready || frame.canCaptureSnapshot === false || !basePageRef.current || activeCaptureKeyRef.current !== activeKey || controller.signal.aborted) {
        return false;
      }
      const seq = ++captureSeqRef.current;
      const result = await frame.request(BRIDGE_COMMANDS.CAPTURE_SNAPSHOT, {}, 8000).catch(() => null);
      if (!result || controller.signal.aborted || activeCaptureKeyRef.current !== activeKey || !basePageRef.current) {
        return false;
      }
      const blob = await rasterizeSnapshotResult(result, {
        boardId: board.id,
        endpoint: projectUrl('/api/snapshot-image'),
        imageCache: bridges?.snapshotImages,
        signal: controller.signal,
      }).catch(() => null);
      if (!blob || controller.signal.aborted || activeCaptureKeyRef.current !== activeKey || !basePageRef.current) {
        return false;
      }
      const url = URL.createObjectURL(blob);
      const decoded = new Image();
      decoded.src = url;
      let adopted = false;
      try {
        await decoded.decode();
        if (controller.signal.aborted || activeCaptureKeyRef.current !== activeKey || !basePageRef.current || seq < adoptedSeqRef.current) {
          return false;
        }
        adoptedSeqRef.current = seq;
        pendingRefreshRef.current = false;
        image.current = url;
        bridges?.setSnapshot?.(snapshotKey, url, { blob, capturedAt: Date.now() });
        adopted = true;
        setSnapshot(url);
        setSnapshotStatus('ready');
        return true;
      } catch {
        return false;
      } finally {
        if (!adopted) URL.revokeObjectURL(url);
      }
    };
    const scheduler = createSnapshotCaptureScheduler({ capture: doCapture });
    schedulerRef.current = scheduler;
    scheduler.markDirty('initial');
    const frame = bridges?.get?.(board.id);
    const unsubscribe = frame?.subscribeContentChange?.(reason => scheduler.markDirty(reason));
    return () => {
      controller.abort();
      unsubscribe?.();
      scheduler.dispose();
      if (schedulerRef.current === scheduler) schedulerRef.current = null;
    };
  }, [canCaptureLive, frameReady, frameCanCapture, frameDocKey, canCaptureNow, bridges, board.id, snapshotKey, snapshotRevision, snapshotEpoch]);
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
      if (document.hidden) void schedulerRef.current?.flush();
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
    const timer = setTimeout(finish, 350);
    void (schedulerRef.current?.flush() ?? Promise.resolve()).finally(finish);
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
      hasImage: Boolean(image.current),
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
    const slow = startDeadline ? setTimeout(() => setSnapshotStatus('slow'), boardSlowAfter) : null;
    const deadline = startDeadline ? setTimeout(() => {
      setSnapshotStatus('failed');
      controller.abort();
    }, boardLoadDeadline) : null;
    const params = new URLSearchParams({ id: board.id, hideDeviceNotch: hideDeviceNotch ? '1' : '0' });
    if (useCacheOnly) params.set('cached', '1');
    else if (forceRefresh) params.set('refresh', '1');
    if (!isQueued) {
      refresh.current = false;
      pendingRefreshRef.current = false;
    }
    void fetch(projectUrl('/api/board-snapshot?' + params), { method: 'POST', signal: controller.signal }).then(async response => {
      if (response.status === 204) {
        if (!prefetch && !isQueued) setSnapshotStatus('empty');
        return;
      }
      if (!response.ok) throw new Error('画板快照请求失败');
      const blob = await response.blob();
      if (controller.signal.aborted || activeCaptureKeyRef.current !== activeKey) return;
      const url = URL.createObjectURL(blob);
      const decoded = new Image();
      decoded.src = url;
      let adopted = false;
      try {
        await decoded.decode();
        if (controller.signal.aborted || activeCaptureKeyRef.current !== activeKey) return;
        image.current = url;
        if (bridges?.setSnapshot) bridges.setSnapshot(snapshotKey, url, { blob, capturedAt: Date.now() });
        adopted = true;
        setSnapshot(url);
        setSnapshotStatus('ready');
      } finally {
        if (!adopted) URL.revokeObjectURL(url);
      }
    }).catch(() => {
      if (!controller.signal.aborted && !useCacheOnly) setSnapshotStatus('failed');
    }).finally(() => {
      clearTimeout(slow);
      clearTimeout(deadline);
      setRefreshing(false);
    });
    return () => {
      clearTimeout(slow);
      clearTimeout(deadline);
      controller.abort();
    };
  }, [display, effectiveLive, isPublicReview, board.id, bridges, snapshotKey, snapshotRevision, snapshotEpoch, attempt, basePage, hydratingPersistent]);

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

  const ready = effectiveLive && !flushing && status === 'ready' && !(effectiveWarm && snapshot);
  const loadStatus = live ? status : effectiveSnapshotStatus;
  const failure = (live || display === 'snapshot') && loadStatus === 'failed' && !fallback;
  const retry = () => {
    if (live) setLiveAttempt(value => value + 1);
    else retrySnapshot();
  };
  return <>
    {effectiveLive && <LiveFrame key={liveAttempt} board={board} source={source} interactive={interactive && !flushing} mode={mode} bridges={bridges}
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

export function DeviceFrame({ board, source, display: state, interactive: enabled, mode, bridges, isPublicReview = false, onRetryBoard = null, allowUnloadFlush = false, children }) {
  const warm = state === 'warm';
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
    return <div className="device-content" ref={content} inert={warm} style={{ width: w, height: h }}>
      {source?.offline ? <PreviewOffline key={'offline:' + source.previewId} board={board} previewId={source.previewId}
          isPublicReview={isPublicReview} onRetry={() => { if (onRetryBoard) onRetryBoard(); else bridges?.changed?.(); }} />
        : source ? <LiveContent key={source.configHash ? `${source.url}\0${source.configHash}` : source.url}
          board={board} source={source} display={display} interactive={interactive} mode={mode} bridges={bridges}
          isPublicReview={isPublicReview} tabBar={tabBar} stackActive={stackActive} allowUnloadFlush={allowUnloadFlush} />
        : <BoardContent key={board.source.src ?? board.source.kind} board={board} isPublicReview={isPublicReview} />}
      {children}
    </div>;
  }
}
