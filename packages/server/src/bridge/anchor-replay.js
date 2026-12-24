import { BRIDGE_COMMANDS } from '@miyoo/schema/bridge-messages';
import {
  MAX_ANCHOR_TRAIL_STEPS,
  MAX_CROP_BYTES,
  classifyClasses,
  isEphemeralId,
  normalizeElementAnchor,
  sanitizeAnchorRoute,
  sanitizeSourceHint,
} from '@miyoo/schema/element-anchor';

const SAFE_READ_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);
const WRITE_GUARD_ALLOW_PATH_RE = /^\/(?:__miyoo\/|api\/frame-context\b)/;
const READ_ONLY_POST_PATH_RE = /\/(?:graphql|search|query|list|find|fetch|lookup)(?:\/|$)/i;
const GRAPHQL_MUTATION_RE = /\bmutation\b/i;
const CROP_CONTEXT_PADDING = 24;
const CROP_STYLE_PROPS = [
  'display', 'position', 'box-sizing', 'width', 'height', 'margin', 'padding',
  'background', 'background-color', 'background-image', 'color', 'font', 'font-family',
  'font-size', 'font-weight', 'line-height', 'text-align', 'letter-spacing',
  'border', 'border-radius', 'box-shadow', 'opacity', 'overflow',
  'flex-direction', 'align-items', 'justify-content', 'gap', 'grid-template-columns',
];

function isSafeReadOnlyPost(rawUrl, init, win) {
  try {
    const parsed = new URL(String(rawUrl ?? ''), win?.location?.href || 'http://localhost/');
    if (!READ_ONLY_POST_PATH_RE.test(parsed.pathname)) return false;
    if (/\/graphql(?:\/|$)/i.test(parsed.pathname)) {
      const bodyStr = typeof init?.body === 'string' ? init.body : '';
      if (GRAPHQL_MUTATION_RE.test(bodyStr)) return false;
    }
    return true;
  } catch {
    return false;
  }
}

function safeQueryAll(selector, root = document) {
  if (!selector || !root || typeof root.querySelectorAll !== 'function') return [];
  try {
    return [...root.querySelectorAll(selector)];
  } catch {
    return [];
  }
}

function getNormalizedNodeText(node) {
  return (node?.getAttribute?.('aria-label') || node?.textContent || '').trim().replace(/\s+/g, ' ').slice(0, 160);
}

function dispatchSyntheticClick(target) {
  if (!target) return;
  const initDown = { button: 0, buttons: 1, bubbles: true, cancelable: true, composed: true };
  const initUp = { button: 0, buttons: 0, bubbles: true, cancelable: true, composed: true };
  try {
    if (typeof PointerEvent === 'function' && typeof target.dispatchEvent === 'function') {
      target.dispatchEvent(new PointerEvent('pointerdown', initDown));
    }
  } catch { /* ignore unsupported PointerEvent */ }
  try {
    if (typeof MouseEvent === 'function' && typeof target.dispatchEvent === 'function') {
      target.dispatchEvent(new MouseEvent('mousedown', initDown));
    }
  } catch { /* ignore */ }
  try {
    if (typeof PointerEvent === 'function' && typeof target.dispatchEvent === 'function') {
      target.dispatchEvent(new PointerEvent('pointerup', initUp));
    }
  } catch { /* ignore */ }
  try {
    if (typeof MouseEvent === 'function' && typeof target.dispatchEvent === 'function') {
      target.dispatchEvent(new MouseEvent('mouseup', initUp));
    }
  } catch { /* ignore */ }
  if (typeof target.click === 'function') {
    target.click();
  }
}

function cssEscape(value) {
  if (typeof CSS !== 'undefined' && typeof CSS.escape === 'function') {
    return CSS.escape(value);
  }
  return String(value ?? '').replace(/([^\w-])/g, '\\$1');
}

function nowMs() {
  if (typeof performance !== 'undefined' && typeof performance.now === 'function') {
    return performance.now();
  }
  return Date.now();
}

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
  const deadline = nowMs() + budgetMs;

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

/**
 * 回放期临时禁写护栏：拦截非白名单 `POST/PUT/PATCH/DELETE` 与 `window.open`，确保 `finally` 无条件卸载。
 */
