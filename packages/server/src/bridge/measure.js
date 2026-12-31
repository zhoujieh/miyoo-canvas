// @ts-check
import {
  computeLayoutSizeMode,
  readElementClassKey,
  readElementInlineStyleKey,
} from './measure-layout-mode.js';

/** @param {number} v */
const pxRound = v => Math.round(v * 10) / 10;
/** @param {string} v */
const numPx = v => Number.parseFloat(v) || 0;

/**
 * @param {DOMRect | { left: number, right: number, top: number, bottom: number, width: number, height: number } | null | undefined} a
 * @param {DOMRect | { left: number, right: number, top: number, bottom: number, width: number, height: number } | null | undefined} b
 */
export function computeElementSpacing(a, b) {
  /** @type {Array<{ axis: string, x1: number, y1: number, x2: number, y2: number, value: number }>} */
  const lines = [];
  /** @type {Array<{ x1: number, y1: number, x2: number, y2: number }>} */
  const guides = [];
  /** @type {Array<{ kind: string, x: number, y: number, text: string }>} */
  const labels = [];
  if (!a || !b || a.width <= 0 || a.height <= 0 || b.width <= 0 || b.height <= 0) {
    return { lines, guides, labels };
  }
  const eps = 0.5;
  /** @param {{ axis: string, x1: number, y1: number, x2: number, y2: number, value: number }} seg */
  const pushLine = ({ axis, x1, y1, x2, y2, value }) => {
    const rounded = pxRound(value);
    if (!(rounded > 0)) return;
    lines.push({ axis, x1, y1, x2, y2, value: rounded });
    labels.push({ kind: 'spacing', x: (x1 + x2) / 2, y: (y1 + y2) / 2, text: String(rounded) });
  };

  const aContainsB = a.left <= b.left + eps && a.right >= b.right - eps && a.top <= b.top + eps && a.bottom >= b.bottom - eps;
  const bContainsA = b.left <= a.left + eps && b.right >= a.right - eps && b.top <= a.top + eps && b.bottom >= a.bottom - eps;

  if (aContainsB || bContainsA) {
    const outer = aContainsB ? a : b;
    const inner = aContainsB ? b : a;
    const cx = inner.left + inner.width / 2;
    const cy = inner.top + inner.height / 2;
    if (inner.top - outer.top > eps) pushLine({ axis: 'y', x1: cx, y1: outer.top, x2: cx, y2: inner.top, value: inner.top - outer.top });
    if (outer.bottom - inner.bottom > eps) pushLine({ axis: 'y', x1: cx, y1: inner.bottom, x2: cx, y2: outer.bottom, value: outer.bottom - inner.bottom });
    if (inner.left - outer.left > eps) pushLine({ axis: 'x', x1: outer.left, y1: cy, x2: inner.left, y2: cy, value: inner.left - outer.left });
    if (outer.right - inner.right > eps) pushLine({ axis: 'x', x1: inner.right, y1: cy, x2: outer.right, y2: cy, value: outer.right - inner.right });
    return { lines, guides, labels };
  }

  const overlapYStart = Math.max(a.top, b.top);
  const overlapYEnd = Math.min(a.bottom, b.bottom);
  const hasOverlapY = overlapYEnd - overlapYStart > eps;

  const overlapXStart = Math.max(a.left, b.left);
  const overlapXEnd = Math.min(a.right, b.right);
  const hasOverlapX = overlapXEnd - overlapXStart > eps;

  if (a.right < b.left - eps || b.right < a.left - eps) {
    const leftToRight = a.right < b.left - eps;
    const x1 = leftToRight ? a.right : b.right;
    const x2 = leftToRight ? b.left : a.left;
    const y = hasOverlapY ? (overlapYStart + overlapYEnd) / 2 : a.top + a.height / 2;
    pushLine({ axis: 'x', x1, y1: y, x2, y2: y, value: x2 - x1 });
    if (!hasOverlapY) {
      const gx = leftToRight ? b.left : b.right;
      const gy = y < b.top ? b.top : b.bottom;
      guides.push({ x1: gx, y1: y, x2: gx, y2: gy });
    }
  }

  if (a.bottom < b.top - eps || b.bottom < a.top - eps) {
    const topToBottom = a.bottom < b.top - eps;
    const y1 = topToBottom ? a.bottom : b.bottom;
    const y2 = topToBottom ? b.top : a.top;
    const x = hasOverlapX ? (overlapXStart + overlapXEnd) / 2 : a.left + a.width / 2;
    pushLine({ axis: 'y', x1: x, y1, x2: x, y2, value: y2 - y1 });
    if (!hasOverlapX) {
      const gy = topToBottom ? b.top : b.bottom;
      const gx = x < b.left ? b.left : b.right;
      guides.push({ x1: x, y1: gy, x2: gx, y2: gy });
    }
  }

  if (hasOverlapX && hasOverlapY) {
    const cy = (overlapYStart + overlapYEnd) / 2;
    const cx = (overlapXStart + overlapXEnd) / 2;
    if (Math.abs(a.left - b.left) > eps) {
      pushLine({ axis: 'x', x1: Math.min(a.left, b.left), y1: cy, x2: Math.max(a.left, b.left), y2: cy, value: Math.abs(a.left - b.left) });
    }
    if (Math.abs(a.right - b.right) > eps) {
      pushLine({ axis: 'x', x1: Math.min(a.right, b.right), y1: cy, x2: Math.max(a.right, b.right), y2: cy, value: Math.abs(a.right - b.right) });
    }
    if (Math.abs(a.top - b.top) > eps) {
      pushLine({ axis: 'y', x1: cx, y1: Math.min(a.top, b.top), x2: cx, y2: Math.max(a.top, b.top), value: Math.abs(a.top - b.top) });
    }
    if (Math.abs(a.bottom - b.bottom) > eps) {
      pushLine({ axis: 'y', x1: cx, y1: Math.min(a.bottom, b.bottom), x2: cx, y2: Math.max(a.bottom, b.bottom), value: Math.abs(a.bottom - b.bottom) });
    }
  }

  return { lines, guides, labels };
}

