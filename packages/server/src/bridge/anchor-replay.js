import { BRIDGE_COMMANDS, BRIDGE_PAGE_TYPES } from '@miyoo/schema/bridge-messages';
import {
  MAX_ANCHOR_TRAIL_STEPS, MAX_CROP_BYTES, classifyClasses, isEphemeralId,
  normalizeAnchorRouteKey, normalizeElementAnchor, sanitizeAnchorRoute, sanitizeSourceHint,
} from '@miyoo/schema/element-anchor';
import { installReplayWriteGuard } from './replay-write-guard.js';

export { installReplayWriteGuard };

const CROP_CONTEXT_PADDING = 24;
const CROP_STYLE_PROPS = [
  'display', 'position', 'box-sizing', 'width', 'height', 'margin', 'padding',
  'background', 'background-color', 'background-image', 'color', 'font', 'font-family',
  'font-size', 'font-weight', 'line-height', 'text-align', 'letter-spacing',
  'border', 'border-radius', 'box-shadow', 'opacity', 'overflow',
  'flex-direction', 'align-items', 'justify-content', 'gap', 'grid-template-columns',
];

function safeQueryAll(selector, root = document) {
  if (!selector || !root || typeof root.querySelectorAll !== 'function') return [];
  try { return [...root.querySelectorAll(selector)]; } catch { return []; }
}

const getNormalizedNodeText = node => (node?.getAttribute?.('aria-label') || node?.textContent || '').trim().replace(/\s+/g, ' ').slice(0, 160);

function dispatchSyntheticClick(target) {
  if (!target) return;
  const initDown = { button: 0, buttons: 1, bubbles: true, cancelable: true, composed: true };
  const initUp = { button: 0, buttons: 0, bubbles: true, cancelable: true, composed: true };
  const emit = (Ctor, type, init) => {
    try { if (typeof Ctor === 'function') target.dispatchEvent?.(new Ctor(type, init)); } catch { /* ignore */ }
  };
  emit(typeof PointerEvent === 'function' ? PointerEvent : null, 'pointerdown', initDown);
  emit(typeof MouseEvent === 'function' ? MouseEvent : null, 'mousedown', initDown);
  emit(typeof PointerEvent === 'function' ? PointerEvent : null, 'pointerup', initUp);
  emit(typeof MouseEvent === 'function' ? MouseEvent : null, 'mouseup', initUp);
  if (typeof target.click === 'function') target.click();
  else emit(typeof MouseEvent === 'function' ? MouseEvent : null, 'click', initUp);
}

const cssEscape = value => (typeof CSS !== 'undefined' && typeof CSS.escape === 'function' ? CSS.escape(value) : String(value ?? '').replace(/([^\w-])/g, '\\$1'));
const hasHighResClock = () => typeof performance !== 'undefined' && typeof performance.now === 'function';
const nowMs = () => (hasHighResClock() ? performance.now() : Date.now());

export function compactSemanticClasses(node, { maxLen = 64, maxCount = 3, preserveShortFull = false } = {}) {
  const list = node?.classList ? [...node.classList] : [];
  if (!list.length) return { css: '', semanticClasses: [], utilityHints: [] };
  const { semanticClasses, utilityHints } = classifyClasses(list, { maxSemantic: maxCount + 1, maxUtilityHints: 6 });
  if (preserveShortFull && list.length <= 4) {
    const full = list.map(name => '.' + cssEscape(name)).join('');
    if (full.length <= maxLen) {
      return { css: full, semanticClasses, utilityHints };
    }
  }
  let css = '';
  let count = 0;
  for (const name of semanticClasses) {
    if (count >= maxCount) break;
    const part = '.' + cssEscape(name);
    if (css.length + part.length > maxLen) continue;
    css += part;
    count += 1;
  }
  return { css, semanticClasses, utilityHints };
}