export function installReplayWriteGuard(win = window) {
  const blockedCalls = [];
  if (!win || typeof win !== 'object') {
    return { blockedCalls, release() {} };
  }

  const isAllowedUrl = rawUrl => {
    try {
      const parsed = new URL(String(rawUrl ?? ''), win.location?.href || 'http://localhost/');
      return WRITE_GUARD_ALLOW_PATH_RE.test(parsed.pathname);
    } catch {
      return false;
    }
  };

  let state = win.__miyooWriteGuardState;
  if (!state) {
    const formProto = win.HTMLFormElement?.prototype ?? null;
    state = {
      refCount: 0,
      listeners: new Set(),
      origFetch: typeof win.fetch === 'function' ? win.fetch : null,
      origXhrOpen: typeof win.XMLHttpRequest?.prototype?.open === 'function' ? win.XMLHttpRequest.prototype.open : null,
      origOpen: typeof win.open === 'function' ? win.open : null,
      origSendBeacon: typeof win.navigator?.sendBeacon === 'function' ? win.navigator.sendBeacon : null,
      formProto,
      origFormSubmit: typeof formProto?.submit === 'function' ? formProto.submit : null,
      origFormRequestSubmit: typeof formProto?.requestSubmit === 'function' ? formProto.requestSubmit : null,
      submitEventGuard: null,
    };
    const recordBlock = entry => {
      for (const sink of state.listeners) sink.push(entry);
    };
    state.submitEventGuard = event => {
      recordBlock({ api: 'form.submit-event', target: event?.target?.tagName || 'FORM' });
      if (typeof event?.preventDefault === 'function') event.preventDefault();
      if (typeof event?.stopImmediatePropagation === 'function') event.stopImmediatePropagation();
    };
    win.addEventListener?.('submit', state.submitEventGuard, true);
    win.document?.addEventListener?.('submit', state.submitEventGuard, true);

    if (state.origFormSubmit && formProto) {
      formProto.submit = function guardedFormSubmit() {
        recordBlock({ api: 'HTMLFormElement.submit', action: String(this?.action ?? '') });
        throw new Error('回放禁写护栏已拦截原生表单 submit');
      };
    }
    if (state.origFormRequestSubmit && formProto) {
      formProto.requestSubmit = function guardedFormRequestSubmit() {
        recordBlock({ api: 'HTMLFormElement.requestSubmit', action: String(this?.action ?? '') });
        throw new Error('回放禁写护栏已拦截原生表单 requestSubmit');
      };
    }
    if (state.origFetch) {
      win.fetch = function guardedFetch(input, init) {
        const method = String(init?.method ?? input?.method ?? 'GET').toUpperCase();
        const url = typeof input === 'string' ? input : (input?.url ?? '');
        const allowedPost = method === 'POST' && isSafeReadOnlyPost(url, init, win);
        if (!SAFE_READ_METHODS.has(method) && !allowedPost && !isAllowedUrl(url)) {
          recordBlock({ api: 'fetch', method, url });
          return Promise.reject(new Error(`回放禁写护栏已拦截 ${method} 请求`));
        }
        return state.origFetch.apply(this, arguments);
      };
    }
    if (state.origXhrOpen) {
      win.XMLHttpRequest.prototype.open = function guardedXhrOpen(method, url) {
        const upper = String(method ?? 'GET').toUpperCase();
        const allowedPost = upper === 'POST' && isSafeReadOnlyPost(url, null, win);
        if (!SAFE_READ_METHODS.has(upper) && !allowedPost && !isAllowedUrl(url)) {
          recordBlock({ api: 'xhr', method: upper, url: String(url ?? '') });
          throw new Error(`回放禁写护栏已拦截 XHR ${upper} 请求`);
        }
        return state.origXhrOpen.apply(this, arguments);
      };
    }
    if (state.origOpen) {
      win.open = function guardedWindowOpen(url) {
        recordBlock({ api: 'window.open', url: String(url ?? '') });
        return null;
      };
    }
    if (state.origSendBeacon && win.navigator) {
      try {
        win.navigator.sendBeacon = function guardedSendBeacon(url) {
          if (!isAllowedUrl(url)) {
            recordBlock({ api: 'sendBeacon', url: String(url ?? '') });
            return false;
          }
          return state.origSendBeacon.apply(this, arguments);
        };
      } catch { /* navigator.sendBeacon 可能只读 */ }
    }
    win.__miyooWriteGuardState = state;
  }

  state.refCount += 1;
  state.listeners.add(blockedCalls);

  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    state.listeners.delete(blockedCalls);
    state.refCount = Math.max(0, state.refCount - 1);
    if (state.refCount > 0) return;
    if (state.origFetch) win.fetch = state.origFetch;
    if (state.origXhrOpen && win.XMLHttpRequest?.prototype) win.XMLHttpRequest.prototype.open = state.origXhrOpen;
    if (state.origOpen) win.open = state.origOpen;
    if (state.origSendBeacon && win.navigator) {
      try { win.navigator.sendBeacon = state.origSendBeacon; } catch { /* ignore */ }
    }
    win.removeEventListener?.('submit', state.submitEventGuard, true);
    win.document?.removeEventListener?.('submit', state.submitEventGuard, true);
    if (state.origFormSubmit && state.formProto) state.formProto.submit = state.origFormSubmit;
    if (state.origFormRequestSubmit && state.formProto) state.formProto.requestSubmit = state.origFormRequestSubmit;
    if (win.__miyooWriteGuardState === state) delete win.__miyooWriteGuardState;
  };

  // 安全兜底：防止异常中断导致全局原型长期滞留
  const safetyTimer = typeof setTimeout === 'function' ? setTimeout(release, 15_000) : null;
  safetyTimer?.unref?.();

  return {
    blockedCalls,
    release() {
      if (safetyTimer) clearTimeout(safetyTimer);
      release();
    },
  };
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

  function recordRouteTransition(prevRoute, nextRoute) {
    const cleanNext = sanitizeAnchorRoute(nextRoute ?? cleanURL());
    if (prevRoute === cleanNext) return;
    pushTrailStep({
      kind: 'navigate',
      route: cleanNext,
      target: null,
      replayable: false,
      ts: Date.now(),
    });
  }

  function resolveByFingerprint(anchor) {
    const elem = anchor.element ?? {};
    const target = anchor.target ?? {};
    const expectedTag = elem.tag || target.tag ? String(elem.tag || target.tag).toUpperCase() : null;
    const labelText = (elem.ariaLabel || elem.text || target.text || '').trim().replace(/\s+/g, ' ');
    const pickBest = nodes => {
      if (!nodes.length) return null;
      const tagFiltered = expectedTag
        ? nodes.filter(node => !node?.tagName || node.tagName.toUpperCase() === expectedTag)
        : nodes;
      const pool = tagFiltered.length ? tagFiltered : nodes;
      if (pool.length === 1) return pool[0];
      if (labelText) {
        const exact = pool.filter(node => getNormalizedNodeText(node) === labelText);
        if (exact.length === 1) return exact[0];
        const includes = pool.filter(node => {
          const t = getNormalizedNodeText(node);
          return t && (t.includes(labelText) || labelText.includes(t));
        });
        if (includes.length === 1) return includes[0];
      }
      return null;
    };

    if (elem.testId) {
      const hits = safeQueryAll(`[data-testid="${cssEscape(elem.testId)}"]`);
      const matched = pickBest(hits);
      if (matched) return matched;
    }
    const candidates = [elem.selector, target.css, elem.fallbackSelector].filter(s => typeof s === 'string' && s.trim());
    for (const sel of candidates) {
      const hits = safeQueryAll(sel);
      if (hits.length === 1) {
        const el = hits[0];
        if (!expectedTag || !el.tagName || el.tagName.toUpperCase() === expectedTag) return el;
      } else if (hits.length > 1) {
        const matched = pickBest(hits);
        if (matched) return matched;
      } else {
        try {
          const single = document.querySelector?.(sel);
          if (single && (!expectedTag || !single.tagName || single.tagName.toUpperCase() === expectedTag)) return single;
        } catch { /* Shadow DOM or invalid selector fallback */ }
      }
    }
    if (labelText && expectedTag && typeof document.getElementsByTagName === 'function') {
      const all = [...document.getElementsByTagName(expectedTag)];
      const matched = all.filter(node => getNormalizedNodeText(node) === labelText);
      if (matched.length === 1) return matched[0];
    }
    if (Array.isArray(elem.semanticClasses) && elem.semanticClasses.length && expectedTag) {
      const clsSel = `${expectedTag.toLowerCase()}${elem.semanticClasses.map(c => '.' + cssEscape(c)).join('')}`;
      const hits = safeQueryAll(clsSel);
      const matched = pickBest(hits);
      if (matched) return matched;
    }
    return null;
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
    return { skip: false, href: url.href, relative: url.pathname + url.search + url.hash };
  }

  async function restoreAnchorV2({ anchor: rawAnchor, note = null, request = Date.now(), trustDomain = null } = {}) {
    const raw = rawAnchor ?? note?.anchor ?? note?.['x-anchor'] ?? null;
    if (!raw || typeof raw !== 'object') {
      throw new Error('缺少有效的元素锚点数据');
    }
    const effectiveTrust = (
      trustDomain === 'public'
      || raw['x-trust-domain'] === 'public'
      || note?.['x-trust-domain'] === 'public'
    ) ? 'public' : 'local';

    const anchor = normalizeElementAnchor(raw, {
      trustDomain: effectiveTrust,
      boardId: ctx.boardId || null,
    });

    ctx.restoring = request;
    const guard = installReplayWriteGuard(window);
    try {
      const currentRoute = sanitizeAnchorRoute(cleanURL());
      if (anchor.topology.route && anchor.topology.route !== currentRoute) {
        const nav = resolveSafeNavigationUrl(anchor.topology.route);
        if (!nav.skip && nav.href) {
          let softNavigated = false;
          if (typeof history?.pushState === 'function' && typeof window.dispatchEvent === 'function') {
            try {
              history.pushState(null, '', nav.relative);
              const evt = typeof PopStateEvent === 'function'
                ? new PopStateEvent('popstate')
                : new Event('popstate');
              window.dispatchEvent(evt);
              await wait(120);
              softNavigated = Boolean(resolveByFingerprint(anchor));
            } catch { /* fallback to hard navigation */ }
          }
          if (!softNavigated) {
            setTimeout(() => location.assign(nav.href), 0);
            return { navigating: true, anchorId: anchor.anchorId, blockedWrites: guard.blockedCalls.length };
          }
        }
      }

      if (anchor.topology.frames.length > 0) {
        const frameSpec = anchor.topology.frames[0];
        const frameEl = ctx.find?.(frameSpec.selector) ?? document.querySelector(frameSpec.selector);
        const record = ctx.nestedFrames?.get(frameEl);
        if (!record || (ctx.visible && !ctx.visible(frameEl))) {
          throw new Error('请先打开对应的组件页面');
        }
        frameEl.scrollIntoView?.({ block: 'center', inline: 'nearest', behavior: 'instant' });
        const childAnchor = {
          ...anchor,
          route: frameSpec.route,
          topology: {
            ...anchor.topology,
            route: frameSpec.route,
            frames: anchor.topology.frames.slice(1),
          },
          frames: anchor.topology.frames.slice(1),
        };
        const nestedRes = await ctx.nestedRequest(record, BRIDGE_COMMANDS.RESTORE_ANCHOR_V2, {
          anchor: childAnchor,
          request,
          trustDomain: effectiveTrust,
        });
        if (!nestedRes?.navigating) return nestedRes;
        for (let i = 0; i < 20; i += 1) {
          await wait(100);
          if (ctx.restoring !== request) return { aborted: true };
          if (record.synced && (await ctx.nestedRequest(record, BRIDGE_COMMANDS.GET_STATE)).route === childAnchor.topology.route) {
            return await ctx.nestedRequest(record, BRIDGE_COMMANDS.RESTORE_ANCHOR_V2, {
              anchor: childAnchor,
              request,
              trustDomain: effectiveTrust,
            });
          }
        }
        throw new Error('请先打开对应的组件页面');
      }

      // 物理安全防线：public 信任域严禁自动 .click() 回放 trail
      let replayedSteps = 0;
      if (effectiveTrust !== 'public') {
        const steps = anchor.trail.filter(step => step.replayable === true && step.target);
        for (const step of steps) {
          if (ctx.restoring !== request) return { aborted: true };
          if (step.overlay && ctx.visible?.(resolveByFingerprint({ target: step.overlay, element: { selector: step.overlay.css, tag: step.overlay.tag, text: step.overlay.text } }))) {
            continue;
          }
          let opener = null;
          for (let i = 0; i < 15; i += 1) {
            opener = resolveByFingerprint({ target: step.target, element: { selector: step.target.css, tag: step.target.tag, text: step.target.text, testId: step.target.testId } });
            if (opener && (!ctx.visible || ctx.visible(opener))) break;
            await wait(60);
          }
          if (!opener || (ctx.visible && !ctx.visible(opener)) || ctx.isUnsafeReplayTarget?.(opener)) {
            continue;
          }
          dispatchSyntheticClick(opener);
          replayedSteps += 1;
          await wait(160);
        }
      }

      let el = null;
      for (let i = 0; i < 20; i += 1) {
        if (ctx.restoring !== request) return { aborted: true };
        el = resolveByFingerprint(anchor);
        if (el && (!ctx.visible || ctx.visible(el))) break;
        await wait(50);
      }
      if (!el || (ctx.visible && !ctx.visible(el))) {
        throw new Error('目标元素尚未加载或不可见');
      }

      for (const s of [...(anchor.scroll?.containers ?? [])].reverse()) {
        const container = resolveByFingerprint({ target: s.target, element: { selector: s.target?.css, tag: s.target?.tag, text: s.target?.text } });
        container?.scrollTo?.({ top: s.top, left: s.left, behavior: 'instant' });
      }
      if (typeof window.scrollTo === 'function' && anchor.scroll?.window) {
        window.scrollTo({ top: anchor.scroll.window.y || 0, left: anchor.scroll.window.x || 0, behavior: 'instant' });
      }
      el.scrollIntoView?.({ block: 'center', inline: 'nearest', behavior: 'instant' });

      return {
        located: true,
        anchorId: anchor.anchorId,
        trustDomain: effectiveTrust,
        replayedSteps,
        blockedWrites: guard.blockedCalls.length,
      };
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
  ctx.restoreAnchorV2 = restoreAnchorV2;
  ctx.scheduleAsyncCropCapture = scheduleAsyncCropCapture;
}
