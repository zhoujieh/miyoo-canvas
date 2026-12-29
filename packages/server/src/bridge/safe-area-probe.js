// @ts-check
const MIN_PROBE_SAFE_TOP = 16;
const COLLISION_DEBOUNCE_MS = 180;
const MAX_PROBE_DELAY_MS = 600;
const COLLISION_TOP_MARGIN = 6;
const MIN_ZONE_BOTTOM = 12;
const MAX_CONTROL_HEIGHT = 88;
const MIN_ICON_SIZE = 12;
const MAX_ICON_SIZE = 56;
const TEXT_MIN_WIDTH = 4;
const TEXT_MIN_HEIGHT = 8;
const COLLISION_MIN_BOTTOM = 2;

const SKIP_TAGS = new Set([
  'script', 'style', 'meta', 'link', 'title', 'template', 'noscript', 'head',
  'defs', 'clippath', 'mask', 'lineargradient', 'radialgradient', 'pattern', 'filter', 'symbol',
]);
const MEDIA_TAGS = new Set(['img', 'video', 'canvas', 'picture', 'source']);
const INTERACTIVE_TAGS = new Set(['a', 'button', 'input', 'select', 'textarea']);

/** @param {CSSStyleDeclaration | null | undefined} cs */
function isHiddenByStyle(cs) {
  if (!cs) return false;
  if (cs.display === 'none' || cs.visibility === 'hidden') return true;
  if (cs.opacity !== '' && cs.opacity !== undefined) {
    const opacity = parseFloat(cs.opacity);
    if (Number.isFinite(opacity) && opacity <= 0) return true;
  }
  return false;
}

/**
 * @param {any} el
 * @param {(el: Element) => CSSStyleDeclaration | null} getStyle
 */
function isAncestorClickable(el, getStyle) {
  let node = el;
  for (let depth = 0; node && depth < 3; depth += 1) {
    const tag = String(node.localName || node.tagName || '').toLowerCase();
    const role = node.getAttribute?.('role');
    if (INTERACTIVE_TAGS.has(tag) || role === 'button' || role === 'link') return true;
    const tabindex = node.getAttribute?.('tabindex');
    if (
      typeof node.onclick === 'function' ||
      node.hasAttribute?.('onclick') ||
      (tabindex !== null && tabindex !== undefined && tabindex !== '-1')
    ) {
      return true;
    }
    const cs = getStyle(node);
    if (cs?.cursor === 'pointer' && cs?.pointerEvents !== 'none') return true;
    node = node.parentElement;
  }
  return false;
}

/**
 * 探测视口顶部安全区撞击带（0..max(12, safeTop - 6)）内是否存在可见文字或交互控件撞栏。
 * 纯背景色、背景图、全幅 hero 媒体以及已按 env(safe-area-inset-top) 避让的导航栏均不误报。
 * @param {Document | null | undefined} doc
 * @param {Window | null | undefined} win
 * @param {{ safeTop?: number, overlaySelector?: string }} [options]
 */
