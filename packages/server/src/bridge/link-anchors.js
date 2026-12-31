// @ts-check
import { BRIDGE_CHANNEL, BRIDGE_COMMANDS, BRIDGE_PAGE_TYPES } from '@miyoo/schema/bridge-messages';

const INTERACTIVE_ANCHOR_SELECTOR = 'button,a,[role="button"],[role="tab"],[role="menuitem"],[role="link"],input,select,textarea,[tabindex]';

/** @param {number} value */
const roundCoord = value => Math.round(value * 100) / 100;
/** @param {unknown} value */
const normAnchorText = value => String(value ?? '').trim().replace(/\s+/g, ' ');

/** @param {Element} el */
function readElementAnchorTexts(el) {
  const aria = normAnchorText(el.getAttribute?.('aria-label'));
  const inputEl = /** @type {HTMLInputElement} */ (el);
  const text = el.tagName === 'INPUT' && /^(button|submit|reset)$/i.test(inputEl.type)
    ? normAnchorText(inputEl.value)
    : normAnchorText(el.textContent);
  return { aria, text };
}

/** @param {unknown} sel */
function parseNestedLinkSelector(sel) {
  if (typeof sel !== 'string' || !sel.startsWith('miyoo-frame:')) return null;
  try {
    const parsed = JSON.parse(sel.slice('miyoo-frame:'.length));
    if (Array.isArray(parsed) && parsed.length === 2 && typeof parsed[0] === 'string' && typeof parsed[1] === 'string') {
      return { frameSelector: parsed[0], innerSelector: parsed[1] };
    }
  } catch { /* 非法嵌套帧选择器 JSON 降级为不匹配 */ }
  return null;
}

/** @param {Element | null | undefined} el */
function isLinkTargetVisible(el) {
  if (!el?.isConnected) return false;
  for (let /** @type {Element | null} */ node = el; node && node.nodeType === 1; node = node.parentElement) {
    if (node.hasAttribute('hidden') || node.hasAttribute('inert') || node.getAttribute('aria-hidden') === 'true') return false;
    if (node.tagName === 'DETAILS' && !(/** @type {HTMLDetailsElement} */ (node).open) && !el.closest('summary')) return false;
    const cs = getComputedStyle(node);
    if (cs.display === 'none' || cs.visibility === 'hidden' || Number.parseFloat(cs.opacity) === 0) return false;
  }
  const r = el.getBoundingClientRect();
  return r.width > 0 && r.height > 0;
}

/**
 * @param {{ left: number, top: number, right: number, bottom: number }} rect
 * @param {Element} referenceEl
 * @param {(el: Element | null, visitor: (p: Element, ox: boolean, oy: boolean) => boolean | void) => boolean} forEachClippingAncestor
 */
function clipRectToAncestors(rect, referenceEl, forEachClippingAncestor) {
  let left = Math.max(rect.left, 0);
  let top = Math.max(rect.top, 0);
  let right = Math.min(rect.right, innerWidth);
  let bottom = Math.min(rect.bottom, innerHeight);
  forEachClippingAncestor(referenceEl, (p, overflowX, overflowY) => {
    const b = p.getBoundingClientRect();
    if (overflowX) { left = Math.max(left, b.left); right = Math.min(right, b.right); }
    if (overflowY) { top = Math.max(top, b.top); bottom = Math.min(bottom, b.bottom); }
    return right > left && bottom > top;
  });
  if (right <= left || bottom <= top) return null;
  return { x: roundCoord(left), y: roundCoord(top), w: roundCoord(right - left), h: roundCoord(bottom - top) };
}

/**
 * @param {string} rawText
 * @param {{
 *   cache: Map<string, { el: Element | null, rev: number }>,
 *   rev: number,
 *   miyooOverlaySelector: string,
 * }} ctx
 */
