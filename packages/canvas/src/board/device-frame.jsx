import { Presence } from '../ui/motion';
import React, { useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { Button, HStack, Text } from '../ui/controls';
import cellular from '../../assets/status-cellular.svg';
import wifi from '../../assets/status-wifi.svg';
import battery from '../../assets/status-battery.svg';
import { AppTabBar } from './app-tab-bar';
import { isAdapterDriven, isAppTabBarActive, isStackActive, normalizeTabBar } from './app-stack.mjs';
import { matchesSnapshot } from './route-recovery.mjs';
import { PageRecovery, LiveFrame, useAppStackState, useBridgeShell, useBridgeUpdates } from './board-bridge';
import { boardLoadDeadline, boardLoadLabels, boardSlowAfter } from './board-status.mjs';
import { contrastTone, parseStatusBarColor } from './devices.mjs';
import { projectUrl } from '../canvas/project-path.mjs';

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

function BoardContent({ board }) {
  const [broken, setBroken] = useState(false);
  const url = board.source.kind === 'image' ? imageUrl(board.source.src) : null;
  if (url && !broken) {
    return <img className="board-image" src={url} alt={board.title} draggable={false}
      referrerPolicy="no-referrer" onError={() => setBroken(true)} />;
  }

  return <section className="pending-board">
    {board.data?.mode === 'mock' && <Text size="sm">模拟</Text>}
    <Text weight="semibold">{board.title}</Text>
    {sourceLabel(board.source) && <Text className="board-source" size="sm">{sourceLabel(board.source)}</Text>}
    <Text size="sm">{board.source.kind === 'image' ? '无法读取图片' : '实时页面未接入'}</Text>
  </section>;
}

function PreviewOffline({ board, previewId }) {
  return <section className="pending-board" data-content-state="preview-offline" role="status">
    <Text weight="semibold">{board.title}</Text>
    <Text className="board-source" size="sm">{previewId}</Text>
    <Text size="sm">{boardLoadLabels.previewOffline}</Text>
  </section>;
}

function LoadStatus({ status, retry }) {
  const failed = status === 'failed';
  return <section className="pending-board" data-content-state={status}>
    {!failed && <div aria-hidden="true" style={{ width: '70%', display: 'grid', gap: 'var(--spacing-3)' }}>
      {['100%', '82%', '54%'].map(width => <div key={width} style={{
        width, height: 'var(--spacing-4)', background: 'currentColor', opacity: 0.18, borderRadius: 'var(--spacing-1)',
      }} />)}
    </div>}
    <Text size="sm" role="status">{boardLoadLabels[status]}</Text>
    {failed && <Button size="sm" className="nodrag" style={{ position: 'relative', zIndex: 1 }}
      onClick={retry}>{boardLoadLabels.retry}</Button>}
  </section>;
}

function useLiveLoadStatus(active, attempt) {
  const [status, setStatus] = useState('loading');
  const timers = useRef(null);
  const stopTimers = useCallback(() => {
    timers.current?.forEach(clearTimeout);
    timers.current = null;
  }, []);
  const liveStatus = useCallback(next => {
    if (next === 'loading' && timers.current) return;
    stopTimers();
    setStatus(next);
    if (next === 'loading') {
      timers.current = [
        setTimeout(() => setStatus('slow'), boardSlowAfter),
        setTimeout(() => setStatus('failed'), boardLoadDeadline),
      ];
    }
  }, [stopTimers]);
  useLayoutEffect(() => {
    if (active) liveStatus('loading');
    return stopTimers;
  }, [active, attempt, liveStatus, stopTimers]);
  return [status, liveStatus];
}

const noopSubscribe = () => () => {};

function PausedBoard({ board, onRefresh }) {
  return <section className="pending-board" data-content-state="paused">
    <Text weight="semibold">{board.title}</Text>
    {sourceLabel(board.source) && <Text className="board-source" size="sm">{sourceLabel(board.source)}</Text>}
    <Button size="sm" className="nodrag" style={{ position: 'relative', zIndex: 1 }}
      onClick={onRefresh}>加载快照</Button>
  </section>;
}

function LayerCover({ ready, snapshot, failure, fallback, paused, board, poster, title, loadStatus, showCover, retry, onPosterError }) {
  return <>
    <Presence show={!ready && Boolean(snapshot)} className="ui-board-content-cover" motion="content">
      {snapshot && <img className="board-image" data-content-state="snapshot" src={snapshot}
        alt={title + '的页面快照'} draggable={false} />}
    </Presence>
    {!ready && failure && <div style={snapshot ? { position: 'absolute', inset: 0 } : undefined}>
      <LoadStatus status="failed" retry={retry} />
    </div>}
    {fallback && !snapshot && <img className="board-image" data-content-state="poster" src={poster}
      alt={title} draggable={false} referrerPolicy="no-referrer" onError={onPosterError} />}
    {!ready && !snapshot && !failure && !fallback && paused && <PausedBoard board={board} onRefresh={retry} />}
    {/* 挂载即显示占位，页面就绪后再淡出，避免加载时出现两次过渡。 */}
    <Presence initial={false} show={!ready && !snapshot && !failure && !fallback && !paused && showCover}
      className="ui-board-content-cover" motion="content">
      <LoadStatus status={loadStatus === 'slow' ? 'slow' : 'loading'} />
    </Presence>
  </>;
}

function LiveLayer({
  board, source, layer, index, isTop, isParked, exiting, stackActive, showTab, tabBar,
  activeTabId, display, interactive, mode, bridges, snapshot, snapshotStatus, paused, poster,
  fallback, onRetrySnapshot, onPosterError, onSelectTab, onClearExit, adapterDriven,
}) {
  const [liveAttempt, setLiveAttempt] = useState(0);
  const [status, liveStatus] = useLiveLoadStatus(true, liveAttempt);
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
    if (!isTop || !stackActive) return;
    if (event.type === 'push-page') bridges.pushPage(board.id, { url: event.url, source, presentation: event.presentation });
    else if (event.type === 'pop-page') bridges.popPage(board.id);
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
          onSelectTab={onSelectTab}
        />
      )}
    </div>
  );
}