export function detectTopBarCollision(doc, win, { safeTop = 0, overlaySelector = '' } = {}) {
  if (!doc || !win || !(Number.isFinite(safeTop) && safeTop >= MIN_PROBE_SAFE_TOP)) return false;
  const root = doc.body || doc.documentElement;
  if (!root) return false;
  const vw = Number.isFinite(win.innerWidth) && win.innerWidth > 0 ? win.innerWidth : 0;
  const zoneBottom = Math.max(MIN_ZONE_BOTTOM, safeTop - COLLISION_TOP_MARGIN);
  /** @type {(el: Element) => CSSStyleDeclaration | null} */
  const getStyle = typeof win.getComputedStyle === 'function'
    ? el => win.getComputedStyle(el)
    : (typeof getComputedStyle === 'function' ? el => getComputedStyle(el) : () => null);

  /**
   * @param {DOMRect | DOMRectReadOnly | null | undefined} rect
   * @param {number} [minW]
   * @param {number} [minH]
   */
  function rectHitsZone(rect, minW = 0, minH = 0) {
    if (!rect) return false;
    if (!(rect.width >= minW && rect.height >= minH)) return false;
    if (!(rect.top < zoneBottom && rect.bottom > COLLISION_MIN_BOTTOM)) return false;
    if (vw > 0 && !(rect.right > 0 && rect.left < vw)) return false;
    return true;
  }

  /** @param {Node} textNode */
  function hasVisibleTextHit(textNode) {
    if (!textNode.nodeValue || !textNode.nodeValue.trim()) return false;
    if (!doc || typeof doc.createRange !== 'function') return false;
    let rects;
    try {
      const range = doc.createRange();
      range.selectNodeContents(textNode);
      rects = range.getClientRects?.();
    } catch {
      return false;
    }
    if (!rects) return false;
    for (let i = 0; i < rects.length; i += 1) {
      if (rectHitsZone(rects[i], TEXT_MIN_WIDTH, TEXT_MIN_HEIGHT)) return true;
    }
    return false;
  }

  /** @param {any} node @returns {boolean} */
  function walk(node) {
    if (!node) return false;
    if (node.nodeType === 3) return hasVisibleTextHit(node);
    if (node.nodeType !== 1) return false;

    const tag = String(node.localName || node.tagName || '').toLowerCase();
    if (SKIP_TAGS.has(tag)) return false;
    if (node.getAttribute?.('aria-hidden') === 'true') return false;
    if (overlaySelector) {
      try {
        if (node.matches?.(overlaySelector)) return false;
      } catch { /* 忽略异常选择器。 */ }
    }

    const cs = getStyle(node);
    if (isHiddenByStyle(cs)) return false;

    const rect = typeof node.getBoundingClientRect === 'function' ? node.getBoundingClientRect() : null;
    const clipsContent = cs && (
      cs.overflow === 'hidden' ||
      cs.overflow === 'clip' ||
      cs.overflowY === 'hidden' ||
      cs.overflowY === 'clip'
    );
    if (clipsContent && rect && (rect.width <= 0 || rect.height <= 0 || rect.bottom <= COLLISION_MIN_BOTTOM || rect.top >= zoneBottom)) {
      return false;
    }

    if (rectHitsZone(rect, 1, 1) && !MEDIA_TAGS.has(tag)) {
      const role = node.getAttribute?.('role');
      const isFormOrAction = INTERACTIVE_TAGS.has(tag) || role === 'button';
      if (isFormOrAction && rect.height <= MAX_CONTROL_HEIGHT) {
        return true;
      }
      const isSmallIconSize =
        rect.width >= MIN_ICON_SIZE && rect.width <= MAX_ICON_SIZE &&
        rect.height >= MIN_ICON_SIZE && rect.height <= MAX_ICON_SIZE;
      if (isSmallIconSize) {
        const tabindex = node.getAttribute?.('tabindex');
        const clickableSelf =
          typeof node.onclick === 'function' ||
          node.hasAttribute?.('onclick') ||
          (tabindex !== null && tabindex !== undefined && tabindex !== '-1') ||
          role === 'link' ||
          (cs?.cursor === 'pointer' && cs?.pointerEvents !== 'none');
        const clickableSvg = tag === 'svg' && cs?.pointerEvents !== 'none' &&
          (clickableSelf || isAncestorClickable(node.parentElement, getStyle));
        if (clickableSelf || clickableSvg) return true;
      }
    }

    if (tag === 'svg' || MEDIA_TAGS.has(tag)) return false;
    const children = node.childNodes;
    if (!children) return false;
    for (let i = 0; i < children.length; i += 1) {
      if (walk(children[i])) return true;
    }
    return false;
  }

  return walk(root);
}

function readRouteKey() {
  if (typeof location === 'undefined') return '';
  return (location.pathname || '') + (location.search || '') + (location.hash || '');
}

/**
 * 创建页面桥顶部安全区碰撞探测器：
 * - 仅在 !isPc、cover 模式且顶部安全区 >= 16px 时运行探测；
 * - 同一 routeKey 一旦命中撞栏即锁定 topCollision = true，避免切入 inset 后震荡回弹；
 * - SPA 路由变更（hashchange / popstate / pushState）后自动重置并重新探测。
 * @param {{
 *   isPc: boolean,
 *   safeAreaMode?: 'inset' | 'cover' | undefined,
 *   currentSafeArea?: { top: number, right: number, bottom: number, left: number },
 *   miyooOverlaySelector?: string,
 *   later?: (fn: () => void, ms: number) => any,
 *   unlater?: (id: any) => void,
 *   onTopCollisionChange?: (payload: { topCollision: boolean, routeKey: string }) => void,
 * }} ctx
 * @param {{ raf?: (fn: () => void) => any, cancelRaf?: (id: any) => void, debounceMs?: number, maxDelayMs?: number, now?: () => number }} [options]
 */
