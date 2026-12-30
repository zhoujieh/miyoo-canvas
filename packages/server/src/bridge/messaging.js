// @ts-check
import {
  BRIDGE_CHANNEL,
  BRIDGE_COMMANDS,
  BRIDGE_HOST_TYPES,
  BRIDGE_PAGE_TYPES,
} from '@miyoo/schema/bridge-messages';

export const RAF_SETTLE_FALLBACK_MS = 60;

const RELEVANT_ATTRS = [
  'style', 'class', 'hidden', 'open', 'data-miyoo-status-bar-tone',
  'content', 'aria-hidden', 'aria-expanded', 'aria-selected',
];
const RELEVANT_ATTR_SET = new Set(RELEVANT_ATTRS);

/** @param {string | null | undefined} value */
function isTransparentColor(value) {
  if (!value || value === 'transparent') return true;
  const rgbaComma = /^rgba\(\s*[\d.]+\s*,\s*[\d.]+\s*,\s*[\d.]+\s*,\s*([\d.]+)\s*\)$/i.exec(value);
  if (rgbaComma) return Number(rgbaComma[1]) === 0;
  const slashAlpha = /\/\s*([\d.]+)(%?)\s*\)$/i.exec(value);
  return slashAlpha ? Number(slashAlpha[1]) === 0 : false;
}

/** @param {Element | null | undefined} el */
function isElementBgOpaque(el) {
  if (!el || typeof getComputedStyle !== 'function') return true;
  const style = getComputedStyle(el);
  if (!style) return true;
  return Boolean((style.backgroundImage && style.backgroundImage !== 'none') || !isTransparentColor(style.backgroundColor));
}

