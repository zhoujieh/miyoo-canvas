// @ts-check
import { BRIDGE_COMMANDS, BRIDGE_PAGE_TYPES } from '@miyoo/schema/bridge-messages';
import {
  normalizeAnchorRouteKey,
  normalizeElementAnchor,
  sanitizeAnchorRoute,
} from '@miyoo/schema/element-anchor';
import {
  compactSemanticClasses,
  extractFrameworkSourceHint,
} from './anchor-fingerprint.js';
import { createAnchorLocatorHelpers } from './anchor-locator.js';
import {
  getVisibleOverlays,
  installDisclosureTrailTracker,
  isUnsafeReplayTarget,
} from './anchor-trail.js';
import { createLinkAnchorsController } from './link-anchors.js';

/**
 * @param {Element} el
 * @param {{ x: number, y: number, includeSourceHint?: boolean, captureCrop?: boolean }} hit
 * @param {{
 *   env: import('./bridge-env.d.ts').BridgeEnv,
 *   state: import('./bridge-env.d.ts').BridgeState,
 *   locator: (el: Element) => any,
 *   scrollState: (el: Element) => any,
 *   visible: (el: Element) => boolean,
 *   scheduleAsyncCropCapture?: (el: Element, cb: (crop: any) => void) => void,
 *   signal?: (type: string, detail?: Record<string, unknown>) => void,
 * }} ctx
 */
function buildAnchorContext(el, { x, y, includeSourceHint = true, captureCrop = true }, ctx) {
  const { env, state, locator, scrollState, visible, scheduleAsyncCropCapture, signal } = ctx;
  const { cleanURL, boardId, serviceId, entryRoute, stackDepth, identityId, mockId } = env;
  const r = el.getBoundingClientRect();
  const open = getVisibleOverlays(visible);
  const relX = r.width > 0 ? Math.min(1, Math.max(0, (x - r.left) / r.width)) : 0.5;
  const relY = r.height > 0 ? Math.min(1, Math.max(0, (y - r.top) / r.height)) : 0.5;
  const loc = locator(el);
  const { semanticClasses, utilityHints } = compactSemanticClasses(el);
  const siblings = [...(el.parentElement?.children ?? [])].filter(s => s.tagName === el.tagName);
  const nthOfType = siblings.length > 0 ? siblings.indexOf(el) + 1 : null;
  const sourceHint = includeSourceHint ? extractFrameworkSourceHint(el, { budgetMs: 0.5 }) : null;
  const cleanRoute = sanitizeAnchorRoute(cleanURL());
  const anchor = normalizeElementAnchor({
    version: 2,
    topology: {
      boardId: boardId || null,
      serviceId: serviceId || null,
      entryRoute: entryRoute || cleanRoute,
      route: cleanRoute,
      stackDepth: Number.isInteger(stackDepth) ? stackDepth : (state.hasStackParent ? 1 : 0),
      frames: [],
    },
    trail: Array.isArray(state.trail) ? state.trail.slice() : [],
    scroll: scrollState(el),
    overlay: open.length ? locator(open[open.length - 1]) : null,
    runtime: {
      identityId: identityId || null,
      mockId: mockId || null,
      theme: state.boardTheme || 'light',
      viewport: { w: typeof innerWidth === 'number' ? innerWidth : 0, h: typeof innerHeight === 'number' ? innerHeight : 0 },
    },
    element: {
      selector: loc.css,
      tag: loc.tag,
      text: loc.text,
      testId: loc.testId ?? null,
      ariaLabel: el.getAttribute?.('aria-label')?.trim() || null,
      role: loc.role ?? null,
      semanticClasses,
      utilityHints,
      ...(nthOfType ? { nthOfType } : {}),
      point: { x: relX, y: relY },
      bbox: { x: Math.round(r.left), y: Math.round(r.top), w: Math.round(r.width), h: Math.round(r.height) },
    },
    sourceHint,
    cropRef: null,
    route: cleanRoute,
    title: document.title,
    target: loc,
    x: relX,
    y: relY,
  });
  if (captureCrop && state.binding && typeof scheduleAsyncCropCapture === 'function') {
    scheduleAsyncCropCapture(el, (/** @type {any} */ crop) => {
      signal?.(BRIDGE_PAGE_TYPES.ANCHOR_CROP, { anchorId: anchor.anchorId, crop });
    });
  }
  return anchor;
}

/**
 * @param {{
 *   state: import('./bridge-env.d.ts').BridgeState,
 *   miyooOverlaySelector: string,
 *   invalidateLinkTextCache: () => void,
 *   scheduleAnchors: (force?: boolean) => void,
 * }} ctx
 */