export function buildSafeSelector(element, findFn = null, { preserveShortFull = false } = {}) {
  if (!element || element === document.body) return 'body';
  if (element === document.documentElement) return 'html';
  const matchesUnique = candidate => {
    try {
      const hit = findFn ? findFn(candidate) : document.querySelector(candidate);
      return hit === element && document.querySelectorAll(candidate).length === 1;
    } catch {
      return false;
    }
  };
  if (element.id && !isEphemeralId(element.id)) {
    const idSel = '#' + cssEscape(element.id);
    if (matchesUnique(idSel)) return idSel;
  }
  const testId = element.getAttribute?.('data-testid');
  if (testId && testId.trim()) {
    const tidSel = '[data-testid="' + cssEscape(testId.trim()) + '"]';
    if (matchesUnique(tidSel)) return tidSel;
  }
  let path = '';
  let depth = 0;
  for (let node = element; node && depth < 12; node = node.parentElement, depth += 1) {
    const tag = cssEscape(node.localName || String(node.tagName || 'div').toLowerCase());
    const { css: classes } = compactSemanticClasses(node, { preserveShortFull });
    const siblings = [...(node.parentElement?.children ?? [])].filter(
      sibling => (sibling.localName || sibling.tagName) === (node.localName || node.tagName),
    );
    const suffix = siblings.length > 1 ? ':nth-of-type(' + (siblings.indexOf(node) + 1) + ')' : '';
    const tail = path ? ' > ' + path : '';
    if (node !== element) {
      let anchor = null;
      if (node.id && !isEphemeralId(node.id)) anchor = '#' + cssEscape(node.id);
      else if (node.getAttribute?.('data-testid')) {
        anchor = '[data-testid="' + cssEscape(node.getAttribute('data-testid')) + '"]';
      }
      if (anchor && matchesUnique(anchor + tail)) return anchor + tail;
    }
    if (classes && matchesUnique(tag + classes + tail)) return tag + classes + tail;
    path = tag + classes + suffix + tail;
    if (matchesUnique(path)) return path;
    if (node.parentElement === document.body) {
      const bodyPath = 'body > ' + path;
      if (matchesUnique(bodyPath)) return bodyPath;
      return bodyPath;
    }
  }
  return path || null;
}

function parseReact19DebugStack(debugStack) {
  const raw = typeof debugStack === 'string'
    ? debugStack
    : (typeof debugStack?.stack === 'string' ? debugStack.stack : '');
  if (!raw) return null;
  const lines = raw.split('\n');
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line || line.startsWith('Error')) continue;
    if (/node_modules|react-dom|scheduler|jsx-(?:dev-)?runtime/i.test(line)) continue;
    const parenMatch = /\(([^()\s]+):(\d+):(\d+)\)/.exec(line)
      ?? /\bat\s+([^\s()]+):(\d+):(\d+)/.exec(line)
      ?? /([^\s()]+):(\d+):(\d+)/.exec(line);
    if (!parenMatch) continue;
    return {
      file: parenMatch[1],
      line: Number.parseInt(parenMatch[2], 10) || null,
      column: Number.parseInt(parenMatch[3], 10) || null,
    };
  }
  return null;
}

function readReactComponentName(fiber) {
  const type = fiber?.type ?? fiber?.elementType;
  if (!type) return null;
  if (typeof type === 'string') return null;
  const name = type.displayName || type.name || type.render?.displayName || type.render?.name || type.type?.displayName || type.type?.name;
  if (typeof name !== 'string' || !name.trim()) return null;
  if (/^(?:Fragment|Suspense|Profiler|StrictMode|Provider|Consumer|Context)$/i.test(name)) return null;
  return name.trim();
}

/**
 * 落点单次同步提取 React 16–19（含 `_debugSource` 与 React 19 `_debugStack`）与 Vue 2/3 组件链及相对源码线索。
 * 严格预算 `< 0.5ms`，严禁在 `pointermove` 阶段调用。
 */
