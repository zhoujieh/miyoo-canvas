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
  const origFetch = typeof win.fetch === 'function' ? win.fetch : null;
  const origOpen = typeof win.open === 'function' ? win.open : null;
  const origXhrOpen = win.XMLHttpRequest?.prototype?.open ?? null;
  const origSendBeacon = typeof win.navigator?.sendBeacon === 'function' ? win.navigator.sendBeacon : null;
  const formProto = win.HTMLFormElement?.prototype ?? null;
  const origFormSubmit = typeof formProto?.submit === 'function' ? formProto.submit : null;
  const origFormRequestSubmit = typeof formProto?.requestSubmit === 'function' ? formProto.requestSubmit : null;

  const isAllowedUrl = rawUrl => {
    try {
      const parsed = new URL(String(rawUrl ?? ''), win.location?.href || 'http://localhost/');
      return WRITE_GUARD_ALLOW_PATH_RE.test(parsed.pathname);
    } catch {
      return false;
    }
  };

  const submitEventGuard = event => {
    blockedCalls.push({ api: 'form.submit-event', target: event?.target?.tagName || 'FORM' });
    if (typeof event?.preventDefault === 'function') event.preventDefault();
    if (typeof event?.stopImmediatePropagation === 'function') event.stopImmediatePropagation();
  };
  win.addEventListener?.('submit', submitEventGuard, true);
  win.document?.addEventListener?.('submit', submitEventGuard, true);

  if (origFormSubmit) {
    formProto.submit = function guardedFormSubmit() {
      blockedCalls.push({ api: 'HTMLFormElement.submit', action: String(this?.action ?? '') });
      throw new Error('回放禁写护栏已拦截原生表单 submit');
    };
  }
  if (origFormRequestSubmit) {
    formProto.requestSubmit = function guardedFormRequestSubmit() {
      blockedCalls.push({ api: 'HTMLFormElement.requestSubmit', action: String(this?.action ?? '') });
      throw new Error('回放禁写护栏已拦截原生表单 requestSubmit');
    };
  }

  if (origFetch) {
    win.fetch = function guardedFetch(input, init) {
      const method = String(init?.method ?? input?.method ?? 'GET').toUpperCase();
      const url = typeof input === 'string' ? input : (input?.url ?? '');
      if (!SAFE_READ_METHODS.has(method) && !isAllowedUrl(url)) {
        blockedCalls.push({ api: 'fetch', method, url });
        return Promise.reject(new Error(`回放禁写护栏已拦截 ${method} 请求`));
      }
      return origFetch.apply(this, arguments);
    };
  }
  if (origXhrOpen) {
    win.XMLHttpRequest.prototype.open = function guardedXhrOpen(method, url) {
      const upper = String(method ?? 'GET').toUpperCase();
      if (!SAFE_READ_METHODS.has(upper) && !isAllowedUrl(url)) {
        blockedCalls.push({ api: 'xhr', method: upper, url: String(url ?? '') });
        throw new Error(`回放禁写护栏已拦截 XHR ${upper} 请求`);
      }
      return origXhrOpen.apply(this, arguments);
    };
  }
  if (origOpen) {
    win.open = function guardedWindowOpen(url) {
      blockedCalls.push({ api: 'window.open', url: String(url ?? '') });
      return null;
    };
  }
  if (origSendBeacon && win.navigator) {
    try {
      win.navigator.sendBeacon = function guardedSendBeacon(url) {
        if (!isAllowedUrl(url)) {
          blockedCalls.push({ api: 'sendBeacon', url: String(url ?? '') });
          return false;
        }
        return origSendBeacon.apply(this, arguments);
      };
    } catch { /* navigator.sendBeacon 可能只读 */ }
  }

  let released = false;
  return {
    blockedCalls,
    release() {
      if (released) return;
      released = true;
      if (origFetch) win.fetch = origFetch;
      if (origXhrOpen && win.XMLHttpRequest?.prototype) win.XMLHttpRequest.prototype.open = origXhrOpen;
      if (origOpen) win.open = origOpen;
      if (origSendBeacon && win.navigator) {
        try { win.navigator.sendBeacon = origSendBeacon; } catch { /* ignore */ }
      }
      win.removeEventListener?.('submit', submitEventGuard, true);
      win.document?.removeEventListener?.('submit', submitEventGuard, true);
      if (origFormSubmit && formProto) formProto.submit = origFormSubmit;
      if (origFormRequestSubmit && formProto) formProto.requestSubmit = origFormRequestSubmit;
    },
  };
}

