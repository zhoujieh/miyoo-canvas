import { BRIDGE_PAGE_TYPES } from '@miyoo/schema/bridge-messages';
import { isForbiddenPrototypeKey } from '@miyoo/schema/container';
import { createLegacyBridgeSync } from './container-legacy.js';
import { createSafeAreaWaiter } from './safe-area-wait.js';
import { createStatusSampler, isElementNode } from './status-sampler.js';
import { createVirtualScrollbarController } from './virtual-scrollbar.js';

export function normalizeSafeArea(area) {
  const clean = v => (Number.isFinite(v) && v >= 0 ? Math.round(v * 100) / 100 : 0);
  return {
    top: clean(area?.top),
    right: clean(area?.right),
    bottom: clean(area?.bottom),
    left: clean(area?.left),
  };
}

function scanQuoted(source, start) {
  const quote = source[start];
  let index = start + 1;
  while (index < source.length) {
    if (source[index] === '\\') index += 2;
    else if (source[index] === quote) return index + 1;
    else index += 1;
  }
  return source.length;
}

const SAFE_AREA_VAR_MAP = {
  'safe-area-inset-top': '--miyoo-safe-top',
  'safe-area-inset-right': '--miyoo-safe-right',
  'safe-area-inset-bottom': '--miyoo-safe-bottom',
  'safe-area-inset-left': '--miyoo-safe-left',
};