function hasTransparentBackground() {
  if (typeof getComputedStyle !== 'function') return false;
  if (isElementBgOpaque(document.documentElement)) return false;
  return !(document.body && isElementBgOpaque(document.body));
}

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

  let postHydrationDone = false, initialEmitted = false;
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
    container = {}, styles = {}, measure = {}, snapshot: snapshotMod = {}, nested = {},
    anchorReplay = {}, anchors = {}, selection = {}, navigation = {}, loginMonitor = {},
  } = modules;
  container.setHydrationManaged?.(true);

  const getNestedFrames = () => /** @type {Map<Element, any>} */ (nested.nestedFrames ?? new Map());
  let pageFlushScheduled = false, pageFlushRaf = 0, pageDirty = false, dirtyForceAnchors = false, stateDirtyOnly = false;
  /** @type {any} */ let publishFallbackTimer = 0;

  /** @param {Record<string, unknown>} message */
  const send = message => {
    if (typeof window === 'undefined') return;
    try { window?.parent?.postMessage?.({ channel: BRIDGE_CHANNEL, ...message }, state.canvasOrigin); } catch { /* detached frame */ }
  };
  /** @param {string} type @param {Record<string, unknown>} [detail] */
  const signal = (type, detail) => { if (state.binding) send({ type, ...state.binding, ...detail }); };

  const snapshot = () => {
    const root = document.documentElement;
    const transparentBackground = hasTransparentBackground();
    const viewportFit = typeof container.detectViewportFit === 'function' ? container.detectViewportFit() : undefined;
    return {
      url: location.href, route: location.pathname + location.search + location.hash,
      ...(loadFailed && { loadFailed }), ...(loadFailed && loadError && { loadError }),
      ...(transparentBackground && { transparentBackground }), ...(viewportFit && { viewportFit }),
      title: document.title, scrollX: window.scrollX, scrollY: window.scrollY,
      viewport: { w: window.innerWidth, h: window.innerHeight },
      documentSize: { w: root.scrollWidth, h: root.scrollHeight }, sandboxed,
    };
  };

  function flushScheduledFrame() {
    if (!pageFlushScheduled) return;
    pageFlushScheduled = false;
    if (publishFallbackTimer) { unlater(publishFallbackTimer); publishFallbackTimer = 0; }
    if (pageFlushRaf && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(pageFlushRaf);
    pageFlushRaf = 0;
    const runFullPage = pageDirty, forceAnchors = dirtyForceAnchors, runState = stateDirtyOnly || runFullPage;
    pageDirty = dirtyForceAnchors = stateDirtyOnly = false;
    if (!state.binding || typeof document === 'undefined' || !document?.documentElement) return;
    if (runFullPage) {
      if (styles.hasStyleEntries?.()) styles.reconcileStyles?.();
      selection.renderOverlay?.({ skipScheduleAnchors: typeof anchors.flushAnchors === 'function' });
      styles.repositionSharedOutlines?.();
      if (typeof anchors.flushAnchors === 'function') anchors.flushAnchors(forceAnchors);
      else if (forceAnchors) anchors.scheduleAnchors?.(true);
      if (typeof anchors.flushLinkAnchors === 'function') anchors.flushLinkAnchors();
      else anchors.refreshLinkAnchors?.();
      for (const record of getNestedFrames().values()) {
        nested.nestedPost?.(record, BRIDGE_COMMANDS.CANVAS_METRICS, { active: state.canvasInteractive, metrics: nested.nestedMetrics?.(record) });
      }
      navigation.publishNavigationState?.();
      container.scheduleStatusSample?.();
    }
    if (runState) {
      const pageState = snapshot();
      const signature = JSON.stringify(pageState);
      if (signature !== state.publishedState) {
        state.publishedState = signature;
        signal(BRIDGE_PAGE_TYPES.STATE, { state: pageState });
      }
    }
  }

  function ensureFrameScheduled() {
    if (!state.binding || pageFlushScheduled) return;
    pageFlushScheduled = true;
    publishFallbackTimer = later(flushScheduledFrame, RAF_SETTLE_FALLBACK_MS);
    publishFallbackTimer?.unref?.();
    if (typeof requestAnimationFrame === 'function') pageFlushRaf = requestAnimationFrame(flushScheduledFrame);
  }

  function publish() {
    if (!state.binding) return;
    stateDirtyOnly = true;
    ensureFrameScheduled();
  }

  function announce() {
    later(() => {
      const viewportFit = typeof container.detectViewportFit === 'function' ? container.detectViewportFit() : undefined;
      send({ type: BRIDGE_PAGE_TYPES.HELLO, sandboxed, containerBound: Boolean(state.containerBound), ...(viewportFit && { viewportFit }) });
    }, 0);
  }

  function updatePage() {
    if (!state.binding) return;
    const nextRoute = cleanURL();
    if (state.lastRoute !== nextRoute) {
      anchorReplay.recordRouteTransition?.(state.lastRoute, nextRoute);
      state.lastRoute = nextRoute;
      snapshotMod.markSnapshotDirty?.('route');
      if (styles.hasStyleEntries?.()) styles.reconcileStyles?.();
      dirtyForceAnchors = true;
    }
    pageDirty = true;
    ensureFrameScheduled();
  }

  /** @param {any} localPayload */
  function applyStylesLocal(localPayload) {
    if (localPayload.expected) {
      const { route, tag, text } = localPayload.expected;
      if (route !== undefined && route !== cleanURL()) return null;
      const target = selection.find(localPayload.selector);
      if (!target || target.localName !== tag || selection.describe(target, localPayload.selector, false)?.text !== text) return null;
    }
    const { route: _route, expected: _expected, ruleSelector, fallbackSignature, highlightShared, ...patch } = localPayload;
    if (ruleSelector || fallbackSignature) {
      const targets = styles.findSharedTargets({ selector: patch.selector, ruleSelector, fallbackSignature });
      const foundPrimary = selection.find(patch.selector);
      const primaryEl = foundPrimary && targets.includes(foundPrimary) ? foundPrimary : null;
      const primaryResult = primaryEl ? styles.applyStyles(patch, primaryEl) : null;
      for (const el of targets) if (el !== primaryEl) styles.applyStyles(patch, el, true);
      if (highlightShared) styles.renderSharedOutlines(targets, primaryEl);
      else if (highlightShared === false) styles.clearSharedOutlines();
      return { ...(primaryResult || {}), applied: true, affectedCount: targets.length };
    }
    if (highlightShared === false) styles.clearSharedOutlines();
    return styles.applyStyles(patch);
  }

  // 注意：变量名 commands 供 check-bridge-contract.mjs 静态校验全部已登记指令
  /** @type {Record<string, (payload: any) => any>} */
  const commands = {
    [BRIDGE_COMMANDS.SET_INSPECT_MODE]: (/** @type {any} */ { active }) => selection.changeCanvasTool(active ? 'edit' : 'preview'),
    [BRIDGE_COMMANDS.SET_CANVAS_TOOL](/** @type {any} */ { tool, preserveSelection }) {
      if (!['preview', 'edit', 'comment'].includes(tool)) throw new Error('画布工具无效');
      selection.changeCanvasTool(tool, { preserveSelection });
    },
    [BRIDGE_COMMANDS.CANVAS_ZOOM_SHORTCUTS]: (/** @type {any} */ { active }) => nested.setCanvasZoomShortcuts(active === true),
    [BRIDGE_COMMANDS.CANVAS_SPACE]: (/** @type {any} */ { active }) => selection.setSpaceOverlay(active === true),
    [BRIDGE_COMMANDS.CANVAS_PICK]: (/** @type {any} */ { active }) => selection.setCanvasPick(active === true),
    [BRIDGE_COMMANDS.CLEAR_HOVER]() {
      selection.setCanvasHover(null);
      for (const record of getNestedFrames().values()) nested.nestedPost(record, BRIDGE_COMMANDS.CLEAR_HOVER);
    },
    [BRIDGE_COMMANDS.CANVAS_METRICS](/** @type {any} */ { active, metrics }) {
      if (!metrics || !(metrics.sx > 0 && metrics.sy > 0 && metrics.dpr > 0)) return;
      state.canvasInteractive = active === true;
      state.canvasMetrics = metrics;
      if (!state.canvasInteractive) selection.setCanvasHover(null);
      if (!selection.pointerEnabled()) selection.clearCommentPointer();
      for (const record of getNestedFrames().values()) {
        nested.nestedPost(record, BRIDGE_COMMANDS.CANVAS_METRICS, { active: state.canvasInteractive, metrics: nested.nestedMetrics(record) });
      }
      selection.renderOverlay();
    },
    [BRIDGE_COMMANDS.CANVAS_SELECT_PARENT]: () => (state.activeNested
      ? nested.nestedRequest(state.activeNested, BRIDGE_COMMANDS.CANVAS_SELECT_PARENT)
      : selection.selectForEdit(state.editTarget?.parentElement)),
    [BRIDGE_COMMANDS.PICK_AT]: (/** @type {any} */ { x, y }) => selection.selectForEdit(selection.targetAt(x, y)),
    [BRIDGE_COMMANDS.SELECT_ELEMENT]: (/** @type {any} */ payload) => nested.viaNested(BRIDGE_COMMANDS.SELECT_ELEMENT, payload, (/** @type {any} */ { selector }) => {
      const element = selection.find(selector);
      element?.scrollIntoView({ block: 'nearest', inline: 'nearest', behavior: 'instant' });
      return selection.selectForEdit(element, selector, true);
    }),
    [BRIDGE_COMMANDS.MEASURE_ELEMENT]: (/** @type {any} */ payload) => nested.viaNested(BRIDGE_COMMANDS.MEASURE_ELEMENT, payload, measure.measureElement),
    [BRIDGE_COMMANDS.CLEAR_SELECTION]: () => selection.clearSelection?.(),
    [BRIDGE_COMMANDS.APPLY_STYLES]: (/** @type {any} */ payload) => {
      if (payload.route !== undefined && cleanURL() !== payload.route) return null;
      if (payload.expected && payload.expected.route !== undefined && payload.expected.route !== cleanURL()) return null;
      const isNestedTarget = Boolean(payload.selector?.startsWith?.('miyoo-frame:'));
      const forwarded = isNestedTarget
        ? { ...payload, route: undefined, ...(payload.expected ? { expected: { ...payload.expected, route: undefined } } : {}) }
        : payload;
      return nested.viaNested(BRIDGE_COMMANDS.APPLY_STYLES, forwarded, applyStylesLocal);
    },
    [BRIDGE_COMMANDS.RESOLVE_SHARED_STYLE]: (/** @type {any} */ payload) => nested.viaNested(
      BRIDGE_COMMANDS.RESOLVE_SHARED_STYLE, payload,
      (/** @type {any} */ { selector, prop }) => {
        const el = selection.find(selector);
        return el ? styles.resolveEffectiveRule(el, prop) : { mode: 'single', reason: 'no-element', count: 1 };
      },
    ),
    [BRIDGE_COMMANDS.CLEAR_SHARED_OUTLINES]: () => styles.clearSharedOutlines?.(),
    [BRIDGE_COMMANDS.RESET_ALL_STYLES]: () => styles.resetAllStyles?.(),
    [BRIDGE_COMMANDS.SYNC_ANCHORS]: (/** @type {any} */ payload) => anchors.syncAnchors?.(payload),
    [BRIDGE_COMMANDS.SYNC_LINK_ANCHORS]: (/** @type {any} */ payload) => anchors.syncLinkAnchors?.(payload),
    [BRIDGE_COMMANDS.CAPTURE_ANCHOR](/** @type {any} */ { x, y }) {
      const el = selection.targetAt(x, y);
      return el ? anchors.context(el, x, y) : null;
    },
    [BRIDGE_COMMANDS.FOCUS_ANCHOR]: (/** @type {any} */ { note, request }) => anchors.focus(note, request),
    [BRIDGE_COMMANDS.RESTORE_ANCHOR_V2]: (/** @type {any} */ payload) => nested.viaNested(BRIDGE_COMMANDS.RESTORE_ANCHOR_V2, payload, anchorReplay.restoreAnchorV2),
    [BRIDGE_COMMANDS.PING]: () => 'pong',
    [BRIDGE_COMMANDS.GET_STATE]: snapshot,
    [BRIDGE_COMMANDS.CAPTURE_SNAPSHOT]: (/** @type {any} */ payload) => snapshotMod.captureSnapshot?.(payload),
    [BRIDGE_COMMANDS.NAVIGATE](/** @type {any} */ { action }) {
      if (!Object.hasOwn(navigation.navigation, action)) throw new Error('导航操作无效');
      if (action === 'back' && state.stackEnabled) { setTimeout(() => navigation.performLayerBack(), 0); return; }
      setTimeout(navigation.navigation[action], 0);
    },
    [BRIDGE_COMMANDS.PROBE_ELEMENT_NAVIGATION]: (/** @type {any} */ payload) => nested.viaNested(BRIDGE_COMMANDS.PROBE_ELEMENT_NAVIGATION, payload, navigation.probeElementNavigation),
    [BRIDGE_COMMANDS.SCROLL_TO](/** @type {any} */ { x, y, restoreRoute }) {
      if (restoreRoute !== undefined && (cleanURL() !== restoreRoute || window.scrollX || window.scrollY)) return { scrollX: window.scrollX, scrollY: window.scrollY };
      if (!Number.isFinite(x) || !Number.isFinite(y)) throw new Error('滚动坐标无效');
      window.scrollTo({ left: x, top: y, behavior: 'instant' });
      updatePage();
      return { scrollX: window.scrollX, scrollY: window.scrollY };
    },
    [BRIDGE_COMMANDS.SET_THEME](/** @type {any} */ { theme }) {
      if (typeof theme !== 'string') throw new Error('主题无效');
      state.boardTheme = theme === 'dark' ? 'dark' : 'light';
      if (typeof CustomEvent === 'function') window.dispatchEvent?.(new CustomEvent('miyoo:theme', { detail: { theme } }));
      container.scheduleStatusSample?.();
    },
    [BRIDGE_COMMANDS.CHECK_AUTH_STATE]: () => loginMonitor.checkAuthState?.() ?? { hasLoginCookie: null, route: cleanURL() },
  };

  const { releaseSpace } = installSpaceAndFocusListeners({ state, block, selection, nested, getNestedFrames, signal });

  window.addEventListener('pageshow', event => {
    if (event.persisted) state.binding = undefined;
    announce();
  });
  if (document.readyState === 'complete') announce();

  window.addEventListener('pagehide', () => {
    if (publishFallbackTimer) { unlater(publishFallbackTimer); publishFallbackTimer = 0; }
    if (pageFlushRaf && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(pageFlushRaf);
    pageFlushRaf = 0;
    pageFlushScheduled = pageDirty = dirtyForceAnchors = stateDirtyOnly = false;
    state.modifierPickPress = false;
    selection.setCanvasPick?.(false);
    releaseSpace('hidden');
    selection.changeCanvasTool?.('preview');
    styles.resetAllStyles?.();
    anchors.clearLinkAnchors?.();
    nested.resetAllNested?.();
    signal(BRIDGE_PAGE_TYPES.PAGEHIDE);
    state.binding = undefined;
    state.canvas = false;
  });

  function rewriteAllDomCssNodes() {
    if (typeof container.rewriteAllDomCssNodes === 'function') container.rewriteAllDomCssNodes();
    else if (!state.isPc && rewriteEnabled && container.rewriteDomCssNode) document.querySelectorAll?.('style, [style]')?.forEach?.(container.rewriteDomCssNode);
  }

  /** @param {any} node */
  const isOverlayMutationTarget = node => Boolean(miyooOverlaySelector && (node?.nodeType === 1 ? node : node?.parentElement)?.closest?.(miyooOverlaySelector));

  /** @type {Set<any>} */
  const fallbackPendingRewrites = new Set();
  let fallbackRewriteQueued = false;
  /** @param {any} node */
  function enqueueNodeRewrite(node) {
    if (!node) return;
    if (typeof container.queueRewriteDomCssNode === 'function') { container.queueRewriteDomCssNode(node); return; }
    if (!container.rewriteDomCssNode) return;
    fallbackPendingRewrites.add(node);
    if (!fallbackRewriteQueued) {
      fallbackRewriteQueued = true;
      const flush = () => {
        fallbackRewriteQueued = false;
        const batch = [...fallbackPendingRewrites];
        fallbackPendingRewrites.clear();
        if (!state.isPc && rewriteEnabled) for (const item of batch) container.rewriteDomCssNode(item);
      };
      if (typeof queueMicrotask === 'function') queueMicrotask(flush);
      else Promise.resolve().then(flush);
    }
  }

  /** @param {MutationRecord[]} mutations */
  function rewriteMutations(mutations) {
    if (state.isPc || !rewriteEnabled || (!container.queueRewriteDomCssNode && !container.rewriteDomCssNode)) return;
    for (const m of mutations) {
      if (isOverlayMutationTarget(m.target)) continue;
      if (m.type === 'attributes') {
        if (!m.attributeName || m.attributeName === 'style') enqueueNodeRewrite(m.target);
      } else if (m.type === 'characterData') {
        if (m.target?.parentElement?.localName === 'style') enqueueNodeRewrite(m.target.parentElement);
      } else if (m.type === 'childList') {
        if (/** @type {any} */ (m.target)?.localName === 'style') enqueueNodeRewrite(m.target);
        for (const node of m.addedNodes ?? []) {
          if (container.isElementNode ? container.isElementNode(node) : Boolean(node && node.nodeType === 1)) {
            const el = /** @type {Element} */ (node);
            if (el.localName === 'style' || Boolean(el.getAttribute?.('style'))) enqueueNodeRewrite(el);
            el.querySelectorAll?.('style, [style]')?.forEach?.(enqueueNodeRewrite);
          }
        }
      }
    }
  }

  /** @param {MutationRecord[]} mutations */
  function checkMeasureCacheMutations(mutations) {
    if (!measure.invalidateLayoutSizeCache) return;
    for (const m of mutations) {
      if (isOverlayMutationTarget(m.target)) continue;
      if (m.type === 'attributes' && (!m.attributeName || m.attributeName === 'class' || m.attributeName === 'style')) {
        if (state.editTarget && (m.target === state.editTarget || /** @type {any} */ (m.target)?.contains?.(state.editTarget))) {
          measure.invalidateLayoutSizeCache();
          return;
        }
      } else if ((m.type === 'childList' && (/** @type {any} */ (m.target)?.localName === 'style' || /** @type {any} */ (m.target)?.localName === 'head'))
        || (m.type === 'characterData' && m.target?.parentElement?.localName === 'style')) {
        measure.invalidateLayoutSizeCache();
        return;
      }
    }
  }

  /** @param {MutationRecord[]} mutations */
  function hasPageUpdateRelevantMutation(mutations) {
    for (const m of mutations) {
      if (isOverlayMutationTarget(m.target)) continue;
      if (m.type === 'childList') return true;
      if (m.type === 'characterData') { if (m.target?.parentElement?.localName === 'style') return true; continue; }
      if (m.type === 'attributes' && (!m.attributeName || RELEVANT_ATTR_SET.has(m.attributeName))) return true;
    }
    return false;
  }

  /** @type {MutationObserver | undefined} */ let pageObserver;
  let pageObserverAttached = false;
  function attachPageObserver() {
    if (pageObserverAttached || typeof MutationObserver !== 'function' || !document?.documentElement) return;
    pageObserver ??= new MutationObserver(mutations => {
      rewriteMutations(mutations);
      checkMeasureCacheMutations(mutations);
      if (!state.binding) return;
      if (!sandboxed) nested.notifyNestedMutations?.(mutations);
      anchors.notifyAnchorMutations?.(mutations);
      snapshotMod.notifySnapshotMutations?.(mutations);
      if (hasPageUpdateRelevantMutation(mutations)) updatePage();
    });
    pageObserver.observe(document.documentElement, { childList: true, subtree: true, attributes: true, attributeFilter: RELEVANT_ATTRS, characterData: false });
    pageObserverAttached = true;
  }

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
        navigation, loginMonitor, later, unlater, snapshot, signal, rewriteAllDomCssNodes, attachPageObserver,
      });
      return;
    }
    if (state.binding && data.frameId === state.binding.frameId && data.token === state.binding.token && data.type === BRIDGE_HOST_TYPES.SAFE_AREA_UPDATE) {
      container.applyContainerSafeAreaUpdate?.(data);
      publish();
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

  return { send, signal, updatePage };
}