function resolveLinkByTextCached(rawText, { cache, rev, miyooOverlaySelector }) {
  const target = normAnchorText(rawText);
  if (!target) return null;
  const cached = cache.get(target);
  if (cached && cached.rev === rev) {
    if (!cached.el) return null;
    if (cached.el.isConnected) {
      const cur = readElementAnchorTexts(cached.el);
      if (cur.aria === target || cur.text === target) return cached.el;
    }
  }
  /**
   * @param {string} key
   * @param {Element | null} el
   */
  const remember = (key, el) => {
    if (cache.size >= 128) {
      const oldest = cache.keys().next().value;
      if (oldest !== undefined) cache.delete(oldest);
    }
    cache.set(key, { el, rev });
    return el;
  };
  /** @type {Element[]} */
  const matches = [];
  for (const el of document.querySelectorAll('*')) {
    if (el === document.documentElement || el === document.body) continue;
    if (el.closest(miyooOverlaySelector + ',script,style,noscript,template,svg')) continue;
    const { aria, text } = readElementAnchorTexts(el);
    if (aria === target || text === target) matches.push(el);
  }
  if (!matches.length) return remember(target, null);
  /**
   * @param {Element} el
   * @param {boolean} onlyInteractive
   */
  const hasChildMatch = (el, onlyInteractive) => matches.some(other =>
    other !== el && el.contains(other) && (!onlyInteractive || other.matches(INTERACTIVE_ANCHOR_SELECTOR)));
  matches.sort((a, b) => {
    const visDiff = Number(isLinkTargetVisible(b)) - Number(isLinkTargetVisible(a));
    if (visDiff) return visDiff;
    const intLeafA = a.matches(INTERACTIVE_ANCHOR_SELECTOR) && !hasChildMatch(a, true) ? 0 : 1;
    const intLeafB = b.matches(INTERACTIVE_ANCHOR_SELECTOR) && !hasChildMatch(b, true) ? 0 : 1;
    if (intLeafA !== intLeafB) return intLeafA - intLeafB;
    const leafDiff = (hasChildMatch(a, false) ? 1 : 0) - (hasChildMatch(b, false) ? 1 : 0);
    if (leafDiff) return leafDiff;
    const ra = a.getBoundingClientRect();
    const rb = b.getBoundingClientRect();
    return (ra.width * ra.height) - (rb.width * rb.height);
  });
  return remember(target, matches[0]);
}

/**
 * @param {{ x?: number, y?: number } | null | undefined} pt
 * @param {string} miyooOverlaySelector
 */
function resolveLinkByPoint(pt, miyooOverlaySelector) {
  if (!pt || !Number.isFinite(pt.x) || !Number.isFinite(pt.y)) return null;
  const xRatio = /** @type {number} */ (pt.x);
  const yRatio = /** @type {number} */ (pt.y);
  if (xRatio < 0 || xRatio > 1 || yRatio < 0 || yRatio > 1) return null;
  const px = Math.min(Math.max(xRatio * innerWidth, 0), Math.max(0, innerWidth - 0.5));
  const py = Math.min(Math.max(yRatio * innerHeight, 0), Math.max(0, innerHeight - 0.5));
  const vpArea = innerWidth * innerHeight || 1;
  for (const hit of document.elementsFromPoint(px, py)) {
    if (!hit || hit === document.documentElement || hit === document.body || hit.closest(miyooOverlaySelector)) continue;
    const interactive = hit.closest(INTERACTIVE_ANCHOR_SELECTOR);
    const candidate = interactive && interactive !== document.body && interactive !== document.documentElement ? interactive : hit;
    const r = candidate.getBoundingClientRect();
    if (r.width > 0 && r.height > 0 && (r.width * r.height) / vpArea < 0.85) return candidate;
  }
  return null;
}

/**
 * @param {any} entry
 * @param {{ w: number, h: number }} viewport
 * @param {{
 *   anchorRouteMatches: (expected: unknown) => boolean,
 *   find: (sel: string) => Element | null,
 *   getNestedFrames: () => Map<Element, any>,
 *   nestedDocument: (record: any) => Document | null,
 *   forEachClippingAncestor: any,
 *   resolveLinkElement: (anchor: any) => Element | null,
 * }} ctx
 */