function createAnchorObserverController({ state, miyooOverlaySelector, invalidateLinkTextCache, scheduleAnchors }) {
  /** @type {ResizeObserver | null} */
  let anchorResizeObserver = null;
  /** @type {any} */
  let anchorMutationTimer = 0;
  /** @type {any} */
  let anchorSettleTimer = 0;
  let anchorEventsAttached = false;

  function attachAnchorDirtyObservers() {
    if (!state.notes.length) {
      anchorResizeObserver?.disconnect();
      if (anchorMutationTimer) { clearTimeout(anchorMutationTimer); anchorMutationTimer = 0; }
      if (anchorSettleTimer) { clearTimeout(anchorSettleTimer); anchorSettleTimer = 0; }
      return;
    }
    if (!anchorEventsAttached) {
      anchorEventsAttached = true;
      const onDirty = () => { if (state.notes.length) scheduleAnchors(); };
      window.addEventListener('scroll', onDirty, { capture: true, passive: true });
      window.addEventListener('resize', onDirty, { passive: true });
      window.addEventListener('hashchange', onDirty, { passive: true });
      window.addEventListener('popstate', onDirty, { passive: true });
      window.addEventListener('transitionend', onDirty, { capture: true, passive: true });
      window.addEventListener('animationend', onDirty, { capture: true, passive: true });
    }
    if (typeof ResizeObserver !== 'undefined') {
      anchorResizeObserver ??= new ResizeObserver(() => {
        if (state.notes.length) scheduleAnchors();
      });
      anchorResizeObserver.disconnect();
      if (document.documentElement) anchorResizeObserver.observe(document.documentElement);
      if (document.body) anchorResizeObserver.observe(document.body);
    }
  }

  /** @param {MutationRecord[]} mutations */
  function notifyAnchorMutations(mutations) {
    if (!Array.isArray(mutations) || !mutations.length) return;
    let hasBusinessMutation = false;
    let hasLinkStructureChange = false;
    let hasOverlayToggle = false;
    for (const m of mutations) {
      const targetEl = /** @type {any} */ (/** @type {any} */ (m.target)?.nodeType === 1 ? m.target : m.target?.parentElement);
      if (miyooOverlaySelector && targetEl?.closest?.(miyooOverlaySelector)) continue;
      hasBusinessMutation = true;
      if (m.type === 'childList' || m.type === 'characterData') {
        hasLinkStructureChange = true;
      } else if (m.type === 'attributes') {
        if (m.attributeName === 'hidden' || m.attributeName === 'open' || m.attributeName === 'aria-hidden' || m.attributeName === 'class') {
          hasLinkStructureChange = true;
        }
        if (m.attributeName === 'open' || m.attributeName === 'aria-hidden' || /** @type {any} */ (m.target)?.tagName === 'DIALOG') {
          hasOverlayToggle = true;
        }
      }
    }
    if (hasLinkStructureChange) invalidateLinkTextCache();
    if (!hasBusinessMutation || !state.notes.length) return;
    if (!anchorMutationTimer) {
      anchorMutationTimer = setTimeout(() => {
        anchorMutationTimer = 0;
        if (state.notes.length) scheduleAnchors();
      }, 120);
    }
    if (hasOverlayToggle) {
      if (anchorSettleTimer) clearTimeout(anchorSettleTimer);
      anchorSettleTimer = setTimeout(() => {
        anchorSettleTimer = 0;
        if (state.notes.length) scheduleAnchors();
      }, 340);
    }
  }

  return { attachAnchorDirtyObservers, notifyAnchorMutations };
}

/**
 * @param {any[]} notes
 * @param {string} route
 * @param {any} helpers
 */
function computeAnchorPointsMap(notes, route, helpers) {
  const { getNestedFrames, find, visible, nestedPoint, resolve, resolveByFingerprint, point } = helpers;
  /** @type {Record<string, unknown>} */
  const points = Object.create(null);
  for (const { id, anchor } of notes) {
    const anchorRoute = normalizeAnchorRouteKey(anchor?.topology?.route ?? anchor?.route ?? '');
    if (anchorRoute && anchorRoute !== route) continue;
    const frames = anchor?.topology?.frames?.length ? anchor.topology.frames : (anchor?.frames ?? []);
    if (frames.length) {
      const record = getNestedFrames().get(find(frames[0].selector));
      const local = record?.points?.[id];
      if (local === null || (record && !visible(record.frame))) points[id] = null;
      else if (local) {
        const screen = nestedPoint(record, local);
        const hit = screen ? document.elementFromPoint(screen.x, screen.y) : null;
        points[id] = hit === record.frame ? screen : null;
      }
      continue;
    }
    const legacyTarget = anchor?.target ?? (anchor?.element ? { css: anchor.element.selector, tag: anchor.element.tag, text: anchor.element.text } : null);
    const el = resolve(legacyTarget) ?? resolveByFingerprint?.(anchor, { allowHidden: false }) ?? null;
    if (!el) {
      const hasDeepDisclosure = Boolean(anchor?.overlay || anchor?.trail?.some((/** @type {any} */ step) => step?.replayable === true));
      if (hasDeepDisclosure) points[id] = null;
      continue;
    }
    const ptAnchor = anchor?.element?.point ?? anchor;
    const visiblePoint = point(el, ptAnchor);
    points[id] = visiblePoint ? { x: visiblePoint.x, y: visiblePoint.y, width: innerWidth, height: innerHeight } : null;
  }
  return points;
}

