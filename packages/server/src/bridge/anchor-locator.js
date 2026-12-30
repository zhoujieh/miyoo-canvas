// @ts-check
import {
  buildSafeSelector,
  cssEscape,
  getNormalizedNodeText,
  safeQueryAll,
} from './anchor-fingerprint.js';

const GENERIC_PRIMITIVE_CLASS_RE = /^(?:icon|lucide(?:-|$)|astryx-(?:icon|button|text|input|field|heading|surface|dialog|popover))$/i;

/** @param {Element | null | undefined} el */
export const textOfElement = el => getNormalizedNodeText(el);

/** @param {string | null | undefined} rawTestId */
function isUniqueTestId(rawTestId) {
  if (!rawTestId || typeof document?.querySelectorAll !== 'function') return false;
  try {
    return document.querySelectorAll(`[data-testid="${cssEscape(rawTestId)}"]`).length === 1;
  } catch {
    return false;
  }
}

/** @param {Element | null | undefined} el */
export function isAnchorElementVisible(el) {
  if (!el?.isConnected || el.closest('[hidden],[inert],[aria-hidden="true"]')) return false;
  const r = el.getBoundingClientRect();
  const s = getComputedStyle(el);
  return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none';
}

/** @param {CSSStyleDeclaration | null | undefined} style */
export function establishesFixedContainingBlock(style) {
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
export function forEachClippingAncestor(el, visitor) {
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
 * @param {{ host?: any, miyooOverlaySelector: string }} ctx
 */
export function projectAnchorPoint(el, anchor, { host, miyooOverlaySelector }) {
  if (!isAnchorElementVisible(el)) return null;
  const r = el.getBoundingClientRect();
  const px = Number.isFinite(anchor?.x) ? anchor.x : 0.5;
  const py = Number.isFinite(anchor?.y) ? anchor.y : 0.5;
  const x = r.left + r.width * px;
  const y = r.top + r.height * py;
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
      isAnchorElementVisible(m)
      && (m.tagName === 'DIALOG' ? Boolean(/** @type {HTMLDialogElement} */ (m).open) : m.getAttribute?.('aria-modal') === 'true')
    ));
    if (modals.length) {
      const topModal = modals[modals.length - 1];
      if (topModal !== el && !topModal.contains?.(el)) return null;
    }
  }
  const probeX = r.width > 1 ? Math.min(innerWidth - 0.5, Math.max(0.5, Math.min(r.right - 0.5, Math.max(r.left + 0.5, x)))) : x;
  const probeY = r.height > 1 ? Math.min(innerHeight - 0.5, Math.max(0.5, Math.min(r.bottom - 0.5, Math.max(r.top + 0.5, y)))) : y;
  const hit = document.elementsFromPoint(probeX, probeY).find(e => (
    e !== host
    && !host?.contains?.(e)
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

/**
 * @param {any} anchor
 * @param {{ allowHidden?: boolean, visible?: (el: Element) => boolean }} [options]
 * @returns {Element | null}
 */
export function resolveElementByFingerprint(anchor, { allowHidden = true, visible } = {}) {
  const isVisibleNode = (/** @type {Element | null | undefined} */ node) => Boolean(node && (!visible || visible(node)));
  const elem = anchor?.element ?? {};
  const target = anchor?.target ?? {};
  const expectedTag = elem.tag || target.tag ? String(elem.tag || target.tag).toUpperCase() : null;
  const labelText = (elem.ariaLabel || elem.text || target.text || '').trim().replace(/\s+/g, ' ');
  /** @type {Element | null} */
  let hiddenFallback = null;

  /** @param {Element[]} pool */
  const matchText = pool => {
    if (!labelText) return null;
    const exact = pool.filter(node => getNormalizedNodeText(node) === labelText);
    if (exact.length === 1) return exact[0];
    const includes = pool.filter(node => {
      const t = getNormalizedNodeText(node);
      return t && (t.includes(labelText) || labelText.includes(t));
    });
    return includes.length === 1 ? includes[0] : null;
  };

  /** @param {Element[]} pool */
  const pickFromPool = pool => {
    if (!pool.length) return null;
    if (pool.length === 1) return pool[0];
    const byText = matchText(pool);
    if (byText) return byText;
    if (Number.isInteger(elem.nthOfType) && elem.nthOfType > 0) {
      const byNth = pool.filter(node => {
        const sibs = [...(node?.parentElement?.children ?? [])].filter(s => s.tagName === node.tagName);
        return sibs.indexOf(node) + 1 === elem.nthOfType;
      });
      if (byNth.length === 1) return byNth[0];
    }
    return null;
  };

  /** @param {Element[]} nodes */
  const pickBest = nodes => {
    if (!nodes.length) return null;
    const tagFiltered = expectedTag ? nodes.filter(node => !node?.tagName || node.tagName.toUpperCase() === expectedTag) : nodes;
    const pool = tagFiltered.length ? tagFiltered : nodes;
    const visMatch = pickFromPool(pool.filter(isVisibleNode));
    if (visMatch) return visMatch;
    const hiddenMatch = pickFromPool(pool);
    if (hiddenMatch) hiddenFallback ??= hiddenMatch;
    return null;
  };

  if (elem.testId) {
    const matched = pickBest(safeQueryAll(`[data-testid="${cssEscape(elem.testId)}"]`));
    if (matched) return matched;
  }
  const candidates = [elem.selector, target.css, elem.fallbackSelector].filter(s => typeof s === 'string' && s.trim());
  for (const sel of candidates) {
    const hits = safeQueryAll(sel);
    if (hits.length >= 1) {
      const matched = pickBest(hits);
      if (matched) return matched;
    } else {
      try {
        const single = document.querySelector?.(sel);
        if (single && (!expectedTag || !single.tagName || single.tagName.toUpperCase() === expectedTag)) {
          if (isVisibleNode(single)) return single;
          hiddenFallback ??= single;
        }
      } catch { /* Shadow DOM 或非法选择器回退 */ }
    }
  }
  if (Array.isArray(elem.semanticClasses) && elem.semanticClasses.length && expectedTag) {
    const usableClasses = labelText
      ? elem.semanticClasses
      : elem.semanticClasses.filter((/** @type {string} */ c) => c && !GENERIC_PRIMITIVE_CLASS_RE.test(c));
    if (usableClasses.length) {
      const clsSel = `${expectedTag.toLowerCase()}${usableClasses.map((/** @type {string} */ c) => '.' + cssEscape(c)).join('')}`;
      const matched = pickBest(safeQueryAll(clsSel));
      if (matched) return matched;
    }
  }
  if (labelText && expectedTag && typeof document.getElementsByTagName === 'function') {
    const all = [...document.getElementsByTagName(expectedTag)];
    const visMatched = all.filter(node => isVisibleNode(node) && getNormalizedNodeText(node) === labelText);
    if (visMatched.length === 1) return visMatched[0];
    const anyMatched = all.filter(node => getNormalizedNodeText(node) === labelText);
    if (anyMatched.length === 1) hiddenFallback ??= anyMatched[0];
  }
  return allowHidden ? hiddenFallback : null;
}

/**
 * @param {{
 *   find: ((selector: string) => Element | null) | undefined,
 *   state: import('./bridge-env.d.ts').BridgeState,
 *   miyooOverlaySelector: string,
 * }} ctx
 */
export function createAnchorLocatorHelpers({ find, state, miyooOverlaySelector }) {
  /** @param {Element} el */
  const selector = el => buildSafeSelector(el, find) || 'body';

  /** @param {Element} el */
  function locator(el) {
    const rawTestId = el?.getAttribute?.('data-testid')?.trim() || null;
    const testId = rawTestId && isUniqueTestId(rawTestId) ? rawTestId : null;
    const role = el?.getAttribute?.('role')?.trim() || null;
    return {
      css: selector(el),
      tag: el?.tagName || String(el?.localName || '').toUpperCase(),
      text: textOfElement(el),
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
      try {
        const single = document.querySelector(l.css);
        if (single) cssHits = [single];
      } catch { /* 非法选择器降级跳过 */ }
    }
    const tagPool = l.tag ? cssHits.filter(x => !x?.tagName || x.tagName === l.tag) : cssHits;
    const visCss = tagPool.filter(isAnchorElementVisible);
    if (l.text) {
      const exactCss = visCss.filter(x => textOfElement(x) === l.text);
      if (exactCss.length === 1) return exactCss[0];
      if (l.tag && typeof document?.getElementsByTagName === 'function') {
        const allVis = [...document.getElementsByTagName(l.tag)].filter(
          x => isAnchorElementVisible(x) && textOfElement(x) === l.text,
        );
        if (allVis.length === 1) return allVis[0];
      }
      return null;
    }
    return visCss.length === 1 ? visCss[0] : null;
  }

  /**
   * @param {Element} el
   * @param {any} anchor
   */
  const point = (el, anchor) => projectAnchorPoint(el, anchor, { host: state.host, miyooOverlaySelector });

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

  return {
    selector,
    locator,
    resolve,
    visible: isAnchorElementVisible,
    forEachClippingAncestor,
    point,
    scrollState,
  };
}
