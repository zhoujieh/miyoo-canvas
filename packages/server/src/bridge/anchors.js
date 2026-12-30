// @ts-check
import { BRIDGE_COMMANDS, BRIDGE_PAGE_TYPES } from '@miyoo/schema/bridge-messages';
import { normalizeAnchorRouteKey, normalizeElementAnchor, sanitizeAnchorRoute } from '@miyoo/schema/element-anchor';
import {
  buildSafeSelector,
  compactSemanticClasses,
  extractFrameworkSourceHint,
} from './anchor-fingerprint.js';
import { createLinkAnchorsController } from './link-anchors.js';

/**
 * @param {import('./bridge-env.d.ts').BridgeEnv} env
 * @param {import('./bridge-env.d.ts').BridgeState} state
 * @param {Record<string, any>} [deps]
 */
export function createAnchorsModule(env, state, deps = {}) {
  const { miyooOverlaySelector, sandboxed, cleanURL, boardId, serviceId, entryRoute, stackDepth, identityId, mockId } = env;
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
  let anchorFrame = 0, anchorSignature = '';
  /** @type {ResizeObserver | null} */
  let anchorResizeObserver = null;
  /** @type {any} */
  let anchorMutationTimer = 0;
  /** @type {any} */
  let anchorSettleTimer = 0;
  let anchorEventsAttached = false;

  /** @param {Element} el */
  function selector(el) {
    return buildSafeSelector(el, find) || 'body';
  }
  /** @param {Element | null | undefined} el */
  const textOf = el => (el?.getAttribute?.('aria-label') || el?.textContent || '').trim().replace(/\s+/g, ' ').slice(0, 160);
  /** @param {string | null | undefined} rawTestId */
  function isUniqueTestId(rawTestId) {
    if (!rawTestId || typeof document?.querySelectorAll !== 'function') return false;
    try {
      const escaped = typeof CSS !== 'undefined' && typeof CSS.escape === 'function'
        ? CSS.escape(rawTestId)
        : String(rawTestId).replace(/([^\w-])/g, '\\$1');
      return document.querySelectorAll(`[data-testid="${escaped}"]`).length === 1;
    } catch {
      return false;
    }
  }

  /** @param {Element} el */
  function locator(el) {
    const rawTestId = el?.getAttribute?.('data-testid')?.trim() || null;
    const testId = rawTestId && isUniqueTestId(rawTestId) ? rawTestId : null;
    const role = el?.getAttribute?.('role')?.trim() || null;
    return {
      css: selector(el),
      tag: el?.tagName || String(el?.localName || '').toUpperCase(),
      text: textOf(el),
      ...(testId ? { testId } : {}),
      ...(role ? { role } : {}),
    };
  }
  /** @param {any} l */
  function resolve(l) {
    if (!l) return null;
    /** @type {Element[]} */
    let cssHits = [];
    if (l.css && typeof document?.querySelectorAll === 'function') {
      try { cssHits = [...document.querySelectorAll(l.css)]; } catch { cssHits = []; }
    }
    if (!cssHits.length && l.css && typeof document?.querySelector === 'function') {
      try { const single = document.querySelector(l.css); if (single) cssHits = [single]; } catch { /* 非法选择器降级跳过 */ }
    }
    const tagPool = l.tag ? cssHits.filter(x => !x?.tagName || x.tagName === l.tag) : cssHits;
    const visCss = tagPool.filter(visible);
    if (l.text) {
      const exactCss = visCss.filter(x => textOf(x) === l.text);
      if (exactCss.length === 1) return exactCss[0];
      if (l.tag && typeof document?.getElementsByTagName === 'function') {
        const allVis = [...document.getElementsByTagName(l.tag)].filter(x => visible(x) && textOf(x) === l.text);
        if (allVis.length === 1) return allVis[0];
      }
      return null;
    }
    return visCss.length === 1 ? visCss[0] : null;
  }
  /** @param {Element | null | undefined} el */
  function visible(el) {
    if (!el?.isConnected || el.closest('[hidden],[inert],[aria-hidden="true"]')) return false;
    const r = el.getBoundingClientRect(), s = getComputedStyle(el);
    return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none';
  }
  /** @param {CSSStyleDeclaration | null | undefined} style */
  function establishesFixedContainingBlock(style) {
    if (!style) return false;
    if (style.transform && style.transform !== 'none') return true;
    if (style.translate && style.translate !== 'none') return true;
    if (style.rotate && style.rotate !== 'none') return true;
    if (style.scale && style.scale !== 'none') return true;
    if (style.perspective && style.perspective !== 'none') return true;
    if (style.filter && style.filter !== 'none') return true;
    if (style.backdropFilter && style.backdropFilter !== 'none') return true;
    if (style.contain && /\b(paint|layout|strict|content)\b/.test(style.contain)) return true;
    if (style.willChange && /\b(transform|perspective|filter|backdrop-filter)\b/.test(style.willChange)) return true;
    return false;
  }
  /**
   * @param {Element | null} el
   * @param {(p: Element, overflowX: boolean, overflowY: boolean) => boolean | void} visitor
   */
  function forEachClippingAncestor(el, visitor) {
    if (!el) return true;
    let waitingForFixedContainer = getComputedStyle(el)?.position === 'fixed';
    for (let p = el.parentElement; p; p = p.parentElement) {
      if (p === document.body || p === document.documentElement) continue;
      const s = getComputedStyle(p);
      if (waitingForFixedContainer) {
        if (!establishesFixedContainingBlock(s)) continue;
        waitingForFixedContainer = s?.position === 'fixed';
      } else if (s?.position === 'fixed') {
        waitingForFixedContainer = true;
      }
      const overflowX = /(auto|scroll|hidden|clip)/.test(s?.overflowX || '');
      const overflowY = /(auto|scroll|hidden|clip)/.test(s?.overflowY || '');
      if (overflowX || overflowY) {
        if (visitor(p, overflowX, overflowY) === false) return false;
      }
      if (p.tagName === 'DIALOG' && /** @type {HTMLDialogElement} */ (p).open) break;
    }
    return true;
  }
  /**
   * @param {Element} el
   * @param {any} anchor
   */
  function point(el, anchor) {
    if (!visible(el)) return null;
    const r = el.getBoundingClientRect();
    const px = Number.isFinite(anchor?.x) ? anchor.x : 0.5;
    const py = Number.isFinite(anchor?.y) ? anchor.y : 0.5;
    const x = r.left + r.width * px, y = r.top + r.height * py;
    if (x < 0 || x > innerWidth || y < 0 || y > innerHeight) return null;
    const inside = forEachClippingAncestor(el, (p, overflowX, overflowY) => {
      const b = p.getBoundingClientRect();
      if (overflowY && (y < b.top || y > b.bottom)) return false;
      if (overflowX && (x < b.left || x > b.right)) return false;
      return true;
    });
    if (!inside) return null;
    if (typeof document?.querySelectorAll === 'function') {
      const modals = [...document.querySelectorAll('dialog[open],[aria-modal="true"]')].filter(m => (
        visible(m) && (m.tagName === 'DIALOG' ? Boolean(/** @type {HTMLDialogElement} */ (m).open) : m.getAttribute?.('aria-modal') === 'true')
      ));
      if (modals.length) {
        const topModal = modals[modals.length - 1];
        if (topModal !== el && !topModal.contains?.(el)) return null;
      }
    }
    const probeX = r.width > 1 ? Math.min(innerWidth - 0.5, Math.max(0.5, Math.min(r.right - 0.5, Math.max(r.left + 0.5, x)))) : x;
    const probeY = r.height > 1 ? Math.min(innerHeight - 0.5, Math.max(0.5, Math.min(r.bottom - 0.5, Math.max(r.top + 0.5, y)))) : y;
    const hit = document.elementsFromPoint(probeX, probeY).find(e => (
      e !== state.host
      && !state.host?.contains?.(e)
      && !e?.closest?.(miyooOverlaySelector)
    ));
    if (hit && hit !== el && !el.contains(hit) && !hit.contains(el)) {
      const isDecorativeChild = el.tagName === 'SVG' || getComputedStyle(el)?.pointerEvents === 'none';
      const sharedControl = isDecorativeChild
        ? el.closest?.('button,a,label,[role="button"],[role="searchbox"],[class*="input"],[class*="Input"]')
        : null;
      if (!sharedControl?.contains?.(hit)) return null;
    }
    return { x, y, r };
  }
  /** @param {Element} el */
  function scrollState(el) {
    const out = [];
    for (let p = el?.parentElement; p; p = p.parentElement) {
      if (p.scrollHeight > p.clientHeight + 2 || p.scrollWidth > p.clientWidth + 2) {
        out.push({ target: locator(p), top: p.scrollTop || 0, left: p.scrollLeft || 0 });
      }
    }
    const winX = typeof window.scrollX === 'number' ? window.scrollX : 0;
    const winY = typeof window.scrollY === 'number' ? window.scrollY : 0;
    return { window: { x: winX, y: winY }, containers: out };
  }
  const overlaySelector = '[role="dialog"],[aria-modal="true"],dialog[open],[popover]:popover-open,[class*="modal"],[class*="Modal"],[class*="drawer"],[class*="Drawer"],[class*="popup"],[class*="Popup"],[class*="sheet"],[class*="Sheet"]';
  const overlays = () => [...document.querySelectorAll(overlaySelector)].filter(visible);
  state.trail = [];
  state.lastRoute = cleanURL();
  /** @param {any} el */
  const unsafe = el => Boolean(
    el?.closest?.('form')
    || el?.hasAttribute?.('form')
    || String(el?.type ?? '').toLowerCase() === 'submit'
    || /保存|提交|确认支付|删除|清空|发送|发放|下单|购买|充值|启用|停用|退出|登录/.test(textOf(el)),
  );
  document.addEventListener('click', e => {
    if (state.mode || state.restoring || state.probingNavigation || e.composedPath().includes(state.host) || !e.isTrusted) return;
    const rawTarget = /** @type {Element | null} */ (e.target);
    const el = rawTarget?.closest?.('button,a,summary,[role="button"],[role="tab"],[aria-controls],[aria-expanded],[aria-haspopup],[tabindex]') || rawTarget;
    if (!el || unsafe(el)) return;
    const before = new Set(overlays()), route = cleanURL(), target = locator(el);
    state.pendingClick = { target, route: sanitizeAnchorRoute(route), ts: Date.now() };
    const wasExpanded = el.getAttribute?.('aria-expanded');
    const roleAttr = el.getAttribute?.('role');
    const isSummary = el.tagName === 'SUMMARY';
    const hasPopup = el.hasAttribute?.('aria-haspopup') || el.hasAttribute?.('popovertarget');
    scheduleDisclosure(() => {
      const currentRoute = cleanURL();
      const opened = overlays().filter(x => !before.has(x));
      if (route !== currentRoute) {
        const openedOverlay = opened.length ? locator(opened[opened.length - 1]) : null;
        recordRouteTransition?.(sanitizeAnchorRoute(route), sanitizeAnchorRoute(currentRoute), {
          target,
          overlay: openedOverlay,
        });
        state.lastRoute = currentRoute;
        state.pendingClick = null;
        return;
      }
      state.pendingClick = null;
      if (opened.length) {
        const openedEl = opened[opened.length - 1];
        const kind = openedEl.matches?.('[popover]:popover-open') || hasPopup ? 'popover' : 'disclosure';
        pushTrailStep?.({
          kind,
          route: sanitizeAnchorRoute(currentRoute),
          target,
          overlay: locator(openedEl),
          replayable: true,
          ts: Date.now(),
        });
      } else if (roleAttr === 'tab' || el.hasAttribute?.('aria-selected')) {
        pushTrailStep?.({ kind: 'tab', route: sanitizeAnchorRoute(currentRoute), target, replayable: true, ts: Date.now() });
      } else if (isSummary || (wasExpanded !== null && el.getAttribute?.('aria-expanded') !== wasExpanded)) {
        pushTrailStep?.({ kind: 'accordion', route: sanitizeAnchorRoute(currentRoute), target, replayable: true, ts: Date.now() });
      } else if (hasPopup) {
        pushTrailStep?.({ kind: 'popover', route: sanitizeAnchorRoute(currentRoute), target, replayable: true, ts: Date.now() });
      }
    }, 180);
  }, true);

  /**
   * @param {Element} el
   * @param {number} x
   * @param {number} y
   * @param {{ includeSourceHint?: boolean, captureCrop?: boolean }} [options]
   */
  function context(el, x, y, { includeSourceHint = true, captureCrop = true } = {}) {
    const r = el.getBoundingClientRect();
    const open = overlays();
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
   * @param {() => void} callback
   * @param {number} delay
   */
  function scheduleDisclosure(callback, delay) {
    const action = ++state.disclosureAction;
    setTimeout(() => {
      if (action === state.disclosureAction) callback();
    }, delay);
  }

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

  const linkAnchors = createLinkAnchorsController(
    { miyooOverlaySelector, sandboxed, cleanURL },
    state,
    { signal, find, forEachClippingAncestor, getNestedFrames, nestedDocument, nestedPost },
  );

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
    if (hasLinkStructureChange) linkAnchors.invalidateLinkTextCache();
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

  /** @param {{ notes?: unknown[] }} payload */
  function syncAnchors({ notes: entries }) {
    state.notes = Array.isArray(entries) ? entries : [];
    for (const record of getNestedFrames().values()) nestedPost(record, BRIDGE_COMMANDS.SYNC_ANCHORS, { notes: nestedNotes(record) });
    attachAnchorDirtyObservers();
    scheduleAnchors(true);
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
    /** @type {Record<string, unknown>} */
    const points = Object.create(null);
    for (const { id, anchor } of state.notes) {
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

  return {
    visible,
    point,
    context,
    buildElementAnchorV2: context,
    isUnsafeReplayTarget: unsafe,
    focus,
    syncAnchors,
    scheduleAnchors,
    flushAnchors,
    notifyAnchorMutations,
    ...linkAnchors,
  };
}