export function extractFrameworkSourceHint(element, { budgetMs = 0.5 } = {}) {
  if (!element || typeof element !== 'object') return null;
  // Date.now() 仅有 1ms 整数粒度，单次毫秒边界跳变会导致 0.5ms 预算提前失效；降级时钟下至少保留 1ms 窗口
  const effectiveBudgetMs = hasHighResClock() ? budgetMs : Math.max(budgetMs, 1);
  const deadline = nowMs() + effectiveBudgetMs;

  // 1) React 16-19 Fiber
  try {
    let fiberKey = null;
    for (const key of Object.keys(element)) {
      if (key.startsWith('__reactFiber$') || key.startsWith('__reactInternalInstance$')) {
        fiberKey = key;
        break;
      }
    }
    if (fiberKey) {
      let fiber = element[fiberKey];
      const components = [];
      let sourceLoc = null;
      for (let steps = 0; fiber && steps < 16 && nowMs() <= deadline; steps += 1, fiber = fiber.return) {
        const compName = readReactComponentName(fiber);
        if (compName && !components.includes(compName)) components.push(compName);
        if (!sourceLoc) {
          if (fiber._debugSource?.fileName) {
            sourceLoc = {
              file: fiber._debugSource.fileName,
              line: fiber._debugSource.lineNumber ?? null,
              column: fiber._debugSource.columnNumber ?? null,
            };
          } else if (fiber._debugStack) {
            sourceLoc = parseReact19DebugStack(fiber._debugStack);
          } else if (fiber._debugOwner?._debugSource?.fileName) {
            sourceLoc = {
              file: fiber._debugOwner._debugSource.fileName,
              line: fiber._debugOwner._debugSource.lineNumber ?? null,
              column: fiber._debugOwner._debugSource.columnNumber ?? null,
            };
          }
        }
        if (components.length >= 6 && sourceLoc) break;
      }
      if (components.length || sourceLoc) {
        return sanitizeSourceHint({
          framework: 'react',
          components,
          ...(sourceLoc ?? {}),
        });
      }
    }
  } catch { /* 忽略宿主框架内部属性读取异常 */ }

  // 2) Vue 3 (`__vueParentComponent`) / Vue 2 (`__vue__`)
  try {
    let vue3 = element.__vueParentComponent;
    if (vue3 && typeof vue3 === 'object') {
      const components = [];
      let file = null;
      for (let steps = 0; vue3 && steps < 16 && nowMs() <= deadline; steps += 1, vue3 = vue3.parent) {
        const type = vue3.type;
        const name = type?.__name || type?.name;
        if (typeof name === 'string' && name.trim() && !components.includes(name.trim())) {
          components.push(name.trim());
        }
        if (!file && typeof type?.__file === 'string' && type.__file.trim()) {
          file = type.__file.trim();
        }
        if (components.length >= 6 && file) break;
      }
      if (components.length || file) {
        return sanitizeSourceHint({ framework: 'vue', components, file });
      }
    }
    let vue2 = element.__vue__;
    if (vue2 && typeof vue2 === 'object') {
      const components = [];
      let file = null;
      for (let steps = 0; vue2 && steps < 16 && nowMs() <= deadline; steps += 1, vue2 = vue2.$parent) {
        const opts = vue2.$options;
        const name = opts?.name || opts?._componentTag;
        if (typeof name === 'string' && name.trim() && !components.includes(name.trim())) {
          components.push(name.trim());
        }
        if (!file && typeof opts?.__file === 'string' && opts.__file.trim()) {
          file = opts.__file.trim();
        }
        if (components.length >= 6 && file) break;
      }
      if (components.length || file) {
        return sanitizeSourceHint({ framework: 'vue', components, file });
      }
    }
  } catch { /* 忽略宿主框架内部属性读取异常 */ }

  return null;
}

function inlineNodeVisualStyles(origNode, cloneNode, depth = 0) {
  if (!origNode || !cloneNode || depth > 5) return;
  if (typeof getComputedStyle === 'function' && cloneNode.style?.setProperty) {
    try {
      const cs = getComputedStyle(origNode);
      for (const prop of CROP_STYLE_PROPS) {
        const val = cs.getPropertyValue?.(prop);
        if (val) cloneNode.style.setProperty(prop, val);
      }
    } catch { /* ignore */ }
  }
  const origChildren = origNode.children;
  const cloneChildren = cloneNode.children;
  if (origChildren && cloneChildren) {
    const count = Math.min(origChildren.length, cloneChildren.length, 40);
    for (let i = 0; i < count; i += 1) {
      inlineNodeVisualStyles(origChildren[i], cloneChildren[i], depth + 1);
    }
  }
}

/**
 * 异步局部裁剪小图（<= 16 KiB WebP），脱离点击主线程热路径执行。
 * 复用 DOM 克隆 + 计算样式内联构造真实 SVG `foreignObject` 光栅化裁剪（外扩 24px 上下文边距）；
 * 跨域污染或非图形环境直接静默跳过，严禁回退绘制纯色假图。
 */
