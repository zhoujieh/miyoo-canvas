// @ts-check
import {
  BRIDGE_CHANNEL,
  BRIDGE_COMMANDS,
  BRIDGE_HOST_TYPES,
  BRIDGE_PAGE_TYPES,
} from '@miyoo/schema/bridge-messages';
import {
  createBridgeDomObserver,
  createPageFrameScheduler,
  hasTransparentBackground,
  RAF_SETTLE_FALLBACK_MS,
} from './bridge-dom-observer.js';
import { createMessagingCommands } from './messaging-commands.js';

export { RAF_SETTLE_FALLBACK_MS };

/** @param {any} ctx */
function installSpaceAndFocusListeners(ctx) {
  const { state, block, selection, nested, getNestedFrames, signal } = ctx;
  function activateSpace() {
    selection.clearCommentPointer?.();
    selection.setCanvasPick?.(false);
    selection.setCanvasHover?.(null);
    if (!state.space) {
      state.space = true;
      for (const record of getNestedFrames().values()) nested.nestedPost(record, BRIDGE_COMMANDS.CANVAS_SPACE, { active: true });
      signal(BRIDGE_PAGE_TYPES.SPACE, { active: true });
    }
  }
  function releaseSpace(reason = 'keyup') {
    const active = state.space || (reason === 'keyup' && state.hostSpace);
    state.space = false;
    if (reason === 'keyup') state.hostSpace = false;
    for (const record of getNestedFrames().values()) nested.nestedPost(record, BRIDGE_COMMANDS.CANVAS_SPACE, { active: false });
    if (active) signal(BRIDGE_PAGE_TYPES.SPACE, { active: false, reason });
  }
  /** @type {WeakSet<object>} */
  const previewSpaceGuarded = new WeakSet();
  window.addEventListener('keydown', event => {
    if (!state.binding || !state.canvasInteractive || !selection.isSpaceKey?.(event)) return;
    if (state.canvasTool === 'preview') {
      if (event && typeof event === 'object' && (selection.isPreviewInteractiveFocus?.(event) || selection.hasOpenOverlay?.())) {
        previewSpaceGuarded.add(event);
      }
      return;
    }
    if (event.altKey || event.ctrlKey || event.metaKey || event.isComposing || event.defaultPrevented || selection.isEditableEvent?.(event)) return;
    block(event);
    activateSpace();
  }, true);
  window.addEventListener('keydown', event => {
    if (state.canvasTool !== 'preview' || !state.binding || !state.canvasInteractive || !selection.isSpaceKey?.(event)) return;
    if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey || event.isComposing || event.defaultPrevented) return;
    if (previewSpaceGuarded.has(event) || selection.isPreviewInteractiveFocus?.(event) || selection.hasOpenOverlay?.()) return;
    event.preventDefault();
    activateSpace();
  });
  window.addEventListener('keyup', event => {
    if (selection.isSpaceKey?.(event)) releaseSpace('keyup');
    if (state.canvas && state.canvasInteractive && (String(event.key ?? '').toLowerCase() === 'z' || event.code === 'KeyZ')) {
      signal(BRIDGE_PAGE_TYPES.SHORTCUT, { key: 'z-up' });
    }
    if (state.canvasTool === 'preview' && (!selection.hasPickModifier?.(event) || event.key === 'Meta' || event.key === 'Control')) {
      state.modifierPickPress = false;
      selection.setCanvasPick?.(false);
    }
  }, true);
  window.addEventListener('blur', () => {
    state.modifierPickPress = false;
    selection.setCanvasPick?.(false);
    selection.setCanvasHover?.(null);
    releaseSpace('blur');
  });
  document.addEventListener?.('visibilitychange', () => {
    if (!document.hidden) return;
    state.modifierPickPress = false;
    selection.setCanvasPick?.(false);
    selection.setCanvasHover?.(null);
    releaseSpace('hidden');
  });
  return { releaseSpace };
}