/**
 * @param {import('./bridge-env.d.ts').BridgeEnv} env
 * @param {import('./bridge-env.d.ts').BridgeState} state
 * @param {Record<string, any>} [deps]
 */
export function createAnchorsModule(env, state, deps = {}) {
  const { miyooOverlaySelector, sandboxed, cleanURL } = env;
  const {
    signal,
    find,
    getNestedFrames,
    nestedDocument,
    nestedNotes,
    nestedPoint,
    nestedPost,
    pushTrailStep,
    recordRouteTransition,
    resolveByFingerprint,
    restoreAnchorV2,
    scheduleAsyncCropCapture,
  } = deps;

  let anchorFrame = 0;
  let anchorSignature = '';

  const locHelpers = createAnchorLocatorHelpers({ find, state, miyooOverlaySelector });
  const { locator, resolve, visible, forEachClippingAncestor, point, scrollState } = locHelpers;

  installDisclosureTrailTracker({
    cleanURL,
    state,
    locator,
    visible,
    pushTrailStep,
    recordRouteTransition,
  });

  const linkAnchors = createLinkAnchorsController(
    { miyooOverlaySelector, sandboxed, cleanURL },
    state,
    { signal, find, forEachClippingAncestor, getNestedFrames, nestedDocument, nestedPost },
  );

  /**
   * @param {Element} el
   * @param {number} x
   * @param {number} y
   * @param {{ includeSourceHint?: boolean, captureCrop?: boolean }} [options]
   */
  const context = (el, x, y, options = {}) => buildAnchorContext(
    el,
    { x, y, ...options },
    { env, state, locator, scrollState, visible, scheduleAsyncCropCapture, signal },
  );

  /**
   * @param {any} note
   * @param {number} [request]
   */
  async function focus(note, request) {
    const rawAnchor = note?.anchor ?? note?.['x-anchor'] ?? null;
    const isPublic = note?.['x-trust-domain'] === 'public' || rawAnchor?.['x-trust-domain'] === 'public';
    return restoreAnchorV2({
      anchor: rawAnchor,
      note,
      request: request ?? Date.now(),
      trustDomain: isPublic ? 'public' : 'local',
    });
  }

  function flushAnchors(force = false) {
    if (force) anchorSignature = '';
    if (anchorFrame) {
      if (typeof cancelAnimationFrame === 'function') cancelAnimationFrame(anchorFrame);
      anchorFrame = 0;
    }
    if (!state.binding || (!state.notes.length && !anchorSignature)) return;
    const rawRoute = cleanURL();
    const route = normalizeAnchorRouteKey(rawRoute);
    const points = computeAnchorPointsMap(state.notes, route, {
      getNestedFrames, find, visible, nestedPoint, resolve, resolveByFingerprint, point,
    });
    const signature = `${route}::${JSON.stringify(points)}`;
    if (signature !== anchorSignature) {
      anchorSignature = signature;
      signal(BRIDGE_PAGE_TYPES.ANCHOR_POINTS, { points, route: rawRoute });
    }
  }

  function scheduleAnchors(force = false) {
    if (force) anchorSignature = '';
    if (!state.binding || anchorFrame || (!state.notes.length && !anchorSignature)) return;
    anchorFrame = requestAnimationFrame(() => {
      anchorFrame = 0;
      flushAnchors();
    });
  }

  const observers = createAnchorObserverController({
    state,
    miyooOverlaySelector,
    invalidateLinkTextCache: linkAnchors.invalidateLinkTextCache,
    scheduleAnchors,
  });

  /** @param {{ notes?: unknown[] }} payload */
  function syncAnchors({ notes: entries }) {
    state.notes = Array.isArray(entries) ? entries : [];
    for (const record of getNestedFrames().values()) {
      nestedPost(record, BRIDGE_COMMANDS.SYNC_ANCHORS, { notes: nestedNotes(record) });
    }
    observers.attachAnchorDirtyObservers();
    scheduleAnchors(true);
  }

  return {
    visible,
    point,
    context,
    buildElementAnchorV2: context,
    isUnsafeReplayTarget,
    focus,
    syncAnchors,
    scheduleAnchors,
    flushAnchors,
    notifyAnchorMutations: observers.notifyAnchorMutations,
    ...linkAnchors,
  };
}