export function scheduleAsyncCropCapture(el, onReady) {
  if (typeof onReady !== 'function' || !el?.getBoundingClientRect) return;
  const run = () => {
    try {
      if (typeof document === 'undefined' || typeof document.createElement !== 'function') return;
      if (typeof el.cloneNode !== 'function') return;
      const ImageCtor = typeof Image === 'function' ? Image : (typeof window !== 'undefined' ? window.Image : null);
      const SerializerCtor = typeof XMLSerializer === 'function' ? XMLSerializer : (typeof window !== 'undefined' ? window.XMLSerializer : null);
      if (typeof ImageCtor !== 'function' || typeof SerializerCtor !== 'function') return;

      const rect = el.getBoundingClientRect();
      if (!(rect.width > 0 && rect.height > 0)) return;
      const pad = CROP_CONTEXT_PADDING;
      const w = Math.min(360, Math.max(32, Math.round(rect.width + pad * 2)));
      const h = Math.min(260, Math.max(24, Math.round(rect.height + pad * 2)));

      const clone = el.cloneNode(true);
      if (!clone) return;
      inlineNodeVisualStyles(el, clone, 0);
      if (clone.style?.setProperty) {
        clone.style.setProperty('margin', '0');
        clone.style.setProperty('box-sizing', 'border-box');
      }
      if (typeof clone.setAttribute === 'function') {
        clone.setAttribute('xmlns', 'http://www.w3.org/1999/xhtml');
      }

      const xhtml = new SerializerCtor().serializeToString(clone);
      if (!xhtml) return;
      const bg = (() => {
        try {
          const parentBg = el.parentElement ? getComputedStyle(el.parentElement).backgroundColor : '';
          return parentBg && parentBg !== 'rgba(0, 0, 0, 0)' && parentBg !== 'transparent' ? parentBg : '#ffffff';
        } catch {
          return '#ffffff';
        }
      })();

      const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}">`
        + `<foreignObject x="0" y="0" width="${w}" height="${h}">`
        + `<div xmlns="http://www.w3.org/1999/xhtml" style="width:${w}px;height:${h}px;padding:${pad}px;box-sizing:border-box;overflow:hidden;background:${bg};">${xhtml}</div>`
        + '</foreignObject></svg>';

      const canvas = document.createElement('canvas');
      if (!canvas?.getContext) return;
      canvas.width = w;
      canvas.height = h;
      const g = canvas.getContext('2d');
      if (!g || typeof g.drawImage !== 'function' || typeof canvas.toDataURL !== 'function') return;

      const img = new ImageCtor();
      img.onload = () => {
        try {
          g.clearRect?.(0, 0, w, h);
          g.drawImage(img, 0, 0, w, h);
          for (const quality of [0.72, 0.5]) {
            const dataUrl = canvas.toDataURL('image/webp', quality);
            if (typeof dataUrl !== 'string' || !dataUrl.startsWith('data:image/webp;base64,')) return;
            const b64 = dataUrl.slice('data:image/webp;base64,'.length);
            const bytes = Math.floor((b64.length * 3) / 4);
            if (bytes > 0 && bytes <= MAX_CROP_BYTES) {
              onReady({ mime: 'image/webp', width: w, height: h, bytes, dataUrl });
              return;
            }
          }
        } catch { /* 跨域污点 SecurityError 静默跳过 */ }
      };
      img.onerror = () => { /* 加载失败直接跳过 */ };
      img.src = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svg);
    } catch { /* 跨域污点或非图形环境安全降级，绝不画假图 */ }
  };
  if (typeof requestIdleCallback === 'function') {
    requestIdleCallback(run, { timeout: 300 });
  } else if (typeof setTimeout === 'function') {
    setTimeout(run, 0);
  }
}