/** @param {Element} el */
function hasUnsupportedTransform(el) {
  for (let /** @type {Element | null} */ node = el; node; node = node.parentElement) {
    const transform = getComputedStyle(node).transform;
    if (transform !== 'none') {
      try {
        const m = new DOMMatrixReadOnly(transform);
        if (Math.abs(m.b) > 0.001 || Math.abs(m.c) > 0.001 || m.a <= 0 || m.d <= 0) return true;
      } catch {
        return true;
      }
    }
  }
  return false;
}

/**
 * @param {Element} el
 * @param {CSSStyleDeclaration} s
 * @param {{ sx: number, sy: number, inner: { left: number, right: number, top: number, bottom: number }, p: { top: number, right: number, bottom: number, left: number } }} box
 * @param {(node: Element) => boolean} visible
 */
function collectPaddingAndGapAreas(el, s, box, visible) {
  const { sx, sy, inner, p } = box;
  /** @type {Array<{ kind: string, x: number, y: number, w: number, h: number }>} */
  const areas = [];
  /** @type {Array<{ kind: string, x: number, y: number, text: string }>} */
  const labels = [];
  /** @param {{ kind: string, x: number, y: number, w: number, h: number, value: string }} item */
  function pushArea({ kind, x, y, w, h, value }) {
    if (w <= 0 || h <= 0) return;
    areas.push({ kind, x, y, w, h });
    labels.push({ kind, x: x + w / 2, y: y + h / 2, text: value });
  }
  pushArea({ kind: 'padding', x: inner.left, y: inner.top, w: inner.right - inner.left, h: p.top * sy, value: String(pxRound(p.top)) });
  pushArea({ kind: 'padding', x: inner.left, y: inner.bottom - p.bottom * sy, w: inner.right - inner.left, h: p.bottom * sy, value: String(pxRound(p.bottom)) });
  pushArea({ kind: 'padding', x: inner.left, y: inner.top + p.top * sy, w: p.left * sx, h: Math.max(0, inner.bottom - inner.top - (p.top + p.bottom) * sy), value: String(pxRound(p.left)) });
  pushArea({ kind: 'padding', x: inner.right - p.right * sx, y: inner.top + p.top * sy, w: p.right * sx, h: Math.max(0, inner.bottom - inner.top - (p.top + p.bottom) * sy), value: String(pxRound(p.right)) });

  const isFlex = /^(inline-)?flex$/.test(s.display);
  const isGrid = /^(inline-)?grid$/.test(s.display);
  if (!isFlex && !isGrid) return { areas, labels };

  const children = [...el.children]
    .filter(child => {
      const cs = getComputedStyle(child);
      return visible(child) && cs.display !== 'contents' && !['absolute', 'fixed'].includes(cs.position);
    })
    .slice(0, 100)
    .map(child => ({ rect: child.getBoundingClientRect(), style: getComputedStyle(child) }));

  for (const axis of ['x', 'y']) {
    if (isFlex && axis !== (s.flexDirection.startsWith('row') ? 'x' : 'y')) continue;
    const sorted = [...children].sort((a, c) => (axis === 'x' ? a.rect.left - c.rect.left : a.rect.top - c.rect.top));
    const used = new Set();
    for (const a of sorted) {
      let best = null;
      for (const c of sorted) {
        if (a === c) continue;
        const crossStart = axis === 'x' ? Math.max(a.rect.top, c.rect.top) : Math.max(a.rect.left, c.rect.left);
        const crossEnd = axis === 'x' ? Math.min(a.rect.bottom, c.rect.bottom) : Math.min(a.rect.right, c.rect.right);
        const start = axis === 'x' ? a.rect.right + numPx(a.style.marginRight) * sx : a.rect.bottom + numPx(a.style.marginBottom) * sy;
        const end = axis === 'x' ? c.rect.left - numPx(c.style.marginLeft) * sx : c.rect.top - numPx(c.style.marginTop) * sy;
        if (crossEnd <= crossStart || end - start <= 0.5) continue;
        if (!best || end - start < best.length) best = { start, end, crossStart, crossEnd, length: end - start };
      }
      if (!best) continue;
      const scale = axis === 'x' ? sx : sy;
      const actual = best.length / scale;
      const declared = numPx(axis === 'x' ? s.columnGap : s.rowGap);
      const auto = isFlex && /^(space-between|space-around|space-evenly)$/.test(s.justifyContent) && actual > declared + 0.5;
      if (!auto && (declared <= 0 || Math.abs(actual - declared) > 0.75)) continue;
      const key = [axis, Math.round(best.start), Math.round(best.end), Math.round(best.crossStart), Math.round(best.crossEnd)].join(':');
      if (used.has(key)) continue;
      used.add(key);
      const text = auto ? '自动' : String(pxRound(actual));
      if (axis === 'x') pushArea({ kind: 'gap', x: best.start, y: best.crossStart, w: best.length, h: best.crossEnd - best.crossStart, value: text });
      else pushArea({ kind: 'gap', x: best.crossStart, y: best.start, w: best.crossEnd - best.crossStart, h: best.length, value: text });
    }
  }
  return { areas, labels };
}

