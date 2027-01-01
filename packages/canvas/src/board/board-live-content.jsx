// @ts-check
import React, { useCallback, useContext, useEffect, useLayoutEffect, useMemo, useState, useSyncExternalStore } from 'react';
import { BRIDGE_PAGE_TYPES } from '@miyoo/schema/bridge-messages';
import { AppTabBar } from './app-tab-bar';
import { matchesSnapshot } from './route-recovery.mjs';
import { PageRecovery, LiveFrame, useAppStackState } from './board-bridge';
import { buildBoardSnapshotKey } from './board-status.mjs';
import { preferencesStore } from '../workspace/preferences.mjs';
import { resolveSnapshotTaskPriority } from './snapshot-pipeline.mjs';
import { LayerCover, imageUrl, useLiveLoadStatus } from './board-content-layers';
import { useLiveContentSnapshotFetch, useLiveContentSnapshotState } from './use-live-content-snapshot';
import { useLiveContentCapture } from './use-live-content-capture';
import { useFrameSseReload } from '../frame/use-frame-style-bridge';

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

/** @param {any} props */
function renderAppStackView(props) {
  const {
    board, source, stack, bridges, tabBar, stackActive, effectiveLive, display, effectiveSnapshotStatus,
    fallback, paused, isPublicReview, poster, snapshot, retrySnapshot, setPosterBroken, flushing,
    interactive, mode, effectiveSafeAreaMode, declaredSafeAreaMode, frameOverride, skipFrameContext,
  } = props;
  const activeStack = stack ?? bridges.peekOrInitStack(board.id, source.url, tabBar, stackActive);
  if (!effectiveLive) {
    const failure = display === 'snapshot' && effectiveSnapshotStatus === 'failed' && !fallback;
    return (
      <LayerCover
        ready={false} snapshot={snapshot} failure={failure} fallback={fallback} paused={paused}
        board={board} source={source} loadError={null} bridges={bridges} isPublicReview={isPublicReview}
        poster={poster} title={board.title} loadStatus={effectiveSnapshotStatus}
        showCover={(display === 'snapshot' || display === 'deferred' || display === 'queued') && effectiveSnapshotStatus !== 'empty'}
        retry={retrySnapshot} onPosterError={() => setPosterBroken(true)}
      />
    );
  }
  const mounted = [];
  for (let idx = 0; idx < activeStack.layers.length; idx++) {
    if (idx >= activeStack.minMountedIndex) mounted.push({ layer: activeStack.layers[idx], index: idx, exiting: false });
  }
  if (activeStack.exitingLayer) mounted.push({ layer: activeStack.exitingLayer, index: activeStack.layers.length, exiting: true });
  return (
    <div className="device-stack">
      {mounted.map((/** @type {any} */ { layer, index, exiting }) => (
        <LiveLayer
          key={layer.id} board={board} source={source} layer={layer} index={index}
          isTop={!exiting && index === activeStack.layers.length - 1}
          isParked={!exiting && index < activeStack.layers.length - 2}
          exiting={exiting} stackActive={stackActive} showTab={index === 0 && Boolean(tabBar)}
          tabBar={tabBar} activeTabId={activeStack.activeTabId}
          display={flushing ? 'warm' : display} interactive={interactive && !flushing} mode={mode}
          bridges={bridges} isPublicReview={isPublicReview} snapshot={snapshot}
          snapshotStatus={effectiveSnapshotStatus} poster={poster} fallback={fallback}
          onRetrySnapshot={retrySnapshot} onPosterError={() => setPosterBroken(true)}
          onSelectTab={(/** @type {any} */ item) => bridges.selectTab(board.id, item, source)}
          onClearExit={() => bridges.clearExit(board.id)}
          effectiveSafeAreaMode={effectiveSafeAreaMode} declaredSafeAreaMode={declaredSafeAreaMode}
          frameOverride={frameOverride} skipFrameContext={skipFrameContext}
        />
      ))}
    </div>
  );
}

