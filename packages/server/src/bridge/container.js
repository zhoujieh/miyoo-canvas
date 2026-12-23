import { BRIDGE_PAGE_TYPES } from '@miyoo/schema/bridge-messages';
import { isForbiddenPrototypeKey } from '@miyoo/schema/container';
import { createSafeAreaWaiter } from './safe-area-wait.js';

export function normalizeSafeArea(area) {
  const clean = v => (Number.isFinite(v) && v >= 0 ? Math.round(v * 100) / 100 : 0);
  return {
    top: clean(area?.top),
    right: clean(area?.right),
    bottom: clean(area?.bottom),
    left: clean(area?.left),
  };
}

export function installContainerModule(ctx) {
  const { script, boardId, appendRawParam, paramName, later, unlater, miyooOverlaySelector, rewriteEnabled } = ctx;

  // 虚拟滚动条：手机 / 平板设备像真机一样隐藏桌面原生滚动条（同时让页面可用宽度与真机一致），
  // 滚动时在滚动容器右缘显示一条细长的叠加滚动条，停止后渐隐。PC 设备保留原生滚动条。
  const nativeScrollbarCss = '*{scrollbar-width:none!important}*::-webkit-scrollbar{display:none!important;width:0!important;height:0!important}';
  let scrollbarSheet, scrollbarStyleEl, vscrollHost, vscrollThumb, vscrollFadeTimer = 0, vscrollListening = false;

  function removeVirtualScrollbar() {
    try {
      if (scrollbarSheet && document.adoptedStyleSheets) {
        document.adoptedStyleSheets = document.adoptedStyleSheets.filter(sheet => sheet !== scrollbarSheet);
      }
    } catch { /* 忽略不可写的 adoptedStyleSheets。 */ }
    scrollbarSheet = undefined;
    scrollbarStyleEl?.remove?.();
    scrollbarStyleEl = undefined;
    unlater(vscrollFadeTimer);
    vscrollHost?.remove?.();
    vscrollHost = vscrollThumb = undefined;
  }

  function showVirtualScrollbar(event) {
    if (ctx.isPc || !vscrollThumb) return;
    const target = event.target;
    const isDoc = target === document || target === document.documentElement || target === document.body;
    const el = isDoc ? (document.scrollingElement || document.documentElement) : target;
    if (!isDoc && (!el || el.nodeType !== 1 || el.closest?.(miyooOverlaySelector))) return;
    const client = isDoc ? window.innerHeight : el.clientHeight;
    const total = el.scrollHeight;
    const max = total - client;
    if (!(max > 1) || client < 24) { vscrollThumb.style.opacity = '0'; return; }
    let top, bottom, right;
    if (isDoc) {
      top = ctx.currentSafeArea.top;
      bottom = window.innerHeight - ctx.currentSafeArea.bottom;
      right = window.innerWidth;
    } else {
      const rect = el.getBoundingClientRect();
      top = Math.max(0, rect.top);
      bottom = Math.min(window.innerHeight, rect.bottom);
      right = Math.min(window.innerWidth, rect.right);
      if (bottom - top < 24) { vscrollThumb.style.opacity = '0'; return; }
    }
    const trackTop = top + 3;
    const track = Math.max(0, bottom - top - 6);
    const length = Math.max(24, Math.min(track, track * client / total));
    const position = Math.min(max, Math.max(0, el.scrollTop)) / max;
    const style = vscrollThumb.style;
    style.height = length + 'px';
    style.transform = `translate(${Math.round(right - 5)}px,${(trackTop + (track - length) * position).toFixed(1)}px)`;
    style.background = ctx.boardTheme === 'dark' ? 'rgba(255,255,255,.5)' : 'rgba(0,0,0,.4)';
    style.transition = 'none';
    style.opacity = '1';
    unlater(vscrollFadeTimer);
    vscrollFadeTimer = later(() => {
      if (!vscrollThumb) return;
      vscrollThumb.style.transition = 'opacity .35s ease';
      vscrollThumb.style.opacity = '0';
    }, 800);
  }

  function syncVirtualScrollbar() {
    try {
      if (ctx.isPc) removeVirtualScrollbar();
      else mountVirtualScrollbar();
    } catch { /* 运行环境不支持时保持原生滚动条。 */ }
  }

  function mountVirtualScrollbar() {
    if (typeof document === 'undefined' || !document.documentElement) return;
    if (!scrollbarSheet && !scrollbarStyleEl) {
      try {
        const sheet = new CSSStyleSheet();
        sheet.replaceSync(nativeScrollbarCss);
        document.adoptedStyleSheets = [...document.adoptedStyleSheets, sheet];
        scrollbarSheet = sheet;
      } catch {
        const style = document.createElement?.('style');
        const parent = document.head || document.documentElement;
        if (style && parent) {
          const nonce = script?.dataset.miyooStyleNonce;
          if (nonce) style.setAttribute('nonce', nonce);
          style.id = 'miyoo-scrollbar-style';
          style.textContent = nativeScrollbarCss;
          parent.appendChild(style);
          scrollbarStyleEl = style;
        }
      }
    }
    if (!vscrollHost && typeof document.documentElement.attachShadow === 'function') {
      const host = document.createElement('miyoo-virtual-scrollbar');
      host.setAttribute('data-miyoo-vscroll', '');
      host.setAttribute('aria-hidden', 'true');
      host.style.cssText = 'all:initial;position:fixed;inset:0;z-index:2147483646;pointer-events:none;display:block';
      const thumb = document.createElement('div');
      thumb.style.cssText = 'position:fixed;left:0;top:0;width:3px;height:24px;border-radius:2px;opacity:0;pointer-events:none;will-change:transform,opacity';
      host.attachShadow({ mode: 'open' }).appendChild(thumb);
      document.documentElement.appendChild(host);
      vscrollHost = host;
      vscrollThumb = thumb;
    }
    if (!vscrollListening && typeof document.addEventListener === 'function') {
      vscrollListening = true;
      document.addEventListener('scroll', showVirtualScrollbar, { capture: true, passive: true });
    }
  }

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
      syncVirtualScrollbar();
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
    syncVirtualScrollbar();
  }

  if (!ctx.isPc) applySafeArea(ctx.currentSafeArea, false);

  // —— 容器适配器：把画板模拟成真实 App 容器（由服务配置 container 声明，核心代码不含任何业务写死） ——
  // 让页面走和真机一致的分支：URL 带上 App 标识参数、预置本地缓存、提供与当前设备框一致的 JSBridge 桩。
  let container = null;
  try {
    const raw = !ctx.isPc && script?.dataset.miyooContainer && JSON.parse(script.dataset.miyooContainer);
    if (raw && typeof raw === 'object' && !Array.isArray(raw)) container = raw;
  } catch { /* 忽略格式异常的容器配置。 */ }
  ctx.containerBound = Boolean(container);
  let containerVars = { ...(container?.vars && typeof container.vars === 'object' ? container.vars : {}) };
  // 设备框真实的安全区（供 env() 与 JSBridge 返回使用；App 容器默认全屏，安全区透明不占位）。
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
  // 业务键（如登录 token、用户偏好）保持原生 localStorage，同源所有画板完全共享。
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

  // 原生方法留痕：未模拟的方法在浏览器控制台告警，每个方法只打一次。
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
    if (!handled && entry.count === 1) { try { console.warn('[MiYoo] 未模拟的原生方法 ' + channelName + ' ' + entry.name); } catch { /* 忽略。 */ } }
    if ((isNew || handledChanged) && !nativeFlushQueued) {
      nativeFlushQueued = true;
      Promise.resolve().then(() => { nativeFlushQueued = false; flushNativeCalls(); });
    }
  }
  const pickPath = (data, path) => String(path || 'id').split('.').reduce((node, key) => (node && typeof node === 'object' ? node[key] : undefined), data);
  // 导航类动作映射到画板：back 走（已接管的）history.back，先消费层内历史再弹栈；close 弹出当前层；openPage 压入新层。
  // 打开新页面的转场：默认从右侧移入（push）；容器适配器声明了「弹出」参数（container.presentation.param）、
  // 或桥方法声明 presentation: 'present' 时，从底部移入、关闭时向下退出。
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
    if (action === 'back') { try { ctx.performLayerBack(); } catch { /* 忽略。 */ } return true; }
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
        if (classified.intercept) { ctx.signal(BRIDGE_PAGE_TYPES.PUSH_PAGE, { url: classified.url, presentation: spec.presentation === 'present' ? 'present' : presentationOf(classified.url) }); return true; }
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
      let nextSearch = location.search || '', changed = false;
      const entries = Object.entries(container.query && typeof container.query === 'object' ? container.query : {});
      if (fullscreenParam) entries.push([fullscreenParam, fullscreenValue]);
      for (const [key, template] of entries) {
        const value = String(fillTemplate(template));
        if (value === '') continue;
        if (!refresh && readRawParam(nextSearch, key) === null) {
          nextSearch = appendRawParam(nextSearch, key, value);
          seededQueryValues.set(key, value); changed = true;
        } else if (refresh && seededQueryValues.has(key) && seededQueryValues.get(key) !== value && readRawParam(nextSearch, key) === seededQueryValues.get(key)) {
          const parts = (nextSearch ? nextSearch.slice(1).split('&') : []).map(part =>
            (paramName(part) === key ? encodeURIComponent(key) + '=' + encodeURIComponent(value) : part));
          nextSearch = parts.length ? '?' + parts.join('&') : '';
          seededQueryValues.set(key, value); changed = true;
        }
      }
      if (changed) history.replaceState(history.state, '', location.pathname + nextSearch + location.hash);
    } catch { /* 无法改写地址时保持原样。 */ }
  }
  function installContainer() {
    if (!container) return;
    if (typeof container.userAgentAppend === 'string' && container.userAgentAppend) {
      // 只改页面里读到的 UA（容器标识，如微信 WebView 的 MicroMessenger）；请求头不变。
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
    const legacy = config.legacy && typeof config.legacy === 'object' ? config.legacy : null;
    if (legacy) {
      // 旧通道：iOS 是 window.webkit.messageHandlers.<名>.postMessage({ type, shareData })，安卓是 window.<对象>.<方法>(type, data)。
      const dispatch = (type, data) => {
        const key = String(type);
        const spec = legacy.calls && Object.hasOwn(legacy.calls, key) ? legacy.calls[key] : null;
        if (spec) { runNativeAction(spec, data); traceNative('legacy', key + (spec.label ? ' ' + spec.label : ''), true); }
        else traceNative('legacy', key, false);
      };
      try {
        if (containerVars.clientType === 'ios' && legacy.webkitHandler && !isForbiddenPrototypeKey(legacy.webkitHandler)) {
          const handlers = { ...(window.webkit?.messageHandlers ?? {}), [legacy.webkitHandler]: { postMessage: message => dispatch(message?.type, message?.shareData) } };
          Object.defineProperty(window, 'webkit', { configurable: true, value: { ...(window.webkit ?? {}), messageHandlers: handlers } });
        } else if (
          containerVars.clientType === 'android' &&
          legacy.nativeObject && legacy.nativeMethod &&
          !isForbiddenPrototypeKey(legacy.nativeObject) && !isForbiddenPrototypeKey(legacy.nativeMethod)
        ) {
          window[legacy.nativeObject] = { ...(window[legacy.nativeObject] ?? {}), [legacy.nativeMethod]: (type, data) => dispatch(type, data) };
        }
      } catch { /* 运行环境不允许时跳过。 */ }
    }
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
      registerHandler() {}, init() {}, send() {}, disableJavascriptAlerts() {},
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

  const safeAreaVarMap = {
    'safe-area-inset-top': '--miyoo-safe-top',
    'safe-area-inset-right': '--miyoo-safe-right',
    'safe-area-inset-bottom': '--miyoo-safe-bottom',
    'safe-area-inset-left': '--miyoo-safe-left',
  };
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
          let scan = openParen + 1, depth = 1, commaAt = -1;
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
            const token = safeAreaVarMap[arg];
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
    if (ctx.isPc || !rewriteEnabled || rewritingDynamicCss || !(typeof Element !== 'undefined' ? node instanceof Element : node?.nodeType === 1)) return;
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

  const colorCache = new Map();
  let sampleCanvas, sampleCtx, imageSampleCanvas, imageSampleCtx;
  const imageCache = new Map();
  function cacheSet(map, key, value, max = 64) {
    if (map.has(key)) map.delete(key);
    map.set(key, value);
    while (map.size > max) map.delete(map.keys().next().value);
  }
  function ensureSampleCtx() {
    if (!sampleCtx) {
      sampleCanvas = document.createElement('canvas');
      sampleCanvas.width = 1;
      sampleCanvas.height = 1;
      sampleCtx = sampleCanvas.getContext('2d', { willReadFrequently: true });
    }
    return sampleCtx;
  }
  function parseCssColor(raw) {
    if (!raw || raw === 'transparent' || raw === 'none') return [0, 0, 0, 0];
    if (colorCache.has(raw)) return colorCache.get(raw);
    const context2d = ensureSampleCtx();
    if (!context2d) return null;
    context2d.clearRect(0, 0, 1, 1);
    context2d.fillStyle = '#000000';
    context2d.fillStyle = raw;
    const before = context2d.fillStyle;
    context2d.fillStyle = '#ffffff';
    context2d.fillStyle = raw;
    if (context2d.fillStyle !== before && raw.toLowerCase() !== '#ffffff' && raw.toLowerCase() !== 'white') return null;
    context2d.fillRect(0, 0, 1, 1);
    const data = context2d.getImageData(0, 0, 1, 1).data;
    const parsed = [data[0], data[1], data[2], data[3] / 255];
    cacheSet(colorCache, raw, parsed, 128);
    return parsed;
  }
  function srgbLuminance(r, g, b) {
    const lin = c => {
      const s = c / 255;
      return s <= 0.04045 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
    };
    return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
  }
  function splitTopLevel(input, sep = ',') {
    const parts = [];
    let depth = 0, start = 0;
    for (let i = 0; i < input.length; i++) {
      const c = input[i];
      if (c === '"' || c === "'") { i = scanQuoted(input, i) - 1; continue; }
      if (c === '(') depth += 1;
      else if (c === ')') depth = Math.max(0, depth - 1);
      else if (c === sep && depth === 0) {
        parts.push(input.slice(start, i).trim());
        start = i + 1;
      }
    }
    parts.push(input.slice(start).trim());
    return parts.filter(Boolean);
  }
  function interpolateStops(stops, t) {
    if (!stops.length) return null;
    if (t <= stops[0].pos) return stops[0].color;
    if (t >= stops.at(-1).pos) return stops.at(-1).color;
    for (let i = 0; i < stops.length - 1; i++) {
      const a = stops[i], b = stops[i + 1];
      if (t >= a.pos && t <= b.pos) {
        const span = b.pos - a.pos || 1;
        const k = (t - a.pos) / span;
        return [
          a.color[0] + (b.color[0] - a.color[0]) * k,
          a.color[1] + (b.color[1] - a.color[1]) * k,
          a.color[2] + (b.color[2] - a.color[2]) * k,
          a.color[3] + (b.color[3] - a.color[3]) * k,
        ];
      }
    }
    return stops[0].color;
  }
  function parseGradientStops(tokens, spanPx) {
    const parsed = tokens.map(token => {
      const parts = splitTopLevel(token, ' ');
      const colorToken = parts[0];
      const posToken = parts[1];
      if (!parseCssColor(colorToken)) return null;
      let pos = null;
      if (posToken?.endsWith('%')) pos = parseFloat(posToken) / 100;
      else if (posToken?.endsWith('px') && spanPx > 0) pos = parseFloat(posToken) / spanPx;
      return { color: parseCssColor(colorToken), pos };
    }).filter(Boolean);
    if (!parsed.length) return null;
    if (parsed[0].pos === null) parsed[0].pos = 0;
    if (parsed.at(-1).pos === null) parsed.at(-1).pos = 1;
    let lastIdx = 0;
    for (let i = 1; i < parsed.length; i++) {
      if (parsed[i].pos !== null) {
        const count = i - lastIdx;
        if (count > 1) {
          const step = (parsed[i].pos - parsed[lastIdx].pos) / count;
          for (let j = lastIdx + 1; j < i; j++) parsed[j].pos = parsed[lastIdx].pos + step * (j - lastIdx);
        }
        lastIdx = i;
      }
    }
    return parsed;
  }
  function sampleGradient(layer, rect, x, y) {
    const open = layer.indexOf('(');
    const fn = layer.slice(0, open).trim().toLowerCase();
    const inner = layer.slice(open + 1, -1);
    const parts = splitTopLevel(inner, ',');
    if (parts.length < 2) return null;
    if (fn === 'linear-gradient' || fn === 'repeating-linear-gradient') {
      let angle = 180;
      let stopStart = 0;
      const first = parts[0].toLowerCase();
      if (first.startsWith('to ')) {
        stopStart = 1;
        const dirs = first.slice(3).trim().split(/\s+/);
        let dx = 0, dy = 0;
        if (dirs.includes('right')) dx = 1; else if (dirs.includes('left')) dx = -1;
        if (dirs.includes('bottom')) dy = 1; else if (dirs.includes('top')) dy = -1;
        angle = Math.atan2(dx, -dy) * 180 / Math.PI;
      } else if (/^-?[\d.]+(?:deg|rad|turn|grad)$/.test(first)) {
        stopStart = 1;
        if (first.endsWith('deg')) angle = parseFloat(first);
        else if (first.endsWith('turn')) angle = parseFloat(first) * 360;
        else if (first.endsWith('rad')) angle = parseFloat(first) * 180 / Math.PI;
        else if (first.endsWith('grad')) angle = parseFloat(first) * 0.9;
      }
      const rad = angle * Math.PI / 180;
      const vx = Math.sin(rad), vy = -Math.cos(rad);
      const halfSpan = (Math.abs(rect.width * vx) + Math.abs(rect.height * vy)) / 2 || 1;
      const stops = parseGradientStops(parts.slice(stopStart), halfSpan * 2);
      if (!stops) return null;
      const cx = rect.left + rect.width / 2, cy = rect.top + rect.height / 2;
      const proj = (x - cx) * vx + (y - cy) * vy;
      let t = (proj + halfSpan) / (2 * halfSpan);
      if (fn.startsWith('repeating-') && stops.at(-1).pos > stops[0].pos) {
        const span = stops.at(-1).pos - stops[0].pos;
        t = ((t - stops[0].pos) % span + span) % span + stops[0].pos;
      }
      return interpolateStops(stops, Math.max(0, Math.min(1, t)));
    }
    if (fn === 'radial-gradient') {
      const hasShape = !parseCssColor(splitTopLevel(parts[0], ' ')[0]);
      const stopStart = hasShape ? 1 : 0;
      const cx = rect.left + rect.width / 2, cy = rect.top + rect.height / 2;
      const radius = Math.hypot(rect.width / 2, rect.height / 2) || 1;
      const stops = parseGradientStops(parts.slice(stopStart), radius);
      if (!stops) return null;
      const t = Math.max(0, Math.min(1, Math.hypot(x - cx, y - cy) / radius));
      return interpolateStops(stops, t);
    }
    return null;
  }
  function getImageGrid(source, key) {
    const cached = imageCache.get(key);
    if (cached) { cacheSet(imageCache, key, cached); return cached; }
    if (!imageSampleCtx) {
      imageSampleCanvas = document.createElement('canvas');
      imageSampleCanvas.width = 48;
      imageSampleCanvas.height = 48;
      imageSampleCtx = imageSampleCanvas.getContext('2d', { willReadFrequently: true });
    }
    const w = 48, h = 48;
    try {
      imageSampleCtx.clearRect(0, 0, w, h);
      imageSampleCtx.drawImage(source, 0, 0, w, h);
      const data = imageSampleCtx.getImageData(0, 0, w, h).data;
      const entry = { status: 'ok', w, h, data, nw: source.naturalWidth || source.videoWidth || source.width, nh: source.naturalHeight || source.videoHeight || source.height };
      cacheSet(imageCache, key, entry);
      return entry;
    } catch {
      const entry = { status: 'tainted' };
      cacheSet(imageCache, key, entry);
      return entry;
    }
  }
  const isElementNode = node => (typeof Element !== 'undefined' ? node instanceof Element : Boolean(node && node.nodeType === 1));
  const isImageEl = el => typeof HTMLImageElement !== 'undefined' && el instanceof HTMLImageElement;
  const isMediaOrCanvasEl = el => isImageEl(el)
    || (typeof HTMLVideoElement !== 'undefined' && el instanceof HTMLVideoElement)
    || (typeof HTMLCanvasElement !== 'undefined' && el instanceof HTMLCanvasElement);
  function sampleImageElement(el, rect, x, y, fit = 'fill') {
    if (isImageEl(el) && (!el.complete || !el.naturalWidth)) {
      if (!el.dataset.miyooWatchLoad) {
        el.dataset.miyooWatchLoad = '1';
        el.addEventListener('load', () => scheduleStatusSample(), { once: true });
      }
      return { status: 'pending' };
    }
    const key = isImageEl(el) ? el.currentSrc || el.src : el;
    const grid = getImageGrid(el, key);
    if (grid.status !== 'ok') return grid;
    const nw = grid.nw || rect.width, nh = grid.nh || rect.height;
    let drawW = rect.width, drawH = rect.height, ox = rect.left, oy = rect.top;
    if (fit === 'cover' || fit === 'contain') {
      const scale = fit === 'cover' ? Math.max(rect.width / nw, rect.height / nh) : Math.min(rect.width / nw, rect.height / nh);
      drawW = nw * scale;
      drawH = nh * scale;
      ox = rect.left + (rect.width - drawW) / 2;
      oy = rect.top + (rect.height - drawH) / 2;
    }
    const u = (x - ox) / (drawW || 1), v = (y - oy) / (drawH || 1);
    if (u < 0 || u > 1 || v < 0 || v > 1) return null;
    const px = Math.min(grid.w - 1, Math.max(0, Math.floor(u * grid.w)));
    const py = Math.min(grid.h - 1, Math.max(0, Math.floor(v * grid.h)));
    const idx = (py * grid.w + px) * 4;
    return { status: 'ok', color: [grid.data[idx], grid.data[idx + 1], grid.data[idx + 2], grid.data[idx + 3] / 255] };
  }
  const bgProbes = new Map();
  function sampleUrlBackground(rawUrl, rect, x, y, bgSize) {
    const abs = URL.parse(rawUrl, location.href)?.href;
    if (!abs) return null;
    const cached = imageCache.get(abs);
    if (cached?.status === 'tainted') return cached;
    if (cached?.status === 'ok') {
      const fakeEl = { naturalWidth: cached.nw, naturalHeight: cached.nh };
      let drawW = rect.width, drawH = rect.height, ox = rect.left, oy = rect.top;
      if (bgSize === 'cover' || bgSize === 'contain') {
        const scale = bgSize === 'cover'
          ? Math.max(rect.width / fakeEl.naturalWidth, rect.height / fakeEl.naturalHeight)
          : Math.min(rect.width / fakeEl.naturalWidth, rect.height / fakeEl.naturalHeight);
        drawW = fakeEl.naturalWidth * scale; drawH = fakeEl.naturalHeight * scale;
        ox = rect.left + (rect.width - drawW) / 2; oy = rect.top + (rect.height - drawH) / 2;
      }
      const u = (x - ox) / (drawW || 1), v = (y - oy) / (drawH || 1);
      if (u < 0 || u > 1 || v < 0 || v > 1) return null;
      const px = Math.min(cached.w - 1, Math.max(0, Math.floor(u * cached.w)));
      const py = Math.min(cached.h - 1, Math.max(0, Math.floor(v * cached.h)));
      const idx = (py * cached.w + px) * 4;
      return { status: 'ok', color: [cached.data[idx], cached.data[idx + 1], cached.data[idx + 2], cached.data[idx + 3] / 255] };
    }
    if (!bgProbes.has(abs)) {
      const img = new Image();
      if (URL.parse(abs)?.origin !== location.origin) img.crossOrigin = 'anonymous';
      img.onload = () => { getImageGrid(img, abs); scheduleStatusSample(); };
      img.onerror = () => { cacheSet(imageCache, abs, { status: 'tainted' }); scheduleStatusSample(); };
      img.src = abs;
      bgProbes.set(abs, img);
    }
    return { status: 'pending' };
  }

  function explicitToneFor(elements) {
    for (const el of elements) {
      if (el.closest?.(miyooOverlaySelector)) continue;
      for (let node = el; node; node = node.parentElement) {
        const attr = node.getAttribute?.('data-miyoo-status-bar-tone');
        if (attr === 'light' || attr === 'dark') return attr;
        const cssTone = getComputedStyle(node).getPropertyValue('--miyoo-status-bar-tone').trim().replace(/^["']|["']$/g, '');
        if (cssTone === 'light' || cssTone === 'dark') return cssTone;
      }
    }
    return null;
  }

  function samplePoint(x, y) {
    const cx = Math.min(Math.max(1, x), Math.max(1, window.innerWidth - 1));
    const cy = Math.min(Math.max(1, y), Math.max(1, window.innerHeight - 1));
    const hit = document.elementsFromPoint(cx, cy).filter(el => isElementNode(el) && !el.closest?.(miyooOverlaySelector));
    const explicit = explicitToneFor(hit);
    if (explicit) return { explicit, confidence: 'high' };
    let r = 0, g = 0, b = 0, a = 0;
    let taintedHero = false;
    const blendBehind = color => {
      if (!color || color[3] <= 0) return;
      const w = color[3] * (1 - a);
      r += color[0] * w; g += color[1] * w; b += color[2] * w; a += w;
    };
    for (const el of hit) {
      const cs = getComputedStyle(el);
      const elOpacity = Math.max(0, Math.min(1, parseFloat(cs.opacity) || 0));
      if (cs.visibility === 'hidden' || elOpacity === 0) continue;
      const rect = el.getBoundingClientRect();
      if (isMediaOrCanvasEl(el)) {
        const fit = cs.objectFit || 'fill';
        const sampled = sampleImageElement(el, rect, cx, cy, fit);
        if (sampled?.status === 'tainted' && rect.width >= window.innerWidth * 0.8 && rect.height >= 64 && rect.top <= 4) {
          taintedHero = true;
        } else if (sampled?.status === 'ok') {
          blendBehind([sampled.color[0], sampled.color[1], sampled.color[2], sampled.color[3] * elOpacity]);
        }
      }
      if (a < 0.98 && cs.backgroundImage && cs.backgroundImage !== 'none') {
        const layers = splitTopLevel(cs.backgroundImage, ',');
        for (const layer of layers) {
          if (a >= 0.98) break;
          if (/^url\(/i.test(layer)) {
            const match = /^url\(\s*("([^"]*)"|'([^']*)'|([^)]*))\s*\)/i.exec(layer);
            const url = match?.[2] ?? match?.[3] ?? match?.[4];
            if (url) {
              const sampled = sampleUrlBackground(url, rect, cx, cy, cs.backgroundSize);
              if (sampled?.status === 'tainted' && rect.width >= window.innerWidth * 0.8 && rect.height >= 64 && rect.top <= 4) {
                taintedHero = true;
              } else if (sampled?.status === 'ok') {
                blendBehind([sampled.color[0], sampled.color[1], sampled.color[2], sampled.color[3] * elOpacity]);
              }
            }
          } else if (/gradient\(/i.test(layer)) {
            const gc = sampleGradient(layer, rect, cx, cy);
            if (gc) blendBehind([gc[0], gc[1], gc[2], gc[3] * elOpacity]);
          }
        }
      }
      if (a < 0.98) {
        const bg = parseCssColor(cs.backgroundColor);
        if (bg && bg[3] > 0) blendBehind([bg[0], bg[1], bg[2], bg[3] * elOpacity]);
      }
      if (a >= 0.98) break;
    }
    if (a < 0.98) {
      const base = ctx.boardTheme === 'dark' ? [28, 32, 38, 1] : [255, 255, 255, 1];
      blendBehind(base);
    }
    return {
      color: [Math.round(r), Math.round(g), Math.round(b)],
      luminance: srgbLuminance(r, g, b),
      taintedHero,
      confidence: taintedHero ? 'low' : 'high',
    };
  }

  let prevLeftTone = null, prevRightTone = null, prevBottomTone = null;
  function chooseTone(sample, prevTone) {
    if (sample.explicit) return sample.explicit;
    if (sample.taintedHero) return 'light';
    const lum = sample.luminance;
    if (prevTone === 'dark') return lum < 0.18 ? 'light' : 'dark';
    if (prevTone === 'light') return lum > 0.24 ? 'dark' : 'light';
    return lum < 0.2094 ? 'light' : 'dark';
  }
  function sampleSlot(xs, y, prevTone) {
    let explicit = null, taintedHero = false, sumLum = 0, sumR = 0, sumG = 0, sumB = 0, count = 0;
    for (const x of xs) {
      const s = samplePoint(x, y);
      if (s.explicit) { explicit = s.explicit; break; }
      if (s.taintedHero) taintedHero = true;
      if (s.color) {
        sumR += s.color[0]; sumG += s.color[1]; sumB += s.color[2]; sumLum += s.luminance; count += 1;
      }
    }
    if (explicit) return { explicit, tone: explicit, confidence: 'high', color: null };
    const avg = count ? {
      luminance: sumLum / count,
      color: [Math.round(sumR / count), Math.round(sumG / count), Math.round(sumB / count)],
      taintedHero,
    } : { luminance: ctx.boardTheme === 'dark' ? 0.014 : 1, color: null, taintedHero };
    return {
      tone: chooseTone(avg, prevTone),
      color: avg.color,
      confidence: taintedHero ? 'low' : 'high',
    };
  }
  const toHex = ([r, g, b]) => '#' + [r, g, b].map(v => Math.max(0, Math.min(255, v)).toString(16).padStart(2, '0')).join('');

  const now = () => (typeof performance !== 'undefined' ? performance.now() : Date.now());
  let lastSampleTime = 0, sampleTimer = 0, sampleRaf = 0, publishedAppearance = '';
  function runStatusSample() {
    sampleTimer = 0;
    sampleRaf = 0;
    if (!ctx.binding || document.hidden || ctx.isPc || typeof document.elementsFromPoint !== 'function') return;
    lastSampleTime = now();
    const w = window.innerWidth, h = window.innerHeight;
    if (!w || !h) return;
    const topY = ctx.currentSafeArea.top > 0
      ? Math.max(4, Math.min(ctx.currentSafeArea.top - 4, ctx.currentSafeArea.top * 0.5, h - 2))
      : 2;
    const leftRes = sampleSlot([w * 0.10, w * 0.16, w * 0.22], topY, prevLeftTone);
    const rightRes = sampleSlot([w * 0.78, w * 0.84, w * 0.90], topY, prevRightTone);
    const bottomY = Math.max(2, h - Math.max(4, (ctx.currentSafeArea.bottom || 20) * 0.4));
    const bottomRes = ctx.currentSafeArea.bottom > 0 ? sampleSlot([w * 0.35, w * 0.50, w * 0.65], bottomY, prevBottomTone) : null;
    prevLeftTone = leftRes.tone;
    prevRightTone = rightRes.tone;
    if (bottomRes) prevBottomTone = bottomRes.tone;
    const appearance = {
      leftTone: leftRes.tone,
      rightTone: rightRes.tone,
      bottomTone: bottomRes ? bottomRes.tone : (ctx.boardTheme === 'dark' ? 'light' : 'dark'),
      confidence: leftRes.confidence === 'low' || rightRes.confidence === 'low' ? 'low' : 'high',
    };
    const sig = JSON.stringify(appearance);
    if (sig !== publishedAppearance) {
      publishedAppearance = sig;
      ctx.signal(BRIDGE_PAGE_TYPES.STATUS_BAR_APPEARANCE, { appearance });
    }
  }
  function scheduleStatusSample() {
    if (!ctx.binding || document.hidden || ctx.isPc || sampleRaf || sampleTimer) return;
    if (typeof document.elementsFromPoint !== 'function' || typeof requestAnimationFrame !== 'function') return;
    const waitMs = Math.max(0, 125 - (now() - lastSampleTime));
    if (waitMs > 0 && typeof setTimeout === 'function') {
      sampleTimer = setTimeout(() => {
        sampleTimer = 0;
        if (!document.hidden && !sampleRaf) sampleRaf = requestAnimationFrame(runStatusSample);
      }, waitMs);
    } else {
      sampleRaf = requestAnimationFrame(runStatusSample);
    }
  }
  document.addEventListener?.('visibilitychange', () => {
    if (!document.hidden) scheduleStatusSample();
  });

  ctx.applySafeArea = applySafeArea;
  ctx.presentationOf = presentationOf;
  ctx.flushNativeCalls = flushNativeCalls;
  ctx.rewriteDomCssNode = rewriteDomCssNode;
  ctx.isElementNode = isElementNode;
  ctx.scheduleStatusSample = scheduleStatusSample;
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
    containerVars = {
      ...containerVars,
      ...(typeof data.clientType === 'string' && data.clientType && { clientType: data.clientType }),
      ...(typeof data.version === 'string' && data.version && { version: data.version }),
    };
    if (isAppContainer) { syncContainerQuery(true); seedContainerStorage(); }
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
  void toHex;
}