export function installContainerModule(ctx) {
  const { script, boardId, appendRawParam, paramName, miyooOverlaySelector, rewriteEnabled } = ctx;
  const virtualScrollbar = createVirtualScrollbarController(ctx);

  function ensureViewportCover() {
    if (ctx.isPc || typeof document.querySelector !== 'function') return;
    const head = document.head || document.documentElement;
    if (!head) return;
    const existing = document.querySelector('meta[name="viewport" i]');
    if (existing) {
      const content = existing.getAttribute?.('content') || '';
      if (!/\bviewport-fit\s*=\s*cover\b/i.test(content)) {
        const next = /\bviewport-fit\s*=/i.test(content)
          ? content.replace(/\bviewport-fit\s*=\s*[^\s,;]+/gi, 'viewport-fit=cover')
          : (content.trim() ? content.trim() + ', viewport-fit=cover' : 'width=device-width, initial-scale=1, viewport-fit=cover');
        existing.setAttribute?.('content', next);
      }
      return;
    }
    const meta = document.createElement?.('meta');
    if (!meta) return;
    meta.name = 'viewport';
    meta.content = 'width=device-width, initial-scale=1, viewport-fit=cover';
    (head.appendChild || head.append)?.call(head, meta);
  }

  function applySafeArea(area, pc = ctx.isPc) {
    ctx.isPc = Boolean(pc);
    const root = document.documentElement;
    if (ctx.isPc) {
      for (const edge of ['top', 'right', 'bottom', 'left']) root.style?.removeProperty?.('--miyoo-safe-' + edge);
      document.getElementById?.('miyoo-safe-style')?.remove?.();
      virtualScrollbar.sync();
      return;
    }
    ctx.currentSafeArea = normalizeSafeArea(area);
    for (const edge of ['top', 'right', 'bottom', 'left']) {
      root.style?.setProperty?.('--miyoo-safe-' + edge, ctx.currentSafeArea[edge] + 'px');
    }
    const styleEl = document.getElementById?.('miyoo-safe-style');
    if (styleEl) {
      styleEl.textContent = `:root{--miyoo-safe-top:${ctx.currentSafeArea.top}px;--miyoo-safe-right:${ctx.currentSafeArea.right}px;--miyoo-safe-bottom:${ctx.currentSafeArea.bottom}px;--miyoo-safe-left:${ctx.currentSafeArea.left}px;}`;
    }
    try {
      window.__MIYOO_SAFE_AREA__ = Object.freeze({ ...ctx.currentSafeArea });
    } catch { /* 只读属性场景跳过。 */ }
    ensureViewportCover();
    virtualScrollbar.sync();
  }

  if (!ctx.isPc) applySafeArea(ctx.currentSafeArea, false);

  // —— 容器适配器：把画板模拟成真实 App 容器（由服务配置 container 声明，核心代码不含任何业务写死） ——
  let container = null;
  try {
    const raw = !ctx.isPc && script?.dataset.miyooContainer && JSON.parse(script.dataset.miyooContainer);
    if (raw && typeof raw === 'object' && !Array.isArray(raw)) container = raw;
  } catch { /* 忽略格式异常的容器配置。 */ }
  ctx.containerBound = Boolean(container);
  let containerVars = { ...(container?.vars && typeof container.vars === 'object' ? container.vars : {}) };
  let deviceSafeArea = { ...ctx.currentSafeArea };
  const containerValues = () => ({ top: deviceSafeArea.top, right: deviceSafeArea.right, bottom: deviceSafeArea.bottom, left: deviceSafeArea.left, ...containerVars });
  const fullscreenParam = typeof container?.fullscreen?.param === 'string' ? container.fullscreen.param : '';
  const fullscreenValue = container?.fullscreen?.value != null ? String(container.fullscreen.value) : '1';
  const isAppContainer = container?.kind === 'app';
  const isolatedStorageKeys = new Set(
    isAppContainer && boardId && container?.storage && typeof container.storage === 'object'
      ? Object.keys(container.storage)
      : [],
  );
  // 仅对适配器 container.storage 声明的键按画板 ID 做前缀隔离，不使用 Proxy 包装 window.localStorage。
  if (isolatedStorageKeys.size > 0 && typeof Storage === 'function') {
    try {
      const nativeLocal = window.localStorage;
      const prefix = '__miyoo_b_' + boardId + ':';
      const origGetItem = Storage.prototype.getItem;
      const origSetItem = Storage.prototype.setItem;
      const origRemoveItem = Storage.prototype.removeItem;
      const scopeKey = (target, key) => {
        const name = String(key);
        return target === nativeLocal && isolatedStorageKeys.has(name) ? prefix + name : name;
      };
      Storage.prototype.getItem = function getItem(key) {
        return origGetItem.call(this, scopeKey(this, key));
      };
      Storage.prototype.setItem = function setItem(key, value) {
        return origSetItem.call(this, scopeKey(this, key), value);
      };
      Storage.prototype.removeItem = function removeItem(key) {
        return origRemoveItem.call(this, scopeKey(this, key));
      };
    } catch { /* 沙箱或禁用存储时跳过。 */ }
  }

  function fillTemplate(value) {
    if (typeof value === 'string') {
      const whole = /^\$\{(\w+)\}$/.exec(value);
      if (whole) return containerValues()[whole[1]] ?? '';
      return value.replace(/\$\{(\w+)\}/g, (_, key) => String(containerValues()[key] ?? ''));
    }
    if (Array.isArray(value)) return value.map(fillTemplate);
    if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, fillTemplate(item)]));
    return value;
  }

  function seedContainerStorage() {
    if (!container?.storage || typeof container.storage !== 'object') return;
    for (const [key, template] of Object.entries(container.storage)) {
      try {
        const value = fillTemplate(template);
        window.localStorage.setItem(key, typeof value === 'string' ? value : JSON.stringify(value));
      } catch { /* 沙箱或禁用存储时跳过。 */ }
    }
  }

  const nativeCalls = new Map();
  let nativeFlushQueued = false;
  function flushNativeCalls() {
    if (ctx.binding && nativeCalls.size) ctx.signal(BRIDGE_PAGE_TYPES.NATIVE_CALLS, { calls: [...nativeCalls.values()].slice(0, 24) });
  }
  function traceNative(channelName, name, handled) {
    const key = channelName + ':' + name;
    const prev = nativeCalls.get(key);
    const isNew = !prev;
    const handledChanged = prev ? prev.handled !== handled : false;
    const entry = prev ?? { channel: channelName, name: String(name).slice(0, 80), handled, count: 0 };
    entry.count += 1;
    entry.handled = handled;
    nativeCalls.set(key, entry);
    if (!handled && entry.count === 1) {
      try { console.warn('[MiYoo] 未模拟的原生方法 ' + channelName + ' ' + entry.name); } catch { /* 忽略。 */ }
    }
    if ((isNew || handledChanged) && !nativeFlushQueued) {
      nativeFlushQueued = true;
      Promise.resolve().then(() => {
        nativeFlushQueued = false;
        flushNativeCalls();
      });
    }
  }

  const pickPath = (data, path) => String(path || 'id').split('.').reduce((node, key) => (node && typeof node === 'object' ? node[key] : undefined), data);
  const presentParam = typeof container?.presentation?.param === 'string' ? container.presentation.param : '';
  function presentationOf(rawUrl) {
    if (!presentParam) return 'push';
    try { return new URL(rawUrl, location.href).searchParams.get(presentParam) ? 'present' : 'push'; } catch { return 'push'; }
  }
  function isValidBridgeUrl(value) {
    if (typeof value !== 'string' || value.length === 0 || value.length > 2048 || /[\s\p{Cc}\\]/u.test(value)) {
      return false;
    }
    try {
      if (value.startsWith('/')) {
        if (value.startsWith('//')) return false;
        const parsed = new URL(value, 'http://placeholder.invalid');
        return parsed.origin === 'http://placeholder.invalid' && !parsed.username && !parsed.password;
      }
      if (/^https?:\/\//i.test(value)) {
        const parsed = new URL(value);
        return (parsed.protocol === 'http:' || parsed.protocol === 'https:') && !parsed.username && !parsed.password;
      }
    } catch {
      return false;
    }
    return false;
  }
  function runNativeAction(spec, data) {
    const action = spec?.action;
    if (action === 'back') {
      try { ctx.performLayerBack(); } catch { /* 忽略。 */ }
      return true;
    }
    if (action === 'close') {
      if (ctx.hasStackParent) ctx.signal(BRIDGE_PAGE_TYPES.POP_PAGE);
      else traceNative('action', 'close（已是最底层，画板里忽略）', true);
      return true;
    }
    if (action === 'openPage') {
      const hasUrlPath = typeof spec.urlPath === 'string' && spec.urlPath.length > 0;
      const fromData = hasUrlPath ? pickPath(data, spec.urlPath) : (spec.url === undefined ? pickPath(data, spec.urlPath) : undefined);
      const target = typeof fromData === 'string' && fromData.length > 0 ? fromData : spec.url;
      if (!isValidBridgeUrl(target)) return false;
      if (ctx.stackEnabled && ctx.binding && typeof ctx.classifyStackNavigation === 'function') {
        const classified = ctx.classifyStackNavigation(target, '');
        if (classified.intercept) {
          ctx.signal(BRIDGE_PAGE_TYPES.PUSH_PAGE, { url: classified.url, presentation: spec.presentation === 'present' ? 'present' : presentationOf(classified.url) });
          return true;
        }
      }
      location.href = target;
      return true;
    }
    return action === 'none';
  }

  const seededQueryValues = new Map();
  function readRawParam(search, name) {
    const found = (search ? search.slice(1).split('&') : []).find(part => paramName(part) === name);
    if (!found) return null;
    const eq = found.indexOf('=');
    const raw = eq >= 0 ? found.slice(eq + 1) : '';
    try { return decodeURIComponent(raw.replace(/\+/g, ' ')); } catch { return raw; }
  }
  function syncContainerQuery(refresh = false) {
    if (!isAppContainer) return;
    try {
      let nextSearch = location.search || '';
      let changed = false;
      const entries = Object.entries(container.query && typeof container.query === 'object' ? container.query : {});
      if (fullscreenParam) entries.push([fullscreenParam, fullscreenValue]);
      for (const [key, template] of entries) {
        const value = String(fillTemplate(template));
        if (value === '') continue;
        if (readRawParam(nextSearch, key) === null && (!refresh || !seededQueryValues.has(key))) {
          nextSearch = appendRawParam(nextSearch, key, value);
          seededQueryValues.set(key, value);
          changed = true;
        } else if (refresh && seededQueryValues.has(key) && seededQueryValues.get(key) !== value && readRawParam(nextSearch, key) === seededQueryValues.get(key)) {
          const parts = (nextSearch ? nextSearch.slice(1).split('&') : []).map(part =>
            (paramName(part) === key ? encodeURIComponent(key) + '=' + encodeURIComponent(value) : part));
          nextSearch = parts.length ? '?' + parts.join('&') : '';
          seededQueryValues.set(key, value);
          changed = true;
        }
      }
      if (changed) history.replaceState(history.state, '', location.pathname + nextSearch + location.hash);
    } catch { /* 无法改写地址时保持原样。 */ }
  }

  const syncLegacyBridge = createLegacyBridgeSync({
    isAppContainer, container, getClientType: () => containerVars.clientType, runNativeAction, traceNative,
  });

  function installContainer() {
    if (!container) return;
    if (typeof container.userAgentAppend === 'string' && container.userAgentAppend) {
      try {
        const original = navigator.userAgent;
        Object.defineProperty(navigator, 'userAgent', { configurable: true, get: () => original + container.userAgentAppend });
      } catch { /* 运行环境不允许覆盖时跳过。 */ }
    }
    if (container.kind !== 'app') return;
    syncContainerQuery(false);
    seedContainerStorage();
    const config = container.bridge;
    if (!config || typeof config !== 'object') return;
    syncLegacyBridge();
    if (typeof config.global !== 'string' || !config.global || isForbiddenPrototypeKey(config.global) || window[config.global]) return;
    const stub = {
      callHandler(name, data, callback) {
        const handler = config.handlers && Object.hasOwn(config.handlers, name) ? config.handlers[name] : null;
        const method = pickPath(data, handler?.methodPath);
        const spec = handler?.methods && Object.hasOwn(handler.methods, method) ? handler.methods[method] : null;
        let result = null;
        if (spec) {
          if (spec.action) runNativeAction(spec, data);
          if (spec.response !== undefined) {
            const value = fillTemplate(spec.response);
            result = spec.as === 'string' && typeof value !== 'string' ? JSON.stringify(value) : value;
          }
          traceNative('callHandler', String(method), true);
        } else {
          traceNative('callHandler', handler ? String(method) : String(name), false);
        }
        Promise.resolve().then(() => { if (typeof callback === 'function') callback(result); });
      },
      registerHandler() {},
      init() {},
      send() {},
      disableJavascriptAlerts() {},
    };
    try { window[config.global] = stub; } catch { return; }
    const ready = typeof config.readyEvent === 'string' && config.readyEvent;
    const fire = () => { try { document.dispatchEvent(new Event(ready)); } catch { /* 忽略。 */ } };
    if (ready) {
      if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', fire, { once: true });
      else fire();
    }
  }
  installContainer();

  function rewriteSafeAreaCss(css) {
    if (ctx.isPc || !rewriteEnabled || typeof css !== 'string' || !/(?:env|constant)\s*\(/i.test(css)) return css;
    let out = '';
    let index = 0;
    while (index < css.length) {
      const ch = css[index];
      if (ch === '/' && css[index + 1] === '*') {
        const end = css.indexOf('*/', index + 2);
        const next = end < 0 ? css.length : end + 2;
        out += css.slice(index, next);
        index = next;
        continue;
      }
      if (ch === '"' || ch === "'") {
        const next = scanQuoted(css, index);
        out += css.slice(index, next);
        index = next;
        continue;
      }
      if ((ch === 'e' || ch === 'E' || ch === 'c' || ch === 'C') && (index === 0 || !/[\w-]/.test(css[index - 1]))) {
        const match = /^(?:env|constant)\s*\(/i.exec(css.slice(index));
        if (match) {
          const openParen = index + match[0].length - 1;
          let scan = openParen + 1;
          let depth = 1;
          let commaAt = -1;
          while (scan < css.length && depth > 0) {
            const cur = css[scan];
            if (cur === '/' && css[scan + 1] === '*') {
              const end = css.indexOf('*/', scan + 2);
              scan = end < 0 ? css.length : end + 2;
              continue;
            }
            if (cur === '"' || cur === "'") { scan = scanQuoted(css, scan); continue; }
            if (cur === '(') depth += 1;
            else if (cur === ')') { depth -= 1; if (depth === 0) break; }
            else if (cur === ',' && depth === 1 && commaAt < 0) commaAt = scan;
            scan += 1;
          }
          if (depth === 0) {
            const arg = css.slice(openParen + 1, commaAt >= 0 ? commaAt : scan)
              .replace(/\/\*[\s\S]*?\*\//g, '').trim().toLowerCase();
            const token = SAFE_AREA_VAR_MAP[arg];
            if (token) {
              const rawFallback = commaAt >= 0 ? css.slice(commaAt + 1, scan).trim() : '';
              const fallback = rawFallback ? rewriteSafeAreaCss(rawFallback) : '0px';
              out += `var(${token}, ${fallback})`;
            } else {
              out += match[0] + rewriteSafeAreaCss(css.slice(openParen + 1, scan)) + ')';
            }
            index = scan + 1;
            continue;
          }
        }
      }
      out += ch;
      index += 1;
    }
    return out;
  }

  let rewritingDynamicCss = false;
  function rewriteDomCssNode(node) {
    if (ctx.isPc || !rewriteEnabled || rewritingDynamicCss || !isElementNode(node)) return;
    if (node.id === 'miyoo-safe-style' || node.closest(miyooOverlaySelector)) return;
    rewritingDynamicCss = true;
    try {
      if (node.localName === 'style' && node.textContent && /(?:env|constant)\s*\(/i.test(node.textContent)) {
        const next = rewriteSafeAreaCss(node.textContent);
        if (next !== node.textContent) node.textContent = next;
      }
      const inline = node.getAttribute?.('style');
      if (inline && /(?:env|constant)\s*\(/i.test(inline)) {
        const next = rewriteSafeAreaCss(inline);
        if (next !== inline) node.setAttribute('style', next);
      }
    } finally {
      rewritingDynamicCss = false;
    }
  }

  if (!ctx.isPc && rewriteEnabled) {
    try {
      const origInsertRule = CSSStyleSheet.prototype.insertRule;
      CSSStyleSheet.prototype.insertRule = function (rule, ...rest) {
        return Reflect.apply(origInsertRule, this, [typeof rule === 'string' ? rewriteSafeAreaCss(rule) : rule, ...rest]);
      };
      for (const method of ['replace', 'replaceSync']) {
        const orig = CSSStyleSheet.prototype[method];
        if (typeof orig === 'function') {
          CSSStyleSheet.prototype[method] = function (text, ...rest) {
            return Reflect.apply(orig, this, [typeof text === 'string' ? rewriteSafeAreaCss(text) : text, ...rest]);
          };
        }
      }
      const origSetProperty = CSSStyleDeclaration.prototype.setProperty;
      CSSStyleDeclaration.prototype.setProperty = function (prop, value, priority) {
        return Reflect.apply(origSetProperty, this, [prop, typeof value === 'string' ? rewriteSafeAreaCss(value) : value, priority]);
      };
      const cssTextDesc = Object.getOwnPropertyDescriptor(CSSStyleDeclaration.prototype, 'cssText');
      if (cssTextDesc?.set) {
        Object.defineProperty(CSSStyleDeclaration.prototype, 'cssText', {
          ...cssTextDesc,
          set(value) {
            return cssTextDesc.set.call(this, typeof value === 'string' ? rewriteSafeAreaCss(value) : value);
          },
        });
      }
    } catch { /* 运行环境限制 CSSOM 原型修改时跳过。 */ }
  }

  const now = () => (typeof performance !== 'undefined' ? performance.now() : Date.now());
  const statusSampler = createStatusSampler(ctx, { scanQuoted, now });

  ctx.applySafeArea = applySafeArea;
  ctx.presentationOf = presentationOf;
  ctx.flushNativeCalls = flushNativeCalls;
  ctx.rewriteDomCssNode = rewriteDomCssNode;
  ctx.isElementNode = isElementNode;
  ctx.scheduleStatusSample = statusSampler.scheduleStatusSample;

  const safeAreaWaiter = createSafeAreaWaiter(ctx, now);
  ctx.waitForSafeArea = safeAreaWaiter.wait;
  let lastSafeAreaSig = '';
  ctx.applyContainerSafeAreaUpdate = data => {
    const nextIsPc = data.isPc ?? ctx.isPc;
    if (!nextIsPc && (data.deviceSafeArea || data.safeArea || data.top !== undefined)) {
      deviceSafeArea = normalizeSafeArea(data.deviceSafeArea ?? data.safeArea ?? data);
    } else if (nextIsPc) {
      deviceSafeArea = { top: 0, right: 0, bottom: 0, left: 0 };
    }
    applySafeArea(isAppContainer ? deviceSafeArea : (data.safeArea ?? data), nextIsPc);
    if (!ctx.isPc && rewriteEnabled) document.querySelectorAll?.('style, [style]')?.forEach?.(rewriteDomCssNode);
    ctx.applyNavigationSafeAreaUpdate?.(data);
    if (nextIsPc) {
      const nextVars = { ...containerVars };
      delete nextVars.clientType;
      if (typeof data.version === 'string' && data.version) nextVars.version = data.version;
      containerVars = nextVars;
    } else {
      containerVars = {
        ...containerVars,
        ...(typeof data.clientType === 'string' && data.clientType && { clientType: data.clientType }),
        ...(typeof data.version === 'string' && data.version && { version: data.version }),
      };
    }
    if (isAppContainer) {
      syncContainerQuery(true);
      seedContainerStorage();
      syncLegacyBridge();
    }
    if (typeof data.theme === 'string') ctx.boardTheme = data.theme === 'dark' ? 'dark' : 'light';
    const nextSig = JSON.stringify({ isPc: ctx.isPc, safeArea: ctx.currentSafeArea, deviceSafeArea });
    const changed = Boolean(lastSafeAreaSig && lastSafeAreaSig !== nextSig);
    lastSafeAreaSig = nextSig;
    safeAreaWaiter.notify();
    if (changed) ctx.markSnapshotDirty?.('safe-area');
    if (typeof CustomEvent === 'function') {
      window.dispatchEvent?.(new CustomEvent('miyoo:safe-area', { detail: { ...ctx.currentSafeArea } }));
    }
  };
}