function measureSingleLinkAnchor(entry, viewport, ctx) {
  const { anchorRouteMatches, find, getNestedFrames, nestedDocument, forEachClippingAncestor, resolveLinkElement } = ctx;
  const id = entry?.id;
  const anchor = entry?.anchor;
  if (typeof id !== 'string' || !anchor || typeof anchor !== 'object' || !anchorRouteMatches(anchor.route)) {
    return { status: 'not-found', rect: null, viewport };
  }
  const sel = typeof anchor.selector === 'string' ? anchor.selector.trim() : '';
  const nested = parseNestedLinkSelector(sel);
  if (nested) {
    const frame = /** @type {HTMLIFrameElement | null} */ (find(nested.frameSelector));
    const record = frame && getNestedFrames().get(frame);
    if (!frame || !record || !nestedDocument(record)) return { status: 'not-found', rect: null, viewport };
    if (!isLinkTargetVisible(frame)) return { status: 'hidden', rect: null, viewport };
    const inner = record.linkAnchors?.[id];
    if (!inner) return { status: 'not-found', rect: null, viewport };
    if (inner.status !== 'resolved' || !inner.rect) return { status: inner.status ?? 'not-found', rect: null, viewport };
    const fr = frame.getBoundingClientRect();
    const sx = frame.offsetWidth ? fr.width / frame.offsetWidth : 1;
    const sy = frame.offsetHeight ? fr.height / frame.offsetHeight : 1;
    const ox = fr.left + frame.clientLeft * sx + inner.rect.x * sx;
    const oy = fr.top + frame.clientTop * sy + inner.rect.y * sy;
    const clipped = clipRectToAncestors(
      { left: ox, top: oy, right: ox + inner.rect.w * sx, bottom: oy + inner.rect.h * sy },
      frame,
      forEachClippingAncestor,
    );
    return clipped ? { status: 'resolved', rect: clipped, viewport } : { status: 'offscreen', rect: null, viewport };
  }
  const el = resolveLinkElement(anchor);
  if (!el) return { status: 'not-found', rect: null, viewport };
  if (!isLinkTargetVisible(el)) return { status: 'hidden', rect: null, viewport };
  const clipped = clipRectToAncestors(el.getBoundingClientRect(), el, forEachClippingAncestor);
  return clipped ? { status: 'resolved', rect: clipped, viewport } : { status: 'offscreen', rect: null, viewport };
}

/**
 * @param {EventTarget | null} target
 * @param {any[]} entries
 * @param {(anchor: any) => Element | null} resolveLinkElement
 */
function matchLinkAnchorFromEntries(target, entries, resolveLinkElement) {
  if (!(target instanceof Element) || !entries.length) return null;
  /** @type {Array<{ id: string, el: Element }>} */
  const matches = [];
  for (const entry of entries) {
    if (typeof entry?.id !== 'string') continue;
    const el = resolveLinkElement(entry.anchor);
    if (el && isLinkTargetVisible(el) && (el === target || el.contains(target))) matches.push({ id: entry.id, el });
  }
  if (!matches.length) return null;
  if (matches.length === 1) return matches[0];
  matches.sort((a, b) => {
    if (a.el !== b.el) {
      if (b.el.contains(a.el)) return -1;
      if (a.el.contains(b.el)) return 1;
    }
    const ra = a.el.getBoundingClientRect();
    const rb = b.el.getBoundingClientRect();
    return (ra.width * ra.height) - (rb.width * rb.height);
  });
  return matches[0];
}

/**
 * @param {MessageEvent} event
 * @param {any} ctx
 */
