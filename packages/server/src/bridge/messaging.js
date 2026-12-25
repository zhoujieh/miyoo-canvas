import {
  BRIDGE_CHANNEL,
  BRIDGE_COMMANDS,
  BRIDGE_HOST_TYPES,
  BRIDGE_PAGE_TYPES,
} from '@miyoo/schema/bridge-messages';

export const RAF_SETTLE_FALLBACK_MS = 60;

export function installMessagingModule(ctx) {
  const { sandboxed, loadFailed, loadError, block, parentBridgeOrigin, cleanURL } = ctx;
  const later = ctx.later ?? (typeof setTimeout === 'function' ? (fn, ms) => setTimeout(fn, ms) : () => 0);
  const unlater = ctx.unlater ?? (typeof clearTimeout === 'function' ? id => clearTimeout(id) : () => {});
  let scheduled = false;
  let publishFallbackTimer = 0;

  const send = message => {
    if (typeof window === 'undefined') return;
    try { window?.parent?.postMessage?.({ channel: BRIDGE_CHANNEL, ...message }, ctx.canvasOrigin); } catch { /* detached frame */ }
  };
  const signal = (type, detail) => {
    if (ctx.binding) send({ type, ...ctx.binding, ...detail });
  };

  const isTransparentColor = value => {
    if (!value || value === 'transparent') return true;
    const rgbaComma = /^rgba\(\s*[\d.]+\s*,\s*[\d.]+\s*,\s*[\d.]+\s*,\s*([\d.]+)\s*\)$/i.exec(value);
    if (rgbaComma) return Number(rgbaComma[1]) === 0;
    const slashAlpha = /\/\s*([\d.]+)(%?)\s*\)$/i.exec(value);
    if (slashAlpha) return Number(slashAlpha[1]) === 0;
    return false;
  };
  const isElementBgOpaque = el => {
    if (!el || typeof getComputedStyle !== 'function') return true;
    const style = getComputedStyle(el);
    if (!style) return true;
    if (style.backgroundImage && style.backgroundImage !== 'none') return true;
    return !isTransparentColor(style.backgroundColor);
  };
  const hasTransparentBackground = () => {
    if (typeof getComputedStyle !== 'function') return false;
    const root = document.documentElement;
    const body = document.body;
    if (isElementBgOpaque(root)) return false;
    if (body && isElementBgOpaque(body)) return false;
    return true;
  };

  const snapshot = () => {
    const root = document.documentElement;
    const transparentBackground = hasTransparentBackground();
    return {
      url: location.href, route: location.pathname + location.search + location.hash,
      ...(loadFailed && { loadFailed }),
      ...(loadFailed && loadError && { loadError }),
      ...(transparentBackground && { transparentBackground }),
      title: document.title, scrollX: window.scrollX, scrollY: window.scrollY,
      viewport: { w: window.innerWidth, h: window.innerHeight },
      documentSize: { w: root.scrollWidth, h: root.scrollHeight }, sandboxed,
    };
  };

  function publish() {
    if (!ctx.binding || scheduled) return;
    scheduled = true;
    const flushPublish = () => {
      if (!scheduled) return;
      scheduled = false;
      if (publishFallbackTimer) {
        unlater(publishFallbackTimer);
        publishFallbackTimer = 0;
      }
      if (!ctx.binding || typeof document === 'undefined' || !document?.documentElement) return;
      const state = snapshot();
      const signature = JSON.stringify(state);
      if (signature !== ctx.publishedState) {
        ctx.publishedState = signature;
        signal(BRIDGE_PAGE_TYPES.STATE, { state });
      }
    };
    publishFallbackTimer = later(flushPublish, RAF_SETTLE_FALLBACK_MS);
    publishFallbackTimer?.unref?.();
    if (typeof requestAnimationFrame === 'function') {
      requestAnimationFrame(flushPublish);
    }
  }

  function announce() {
    later(() => send({
      type: BRIDGE_PAGE_TYPES.HELLO,
      sandboxed,
      containerBound: Boolean(ctx.containerBound),
    }), 0);
  }

  function updatePage() {
    if (!ctx.binding) return;
    const nextRoute = cleanURL();
    const routeChanged = ctx.lastRoute !== nextRoute;
    if (routeChanged) {
      // 跨页切路由不清空 trail，改为记录路由迁移步进
      ctx.recordRouteTransition?.(ctx.lastRoute, nextRoute);
      ctx.lastRoute = nextRoute;
      ctx.markSnapshotDirty?.('route');
      if (ctx.hasStyleEntries()) ctx.reconcileStyles();
    }
    publish();
    if (routeChanged) ctx.scheduleAnchors?.(true);
    ctx.publishNavigationState();
    ctx.renderOverlay();
    ctx.repositionSharedOutlines();
    ctx.scheduleStatusSample();
    if (ctx.hasStyleEntries()) ctx.scheduleStyles();
    ctx.refreshLinkAnchors();
    for (const record of ctx.nestedFrames.values()) {
      ctx.nestedPost(record, BRIDGE_COMMANDS.CANVAS_METRICS, { active: ctx.canvasInteractive, metrics: ctx.nestedMetrics(record) });
    }
  }

  const commands = {
    [BRIDGE_COMMANDS.SET_INSPECT_MODE]({ active }) {
      ctx.changeCanvasTool(active ? 'edit' : 'preview');
    },
    [BRIDGE_COMMANDS.SET_CANVAS_TOOL]({ tool, preserveSelection }) {
      if (!['preview', 'edit', 'comment'].includes(tool)) throw new Error('画布工具无效');
      ctx.changeCanvasTool(tool, { preserveSelection });
    },
    [BRIDGE_COMMANDS.CANVAS_ZOOM_SHORTCUTS]({ active }) {
      ctx.setCanvasZoomShortcuts(active === true);
    },
    [BRIDGE_COMMANDS.CANVAS_SPACE]({ active }) {
      ctx.setSpaceOverlay(active === true);
    },
    [BRIDGE_COMMANDS.CANVAS_PICK]({ active }) {
      ctx.setCanvasPick(active === true);
    },
    [BRIDGE_COMMANDS.CLEAR_HOVER]() {
      ctx.setCanvasHover(null);
      for (const record of ctx.nestedFrames.values()) ctx.nestedPost(record, BRIDGE_COMMANDS.CLEAR_HOVER);
    },
    [BRIDGE_COMMANDS.CANVAS_METRICS]({ active, metrics }) {
      if (!metrics || !(metrics.sx > 0 && metrics.sy > 0 && metrics.dpr > 0)) return;
      ctx.canvasInteractive = active === true;
      ctx.canvasMetrics = metrics;
      if (!ctx.canvasInteractive) ctx.setCanvasHover(null);
      if (!ctx.pointerEnabled()) ctx.clearCommentPointer();
      for (const record of ctx.nestedFrames.values()) {
        ctx.nestedPost(record, BRIDGE_COMMANDS.CANVAS_METRICS, { active: ctx.canvasInteractive, metrics: ctx.nestedMetrics(record) });
      }
      ctx.renderOverlay();
    },
    [BRIDGE_COMMANDS.CANVAS_SELECT_PARENT]() {
      if (ctx.activeNested) return ctx.nestedRequest(ctx.activeNested, BRIDGE_COMMANDS.CANVAS_SELECT_PARENT);
      return ctx.selectForEdit(ctx.editTarget?.parentElement);
    },
    [BRIDGE_COMMANDS.PICK_AT]: ({ x, y }) => ctx.selectForEdit(ctx.targetAt(x, y)),
    [BRIDGE_COMMANDS.SELECT_ELEMENT]: payload => ctx.viaNested(BRIDGE_COMMANDS.SELECT_ELEMENT, payload, ({ selector }) => {
      const element = ctx.find(selector);
      element?.scrollIntoView({ block: 'nearest', inline: 'nearest', behavior: 'instant' });
      return ctx.selectForEdit(element, selector, true);
    }),
    [BRIDGE_COMMANDS.MEASURE_ELEMENT]: payload => ctx.viaNested(BRIDGE_COMMANDS.MEASURE_ELEMENT, payload, ctx.measureElement),
    [BRIDGE_COMMANDS.CLEAR_SELECTION]: ctx.clearSelection,
    [BRIDGE_COMMANDS.APPLY_STYLES]: payload => {
      if (payload.route !== undefined && cleanURL() !== payload.route) return null;
      // 恢复时即使 URL 相同，应用也可能降级到入口，并复用相同的选择器。
      if (payload.expected) {
        const { route, tag, text } = payload.expected;
        if (route !== cleanURL()) return null;
        const target = ctx.find(payload.selector);
        if (!target || target.localName !== tag || ctx.describe(target, payload.selector, false)?.text !== text) return null;
      }
      const { route, ruleSelector, fallbackSignature, highlightShared, ...patch } = payload;
      if (ruleSelector || fallbackSignature) {
        const targets = ctx.findSharedTargets({ selector: patch.selector, ruleSelector, fallbackSignature });
        const foundPrimary = ctx.find(patch.selector);
        const primaryEl = foundPrimary && targets.includes(foundPrimary) ? foundPrimary : null;
        const primaryResult = primaryEl ? ctx.applyStyles(patch, primaryEl) : null;
        for (const el of targets) {
          if (el !== primaryEl) ctx.applyStyles(patch, el, true);
        }
        if (highlightShared) ctx.renderSharedOutlines(targets, primaryEl);
        else if (highlightShared === false) ctx.clearSharedOutlines();
        return { ...(primaryResult || {}), applied: true, affectedCount: targets.length };
      }
      if (highlightShared === false) ctx.clearSharedOutlines();
      return ctx.viaNested(BRIDGE_COMMANDS.APPLY_STYLES, patch, ctx.applyStyles);
    },
    [BRIDGE_COMMANDS.RESOLVE_SHARED_STYLE]: ({ selector, prop }) => {
      const el = ctx.find(selector);
      if (!el) return { mode: 'single', reason: 'no-element', count: 1 };
      return ctx.resolveEffectiveRule(el, prop);
    },
    [BRIDGE_COMMANDS.CLEAR_SHARED_OUTLINES]: ctx.clearSharedOutlines,
    [BRIDGE_COMMANDS.RESET_ALL_STYLES]: ctx.resetAllStyles,
    [BRIDGE_COMMANDS.SYNC_ANCHORS]: ctx.syncAnchors,
    [BRIDGE_COMMANDS.SYNC_LINK_ANCHORS]: ctx.syncLinkAnchors,
    [BRIDGE_COMMANDS.CAPTURE_ANCHOR]({ x, y }) {
      const el = ctx.targetAt(x, y);
      return el ? ctx.context(el, x, y) : null;
    },
    [BRIDGE_COMMANDS.FOCUS_ANCHOR]: ({ note, request }) => ctx.focus(note, request),
    [BRIDGE_COMMANDS.RESTORE_ANCHOR_V2]: payload => ctx.viaNested(BRIDGE_COMMANDS.RESTORE_ANCHOR_V2, payload, ctx.restoreAnchorV2),
    [BRIDGE_COMMANDS.PING]: () => 'pong',
    [BRIDGE_COMMANDS.GET_STATE]: snapshot,
    [BRIDGE_COMMANDS.CAPTURE_SNAPSHOT]: ctx.captureSnapshot,
    [BRIDGE_COMMANDS.NAVIGATE]({ action }) {
      if (!Object.hasOwn(ctx.navigation, action)) throw new Error('导航操作无效');
      if (action === 'back' && ctx.stackEnabled) {
        setTimeout(() => ctx.performLayerBack(), 0);
        return;
      }
      setTimeout(ctx.navigation[action], 0);
    },
    [BRIDGE_COMMANDS.PROBE_ELEMENT_NAVIGATION]: payload => ctx.viaNested(
      BRIDGE_COMMANDS.PROBE_ELEMENT_NAVIGATION,
      payload,
      ctx.probeElementNavigation,
    ),
    [BRIDGE_COMMANDS.SCROLL_TO]({ x, y, restoreRoute }) {
      // 调度恢复和用户操作之间可能发生导航或滚动，坐标以页面的当前状态为准。
      if (restoreRoute !== undefined && (cleanURL() !== restoreRoute || window.scrollX || window.scrollY)) {
        return { scrollX: window.scrollX, scrollY: window.scrollY };
      }
      if (!Number.isFinite(x) || !Number.isFinite(y)) throw new Error('滚动坐标无效');
      window.scrollTo({ left: x, top: y, behavior: 'instant' });
      updatePage();
      return { scrollX: window.scrollX, scrollY: window.scrollY };
    },
    [BRIDGE_COMMANDS.SET_THEME]({ theme }) {
      if (typeof theme !== 'string') throw new Error('主题无效');
      ctx.boardTheme = theme === 'dark' ? 'dark' : 'light';
      if (typeof CustomEvent === 'function') window.dispatchEvent?.(new CustomEvent('miyoo:theme', { detail: { theme } }));
      ctx.scheduleStatusSample();
    },
    [BRIDGE_COMMANDS.CHECK_AUTH_STATE]: () => ctx.checkAuthState?.() ?? { hasLoginCookie: null, route: cleanURL() },
  };

  window.addEventListener('pageshow', event => {
    if (event.persisted) ctx.binding = undefined;
    announce();
  });
  if (document.readyState === 'complete') announce();

  window.addEventListener('pagehide', () => {
    if (publishFallbackTimer) {
      unlater(publishFallbackTimer);
      publishFallbackTimer = 0;
    }
    scheduled = false;
    ctx.modifierPickPress = false;
    ctx.setCanvasPick(false);
    releaseSpace('hidden');
    ctx.changeCanvasTool('preview');
    ctx.resetAllStyles();
    ctx.clearLinkAnchors();
    signal(BRIDGE_PAGE_TYPES.PAGEHIDE);
    ctx.binding = undefined;
    ctx.canvas = false;
  });

  function releaseSpace(reason = 'keyup') {
    const active = ctx.space || (reason === 'keyup' && ctx.hostSpace);
    ctx.space = false;
    if (reason === 'keyup') ctx.hostSpace = false;
    for (const record of ctx.nestedFrames.values()) ctx.nestedPost(record, BRIDGE_COMMANDS.CANVAS_SPACE, { active: false });
    if (active) signal(BRIDGE_PAGE_TYPES.SPACE, { active: false, reason });
  }
  window.addEventListener('keydown', event => {
    if (!ctx.binding || !ctx.canvasInteractive || !ctx.isSpaceKey(event) || event.altKey || event.ctrlKey || event.metaKey ||
        event.isComposing || event.defaultPrevented || ctx.isEditableEvent(event)) return;
    block(event);
    ctx.clearCommentPointer();
    ctx.setCanvasPick(false);
    ctx.setCanvasHover(null);
    if (!ctx.space) {
      ctx.space = true;
      for (const record of ctx.nestedFrames.values()) ctx.nestedPost(record, BRIDGE_COMMANDS.CANVAS_SPACE, { active: true });
      signal(BRIDGE_PAGE_TYPES.SPACE, { active: true });
    }
  }, true);
  window.addEventListener('keyup', event => {
    if (ctx.isSpaceKey(event)) releaseSpace('keyup');
    if (ctx.canvas && ctx.canvasInteractive && (String(event.key ?? '').toLowerCase() === 'z' || event.code === 'KeyZ')) {
      signal(BRIDGE_PAGE_TYPES.SHORTCUT, { key: 'z-up' });
    }
    if (ctx.canvasTool === 'preview' && (!ctx.hasPickModifier(event) || event.key === 'Meta' || event.key === 'Control')) {
      ctx.modifierPickPress = false;
      ctx.setCanvasPick(false);
    }
  }, true);
  window.addEventListener('blur', () => {
    ctx.modifierPickPress = false;
    ctx.setCanvasPick(false);
    ctx.setCanvasHover(null);
    releaseSpace('blur');
  });
  document.addEventListener?.('visibilitychange', () => {
    if (!document.hidden) return;
    ctx.modifierPickPress = false;
    ctx.setCanvasPick(false);
    ctx.setCanvasHover(null);
    releaseSpace('hidden');
  });

  function rewriteAllDomCssNodes() {
    if (!ctx.isPc && ctx.rewriteEnabled) {
      document.querySelectorAll?.('style, [style]')?.forEach?.(ctx.rewriteDomCssNode);
    }
  }

  function isOverlayMutationTarget(node) {
    const el = node?.nodeType === 1 ? node : node?.parentElement;
    return Boolean(ctx.miyooOverlaySelector && el?.closest?.(ctx.miyooOverlaySelector));
  }

  function rewriteMutations(mutations) {
    if (ctx.isPc || !ctx.rewriteEnabled) return;
    for (const m of mutations) {
      if (isOverlayMutationTarget(m.target)) continue;
      if (m.type === 'attributes') {
        if (!m.attributeName || m.attributeName === 'style') ctx.rewriteDomCssNode(m.target);
      } else if (m.type === 'characterData') {
        if (m.target?.parentElement?.localName === 'style') ctx.rewriteDomCssNode(m.target.parentElement);
      } else if (m.type === 'childList') {
        if (m.target?.localName === 'style') ctx.rewriteDomCssNode(m.target);
        for (const node of m.addedNodes) {
          if (ctx.isElementNode(node)) {
            ctx.rewriteDomCssNode(node);
            node.querySelectorAll?.('style, [style]').forEach(ctx.rewriteDomCssNode);
          }
        }
      }
    }
  }

  function hasPageUpdateRelevantMutation(mutations) {
    for (const m of mutations) {
      if (isOverlayMutationTarget(m.target)) continue;
      if (m.type === 'childList') return true;
      if (m.type === 'characterData') {
        if (m.target?.parentElement?.localName === 'style') return true;
        continue;
      }
      if (m.type === 'attributes') {
        if (!m.attributeName || RELEVANT_ATTR_SET.has(m.attributeName)) return true;
      }
    }
    return false;
  }

  const hasEarlySafeArea = Boolean(
    ctx.script?.dataset?.miyooSafeArea
    || (ctx.currentSafeArea && (
      ctx.currentSafeArea.top > 0
      || ctx.currentSafeArea.right > 0
      || ctx.currentSafeArea.bottom > 0
      || ctx.currentSafeArea.left > 0
    )),
  );
  const RELEVANT_ATTRS = ['style', 'class', 'hidden', 'open', 'data-miyoo-status-bar-tone'];
  const RELEVANT_ATTR_SET = new Set(RELEVANT_ATTRS);
  let pageObserver;
  let pageObserverAttached = false;
  const observeOptions = {
    childList: true,
    subtree: true,
    attributes: true,
    attributeFilter: RELEVANT_ATTRS,
    characterData: false,
  };

  function attachPageObserver() {
    if (pageObserverAttached || typeof MutationObserver !== 'function' || !document.documentElement) return;
    pageObserver ??= new MutationObserver(mutations => {
      rewriteMutations(mutations);
      if (!ctx.binding) return;
      ctx.notifySnapshotMutations?.(mutations);
      if (hasPageUpdateRelevantMutation(mutations)) updatePage();
    });
    pageObserver.observe(document.documentElement, observeOptions);
    pageObserverAttached = true;
  }

  if (!ctx.isPc && ctx.rewriteEnabled && hasEarlySafeArea) {
    if (document.documentElement) {
      rewriteAllDomCssNodes();
      attachPageObserver();
    } else if (typeof document.addEventListener === 'function') {
      document.addEventListener('DOMContentLoaded', () => {
        if (ctx.isPc || !ctx.rewriteEnabled || pageObserverAttached) return;
        rewriteAllDomCssNodes();
        attachPageObserver();
      }, { once: true });
    }
  }

  window.addEventListener('message', async event => {
    const data = event.data;
    if (event.source !== window.parent) {
      ctx.receiveNested(event);
      ctx.receiveNestedLinkEvent(event);
      return;
    }
    if (data?.channel !== BRIDGE_CHANNEL) return;
    // 无加载器的中间文档可能晚于子页挂载设计桥。只在真实直属父窗口首次握手时重新核对同源标记。
    const initial = !ctx.binding && data.type === BRIDGE_HOST_TYPES.INIT && typeof data.frameId === 'string' && typeof data.token === 'string';
    if (event.origin !== ctx.canvasOrigin) {
      if (!initial || window.parent === window.top || event.origin !== parentBridgeOrigin()) return;
      ctx.canvasOrigin = event.origin;
    }
    if (initial) {
      const receivedBinding = { frameId: data.frameId, token: data.token };
      ctx.binding = receivedBinding;
      const hasInitialSafeArea = Boolean(data.initialSafeArea && typeof data.initialSafeArea === 'object');
      if (hasInitialSafeArea) ctx.applyContainerSafeAreaUpdate?.(data.initialSafeArea);
      ctx.canvas = true;
      ctx.mountSurface();
      ctx.startSnapshotObserver?.();
      if (!sandboxed) ctx.startNested();
      rewriteAllDomCssNodes();
      attachPageObserver();
      let initialEmitted = false;
      let initialFallbackTimer = 0;
      const emitInitialState = () => {
        if (initialEmitted) return;
        initialEmitted = true;
        if (initialFallbackTimer) {
          unlater(initialFallbackTimer);
          initialFallbackTimer = 0;
        }
        if (ctx.binding !== receivedBinding || typeof document === 'undefined' || !document?.documentElement) return;
        const state = { ...snapshot(), ...(hasInitialSafeArea ? { safeAreaReady: true } : {}) };
        ctx.publishedState = JSON.stringify(state);
        signal(BRIDGE_PAGE_TYPES.STATE, { state });
        ctx.publishNavigationState();
        ctx.flushNativeCalls();
        ctx.scheduleStatusSample();
        ctx.notifyPendingAuthRequired?.();
      };
      if (hasInitialSafeArea && !ctx.isPc && typeof requestAnimationFrame === 'function') {
        initialFallbackTimer = later(emitInitialState, RAF_SETTLE_FALLBACK_MS);
        initialFallbackTimer?.unref?.();
        requestAnimationFrame(() => {
          if (initialEmitted) return;
          requestAnimationFrame(emitInitialState);
        });
      } else {
        emitInitialState();
      }
      return;
    }
    if (ctx.binding && data.frameId === ctx.binding.frameId && data.token === ctx.binding.token && data.type === BRIDGE_HOST_TYPES.SAFE_AREA_UPDATE) {
      ctx.applyContainerSafeAreaUpdate(data);
      publish();
      ctx.publishNavigationState();
      ctx.scheduleStatusSample();
      return;
    }
    if (!ctx.binding || data.frameId !== ctx.binding.frameId || data.token !== ctx.binding.token ||
        data.type !== BRIDGE_HOST_TYPES.REQUEST || typeof data.id !== 'string') return;
    const received = ctx.binding;
    let reply;
    try {
      if (!Object.hasOwn(commands, data.cmd)) throw new Error('桥接指令不受支持');
      reply = { ok: true, result: await commands[data.cmd](data.payload ?? {}) };
    } catch (error) {
      reply = { ok: false, error: error.message };
    }
    if (received === ctx.binding) signal(BRIDGE_PAGE_TYPES.RESPONSE, { id: data.id, ...reply });
  });

  ctx.send = send;
  ctx.signal = signal;
  ctx.updatePage = updatePage;
}