function LiveContent({ board, source, display, interactive, mode, bridges, tabBar, stackActive, adapterDriven }) {
  const [attempt, setAttempt] = useState(0);
  const [liveAttempt, setLiveAttempt] = useState(0);
  const [cached, setSnapshot] = useState(null);
  const [snapshotStatus, setSnapshotStatus] = useState('loading');
  const [refreshing, setRefreshing] = useState(false);
  const [posterBroken, setPosterBroken] = useState(false);
  const refresh = useRef(false);
  const image = useRef(null);
  const capturedRef = useRef('');
  const warm = display === 'warm';
  const live = warm || display === 'live';
  const appContainer = Boolean(tabBar || stackActive);
  const [status, liveStatus] = useLiveLoadStatus(live && !appContainer, liveAttempt);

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
  const version = JSON.stringify([source.url, source.bridgeOrigin, source.container, board.context, board.theme, w, h, top, bottom, left, right]);
  const snapshotKey = board.id + '\0' + version;
  const snapshotRevision = useSyncExternalStore(
    bridges?.subscribe ?? noopSubscribe,
    () => bridges?.snapshotRevision?.(board.id) ?? 0,
  );
  const frameReady = useSyncExternalStore(
    bridges?.subscribe ?? noopSubscribe,
    () => Boolean(bridges?.get?.(board.id)?.ready),
  );
  const frameDocKey = useSyncExternalStore(
    bridges?.subscribe ?? noopSubscribe,
    () => bridges?.get?.(board.id)?.documentKey ?? '',
  );
  const basePageRef = useRef(basePage);
  basePageRef.current = basePage;
  const activeCaptureKeyRef = useRef('');

  useLayoutEffect(() => {
    const activeKey = snapshotKey + '\0' + snapshotRevision;
    activeCaptureKeyRef.current = activeKey;
    const remembered = bridges?.getSnapshot?.(snapshotKey) ?? null;
    image.current = remembered;
    capturedRef.current = '';
    setSnapshot(remembered);
    setRefreshing(false);
    setSnapshotStatus(remembered ? 'ready' : bridges?.hasLoadedLive?.(snapshotKey) ? 'empty' : 'loading');
    return () => {
      activeCaptureKeyRef.current = '';
      image.current = null;
    };
  }, [bridges, snapshotKey, snapshotRevision]);
  useLayoutEffect(() => {
    if (!cached || !bridges?.retainSnapshot) return undefined;
    bridges.retainSnapshot(cached);
    return () => bridges.releaseSnapshot(cached);
  }, [bridges, cached]);
  useLayoutEffect(() => {
    if (live) bridges?.markLoadedLive?.(snapshotKey);
  }, [bridges, live, snapshotKey]);
  useEffect(() => {
    if (!live || !frameReady || !source.bridgeOrigin || !basePage || (appContainer && (stack?.layers.length ?? 1) > 1)) return;
    const activeKey = snapshotKey + '\0' + snapshotRevision;
    const captureTag = activeKey + '\0' + frameDocKey + '\0' + (warm ? 'warm' : 'live');
    if (capturedRef.current === captureTag) return;
    const timer = setTimeout(() => {
      const frame = bridges?.get?.(board.id);
      if (!frame?.ready || !basePageRef.current || activeCaptureKeyRef.current !== activeKey) return;
      void frame.request('captureSnapshot', {}, 2500).then(async result => {
        if (activeCaptureKeyRef.current !== activeKey || !basePageRef.current) return;
        let blob = null;
        if (result?.bytes) {
          blob = new Blob([result.bytes], { type: result.mime || 'image/webp' });
        } else if (result?.svgXml && result.outW > 0 && result.outH > 0) {
          const svgImg = new Image();
          svgImg.decoding = 'sync';
          svgImg.src = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(result.svgXml);
          await svgImg.decode();
          if (activeCaptureKeyRef.current !== activeKey || !basePageRef.current) return;
          const canvas = document.createElement('canvas');
          canvas.width = result.outW;
          canvas.height = result.outH;
          const ctx = canvas.getContext('2d');
          if (result.bgColor) {
            ctx.fillStyle = result.bgColor;
            ctx.fillRect(0, 0, result.outW, result.outH);
          }
          ctx.drawImage(svgImg, 0, 0, result.outW, result.outH);
          blob = await new Promise(resolve => canvas.toBlob(resolve, 'image/webp', 0.84));
        }
        if (!blob || activeCaptureKeyRef.current !== activeKey || !basePageRef.current) return;
        const url = URL.createObjectURL(blob);
        const decoded = new Image();
        decoded.src = url;
        let adopted = false;
        try {
          await decoded.decode();
          if (activeCaptureKeyRef.current !== activeKey || !basePageRef.current) return;
          capturedRef.current = captureTag;
          image.current = url;
          bridges?.setSnapshot?.(snapshotKey, url);
          adopted = true;
          setSnapshot(url);
          setSnapshotStatus('ready');
        } finally {
          if (!adopted) URL.revokeObjectURL(url);
        }
      }).catch(() => {});
    }, warm ? 0 : 180);
    return () => {
      clearTimeout(timer);
    };
  }, [live, warm, frameReady, frameDocKey, source.bridgeOrigin, basePage, appContainer, stack?.layers.length, bridges, board.id, snapshotKey, snapshotRevision]);
  useEffect(() => {
    const prefetch = display === 'prefetch';
    if (!basePage) return;
    if (display === 'deferred') {
      if (image.current) setSnapshotStatus('ready');
      else if (bridges?.hasLoadedLive?.(snapshotKey) && !refresh.current) setSnapshotStatus('empty');
      return;
    }
    if (!prefetch && display !== 'snapshot') return;
    if (image.current && !refresh.current) {
      setSnapshotStatus('ready');
      return;
    }
    const useCacheOnly = prefetch || (Boolean(bridges?.hasLoadedLive?.(snapshotKey)) && !refresh.current);
    const controller = new AbortController();
    setSnapshotStatus(useCacheOnly ? 'empty' : 'loading');
    const slow = useCacheOnly ? null : setTimeout(() => setSnapshotStatus('slow'), boardSlowAfter);
    const deadline = useCacheOnly ? null : setTimeout(() => {
      setSnapshotStatus('failed');
      controller.abort();
    }, boardLoadDeadline);
    const params = new URLSearchParams({ id: board.id });
    if (useCacheOnly) params.set('cached', '1');
    else if (refresh.current) params.set('refresh', '1');
    refresh.current = false;
    void fetch(projectUrl('/api/board-snapshot?' + params), { method: 'POST', signal: controller.signal }).then(async response => {
      if (response.status === 204) {
        if (!prefetch) setSnapshotStatus('empty');
        return;
      }
      if (!response.ok) throw new Error('画板快照请求失败');
      const blob = await response.blob();
      if (controller.signal.aborted) return;
      const url = URL.createObjectURL(blob);
      const decoded = new Image();
      decoded.src = url;
      let adopted = false;
      try {
        await decoded.decode();
        if (controller.signal.aborted) return;
        image.current = url;
        if (bridges?.setSnapshot) bridges.setSnapshot(snapshotKey, url);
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
  }, [display, board.id, bridges, snapshotKey, snapshotRevision, attempt, basePage]);

  useLayoutEffect(() => {
    if (appContainer) bridges.syncStack(board.id, source.url, tabBar, stackActive);
    else bridges.clearStack(board.id);
  }, [appContainer, bridges, board.id, source.url, tabBar, stackActive]);
  useLayoutEffect(() => {
    if (appContainer && !live) bridges.markStackUnloaded(board.id);
  }, [appContainer, bridges, board.id, live]);

  const loadedBefore = Boolean(bridges?.hasLoadedLive?.(snapshotKey));
  const effectiveSnapshotStatus = snapshot ? 'ready' : (loadedBefore && !refreshing) ? 'empty' : snapshotStatus;
  const fallback = basePage && !live && (effectiveSnapshotStatus === 'failed' || effectiveSnapshotStatus === 'empty') && poster;
  const paused = !live && basePage && !snapshot && !fallback && effectiveSnapshotStatus === 'empty' && display !== 'prefetch' && !refreshing;
  const retrySnapshot = () => {
    bridges?.clearLoadedLive?.(snapshotKey);
    refresh.current = true;
    setRefreshing(true);
    setAttempt(value => value + 1);
  };

  // 无法验证路由或设备上下文时保留设备底色，不发起错误的入口请求，也不显示旧海报。
  if (!live && !basePage) return null;
  if (appContainer) {
    const activeStack = stack ?? bridges.peekOrInitStack(board.id, source.url, tabBar, stackActive);
    if (!live) {
      const failure = display === 'snapshot' && effectiveSnapshotStatus === 'failed' && !fallback;
      return <LayerCover
        ready={false}
        snapshot={snapshot}
        failure={failure}
        fallback={fallback}
        paused={paused}
        board={board}
        poster={poster}
        title={board.title}
        loadStatus={effectiveSnapshotStatus}
        showCover={(display === 'snapshot' || display === 'deferred') && effectiveSnapshotStatus !== 'empty'}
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
              display={display}
              interactive={interactive}
              mode={mode}
              bridges={bridges}
              snapshot={snapshot}
              snapshotStatus={effectiveSnapshotStatus}
              poster={poster}
              fallback={fallback}
              onRetrySnapshot={retrySnapshot}
              onPosterError={() => setPosterBroken(true)}
              adapterDriven={adapterDriven}
              onSelectTab={item => bridges.selectTab(board.id, item, source)}
              onClearExit={() => bridges.clearExit(board.id)}
            />
          );
        })}
      </div>
    );
  }

  const ready = live && status === 'ready' && !(warm && snapshot);
  const loadStatus = live ? status : effectiveSnapshotStatus;
  const failure = (live || display === 'snapshot') && loadStatus === 'failed' && !fallback;
  const retry = () => {
    if (live) setLiveAttempt(value => value + 1);
    else retrySnapshot();
  };
  return <>
    {live && <LiveFrame key={liveAttempt} board={board} source={source} interactive={interactive} mode={mode} bridges={bridges}
      hidden={!ready} onStatus={liveStatus} deviceSafeArea={deviceSafeArea} />}
    <LayerCover
      ready={ready}
      snapshot={snapshot}
      failure={failure}
      fallback={fallback}
      paused={paused}
      board={board}
      poster={poster}
      title={board.title}
      loadStatus={loadStatus}
      showCover={live || ((display === 'snapshot' || display === 'deferred') && effectiveSnapshotStatus !== 'empty')}
      retry={retry}
      onPosterError={() => setPosterBroken(true)}
    />
  </>;
}