/**
 * @param {{
 *   areas: Array<{ kind: string, x: number, y: number, w: number, h: number }>,
 *   spacing: ReturnType<typeof computeElementSpacing>,
 *   rect: DOMRect,
 *   metrics: import('./bridge-env.d.ts').BridgeCanvasMetrics,
 *   accentBlue: string,
 * }} opts
 */
function buildMeasurementSvg({ areas, spacing, rect: r, metrics, accentBlue }) {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('width', '100%');
  svg.setAttribute('height', '100%');
  svg.style.cssText = 'position:fixed;inset:0;overflow:hidden;pointer-events:none';
  const defs = document.createElementNS(ns, 'defs');
  const dx = 1 / (metrics.sx * metrics.dpr);
  const dy = 1 / (metrics.sy * metrics.dpr);
  for (const [kind, color] of [['padding', accentBlue], ['gap', '#d932b9']]) {
    const pattern = document.createElementNS(ns, 'pattern');
    pattern.id = 'measure-' + kind;
    pattern.setAttribute('patternUnits', 'userSpaceOnUse');
    pattern.setAttribute('width', String(8 * dx));
    pattern.setAttribute('height', String(8 * dy));
    const background = document.createElementNS(ns, 'rect');
    background.setAttribute('width', String(8 * dx));
    background.setAttribute('height', String(8 * dy));
    background.setAttribute('fill', color);
    background.setAttribute('opacity', '.07');
    pattern.append(background);
    const stripe = document.createElementNS(ns, 'path');
    stripe.setAttribute('d', `M ${-2 * dx} ${8 * dy} L ${0} ${8 * dy} L ${8 * dx} ${0} L ${6 * dx} ${0} Z M ${6 * dx} ${8 * dy} L ${8 * dx} ${8 * dy} L ${10 * dx} ${6 * dy} L ${8 * dx} ${6 * dy} Z`);
    stripe.setAttribute('fill', color);
    stripe.setAttribute('opacity', '.27');
    pattern.append(stripe);
    defs.append(pattern);
  }
  svg.append(defs);
  for (const a of areas) {
    const rectEl = document.createElementNS(ns, 'rect');
    for (const [k, v] of Object.entries({ x: a.x, y: a.y, width: a.w, height: a.h })) rectEl.setAttribute(k, String(v));
    rectEl.setAttribute('fill', `url(#measure-${a.kind})`);
    svg.append(rectEl);
  }
  /** @param {number} x */
  const snapX = x => (Math.round((metrics.x + x * metrics.sx) * metrics.dpr) / metrics.dpr - metrics.x) / metrics.sx;
  /** @param {number} y */
  const snapY = y => (Math.round((metrics.y + y * metrics.sy) * metrics.dpr) / metrics.dpr - metrics.y) / metrics.sy;
  const left = snapX(r.left);
  const right = snapX(r.right);
  const top = snapY(r.top);
  const bottom = snapY(r.bottom);
  for (const box of [
    { x: left, y: top, width: right - left, height: dy },
    { x: left, y: bottom - dy, width: right - left, height: dy },
    { x: left, y: top, width: dx, height: bottom - top },
    { x: right - dx, y: top, width: dx, height: bottom - top },
  ]) {
    const rectEl = document.createElementNS(ns, 'rect');
    for (const [k, v] of Object.entries(box)) rectEl.setAttribute(k, String(Math.max(k === 'width' || k === 'height' ? 0 : -Infinity, v)));
    rectEl.setAttribute('fill', '#9533ec');
    svg.append(rectEl);
  }
  for (const g of spacing.guides) {
    const guide = document.createElementNS(ns, 'line');
    guide.setAttribute('x1', String(snapX(g.x1)));
    guide.setAttribute('y1', String(snapY(g.y1)));
    guide.setAttribute('x2', String(snapX(g.x2)));
    guide.setAttribute('y2', String(snapY(g.y2)));
    guide.setAttribute('stroke', accentBlue);
    guide.setAttribute('stroke-width', String(Math.max(dx, dy)));
    guide.setAttribute('stroke-dasharray', `${3 * dx} ${3 * dx}`);
    guide.setAttribute('opacity', '0.75');
    svg.append(guide);
  }
  const capX = 3 * dx;
  const capY = 3 * dy;
  for (const l of spacing.lines) {
    const x1 = snapX(l.x1);
    const y1 = snapY(l.y1);
    const x2 = snapX(l.x2);
    const y2 = snapY(l.y2);
    const line = document.createElementNS(ns, 'line');
    line.setAttribute('x1', String(x1));
    line.setAttribute('y1', String(y1));
    line.setAttribute('x2', String(x2));
    line.setAttribute('y2', String(y2));
    line.setAttribute('stroke', accentBlue);
    line.setAttribute('stroke-width', String(Math.max(dx, dy)));
    line.setAttribute('data-spacing-axis', l.axis);
    svg.append(line);
    for (const [cx, cy] of [[x1, y1], [x2, y2]]) {
      const cap = document.createElementNS(ns, 'line');
      cap.setAttribute('x1', String(l.axis === 'x' ? cx : cx - capX));
      cap.setAttribute('y1', String(l.axis === 'x' ? cy - capY : cy));
      cap.setAttribute('x2', String(l.axis === 'x' ? cx : cx + capX));
      cap.setAttribute('y2', String(l.axis === 'x' ? cy + capY : cy));
      cap.setAttribute('stroke', accentBlue);
      cap.setAttribute('stroke-width', String(Math.max(dx, dy)));
      svg.append(cap);
    }
  }
  return svg;
}

