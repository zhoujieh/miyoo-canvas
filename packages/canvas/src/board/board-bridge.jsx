// @ts-check
import React, { useContext, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react';
import { BRIDGE_COMMANDS } from '@miyoo/schema/bridge-messages';
import { disposeQuietly } from '@miyoo/schema/errors';
import { compileSafeAreaAdaptCss, resolveContainerClientType } from '@miyoo/schema/container';
import { measureViewport } from '../workspace/viewport-insets.mjs';
import { emitBoardAuthRequired } from '../workspace/service-login-model.mjs';
import { resumePage } from './route-recovery.mjs';
export { BACK_BOUNDARY_NOTICE } from './back-boundary.mjs';
import { shouldExpectAppContainer } from './container-handshake.mjs';
import { getSurfaceDriver } from './surface-drivers.mjs';
import { connect, sanitizeCanvasZoomMessage } from './board-bridge-connect.mjs';
import {
  PageRecovery,
  notifyLinkAnchors,
  subscribeAllBridgeInspections,
  useAppStackState,
  useBoardBridges,
  useBridgeDocument,
  useBridgeShell,
  useBridgeUpdates,
  useBridgeViewportFit,
  useLinkAnchorUpdates,
} from './board-bridge-hooks.mjs';

export {
  PageRecovery,
  connect,
  notifyLinkAnchors,
  sanitizeCanvasZoomMessage,
  subscribeAllBridgeInspections,
  useAppStackState,
  useBoardBridges,
  useBridgeDocument,
  useBridgeShell,
  useBridgeUpdates,
  useBridgeViewportFit,
  useLinkAnchorUpdates,
};

/**
 * @typedef {import('./board-bridge-connect.mjs').BridgeFrameController} BridgeFrameController
 */

/** @param {HTMLIFrameElement} node */
function measureFrameMetrics(node) {
  const rect = node.getBoundingClientRect();
  const hostPlane = node.closest('.canvas-plane') ?? node.closest('.runner-stage') ?? node;
  const { bounds } = measureViewport(hostPlane);
  return {
    x: rect.left,
    y: rect.top,
    sx: rect.width / node.clientWidth,
    sy: rect.height / node.clientHeight,
    dpr: window.devicePixelRatio || 1,
    clip: bounds,
  };
}

/** @param {any} params */
function computeSafeAreaSpec({
  board,
  source,
  effectiveSafeAreaMode,
}) {
  const { top, right, bottom, left, isPc } = board.device;
  const resolvedClientType = resolveContainerClientType(source.container, board.context, board.device);
  const effectiveInset = !isPc && effectiveSafeAreaMode === 'inset';
  const compiledSafeAreaAdaptCss = (
    !isPc
    && getSurfaceDriver(board.surfaceKind ?? board.source?.kind).supportsSafeAreaAdapt
    && getSurfaceDriver(board.source?.kind ?? board.surfaceKind).supportsSafeAreaAdapt
  )
    ? compileSafeAreaAdaptCss(board.context?.safeAreaAdapt)
    : '';
  return {
    sentTop: effectiveInset ? 0 : top,
    sentRight: effectiveInset ? 0 : right,
    sentBottom: effectiveInset ? 0 : bottom,
    sentLeft: effectiveInset ? 0 : left,
    isPc,
    resolvedClientType,
    compiledSafeAreaAdaptCss,
    safeAreaAdaptCss: effectiveSafeAreaMode === 'cover' ? compiledSafeAreaAdaptCss : '',
  };
}

export function LiveFrame(/** @type {any} */ {
  board, source, url, layerId, isTop = true, stackEnabled = false, hasStackParent = false,
  interactive, mode, bridges, hidden, onStatus, onStackEvent, deviceSafeArea,
  effectiveSafeAreaMode = 'cover', declaredSafeAreaMode = 'auto',
  frameOverride = null, skipFrameContext = false,
}) {
  const ref = useRef(/** @type {HTMLIFrameElement | null} */ (null));
  const theme = useRef(board.theme);
  const controller = useRef(/** @type {BridgeFrameController | null} */ (null));
  const stackEventRef = useRef(onStackEvent);
  const frameOverrideRef = useRef(frameOverride);
  frameOverrideRef.current = frameOverride;
  const [frameInstance, setFrameInstance] = useState(/** @type {BridgeFrameController | null} */ (null));
  stackEventRef.current = onStackEvent;
  const pages = /** @type {any} */ (useContext(PageRecovery));
  const entry = url ?? source.url;
  // 只在真实挂载时选一次地址。收到 pushState 不应改写存活 iframe 的 src。
  const [resume, setResume] = useState(() => resumePage(pages?.get(layerId), entry));
  const frameUrl = resume?.href ?? entry;
  const expectAppContainer = shouldExpectAppContainer(board, source);
  const connectCtxRef = useRef({ source, pages, layerId, resume });
  connectCtxRef.current = { source, pages, layerId, resume };
  useLayoutEffect(() => { theme.current = board.theme; }, [board.theme]);
  useLayoutEffect(() => {
    const { source: curSource, pages: curPages, layerId: curLayerId, resume: curResume } = connectCtxRef.current;
    const layerSource = frameUrl === curSource.url ? curSource : { ...curSource, url: frameUrl };
    /** @type {BridgeFrameController} */
    const frame = connect(
      ref.current,
      layerSource,
      board.id,
      () => {
        frame.applyTheme(theme.current);
        bridges.changed();
      },
      onStatus,
      () => notifyLinkAnchors(bridges),
      (/** @type {any} */ event) => stackEventRef.current?.(event),
      curResume,
      () => {
        curPages.delete(curLayerId);
        onStatus('loading');
        setResume(null);
      },
      {
        expectAppContainer,
        frameOverride: () => frameOverrideRef.current,
        skipFrameContext,
        onAuthRequired: () => emitBoardAuthRequired(bridges, board.id),
        onAnchorPoints: (/** @type {any} */ pts, /** @type {any} */ route) => bridges.recordAnchorPoints?.(board.id, pts, route),
        onOpenNative: (/** @type {any} */ payload) => bridges.emitOpenNative?.(board.id, payload),
      },
    );
    // 会话内校验草稿的来源和栈层，不写入修改单。
    frame.pageOwner = JSON.stringify([curSource.bridgeOrigin, curSource.url, curLayerId]);
    controller.current = frame;
    setFrameInstance(frame);
    return () => {
      frame.close();
      controller.current = null;
      setFrameInstance(null);
    };
  }, [board.id, bridges, expectAppContainer, frameUrl, skipFrameContext, source.bridgeOrigin, source.disabledBridgeOrigin, source.themeVia, onStatus]);

  useLayoutEffect(() => {
    if (!frameInstance) return undefined;
    if (layerId) return bridges.mountLayer(board.id, layerId, isTop, frameInstance);
    return bridges.mount(board.id, frameInstance);
  }, [board.id, bridges, layerId, isTop, frameInstance]);

  useLayoutEffect(() => {
    controller.current?.applyTheme(board.theme);
  }, [board.theme]);

  const key = useSyncExternalStore(bridges.subscribe, () => frameInstance?.documentKey, () => frameInstance?.documentKey);
  const getTransparentBg = () => {
    const frameState = frameInstance?.state;
    return !frameState || Boolean(frameState.transparentBackground);
  };
  const transparentBg = useSyncExternalStore(bridges.subscribe, getTransparentBg, getTransparentBg);
  const activeInteractive = Boolean(interactive && isTop);
  useLayoutEffect(() => {
    const frame = controller.current;
    const node = ref.current;
    if (!key || !frame || !node) return;
    void disposeQuietly(frame.request(BRIDGE_COMMANDS.SET_CANVAS_TOOL, { tool: activeInteractive ? mode : 'preview' }));
    void disposeQuietly(frame.request(BRIDGE_COMMANDS.CANVAS_ZOOM_SHORTCUTS, { active: activeInteractive }));
    /** @type {number} */
    let animation = 0;
    /** @type {string | undefined} */
    let prior;
    function measure() {
      const metrics = measureFrameMetrics(/** @type {HTMLIFrameElement} */ (node));
      const signature = JSON.stringify(metrics);
      if (signature !== prior) {
        prior = signature;
        void disposeQuietly(frame?.request(BRIDGE_COMMANDS.CANVAS_METRICS, { active: activeInteractive, metrics }));
      }
      if (activeInteractive) animation = requestAnimationFrame(measure);
    }
    measure();
    return () => cancelAnimationFrame(animation);
  }, [key, activeInteractive, mode]);

  const {
    sentTop, sentRight, sentBottom, sentLeft, isPc,
    resolvedClientType, compiledSafeAreaAdaptCss, safeAreaAdaptCss,
  } = computeSafeAreaSpec({ board, source, effectiveSafeAreaMode });
  useLayoutEffect(() => {
    controller.current?.applySafeArea({
      top: sentTop, right: sentRight, bottom: sentBottom, left: sentLeft, isPc, theme: board.theme,
      stackEnabled, hasStackParent, themeParam: source.themeParam ?? '',
      clientType: resolvedClientType, version: board.context?.version,
      deviceSafeArea,
      safeAreaMode: !isPc && (effectiveSafeAreaMode === 'inset' || effectiveSafeAreaMode === 'cover') ? effectiveSafeAreaMode : undefined,
      declaredSafeAreaMode,
      safeAreaAdaptCss,
      coverSafeAreaAdaptCss: compiledSafeAreaAdaptCss,
    });
  }, [key, sentTop, sentRight, sentBottom, sentLeft, isPc, board.theme, stackEnabled, hasStackParent, source.themeParam, deviceSafeArea,
    resolvedClientType, board.context?.version, effectiveSafeAreaMode, declaredSafeAreaMode, safeAreaAdaptCss, compiledSafeAreaAdaptCss]);

  return <iframe ref={ref} className="board-live-frame" title={board.title} src={frameUrl}
    style={hidden ? { position: 'absolute', inset: 0, visibility: 'hidden' } : undefined}
    tabIndex={activeInteractive && !hidden ? 0 : -1} data-interactive={activeInteractive}
    data-frame-ready={hidden ? undefined : 'true'}
    data-transparent-bg={transparentBg ? 'true' : undefined} />;
}