/** @param {any} ctx */
function handleInitialBinding(ctx) {
  const {
    data, state, sandboxed, container, selection, snapshotMod, nested,
    navigation, loginMonitor, later, unlater, snapshot, signal, rewriteAllDomCssNodes, attachPageObserver,
  } = ctx;
  const receivedBinding = { frameId: data.frameId, token: data.token };
  state.binding = receivedBinding;
  const hasInitialSafeArea = Boolean(data.initialSafeArea && typeof data.initialSafeArea === 'object');
  if (hasInitialSafeArea) container.applyContainerSafeAreaUpdate?.(data.initialSafeArea);
  state.canvas = true;
  selection.mountSurface?.();
  snapshotMod.startSnapshotObserver?.();
  if (!sandboxed) nested.startNested?.();

  let postHydrationDone = false;
  let initialEmitted = false;
  /** @type {any} */ let initialFallbackTimer = 0;
  /** @type {any} */ let postHydrationFallbackTimer = 0;

  const runPostHydrationDomOnce = () => {
    if (postHydrationFallbackTimer) { unlater(postHydrationFallbackTimer); postHydrationFallbackTimer = 0; }
    if (postHydrationDone || state.binding !== receivedBinding) return;
    postHydrationDone = true;
    if (typeof container.activatePostHydrationDom === 'function') container.activatePostHydrationDom();
    else rewriteAllDomCssNodes();
    attachPageObserver();
  };

  const schedulePostHydrationFrameOnly = () => {
    if (postHydrationDone || state.binding !== receivedBinding) return;
    if (typeof requestAnimationFrame === 'function') {
      postHydrationFallbackTimer = later(runPostHydrationDomOnce, RAF_SETTLE_FALLBACK_MS);
      postHydrationFallbackTimer?.unref?.();
      requestAnimationFrame(runPostHydrationDomOnce);
    } else {
      runPostHydrationDomOnce();
    }
  };

  const emitInitialStateCore = () => {
    if (initialEmitted) return;
    initialEmitted = true;
    if (initialFallbackTimer) { unlater(initialFallbackTimer); initialFallbackTimer = 0; }
    if (state.binding !== receivedBinding || typeof document === 'undefined' || !document?.documentElement) return;
    const pageState = { ...snapshot(), ...(hasInitialSafeArea ? { safeAreaReady: true } : {}) };
    state.publishedState = JSON.stringify(pageState);
    signal(BRIDGE_PAGE_TYPES.STATE, { state: pageState });
    navigation.publishNavigationState?.();
    container.flushNativeCalls?.();
    container.scheduleStatusSample?.();
    loginMonitor.notifyPendingAuthRequired?.();
  };

  const startPostHydrationFrames = () => {
    if (state.binding !== receivedBinding) return;
    if (hasInitialSafeArea && !state.isPc && typeof requestAnimationFrame === 'function') {
      initialFallbackTimer = later(() => { runPostHydrationDomOnce(); emitInitialStateCore(); }, RAF_SETTLE_FALLBACK_MS);
      initialFallbackTimer?.unref?.();
      requestAnimationFrame(() => {
        if (state.binding !== receivedBinding) return;
        runPostHydrationDomOnce();
        if (!initialEmitted) requestAnimationFrame(emitInitialStateCore);
      });
    } else {
      emitInitialStateCore();
      schedulePostHydrationFrameOnly();
    }
  };

  const deferForLoading = typeof document !== 'undefined' && document?.readyState === 'loading' && typeof document.addEventListener === 'function';
  if (deferForLoading) {
    if (!hasInitialSafeArea || state.isPc) emitInitialStateCore();
    document.addEventListener('DOMContentLoaded', () => {
      if (state.binding !== receivedBinding) return;
      if (hasInitialSafeArea && !state.isPc) startPostHydrationFrames();
      else schedulePostHydrationFrameOnly();
    }, { once: true });
  } else {
    startPostHydrationFrames();
  }
}

