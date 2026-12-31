// @ts-check
import {
  MAX_CROP_BYTES,
  classifyClasses,
  isEphemeralId,
  sanitizeSourceHint,
} from '@miyoo/schema/element-anchor';

export const MIYOO_NODE_ID_RE = /^(?:root|n-[a-zA-Z0-9_-]{1,80})$/;

const CROP_CONTEXT_PADDING = 24;
const CROP_STYLE_PROPS = [
  'display', 'position', 'box-sizing', 'width', 'height', 'margin', 'padding',
  'background', 'background-color', 'background-image', 'color', 'font', 'font-family',
  'font-size', 'font-weight', 'line-height', 'text-align', 'letter-spacing',
  'border', 'border-radius', 'box-shadow', 'opacity', 'overflow',
  'flex-direction', 'align-items', 'justify-content', 'gap', 'grid-template-columns',
];

/**
 * @param {string} selector
 * @param {ParentNode | null} [root]
 * @returns {Element[]}
 */
export function safeQueryAll(selector, root = document) {
  if (!selector || !root || typeof root.querySelectorAll !== 'function') return [];
  try { return [...root.querySelectorAll(selector)]; } catch { return []; }
}

/** @param {Element | null | undefined} node */
export const getNormalizedNodeText = node => (node?.getAttribute?.('aria-label') || node?.textContent || '').trim().replace(/\s+/g, ' ').slice(0, 160);

/** @param {any} target */
export function dispatchSyntheticClick(target) {
  if (!target) return;
  const initDown = { button: 0, buttons: 1, bubbles: true, cancelable: true, composed: true };
  const initUp = { button: 0, buttons: 0, bubbles: true, cancelable: true, composed: true };
  /**
   * @param {any} Ctor
   * @param {string} type
   * @param {Record<string, unknown>} init
   */
  const emit = (Ctor, type, init) => {
    try { if (typeof Ctor === 'function') target.dispatchEvent?.(new Ctor(type, init)); } catch { /* 忽略合成事件构造差异。 */ }
  };
  emit(typeof PointerEvent === 'function' ? PointerEvent : null, 'pointerdown', initDown);
  emit(typeof MouseEvent === 'function' ? MouseEvent : null, 'mousedown', initDown);
  emit(typeof PointerEvent === 'function' ? PointerEvent : null, 'pointerup', initUp);
  emit(typeof MouseEvent === 'function' ? MouseEvent : null, 'mouseup', initUp);
  if (typeof target.click === 'function') target.click();
  else emit(typeof MouseEvent === 'function' ? MouseEvent : null, 'click', initUp);
}

/** @param {string} value */
export const cssEscape = value => (typeof CSS !== 'undefined' && typeof CSS.escape === 'function' ? CSS.escape(value) : String(value ?? '').replace(/([^\w-])/g, '\\$1'));
const hasHighResClock = () => typeof performance !== 'undefined' && typeof performance.now === 'function';
const nowMs = () => (hasHighResClock() ? performance.now() : Date.now());

/**
 * @param {Element | null | undefined} node
 * @param {{ maxLen?: number, maxCount?: number, preserveShortFull?: boolean }} [options]
 */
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

/**
 * @param {Element | null | undefined} element
 * @param {((selector: string) => Element | null) | null} [findFn]
 * @param {{ preserveShortFull?: boolean }} [options]
 * @returns {string | null}
 */
export function buildSafeSelector(element, findFn = null, { preserveShortFull = false } = {}) {
  if (!element || element === document.body) return 'body';
  if (element === document.documentElement) return 'html';
  /** @param {string} candidate */
  const matchesUnique = candidate => {
    try {
      const hit = findFn ? findFn(candidate) : document.querySelector(candidate);
      return hit === element && document.querySelectorAll(candidate).length === 1;
    } catch {
      return false;
    }
  };
  const miyooNodeId = element.getAttribute?.('data-miyoo-node');
  if (typeof miyooNodeId === 'string' && MIYOO_NODE_ID_RE.test(miyooNodeId)) {
    const nodeSel = '[data-miyoo-node="' + miyooNodeId + '"]';
    if (matchesUnique(nodeSel)) return nodeSel;
  }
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
  for (let /** @type {Element | null} */ node = element; node && depth < 12; node = node.parentElement, depth += 1) {
    const tag = cssEscape(node.localName || String(node.tagName || 'div').toLowerCase());
    const { css: classes } = compactSemanticClasses(node, { preserveShortFull });
    const siblings = [...(node.parentElement?.children ?? [])].filter(
      sibling => (sibling.localName || sibling.tagName) === (node.localName || node.tagName),
    );
    const suffix = siblings.length > 1 ? ':nth-of-type(' + (siblings.indexOf(node) + 1) + ')' : '';
    const tail = path ? ' > ' + path : '';
    if (node !== element) {
      let anchor = null;
      const ancestorNodeId = node.getAttribute?.('data-miyoo-node');
      if (typeof ancestorNodeId === 'string' && MIYOO_NODE_ID_RE.test(ancestorNodeId)) {
        anchor = '[data-miyoo-node="' + ancestorNodeId + '"]';
      } else if (node.id && !isEphemeralId(node.id)) anchor = '#' + cssEscape(node.id);
      else if (node.getAttribute?.('data-testid')) {
        anchor = '[data-testid="' + cssEscape(node.getAttribute('data-testid') || '') + '"]';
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

/** @param {any} debugStack */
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

/** @param {any} fiber */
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
 * @param {any} element
 * @param {{ budgetMs?: number }} [options]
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
      /** @type {string[]} */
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
      /** @type {string[]} */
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
      /** @type {string[]} */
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

/**
 * @param {any} origNode
 * @param {any} cloneNode
 * @param {number} [depth]
 */
function inlineNodeVisualStyles(origNode, cloneNode, depth = 0) {
  if (!origNode || !cloneNode || depth > 5) return;
  if (typeof getComputedStyle === 'function' && cloneNode.style?.setProperty) {
    try {
      const cs = getComputedStyle(origNode);
      for (const prop of CROP_STYLE_PROPS) {
        const val = cs.getPropertyValue?.(prop);
        if (val) cloneNode.style.setProperty(prop, val);
      }
    } catch { /* 忽略计算样式不可读节点。 */ }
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
 * @param {any} el
 * @param {(crop: { mime: string, width: number, height: number, bytes: number, dataUrl: string }) => void} onReady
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