export function DeviceFrame({ board, source, display: state, interactive: enabled, mode, bridges, children }) {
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
  const activeLayerHasTab = Boolean(tabBar) && activeLayerIndex === 0;
  const shell = useBridgeShell(bridges, board.id);
  const appearanceByLayer = useRef(new Map());
  if (display === 'live' && shell.statusAppearance) {
    appearanceByLayer.current.set(activeLayerId, shell.statusAppearance);
  }
  const cachedAppearance = appearanceByLayer.current.get(activeLayerId) ?? null;
  const appearance = display === 'live' ? (shell.statusAppearance ?? cachedAppearance) : cachedAppearance;
  // 适配器声明为 App 容器时：画板就是全屏容器，状态栏、底部横条透明叠在页面上，不占位、不下移网页。
  const adapterDriven = isAdapterDriven(board, source);
  const consumed = adapterDriven
    ? { top: true, right: true, bottom: true, left: true }
    : display === 'live' ? shell.consumed : { top: false, right: false, bottom: false, left: false };
  const consumedTop = Boolean(consumed.top);
  const consumedRight = Boolean(consumed.right);
  const consumedBottom = (activeLayerHasTab && !adapterDriven) ? false : Boolean(consumed.bottom);
  const consumedLeft = Boolean(consumed.left);
  const contentTop = consumedTop ? 0 : top;
  const contentRight = consumedRight ? 0 : right;
  const contentBottom = consumedBottom ? 0 : bottom;
  const contentLeft = consumedLeft ? 0 : left;

  const statusConsumed = statusPosition === 'right' ? consumedRight : consumedTop;
  const defaultTone = board.theme === 'dark' ? 'light' : 'dark';
  const overrideColor = activeLayerIndex === 0 ? parseStatusBarColor(board.context?.statusBarColor) : null;
  let stripBg;
  let leftTone = defaultTone;
  let rightTone = defaultTone;
  if (statusConsumed) {
    leftTone = appearance?.leftTone ?? defaultTone;
    rightTone = appearance?.rightTone ?? defaultTone;
  } else if (overrideColor) {
    stripBg = overrideColor.hex;
    const tone = contrastTone(overrideColor.rgb);
    leftTone = tone;
    rightTone = tone;
  } else if (appearance?.stripColor) {
    const sampled = parseStatusBarColor(appearance.stripColor);
    if (sampled) {
      stripBg = sampled.hex;
      const tone = contrastTone(sampled.rgb);
      leftTone = tone;
      rightTone = tone;
    }
  }
  const bottomTone = consumedBottom ? (appearance?.bottomTone ?? defaultTone) : defaultTone;

  return <div className="device-screen" data-device={kind} data-board-theme={board.theme}
    style={{ '--screen-width': w + 'px', width: w, height: h }}>
    {statusPosition !== 'right' && top > 0 && <div className="device-status" data-overlay={consumedTop || undefined}
      style={{ height: top, ...(stripBg && { background: stripBg }) }} aria-hidden="true">
      {kind !== 'none' && <>
        <span className="device-status-slot" data-slot="left" data-tone={leftTone}><Text>9:41</Text></span>
        {island && <div className="device-island" />}
        <HStack className="device-status-end device-status-slot" data-slot="right" data-tone={rightTone} align="center">
          <img src={cellular} alt="" /><img src={wifi} alt="" /><img src={battery} alt="" />
        </HStack>
      </>}
    </div>}
    {statusPosition === 'right' && right > 0 && <div className="device-duo-status" data-overlay={consumedRight || undefined}
      style={{ width: right, ...(stripBg && !consumedRight && { background: stripBg }) }} aria-hidden="true">
      <span className="device-status-slot" data-slot="left" data-tone={leftTone}><Text>9:41</Text></span>
      {cameraCutout && <div className="device-duo-camera" />}
      <div className="device-duo-icons device-status-slot" data-slot="right" data-tone={rightTone}>
        <img src={cellular} alt="" /><img src={wifi} alt="" /><img src={battery} alt="" />
      </div>
    </div>}
    {renderContent(state, enabled && !warm)}
    {bottom > 0 && (kind === 'phone'
      ? <div className="device-home" data-overlay={consumedBottom || undefined} data-tone={bottomTone}
          style={{ height: bottom }} aria-hidden="true" />
      : (!consumedBottom && <div className="device-bottom-inset" style={{ height: bottom }} aria-hidden="true" />))}
  </div>;

  function renderContent(display, interactive) {
    return <div className="device-content" ref={content} inert={warm} style={{
      width: Math.max(0, w - contentLeft - contentRight),
      marginLeft: contentLeft,
      height: Math.max(0, h - contentTop - contentBottom),
    }}>
      {source?.offline ? <PreviewOffline key={'offline:' + source.previewId} board={board} previewId={source.previewId} />
        : source ? <LiveContent key={source.url}
          board={board} source={source} display={display} interactive={interactive} mode={mode} bridges={bridges}
          tabBar={tabBar} stackActive={stackActive} adapterDriven={adapterDriven} />
        : <BoardContent key={board.source.src ?? board.source.kind} board={board} />}
      {children}
    </div>;
  }
}
