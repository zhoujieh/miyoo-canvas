import { compareSpecificity, selectorSpecificity, splitSelectors } from './styles.js';

const pxRound = v => Math.round(v * 10) / 10;

export function computeElementSpacing(a, b) {
  const lines = [];
  const guides = [];
  const labels = [];
  if (!a || !b || a.width <= 0 || a.height <= 0 || b.width <= 0 || b.height <= 0) {
    return { lines, guides, labels };
  }
  const eps = 0.5;
  const pushLine = (axis, x1, y1, x2, y2, value) => {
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
    if (inner.top - outer.top > eps) pushLine('y', cx, outer.top, cx, inner.top, inner.top - outer.top);
    if (outer.bottom - inner.bottom > eps) pushLine('y', cx, inner.bottom, cx, outer.bottom, outer.bottom - inner.bottom);
    if (inner.left - outer.left > eps) pushLine('x', outer.left, cy, inner.left, cy, inner.left - outer.left);
    if (outer.right - inner.right > eps) pushLine('x', inner.right, cy, outer.right, cy, outer.right - inner.right);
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
    pushLine('x', x1, y, x2, y, x2 - x1);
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
    pushLine('y', x, y1, x, y2, y2 - y1);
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
      pushLine('x', Math.min(a.left, b.left), cy, Math.max(a.left, b.left), cy, Math.abs(a.left - b.left));
    }
    if (Math.abs(a.right - b.right) > eps) {
      pushLine('x', Math.min(a.right, b.right), cy, Math.max(a.right, b.right), cy, Math.abs(a.right - b.right));
    }
    if (Math.abs(a.top - b.top) > eps) {
      pushLine('y', cx, Math.min(a.top, b.top), cx, Math.max(a.top, b.top), Math.abs(a.top - b.top));
    }
    if (Math.abs(a.bottom - b.bottom) > eps) {
      pushLine('y', cx, Math.min(a.bottom, b.bottom), cx, Math.max(a.bottom, b.bottom), Math.abs(a.bottom - b.bottom));
    }
  }

  return { lines, guides, labels };
}