/**
 * @param {HTMLElement} measurementContainer
 * @param {SVGSVGElement} svg
 * @param {Array<{ kind: string, x: number, y: number, text: string }>} labels
 * @param {import('./bridge-env.d.ts').BridgeCanvasMetrics} metrics
 */
function mountAndDeoverlapLabels(measurementContainer, svg, labels, metrics) {
  const fragment = document.createDocumentFragment();
  fragment.append(svg);
  const invX = 1 / metrics.sx;
  const invY = 1 / metrics.sy;
  for (const label of labels) {
    const div = document.createElement('div');
    div.className = 'measure-label ' + label.kind;
    div.textContent = label.text;
    Object.assign(div.style, { left: label.x + 'px', top: label.y + 'px' });
    if (label.kind === 'size' || label.kind === 'spacing') div.style.transform = `scale(${invX},${invY})`;
    fragment.append(div);
  }
  measurementContainer.replaceChildren(fragment);

  /** @type {Array<{ left: number, right: number, top: number, bottom: number }>} */
  const occupied = [];
  for (const [index, node] of /** @type {HTMLElement[]} */ ([...measurementContainer.querySelectorAll('.measure-label')]).entries()) {
    const anchor = labels[index];
    const isSize = anchor.kind === 'size';
    const isScaled = isSize || anchor.kind === 'spacing';
    const scaleX = isScaled ? invX : 1;
    const scaleY = isScaled ? invY : 1;
    const nodeW = node.offsetWidth * scaleX;
    const nodeH = node.offsetHeight * scaleY;
    const anchorX = anchor.x;
    const anchorY = isSize ? anchor.y - nodeH - 2 * scaleY : anchor.y;
    const nodeLeft = Math.max(0, Math.min(innerWidth - nodeW, isSize ? anchorX : anchorX - nodeW / 2));
    const base = Math.max(0, Math.min(innerHeight - nodeH, isSize ? anchorY : anchorY - nodeH / 2));
    let nodeTop = base;
    /** @param {number} y */
    const overlaps = y => occupied.some(item =>
      nodeLeft < item.right + 2 * scaleX && nodeLeft + nodeW > item.left - 2 * scaleX
      && y < item.bottom + 2 * scaleY && y + nodeH > item.top - 2 * scaleY);
    if (overlaps(nodeTop)) {
      for (let step = 1; step <= occupied.length + 1; step++) {
        const candidates = [base + step * (nodeH + 2 * scaleY), base - step * (nodeH + 2 * scaleY)];
        const fit = candidates.find(y => y >= 0 && y + nodeH <= innerHeight && !overlaps(y));
        if (fit !== undefined) { nodeTop = fit; break; }
      }
    }
    Object.assign(node.style, { left: nodeLeft + 'px', top: nodeTop + 'px' });
    occupied.push({ left: nodeLeft, right: nodeLeft + nodeW, top: nodeTop, bottom: nodeTop + nodeH });
  }
}