export function createSafeAreaProbe(ctx, options = {}) {
  /** @type {(fn: () => void, ms: number) => any} */
  const later = ctx.later ?? (typeof setTimeout === 'function' ? (fn, ms) => setTimeout(fn, ms) : () => 0);
  /** @type {(id: any) => void} */
  const unlater = ctx.unlater ?? (typeof clearTimeout === 'function' ? id => clearTimeout(id) : () => {});
  /** @type {(fn: () => void) => any} */
  const raf = options.raf ?? (typeof requestAnimationFrame === 'function' ? fn => requestAnimationFrame(fn) : fn => fn());
  /** @type {(id: any) => void} */
  const cancelRaf = options.cancelRaf ?? (typeof cancelAnimationFrame === 'function' ? id => cancelAnimationFrame(id) : () => {});
  const debounceMs = typeof options.debounceMs === 'number' && Number.isFinite(options.debounceMs) ? options.debounceMs : COLLISION_DEBOUNCE_MS;
  const maxDelayMs = typeof options.maxDelayMs === 'number' && Number.isFinite(options.maxDelayMs) ? options.maxDelayMs : MAX_PROBE_DELAY_MS;
  const now = options.now ?? (() => (typeof performance !== 'undefined' && typeof performance.now === 'function' ? performance.now() : Date.now()));

  let currentRouteKey = readRouteKey();
  let topCollision = false;
  /** @type {string | null} */
  let collisionRouteKey = null;
  /** @type {any} */
  let timer = 0;
  /** @type {any} */
  let rafId = 0;
  /** @type {number | null} */
  let firstScheduledAt = null;

  function canProbeNow() {
    if (ctx.isPc) return false;
    if (ctx.safeAreaMode !== 'cover') return false;
    const top = ctx.currentSafeArea?.top ?? 0;
    return Number.isFinite(top) && top >= MIN_PROBE_SAFE_TOP;
  }

  function clearTimers() {
    if (timer) {
      unlater(timer);
      timer = 0;
    }
    if (rafId) {
      cancelRaf(rafId);
      rafId = 0;
    }
  }

  function cancel() {
    clearTimers();
    firstScheduledAt = null;
  }

  function runNow() {
    timer = 0;
    rafId = 0;
    firstScheduledAt = null;
    syncRoute();
    if (!canProbeNow()) return false;
    if (topCollision && collisionRouteKey === currentRouteKey) return true;
    const doc = typeof document === 'undefined' ? null : document;
    const win = typeof window === 'undefined' ? null : window;
    const hit = detectTopBarCollision(doc, win, {
      safeTop: ctx.currentSafeArea?.top ?? 0,
      overlaySelector: ctx.miyooOverlaySelector,
    });
    if (hit) {
      topCollision = true;
      collisionRouteKey = currentRouteKey;
      ctx.onTopCollisionChange?.({ topCollision: true, routeKey: currentRouteKey });
    }
    return hit;
  }

  function schedule() {
    syncRoute();
    if (!canProbeNow()) return;
    if (topCollision && collisionRouteKey === currentRouteKey) return;
    const currentNow = now();
    if (firstScheduledAt === null) firstScheduledAt = currentNow;
    const elapsed = currentNow - firstScheduledAt;
    if (elapsed >= maxDelayMs) {
      cancel();
      rafId = raf(runNow);
      return;
    }
    const delay = Math.min(debounceMs, Math.max(0, maxDelayMs - elapsed));
    clearTimers();
    timer = later(() => {
      timer = 0;
      if (!canProbeNow()) {
        firstScheduledAt = null;
        return;
      }
      rafId = raf(runNow);
    }, delay);
    timer?.unref?.();
  }

  function syncRoute() {
    const nextRouteKey = readRouteKey();
    if (nextRouteKey === currentRouteKey) return false;
    currentRouteKey = nextRouteKey;
    const hadCollision = topCollision || collisionRouteKey !== null;
    topCollision = false;
    collisionRouteKey = null;
    cancel();
    if (hadCollision) {
      ctx.onTopCollisionChange?.({ topCollision: false, routeKey: currentRouteKey });
    }
    schedule();
    return true;
  }

  function getTopCollision() {
    return Boolean(topCollision && collisionRouteKey === readRouteKey());
  }

  if (typeof window !== 'undefined') {
    window.addEventListener?.('load', () => schedule(), { passive: true });
    window.addEventListener?.('hashchange', () => {
      if (!syncRoute()) schedule();
    }, { passive: true });
    window.addEventListener?.('popstate', () => {
      if (!syncRoute()) schedule();
    }, { passive: true });
  }
  if (typeof document !== 'undefined') {
    document.addEventListener?.('DOMContentLoaded', () => schedule(), { once: true, passive: true });
  }

  return {
    schedule,
    cancel,
    syncRoute,
    runNow,
    getTopCollision,
    getRouteKey: () => currentRouteKey,
  };
}
