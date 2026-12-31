// @ts-check
import { BRIDGE_COMMANDS, BRIDGE_PAGE_TYPES } from '@miyoo/schema/bridge-messages';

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

export function hasTransparentBackground() {
  if (typeof getComputedStyle !== 'function') return false;
  if (isElementBgOpaque(document.documentElement)) return false;
  return !(document.body && isElementBgOpaque(document.body));
}

/** @param {any} ctx */
export function createPageFrameScheduler(ctx) {
  const {
    state, cleanURL, later, unlater, snapshot, signal,
    peekStyles, selection, anchors, nested, getNestedFrames,
    navigation, container, anchorReplay, snapshotMod,
  } = ctx;

  let pageFlushScheduled = false;
  let pageFlushRaf = 0;
  let pageDirty = false;
  let dirtyForceAnchors = false;
  let stateDirtyOnly = false;
  /** @type {any} */ let publishFallbackTimer = 0;

  function flushScheduledFrame() {
    if (!pageFlushScheduled) return;
    pageFlushScheduled = false;
    if (publishFallbackTimer) { unlater(publishFallbackTimer); publishFallbackTimer = 0; }
    if (pageFlushRaf && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(pageFlushRaf);
    pageFlushRaf = 0;
    const runFullPage = pageDirty;
    const forceAnchors = dirtyForceAnchors;
    const runState = stateDirtyOnly || runFullPage;
    pageDirty = dirtyForceAnchors = stateDirtyOnly = false;
    if (!state.binding || typeof document === 'undefined' || !document?.documentElement) return;
    if (runFullPage) {
      const styles = peekStyles();
      if (styles?.hasStyleEntries?.()) styles.reconcileStyles?.();
      selection.renderOverlay?.({ skipScheduleAnchors: typeof anchors.flushAnchors === 'function' });
      styles?.repositionSharedOutlines?.();
      if (typeof anchors.flushAnchors === 'function') anchors.flushAnchors(forceAnchors);
      else if (forceAnchors) anchors.scheduleAnchors?.(true);
      if (typeof anchors.flushLinkAnchors === 'function') anchors.flushLinkAnchors();
      else anchors.refreshLinkAnchors?.();
      for (const record of getNestedFrames().values()) {
        nested.nestedPost?.(record, BRIDGE_COMMANDS.CANVAS_METRICS, {
          active: state.canvasInteractive,
          metrics: nested.nestedMetrics?.(record),
        });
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

  function updatePage() {
    if (!state.binding) return;
    const nextRoute = cleanURL();
    if (state.lastRoute !== nextRoute) {
      anchorReplay.recordRouteTransition?.(state.lastRoute, nextRoute);
      state.lastRoute = nextRoute;
      snapshotMod.markSnapshotDirty?.('route');
      const styles = peekStyles();
      if (styles?.hasStyleEntries?.()) styles.reconcileStyles?.();
      dirtyForceAnchors = true;
    }
    pageDirty = true;
    ensureFrameScheduled();
  }

  function cancelScheduledFrame() {
    if (publishFallbackTimer) { unlater(publishFallbackTimer); publishFallbackTimer = 0; }
    if (pageFlushRaf && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(pageFlushRaf);
    pageFlushRaf = 0;
    pageFlushScheduled = pageDirty = dirtyForceAnchors = stateDirtyOnly = false;
  }

  return { publish, updatePage, cancelScheduledFrame };
}

/** @param {any} ctx */
export function createBridgeDomObserver(ctx) {
  const {
    state, sandboxed, rewriteEnabled, miyooOverlaySelector,
    container, peekMeasure, nested, anchors, snapshotMod, updatePage,
  } = ctx;

  function rewriteAllDomCssNodes() {
    if (typeof container.rewriteAllDomCssNodes === 'function') container.rewriteAllDomCssNodes();
    else if (!state.isPc && rewriteEnabled && container.rewriteDomCssNode) {
      document.querySelectorAll?.('style, [style]')?.forEach?.(container.rewriteDomCssNode);
    }
  }

  /** @param {any} node */
  const isOverlayMutationTarget = node =>
    Boolean(miyooOverlaySelector && (node?.nodeType === 1 ? node : node?.parentElement)?.closest?.(miyooOverlaySelector));

  /** @type {Set<any>} */
  const fallbackPendingRewrites = new Set();
  let fallbackRewriteQueued = false;

  /** @param {any} node */
  function enqueueNodeRewrite(node) {
    if (!node) return;
    if (typeof container.queueRewriteDomCssNode === 'function') {
      container.queueRewriteDomCssNode(node);
      return;
    }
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
    const measure = peekMeasure();
    if (!measure?.invalidateLayoutSizeCache) return;
    for (const m of mutations) {
      if (isOverlayMutationTarget(m.target)) continue;
      if (m.type === 'attributes' && (!m.attributeName || m.attributeName === 'class' || m.attributeName === 'style')) {
        if (state.editTarget && (m.target === state.editTarget || /** @type {any} */ (m.target)?.contains?.(state.editTarget))) {
          measure.invalidateLayoutSizeCache();
          return;
        }
      } else if (
        (m.type === 'childList' && (/** @type {any} */ (m.target)?.localName === 'style' || /** @type {any} */ (m.target)?.localName === 'head'))
        || (m.type === 'characterData' && m.target?.parentElement?.localName === 'style')
      ) {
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
      if (m.type === 'characterData') {
        if (m.target?.parentElement?.localName === 'style') return true;
        continue;
      }
      if (m.type === 'attributes' && (!m.attributeName || RELEVANT_ATTR_SET.has(m.attributeName))) return true;
    }
    return false;
  }

  /** @type {MutationObserver | undefined} */
  let pageObserver;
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
    pageObserver.observe(document.documentElement, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: RELEVANT_ATTRS,
      characterData: false,
    });
    pageObserverAttached = true;
  }

  return { rewriteAllDomCssNodes, attachPageObserver };
}