/**
 * @param {Pick<import('./bridge-env.d.ts').BridgeEnv, 'accentBlue' | 'cleanURL'>} env
 * @param {import('./bridge-env.d.ts').BridgeState} state
 * @param {{ find: (selector: string) => Element | null, visible: (el: Element) => boolean }} deps
 */
export function createMeasureModule(env, state, deps) {
  const { accentBlue, cleanURL } = env;
  const { find, visible } = deps;
  let measureSignature = '';
  /** @type {{ el: Element, key: string, mode: [string, string] } | null} */
  let cachedSizeMode = null;

  function invalidateLayoutSizeCache() {
    cachedSizeMode = null;
  }

  /**
   * @param {Element} el
   * @param {CSSStyleDeclaration} s
   * @returns {[string, string]}
   */
  function getCachedLayoutSizeMode(el, s) {
    const parent = el.parentElement;
    const key = `${readElementClassKey(el)}\0${readElementInlineStyleKey(el)}\0${readElementClassKey(parent)}\0${readElementInlineStyleKey(parent)}`;
    if (cachedSizeMode && cachedSizeMode.el === el && cachedSizeMode.key === key) {
      return cachedSizeMode.mode;
    }
    const mode = computeLayoutSizeMode(el, s);
    cachedSizeMode = { el, key, mode };
    return mode;
  }

  function clearMeasurementDom() {
    state.measurement?.replaceChildren?.();
    measureSignature = '';
  }

  function renderMeasurement() {
    const el = (state.canvasTool === 'edit' || state.locatingElement) && state.editTarget;
    if (!el || !visible(el)) {
      if (!state.editTarget) cachedSizeMode = null;
      if (measureSignature) clearMeasurementDom();
      return;
    }
    if (hasUnsupportedTransform(el)) {
      clearMeasurementDom();
      return;
    }
    const s = getComputedStyle(el);
    const r = el.getBoundingClientRect();
    if (r.right <= 0 || r.bottom <= 0 || r.left >= innerWidth || r.top >= innerHeight) {
      clearMeasurementDom();
      return;
    }
    const p = { top: numPx(s.paddingTop), right: numPx(s.paddingRight), bottom: numPx(s.paddingBottom), left: numPx(s.paddingLeft) };
    const b = { top: numPx(s.borderTopWidth), right: numPx(s.borderRightWidth), bottom: numPx(s.borderBottomWidth), left: numPx(s.borderLeftWidth) };
    const width = s.width === 'auto' ? el.offsetWidth : numPx(s.width) + (s.boxSizing === 'border-box' ? 0 : p.left + p.right + b.left + b.right);
    const height = s.height === 'auto' ? el.offsetHeight : numPx(s.height) + (s.boxSizing === 'border-box' ? 0 : p.top + p.bottom + b.top + b.bottom);
    if (!(width > 0 && height > 0)) {
      clearMeasurementDom();
      return;
    }
    const sx = r.width / width;
    const sy = r.height / height;
    const inner = { left: r.left + b.left * sx, right: r.right - b.right * sx, top: r.top + b.top * sy, bottom: r.bottom - b.bottom * sy };
    const { areas, labels } = collectPaddingAndGapAreas(el, s, { sx, sy, inner, p }, visible);
    const [wMode, hMode] = getCachedLayoutSizeMode(el, s);
    /**
     * @param {number} v
     * @param {string} mode
     */
    const dimText = (v, mode) => (mode ? pxRound(v) + ' ' + mode : String(pxRound(v)));
    labels.unshift({ kind: 'size', x: r.left, y: r.top, text: dimText(width, wMode) + ' × ' + dimText(height, hMode) });
    const hoverEl = state.canvasTool === 'edit' && state.canvasHover && state.canvasHover !== el && state.canvasHover.isConnected && visible(state.canvasHover)
      ? state.canvasHover
      : null;
    const hr = hoverEl ? hoverEl.getBoundingClientRect() : null;
    const spacing = hr && hr.width > 0 && hr.height > 0 ? computeElementSpacing(r, hr) : { lines: [], guides: [], labels: [] };
    for (const label of spacing.labels) labels.push(label);
    const metrics = state.canvasMetrics;
    const signature = JSON.stringify({
      areas,
      labels,
      spacingLines: spacing.lines,
      spacingGuides: spacing.guides,
      rect: [r.left, r.top, r.right, r.bottom],
      hoverRect: hr ? [hr.left, hr.top, hr.right, hr.bottom] : null,
      metrics,
      viewport: [innerWidth, innerHeight],
    });
    if (signature === measureSignature) return;
    measureSignature = signature;
    const svg = buildMeasurementSvg({ areas, spacing, rect: r, metrics, accentBlue });
    mountAndDeoverlapLabels(state.measurement, svg, labels, metrics);
  }

  /** @param {{ selector: string, route?: string }} payload */
  function measureElement({ selector, route }) {
    if (route !== undefined && cleanURL() !== route) return null;
    const element = typeof selector === 'string' && selector ? find(selector) : null;
    if (!element || !element.isConnected) return null;
    const { x, y, width: w, height: h } = element.getBoundingClientRect();
    if (!(w > 0 && h > 0)) return null;
    const vw = Math.max(1, window.innerWidth || document.documentElement.clientWidth || 1);
    const vh = Math.max(1, window.innerHeight || document.documentElement.clientHeight || 1);
    const left = Math.max(0, x);
    const top = Math.max(0, y);
    const right = Math.min(vw, x + w);
    const bottom = Math.min(vh, y + h);
    const cw = right - left;
    const ch = bottom - top;
    if (!(cw > 0 && ch > 0)) return null;
    const computed = getComputedStyle(element);
    const corners = /** @type {const} */ (['borderTopLeftRadius', 'borderTopRightRadius', 'borderBottomRightRadius', 'borderBottomLeftRadius'])
      .map(key => parseFloat(computed[key]))
      .filter(Number.isFinite);
    const rawRadius = corners.length ? Math.max(...corners) : 0;
    const borderRadius = Math.max(0, Math.min(32, Math.min(cw, ch) / 2, rawRadius));
    return {
      selector,
      route: cleanURL(),
      rect: { x: left, y: top, w: cw, h: ch },
      viewport: { w: vw, h: vh },
      borderRadius,
    };
  }

  return { renderMeasurement, measureElement, invalidateLayoutSizeCache };
}