/**
 * 异步局部裁剪小图（<= 16 KiB WebP），脱离点击主线程热路径执行。
 */
export function scheduleAsyncCropCapture(el, onReady) {
  if (typeof onReady !== 'function' || !el?.getBoundingClientRect) return;
  const run = () => {
    try {
      if (typeof document === 'undefined' || typeof document.createElement !== 'function') return;
      const rect = el.getBoundingClientRect();
      if (!(rect.width > 0 && rect.height > 0)) return;
      const w = Math.min(240, Math.max(32, Math.round(rect.width)));
      const h = Math.min(180, Math.max(24, Math.round(rect.height)));
      const canvas = document.createElement('canvas');
      if (!canvas?.getContext) return;
      canvas.width = w;
      canvas.height = h;
      const g = canvas.getContext('2d');
      if (!g) return;
      const cs = typeof getComputedStyle === 'function' ? getComputedStyle(el) : null;
      g.fillStyle = cs?.backgroundColor && cs.backgroundColor !== 'rgba(0, 0, 0, 0)' ? cs.backgroundColor : '#ffffff';
      g.fillRect(0, 0, w, h);
      g.strokeStyle = '#6366f1';
      g.lineWidth = 2;
      g.strokeRect(1, 1, w - 2, h - 2);
      const label = (el.getAttribute?.('aria-label') || el.textContent || el.tagName || '').trim().replace(/\s+/g, ' ').slice(0, 40);
      if (label && typeof g.fillText === 'function') {
        g.fillStyle = cs?.color || '#111827';
        g.font = '12px system-ui, sans-serif';
        g.fillText(label, 8, Math.min(h - 8, 22), w - 16);
      }
      if (typeof canvas.toDataURL === 'function') {
        const dataUrl = canvas.toDataURL('image/webp', 0.72);
        if (typeof dataUrl === 'string' && dataUrl.startsWith('data:image/webp;base64,')) {
          const b64 = dataUrl.slice('data:image/webp;base64,'.length);
          const bytes = Math.floor((b64.length * 3) / 4);
          if (bytes > 0 && bytes <= MAX_CROP_BYTES) {
            onReady({ mime: 'image/webp', width: w, height: h, bytes, dataUrl });
          }
        }
      }
    } catch { /* 跨域污点或非图形环境安全降级 */ }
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
    if (elem.testId) {
      try {
        const byTestId = document.querySelector(`[data-testid="${cssEscape(elem.testId)}"]`);
        if (byTestId) return byTestId;
      } catch { /* invalid selector */ }
    }
    const candidates = [elem.selector, target.css, elem.fallbackSelector].filter(s => typeof s === 'string' && s.trim());
    for (const sel of candidates) {
      try {
        const el = document.querySelector(sel);
        if (el && (!elem.tag || el.tagName === elem.tag.toUpperCase())) return el;
      } catch { /* invalid selector */ }
    }
    const labelText = (elem.ariaLabel || elem.text || target.text || '').trim();
    if (labelText && (elem.tag || target.tag)) {
      const tag = String(elem.tag || target.tag).toUpperCase();
      const all = [...document.getElementsByTagName(tag)];
      const matched = all.filter(node => {
        const nodeText = (node.getAttribute?.('aria-label') || node.textContent || '').trim().replace(/\s+/g, ' ').slice(0, 160);
        return nodeText === labelText;
      });
      if (matched.length === 1) return matched[0];
    }
    if (Array.isArray(elem.semanticClasses) && elem.semanticClasses.length && (elem.tag || target.tag)) {
      const clsSel = `${String(elem.tag || target.tag).toLowerCase()}${elem.semanticClasses.map(c => '.' + cssEscape(c)).join('')}`;
      try {
        const list = document.querySelectorAll(clsSel);
        if (list.length === 1) return list[0];
      } catch { /* ignore */ }
    }
    return null;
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
        const targetRoute = anchor.topology.route;
        if (targetRoute.startsWith('/') && !targetRoute.startsWith('//')) {
          const url = new URL(targetRoute, location.href);
          if (url.origin === location.origin) {
            setTimeout(() => location.assign(url.href), 0);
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
          opener.click();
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
