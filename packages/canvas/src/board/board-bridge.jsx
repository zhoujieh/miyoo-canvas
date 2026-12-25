import React, { useContext, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react';
import { BRIDGE_COMMANDS } from '@miyoo/schema/bridge-messages';
import { resolveContainerClientType } from '@miyoo/schema/container';
import { measureViewport } from '../workspace/viewport-insets.mjs';
import { emitBoardAuthRequired } from '../workspace/service-login-model.mjs';
import { resumePage } from './route-recovery.mjs';
import { shouldExpectAppContainer } from './container-handshake.mjs';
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
  useLinkAnchorUpdates,
};

export function LiveFrame({
  board, source, url, layerId, isTop = true, stackEnabled = false, hasStackParent = false,
  interactive, mode, bridges, hidden, onStatus, onStackEvent, deviceSafeArea,
}) {
  const ref = useRef(null);
  const theme = useRef(board.theme);
  const controller = useRef(null);
  const stackEventRef = useRef(onStackEvent);
  const [frameInstance, setFrameInstance] = useState(null);
  stackEventRef.current = onStackEvent;
  const pages = useContext(PageRecovery);
  const entry = url ?? source.url;
  // 只在真实挂载时选一次地址。收到 pushState 不应改写存活 iframe 的 src。
  const [resume, setResume] = useState(() => resumePage(pages?.get(layerId), entry));
  const frameUrl = resume?.href ?? entry;
  const expectAppContainer = shouldExpectAppContainer(board, source);
  useLayoutEffect(() => { theme.current = board.theme; }, [board.theme]);
  useLayoutEffect(() => {
    const layerSource = frameUrl === source.url ? source : { ...source, url: frameUrl };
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
      event => stackEventRef.current?.(event),
      resume,
      () => {
        pages.delete(layerId);
        onStatus('loading');
        setResume(null);
      },
      { expectAppContainer, onAuthRequired: () => emitBoardAuthRequired(bridges, board.id), onAnchorPoints: (pts, route) => bridges.recordAnchorPoints?.(board.id, pts, route) },
    );
    // 会话内校验草稿的来源和栈层，不写入修改单。
    frame.pageOwner = JSON.stringify([source.bridgeOrigin, source.url, layerId]);
    controller.current = frame;
    setFrameInstance(frame);
    return () => {
      frame.close();
      controller.current = null;
      setFrameInstance(null);
    };
  }, [board.id, bridges, expectAppContainer, frameUrl, source.bridgeOrigin, source.disabledBridgeOrigin, source.themeVia, onStatus]);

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
    if (!key) return;
    void frame.request(BRIDGE_COMMANDS.SET_CANVAS_TOOL, { tool: activeInteractive ? mode : 'preview' }).catch(() => {});
    void frame.request(BRIDGE_COMMANDS.CANVAS_ZOOM_SHORTCUTS, { active: activeInteractive }).catch(() => {});
    const node = ref.current;
    let animation, prior;
    function measure() {
      const rect = node.getBoundingClientRect();
      const { bounds } = measureViewport(node.closest('.canvas-plane'));
      const metrics = {
        x: rect.left, y: rect.top, sx: rect.width / node.clientWidth, sy: rect.height / node.clientHeight,
        dpr: window.devicePixelRatio || 1,
        clip: bounds,
      };
      const signature = JSON.stringify(metrics);
      if (signature !== prior) {
        prior = signature;
        void frame.request(BRIDGE_COMMANDS.CANVAS_METRICS, { active: activeInteractive, metrics }).catch(() => {});
      }
      if (activeInteractive) animation = requestAnimationFrame(measure);
    }
    measure();
    return () => cancelAnimationFrame(animation);
  }, [key, activeInteractive, mode]);

  const { top, right, bottom, left, isPc } = board.device;
  const resolvedClientType = resolveContainerClientType(source.container, board.context, board.device);
  useLayoutEffect(() => {
    controller.current?.applySafeArea({
      top, right, bottom, left, isPc, theme: board.theme,
      stackEnabled, hasStackParent, themeParam: source.themeParam ?? '',
      clientType: resolvedClientType, version: board.context?.version,
      deviceSafeArea,
    });
  }, [key, top, right, bottom, left, isPc, board.theme, stackEnabled, hasStackParent, source.themeParam, deviceSafeArea,
    resolvedClientType, board.context?.version]);

  return <iframe ref={ref} className="board-live-frame" title={board.title} src={frameUrl}
    style={hidden ? { position: 'absolute', inset: 0, visibility: 'hidden' } : undefined}
    tabIndex={activeInteractive && !hidden ? 0 : -1} data-interactive={activeInteractive}
    data-frame-ready={hidden ? undefined : 'true'}
    data-transparent-bg={transparentBg ? 'true' : undefined} />;
}