/** @param {any} ctx */
function installMessagingLifecycleListeners(ctx) {
  const {
    state, sandboxed, parentBridgeOrigin, later, unlater, send, signal, snapshot,
    container, selection, snapshotMod, nested, anchors, navigation, loginMonitor,
    peekStyles, scheduler, domObserver, commands, releaseSpace,
  } = ctx;

  const announce = () => later(() => {
    const viewportFit = typeof container.detectViewportFit === 'function' ? container.detectViewportFit() : undefined;
    send({ type: BRIDGE_PAGE_TYPES.HELLO, sandboxed, containerBound: Boolean(state.containerBound), ...(viewportFit && { viewportFit }) });
  }, 0);

  window.addEventListener('pageshow', event => {
    if (event.persisted) state.binding = undefined;
    announce();
  });
  if (document.readyState === 'complete') announce();

  window.addEventListener('pagehide', () => {
    scheduler.cancelScheduledFrame();
    state.modifierPickPress = false;
    selection.setCanvasPick?.(false);
    releaseSpace('hidden');
    selection.changeCanvasTool?.('preview');
    peekStyles()?.resetAllStyles?.();
    anchors.clearLinkAnchors?.();
    nested.resetAllNested?.();
    signal(BRIDGE_PAGE_TYPES.PAGEHIDE);
    state.binding = undefined;
    state.canvas = false;
  });

  window.addEventListener('message', async event => {
    const data = event.data;
    if (event.source !== window.parent) {
      nested.receiveNested?.(event);
      anchors.receiveNestedLinkEvent?.(event);
      return;
    }
    if (data?.channel !== BRIDGE_CHANNEL) return;
    const initial = !state.binding && data.type === BRIDGE_HOST_TYPES.INIT && typeof data.frameId === 'string' && typeof data.token === 'string';
    if (event.origin !== state.canvasOrigin) {
      if (!initial || window.parent === window.top || event.origin !== parentBridgeOrigin()) return;
      state.canvasOrigin = event.origin;
    }
    if (initial) {
      handleInitialBinding({
        data, state, sandboxed, container, selection, snapshotMod, nested,
        navigation, loginMonitor, later, unlater, snapshot, signal,
        rewriteAllDomCssNodes: domObserver.rewriteAllDomCssNodes,
        attachPageObserver: domObserver.attachPageObserver,
      });
      return;
    }
    if (state.binding && data.frameId === state.binding.frameId && data.token === state.binding.token && data.type === BRIDGE_HOST_TYPES.SAFE_AREA_UPDATE) {
      container.applyContainerSafeAreaUpdate?.(data);
      scheduler.publish();
      navigation.publishNavigationState?.();
      container.scheduleStatusSample?.();
      return;
    }
    if (!state.binding || data.frameId !== state.binding.frameId || data.token !== state.binding.token ||
        data.type !== BRIDGE_HOST_TYPES.REQUEST || typeof data.id !== 'string') return;
    const received = state.binding;
    let reply;
    try {
      if (!Object.hasOwn(commands, data.cmd)) throw new Error('桥接指令不受支持');
      reply = { ok: true, result: await commands[data.cmd](data.payload ?? {}) };
    } catch (error) {
      reply = { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
    if (received === state.binding) signal(BRIDGE_PAGE_TYPES.RESPONSE, { id: data.id, ...reply });
  });
}

/**
 * @param {import('./bridge-env.d.ts').BridgeEnv} env
 * @param {import('./bridge-env.d.ts').BridgeState} state
 * @param {Record<string, any>} [modules]
 */
export function createMessagingModule(env, state, modules = {}) {
  const { sandboxed, loadFailed, loadError, block, parentBridgeOrigin, cleanURL, rewriteEnabled, miyooOverlaySelector } = env;
  /** @type {(fn: () => void, ms: number) => any} */
  const later = env.later ?? (typeof setTimeout === 'function' ? (fn, ms) => setTimeout(fn, ms) : () => 0);
  /** @type {(id: any) => void} */
  const unlater = env.unlater ?? (typeof clearTimeout === 'function' ? id => clearTimeout(id) : () => {});
  const {
    container = {},
    snapshot: snapshotMod = {},
    nested = {},
    anchorReplay = {},
    anchors = {},
    selection = {},
    navigation = {},
    loginMonitor = {},
  } = modules;
  const getStyles = typeof modules.getStyles === 'function' ? modules.getStyles : () => modules.styles ?? {};
  const peekStyles = typeof modules.peekStyles === 'function' ? modules.peekStyles : () => modules.styles ?? null;
  const getMeasure = typeof modules.getMeasure === 'function' ? modules.getMeasure : () => modules.measure ?? {};
  const peekMeasure = typeof modules.peekMeasure === 'function' ? modules.peekMeasure : () => modules.measure ?? null;

  container.setHydrationManaged?.(true);
  const getNestedFrames = () => /** @type {Map<Element, any>} */ (nested.nestedFrames ?? new Map());

  /** @param {Record<string, unknown>} message */
  const send = message => {
    if (typeof window === 'undefined') return;
    try { window?.parent?.postMessage?.({ channel: BRIDGE_CHANNEL, ...message }, state.canvasOrigin); } catch { /* detached frame */ }
  };
  /**
   * @param {string} type
   * @param {Record<string, unknown>} [detail]
   */
  const signal = (type, detail) => { if (state.binding) send({ type, ...state.binding, ...detail }); };

  const snapshot = () => {
    const root = document.documentElement;
    const transparentBackground = hasTransparentBackground();
    const viewportFit = typeof container.detectViewportFit === 'function' ? container.detectViewportFit() : undefined;
    return {
      url: location.href,
      route: location.pathname + location.search + location.hash,
      ...(loadFailed && { loadFailed }),
      ...(loadFailed && loadError && { loadError }),
      ...(transparentBackground && { transparentBackground }),
      ...(viewportFit && { viewportFit }),
      title: document.title,
      scrollX: window.scrollX,
      scrollY: window.scrollY,
      viewport: { w: window.innerWidth, h: window.innerHeight },
      documentSize: { w: root.scrollWidth, h: root.scrollHeight },
      sandboxed,
    };
  };

  const scheduler = createPageFrameScheduler({
    state, cleanURL, later, unlater, snapshot, signal,
    peekStyles, selection, anchors, nested, getNestedFrames,
    navigation, container, anchorReplay, snapshotMod,
  });

  const domObserver = createBridgeDomObserver({
    state, sandboxed, rewriteEnabled, miyooOverlaySelector,
    container, peekMeasure, nested, anchors, snapshotMod,
    updatePage: scheduler.updatePage,
  });

  const commands = createMessagingCommands({
    state, cleanURL, selection, nested, getNestedFrames,
    getStyles, getMeasure, anchors, anchorReplay, snapshot,
    snapshotMod, navigation, container, loginMonitor,
    updatePage: scheduler.updatePage,
  });

  const { releaseSpace } = installSpaceAndFocusListeners({ state, block, selection, nested, getNestedFrames, signal });

  installMessagingLifecycleListeners({
    state, sandboxed, parentBridgeOrigin, later, unlater, send, signal, snapshot,
    container, selection, snapshotMod, nested, anchors, navigation, loginMonitor,
    peekStyles, scheduler, domObserver, commands, releaseSpace,
  });

  return { send, signal, updatePage: scheduler.updatePage };
}