export function installMeasureModule(ctx) {
  let measureSignature = '';

  function resolveAuthorLength(el, prop, depth = 0) {
    if (!el || el.nodeType !== 1 || depth > 16) return null;
    const inlineVal = el.style?.getPropertyValue(prop)?.trim().toLowerCase() ?? '';
    const inlineImportant = el.style?.getPropertyPriority(prop) === 'important';
    if (inlineVal && inlineImportant) {
      if (inlineVal === 'initial' || inlineVal === 'unset') return 'auto';
      if (inlineVal === 'inherit') return resolveAuthorLength(el.parentElement, prop, depth + 1);
      if (/\bvar\s*\(|^revert/.test(inlineVal)) return null;
      return inlineVal;
    }

    let bestImp = null, bestNorm = null, order = 0;
    const visited = new Set();
    function record(value, priority, specificity) {
      const candidate = { value, specificity, order };
      if (priority === 'important') {
        if (!bestImp || compareSpecificity(specificity, bestImp.specificity) >= 0) bestImp = candidate;
      } else if (!bestNorm || compareSpecificity(specificity, bestNorm.specificity) >= 0) {
        bestNorm = candidate;
      }
    }
    function scanRules(rules) {
      for (let i = 0; rules && i < rules.length; i += 1) {
        const rule = rules[i];
        if (rule.type === 1 && rule.style) {
          order += 1;
          const raw = rule.style.getPropertyValue(prop)?.trim().toLowerCase();
          if (raw) {
            let matched = false;
            try { matched = el.matches(rule.selectorText); } catch {}
            if (matched) {
              let maxSpec = [0, 0, 0];
              for (const s of splitSelectors(rule.selectorText)) {
                try {
                  if (!el.matches(s)) continue;
                  const spec = selectorSpecificity(s);
                  if (compareSpecificity(spec, maxSpec) > 0) maxSpec = spec;
                } catch {}
              }
              record(raw, rule.style.getPropertyPriority(prop), maxSpec);
            }
          }
        } else if (rule.type === 3 && rule.styleSheet) {
          if (!scanSheet(rule.styleSheet)) return false;
        } else if (rule.type === 4) {
          const cond = rule.conditionText || rule.media?.mediaText;
          if (!cond || matchMedia(cond).matches) { if (!scanRules(rule.cssRules)) return false; }
        } else if (rule.type === 12) {
          if (rule.conditionText && CSS.supports(rule.conditionText)) { if (!scanRules(rule.cssRules)) return false; }
        } else if (rule.cssRules) {
          if (!scanRules(rule.cssRules)) return false;
        }
      }
      return true;
    }
    function scanSheet(sheet) {
      if (!sheet || sheet.disabled || visited.has(sheet)) return true;
      visited.add(sheet);
      let rules;
      try { rules = sheet.cssRules; } catch { return false; }
      return scanRules(rules);
    }
    for (const sheet of document.styleSheets) {
      if (!scanSheet(sheet)) return null;
    }

    const chosen = bestImp ? bestImp.value : inlineVal || bestNorm?.value || 'auto';
    if (chosen === 'initial' || chosen === 'unset') return 'auto';
    if (chosen === 'inherit') return resolveAuthorLength(el.parentElement, prop, depth + 1);
    if (/\bvar\s*\(|^revert/.test(chosen)) return null;
    return chosen;
  }

  function hasDefiniteHeight(el, depth = 0) {
    if (!el || el.nodeType !== 1 || depth > 32) return false;
    if (el === document.documentElement) return true;
    const h = resolveAuthorLength(el, 'height');
    if (h === null) return false;
    if (/^(auto|fit-content|max-content|min-content)$/.test(h)) {
      const parent = el.parentElement;
      if (!parent) return false;
      const ps = getComputedStyle(parent), s = getComputedStyle(el);
      if (/^(inline-)?flex$/.test(ps.display) && !['absolute', 'fixed'].includes(s.position)) {
        const isCol = ps.flexDirection.startsWith('column');
        if ((isCol && Number.parseFloat(s.flexGrow) > 0) || (!isCol && s.alignSelf === 'stretch')) {
          return hasDefiniteHeight(parent, depth + 1);
        }
      }
      return false;
    }
    if (h.endsWith('%')) return hasDefiniteHeight(el.parentElement, depth + 1);
    return true;
  }

  function layoutSizeMode(el, s) {
    const aw = resolveAuthorLength(el, 'width'), ah = resolveAuthorLength(el, 'height');
    const parent = el.parentElement, ps = parent ? getComputedStyle(parent) : null;
    const inFlow = !['absolute', 'fixed'].includes(s.position);
    const isFlexItem = Boolean(ps && /^(inline-)?flex$/.test(ps.display) && inFlow);
    const isRowFlex = isFlexItem && ps.flexDirection.startsWith('row');
    const isColFlex = isFlexItem && ps.flexDirection.startsWith('column');
    const flexGrow = Number.parseFloat(s.flexGrow) || 0;
    const isReplaced = el.matches('img,svg,video,canvas,iframe,input,textarea,select');

    let wMode = '';
    if (aw !== null) {
      if (isRowFlex && flexGrow > 0) wMode = 'Fill';
      else if (aw === '100%') wMode = 'Fill';
      else if (/^(fit-content|max-content|min-content)$/.test(aw)) wMode = 'Hug';
      else if (aw === 'auto') {
        if (!inFlow || s.float !== 'none' || /^(inline-block|inline-flex|inline-grid|table|inline-table)$/.test(s.display)) {
          wMode = 'Hug';
        } else if (isRowFlex) {
          wMode = 'Hug';
        } else if (isColFlex) {
          wMode = (s.alignSelf === 'stretch' || (s.alignSelf === 'auto' && /^(stretch|normal)$/.test(ps.alignItems))) ? 'Fill' : 'Hug';
        } else if (!isReplaced && /^(block|flex|grid|list-item|flow-root)$/.test(s.display)) {
          wMode = 'Fill';
        }
      }
    }

    let hMode = '';
    if (ah !== null) {
      if (isColFlex && flexGrow > 0) hMode = 'Fill';
      else if (isRowFlex && ah === 'auto' && s.alignSelf === 'stretch') hMode = 'Fill';
      else if (ah === '100%') {
        if (hasDefiniteHeight(parent)) hMode = 'Fill';
      } else if (/^(auto|fit-content|max-content|min-content)$/.test(ah)) {
        if (!isReplaced || ah !== 'auto') hMode = 'Hug';
      }
    }

    return [wMode, hMode];
  }

  function renderMeasurement() {
    const el = (ctx.canvasTool === 'edit' || ctx.locatingElement) && ctx.editTarget;
    if (!el || !ctx.visible(el)) {
      if (measureSignature) { ctx.measurement.replaceChildren(); measureSignature = ''; }
      return;
    }
    // Axis-aligned boxes only: a rotated or skewed ancestor cannot be represented by rectangular bands.
    for (let node = el; node; node = node.parentElement) {
      const transform = getComputedStyle(node).transform;
      if (transform !== 'none') {
        try {
          const m = new DOMMatrixReadOnly(transform);
          if (Math.abs(m.b) > 0.001 || Math.abs(m.c) > 0.001 || m.a <= 0 || m.d <= 0) {
            ctx.measurement.replaceChildren();
            measureSignature = '';
            return;
          }
        } catch {
          ctx.measurement.replaceChildren();
          measureSignature = '';
          return;
        }
      }
    }
    const s = getComputedStyle(el), r = el.getBoundingClientRect();
    if (r.right <= 0 || r.bottom <= 0 || r.left >= innerWidth || r.top >= innerHeight) {
      ctx.measurement.replaceChildren();
      measureSignature = '';
      return;
    }
    const n = v => Number.parseFloat(v) || 0, px = v => Math.round(v * 10) / 10;
    const p = { top: n(s.paddingTop), right: n(s.paddingRight), bottom: n(s.paddingBottom), left: n(s.paddingLeft) };
    const b = { top: n(s.borderTopWidth), right: n(s.borderRightWidth), bottom: n(s.borderBottomWidth), left: n(s.borderLeftWidth) };
    const width = s.width === 'auto' ? el.offsetWidth : n(s.width) + (s.boxSizing === 'border-box' ? 0 : p.left + p.right + b.left + b.right);
    const height = s.height === 'auto' ? el.offsetHeight : n(s.height) + (s.boxSizing === 'border-box' ? 0 : p.top + p.bottom + b.top + b.bottom);
    if (!(width > 0 && height > 0)) { ctx.measurement.replaceChildren(); measureSignature = ''; return; }
    const sx = r.width / width, sy = r.height / height;
    const inner = { left: r.left + b.left * sx, right: r.right - b.right * sx, top: r.top + b.top * sy, bottom: r.bottom - b.bottom * sy };
    const areas = [], labels = [];
    function area(kind, x, y, w, h, value) {
      if (w <= 0 || h <= 0) return;
      areas.push({ kind, x, y, w, h });
      labels.push({ kind, x: x + w / 2, y: y + h / 2, text: value });
    }
    area('padding', inner.left, inner.top, inner.right - inner.left, p.top * sy, String(px(p.top)));
    area('padding', inner.left, inner.bottom - p.bottom * sy, inner.right - inner.left, p.bottom * sy, String(px(p.bottom)));
    area('padding', inner.left, inner.top + p.top * sy, p.left * sx, Math.max(0, inner.bottom - inner.top - (p.top + p.bottom) * sy), String(px(p.left)));
    area('padding', inner.right - p.right * sx, inner.top + p.top * sy, p.right * sx, Math.max(0, inner.bottom - inner.top - (p.top + p.bottom) * sy), String(px(p.right)));
    const isFlex = /^(inline-)?flex$/.test(s.display), isGrid = /^(inline-)?grid$/.test(s.display);
    if (isFlex || isGrid) {
      const children = [...el.children].filter(child => {
        const cs = getComputedStyle(child);
        return ctx.visible(child) && cs.display !== 'contents' && !['absolute', 'fixed'].includes(cs.position);
      }).slice(0, 100)
        .map(child => ({ rect: child.getBoundingClientRect(), style: getComputedStyle(child) }));
      for (const axis of ['x', 'y']) {
        if (isFlex && axis !== (s.flexDirection.startsWith('row') ? 'x' : 'y')) continue;
        const sorted = [...children].sort((a, c) => axis === 'x' ? a.rect.left - c.rect.left : a.rect.top - c.rect.top);
        const used = new Set();
        for (const a of sorted) {
          let best = null;
          for (const c of sorted) {
            if (a === c) continue;
            const crossStart = axis === 'x' ? Math.max(a.rect.top, c.rect.top) : Math.max(a.rect.left, c.rect.left);
            const crossEnd = axis === 'x' ? Math.min(a.rect.bottom, c.rect.bottom) : Math.min(a.rect.right, c.rect.right);
            const start = axis === 'x' ? a.rect.right + n(a.style.marginRight) * sx : a.rect.bottom + n(a.style.marginBottom) * sy;
            const end = axis === 'x' ? c.rect.left - n(c.style.marginLeft) * sx : c.rect.top - n(c.style.marginTop) * sy;
            if (crossEnd <= crossStart || end - start <= 0.5) continue;
            if (!best || end - start < best.length) best = { start, end, crossStart, crossEnd, length: end - start };
          }
          if (!best) continue;
          const scale = axis === 'x' ? sx : sy, actual = best.length / scale, declared = n(axis === 'x' ? s.columnGap : s.rowGap);
          const auto = isFlex && /^(space-between|space-around|space-evenly)$/.test(s.justifyContent) && actual > declared + 0.5;
          if (!auto && (declared <= 0 || Math.abs(actual - declared) > 0.75)) continue;
          const key = [axis, Math.round(best.start), Math.round(best.end), Math.round(best.crossStart), Math.round(best.crossEnd)].join(':');
          if (used.has(key)) continue;
          used.add(key);
          const text = auto ? '自动' : String(px(actual));
          if (axis === 'x') area('gap', best.start, best.crossStart, best.length, best.crossEnd - best.crossStart, text);
          else area('gap', best.crossStart, best.start, best.crossEnd - best.crossStart, best.length, text);
        }
      }
    }
    const [wMode, hMode] = layoutSizeMode(el, s);
    const dimText = (v, mode) => mode ? px(v) + ' ' + mode : String(px(v));
    labels.unshift({ kind: 'size', x: r.left, y: r.top, text: dimText(width, wMode) + ' × ' + dimText(height, hMode) });
    const hoverEl = ctx.canvasTool === 'edit' && ctx.canvasHover && ctx.canvasHover !== el && ctx.canvasHover.isConnected && ctx.visible(ctx.canvasHover)
      ? ctx.canvasHover
      : null;
    const hr = hoverEl ? hoverEl.getBoundingClientRect() : null;
    const spacing = hr && hr.width > 0 && hr.height > 0 ? computeElementSpacing(r, hr) : { lines: [], guides: [], labels: [] };
    for (const label of spacing.labels) labels.push(label);
    const metrics = ctx.canvasMetrics;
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
    const fragment = document.createDocumentFragment();
    const ns = 'http://www.w3.org/2000/svg', svg = document.createElementNS(ns, 'svg');
    svg.setAttribute('width', '100%');
    svg.setAttribute('height', '100%');
    svg.style.cssText = 'position:fixed;inset:0;overflow:hidden;pointer-events:none';
    const defs = document.createElementNS(ns, 'defs'), dx = 1 / (metrics.sx * metrics.dpr), dy = 1 / (metrics.sy * metrics.dpr);
    for (const [kind, color] of [['padding', ctx.accentBlue], ['gap', '#d932b9']]) {
      const pattern = document.createElementNS(ns, 'pattern');
      pattern.id = 'measure-' + kind;
      pattern.setAttribute('patternUnits', 'userSpaceOnUse');
      pattern.setAttribute('width', 8 * dx);
      pattern.setAttribute('height', 8 * dy);
      const background = document.createElementNS(ns, 'rect');
      background.setAttribute('width', 8 * dx);
      background.setAttribute('height', 8 * dy);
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
      const rect = document.createElementNS(ns, 'rect');
      for (const [k, v] of Object.entries({ x: a.x, y: a.y, width: a.w, height: a.h })) rect.setAttribute(k, v);
      rect.setAttribute('fill', `url(#measure-${a.kind})`);
      svg.append(rect);
    }
    const snapX = x => (Math.round((metrics.x + x * metrics.sx) * metrics.dpr) / metrics.dpr - metrics.x) / metrics.sx;
    const snapY = y => (Math.round((metrics.y + y * metrics.sy) * metrics.dpr) / metrics.dpr - metrics.y) / metrics.sy;
    const left = snapX(r.left), right = snapX(r.right), top = snapY(r.top), bottom = snapY(r.bottom);
    for (const box of [{ x: left, y: top, width: right - left, height: dy }, { x: left, y: bottom - dy, width: right - left, height: dy }, { x: left, y: top, width: dx, height: bottom - top }, { x: right - dx, y: top, width: dx, height: bottom - top }]) {
      const rect = document.createElementNS(ns, 'rect');
      for (const [k, v] of Object.entries(box)) rect.setAttribute(k, Math.max(k === 'width' || k === 'height' ? 0 : -Infinity, v));
      rect.setAttribute('fill', '#9533ec');
      svg.append(rect);
    }
    for (const g of spacing.guides) {
      const guide = document.createElementNS(ns, 'line');
      guide.setAttribute('x1', snapX(g.x1));
      guide.setAttribute('y1', snapY(g.y1));
      guide.setAttribute('x2', snapX(g.x2));
      guide.setAttribute('y2', snapY(g.y2));
      guide.setAttribute('stroke', ctx.accentBlue);
      guide.setAttribute('stroke-width', String(Math.max(dx, dy)));
      guide.setAttribute('stroke-dasharray', `${3 * dx} ${3 * dx}`);
      guide.setAttribute('opacity', '0.75');
      svg.append(guide);
    }
    const capX = 3 * dx;
    const capY = 3 * dy;
    for (const l of spacing.lines) {
      const x1 = snapX(l.x1), y1 = snapY(l.y1), x2 = snapX(l.x2), y2 = snapY(l.y2);
      const line = document.createElementNS(ns, 'line');
      line.setAttribute('x1', x1);
      line.setAttribute('y1', y1);
      line.setAttribute('x2', x2);
      line.setAttribute('y2', y2);
      line.setAttribute('stroke', ctx.accentBlue);
      line.setAttribute('stroke-width', String(Math.max(dx, dy)));
      line.setAttribute('data-spacing-axis', l.axis);
      svg.append(line);
      for (const [cx, cy] of [[x1, y1], [x2, y2]]) {
        const cap = document.createElementNS(ns, 'line');
        cap.setAttribute('x1', l.axis === 'x' ? cx : cx - capX);
        cap.setAttribute('y1', l.axis === 'x' ? cy - capY : cy);
        cap.setAttribute('x2', l.axis === 'x' ? cx : cx + capX);
        cap.setAttribute('y2', l.axis === 'x' ? cy + capY : cy);
        cap.setAttribute('stroke', ctx.accentBlue);
        cap.setAttribute('stroke-width', String(Math.max(dx, dy)));
        svg.append(cap);
      }
    }
    fragment.append(svg);
    const invX = 1 / metrics.sx, invY = 1 / metrics.sy;
    for (const label of labels) {
      const div = document.createElement('div');
      div.className = 'measure-label ' + label.kind;
      div.textContent = label.text;
      Object.assign(div.style, { left: label.x + 'px', top: label.y + 'px' });
      if (label.kind === 'size' || label.kind === 'spacing') div.style.transform = `scale(${invX},${invY})`;
      fragment.append(div);
    }
    ctx.measurement.replaceChildren(fragment);
    const occupied = [];
    for (const [index, node] of [...ctx.measurement.querySelectorAll('.measure-label')].entries()) {
      const anchor = labels[index], isSize = anchor.kind === 'size', isScaled = isSize || anchor.kind === 'spacing';
      const scaleX = isScaled ? invX : 1, scaleY = isScaled ? invY : 1;
      const nodeW = node.offsetWidth * scaleX, nodeH = node.offsetHeight * scaleY;
      const anchorX = anchor.x, anchorY = isSize ? anchor.y - nodeH - 2 * scaleY : anchor.y;
      const nodeLeft = Math.max(0, Math.min(innerWidth - nodeW, isSize ? anchorX : anchorX - nodeW / 2));
      const base = Math.max(0, Math.min(innerHeight - nodeH, isSize ? anchorY : anchorY - nodeH / 2));
      let nodeTop = base;
      const overlaps = y => occupied.some(item => nodeLeft < item.right + 2 * scaleX && nodeLeft + nodeW > item.left - 2 * scaleX && y < item.bottom + 2 * scaleY && y + nodeH > item.top - 2 * scaleY);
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

  function measureElement({ selector, route }) {
    if (route !== undefined && ctx.cleanURL() !== route) return null;
    const element = typeof selector === 'string' && selector ? ctx.find(selector) : null;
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
    const corners = ['borderTopLeftRadius', 'borderTopRightRadius', 'borderBottomRightRadius', 'borderBottomLeftRadius']
      .map(key => parseFloat(computed[key]))
      .filter(Number.isFinite);
    const rawRadius = corners.length ? Math.max(...corners) : 0;
    const borderRadius = Math.max(0, Math.min(32, Math.min(cw, ch) / 2, rawRadius));
    return {
      selector,
      route: ctx.cleanURL(),
      rect: { x: left, y: top, w: cw, h: ch },
      viewport: { w: vw, h: vh },
      borderRadius,
    };
  }

  async function captureSnapshot() {
    await Promise.race([document.fonts?.ready, new Promise(resolve => setTimeout(resolve, 100))]).catch(() => {});
    const width = Math.max(1, Math.round(window.innerWidth || document.documentElement.clientWidth || 390));
    const height = Math.max(1, Math.round(window.innerHeight || document.documentElement.clientHeight || 844));
    const scale = Math.min(1, 1200 / Math.max(width, height));
    const outW = Math.max(1, Math.round(width * scale));
    const outH = Math.max(1, Math.round(height * scale));
    const origRoot = document.documentElement;
    const root = origRoot.cloneNode(true);

    const syncFields = (origSelector, apply) => {
      const origNodes = origRoot.querySelectorAll(origSelector);
      const cloneNodes = root.querySelectorAll(origSelector);
      const count = Math.min(origNodes.length, cloneNodes.length);
      for (let i = 0; i < count; i++) apply(origNodes[i], cloneNodes[i]);
    };

    syncFields('input', (orig, clone) => {
      if (orig.type === 'checkbox' || orig.type === 'radio') {
        if (orig.checked) clone.setAttribute('checked', '');
        else clone.removeAttribute('checked');
      } else if (orig.type !== 'file') {
        clone.setAttribute('value', orig.value);
      }
    });
    syncFields('textarea', (orig, clone) => {
      clone.textContent = orig.value;
    });
    syncFields('select', (orig, clone) => {
      const origOpts = orig.querySelectorAll('option');
      const cloneOpts = clone.querySelectorAll('option');
      const count = Math.min(origOpts.length, cloneOpts.length);
      for (let i = 0; i < count; i++) {
        if (origOpts[i].selected) cloneOpts[i].setAttribute('selected', '');
        else cloneOpts[i].removeAttribute('selected');
      }
    });
    syncFields('canvas', (orig, clone) => {
      try {
        const dataUrl = orig.toDataURL('image/png');
        const img = document.createElement('img');
        img.setAttribute('src', dataUrl);
        if (clone.hasAttribute('class')) img.setAttribute('class', clone.getAttribute('class'));
        if (clone.hasAttribute('style')) img.setAttribute('style', clone.getAttribute('style'));
        img.style.width = (orig.clientWidth || orig.width) + 'px';
        img.style.height = (orig.clientHeight || orig.height) + 'px';
        clone.replaceWith(img);
      } catch { /* 跨域画布不可导出时忽略。 */ }
    });
    syncFields('img', (orig, clone) => {
      clone.removeAttribute('srcset');
      clone.removeAttribute('loading');
      if (!orig.complete || !orig.naturalWidth || !orig.naturalHeight) return;
      const src = orig.currentSrc || orig.getAttribute('src') || '';
      if (src.startsWith('data:')) return;
      try {
        const maxDim = 1200;
        const imgScale = Math.min(1, maxDim / Math.max(orig.naturalWidth, orig.naturalHeight));
        const c = document.createElement('canvas');
        c.width = Math.max(1, Math.round(orig.naturalWidth * imgScale));
        c.height = Math.max(1, Math.round(orig.naturalHeight * imgScale));
        c.getContext('2d').drawImage(orig, 0, 0, c.width, c.height);
        clone.setAttribute('src', c.toDataURL('image/webp', 0.85));
      } catch {
        clone.removeAttribute('src');
      }
    });

    const readRules = sheet => {
      let out = '';
      let rules;
      try { rules = sheet.cssRules; } catch { return ''; }
      if (!rules) return '';
      for (const rule of rules) {
        if (rule.type === 3 && rule.styleSheet) out += readRules(rule.styleSheet) + '\n';
        else out += rule.cssText + '\n';
      }
      return out;
    };
    syncFields('link[rel~="stylesheet"]', (orig, clone) => {
      const css = orig.sheet ? readRules(orig.sheet) : '';
      if (!css) return;
      const style = document.createElement('style');
      style.textContent = css;
      clone.replaceWith(style);
    });

    for (const node of root.querySelectorAll('script,noscript,iframe,picture > source,' + ctx.miyooOverlaySelector)) node.remove();
    root.removeAttribute('data-miyoo-comment-pointer');
    root.removeAttribute('data-miyoo-canvas-pick');
    for (const node of root.querySelectorAll('[data-miyoo-canvas-hover],[data-miyoo-canvas-selected]')) {
      node.removeAttribute('data-miyoo-canvas-hover');
      node.removeAttribute('data-miyoo-canvas-selected');
    }
    root.setAttribute('xmlns', 'http://www.w3.org/1999/xhtml');
    root.style.width = width + 'px';
    root.style.height = height + 'px';
    root.style.overflow = 'hidden';
    if (window.scrollX || window.scrollY) {
      const cloneBody = root.querySelector('body');
      if (cloneBody && document.body) {
        const cs = getComputedStyle(document.body);
        cloneBody.style.marginTop = (parseFloat(cs.marginTop || '0') - window.scrollY) + 'px';
        cloneBody.style.marginLeft = (parseFloat(cs.marginLeft || '0') - window.scrollX) + 'px';
      }
    }

    const svgNS = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(svgNS, 'svg');
    svg.setAttribute('width', String(width));
    svg.setAttribute('height', String(height));
    svg.setAttribute('viewBox', `0 0 ${width} ${height}`);
    const foreign = document.createElementNS(svgNS, 'foreignObject');
    foreign.setAttribute('x', '0');
    foreign.setAttribute('y', '0');
    foreign.setAttribute('width', String(width));
    foreign.setAttribute('height', String(height));
    foreign.appendChild(root);
    svg.appendChild(foreign);

    const xml = new XMLSerializer().serializeToString(svg);
    // 浏览器用 blob: SVG 绘入 canvas 会触发污染，改用 data: URL 避免 SecurityError。
    const svgUrl = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(xml);
    const rootBg = getComputedStyle(origRoot).backgroundColor;
    const bodyBg = document.body ? getComputedStyle(document.body).backgroundColor : 'rgba(0, 0, 0, 0)';
    const transparent = color => !color || color === 'transparent' || color === 'rgba(0, 0, 0, 0)';
    const bgColor = transparent(rootBg) && transparent(bodyBg)
      ? (ctx.boardTheme === 'dark' ? '#111111' : '#ffffff')
      : null;
    try {
      const img = new Image();
      img.decoding = 'sync';
      img.src = svgUrl;
      await img.decode();
      const canvas = document.createElement('canvas');
      canvas.width = outW;
      canvas.height = outH;
      const context2d = canvas.getContext('2d');
      if (bgColor) {
        context2d.fillStyle = bgColor;
        context2d.fillRect(0, 0, outW, outH);
      }
      context2d.drawImage(img, 0, 0, outW, outH);
      const blob = await new Promise(resolve => canvas.toBlob(resolve, 'image/webp', 0.84));
      if (!blob) return null;
      return { mime: blob.type || 'image/webp', bytes: new Uint8Array(await blob.arrayBuffer()) };
    } catch {
      return { svgXml: xml, outW, outH, bgColor };
    }
  }

  ctx.renderMeasurement = renderMeasurement;
  ctx.measureElement = measureElement;
  ctx.captureSnapshot = captureSnapshot;
}