function handleNestedLinkMessage(event, ctx) {
  const { state, sandboxed, getNestedFrames, nestedDocument, nestedPost, getEntries, nestedLinkAnchors, scheduleLinkAnchors } = ctx;
  if (!state.binding || sandboxed || event.origin !== window.origin) return;
  const data = event.data;
  if (data?.channel !== BRIDGE_CHANNEL) return;
  const record = [...getNestedFrames().values()].find(item => event.source === item.frame.contentWindow);
  if (!record) return;
  const hasEntries = () => getEntries().length > 0;
  if (data.type === BRIDGE_PAGE_TYPES.PAGEHIDE) {
    record.linkAnchors = {};
    record.linkToken = undefined;
    if (hasEntries()) scheduleLinkAnchors();
    return;
  }
  if (!nestedDocument(record) || !record.connected || data.frameId !== record.frameId || data.token !== record.token) return;
  if (data.type === BRIDGE_PAGE_TYPES.STATE) {
    if (record.linkToken !== record.token) {
      record.linkToken = record.token;
      if (hasEntries()) nestedPost(record, BRIDGE_COMMANDS.SYNC_LINK_ANCHORS, { anchors: nestedLinkAnchors(record) });
    }
    if (hasEntries()) scheduleLinkAnchors();
  } else if (data.type === BRIDGE_PAGE_TYPES.LINK_ANCHORS) {
    record.linkAnchors = data.anchors && typeof data.anchors === 'object' ? data.anchors : {};
    if (hasEntries()) scheduleLinkAnchors();
  }
}

/**
 * @param {{ miyooOverlaySelector: string, sandboxed: boolean, cleanURL: () => string }} env
 * @param {{ binding?: { frameId: string, token: string } }} state
 * @param {{
 *   signal: (type: string, detail?: Record<string, unknown>) => void,
 *   find: (selector: string) => Element | null,
 *   forEachClippingAncestor: (el: Element | null, visitor: (p: Element, overflowX: boolean, overflowY: boolean) => boolean | void) => boolean,
 *   getNestedFrames: () => Map<Element, any>,
 *   nestedDocument: (record: any) => Document | null,
 *   nestedPost: (record: any, cmd: string, payload?: Record<string, unknown>) => void,
 * }} deps
 */