export function LiveContent(/** @type {any} */ {
  board, source, display, interactive, mode, bridges, isPublicReview, tabBar, stackActive,
  selected = false, visible = undefined, curtainRetryNonce = 0, suppressFailureOverlay = false, onFrameStatus = null,
  effectiveSafeAreaMode = 'cover', declaredSafeAreaMode = 'auto',
  frameOverride = null, skipFrameContext = false, disableSnapshots = false,
}) {
  const [liveAttempt, setLiveAttempt] = useState(0);
  const [posterBroken, setPosterBroken] = useState(false);
  const warm = display === 'warm';
  const live = warm || display === 'live';
  const queued = display === 'queued';
  const appContainer = Boolean(tabBar || stackActive);
  const snapshotScale = board.device?.kind === 'phone' ? 2 : 1;
  const taskPriority = resolveSnapshotTaskPriority({
    selected: Boolean(selected), visible: visible !== undefined ? Boolean(visible) : (display === 'live' || display === 'snapshot'),
  });
  const { top, bottom, left, right } = board.device;
  const deviceSafeArea = useMemo(() => ({ top, right, bottom, left }), [top, right, bottom, left]);
  const poster = board.poster && !posterBroken ? imageUrl(board.poster) : null;
  useEffect(() => setPosterBroken(false), [board.poster]);
  useFrameSseReload({ board, bridges, onFallbackReload: () => setLiveAttempt((/** @type {number} */ value) => value + 1) });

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
  const canCaptureNow = Boolean(source.bridgeOrigin) && basePage && (!appContainer || (stack?.layers.length ?? 1) <= 1);
  const snapshotRevision = useBridgeSelector(bridges, () => bridges?.snapshotRevision?.(board.id) ?? 0);
  const snapshotEpoch = useBridgeSelector(bridges, () => bridges?.snapshotEpoch?.() ?? 0);
  const frameReady = useBridgeSelector(bridges, () => Boolean(bridges?.get?.(board.id)?.ready));
  const frameCanCapture = useBridgeSelector(bridges, () => bridges?.get?.(board.id)?.canCaptureSnapshot !== false);
  const frameDocKey = useBridgeSelector(bridges, () => bridges?.get?.(board.id)?.documentKey ?? '');
  const frameRoute = useBridgeSelector(bridges, () => bridges?.get?.(board.id)?.state?.route ?? '');

  const snapState = useLiveContentSnapshotState({
    bridges, snapshotKey, snapshotRevision, snapshotEpoch, hasControllerSnapshots,
    controllerSnapshot, isPublicReview, taskPriority, basePage,
  });
  const { flushing, effectiveLive, effectiveWarm } = useLiveContentCapture({
    boardId: board.id, bridges, display, live, warm, canCaptureNow, disableSnapshots,
    frameReady, frameCanCapture, frameDocKey, frameRoute, snapshotKey, snapshotRevision,
    snapshotEpoch, snapshotScale, taskPriority, basePage,
    activeCaptureKeyRef: snapState.activeCaptureKeyRef, markCaptured: snapState.markCaptured,
  });
  useLiveContentSnapshotFetch({
    snapState, disableSnapshots, display, effectiveLive, isPublicReview, boardId: board.id,
    bridges, hasControllerSnapshots, snapshotKey, snapshotRevision, snapshotEpoch, basePage, hideDeviceNotch,
  });

  const handleBoardDeadline = useCallback(() => { bridges?.get?.(board.id)?.markFailed?.(); }, [bridges, board.id]);
  const [status, liveStatus, loadError] = useLiveLoadStatus(effectiveLive && !appContainer, liveAttempt + curtainRetryNonce, handleBoardDeadline);
  useEffect(() => { onFrameStatus?.(frameReady ? 'ready' : status, loadError); }, [frameReady, status, loadError, onFrameStatus]);
  useLayoutEffect(() => {
    if (appContainer) bridges.syncStack(board.id, source.url, tabBar, stackActive);
    else bridges.clearStack(board.id);
  }, [appContainer, bridges, board.id, source.url, tabBar, stackActive]);
  useLayoutEffect(() => {
    if (effectiveLive) bridges?.markLoadedLive?.(snapshotKey);
    else if (appContainer) bridges.markStackUnloaded(board.id);
  }, [appContainer, bridges, board.id, effectiveLive, snapshotKey]);

  const { snapshot, snapshotStatus, refreshing, retrySnapshot } = snapState;
  const loadedBefore = Boolean(bridges?.hasLoadedLive?.(snapshotKey));
  const effectiveSnapshotStatus = snapshot ? 'ready' : (loadedBefore && !refreshing && !queued) ? 'empty' : snapshotStatus;
  const fallback = basePage && !effectiveLive && (effectiveSnapshotStatus === 'failed' || effectiveSnapshotStatus === 'empty') && poster;
  const paused = !effectiveLive && !queued && basePage && !snapshot && !fallback && effectiveSnapshotStatus === 'empty' && display !== 'prefetch' && !refreshing;

  // 无法验证路由或设备上下文时保留设备底色，不发起错误的入口请求，也不显示旧海报。
  if (!effectiveLive && !basePage) return null;
  if (appContainer) {
    return renderAppStackView({
      board, source, stack, bridges, tabBar, stackActive, effectiveLive, display, effectiveSnapshotStatus,
      fallback, paused, isPublicReview, poster, snapshot, retrySnapshot, setPosterBroken, flushing,
      interactive, mode, effectiveSafeAreaMode, declaredSafeAreaMode, frameOverride, skipFrameContext,
    });
  }

  const ready = effectiveLive && status === 'ready' && !(effectiveWarm && snapshot);
  const loadStatus = live ? status : effectiveSnapshotStatus;
  const failure = !suppressFailureOverlay && (live || display === 'snapshot') && loadStatus === 'failed' && !fallback;
  const retry = () => { if (live) setLiveAttempt((/** @type {any} */ value) => value + 1); else retrySnapshot(); };
  return (
    <>
      {effectiveLive && (
        <LiveFrame
          key={`${liveAttempt}:${curtainRetryNonce}`} board={board} source={source}
          interactive={interactive && !flushing} mode={mode} bridges={bridges}
          hidden={!ready} onStatus={liveStatus} deviceSafeArea={deviceSafeArea}
          effectiveSafeAreaMode={effectiveSafeAreaMode} declaredSafeAreaMode={declaredSafeAreaMode}
          frameOverride={frameOverride} skipFrameContext={skipFrameContext}
        />
      )}
      <LayerCover
        ready={ready} snapshot={snapshot} failure={failure} fallback={fallback} paused={paused}
        board={board} source={source} loadError={live ? loadError : null} bridges={bridges}
        isPublicReview={isPublicReview} poster={poster} title={board.title} loadStatus={loadStatus}
        showCover={live || ((display === 'snapshot' || display === 'deferred' || display === 'queued') && effectiveSnapshotStatus !== 'empty')}
        retry={retry} onPosterError={() => setPosterBroken(true)}
      />
    </>
  );
}