export function installAnchorReplayModule(ctx) {
  const { wait, cleanURL } = ctx;

  function pushTrailStep(step) {
    if (!Array.isArray(ctx.trail)) ctx.trail = [];
    const last = ctx.trail[ctx.trail.length - 1];
    if (
      last
      && last.kind === step.kind
      && last.route === step.route
      && last.target?.css === step.target?.css
    ) {
      return;
    }
    ctx.trail.push(step);
    if (ctx.trail.length > MAX_ANCHOR_TRAIL_STEPS) {
      ctx.trail = ctx.trail.slice(-MAX_ANCHOR_TRAIL_STEPS);
    }
  }

  const routeKey = normalizeAnchorRouteKey;
  const isVisibleNode = node => Boolean(node && (!ctx.visible || ctx.visible(node)));

  function recordRouteTransition(prevRoute, nextRoute, meta = null) {
    const cleanNext = sanitizeAnchorRoute(nextRoute ?? cleanURL());
    if (prevRoute === cleanNext && !meta?.target && !meta?.overlay) return;
    const pending = ctx.pendingClick && (Date.now() - ctx.pendingClick.ts < 500) ? ctx.pendingClick : null;
    const target = meta?.target ?? pending?.target ?? null;
    const overlay = meta?.overlay ?? null;
    const last = Array.isArray(ctx.trail) ? ctx.trail[ctx.trail.length - 1] : null;
    if (last && last.kind === 'navigate' && routeKey(last.route) === routeKey(cleanNext)) {
      if (target && !last.target) { last.target = target; last.replayable = true; }
      if (overlay && !last.overlay) last.overlay = overlay;
      return;
    }
    if (prevRoute === cleanNext) return;
    pushTrailStep({
      kind: 'navigate',
      route: cleanNext,
      target,
      ...(overlay ? { overlay } : {}),
      replayable: Boolean(target),
      ts: Date.now(),
    });
  }

  const GENERIC_PRIMITIVE_CLASS_RE = /^(?:icon|lucide(?:-|$)|astryx-(?:icon|button|text|input|field|heading|surface|dialog|popover))$/i;

  function resolveByFingerprint(anchor, { allowHidden = true } = {}) {
    const elem = anchor.element ?? {};
    const target = anchor.target ?? {};
    const expectedTag = elem.tag || target.tag ? String(elem.tag || target.tag).toUpperCase() : null;
    const labelText = (elem.ariaLabel || elem.text || target.text || '').trim().replace(/\s+/g, ' ');
    let hiddenFallback = null;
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
    const pickBest = nodes => {
      if (!nodes.length) return null;
      const tagFiltered = expectedTag ? nodes.filter(node => !node?.tagName || node.tagName.toUpperCase() === expectedTag) : nodes;
      const pool = tagFiltered.length ? tagFiltered : nodes;
      const visPool = pool.filter(isVisibleNode);
      const visMatch = pickFromPool(visPool);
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
        } catch { /* Shadow DOM or invalid selector fallback */ }
      }
    }
    if (Array.isArray(elem.semanticClasses) && elem.semanticClasses.length && expectedTag) {
      const usableClasses = labelText
        ? elem.semanticClasses
        : elem.semanticClasses.filter(c => c && !GENERIC_PRIMITIVE_CLASS_RE.test(c));
      if (usableClasses.length) {
        const clsSel = `${expectedTag.toLowerCase()}${usableClasses.map(c => '.' + cssEscape(c)).join('')}`;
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

  function resolveSafeNavigationUrl(targetRoute) {
    if (typeof targetRoute !== 'string' || !targetRoute.startsWith('/') || targetRoute.startsWith('//')) {
      return { skip: true, href: null };
    }
    const hasRedacted = targetRoute.includes('[REDACTED]') || /%5BREDACTED%5D/i.test(targetRoute);
    let url;
    try {
      url = new URL(targetRoute, location.href);
    } catch {
      return { skip: true, href: null };
    }
    if (url.origin !== location.origin) return { skip: true, href: null };

    if (hasRedacted) {
      // 同路径保留当前会话参数，严禁跳往含 [REDACTED] 字面量的 URL
      if (url.pathname === location.pathname) {
        return { skip: true, href: null };
      }
      for (const [k, v] of [...url.searchParams.entries()]) {
        if (String(v).includes('[REDACTED]')) url.searchParams.delete(k);
      }
      if (url.hash && url.hash.includes('[REDACTED]')) url.hash = '';
    }
    try {
      const liveUrl = new URL(location.href);
      const liveTheme = liveUrl.searchParams.get('theme');
      if ((liveTheme === 'light' || liveTheme === 'dark') && url.searchParams.has('theme')) {
        url.searchParams.set('theme', liveTheme);
      }
    } catch { /* ignore */ }
    const hashOnly = url.pathname === location.pathname && url.search === location.search && url.hash !== location.hash;
    return { skip: false, href: url.href, relative: url.pathname + url.search + url.hash, hashOnly, hash: url.hash };
  }

  function resolveNextStepRoute(anchor, currentRoute) {
    const normalizedCurrent = routeKey(currentRoute);
    const targetRoute = anchor.topology?.route ? sanitizeAnchorRoute(anchor.topology.route) : '';
    const targetKey = routeKey(targetRoute);
    if (targetKey && normalizedCurrent === targetKey) return '';
    const chain = [];
    const keys = [];
    const appendUnique = rawRoute => {
      const route = rawRoute ? sanitizeAnchorRoute(rawRoute) : '';
      const key = routeKey(route);
      if (!key) return;
      const existingIdx = keys.indexOf(key);
      if (existingIdx >= 0) { chain.length = existingIdx + 1; keys.length = existingIdx + 1; chain[existingIdx] = route; }
      else { chain.push(route); keys.push(key); }
    };
    for (const step of anchor.trail ?? []) if (step?.kind === 'navigate') appendUnique(step.route);
    appendUnique(targetRoute);
    if (!chain.length) return '';
    const idx = normalizedCurrent ? keys.indexOf(normalizedCurrent) : -1;
    if (idx >= 0) return chain[idx + 1] ?? '';
    return keys[0] === normalizedCurrent ? (chain[1] ?? '') : chain[0];
  }

  function findRouteNavigationOpener(anchor, desiredRoute) {
    const desiredKey = routeKey(desiredRoute);
    if (!desiredKey) return null;
    for (const step of anchor.trail ?? []) {
      if (step?.kind === 'navigate' && step.target && routeKey(step.route) === desiredKey) {
        const el = resolveByFingerprint({ target: step.target, element: { selector: step.target.css, tag: step.target.tag, text: step.target.text, testId: step.target.testId } });
        if (isVisibleNode(el) && !ctx.isUnsafeReplayTarget?.(el)) return el;
      }
    }
    for (const link of safeQueryAll('a[href]')) {
      if (!isVisibleNode(link) || ctx.isUnsafeReplayTarget?.(link)) continue;
      try {
        const u = new URL(link.getAttribute('href'), location.href);
        if (u.origin === location.origin && routeKey(u.pathname + u.search + u.hash) === desiredKey) return link;
      } catch { /* ignore invalid href */ }
    }
    return null;
  }

  function scrollElementIntoViewAndSync(el, anchor) {
    for (const s of [...(anchor.scroll?.containers ?? [])].reverse()) {
      const container = resolveByFingerprint({ target: s.target, element: { selector: s.target?.css, tag: s.target?.tag, text: s.target?.text } });
      container?.scrollTo?.({ top: s.top, left: s.left, behavior: 'instant' });
    }
    if (typeof window.scrollTo === 'function' && anchor.scroll?.window) {
      window.scrollTo({ top: anchor.scroll.window.y || 0, left: anchor.scroll.window.x || 0, behavior: 'instant' });
    }
    const alreadyInView = Boolean(ctx.point ? ctx.point(el, anchor?.element?.point ?? anchor) : false);
    el.scrollIntoView?.({ block: alreadyInView ? 'nearest' : 'center', inline: 'nearest', behavior: 'instant' });
    ctx.scheduleAnchors?.(true);
    if (typeof setTimeout === 'function') {
      setTimeout(() => ctx.scheduleAnchors?.(true), 120)?.unref?.();
      setTimeout(() => ctx.scheduleAnchors?.(true), 340)?.unref?.();
    }
  }

  const readDomSignature = () => `${document?.title || ''}|${typeof document?.body?.innerHTML === 'string' ? document.body.innerHTML.length : -1}|${document?.body?.childElementCount ?? -1}`;

  async function restoreAnchorV2({ anchor: rawAnchor, note = null, request = Date.now(), trustDomain = null, stepMode = 'full' } = {}) {
    const raw = rawAnchor ?? note?.anchor ?? note?.['x-anchor'] ?? null;
    if (!raw || typeof raw !== 'object') throw new Error('缺少有效的元素锚点数据');
    const effectiveTrust = (trustDomain === 'public' || raw['x-trust-domain'] === 'public' || note?.['x-trust-domain'] === 'public') ? 'public' : 'local';
    const anchor = normalizeElementAnchor(raw, { trustDomain: effectiveTrust, boardId: ctx.boardId || null });
    const isSingleStep = stepMode === 'single';
    const isLocateOnly = stepMode === 'locate';
    const targetRoute = anchor.topology?.route ? sanitizeAnchorRoute(anchor.topology.route) : '';

    ctx.restoring = request;
    const guard = installReplayWriteGuard(window);
    try {
      const currentRoute = sanitizeAnchorRoute(cleanURL());
      const desiredRoute = isLocateOnly ? '' : (isSingleStep ? resolveNextStepRoute(anchor, currentRoute) : targetRoute);
      if (desiredRoute && routeKey(desiredRoute) !== routeKey(currentRoute)) {
        const nav = resolveSafeNavigationUrl(desiredRoute);
        if (!nav.skip && nav.href) {
          let softNavigated = false;
          let foundAfterNav = null;
          const desiredKey = routeKey(desiredRoute);
          const reachedTargetRoute = Boolean(!targetRoute || desiredKey === routeKey(targetRoute));
          if (effectiveTrust !== 'public') {
            const routeOpener = findRouteNavigationOpener(anchor, desiredRoute);
            if (routeOpener) {
              ctx.lastRestoredStackPushUrl = null;
              dispatchSyntheticClick(routeOpener);
              for (let i = 0; i < 3; i += 1) {
                if (ctx.lastRestoredStackPushUrl) {
                  ctx.lastRestoredStackPushUrl = null;
                  return { navigating: true, stepped: isSingleStep, stepKind: 'navigate', targetRoute: desiredRoute, anchorId: anchor.anchorId, blockedWrites: guard.blockedCalls.length };
                }
                if (routeKey(cleanURL()) === desiredKey) { softNavigated = true; break; }
                await wait(50);
                if (ctx.restoring !== request) return { aborted: true };
              }
              if (softNavigated) {
                ctx.updatePage?.();
                for (let i = 0; i < 20; i += 1) {
                  const candidate = reachedTargetRoute ? resolveByFingerprint(anchor) : null;
                  if (isVisibleNode(candidate)) { foundAfterNav = candidate; break; }
                  await wait(80);
                  if (ctx.restoring !== request) return { aborted: true };
                }
              }
            }
          }
          if (!softNavigated && ctx.stackEnabled && !nav.hashOnly) {
            const classified = ctx.classifyStackNavigation?.(nav.href, '');
            if (classified?.intercept) {
              ctx.signal?.(BRIDGE_PAGE_TYPES.PUSH_PAGE, { url: classified.url, presentation: ctx.presentationOf?.(classified.url) ?? 'push' });
              return { navigating: true, stepped: isSingleStep, stepKind: 'navigate', targetRoute: desiredRoute, anchorId: anchor.anchorId, blockedWrites: guard.blockedCalls.length };
            }
          }
          if (!softNavigated && nav.hashOnly) {
            // 同文档 Hash 路由：非空 hash 直接赋 location.hash 走原生 hashchange；清空 hash 用 pushState + hashchange/popstate
            try {
              if (nav.hash) {
                location.hash = nav.hash;
              } else if (typeof history?.pushState === 'function') {
                history.pushState(null, '', nav.relative);
                window.dispatchEvent?.(typeof HashChangeEvent === 'function' ? new HashChangeEvent('hashchange') : new Event('hashchange'));
                window.dispatchEvent?.(typeof PopStateEvent === 'function' ? new PopStateEvent('popstate') : new Event('popstate'));
              }
              ctx.updatePage?.();
            } catch { /* ignore */ }
            softNavigated = true;
            for (let i = 0; i < 20; i += 1) {
              await wait(80);
              if (ctx.restoring !== request) return { aborted: true };
              const candidate = reachedTargetRoute ? resolveByFingerprint(anchor) : null;
              if (isVisibleNode(candidate)) { foundAfterNav = candidate; break; }
            }
          } else if (!softNavigated && typeof history?.pushState === 'function' && typeof window.dispatchEvent === 'function') {
            const prevRelative = location.pathname + location.search + location.hash;
            const domBefore = readDomSignature();
            try {
              history.pushState(null, '', nav.relative);
              window.dispatchEvent(typeof PopStateEvent === 'function' ? new PopStateEvent('popstate') : new Event('popstate'));
              if (nav.relative.includes('#')) window.dispatchEvent(typeof HashChangeEvent === 'function' ? new HashChangeEvent('hashchange') : new Event('hashchange'));
              for (let i = 0; i < 10; i += 1) {
                await wait(60);
                if (ctx.restoring !== request) return { aborted: true };
                const candidate = reachedTargetRoute ? resolveByFingerprint(anchor) : null;
                if (isVisibleNode(candidate)) { foundAfterNav = candidate; softNavigated = true; break; }
                if (readDomSignature() !== domBefore) { softNavigated = true; break; }
              }
              if (!softNavigated && typeof history?.replaceState === 'function') {
                history.replaceState(history.state, '', prevRelative);
              }
            } catch { /* fallback to hard navigation */ }
          }
          if (!softNavigated) {
            setTimeout(() => location.assign(nav.href), 0);
            return { navigating: true, stepped: isSingleStep, stepKind: 'navigate', targetRoute: desiredRoute, anchorId: anchor.anchorId, blockedWrites: guard.blockedCalls.length };
          }
          if (isSingleStep) {
            if (foundAfterNav) scrollElementIntoViewAndSync(foundAfterNav, anchor);
            else {
              ctx.scheduleAnchors?.(true);
              if (typeof setTimeout === 'function') setTimeout(() => ctx.scheduleAnchors?.(true), 300)?.unref?.();
            }
            return { located: Boolean(foundAfterNav), stepped: true, stepKind: 'navigate', targetRoute: desiredRoute, anchorId: anchor.anchorId, blockedWrites: guard.blockedCalls.length };
          }
        }
      }

      if (anchor.topology.frames.length > 0) {
        const frameSpec = anchor.topology.frames[0];
        const frameEl = ctx.find?.(frameSpec.selector) ?? document.querySelector(frameSpec.selector);
        const record = ctx.nestedFrames?.get(frameEl);
        if (!record || (ctx.visible && !ctx.visible(frameEl))) throw new Error('请先打开对应的组件页面');
        frameEl.scrollIntoView?.({ block: 'center', inline: 'nearest', behavior: 'instant' });
        const nextFrames = anchor.topology.frames.slice(1);
        const childAnchor = { ...anchor, route: frameSpec.route, topology: { ...anchor.topology, route: frameSpec.route, frames: nextFrames }, frames: nextFrames };
        const nestedRes = await ctx.nestedRequest(record, BRIDGE_COMMANDS.RESTORE_ANCHOR_V2, { anchor: childAnchor, request, trustDomain: effectiveTrust });
        if (!nestedRes?.navigating) return nestedRes;
        for (let i = 0; i < 20; i += 1) {
          await wait(100);
          if (ctx.restoring !== request) return { aborted: true };
          if (record.synced && routeKey((await ctx.nestedRequest(record, BRIDGE_COMMANDS.GET_STATE)).route) === routeKey(childAnchor.topology.route)) {
            return await ctx.nestedRequest(record, BRIDGE_COMMANDS.RESTORE_ANCHOR_V2, { anchor: childAnchor, request, trustDomain: effectiveTrust });
          }
        }
        throw new Error('请先打开对应的组件页面');
      }

      if (isSingleStep || isLocateOnly) {
        const alreadyPresent = resolveByFingerprint(anchor);
        if (isVisibleNode(alreadyPresent)) {
          scrollElementIntoViewAndSync(alreadyPresent, anchor);
          return { located: true, anchorId: anchor.anchorId, trustDomain: effectiveTrust, replayedSteps: 0, blockedWrites: guard.blockedCalls.length };
        }
      }

      if (isLocateOnly) {
        let locatedEl = null;
        for (let i = 0; i < 16; i += 1) {
          if (ctx.restoring !== request) return { aborted: true };
          locatedEl = resolveByFingerprint(anchor);
          if (isVisibleNode(locatedEl)) break;
          await wait(50);
        }
        if (isVisibleNode(locatedEl)) scrollElementIntoViewAndSync(locatedEl, anchor);
        else ctx.scheduleAnchors?.(true);
        return { located: isVisibleNode(locatedEl), stepped: true, anchorId: anchor.anchorId, trustDomain: effectiveTrust, replayedSteps: 0, blockedWrites: guard.blockedCalls.length };
      }

      // 物理安全防线：public 信任域严禁自动 .click() 回放 trail
      let replayedSteps = 0;
      if (effectiveTrust !== 'public') {
        const steps = anchor.trail.filter(step => step.replayable === true && step.target);
        for (const step of steps) {
          if (ctx.restoring !== request) return { aborted: true };
          if (step.overlay && ctx.visible?.(resolveByFingerprint({ target: step.overlay, element: { selector: step.overlay.css, tag: step.overlay.tag, text: step.overlay.text } }))) continue;
          let opener = null;
          for (let i = 0; i < 15; i += 1) {
            opener = resolveByFingerprint({ target: step.target, element: { selector: step.target.css, tag: step.target.tag, text: step.target.text, testId: step.target.testId } });
            if (isVisibleNode(opener)) break;
            await wait(60);
          }
          if (!isVisibleNode(opener) || ctx.isUnsafeReplayTarget?.(opener)) continue;
          dispatchSyntheticClick(opener);
          replayedSteps += 1;
          let afterStepEl = null;
          for (let i = 0; i < 10; i += 1) {
            await wait(50);
            if (ctx.restoring !== request) return { aborted: true };
            afterStepEl = resolveByFingerprint(anchor);
            if (isVisibleNode(afterStepEl)) break;
          }
          if (isSingleStep) {
            const stepLocated = isVisibleNode(afterStepEl);
            if (stepLocated) scrollElementIntoViewAndSync(afterStepEl, anchor);
            else ctx.scheduleAnchors?.(true);
            return { located: stepLocated, stepped: true, stepKind: 'overlay', anchorId: anchor.anchorId, trustDomain: effectiveTrust, replayedSteps, blockedWrites: guard.blockedCalls.length };
          }
        }
      }

      let el = null;
      for (let i = 0; i < 20; i += 1) {
        if (ctx.restoring !== request) return { aborted: true };
        el = resolveByFingerprint(anchor);
        if (isVisibleNode(el)) break;
        await wait(50);
      }
      if (!isVisibleNode(el)) throw new Error('目标元素尚未加载或不可见');

      scrollElementIntoViewAndSync(el, anchor);
      return { located: true, anchorId: anchor.anchorId, trustDomain: effectiveTrust, replayedSteps, blockedWrites: guard.blockedCalls.length };
    } finally {
      guard.release();
      if (ctx.restoring === request) ctx.restoring = 0;
    }
  }

  ctx.buildSafeSelector = buildSafeSelector;
  ctx.compactSemanticClasses = compactSemanticClasses;
  ctx.extractFrameworkSourceHint = extractFrameworkSourceHint;
  ctx.pushTrailStep = pushTrailStep;
  ctx.recordRouteTransition = recordRouteTransition;
  ctx.resolveByFingerprint = resolveByFingerprint;
  ctx.restoreAnchorV2 = restoreAnchorV2;
  ctx.scheduleAsyncCropCapture = scheduleAsyncCropCapture;
}