export function createLinkAnchorsController(env, state, deps) {
  const { miyooOverlaySelector, sandboxed, cleanURL } = env;
  const { signal, find, forEachClippingAncestor, getNestedFrames, nestedDocument, nestedPost } = deps;

  /** @type {any[]} */
  let linkAnchorEntries = [];
  let linkAnchorFrame = 0;
  let linkAnchorSignature = '';
  /** @type {ResizeObserver | undefined} */
  let linkResizeObserver;
  /** @type {Map<string, { el: Element | null, rev: number }>} */
  const textLookupCache = new Map();
  let textDomRevision = 0;

  function invalidateLinkTextCache() {
    textDomRevision += 1;
    textLookupCache.clear();
  }

  /** @param {unknown} expected */
  function anchorRouteMatches(expected) {
    if (typeof expected !== 'string' || !expected.trim()) return true;
    const target = expected.trim();
    const current = cleanURL();
    return current === target || (!/[?#]/.test(target) && location.pathname === target);
  }

  /** @param {any} anchor */
  function resolveLinkElement(anchor) {
    if (!anchor || typeof anchor !== 'object' || !anchorRouteMatches(anchor.route)) return null;
    const sel = typeof anchor.selector === 'string' ? anchor.selector.trim() : '';
    if (parseNestedLinkSelector(sel)) return null;
    if (sel) return find(sel);
    if (typeof anchor.text === 'string' && anchor.text.trim()) {
      return resolveLinkByTextCached(anchor.text, { cache: textLookupCache, rev: textDomRevision, miyooOverlaySelector });
    }
    return anchor.point ? resolveLinkByPoint(anchor.point, miyooOverlaySelector) : null;
  }

  /** @param {EventTarget | null} target */
  const findMatchingLinkAnchor = target => matchLinkAnchorFromEntries(target, linkAnchorEntries, resolveLinkElement);

  /** @param {any} record */
  function nestedLinkAnchors(record) {
    const out = [];
    for (const entry of linkAnchorEntries) {
      const parsed = parseNestedLinkSelector(entry?.anchor?.selector);
      if (parsed && find(parsed.frameSelector) === record.frame) {
        out.push({ id: entry.id, anchor: { ...entry.anchor, selector: parsed.innerSelector, route: undefined } });
      }
    }
    return out;
  }

  function flushLinkAnchors() {
    if (linkAnchorFrame) {
      if (typeof cancelAnimationFrame === 'function') cancelAnimationFrame(linkAnchorFrame);
      linkAnchorFrame = 0;
    }
    if (!state.binding || (!linkAnchorEntries.length && !linkAnchorSignature)) return;
    const viewport = { w: innerWidth, h: innerHeight };
    const measureCtx = { anchorRouteMatches, find, getNestedFrames, nestedDocument, forEachClippingAncestor, resolveLinkElement };
    /** @type {Record<string, unknown>} */
    const anchors = Object.create(null);
    for (const entry of linkAnchorEntries) {
      if (typeof entry?.id === 'string') anchors[entry.id] = measureSingleLinkAnchor(entry, viewport, measureCtx);
    }
    const signature = JSON.stringify(anchors);
    if (signature !== linkAnchorSignature) {
      linkAnchorSignature = signature;
      signal(BRIDGE_PAGE_TYPES.LINK_ANCHORS, { anchors });
    }
  }

  function scheduleLinkAnchors() {
    if (!state.binding || linkAnchorFrame || (!linkAnchorEntries.length && !linkAnchorSignature)) return;
    linkAnchorFrame = requestAnimationFrame(() => { linkAnchorFrame = 0; flushLinkAnchors(); });
  }

  /** @param {{ anchors?: unknown[] }} payload */
  function syncLinkAnchors({ anchors: entries }) {
    linkAnchorEntries = Array.isArray(entries) ? entries : [];
    invalidateLinkTextCache();
    for (const record of getNestedFrames().values()) {
      if (record.connected) nestedPost(record, BRIDGE_COMMANDS.SYNC_LINK_ANCHORS, { anchors: nestedLinkAnchors(record) });
    }
    if (typeof ResizeObserver !== 'undefined') {
      if (!linkAnchorEntries.length) linkResizeObserver?.disconnect();
      else {
        linkResizeObserver ??= new ResizeObserver(() => scheduleLinkAnchors());
        linkResizeObserver.disconnect();
        linkResizeObserver.observe(document.documentElement);
        if (document.body) linkResizeObserver.observe(document.body);
      }
    }
    scheduleLinkAnchors();
  }

  function clearLinkAnchors() {
    linkAnchorEntries = [];
    linkAnchorSignature = '';
    invalidateLinkTextCache();
    linkResizeObserver?.disconnect();
    if (linkAnchorFrame) { cancelAnimationFrame(linkAnchorFrame); linkAnchorFrame = 0; }
  }

  for (const name of ['transitionend', 'animationend']) {
    window.addEventListener(name, () => { if (linkAnchorEntries.length) scheduleLinkAnchors(); }, { capture: true, passive: true });
  }

  /** @param {MessageEvent} event */
  const receiveNestedLinkEvent = event => handleNestedLinkMessage(event, {
    state, sandboxed, getNestedFrames, nestedDocument, nestedPost,
    getEntries: () => linkAnchorEntries, nestedLinkAnchors, scheduleLinkAnchors,
  });

  return {
    findMatchingLinkAnchor,
    syncLinkAnchors,
    clearLinkAnchors,
    receiveNestedLinkEvent,
    invalidateLinkTextCache,
    flushLinkAnchors,
    refreshLinkAnchors: () => { if (linkAnchorEntries.length || linkAnchorSignature) scheduleLinkAnchors(); },
  };
}
