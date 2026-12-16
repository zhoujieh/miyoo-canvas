(function installBridge(entry) {
  'use strict';
  // 同源子页的设计脚本可异步到达，解析期只登记回调。模块入口传回原标签及其来源信息。
  const script = entry ?? document.currentScript ?? (typeof miyooDeferredEntry === 'undefined' ? null : miyooDeferredEntry);
  if (script?.hasAttribute?.('async') && document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', () => installBridge(script), { once: true });
    return;
  }
  // 强制 Trusted Types 时，子页只使用代理随 HTML 发出的静态桥，不向空白子页动态写入脚本 URL。
  const bridgeURL = script?.dataset.miyooTrustedTypes === 'true' ? null : script?.src?.split('?')[0];
  function parentBridgeOrigin() {
    try {
      const root = window.parent.document.documentElement;
      if (window.parent.origin === window.origin && window.origin !== 'null' &&
          (root.hasAttribute('data-miyoo-loader') || root.hasAttribute('data-miyoo-bridge'))) return window.origin;
    } catch { /* 跨源父页不能作为同源设计桥。 */ }
    return null;
  }
  let canvasOrigin = parentBridgeOrigin() ?? script?.dataset.miyooCanvasOrigin;
  if (!canvasOrigin || window.parent === window || document.documentElement.hasAttribute('data-miyoo-bridge')) return;
  document.documentElement.setAttribute('data-miyoo-bridge', '');

  const channel = 'miyoo-bridge/1';
  const miyooOverlaySelector = '[data-miyoo-overlay],[data-miyoo-vscroll]';
  const sandboxed = window.origin === 'null';
  const loadFailed = script?.dataset.miyooLoadFailed === 'true';
  const boardId = script?.dataset.miyooBoard || '';
  const boardParam = '__miyoo_board';
  // 仅按第一个 ? 分割地址。后续 ? 属于值，不能当作分隔符，也不重新序列化原始查询串。
  function appendRawParam(search, name, value) {
    const pair = encodeURIComponent(name) + '=' + encodeURIComponent(value);
    return search ? search + '&' + pair : '?' + pair;
  }
  function paramName(part) {
    const key = part.split('=', 1)[0];
    try { return decodeURIComponent(key.replace(/\+/g, ' ')); } catch { return key; }
  }
  const searchParts = location.search ? location.search.slice(1).split('&') : [];
  const businessParts = searchParts.filter(part => paramName(part) !== boardParam);
  if (businessParts.length !== searchParts.length) {
    const cleanSearch = businessParts.length ? '?' + businessParts.join('&') : '';
    try {
      history.replaceState(history.state, '', location.pathname + cleanSearch + location.hash);
    } catch { /* 沙箱可能禁止改写地址。 */ }
  }
  let isPc = script?.dataset.miyooPc === 'true';
  const rewriteEnabled = script?.dataset.miyooSafeAreaRewrite !== 'false';
  let currentSafeArea = { top: 0, right: 0, bottom: 0, left: 0 };
  let boardTheme = 'light';
  try {
    const initial = script?.dataset.miyooSafeArea && JSON.parse(script.dataset.miyooSafeArea);
    if (initial && typeof initial === 'object') currentSafeArea = normalizeSafeArea(initial);
  } catch { /* 忽略格式异常的初始安全区。 */ }

  function normalizeSafeArea(area) {
    const clean = v => (Number.isFinite(v) && v >= 0 ? Math.round(v * 100) / 100 : 0);
    return {
      top: clean(area?.top),
      right: clean(area?.right),
      bottom: clean(area?.bottom),
      left: clean(area?.left),
    };
  }

  // 虚拟滚动条：手机 / 平板设备像真机一样隐藏桌面原生滚动条（同时让页面可用宽度与真机一致），
  // 滚动时在滚动容器右缘显示一条细长的叠加滚动条，停止后渐隐。PC 设备保留原生滚动条。
  const nativeScrollbarCss = '*{scrollbar-width:none!important}*::-webkit-scrollbar{display:none!important;width:0!important;height:0!important}';
  let scrollbarSheet, scrollbarStyleEl, vscrollHost, vscrollThumb, vscrollFadeTimer = 0, vscrollListening = false;

  const later = (fn, ms) => (typeof setTimeout === 'function' ? setTimeout(fn, ms) : 0);
  const unlater = id => { if (id && typeof clearTimeout === 'function') clearTimeout(id); };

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
    if (isPc || !vscrollThumb) return;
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
      top = currentSafeArea.top;
      bottom = window.innerHeight - currentSafeArea.bottom;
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
    style.background = boardTheme === 'dark' ? 'rgba(255,255,255,.5)' : 'rgba(0,0,0,.4)';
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
      if (isPc) removeVirtualScrollbar();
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
    if (isPc || typeof document.querySelector !== 'function') return;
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

  function applySafeArea(area, pc = isPc) {
    isPc = Boolean(pc);
    const root = document.documentElement;
    if (isPc) {
      for (const edge of ['top', 'right', 'bottom', 'left']) root.style?.removeProperty?.('--miyoo-safe-' + edge);
      document.getElementById?.('miyoo-safe-style')?.remove?.();
      syncVirtualScrollbar();
      return;
    }
    currentSafeArea = normalizeSafeArea(area);
    for (const edge of ['top', 'right', 'bottom', 'left']) {
      root.style?.setProperty?.('--miyoo-safe-' + edge, currentSafeArea[edge] + 'px');
    }
    const styleEl = document.getElementById?.('miyoo-safe-style');
    if (styleEl) {
      styleEl.textContent = `:root{--miyoo-safe-top:${currentSafeArea.top}px;--miyoo-safe-right:${currentSafeArea.right}px;--miyoo-safe-bottom:${currentSafeArea.bottom}px;--miyoo-safe-left:${currentSafeArea.left}px;}`;
    }
    try {
      window.__MIYOO_SAFE_AREA__ = Object.freeze({ ...currentSafeArea });
    } catch { /* 只读属性场景跳过。 */ }
    ensureViewportCover();
    syncVirtualScrollbar();
  }

  if (!isPc) applySafeArea(currentSafeArea, false);

  // —— 容器适配器：把画板模拟成真实 App 容器（由服务配置 container 声明，核心代码不含任何业务写死） ——
  // 让页面走和真机一致的分支：URL 带上 App 标识参数、预置本地缓存、提供与当前设备框一致的 JSBridge 桩。
  let container = null;
  try {
    const raw = !isPc && script?.dataset.miyooContainer && JSON.parse(script.dataset.miyooContainer);
    if (raw && typeof raw === 'object' && !Array.isArray(raw)) container = raw;
  } catch { /* 忽略格式异常的容器配置。 */ }
  let containerVars = { ...(container?.vars && typeof container.vars === 'object' ? container.vars : {}) };
  // 设备框真实的安全区（供 env() 与 JSBridge 返回使用；App 容器默认全屏，安全区透明不占位）。
  let deviceSafeArea = { ...currentSafeArea };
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
    if (binding && nativeCalls.size) signal('nativeCalls', { calls: [...nativeCalls.values()].slice(0, 24) });
  }
  function traceNative(channel, name, handled) {
    const key = channel + ':' + name;
    const prev = nativeCalls.get(key);
    const isNew = !prev;
    const handledChanged = prev ? prev.handled !== handled : false;
    const entry = prev ?? { channel, name: String(name).slice(0, 80), handled, count: 0 };
    entry.count += 1;
    entry.handled = handled;
    nativeCalls.set(key, entry);
    if (!handled && entry.count === 1) { try { console.warn('[MiYoo] 未模拟的原生方法 ' + channel + ' ' + entry.name); } catch { /* 忽略。 */ } }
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
    if (action === 'back') { try { performLayerBack(); } catch { /* 忽略。 */ } return true; }
    if (action === 'close') {
      if (hasStackParent) signal('pop-page');
      else traceNative('action', 'close（已是最底层，画板里忽略）', true);
      return true;
    }
    if (action === 'openPage') {
      const hasUrlPath = typeof spec.urlPath === 'string' && spec.urlPath.length > 0;
      const fromData = hasUrlPath ? pickPath(data, spec.urlPath) : (spec.url === undefined ? pickPath(data, spec.urlPath) : undefined);
      const target = typeof fromData === 'string' && fromData.length > 0 ? fromData : spec.url;
      if (!isValidBridgeUrl(target)) return false;
      if (stackEnabled && binding && typeof classifyStackNavigation === 'function') {
        const classified = classifyStackNavigation(target, '');
        if (classified.intercept) { signal('push-page', { url: classified.url, presentation: spec.presentation === 'present' ? 'present' : presentationOf(classified.url) }); return true; }
      }
      location.href = target;
      return true;
    }
    return action === 'none';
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
    try {
      const hasRawParam = (search, name) => search.slice(1).split('&').some(part => paramName(part) === name);
      let nextSearch = location.search || '';
      let changed = false;
      for (const [key, template] of Object.entries(container.query && typeof container.query === 'object' ? container.query : {})) {
        const value = fillTemplate(template);
        if (value !== '' && !hasRawParam(nextSearch, key)) {
          nextSearch = appendRawParam(nextSearch, key, value);
          changed = true;
        }
      }
      if (fullscreenParam && !hasRawParam(nextSearch, fullscreenParam)) {
        nextSearch = appendRawParam(nextSearch, fullscreenParam, fullscreenValue);
        changed = true;
      }
      if (changed) history.replaceState(history.state, '', location.pathname + nextSearch + location.hash);
    } catch { /* 无法改写地址时保持原样。 */ }
    seedContainerStorage();
    const config = container.bridge;
    if (!config || typeof config !== 'object') return;
    const legacy = config.legacy && typeof config.legacy === 'object' ? config.legacy : null;
    if (legacy) {
      // 旧通道：iOS 是 window.webkit.messageHandlers.<名>.postMessage({ type, shareData })，安卓是 window.<对象>.<方法>(type, data)。
      const dispatch = (type, data) => {
        const key = String(type);
        const spec = legacy.calls?.[key];
        if (spec) { runNativeAction(spec, data); traceNative('legacy', key + (spec.label ? ' ' + spec.label : ''), true); }
        else traceNative('legacy', key, false);
      };
      try {
        if (containerVars.clientType === 'ios' && legacy.webkitHandler) {
          const handlers = { ...(window.webkit?.messageHandlers ?? {}), [legacy.webkitHandler]: { postMessage: message => dispatch(message?.type, message?.shareData) } };
          Object.defineProperty(window, 'webkit', { configurable: true, value: { ...(window.webkit ?? {}), messageHandlers: handlers } });
        } else if (containerVars.clientType === 'android' && legacy.nativeObject && legacy.nativeMethod) {
          window[legacy.nativeObject] = { ...(window[legacy.nativeObject] ?? {}), [legacy.nativeMethod]: (type, data) => dispatch(type, data) };
        }
      } catch { /* 运行环境不允许时跳过。 */ }
    }
    if (typeof config.global !== 'string' || !config.global || window[config.global]) return;
    const stub = {
      callHandler(name, data, callback) {
        const handler = config.handlers?.[name];
        const method = pickPath(data, handler?.methodPath);
        const spec = handler?.methods?.[method];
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
    if (isPc || !rewriteEnabled || typeof css !== 'string' || !/(?:env|constant)\s*\(/i.test(css)) return css;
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
    if (isPc || !rewriteEnabled || rewritingDynamicCss || !(typeof Element !== 'undefined' ? node instanceof Element : node?.nodeType === 1)) return;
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
  if (!isPc && rewriteEnabled) {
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

  let binding;
  let scheduled = false, publishedState;

  const send = message => window.parent.postMessage({ channel, ...message }, canvasOrigin);
  const snapshot = () => {
    const root = document.documentElement;
    return {
      url: location.href, route: location.pathname + location.search + location.hash,
      ...(loadFailed && { loadFailed }),
      title: document.title, scrollX: window.scrollX, scrollY: window.scrollY,
      viewport: { w: window.innerWidth, h: window.innerHeight },
      documentSize: { w: root.scrollWidth, h: root.scrollHeight }, sandboxed,
    };
  };
  function publish() {
    if (!binding || scheduled) return;
    scheduled = true;
    requestAnimationFrame(() => {
      scheduled = false;
      if (!binding) return;
      const state = snapshot();
      const signature = JSON.stringify(state);
      if (signature !== publishedState) {
        publishedState = signature;
        signal('state', { state });
      }
    });
  }


  let canvas = false, canvasInteractive = false, canvasTool = 'preview', canvasZoomShortcuts = false, editTarget, editHit, canvasHover;
  let restoring = 0, locatingElement = false, mode = false, disclosureAction = 0;
  let hostSpace = false, modifierPick = false, modifierPickPress = false, lastPointerClient = null, pendingEditTarget = null, pendingEnterEdit = false;
  let canvasMetrics={x:0,y:0,sx:1,sy:1,dpr:window.devicePixelRatio||1};
  function nestedMetrics(record) {
    const rect=record.frame.getBoundingClientRect(), sx=rect.width/record.frame.offsetWidth, sy=rect.height/record.frame.offsetHeight;
    return {x:canvasMetrics.x+(rect.left+record.frame.clientLeft*sx)*canvasMetrics.sx,
      y:canvasMetrics.y+(rect.top+record.frame.clientTop*sy)*canvasMetrics.sy,
      sx:canvasMetrics.sx*sx,sy:canvasMetrics.sy*sy,dpr:canvasMetrics.dpr,clip:canvasMetrics.clip};
  }
  const properties = Object.fromEntries([
    'left', 'top', 'width', 'height', 'margin', 'gap', 'padding', 'opacity', 'borderRadius',
    'fontWeight', 'fontSize', 'lineHeight', 'letterSpacing', 'textAlign',
    'color', 'backgroundColor', 'fill', 'borderColor', 'stroke', 'borderWidth', 'border', 'display',
  ].map(prop => [prop, prop.replace(/[A-Z]/g, letter => '-' + letter.toLowerCase())]));
  const tokenName = /^--[a-z\d_-]+$/i;
  const tokenReference = /^var\((--[a-z\d_-]+)\)$/i;
  const unsafeValue = /[;\\\x00-\x1f\x7f]|\/\*|(?:url|attr|image|expression)\s*\(|javascript\s*:/i;
  const originals = new WeakMap();
  const modified = new Set();

  function find(selector) {
    if (typeof selector !== 'string') return null;
    try {
      const element = document.querySelector(selector);
      return element?.closest(miyooOverlaySelector) ? null : element;
    } catch {
      return null;
    }
  }

  function selectorOf(element) {
    const unique = candidate => find(candidate) === element && document.querySelectorAll(candidate).length === 1;
    if (element.id) {
      const id = '#' + CSS.escape(element.id);
      if (unique(id)) return id;
    }
    if (element.hasAttribute('data-testid')) {
      const testId = '[data-testid="' + CSS.escape(element.getAttribute('data-testid')) + '"]';
      if (unique(testId)) return testId;
    }
    let path = '';
    for (let node = element; node; node = node.parentElement) {
      const tag = CSS.escape(node.localName);
      const classes = [...node.classList].map(name => '.' + CSS.escape(name)).join('');
      const siblings = [...(node.parentElement?.children ?? [])].filter(sibling => sibling.localName === node.localName);
      const suffix = siblings.length > 1 ? ':nth-of-type(' + (siblings.indexOf(node) + 1) + ')' : '';
      const tail = path ? ' > ' + path : '';
      if (unique(tag + classes + tail)) return tag + classes + tail;
      path = tag + classes + suffix + tail;
      if (unique(path)) return path;
    }
    return null;
  }

  function collectTokens(element, computed) {
    const tokens = new Map();
    const names = new Set();
    const visited = new Set();
    let budget = 8192;
    const canScan = () => tokens.size < 256 && budget > 0;
    function scanStyle(style) {
      for (let i = 0; style && i < style.length && canScan(); i += 1) {
        budget -= 1;
        const name = style.item(i);
        if (!tokenName.test(name) || names.has(name)) continue;
        names.add(name);
        const value = computed.getPropertyValue(name).trim();
        if (value && !/\bvar\s*\(/i.test(value)) tokens.set(name, value);
      }
    }
    function scanRules(rules) {
      for (let i = 0; rules && i < rules.length && canScan(); i += 1) {
        budget -= 1;
        const rule = rules[i];
        scanStyle(rule.style);
        if (rule.cssRules) scanRules(rule.cssRules);
        if (rule.styleSheet) scanSheet(rule.styleSheet);
      }
    }
    function scanSheet(sheet) {
      if (visited.has(sheet)) return;
      visited.add(sheet);
      try { scanRules(sheet.cssRules); } catch { /* 跨域样式表不可读。 */ }
    }
    scanStyle(element.style);
    scanStyle(document.documentElement.style);
    for (const sheet of document.styleSheets) {
      if (!canScan()) break;
      budget -= 1;
      scanSheet(sheet);
    }
    return [...tokens].map(([name, value]) => ({ name, value }));
  }

  function describe(element, selector = selectorOf(element), includeTokens = true) {
    if (!selector || !element.isConnected) return null;
    const { x, y, width: w, height: h } = element.getBoundingClientRect();
    const computed = getComputedStyle(element);
    const text = element.getClientRects().length && computed.visibility === 'visible'
      ? (element.innerText ?? element.textContent ?? '').trim().replace(/\s+/g, ' ').slice(0, 80) : '';
    const hasDirectText = element.childNodes
      ? [...element.childNodes].some(node => node.nodeType === 3 && /\S/.test(node.nodeValue ?? ''))
        || (element.localName === 'textarea' && Boolean(element.value?.trim()))
        || (element.localName === 'input' && !/^(hidden|checkbox|radio|range|color|file|image)$/i.test(element.type)
          && Boolean((element.value || element.placeholder)?.trim()))
      : Boolean(text);
    const isSvg = element.namespaceURI === 'http://www.w3.org/2000/svg';
    const isSvgGraphic = isSvg && (typeof SVGGraphicsElement === 'undefined'
      ? element.localName !== 'defs' : element instanceof SVGGraphicsElement);
    return {
      selector, canSelectParent: Boolean(element.parentElement), tag: element.localName, id: element.id, classes: [...element.classList],
      text, hasDirectText, isSvg, isSvgGraphic,
      rect: { x, y, w, h },
      ...(includeTokens && { tokens: collectTokens(element, computed) }),
      styles: Object.fromEntries(Object.entries(properties).map(([prop, css]) => [prop, {
        computed: computed.getPropertyValue(css), inline: element.style?.getPropertyValue(css) ?? '',
      }])),
    };
  }

  let host, measurement;
  const accentBlue = '#009bff';

  function mountSurface() {
    if (host) return;
    host = document.createElement('miyoo-review-surface');
    const shadow = host.attachShadow({mode: 'open'});
    const style = document.createElement('style');
    host.setAttribute('data-miyoo-overlay', '');
    host.setAttribute('aria-hidden', 'true');
    style.textContent = `:host{all:initial;--review-bubble-blue:${accentBlue};position:fixed;inset:0;z-index:2147483647;pointer-events:none}*{box-sizing:border-box}
    .measure{position:fixed;pointer-events:none;overflow:hidden;inset:0}
    .measure-area{position:fixed;pointer-events:none;overflow:hidden}
    .measure-label{position:fixed;pointer-events:none;max-width:min(180px,100vw);overflow:hidden;text-overflow:ellipsis;white-space:nowrap;padding:1px 4px;border-radius:3px;background:var(--review-bubble-blue);color:white;font:11px/16px system-ui,sans-serif}
    .measure-label.size{background:#9533ec;transform-origin:0 0}`;
    shadow.append(style);
    measurement = document.createElement('div'); measurement.className = 'measure'; measurement.setAttribute('aria-hidden','true'); shadow.append(measurement);
    (document.body || document.documentElement).append(host);
    const selectionStyle = document.createElement('style');
    selectionStyle.textContent = `
    :root[data-miyoo-comment-pointer], :root[data-miyoo-comment-pointer] * { cursor: none !important; }
    :root:is([data-miyoo-canvas-tool="edit"], [data-miyoo-canvas-pick="true"]),
    :root:is([data-miyoo-canvas-tool="edit"], [data-miyoo-canvas-pick="true"]) * { cursor: crosshair !important; }
    :root:is([data-miyoo-canvas-tool="edit"], [data-miyoo-canvas-tool="comment"], [data-miyoo-canvas-pick="true"]) [data-miyoo-canvas-hover] { outline: 1px dashed #9533ec !important; outline-offset: -1px !important; }
  `;
    (document.head || document.documentElement).append(selectionStyle);
  }

  function renderOverlay() {
    if (!host) return;
    const modal = document.querySelector('dialog:modal');
    const container = modal || document.body || document.documentElement;
    if (host.parentElement !== container) container.append(host);
    renderMeasurement();
    scheduleAnchors();
  }

  const cleanURL = () => location.pathname + location.search + location.hash;
  function selector(el) {
    if (!el || el === document.body) return 'body';
    if (el === document.documentElement) return 'html';
    if (el.id && document.querySelectorAll('#'+CSS.escape(el.id)).length === 1) return '#'+CSS.escape(el.id);
    const parts=[];
    for (let node=el; node?.parentElement && node!==document.body && parts.length<12; node=node.parentElement) {
      const peers=[...node.parentElement.children].filter(x=>x.tagName===node.tagName);
      parts.unshift(node.tagName.toLowerCase()+':nth-of-type('+(peers.indexOf(node)+1)+')');
      if (node.parentElement===document.body) parts.unshift('body');
    }
    return parts.join(' > ');
  }
  const textOf = el => (el?.getAttribute('aria-label') || el?.textContent || '').trim().replace(/\s+/g,' ').slice(0,160);
  function locator(el) { return {css:selector(el),tag:el.tagName,text:textOf(el)}; }
  function resolve(l) {
    if (!l) return null;
    let el; try { el=document.querySelector(l.css); } catch {}
    if (el?.tagName===l.tag && textOf(el)===l.text) return el;
    if (!l.text) return null;
    const matches=[...document.getElementsByTagName(l.tag)].filter(x=>textOf(x)===l.text);
    return matches.length===1 ? matches[0] : null;
  }
  function visible(el) {
    if (!el?.isConnected || el.closest('[hidden],[inert],[aria-hidden="true"]')) return false;
    const r=el.getBoundingClientRect(), s=getComputedStyle(el);
    return r.width>0 && r.height>0 && s.visibility!=='hidden' && s.display!=='none';
  }
  function point(el, anchor) {
    if (!visible(el)) return null;
    const r=el.getBoundingClientRect();
    const x=r.left+r.width*anchor.x, y=r.top+r.height*anchor.y;
    if (x<0 || x>innerWidth || y<0 || y>innerHeight) return null;
    for(let p=el.parentElement;p;p=p.parentElement) {
      const s=getComputedStyle(p), b=p.getBoundingClientRect();
      if (/(auto|scroll|hidden|clip)/.test(s.overflowY) && (y<b.top || y>b.bottom)) return null;
      if (/(auto|scroll|hidden|clip)/.test(s.overflowX) && (x<b.left || x>b.right)) return null;
    }
    const hit=document.elementsFromPoint(x,y).find(e=>e!==host);
    if (hit && hit!==el && !el.contains(hit) && !hit.contains(el)) return null;
    return {x,y,r};
  }
  function scrollState(el) {
    const out=[];
    for(let p=el.parentElement;p;p=p.parentElement) if(p.scrollHeight>p.clientHeight+2 || p.scrollWidth>p.clientWidth+2) out.push({target:locator(p),top:p.scrollTop,left:p.scrollLeft});
    return {window:{x:scrollX,y:scrollY},containers:out};
  }
  // Only UI disclosure actions that actually reveal an overlay are eligible for replay.
  const overlaySelector='[role="dialog"],[aria-modal="true"],dialog[open],[popover]:popover-open,[class*="modal"],[class*="Modal"],[class*="drawer"],[class*="Drawer"],[class*="popup"],[class*="Popup"],[class*="sheet"],[class*="Sheet"]';
  const overlays=()=>[...document.querySelectorAll(overlaySelector)].filter(visible);
  let trail=[], lastRoute=cleanURL();
  const unsafe = el => el.closest('form') || /保存|提交|确认支付|删除|清空|发送|发放|下单|购买|充值|启用|停用|退出|登录/.test(textOf(el));
  document.addEventListener('click', e=>{
    if(mode || restoring || e.composedPath().includes(host) || !e.isTrusted) return;
    const el=e.target.closest('button,a,[role="button"],[role="tab"],[aria-controls],[tabindex]') || e.target;
    if (unsafe(el)) return;
    const before=new Set(overlays()), route=cleanURL(), target=locator(el);
    scheduleDisclosure(()=>{
      if (route!==cleanURL()) {trail=[];lastRoute=cleanURL();return;}
      const opened=overlays().filter(x=>!before.has(x));
      if(opened.length && !trail.some(a=>a.target.css===target.css)) trail.push({target,overlay:locator(opened[opened.length-1])});
      else if(el.getAttribute('role')==='tab' && overlays().length) trail.push({target});
      if(trail.length>8) trail=trail.slice(-8);
    },180);
  },true);
  function context(el,x,y) {
    const r=el.getBoundingClientRect();
    const open=overlays();
    return {route:cleanURL(),title:document.title,target:locator(el),x:(x-r.left)/r.width,y:(y-r.top)/r.height,scroll:scrollState(el),trail:open.length?trail:[],overlay:open.length?locator(open[open.length-1]):null};
  }

  function scheduleDisclosure(callback, delay) {
    const action = ++disclosureAction;
    setTimeout(() => {
      if (action === disclosureAction) callback();
    }, delay);
  }

  const wait=ms=>new Promise(r=>setTimeout(r,ms));
  async function focus(note,request) {
    restoring=request;
    try {
      if(cleanURL()!==note.anchor.route) return navigateAnchor(note.anchor.route);
      if (note.anchor.frames?.length) return await focusNested(note,request);
      if(note.anchor.overlay && !visible(resolve(note.anchor.overlay))) {
        for(const action of note.anchor.trail||[]){
          if(restoring!==request)return;
          let opener;
          for(let i=0;i<30;i++){opener=resolve(action.target);if(visible(opener))break;await wait(100);}
          if(!visible(opener)||unsafe(opener))throw Error('无法恢复弹窗入口，请先打开对应弹窗');
          if(action.overlay && visible(resolve(action.overlay)))continue;
          opener.click();await wait(250);
        }
      }
      let el;
      for(let i=0;i<60;i++){
        if(restoring!==request)return;
        el=resolve(note.anchor.target);
        if(visible(el) && (!note.anchor.overlay||visible(resolve(note.anchor.overlay))))break;
        await wait(100);
      }
      if(!visible(el)||note.anchor.overlay&&!visible(resolve(note.anchor.overlay)))throw Error('目标模块尚未加载，请打开对应页面后重试');
      for(const s of [...(note.anchor.scroll?.containers||[])].reverse()){const c=resolve(s.target);if(c)c.scrollTo({top:s.top,left:s.left,behavior:'instant'});}
      window.scrollTo({top:note.anchor.scroll?.window.y||0,left:note.anchor.scroll?.window.x||0,behavior:'instant'});
      await wait(100);if(!point(el,note.anchor))el.scrollIntoView({block:'center',inline:'nearest',behavior:'instant'});
      await wait(160);if(restoring!==request)return;
      if(!point(el,note.anchor))throw Error('目标被遮挡，请关闭遮挡层后重试');
      return { located: true };
    } catch(error) {if(restoring===request) throw error;}
    finally {if(restoring===request)restoring=0;}
  }
  async function focusNested(note,request) {
    const frame = find(note.anchor.frames[0].selector), record=nestedFrames.get(frame);
    if (!record || !visible(frame)) throw Error('请先打开对应的组件页面');
    frame.scrollIntoView({block:'center',inline:'nearest',behavior:'instant'});
    const child = { ...note, anchor: { ...note.anchor, route: note.anchor.frames[0].route,
      frames: note.anchor.frames.slice(1) } };
    const result = await nestedRequest(record,'focusAnchor',{note:child,request});
    if (!result?.navigating) return result;
    for (let i=0;i<20;i++) {
      await wait(100);
      if (restoring !== request) return;
      if (record.synced && (await nestedRequest(record,'getState')).route === child.anchor.route) {
        return await nestedRequest(record,'focusAnchor',{note:child,request});
      }
    }
    throw Error('请先打开对应的组件页面');
  }

  const block = event => { if(event.cancelable)event.preventDefault();event.stopImmediatePropagation(); };
  function canvasHit(event){
    if (canvasTool === 'preview' || space || restoring) return true;
    if(!canvasInteractive || !canvasMetrics.clip)return false;
    const points=event.touches?.length?[...event.touches]:event.changedTouches?.length?[...event.changedTouches]:[event];
    return points.every(point=>{
      let x=point.clientX,y=point.clientY;
      if(!Number.isFinite(x)||!Number.isFinite(y)||x<0||y<0||x>=innerWidth||y>=innerHeight)return false;
      const screenX=canvasMetrics.x+x*canvasMetrics.sx,screenY=canvasMetrics.y+y*canvasMetrics.sy,c=canvasMetrics.clip;
      if(screenX<c.left||screenX>=c.right||screenY<c.top||screenY>=c.bottom)return false;
      const hit=document.elementFromPoint(x,y),target=event.target;
      if(target instanceof Element && hit && target!==hit && !target.contains(hit) && !hit.contains(target))return false;
      let child=window;
      try {while(child!==child.parent){const element=child.frameElement;if(!element)break;const rect=element.getBoundingClientRect(),sx=rect.width/element.offsetWidth,sy=rect.height/element.offsetHeight;
        x=rect.left+(element.clientLeft+x)*sx;y=rect.top+(element.clientTop+y)*sy;
        if(element.ownerDocument.elementFromPoint(x,y)!==element)return false;child=child.parent;}}
      catch { /* Cross-origin parents can only supply the visible bounds. */ }
      return true;
    });
  }
  for(const type of ['pointerdown','pointerup','pointermove','mousedown','mouseup','click','dblclick','auxclick','contextmenu','touchstart','touchmove','touchend','wheel']){
    window.addEventListener(type,event=>{if(!canvas || event.composedPath().includes(host))return;if(!canvasHit(event)){setCanvasHover(null);block(event);}}, {capture:true,passive:false});
  }

  function reportContextMenu(event) {
    if (!binding || event.defaultPrevented) return;
    event.preventDefault();
    signal('contextmenu', { x: event.clientX, y: event.clientY });
  }

  // 点选态先报告画板菜单，再由页面输入隔离器阻止事件。
  window.addEventListener('contextmenu', event => {
    if (canvasTool !== 'preview') reportContextMenu(event);
  }, true);
  window.addEventListener('contextmenu', event => {
    if (canvasTool === 'preview') reportContextMenu(event);
  });

  function setCanvasHover(element) {
    if (canvasHover === element) return;
    canvasHover?.removeAttribute('data-miyoo-canvas-hover');
    canvasHover = element;
    canvasHover?.setAttribute('data-miyoo-canvas-hover', '');
  }
  const hasPickModifier = event => Boolean((event.metaKey || event.ctrlKey) && !event.altKey);
  const isSpaceKey = event => event.code === 'Space' || event.key === ' ';
  const isZoomWheel = event => Boolean((event.metaKey || event.ctrlKey) && !event.altKey);
  const editableSelector = 'input,textarea,select,[role="textbox"],[role="searchbox"],[role="combobox"],[role="spinbutton"]';
  function isEditableNode(node) {
    if (!node || typeof node !== 'object') return false;
    if (typeof node.isContentEditable === 'boolean') {
      if (node.isContentEditable) return true;
      return Boolean(node.matches?.(editableSelector));
    }
    return Boolean(node.matches?.(editableSelector + ',[contenteditable]:not([contenteditable="false"])'));
  }
  function isEditableEvent(event) {
    const path = typeof event.composedPath === 'function' ? event.composedPath() : null;
    if (path?.length) {
      const primary = path.find(node => node && (typeof node.matches === 'function' || typeof node.closest === 'function' || typeof node.isContentEditable === 'boolean'));
      if (primary) {
        if (typeof primary.isContentEditable === 'boolean') {
          if (primary.isContentEditable) return true;
          return path.some(node => node && Boolean(node.matches?.(editableSelector))) || Boolean(primary.closest?.(editableSelector));
        }
        return path.some(isEditableNode) || Boolean(primary.closest?.(editableSelector + ',[contenteditable]:not([contenteditable="false"])'));
      }
    }
    const target = event.target === window || event.target === document ? document.activeElement : event.target;
    return isEditableNode(target) || Boolean(target?.closest?.(editableSelector + ',[contenteditable]:not([contenteditable="false"])'));
  }
  function canvasPointToScreen(clientX, clientY) {
    if (!Number.isFinite(clientX) || !Number.isFinite(clientY) || clientX < 0 || clientY < 0 || clientX >= innerWidth || clientY >= innerHeight) return null;
    const x = canvasMetrics.x + clientX * canvasMetrics.sx;
    const y = canvasMetrics.y + clientY * canvasMetrics.sy;
    const clip = canvasMetrics.clip;
    if (clip && (x < clip.left || x >= clip.right || y < clip.top || y >= clip.bottom)) return null;
    return { x, y };
  }
  function setSpaceOverlay(active) {
    hostSpace = Boolean(active);
    if (hostSpace) {
      modifierPickPress = false;
      setCanvasPick(false);
      setCanvasHover(null);
      clearCommentPointer();
    }
    for (const record of nestedFrames.values()) nestedPost(record, 'canvas-space', { active: hostSpace });
  }
  function setCanvasPick(active) {
    const next = Boolean(active && canvas && binding && canvasInteractive && canvasTool === 'preview' && !space && !hostSpace && !restoring);
    if (modifierPick !== next) {
      modifierPick = next;
      if (next) document.documentElement?.setAttribute?.('data-miyoo-canvas-pick', 'true');
      else document.documentElement?.removeAttribute?.('data-miyoo-canvas-pick');
      for (const record of nestedFrames.values()) nestedPost(record, 'canvas-pick', { active: next });
    }
    if (!next) {
      if (canvasTool === 'preview') setCanvasHover(null);
      return;
    }
    if (lastPointerClient && !canvasHover) {
      const hit = targetAt(lastPointerClient.x, lastPointerClient.y);
      const picked = hit && !nestedFrames.has(hit) ? pickedElementFromNode(hit) : null;
      setCanvasHover(picked);
    }
  }
  // 仅向已绑定的父画布发送当前文档的像素坐标。与元素级 inspect-hover 独立。
  let pointerFrame = 0, pointerOwner, pointerPoint;
  function clearCommentPointer() {
    if (!pointerPoint) return;
    cancelAnimationFrame(pointerFrame);
    pointerFrame = 0;
    pointerPoint = pointerOwner = null;
    document.documentElement.removeAttribute('data-miyoo-comment-pointer');
    signal('comment-pointer', { point: null });
  }
  function pointerEnabled() {
    return canvas && binding && canvasInteractive && canvasTool === 'comment' && !space && !hostSpace && !restoring &&
      !document.hidden && canvasMetrics.clip;
  }
  // 镜头瞬移时，浏览器可能把按下交给父页 iframe 元素，只将松开发给子页。
  // 同文档点击仍完全由原 annotation-add 处理。无按下的释放只传坐标，不能单独创建标记。
  let localPress = false, releaseFrame = 0;
  function cancelRelease() {
    cancelAnimationFrame(releaseFrame);
    releaseFrame = 0;
    localPress = false;
  }
  window.addEventListener('pointerdown', event => {
    cancelRelease();
    localPress = pointerEnabled() && event.isTrusted && event.pointerType === 'mouse';
  }, true);
  window.addEventListener('pointerup', event => {
    const local = localPress;
    cancelRelease();
    if (local || !pointerEnabled() || !event.isTrusted || !event.isPrimary || event.button !== 0 ||
        event.pointerType !== 'mouse' || !canvasHit(event)) return;
    const point = { x: event.clientX, y: event.clientY };
    releaseFrame = requestAnimationFrame(() => {
      releaseFrame = 0;
      if (pointerEnabled()) signal('comment-pointer', { point, released: true });
    });
  }, true);
  for (const type of ['click', 'pointercancel', 'keydown']) window.addEventListener(type, cancelRelease, true);
  for (const type of ['blur', 'pagehide']) window.addEventListener(type, cancelRelease);
  function commentPointer(x, y, owner = null) {
    if (!pointerEnabled() || !Number.isFinite(x) || !Number.isFinite(y) ||
        x < 0 || x >= innerWidth || y < 0 || y >= innerHeight) return clearCommentPointer();
    pointerPoint = { x, y };
    pointerOwner = owner;
    if (pointerFrame) return;
    pointerFrame = requestAnimationFrame(() => {
      pointerFrame = 0;
      if (!pointerEnabled() || (pointerOwner && document.elementFromPoint(pointerPoint.x, pointerPoint.y) !== pointerOwner.frame)) return clearCommentPointer();
      if (!pointerOwner) document.documentElement.toggleAttribute('data-miyoo-comment-pointer', true);
      signal('comment-pointer', { point: pointerPoint });
    });
  }
  window.addEventListener('pointermove', event => {
    if (event.buttons && pointerEnabled()) localPress = true;
    if (!pointerEnabled() || event.pointerType === 'touch' || event.buttons || !canvasHit(event)) return clearCommentPointer();
    commentPointer(event.clientX, event.clientY);
  }, true);
  window.addEventListener('pointerout', event => {
    if (!event.relatedTarget && !pointerOwner) clearCommentPointer();
  }, true);
  window.addEventListener('touchstart', clearCommentPointer, { capture: true, passive: true });
  for (const type of ['pointercancel', 'blur', 'pagehide']) window.addEventListener(type, clearCommentPointer);
  document.addEventListener('visibilitychange', clearCommentPointer);

  function setCanvasTool(tool) {
    if (canvasTool === tool) {
      if (document.documentElement) document.documentElement.dataset.miyooCanvasTool = tool;
      return;
    }
    cancelRelease();
    const keepSelection = tool === 'edit' && ((pendingEditTarget && pendingEditTarget === editTarget) || (pendingEnterEdit && activeNested));
    pendingEditTarget = null;
    pendingEnterEdit = false;
    modifierPickPress = false;
    if (!keepSelection) {
      editTarget?.removeAttribute('data-miyoo-canvas-selected');
      editTarget = null;
      editHit = null;
      activeNested = null;
      clearSharedOutlines();
      renderMeasurement();
    }
    setCanvasHover(null);
    clearCommentPointer();
    canvasTool = tool;
    if (tool !== 'preview') {
      modifierPick = false;
      document.documentElement?.removeAttribute?.('data-miyoo-canvas-pick');
    }
    for (const record of nestedFrames.values()) {
      nestedPost(record, 'setCanvasTool', { tool, ...(keepSelection && record === activeNested ? { preserveSelection: true } : null) });
    }
    mode = tool === 'comment';
    document.documentElement.dataset.miyooCanvasTool = tool;
    if (mode) {
      const modal = document.querySelector('dialog:modal');
      if (modal) modal.append(host);
    } else if (host.parentElement !== document.body) {
      document.body.append(host);
    }
  }

  function changeCanvasTool(tool, options) {
    if (canvasTool === tool) {
      if (document.documentElement) document.documentElement.dataset.miyooCanvasTool = tool;
      return;
    }
    disclosureAction += 1;
    locatingElement = false;
    suppressTouchClick = false;
    if (options?.preserveSelection) {
      if (editTarget) pendingEditTarget = editTarget;
      if (activeNested) pendingEnterEdit = true;
    }
    setCanvasTool(tool);
    renderOverlay();
  }

  function pickedElementFromNode(element) {
    if (!(element instanceof Element) || element.closest?.(miyooOverlaySelector)) return null;
    // Icons and inline spans inside a control are selected as their control.
    return element.closest?.('button,a,input,textarea,select,[role="button"]')
      || element.closest?.('svg') || element;
  }

  function pickedElement(event) {
    const element = event.composedPath().find(node => node instanceof Element);
    return pickedElementFromNode(element);
  }

  function selectForEdit(el, selector, locating = false, options = null) {
    if (!el?.style) return null;
    clearSharedOutlines();
    activeNested=null;
    for (const record of nestedFrames.values()) nestedPost(record,'clearSelection');
    editTarget?.removeAttribute('data-miyoo-canvas-selected');
    editTarget = el;
    editTarget.setAttribute('data-miyoo-canvas-selected','');
    locatingElement = locating;
    pendingEditTarget = options?.enterEdit ? el : null;
    pendingEnterEdit = false;
    mountSurface();
    renderOverlay();
    const element = describe(el, selector);
    signal('inspect-select', { element, ...(options?.enterEdit ? { enterEdit: true } : null) });
    return element;
  }
  function selectForHit(el) {
    if(!el?.style)return;
    if(editHit===el && editTarget?.isConnected && (editTarget===el || editTarget.contains(el))) {
      selectForEdit(editTarget.parentElement || el);
    } else {editHit=el;selectForEdit(el);}
  }
  let measureSignature = '';
  function splitSelectors(text) {
    const out = [];
    let start = 0, paren = 0, bracket = 0, quote = '';
    for (let i = 0; i < text.length; i += 1) {
      const ch = text[i];
      if (quote) {
        if (ch === '\\') { i += 1; continue; }
        if (ch === quote) quote = '';
        continue;
      }
      if (ch === '"' || ch === "'") quote = ch;
      else if (ch === '(') paren += 1;
      else if (ch === ')' && paren > 0) paren -= 1;
      else if (ch === '[') bracket += 1;
      else if (ch === ']' && bracket > 0) bracket -= 1;
      else if (ch === ',' && !paren && !bracket) { out.push(text.slice(start, i).trim()); start = i + 1; }
    }
    const tail = text.slice(start).trim();
    if (tail) out.push(tail);
    return out;
  }

  function selectorSpecificity(sel) {
    const cleaned = sel
      .replace(/(["'])(?:\\.|(?!\1).)*\1/g, '')
      .replace(/:where\([^()]*\)/g, '');
    const ids = (cleaned.match(/#[\w-]+/g) || []).length;
    const classes = (cleaned.match(/\.[\w-]+|\[[^\]]+\]|:(?!:)(?!where\b|is\b|not\b|has\b)[\w-]+/g) || []).length;
    const types = (cleaned.replace(/#[\w-]+|\.[\w-]+|\[[^\]]+\]|::?[\w-]+(?:\([^)]*\))?/g, '').match(/(?:^|[\s>+~])([a-zA-Z][\w-]*)/g) || []).length;
    return [ids, classes, types];
  }

  function compareSpecificity(a, b) {
    return (a[0] - b[0]) || (a[1] - b[1]) || (a[2] - b[2]);
  }

  const DYNAMIC_PSEUDO_RE = /:(?:hover|active|focus|focus-visible|focus-within|visited|target)\b|::/;
  const SINGLE_CLASS_RE = /^\.(?:\\.|[^\s>+~,:.[\]#])+$/;
  const SEMANTIC_COMPONENT_RE = /(?:^|[-_])(?:card|btn|button|title|header|footer|panel|modal|dialog|item|nav|menu|tab|badge|tag|chip|alert|toast|input|field|list|table|row|cell|avatar|icon|logo|hero|section|container|wrapper|box|layout)(?:$|[-_])/i;
  const UTILITY_CLASS_RE = /^\.(?:p|px|py|pt|pb|pl|pr|m|mx|my|mt|mb|ml|mr|w|h|min-w|max-w|min-h|max-h|text|bg|border|rounded|flex|grid|gap|items|justify|font|leading|tracking|opacity|shadow|z|top|right|bottom|left|inset|overflow|block|inline|hidden|relative|absolute|fixed|sticky|cursor|select|pointer-events|transition|duration|ease|truncate|size|space-x|space-y)(?:-|$)/i;

  function computeFallbackSignature(el) {
    if (!el || el.nodeType !== 1) return null;
    const classes = [...el.classList].sort();
    if (!classes.length) return null;
    const parent = el.parentElement;
    return JSON.stringify({
      tag: el.localName,
      classes,
      parentTag: parent?.localName || '',
      parentClasses: parent ? [...parent.classList].sort() : [],
    });
  }

  function matchFallbackSignature(rawSig) {
    let sig = rawSig;
    if (typeof rawSig === 'string') {
      try { sig = JSON.parse(rawSig); } catch { return []; }
    }
    if (!sig?.tag || !sig.classes?.length) return [];
    const clsKey = sig.classes.join(' ');
    const parentClsKey = (sig.parentClasses || []).join(' ');
    const out = [];
    for (const el of document.querySelectorAll(sig.tag)) {
      if (el.closest?.('[data-miyoo-overlay]')) continue;
      if ([...el.classList].sort().join(' ') !== clsKey) continue;
      const parent = el.parentElement;
      if ((parent?.localName || '') !== (sig.parentTag || '')) continue;
      const pCls = parent ? [...parent.classList].sort().join(' ') : '';
      if (pCls !== parentClsKey) continue;
      out.push(el);
    }
    return out;
  }

  function isGuardedSelector(selector, rule) {
    const trimmed = (selector || '').trim();
    if (!trimmed || trimmed === '*' || /(?:^|[\s>+~])\*$/.test(trimmed)) return 'wildcard';
    if (/^[a-z][a-z0-9-]*$/i.test(trimmed) || /(?:^|[\s>+~])[a-z][a-z0-9-]*$/i.test(trimmed)) return 'bare-tag';
    if (SINGLE_CLASS_RE.test(trimmed)) {
      if (trimmed.includes('\\')) return 'utility-class';
      const name = trimmed.slice(1);
      const declCount = rule?.style?.length ?? 0;
      if (!SEMANTIC_COMPONENT_RE.test(name) && (declCount === 1 || (declCount <= 4 && UTILITY_CLASS_RE.test(trimmed)))) {
        return 'utility-class';
      }
    }
    return null;
  }

  function readOriginalInline(el, prop, cssProp) {
    const orig = originals.get(el);
    const family = styleFamily(prop);
    if (orig && (orig.tracked.has(prop) || orig.inline.has(family))) {
      const decls = orig.inline.get(family)?.declarations ?? [];
      const direct = decls.find(([name]) => name === cssProp);
      if (direct) return { value: direct[1]?.trim() ?? '', important: direct[2] === 'important' };
      const parts = shorthandParts[prop] || [];
      const matched = decls.filter(([name, value]) => value?.trim() && (parts.includes(name) || relatedShorthands[family]?.includes(name)));
      if (matched.length) {
        return { value: matched[0][1].trim(), important: matched.some(([, , priority]) => priority === 'important') };
      }
      return { value: '', important: false };
    }
    return {
      value: el.style?.getPropertyValue(cssProp)?.trim() ?? '',
      important: el.style?.getPropertyPriority(cssProp) === 'important',
    };
  }

  function resolveEffectiveRule(el, prop) {
    if (!el || el.nodeType !== 1) return { mode: 'single', reason: 'no-element', count: 1 };
    const cssProp = properties[prop] || prop;
    const { value: inlineVal, important: inlineImportant } = readOriginalInline(el, prop, cssProp);
    if (inlineVal && inlineImportant) return { mode: 'single', reason: 'inline', count: 1 };

    let bestImp = null, bestNorm = null, order = 0, hasUnreadableSheet = false;
    const visited = new Set();
    function record(selector, priority, specificity, rule) {
      const candidate = { selector, specificity, order, rule };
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
          const raw = rule.style.getPropertyValue(cssProp)?.trim();
          if (raw) {
            for (const s of splitSelectors(rule.selectorText)) {
              if (DYNAMIC_PSEUDO_RE.test(s)) continue;
              let matched = false;
              try { matched = el.matches(s); } catch {}
              if (matched) {
                record(s.trim(), rule.style.getPropertyPriority(cssProp), selectorSpecificity(s), rule);
              }
            }
          }
        } else if (rule.type === 3 && rule.styleSheet) {
          scanSheet(rule.styleSheet);
        } else if (rule.type === 4) {
          const cond = rule.conditionText || rule.media?.mediaText;
          if (!cond || matchMedia(cond).matches) scanRules(rule.cssRules);
        } else if (rule.type === 12) {
          if (rule.conditionText && CSS.supports(rule.conditionText)) scanRules(rule.cssRules);
        } else if (rule.cssRules) {
          scanRules(rule.cssRules);
        }
      }
    }
    function scanSheet(sheet) {
      if (!sheet || sheet.disabled || visited.has(sheet)) return;
      visited.add(sheet);
      let rules;
      try { rules = sheet.cssRules; } catch { hasUnreadableSheet = true; return; }
      scanRules(rules);
    }
    for (const sheet of document.styleSheets) {
      scanSheet(sheet);
    }
    if (inlineVal && !bestImp) return { mode: 'single', reason: 'inline', count: 1 };
    const winner = bestImp || bestNorm;
    if (!winner) {
      if (hasUnreadableSheet) {
        const sig = computeFallbackSignature(el);
        if (!sig) return { mode: 'single', reason: 'no-classes', count: 1 };
        return { mode: 'fallback', fallbackSignature: sig, count: matchFallbackSignature(sig).length || 1 };
      }
      return { mode: 'single', reason: 'no-rule', count: 1 };
    }
    const guard = isGuardedSelector(winner.selector, winner.rule);
    if (guard) return { mode: 'single', reason: guard, ruleSelector: winner.selector, count: 1 };
    let count = 1;
    try { count = document.querySelectorAll(winner.selector).length || 1; } catch {}
    return { mode: 'rule', ruleSelector: winner.selector, count };
  }

  let sharedOutlineLayer = null;
  let sharedOutlineTargets = null;
  let sharedOutlinePrimary = null;
  function clearSharedOutlines() {
    sharedOutlineTargets = null;
    sharedOutlinePrimary = null;
    if (sharedOutlineLayer) { sharedOutlineLayer.remove(); sharedOutlineLayer = null; }
  }
  function renderSharedOutlines(targets, primaryEl) {
    clearSharedOutlines();
    const connected = (targets || []).filter(el => el?.isConnected);
    if (connected.length <= 1 || typeof document === 'undefined') return;
    const host = document.documentElement;
    if (!host) return;
    sharedOutlineTargets = connected;
    sharedOutlinePrimary = primaryEl;
    sharedOutlineLayer = document.createElement('div');
    sharedOutlineLayer.setAttribute('data-miyoo-overlay', 'shared-outlines');
    sharedOutlineLayer.style.cssText = 'position:fixed;inset:0;pointer-events:none;z-index:2147483645;';
    const shadow = sharedOutlineLayer.attachShadow({ mode: 'open' });
    const style = document.createElement('style');
    style.textContent = '.shared-outline{position:fixed;border:1px dashed rgba(99,102,241,0.5);border-radius:2px;box-sizing:border-box;pointer-events:none;}';
    shadow.append(style);
    for (const el of connected) {
      if (el === primaryEl) continue;
      const r = el.getBoundingClientRect?.();
      if (!r || r.width <= 0 || r.height <= 0) continue;
      const box = document.createElement('div');
      box.className = 'shared-outline';
      box.style.left = `${r.left}px`;
      box.style.top = `${r.top}px`;
      box.style.width = `${r.width}px`;
      box.style.height = `${r.height}px`;
      shadow.append(box);
    }
    host.append(sharedOutlineLayer);
  }
  function repositionSharedOutlines() {
    if (!sharedOutlineLayer || !sharedOutlineTargets) return;
    const shadow = sharedOutlineLayer.shadowRoot;
    if (!shadow) return;
    const connected = sharedOutlineTargets.filter(el => el?.isConnected);
    if (connected.length <= 1) { clearSharedOutlines(); return; }
    const boxes = [...shadow.querySelectorAll('.shared-outline')];
    let idx = 0;
    for (const el of connected) {
      if (el === sharedOutlinePrimary) continue;
      const r = el.getBoundingClientRect?.();
      if (!r || r.width <= 0 || r.height <= 0) continue;
      const box = boxes[idx++] || document.createElement('div');
      if (!box.parentNode) {
        box.className = 'shared-outline';
        shadow.append(box);
      }
      box.style.left = `${r.left}px`;
      box.style.top = `${r.top}px`;
      box.style.width = `${r.width}px`;
      box.style.height = `${r.height}px`;
    }
    while (idx < boxes.length) boxes[idx++].remove();
  }

  function findSharedTargets({ selector, ruleSelector, fallbackSignature }) {
    if (ruleSelector) {
      try {
        return [...document.querySelectorAll(ruleSelector)].filter(el => !el.closest?.('[data-miyoo-overlay]'));
      } catch { return []; }
    }
    if (fallbackSignature) return matchFallbackSignature(fallbackSignature);
    const single = find(selector);
    return single ? [single] : [];
  }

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
    const el = (canvasTool === 'edit' || locatingElement) && editTarget;
    if (!el || !visible(el)) {
      if (measureSignature) { measurement.replaceChildren(); measureSignature=''; }
      return;
    }
    // Axis-aligned boxes only: a rotated or skewed ancestor cannot be represented by rectangular bands.
    for (let node=el;node;node=node.parentElement) {
      const transform=getComputedStyle(node).transform;
      if (transform !== 'none') {
        try { const m=new DOMMatrixReadOnly(transform); if (Math.abs(m.b)>0.001 || Math.abs(m.c)>0.001 || m.a<=0 || m.d<=0) { measurement.replaceChildren(); measureSignature=''; return; } }
        catch { measurement.replaceChildren(); measureSignature=''; return; }
      }
    }
    const s=getComputedStyle(el), r=el.getBoundingClientRect();
    if(r.right<=0 || r.bottom<=0 || r.left>=innerWidth || r.top>=innerHeight) { measurement.replaceChildren(); measureSignature=''; return; }
    const n=v=>Number.parseFloat(v)||0, px=v=>Math.round(v*10)/10;
    const p={top:n(s.paddingTop),right:n(s.paddingRight),bottom:n(s.paddingBottom),left:n(s.paddingLeft)};
    const b={top:n(s.borderTopWidth),right:n(s.borderRightWidth),bottom:n(s.borderBottomWidth),left:n(s.borderLeftWidth)};
    const width=s.width==='auto'?el.offsetWidth:n(s.width)+(s.boxSizing==='border-box'?0:p.left+p.right+b.left+b.right);
    const height=s.height==='auto'?el.offsetHeight:n(s.height)+(s.boxSizing==='border-box'?0:p.top+p.bottom+b.top+b.bottom);
    if (!(width>0 && height>0)) { measurement.replaceChildren(); measureSignature=''; return; }
    const sx=r.width/width, sy=r.height/height;
    const inner={left:r.left+b.left*sx,right:r.right-b.right*sx,top:r.top+b.top*sy,bottom:r.bottom-b.bottom*sy};
    const areas=[],labels=[];
    function area(kind,x,y,w,h,value) {
      if(w<=0 || h<=0)return;
      areas.push({kind,x,y,w,h});
      labels.push({kind,x:x+w/2,y:y+h/2,text:value});
    }
    area('padding',inner.left,inner.top,inner.right-inner.left,p.top*sy,String(px(p.top)));
    area('padding',inner.left,inner.bottom-p.bottom*sy,inner.right-inner.left,p.bottom*sy,String(px(p.bottom)));
    area('padding',inner.left,inner.top+p.top*sy,p.left*sx,Math.max(0,inner.bottom-inner.top-(p.top+p.bottom)*sy),String(px(p.left)));
    area('padding',inner.right-p.right*sx,inner.top+p.top*sy,p.right*sx,Math.max(0,inner.bottom-inner.top-(p.top+p.bottom)*sy),String(px(p.right)));
    const isFlex=/^(inline-)?flex$/.test(s.display),isGrid=/^(inline-)?grid$/.test(s.display);
    if (isFlex || isGrid) {
      const children=[...el.children].filter(child=>{const cs=getComputedStyle(child);return visible(child)&&cs.display!=='contents'&&!['absolute','fixed'].includes(cs.position);}).slice(0,100)
        .map(child=>({rect:child.getBoundingClientRect(),style:getComputedStyle(child)}));
      for (const axis of ['x','y']) {
        if (isFlex && axis !== (s.flexDirection.startsWith('row')?'x':'y')) continue;
        const sorted=[...children].sort((a,c)=>axis==='x'?a.rect.left-c.rect.left:a.rect.top-c.rect.top);
        const used=new Set();
        for (const a of sorted) {
          let best=null;
          for (const c of sorted) {
            if(a===c)continue;
            const crossStart=axis==='x'?Math.max(a.rect.top,c.rect.top):Math.max(a.rect.left,c.rect.left);
            const crossEnd=axis==='x'?Math.min(a.rect.bottom,c.rect.bottom):Math.min(a.rect.right,c.rect.right);
            const start=axis==='x'?a.rect.right+n(a.style.marginRight)*sx:a.rect.bottom+n(a.style.marginBottom)*sy;
            const end=axis==='x'?c.rect.left-n(c.style.marginLeft)*sx:c.rect.top-n(c.style.marginTop)*sy;
            if(crossEnd<=crossStart || end-start<=0.5)continue;
            if(!best || end-start<best.length) best={start,end,crossStart,crossEnd,length:end-start};
          }
          if(!best)continue;
          const scale=axis==='x'?sx:sy, actual=best.length/scale, declared=n(axis==='x'?s.columnGap:s.rowGap);
          const auto=isFlex && /^(space-between|space-around|space-evenly)$/.test(s.justifyContent) && actual>declared+0.5;
          if(!auto && (declared<=0 || Math.abs(actual-declared)>0.75))continue;
          const key=[axis,Math.round(best.start),Math.round(best.end),Math.round(best.crossStart),Math.round(best.crossEnd)].join(':');
          if(used.has(key))continue;used.add(key);
          const text=auto?'自动':String(px(actual));
          if(axis==='x')area('gap',best.start,best.crossStart,best.length,best.crossEnd-best.crossStart,text);
          else area('gap',best.crossStart,best.start,best.crossEnd-best.crossStart,best.length,text);
        }
      }
    }
    const [wMode, hMode] = layoutSizeMode(el, s);
    const dimText = (v, mode) => mode ? px(v) + ' ' + mode : String(px(v));
    labels.unshift({kind:'size',x:r.left,y:r.top,text:dimText(width,wMode)+' × '+dimText(height,hMode)});
    const signature=JSON.stringify({areas,labels,rect:[r.left,r.top,r.right,r.bottom],metrics:canvasMetrics,viewport:[innerWidth,innerHeight]});if(signature===measureSignature)return;measureSignature=signature;
    const fragment=document.createDocumentFragment();
    const ns='http://www.w3.org/2000/svg', svg=document.createElementNS(ns,'svg');
    svg.setAttribute('width','100%');svg.setAttribute('height','100%');svg.style.cssText='position:fixed;inset:0;overflow:hidden;pointer-events:none';
    const defs=document.createElementNS(ns,'defs'), dx=1/(canvasMetrics.sx*canvasMetrics.dpr),dy=1/(canvasMetrics.sy*canvasMetrics.dpr);
    for(const [kind,color] of [['padding',accentBlue],['gap','#d932b9']]){
      const pattern=document.createElementNS(ns,'pattern');pattern.id='measure-'+kind;pattern.setAttribute('patternUnits','userSpaceOnUse');pattern.setAttribute('width',8*dx);pattern.setAttribute('height',8*dy);
      const background=document.createElementNS(ns,'rect');background.setAttribute('width',8*dx);background.setAttribute('height',8*dy);background.setAttribute('fill',color);background.setAttribute('opacity','.07');pattern.append(background);
      const stripe=document.createElementNS(ns,'path');stripe.setAttribute('d',`M ${-2*dx} ${8*dy} L ${0} ${8*dy} L ${8*dx} ${0} L ${6*dx} ${0} Z M ${6*dx} ${8*dy} L ${8*dx} ${8*dy} L ${10*dx} ${6*dy} L ${8*dx} ${6*dy} Z`);stripe.setAttribute('fill',color);stripe.setAttribute('opacity','.27');pattern.append(stripe);defs.append(pattern);
    }
    svg.append(defs);
    for(const a of areas){const rect=document.createElementNS(ns,'rect');for(const [k,v] of Object.entries({x:a.x,y:a.y,width:a.w,height:a.h}))rect.setAttribute(k,v);rect.setAttribute('fill',`url(#measure-${a.kind})`);svg.append(rect);}
    const snapX=x=>(Math.round((canvasMetrics.x+x*canvasMetrics.sx)*canvasMetrics.dpr)/canvasMetrics.dpr-canvasMetrics.x)/canvasMetrics.sx;
    const snapY=y=>(Math.round((canvasMetrics.y+y*canvasMetrics.sy)*canvasMetrics.dpr)/canvasMetrics.dpr-canvasMetrics.y)/canvasMetrics.sy;
    const left=snapX(r.left),right=snapX(r.right),top=snapY(r.top),bottom=snapY(r.bottom);
    for(const box of [{x:left,y:top,width:right-left,height:dy},{x:left,y:bottom-dy,width:right-left,height:dy},{x:left,y:top,width:dx,height:bottom-top},{x:right-dx,y:top,width:dx,height:bottom-top}]){
      const rect=document.createElementNS(ns,'rect');for(const [k,v] of Object.entries(box))rect.setAttribute(k,Math.max(k==='width'||k==='height'?0:-Infinity,v));rect.setAttribute('fill','#9533ec');svg.append(rect);
    }
    fragment.append(svg);
    const invX=1/canvasMetrics.sx, invY=1/canvasMetrics.sy;
    for(const label of labels){const div=document.createElement('div');div.className='measure-label '+label.kind;div.textContent=label.text;Object.assign(div.style,{left:label.x+'px',top:label.y+'px'});if(label.kind==='size')div.style.transform=`scale(${invX},${invY})`;fragment.append(div);}
    measurement.replaceChildren(fragment);
    const occupied=[];
    for(const [index,node] of [...measurement.querySelectorAll('.measure-label')].entries()){
      const anchor=labels[index], isSize=anchor.kind==='size';
      const scaleX=isSize?invX:1, scaleY=isSize?invY:1;
      const width=node.offsetWidth*scaleX, height=node.offsetHeight*scaleY;
      const anchorX=anchor.x, anchorY=isSize?anchor.y-height-2*scaleY:anchor.y;
      const left=Math.max(0,Math.min(innerWidth-width,isSize?anchorX:anchorX-width/2));
      const base=Math.max(0,Math.min(innerHeight-height,isSize?anchorY:anchorY-height/2));
      let top=base;
      const overlaps=y=>occupied.some(r=>left<r.right+2*scaleX&&left+width>r.left-2*scaleX&&y<r.bottom+2*scaleY&&y+height>r.top-2*scaleY);
      if(overlaps(top)) for(let step=1;step<=occupied.length+1;step++){
        const candidates=[base+step*(height+2*scaleY),base-step*(height+2*scaleY)];
        const fit=candidates.find(y=>y>=0&&y+height<=innerHeight&&!overlaps(y));
        if(fit!==undefined){top=fit;break;}
      }
      Object.assign(node.style,{left:left+'px',top:top+'px'});occupied.push({left,right:left+width,top,bottom:top+height});
    }
  }

  function clearSelection() {
    editTarget?.removeAttribute('data-miyoo-canvas-selected');
    editTarget = editHit = null;
    locatingElement = false;
    clearSharedOutlines();
    for (const record of nestedFrames.values()) nestedPost(record,'clearSelection');
    activeNested = null;
    renderOverlay();
  }

  let multiTouch=false, suppressTouchClick=false, touchReset;
  window.addEventListener('touchstart',event=>{clearTimeout(touchReset);if(event.touches.length===1 && !multiTouch)suppressTouchClick=false;if(event.touches.length>=2)multiTouch=true;},true);
  for(const type of ['touchend','touchcancel'])window.addEventListener(type,event=>{if(!event.touches.length)touchReset=setTimeout(()=>{multiTouch=false;},0);},true);
  window.addEventListener('pointerup',event=>{if(canvas && canvasTool!=='preview' && multiTouch && event.pointerType==='touch'){suppressTouchClick=true;block(event);}},true);
  window.addEventListener('click',event=>{if(canvas && suppressTouchClick){suppressTouchClick=false;block(event);}},true);
  window.addEventListener('pointerdown', event => {
    if(event.pointerType==='touch')return;
    suppressTouchClick=false;
  }, true);

  function edit(el,x,y) {
    clearCommentPointer();
    signal('annotation-add', { anchor: context(el,x,y), point: { x,y,width:innerWidth,height:innerHeight } });
  }

  let pinch = null, gestureScale, lastZoomWheel = -Infinity;
  function zoomScreenPoint(clientX, clientY) {
    if (canvasMetrics.clip) return canvasPointToScreen(clientX, clientY);
    if (!Number.isFinite(clientX) || !Number.isFinite(clientY)) return null;
    return { x: canvasMetrics.x + clientX * canvasMetrics.sx, y: canvasMetrics.y + clientY * canvasMetrics.sy };
  }
  function pinchSample(event) {
    if (event.touches?.length !== 2) return null;
    const [a, b] = event.touches;
    const point = zoomScreenPoint((a.clientX + b.clientX) / 2, (a.clientY + b.clientY) / 2);
    const distance = Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY);
    if (point && distance > 0) return { ...point, distance };
    return null;
  }

  window.addEventListener('pointermove', event => {
    if (!canvas || canvasTool === 'preview' || space || hostSpace || restoring || event.composedPath().includes(host)) return;
    const el = canvasTool === 'comment' ? pickedElement(event) : event.composedPath().find(node => node instanceof Element);
    if (canvasHover === el) return;
    signal('inspect-hover', { element: el ? describe(el, undefined, false) : null });
  }, true);

  for (const type of ['pointerdown','pointerup','mousedown','mouseup',
    'pointermove','click','dblclick','auxclick','contextmenu','dragstart']) {
    window.addEventListener(type, event => {
      if (!canvas || restoring || event.composedPath().includes(host)) return;
      if (space || hostSpace) {
        setCanvasHover(null);
        setCanvasPick(false);
        block(event);
        return;
      }
      if (canvasTool === 'preview') {
        if (type === 'pointermove') {
          lastPointerClient = Number.isFinite(event.clientX) && Number.isFinite(event.clientY)
            ? { x: event.clientX, y: event.clientY } : null;
          if (canvasInteractive && hasPickModifier(event) && (!canvasMetrics.clip || canvasPointToScreen(event.clientX, event.clientY))) {
            setCanvasPick(true);
            const hit = event.composedPath().find(node => node instanceof Element);
            const el = hit && !nestedFrames.has(hit) ? pickedElementFromNode(hit) : null;
            setCanvasHover(el);
          } else {
            setCanvasPick(false);
          }
          return;
        }
        const primary = event.button === 0 || (type === 'pointerup' && event.pointerType === 'touch');
        const modifierActive = canvasInteractive && hasPickModifier(event);
        if ((primary && modifierActive) || (modifierPickPress && type !== 'contextmenu')) {
          if (type === 'pointerdown' || type === 'mousedown') {
            modifierPickPress = true;
            block(event);
            return;
          }
          const picking = type === 'click' || type === 'auxclick' || (type === 'pointerup' && event.pointerType === 'touch');
          if (!picking) {
            block(event);
            return;
          }
          if (type === 'click' && event.pointerType === 'touch') {
            block(event);
            return;
          }
          if (type === 'pointerup' && event.pointerType === 'touch') {
            suppressTouchClick = true;
            setTimeout(() => { suppressTouchClick = false; }, 700);
          }
          if (type === 'click' || type === 'auxclick' || type === 'pointerup') modifierPickPress = false;
          block(event);
          const el = pickedElement(event);
          setCanvasHover(null);
          setCanvasPick(false);
          if (el) selectForEdit(el, undefined, false, { enterEdit: true });
          return;
        }
        if (type === 'click' && event.button === 0 && !event.altKey && !event.shiftKey && !event.defaultPrevented && canvasInteractive) {
          const target = event.composedPath().find(node => node instanceof Element);
          const match = target && !target.closest?.(miyooOverlaySelector) ? findMatchingLinkAnchor(target) : null;
          if (match) {
            block(event);
            signal('follow-link', { edgeId: match.id });
          }
        }
        return;
      }
      const picking = type === 'click' || (type === 'pointerup' && event.pointerType === 'touch');
      if (type !== 'pointermove' && !picking) { block(event); return; }
      if (type === 'click' && event.pointerType === 'touch') { block(event); return; }
      if(type==='pointerup' && event.pointerType==='touch'){suppressTouchClick=true;setTimeout(()=>{suppressTouchClick=false;},700);}
      const el = canvasTool === 'comment' ? pickedElement(event) : event.composedPath().find(node => node instanceof Element);
      block(event);
      if (type === 'pointermove') {
        setCanvasHover(el);
      } else if (el && canvasTool === 'comment') {
        setCanvasHover(null);
        edit(el,event.clientX,event.clientY);
      } else if (el) selectForHit(pickedElement(event));
    },{capture:true,passive:false});
  }

  window.addEventListener('wheel', event => {
    if (!canvas) return;
    if (space || hostSpace) {
      setCanvasHover(null);
      block(event);
      return;
    }
    if (canvasInteractive && isZoomWheel(event)) {
      const point = zoomScreenPoint(event.clientX, event.clientY);
      const now = performance.now();
      if (point && !event.defaultPrevented && (event.cancelable || now - lastZoomWheel <= 160)) {
        lastZoomWheel = now;
        setCanvasHover(null);
        for (const record of nestedFrames.values()) nestedPost(record, 'clearHover');
        block(event);
        signal('canvas-zoom', { x: point.x, y: point.y, deltaY: event.deltaY, deltaMode: event.deltaMode, pageHeight: innerHeight });
        return;
      }
    } else {
      lastZoomWheel = -Infinity;
    }
    if (canvasTool !== 'preview') block(event);
  }, { capture: true, passive: false });

  for (const type of ['touchstart','touchmove','touchend','touchcancel']) {
    window.addEventListener(type, event => {
      if (!canvas) return;
      if (space || hostSpace) {
        setCanvasHover(null);
        block(event);
        return;
      }
      if (canvasInteractive) {
        if (type === 'touchstart') {
          if (event.touches.length > 2) {
            if (pinch) { block(event); suppressTouchClick = true; setTimeout(() => { suppressTouchClick = false; }, 700); pinch = null; }
            return;
          }
          const sample = pinchSample(event);
          if (sample) {
            pinch = sample;
            gestureScale = undefined;
            setCanvasHover(null);
            block(event);
            return;
          }
        } else if (type === 'touchmove' && pinch) {
          block(event);
          const next = pinchSample(event);
          if (next) {
            signal('canvas-zoom', { x: pinch.x, y: pinch.y, factor: next.distance / pinch.distance, dx: next.x - pinch.x, dy: next.y - pinch.y });
            pinch = next;
          }
          return;
        } else if ((type === 'touchend' || type === 'touchcancel') && pinch) {
          block(event);
          suppressTouchClick = true;
          setTimeout(() => { suppressTouchClick = false; }, 700);
          pinch = null;
          return;
        }
      }
      if (canvasTool !== 'preview') block(event);
    }, { capture: true, passive: false });
  }
  window.addEventListener('gesturestart', event => {
    if (!canvas || !canvasInteractive) return;
    if (!zoomScreenPoint(event.clientX, event.clientY)) return;
    setCanvasHover(null);
    block(event);
    if (!pinch) gestureScale = 1;
  }, { capture: true, passive: false });
  window.addEventListener('gesturechange', event => {
    if (!canvas || !canvasInteractive) return;
    if (pinch) { block(event); return; }
    if (!gestureScale) return;
    block(event);
    const point = zoomScreenPoint(event.clientX, event.clientY);
    if (!point || !Number.isFinite(event.scale) || event.scale <= 0) return;
    signal('canvas-zoom', { x: point.x, y: point.y, factor: event.scale / gestureScale });
    gestureScale = event.scale;
  }, { capture: true, passive: false });
  window.addEventListener('gestureend', event => {
    if (!canvas || !canvasInteractive) return;
    if (pinch || gestureScale) block(event);
    gestureScale = undefined;
  }, { capture: true, passive: false });
  window.addEventListener('pointerout', event => {
    if (!event.relatedTarget) {
      lastPointerClient = null;
      setCanvasPick(false);
      setCanvasHover(null);
    }
  }, true);

  window.addEventListener('keydown', event => {
    if (!canvasInteractive || isSpaceKey(event)) return;
    if (canvasTool === 'preview' && !space && !hostSpace && hasPickModifier(event) &&
        (event.key === 'Meta' || event.key === 'Control')) {
      setCanvasPick(true);
    }
    forwardCanvasKey(event, signal);
  }, true);

  function forwardCanvasKey(event,send) {
    if(!canvas||!channel||event.isComposing||event.defaultPrevented)return;
    if (event.isTrusted && !event.repeat && event.metaKey && !event.ctrlKey && !event.altKey && !event.shiftKey &&
        event.key === '.' && !document.querySelector('dialog[open]')) {
      // The iframe can keep keyboard focus after the pointer moves back to the canvas.
      if (document.documentElement.matches(':hover')) block(event);
      send('shortcut',{key:'toggle-panels'});
      return;
    }
    if(event.composedPath().includes(host)) {
      return;
    }
    const picking=canvasTool!=='preview', key=event.key.toLowerCase();
    const input=isEditableEvent(event);
    if (input && key !== 'escape') return;
    if (canvasZoomShortcuts && event.isTrusted && event.metaKey && !event.ctrlKey && !event.altKey) {
      const zoom = key === '0' ? 'zoom-fit' : key === '-' || key === '−' ? 'zoom-out'
        : key === '+' || key === '=' ? 'zoom-in' : '';
      if (zoom) {
        block(event);
        send('shortcut',{key:zoom});
        return;
      }
    }
    if (canvasTool === 'edit' && event.isTrusted && key === 'z' && !event.repeat && !event.altKey && !event.shiftKey
      && event.ctrlKey !== event.metaKey) {
      block(event);
      send('shortcut',{key:'undo-style'});
      return;
    }
    if (event.isTrusted && !event.repeat && !event.ctrlKey && !event.metaKey && !event.altKey && !event.shiftKey &&
      ((picking && key==='escape') || (!input && (key==='v'||key==='c')))) {
      block(event);
      send('shortcut',{key});
    } else if (picking && key!=='tab' && !event.metaKey && !event.ctrlKey) block(event);
  }

  window.addEventListener('keydown', event => {
    if (!canvas || !canvasInteractive || canvasTool !== 'edit' || event.defaultPrevented ||
        !event.isTrusted || event.isComposing || event.repeat || event.altKey || !event.shiftKey ||
        event.ctrlKey === event.metaKey || event.key.toLowerCase() !== 'z' ||
        isEditableEvent(event)) return;
    block(event);
    signal('shortcut',{key:'undo-style',redo:true});
  }, true);
  // 展开简写属性，保留混用长写与 !important 的内联声明。
  const shorthandParts = {
    padding: ['top', 'right', 'bottom', 'left'].map(side => 'padding-' + side),
    margin: ['top', 'right', 'bottom', 'left'].map(side => 'margin-' + side),
    borderRadius: ['top-left', 'top-right', 'bottom-right', 'bottom-left'].map(corner => 'border-' + corner + '-radius'),
    borderColor: ['top', 'right', 'bottom', 'left'].map(side => 'border-' + side + '-color'),
    borderWidth: ['top', 'right', 'bottom', 'left'].map(side => 'border-' + side + '-width'),
    border: ['top', 'right', 'bottom', 'left'].flatMap(side =>
      ['width', 'style', 'color'].map(part => 'border-' + side + '-' + part))
      .concat(['source', 'slice', 'width', 'outset', 'repeat'].map(part => 'border-image-' + part)),
    gap: ['row-gap', 'column-gap'],
  };

  const styleFamily = prop => ['border', 'borderWidth', 'borderColor'].includes(prop) ? 'border' : prop;
  const relatedShorthands = {
    border: ['border-color', 'border-width', 'border-style', 'border-top', 'border-right',
      'border-bottom', 'border-left', 'border-image'],
  };

  function variableShorthands(source, names) {
    if (!source || !/\bvar\s*\(/i.test(source)) return [];
    const declarations = [];
    let start = 0;
    let depth = 0;
    // 只按顶层分号切分，跳过字符串、注释、转义及函数参数。
    const boundaries = source.matchAll(/\/\*[\s\S]*?\*\/|"(?:\\[\s\S]|[^"\\])*"|'(?:\\[\s\S]|[^'\\])*'|\\[\s\S]|[()[\]{};]/g);
    function collect(end) {
      const declaration = source.slice(start, end).replace(/^(?:\s|\/\*[\s\S]*?\*\/)+/, '');
      const colon = declaration.indexOf(':');
      if (colon < 0) return;
      const name = declaration.slice(0, colon).trim().toLowerCase();
      if (!names.includes(name)) return;
      const value = declaration.slice(colon + 1).trim();
      if (!/\bvar\s*\(/i.test(value)) return;
      const important = /!\s*important\s*$/i.exec(value);
      declarations.push([name, important ? value.slice(0, important.index).trim() : value, important ? 'important' : '']);
    }
    for (const { 0: token, index } of boundaries) {
      if ('([{'.includes(token)) depth += 1;
      else if (')]}'.includes(token)) depth = Math.max(0, depth - 1);
      else if (token === ';' && depth === 0) {
        collect(index);
        start = index + 1;
      }
    }
    collect(source.length);
    return declarations.sort((a, b) => a[2].length - b[2].length);
  }

  function snapshotInline(style, family, source) {
    const css = properties[family];
    const shorthands = [css, ...(relatedShorthands[family] ?? [])];
    const parts = shorthandParts[family];
    const names = parts ? [...shorthands, ...parts] : [css];
    // 含变量的简写会将长写留在 CSSOM 的待替换状态，需要保留原始简写。
    const read = name => [name, style.getPropertyValue(name), style.getPropertyPriority(name)];
    const longhands = (parts ?? names).map(read);
    const variables = parts ? shorthands.map(read).filter(([, value]) => /\bvar\s*\(/i.test(value)) : [];
    const pending = parts && Array.from(style, (_, index) => style.item(index))
      .some(name => parts.includes(name) && !style.getPropertyValue(name));
    // Chrome 的 CSSOM 在变量简写被部分长写覆盖时返回空值，原声明仍可从初始内联文本取回。
    const raw = pending ? variableShorthands(source, shorthands) : [];
    return { names, declarations: [...(raw.length ? raw : variables), ...longhands.filter(([, value]) => value)] };
  }

  function restore(style, { names, declarations }) {
    for (const name of names) style.removeProperty(name);
    for (const [name, value, priority] of declarations) style.setProperty(name, value, priority);
  }


  function applyStyles({ selector, patch = {}, reset = false }, element = find(selector), replay = false, overwritten = []) {
    if (!element?.style) return null;
    if (!patch || typeof patch !== 'object' || Array.isArray(patch)) throw new Error('样式草稿格式无效');
    const entries = Object.entries(patch);
    const style = element.style;
    const computed = getComputedStyle(element);
    function validValue(css, value) {
      if (typeof value !== 'string' || unsafeValue.test(value) || !CSS.supports(css, value)) return false;
      if (!/\bvar\s*\(/i.test(value)) return true;
      const name = tokenReference.exec(value.trim())?.[1];
      if (!name) return false;
      const resolved = computed.getPropertyValue(name).trim();
      return resolved !== '' && !unsafeValue.test(resolved) && !/\bvar\s*\(/i.test(resolved) && CSS.supports(css, resolved);
    }
    for (const [prop, value] of entries) {
      if (!Object.hasOwn(properties, prop) || (value !== null && value !== '' &&
          !validValue(properties[prop], value))) throw new Error('样式值或属性无效：' + prop);
    }
    const { tracked, inline, source } = originals.get(element) ??
      { tracked: new Map(), inline: new Map(), source: element.getAttribute('style') };
    for (const family of overwritten) {
      const baseline = inline.get(family);
      const prior = new Map(baseline.declarations.map(([name, value, priority]) => [name, [value, priority]]));
      const expected = new Map(originals.get(element).expected.get(family).map(([name, value, priority]) => [name, [value, priority]]));
      const declarations = baseline.names.flatMap(name => {
        const value = [style.getPropertyValue(name), style.getPropertyPriority(name)];
        const previous = expected.get(name);
        const effective = value[0] === previous[0] && value[1] === previous[1] ? prior.get(name) : value;
        return effective?.[0] ? [[name, ...effective]] : [];
      });
      inline.set(family, { ...baseline, declarations });
    }
    const updates = reset ? [...tracked.keys()].map(prop => [prop, null]) : entries;
    const affected = new Set(updates.map(([prop]) => styleFamily(prop)));
    for (const family of affected) {
      if (inline.has(family)) restore(style, inline.get(family));
    }
    // 相互覆盖的简写与长写共享内联基线，撤销一项后重放同组仍生效的草稿。
    for (const [prop, value] of updates) {
      const family = styleFamily(prop);
      if (!value) {
        tracked.delete(prop);
        continue;
      }
      if (!inline.has(family)) inline.set(family, snapshotInline(style, family, source));
      const before = tracked.get(prop)?.before ?? computed.getPropertyValue(properties[prop]);
      tracked.set(prop, { before, value });
    }
    for (const family of affected) {
      const group = [...tracked].filter(([prop]) => styleFamily(prop) === family);
      // 兼容旧版 border 草稿，颜色与宽度的显式修改优先。
      group.sort(([a], [b]) => Number(b === 'border') - Number(a === 'border'));
      for (const [prop, { before, value }] of group) {
        const css = properties[prop];
        style.setProperty(css, value, 'important');
        const hasToken = tokenReference.test(value.trim());
        if (!hasToken && group.length === 1 && computed.getPropertyValue(css) === before) {
          restore(style, inline.get(family));
          tracked.delete(prop);
        }
      }
      if (!group.some(([prop]) => tracked.has(prop))) inline.delete(family);
    }
    if (tracked.size) {
      const expected = new Map([...inline].map(([family, { names }]) =>
        [family, names.map(name => [name, style.getPropertyValue(name), style.getPropertyPriority(name)])]));
      originals.set(element, { tracked, inline, source, expected });
      if (!replay) styleEntries.set(selector, { element, route: cleanURL(),
        properties: Object.fromEntries([...tracked].map(([prop, info]) => [prop, info.value])) });
      modified.add(element);
    } else {
      modified.delete(element);
      originals.delete(element);
      if (!replay || styleEntries.get(selector)?.element === element) styleEntries.delete(selector);
    }
    renderOverlay();
    if (replay) return;
    const snapshot = describe(element, selector);
    return { element: snapshot, changes: [...tracked].map(([prop, { before, value }]) => {
      const token = tokenReference.exec(value.trim());
      return {
        prop, before, after: snapshot.styles[prop].computed, value,
        ...(token && { token: { reference: token[0], value: computed.getPropertyValue(token[1]).trim() } }),
      };
    }) };
  }

  function resetAllStyles() {
    for (const element of modified) {
      for (const original of originals.get(element).inline.values()) restore(element.style, original);
      originals.delete(element);
    }
    modified.clear();
    styleEntries.clear();
    clearSharedOutlines();
    for (const record of nestedFrames.values()) nestedPost(record,'resetAllStyles');
    renderOverlay();
  }


  const styleEntries = new Map();

  function reconcileStyles() {
    const route = cleanURL();
    for (const [selector, entry] of styleEntries) {
      const el = entry.route === route ? find(selector) : null;
      const previous = originals.get(entry.element);
      if (entry.element !== el && previous) {
        for (const original of previous.inline.values()) restore(entry.element.style, original);
        originals.delete(entry.element);
        modified.delete(entry.element);
      }
      // 跨路由修改由宿主按完整页面身份回放；桥只跟踪当前路由的 DOM 重建。
      if (entry.route !== route) {
        styleEntries.delete(selector);
        continue;
      }
      if (!el?.style || el.closest('script,style,link')) continue;
      const current = originals.get(el);
      const overwritten = [...current?.expected ?? []].filter(([, declarations]) => declarations.some(
        ([name, value, priority]) => el.style.getPropertyValue(name) !== value || el.style.getPropertyPriority(name) !== priority));
      if (current && !overwritten.length) continue;
      try {
        applyStyles({ selector, patch: entry.properties }, el, true, overwritten.map(([family]) => family));
        entry.element = el;
      } catch { /* 页面令牌变化时，继续校验其它元素的草稿。 */ }
    }
  }
  let pendingStyleUpdate = 0;
  function scheduleStyles() {
    if (pendingStyleUpdate) return;
    pendingStyleUpdate = requestAnimationFrame(() => { pendingStyleUpdate = 0; reconcileStyles(); });
  }
  const navigation = {
    back: () => history.back(),
    forward: () => history.forward(),
    reload: () => location.reload(),
  };

  const nestedFrames = new Map();
  let activeNested, nestedObserver;
  let notes = [], anchorFrame = 0, anchorSignature = '';

  function nestedPost(record, cmd, payload = {}, id = crypto.randomUUID()) {
    if (!record.connected) return;
    record.frame.contentWindow.postMessage({
      channel, type: 'request', frameId: record.frameId, token: record.token, id, cmd, payload,
    }, window.origin);
  }

  function nestedRequest(record, cmd, payload) {
    if (!record.connected) throw new Error('组件页面尚未就绪');
    const id = crypto.randomUUID();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        record.pending.delete(id);
        reject(new Error('组件页面桥响应超时'));
      }, cmd === 'focusAnchor' ? 14000 : 1500);
      record.pending.set(id, { resolve, reject, timer });
      nestedPost(record, cmd, payload, id);
    });
  }

  function nestedPoint(record,point) {
    if (!point) return null;
    const rect=record.frame.getBoundingClientRect(),scaleX=rect.width/record.frame.offsetWidth,scaleY=rect.height/record.frame.offsetHeight;
    return {x:rect.left+(record.frame.clientLeft+point.x)*scaleX,
      y:rect.top+(record.frame.clientTop+point.y)*scaleY,width:innerWidth,height:innerHeight};
  }

  function setCanvasZoomShortcuts(active) {
    if (canvasZoomShortcuts === active) return;
    canvasZoomShortcuts = active;
    for (const record of nestedFrames.values()) nestedPost(record,'canvas-zoom-shortcuts',{active});
  }

  function nestedNotes(record) {
    const css = selectorOf(record.frame);
    return notes.filter(note => note.anchor.frames?.[0]?.selector === css).map(note => ({...note,anchor:{...note.anchor,
      route:note.anchor.frames[0].route,frames:note.anchor.frames.slice(1)}}));
  }

  function syncNested(record) {
    if (!record.connected) return;
    nestedPost(record,'setCanvasTool',{tool:canvasTool});
    nestedPost(record,'canvas-zoom-shortcuts',{active:canvasZoomShortcuts});
    nestedPost(record,'canvas-metrics',{active:canvasInteractive,metrics:nestedMetrics(record)});
    nestedPost(record,'canvas-space',{active:space||hostSpace});
    nestedPost(record,'canvas-pick',{active:modifierPick});
    nestedPost(record,'syncAnchors',{notes:nestedNotes(record)});
  }

  function disconnectNested(record) {
    if (pointerOwner === record) clearCommentPointer();
    record.connected = false;
    record.synced = false;
    record.points = {};
    for (const pending of record.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(new Error('组件页面桥已断开'));
    }
    record.pending.clear();
    if (activeNested === record) activeNested = null;
    scheduleAnchors();
  }

  function sameOriginFrame(frame) {
    try {
      return !sandboxed && frame.contentDocument?.head && frame.contentWindow.origin === window.origin
        ? frame.contentDocument : null;
    } catch { return null; }
  }

  function nestedDocument(record) {
    const doc = sameOriginFrame(record.frame);
    if (doc !== record.document) {
      disconnectNested(record);
      record.document = doc;
    }
    return doc;
  }

  function scanNested() {
    for (const [frame,record] of nestedFrames) if (!frame.isConnected) {
      disconnectNested(record);
      frame.removeEventListener('load',record.load);
      nestedFrames.delete(frame);
    }
    for (const frame of document.querySelectorAll('iframe')) {
      if (nestedFrames.has(frame)) continue;
      const record = {frame,frameId:crypto.randomUUID(),pending:new Map(),points:{}};
      const connect = () => {
        const doc = nestedDocument(record);
        if (!doc) return;
        if (doc.URL === 'about:blank' && (frame.hasAttribute('src') || frame.hasAttribute('srcdoc'))) return;
        if (doc.documentElement.hasAttribute('data-miyoo-bridge')) bindNested(record);
        if (bridgeURL && !doc.documentElement.hasAttribute('data-miyoo-bridge') && !doc.querySelector('script[data-miyoo-canvas-origin]')) {
          const script = doc.createElement('script');
          script.dataset.miyooCanvasOrigin = window.origin;
          script.src=bridgeURL;doc.head.append(script);
        }
      };
      record.load = connect;
      nestedFrames.set(frame, record);
      frame.addEventListener('load', connect);
      connect();
    }
  }

  function startNested() {
    if (nestedObserver) return;
    nestedObserver = new MutationObserver(scanNested);
    nestedObserver.observe(document.documentElement, { childList: true, subtree: true });
    scanNested();
  }

  function nestedSelector(record, selector) {
    return 'miyoo-frame:' + JSON.stringify([selectorOf(record.frame), selector]);
  }

  function viaNested(cmd, payload, local) {
    if (!payload.selector?.startsWith?.('miyoo-frame:')) return local(payload);
    const [frame, selector] = JSON.parse(payload.selector.slice('miyoo-frame:'.length));
    const record = nestedFrames.get(find(frame));
    if (!record?.connected || !nestedDocument(record)) return null;
    return nestedRequest(record, cmd, { ...payload, selector });
  }

  function bindNested(record) {
    if (record.connected) return;
    record.token = crypto.randomUUID();
    record.connected = true;
    record.frame.contentWindow.postMessage({ channel, type: 'init', frameId: record.frameId, token: record.token }, window.origin);
  }

  function receiveNested(event) {
    if (!binding || sandboxed || event.origin !== window.origin) return;
    const data = event.data;
    if (data?.channel !== channel) return;
    let record = [...nestedFrames.values()].find(record => event.source === record.frame.contentWindow);
    if (!record && data.type === 'hello') {
      scanNested();
      record = [...nestedFrames.values()].find(record => event.source === record.frame.contentWindow);
    }
    if (!record || !nestedDocument(record)) return;
    if (data.type === 'hello' && data.sandboxed === false) {
      bindNested(record);
      return;
    }
    if (!record.connected || data.frameId !== record.frameId || data.token !== record.token) return;
    if (data.type === 'pagehide') {
      disconnectNested(record);
    } else if (data.type === 'state') {
      if (!record.synced) {
        record.synced = true;
        syncNested(record);
      }
      scheduleAnchors();
    } else if (data.type === 'response') {
      const pending = record.pending.get(data.id);
      if (!pending) return;
      record.pending.delete(data.id);
      clearTimeout(pending.timer);
      if (!data.ok) pending.reject(new Error(data.error));
      else {
        const result = data.result;
        const element = result?.element ?? result;
        if (element?.selector) element.selector = nestedSelector(record, element.selector);
        pending.resolve(result);
      }
    } else if (data.type === 'inspect-select' && (canvasTool === 'edit' || data.enterEdit === true)) {
      activeNested = record;
      if (data.enterEdit === true) pendingEnterEdit = true;
      editTarget?.removeAttribute('data-miyoo-canvas-selected'); editTarget = null; editHit = null;
      renderMeasurement();
      for (const other of nestedFrames.values()) if (other !== record) nestedPost(other, 'clearSelection');
      const element = data.element && { ...data.element, selector: nestedSelector(record, data.element.selector) };
      signal('inspect-select', { element, ...(data.enterEdit === true ? { enterEdit: true } : null) });
    } else if (data.type === 'comment-pointer' && pointerEnabled() && record.synced) {
      const point = data.point;
      if (point === null) {
        if (pointerOwner === record) clearCommentPointer();
      } else if (Number.isFinite(point?.x) && Number.isFinite(point?.y) &&
          point.x >= 0 && point.x < record.frame.clientWidth && point.y >= 0 && point.y < record.frame.clientHeight) {
        const mapped = nestedPoint(record, point);
        if (data.released === true) {
          if (document.elementFromPoint(mapped.x, mapped.y) === record.frame) {
            signal('comment-pointer', { point: { x: mapped.x, y: mapped.y }, released: true });
          }
        } else commentPointer(mapped.x, mapped.y, record);
      }
    } else if (data.type === 'annotation-add' && canvasTool === 'comment') {
      const { anchor, point } = data;
      signal('annotation-add', { point: nestedPoint(record, point), anchor: {
        ...anchor, route: cleanURL(), frames: [{ selector: selectorOf(record.frame), route: anchor.route }, ...anchor.frames || []],
      } });
    } else if (data.type === 'anchor-points') {
      record.points = data.points;
      scheduleAnchors();
    } else if (data.type === 'shortcut') {
      signal('shortcut', { key: data.key, redo: data.redo });
    } else if (data.type === 'canvas-zoom') {
      signal('canvas-zoom', {
        x: data.x, y: data.y, deltaY: data.deltaY, deltaMode: data.deltaMode,
        pageHeight: data.pageHeight, factor: data.factor, dx: data.dx, dy: data.dy,
      });
    } else if (data.type === 'follow-link') {
      signal('follow-link', { edgeId: data.edgeId });
    } else if (data.type === 'space') {
      signal('space', { active: data.active === true, ...(data.reason ? { reason: data.reason } : null) });
    }
  }

  function syncAnchors({ notes: entries }) {
    notes = Array.isArray(entries) ? entries : [];
    for (const record of nestedFrames.values()) nestedPost(record,'syncAnchors',{notes:nestedNotes(record)});
    scheduleAnchors();
  }

  function scheduleAnchors() {
    if (!binding || anchorFrame || !notes.length && !anchorSignature) return;
    anchorFrame = requestAnimationFrame(() => {
      anchorFrame = 0;
      const route = cleanURL();
      const points = Object.create(null);
      for (const { id, anchor } of notes) {
        if (anchor?.route !== route) continue;
        if (anchor.frames?.length) {
          const record = nestedFrames.get(find(anchor.frames[0].selector));
          const local = record?.points?.[id];
          if (local === null || record && !visible(record.frame)) points[id] = null;
          else if (local) {
            const screen = nestedPoint(record,local);
            const hit = document.elementFromPoint(screen.x,screen.y);
            points[id] = hit === record.frame ? screen : null;
          }
          continue;
        }
        const el = resolve(anchor.target);
        if (!el) continue;
        const visiblePoint = point(el, anchor);
        points[id] = visiblePoint ? { x: visiblePoint.x, y: visiblePoint.y, width: innerWidth, height: innerHeight } : null;
      }
      const signature = JSON.stringify(points);
      if (signature !== anchorSignature) {
        anchorSignature = signature;
        signal('anchor-points', { points });
      }
      if (notes.length) scheduleAnchors();
    });
  }

  function navigateAnchor(route) {
    if (typeof route !== 'string' || !route.startsWith('/') || route.startsWith('//')) return null;
    const url = new URL(route,location.href);
    if (url.origin !== location.origin) return null;
    setTimeout(() => location.assign(url.href), 0);
    return { navigating: true };
  }

  function targetAt(x, y) {
    if (!Number.isFinite(x) || !Number.isFinite(y)) throw new Error('点选坐标无效');
    return document.elementsFromPoint(x, y).find(element => !element.closest(miyooOverlaySelector));
  }

  const commands = {
    setInspectMode({ active }) {
      changeCanvasTool(active ? 'edit' : 'preview');
    },
    setCanvasTool({ tool, preserveSelection }) {
      if (!['preview','edit','comment'].includes(tool)) throw new Error('画布工具无效');
      changeCanvasTool(tool, { preserveSelection });
    },
    'canvas-zoom-shortcuts'({ active }) {
      setCanvasZoomShortcuts(active === true);
    },
    'canvas-space'({ active }) {
      setSpaceOverlay(active === true);
    },
    'canvas-pick'({ active }) {
      setCanvasPick(active === true);
    },
    clearHover() {
      setCanvasHover(null);
      for (const record of nestedFrames.values()) nestedPost(record, 'clearHover');
    },
    'canvas-metrics'({ active, metrics }) {
      if (!metrics || !(metrics.sx > 0 && metrics.sy > 0 && metrics.dpr > 0)) return;
      canvasInteractive = active === true;
      canvasMetrics = metrics;
      if (!canvasInteractive) setCanvasHover(null);
      if (!pointerEnabled()) clearCommentPointer();
      for (const record of nestedFrames.values()) {
        nestedPost(record,'canvas-metrics',{active:canvasInteractive,metrics:nestedMetrics(record)});
      }
      renderOverlay();
    },
    'canvas-select-parent'() {
      if (activeNested) return nestedRequest(activeNested,'canvas-select-parent');
      return selectForEdit(editTarget?.parentElement);
    },
    pickAt: ({ x,y }) => selectForEdit(targetAt(x,y)),
    selectElement: payload => viaNested('selectElement', payload, ({ selector }) => {
      const element = find(selector);
      element?.scrollIntoView({ block: 'nearest', inline: 'nearest', behavior: 'instant' });
      return selectForEdit(element, selector, true);
    }),
    measureElement: payload => viaNested('measureElement', payload, ({ selector, route }) => {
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
      const corners = ['borderTopLeftRadius', 'borderTopRightRadius', 'borderBottomRightRadius', 'borderBottomLeftRadius']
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
    }),
    clearSelection,
    applyStyles: payload => {
      if (payload.route !== undefined && cleanURL() !== payload.route) return null;
      // 恢复时即使 URL 相同，应用也可能降级到入口，并复用相同的选择器。
      if (payload.expected) {
        const { route, tag, text } = payload.expected;
        if (route !== cleanURL()) return null;
        const target = find(payload.selector);
        if (!target || target.localName !== tag || describe(target, payload.selector, false)?.text !== text) return null;
      }
      const { route, ruleSelector, fallbackSignature, highlightShared, ...patch } = payload;
      if (ruleSelector || fallbackSignature) {
        const targets = findSharedTargets({ selector: patch.selector, ruleSelector, fallbackSignature });
        const foundPrimary = find(patch.selector);
        const primaryEl = foundPrimary && targets.includes(foundPrimary) ? foundPrimary : null;
        const primaryResult = primaryEl ? applyStyles(patch, primaryEl) : null;
        for (const el of targets) {
          if (el !== primaryEl) applyStyles(patch, el, true);
        }
        if (highlightShared) renderSharedOutlines(targets, primaryEl);
        else if (highlightShared === false) clearSharedOutlines();
        return { ...(primaryResult || {}), applied: true, affectedCount: targets.length };
      }
      if (highlightShared === false) clearSharedOutlines();
      return viaNested('applyStyles', patch, applyStyles);
    },
    resolveSharedStyle: ({ selector, prop }) => {
      const el = find(selector);
      if (!el) return { mode: 'single', reason: 'no-element', count: 1 };
      return resolveEffectiveRule(el, prop);
    },
    clearSharedOutlines,
    resetAllStyles,
    syncAnchors,
    syncLinkAnchors,
    captureAnchor({ x,y }) {
      const el = targetAt(x,y);
      return el ? context(el,x,y) : null;
    },
    focusAnchor: ({ note, request }) => focus(note,request),
    ping: () => 'pong',
    getState: snapshot,
    async captureSnapshot() {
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

      for (const node of root.querySelectorAll('script,noscript,iframe,picture > source,' + miyooOverlaySelector)) node.remove();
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
        ? (boardTheme === 'dark' ? '#111111' : '#ffffff')
        : null;
      try {
        const img = new Image();
        img.decoding = 'sync';
        img.src = svgUrl;
        await img.decode();
        const canvas = document.createElement('canvas');
        canvas.width = outW;
        canvas.height = outH;
        const ctx = canvas.getContext('2d');
        if (bgColor) {
          ctx.fillStyle = bgColor;
          ctx.fillRect(0, 0, outW, outH);
        }
        ctx.drawImage(img, 0, 0, outW, outH);
        const blob = await new Promise(resolve => canvas.toBlob(resolve, 'image/webp', 0.84));
        if (!blob) return null;
        return { mime: blob.type || 'image/webp', bytes: new Uint8Array(await blob.arrayBuffer()) };
      } catch {
        return { svgXml: xml, outW, outH, bgColor };
      }
    },
    navigate({ action }) {
      if (!Object.hasOwn(navigation, action)) throw new Error('导航操作无效');
      if (action === 'back' && stackEnabled) {
        setTimeout(() => performLayerBack(), 0);
        return;
      }
      setTimeout(navigation[action], 0);
    },
    scrollTo({ x, y, restoreRoute }) {
      // 调度恢复和用户操作之间可能发生导航或滚动，坐标以页面的当前状态为准。
      if (restoreRoute !== undefined && (cleanURL() !== restoreRoute || window.scrollX || window.scrollY)) {
        return { scrollX: window.scrollX, scrollY: window.scrollY };
      }
      if (!Number.isFinite(x) || !Number.isFinite(y)) throw new Error('滚动坐标无效');
      window.scrollTo({ left: x, top: y, behavior: 'instant' });
      updatePage();
      return { scrollX: window.scrollX, scrollY: window.scrollY };
    },
    setTheme({ theme }) {
      if (typeof theme !== 'string') throw new Error('主题无效');
      boardTheme = theme === 'dark' ? 'dark' : 'light';
      if (typeof CustomEvent === 'function') window.dispatchEvent?.(new CustomEvent('miyoo:theme', { detail: { theme } }));
      scheduleStatusSample();
    },
  };

  let stackEnabled = false;
  let hasStackParent = false;
  let themeParam = script?.dataset?.miyooThemeParam || '';
  let inHistoryCall = 0;
  let publishedCanGoBack = null;
  const layerSeqKey = '__miyooLayerSeq';
  const origHistoryBack = typeof history?.back === 'function' ? history.back : null;
  const origHistoryGo = typeof history?.go === 'function' ? history.go : null;
  const origReplaceState = typeof history?.replaceState === 'function' ? history.replaceState : null;
  const canStampState = state => state === null || state === undefined || (typeof state === 'object' && !Array.isArray(state));
  const readLayerSeq = state => (state && typeof state === 'object' && typeof state[layerSeqKey] === 'number' ? state[layerSeqKey] : null);
  const stampLayerSeq = (state, seq) => (canStampState(state) ? { ...(state && typeof state === 'object' ? state : {}), [layerSeqKey]: seq } : state);
  let layerBaseSeq = 0;
  let layerCurrentSeq = 0;
  let layerNextSeq = 1;
  let layerAdopted = false;
  // 仅 App 页面栈需要内部层序号。服务端按与画布相同的规则在注入时同步声明是否启用页面栈
  // （data-miyoo-stack），保证首帧历史不丢；宿主随后下发的 stackEnabled 为最终准绳。
  // 普通网页、host:browser 与 navigation:single 的 history.state 全程原样透传。
  const stackHint = script?.dataset?.miyooStack === 'true' && !isPc;
  let stackDeclared = false;
  const layerTracking = () => !window.navigation && (stackDeclared ? stackEnabled : stackHint);
  function adoptLayerHistory() {
    if (layerAdopted) return;
    layerAdopted = true;
    const existingSeq = readLayerSeq(history?.state);
    if (existingSeq !== null) {
      layerBaseSeq = existingSeq;
      layerCurrentSeq = existingSeq;
      layerNextSeq = existingSeq + 1;
    } else if (origReplaceState && canStampState(history?.state)) {
      try { origReplaceState.call(history, stampLayerSeq(history.state, layerCurrentSeq), '', location.href); } catch { /* 忽略。 */ }
    }
  }
  if (layerTracking()) adoptLayerHistory();
  const privateParamTokens = new Set([
    'token', 'auth', 'authorization', 'session', 'sid', 'ticket',
    'password', 'passwd', 'secret', 'signature', 'sign', 'code', 'key', 'credential',
  ]);
  function isPrivateParamName(name, activeThemeParam) {
    if (typeof name !== 'string' || !name) return false;
    if (/^__miyoo/i.test(name)) return true;
    if (activeThemeParam && name === activeThemeParam) return true;
    const tokenized = name
      .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
      .replace(/([A-Z]+)([A-Z][a-z])/g, '$1_$2')
      .toLowerCase()
      .split(/[_-]+/)
      .filter(Boolean);
    return tokenized.some(part => privateParamTokens.has(part));
  }
  function classifyStackNavigation(rawHref, targetAttr, options = {}) {
    const currentHref = options.currentHref ?? location.href;
    const activeOrigin = options.origin ?? window.origin;
    const activeThemeParam = options.themeParam ?? themeParam;
    if (!rawHref || typeof rawHref !== 'string' || options.hasDownload) return { intercept: false };
    const normalizedTarget = typeof targetAttr === 'string' ? targetAttr.trim().toLowerCase() : '';
    if (normalizedTarget && normalizedTarget !== '_self' && normalizedTarget !== '_blank') {
      return { intercept: false };
    }
    if (/^[a-z][a-z0-9+.-]*:\/\/[^/?#]*@/i.test(rawHref)) return { intercept: false };
    let parsed, current;
    try {
      parsed = new URL(rawHref, currentHref);
      current = new URL(currentHref);
    } catch {
      return { intercept: false };
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return { intercept: false };
    if (parsed.username || parsed.password) return { intercept: false };
    if (!activeOrigin || activeOrigin === 'null' || parsed.origin !== activeOrigin) return { intercept: false };
    if (parsed.pathname === current.pathname && parsed.search === current.search) return { intercept: false };
    for (const [paramName] of parsed.searchParams) {
      if (isPrivateParamName(paramName, activeThemeParam)) return { intercept: false };
    }
    return { intercept: true, url: parsed.href };
  }
  function canGoBackInLayer() {
    if (window.navigation && typeof window.navigation.canGoBack === 'boolean') {
      return window.navigation.canGoBack;
    }
    return layerCurrentSeq > layerBaseSeq;
  }
  function performLayerBack(args = []) {
    if (canGoBackInLayer()) {
      return origHistoryBack ? Reflect.apply(origHistoryBack, history, args) : navigation.back();
    }
    if (hasStackParent) signal('pop-page');
    return undefined;
  }
  function publishNavigationState() {
    if (!binding) return;
    const next = canGoBackInLayer();
    if (next !== publishedCanGoBack) {
      publishedCanGoBack = next;
      signal('navigationState', { canGoBack: next });
    }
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
    const ctx = ensureSampleCtx();
    if (!ctx) return null;
    ctx.clearRect(0, 0, 1, 1);
    ctx.fillStyle = '#000000';
    ctx.fillStyle = raw;
    const before = ctx.fillStyle;
    ctx.fillStyle = '#ffffff';
    ctx.fillStyle = raw;
    if (ctx.fillStyle !== before && raw.toLowerCase() !== '#ffffff' && raw.toLowerCase() !== 'white') return null;
    ctx.fillRect(0, 0, 1, 1);
    const data = ctx.getImageData(0, 0, 1, 1).data;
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
      let colorToken = parts[0];
      let posToken = parts[1];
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
      const base = boardTheme === 'dark' ? [28, 32, 38, 1] : [255, 255, 255, 1];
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
    } : { luminance: boardTheme === 'dark' ? 0.014 : 1, color: null, taintedHero };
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
    if (!binding || document.hidden || isPc || typeof document.elementsFromPoint !== 'function') return;
    lastSampleTime = now();
    const w = window.innerWidth, h = window.innerHeight;
    if (!w || !h) return;
    const topY = currentSafeArea.top > 0
      ? Math.max(4, Math.min(currentSafeArea.top - 4, currentSafeArea.top * 0.5, h - 2))
      : 2;
    const leftRes = sampleSlot([w * 0.10, w * 0.16, w * 0.22], topY, prevLeftTone);
    const rightRes = sampleSlot([w * 0.78, w * 0.84, w * 0.90], topY, prevRightTone);
    const bottomY = Math.max(2, h - Math.max(4, (currentSafeArea.bottom || 20) * 0.4));
    const bottomRes = currentSafeArea.bottom > 0 ? sampleSlot([w * 0.35, w * 0.50, w * 0.65], bottomY, prevBottomTone) : null;
    prevLeftTone = leftRes.tone;
    prevRightTone = rightRes.tone;
    if (bottomRes) prevBottomTone = bottomRes.tone;
    const appearance = {
      leftTone: leftRes.tone,
      rightTone: rightRes.tone,
      bottomTone: bottomRes ? bottomRes.tone : (boardTheme === 'dark' ? 'light' : 'dark'),
      confidence: leftRes.confidence === 'low' || rightRes.confidence === 'low' ? 'low' : 'high',
    };
    const sig = JSON.stringify(appearance);
    if (sig !== publishedAppearance) {
      publishedAppearance = sig;
      signal('statusBarAppearance', { appearance });
    }
  }
  function scheduleStatusSample() {
    if (!binding || document.hidden || isPc || sampleRaf || sampleTimer) return;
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

  function announce() {
    setTimeout(() => send({ type: 'hello', sandboxed }), 0);
  }

  function updatePage() {
    if (!binding) return;
    if (lastRoute !== cleanURL()) {
      trail = [];
      lastRoute = cleanURL();
      if (styleEntries.size) reconcileStyles();
    }
    publish();
    publishNavigationState();
    renderOverlay();
    if (sharedOutlineLayer && sharedOutlineTargets) repositionSharedOutlines();
    scheduleStatusSample();
    if (styleEntries.size) scheduleStyles();
    if (linkAnchorEntries.length || linkAnchorSignature) scheduleLinkAnchors();
    for (const record of nestedFrames.values()) {
      nestedPost(record,'canvas-metrics',{active:canvasInteractive,metrics:nestedMetrics(record)});
    }
  }

  for (const name of ['scroll', 'resize', 'hashchange', 'popstate', 'toggle', 'close']) {
    window.addEventListener(name, updatePage, { capture: true, passive: true });
  }
  window.addEventListener('popstate', event => {
    const seq = readLayerSeq(event?.state ?? history?.state);
    if (seq !== null) layerCurrentSeq = seq;
  }, { capture: true, passive: true });
  window.addEventListener('hashchange', () => {
    if (!layerTracking()) return;
    // 遍历历史（back / forward）进入已有条目时，history.state 已携带 __miyooLayerSeq；
    // 新增 hash 条目时没有 __miyooLayerSeq，此时才分配新的递增序号。
    const seq = readLayerSeq(history?.state);
    if (seq !== null) {
      layerCurrentSeq = seq;
      return;
    }
    const nextSeq = layerNextSeq++;
    layerCurrentSeq = nextSeq;
    if (origReplaceState && canStampState(history?.state)) {
      try { origReplaceState.call(history, stampLayerSeq(history.state, nextSeq), '', location.href); } catch { /* 忽略。 */ }
    }
  }, { capture: true, passive: true });
  for (const name of ['pushState', 'replaceState']) {
    const original = history[name];
    if (typeof original !== 'function') continue;
    history[name] = function (state, unused, url) {
      inHistoryCall += 1;
      try {
        let nextArgs = arguments;
        if (layerTracking() && canStampState(state)) {
          if (name === 'pushState') {
            const nextSeq = layerNextSeq++;
            layerCurrentSeq = nextSeq;
            nextArgs = [stampLayerSeq(state, nextSeq), unused, ...(arguments.length > 2 ? [url] : [])];
          } else {
            nextArgs = [stampLayerSeq(state, layerCurrentSeq), unused, ...(arguments.length > 2 ? [url] : [])];
          }
        }
        const result = Reflect.apply(original, this, nextArgs);
        updatePage();
        return result;
      } finally {
        inHistoryCall -= 1;
      }
    };
  }
  window.addEventListener('pageshow', event => {
    if (event.persisted) binding = undefined;
    announce();
  });
  if (document.readyState === 'complete') announce();

  function signal(type, detail) {
    if (binding) send({ type, ...binding, ...detail });
  }
  window.addEventListener('pagehide', () => {
    modifierPickPress = false;
    setCanvasPick(false);
    releaseSpace('hidden');
    changeCanvasTool('preview');
    resetAllStyles();
    clearLinkAnchors();
    signal('pagehide');
    binding = undefined;
    canvas = false;
  });
  let space = false;
  function releaseSpace(reason = 'keyup') {
    const active = space || (reason === 'keyup' && hostSpace);
    space = false;
    if (reason === 'keyup') hostSpace = false;
    for (const record of nestedFrames.values()) nestedPost(record, 'canvas-space', { active: false });
    if (active) signal('space', { active: false, reason });
  }
  window.addEventListener('keydown', event => {
    if (!binding || !canvasInteractive || !isSpaceKey(event) || event.altKey || event.ctrlKey || event.metaKey ||
        event.isComposing || event.defaultPrevented || isEditableEvent(event)) return;
    block(event);
    clearCommentPointer();
    setCanvasPick(false);
    setCanvasHover(null);
    if (!space) {
      space = true;
      for (const record of nestedFrames.values()) nestedPost(record, 'canvas-space', { active: true });
      signal('space', { active: true });
    }
  }, true);
  window.addEventListener('keyup', event => {
    if (isSpaceKey(event)) releaseSpace('keyup');
    if (canvasTool === 'preview' && (!hasPickModifier(event) || event.key === 'Meta' || event.key === 'Control')) {
      modifierPickPress = false;
      setCanvasPick(false);
    }
  }, true);
  window.addEventListener('blur', () => {
    modifierPickPress = false;
    setCanvasPick(false);
    setCanvasHover(null);
    releaseSpace('blur');
  });
  document.addEventListener?.('visibilitychange', () => {
    if (!document.hidden) return;
    modifierPickPress = false;
    setCanvasPick(false);
    setCanvasHover(null);
    releaseSpace('hidden');
  });

  let pageObserver;
  window.addEventListener('message', async event => {
    const data = event.data;
    if (event.source !== window.parent) {
      receiveNested(event);
      receiveNestedLinkEvent(event);
      return;
    }
    if (data?.channel !== channel) return;
    // 无加载器的中间文档可能晚于子页挂载设计桥。只在真实直属父窗口首次握手时重新核对同源标记。
    const initial = !binding && data.type === 'init' && typeof data.frameId === 'string' && typeof data.token === 'string';
    if (event.origin !== canvasOrigin) {
      if (!initial || window.parent === window.top || event.origin !== parentBridgeOrigin()) return;
      canvasOrigin = event.origin;
    }
    if (initial) {
      binding = { frameId: data.frameId, token: data.token };
      canvas = true;
      mountSurface();
      if (!sandboxed) startNested();
      pageObserver ??= new MutationObserver(mutations => {
        if (!isPc && rewriteEnabled) {
          for (const m of mutations) {
            if (m.type === 'attributes') rewriteDomCssNode(m.target);
            else if (m.type === 'characterData') rewriteDomCssNode(m.target.parentElement);
            else if (m.type === 'childList') {
              for (const node of m.addedNodes) {
                if (isElementNode(node)) {
                  rewriteDomCssNode(node);
                  node.querySelectorAll?.('style, [style]').forEach(rewriteDomCssNode);
                }
              }
            }
          }
        }
        updatePage();
      });
      if (!isPc && rewriteEnabled) document.querySelectorAll('style, [style]').forEach(rewriteDomCssNode);
      pageObserver.observe(document.documentElement,{childList:true,subtree:true,attributes:true,characterData:true});
      const state = snapshot();
      publishedState = JSON.stringify(state);
      signal('state', { state });
      publishNavigationState();
      flushNativeCalls();
      scheduleStatusSample();
      return;
    }
    if (binding && data.frameId === binding.frameId && data.token === binding.token && data.type === 'safeAreaUpdate') {
      const nextIsPc = data.isPc ?? isPc;
      if (!nextIsPc && (data.deviceSafeArea || data.safeArea || data.top !== undefined)) {
        deviceSafeArea = normalizeSafeArea(data.deviceSafeArea ?? data.safeArea ?? data);
      } else if (nextIsPc) {
        deviceSafeArea = { top: 0, right: 0, bottom: 0, left: 0 };
      }
      applySafeArea(isAppContainer ? deviceSafeArea : (data.safeArea ?? data), nextIsPc);
      if (typeof data.stackEnabled === 'boolean') {
        stackEnabled = data.stackEnabled && !isPc;
        stackDeclared = true;
        if (layerTracking()) adoptLayerHistory();
      }
      if (typeof data.hasStackParent === 'boolean') hasStackParent = data.hasStackParent;
      if (typeof data.themeParam === 'string') themeParam = data.themeParam;
      containerVars = { ...containerVars, ...(typeof data.clientType === 'string' && data.clientType && { clientType: data.clientType }), ...(typeof data.version === 'string' && data.version && { version: data.version }) };
      if (isAppContainer) seedContainerStorage();
      if (typeof data.theme === 'string') boardTheme = data.theme === 'dark' ? 'dark' : 'light';
      if (typeof CustomEvent === 'function') {
        window.dispatchEvent?.(new CustomEvent('miyoo:safe-area', { detail: { ...currentSafeArea } }));
      }
      publish();
      publishNavigationState();
      scheduleStatusSample();
      return;
    }
    if (!binding || data.frameId !== binding.frameId || data.token !== binding.token ||
        data.type !== 'request' || typeof data.id !== 'string') return;
    const received = binding;
    let reply;
    try {
      if (!Object.hasOwn(commands, data.cmd)) throw new Error('桥接指令不受支持');
      reply = { ok: true, result: await commands[data.cmd](data.payload ?? {}) };
    } catch (error) {
      reply = { ok: false, error: error.message };
    }
    if (received === binding) signal('response', { id: data.id, ...reply });
  });
  let linkAnchorEntries = [], linkAnchorFrame = 0, linkAnchorSignature = '', linkResizeObserver;
  const roundCoord = value => Math.round(value * 100) / 100;
  const normAnchorText = value => String(value ?? '').trim().replace(/\s+/g, ' ');
  const interactiveAnchorSelector = 'button,a,[role="button"],[role="tab"],[role="menuitem"],[role="link"],input,select,textarea,[tabindex]';

  function anchorRouteMatches(expected) {
    if (typeof expected !== 'string' || !expected.trim()) return true;
    const target = expected.trim();
    const current = cleanURL();
    if (current === target) return true;
    return !/[?#]/.test(target) && location.pathname === target;
  }

  function isLinkTargetVisible(el) {
    if (!el?.isConnected) return false;
    for (let node = el; node && node.nodeType === 1; node = node.parentElement) {
      if (node.hasAttribute('hidden') || node.hasAttribute('inert') || node.getAttribute('aria-hidden') === 'true') return false;
      if (node.tagName === 'DETAILS' && !node.open && !el.closest('summary')) return false;
      const cs = getComputedStyle(node);
      if (cs.display === 'none' || cs.visibility === 'hidden' || Number.parseFloat(cs.opacity) === 0) return false;
    }
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0;
  }

  function clipRectToAncestors(rect, referenceEl) {
    let left = Math.max(rect.left, 0), top = Math.max(rect.top, 0);
    let right = Math.min(rect.right, innerWidth), bottom = Math.min(rect.bottom, innerHeight);
    for (let p = referenceEl?.parentElement; p; p = p.parentElement) {
      const s = getComputedStyle(p);
      const overflowX = /(auto|scroll|hidden|clip)/.test(s.overflowX);
      const overflowY = /(auto|scroll|hidden|clip)/.test(s.overflowY);
      if (!overflowX && !overflowY) continue;
      const b = p.getBoundingClientRect();
      if (overflowX) { left = Math.max(left, b.left); right = Math.min(right, b.right); }
      if (overflowY) { top = Math.max(top, b.top); bottom = Math.min(bottom, b.bottom); }
    }
    if (right <= left || bottom <= top) return null;
    return { x: roundCoord(left), y: roundCoord(top), w: roundCoord(right - left), h: roundCoord(bottom - top) };
  }

  function resolveLinkByText(rawText) {
    const target = normAnchorText(rawText);
    if (!target) return null;
    const matches = [];
    for (const el of document.querySelectorAll('*')) {
      if (el === document.documentElement || el === document.body) continue;
      if (el.closest(miyooOverlaySelector + ',script,style,noscript,template,svg')) continue;
      const aria = normAnchorText(el.getAttribute('aria-label'));
      const text = el.tagName === 'INPUT' && /^(button|submit|reset)$/i.test(el.type)
        ? normAnchorText(el.value)
        : normAnchorText(el.textContent);
      if (aria !== target && text !== target) continue;
      matches.push(el);
    }
    if (!matches.length) return null;
    const matchSet = new Set(matches);
    const hasChildMatch = (el, onlyInteractive) => matches.some(other =>
      other !== el && el.contains(other) && (!onlyInteractive || other.matches(interactiveAnchorSelector)));
    matches.sort((a, b) => {
      const visDiff = Number(isLinkTargetVisible(b)) - Number(isLinkTargetVisible(a));
      if (visDiff) return visDiff;
      const intLeafA = a.matches(interactiveAnchorSelector) && !hasChildMatch(a, true) ? 0 : 1;
      const intLeafB = b.matches(interactiveAnchorSelector) && !hasChildMatch(b, true) ? 0 : 1;
      if (intLeafA !== intLeafB) return intLeafA - intLeafB;
      const leafA = hasChildMatch(a, false) ? 1 : 0;
      const leafB = hasChildMatch(b, false) ? 1 : 0;
      if (leafA !== leafB) return leafA - leafB;
      const ra = a.getBoundingClientRect(), rb = b.getBoundingClientRect();
      return (ra.width * ra.height) - (rb.width * rb.height);
    });
    return matches[0];
  }

  function resolveLinkByPoint(pt) {
    if (!pt || !Number.isFinite(pt.x) || !Number.isFinite(pt.y)) return null;
    if (pt.x < 0 || pt.x > 1 || pt.y < 0 || pt.y > 1) return null;
    const px = Math.min(Math.max(pt.x * innerWidth, 0), Math.max(0, innerWidth - 0.5));
    const py = Math.min(Math.max(pt.y * innerHeight, 0), Math.max(0, innerHeight - 0.5));
    const hits = document.elementsFromPoint(px, py);
    const vpArea = innerWidth * innerHeight || 1;
    for (const hit of hits) {
      if (!hit || hit === document.documentElement || hit === document.body) continue;
      if (hit.closest(miyooOverlaySelector)) continue;
      const interactive = hit.closest(interactiveAnchorSelector);
      const candidate = interactive && interactive !== document.body && interactive !== document.documentElement ? interactive : hit;
      const r = candidate.getBoundingClientRect();
      if (r.width <= 0 || r.height <= 0) continue;
      if ((r.width * r.height) / vpArea >= 0.85) continue;
      return candidate;
    }
    return null;
  }

  function parseNestedLinkSelector(selector) {
    if (typeof selector !== 'string' || !selector.startsWith('miyoo-frame:')) return null;
    try {
      const parsed = JSON.parse(selector.slice('miyoo-frame:'.length));
      if (Array.isArray(parsed) && parsed.length === 2 && typeof parsed[0] === 'string' && typeof parsed[1] === 'string') {
        return { frameSelector: parsed[0], innerSelector: parsed[1] };
      }
    } catch {}
    return null;
  }

  function nestedLinkAnchors(record) {
    const out = [];
    for (const entry of linkAnchorEntries) {
      const parsed = parseNestedLinkSelector(entry?.anchor?.selector);
      if (!parsed) continue;
      if (find(parsed.frameSelector) !== record.frame) continue;
      out.push({ id: entry.id, anchor: { ...entry.anchor, selector: parsed.innerSelector, route: undefined } });
    }
    return out;
  }

  function resolveLinkElement(anchor) {
    if (!anchor || typeof anchor !== 'object' || !anchorRouteMatches(anchor.route)) return null;
    const selector = typeof anchor.selector === 'string' ? anchor.selector.trim() : '';
    if (parseNestedLinkSelector(selector)) return null;
    if (selector) return find(selector);
    if (typeof anchor.text === 'string' && anchor.text.trim()) return resolveLinkByText(anchor.text);
    if (anchor.point) return resolveLinkByPoint(anchor.point);
    return null;
  }

  function findMatchingLinkAnchor(target) {
    if (!(target instanceof Element) || !linkAnchorEntries.length) return null;
    const matches = [];
    for (const entry of linkAnchorEntries) {
      if (typeof entry?.id !== 'string') continue;
      const el = resolveLinkElement(entry.anchor);
      if (!el || !isLinkTargetVisible(el)) continue;
      if (el === target || el.contains(target)) matches.push({ id: entry.id, el });
    }
    if (!matches.length) return null;
    if (matches.length === 1) return matches[0];
    matches.sort((a, b) => {
      if (a.el !== b.el) {
        if (b.el.contains(a.el)) return -1;
        if (a.el.contains(b.el)) return 1;
      }
      const ra = a.el.getBoundingClientRect();
      const rb = b.el.getBoundingClientRect();
      return (ra.width * ra.height) - (rb.width * rb.height);
    });
    return matches[0];
  }

  function measureLinkAnchor(entry, viewport) {
    const id = entry?.id;
    const anchor = entry?.anchor;
    if (typeof id !== 'string' || !anchor || typeof anchor !== 'object') {
      return { status: 'not-found', rect: null, viewport };
    }
    if (!anchorRouteMatches(anchor.route)) {
      return { status: 'not-found', rect: null, viewport };
    }
    const selector = typeof anchor.selector === 'string' ? anchor.selector.trim() : '';
    const nested = parseNestedLinkSelector(selector);
    if (nested) {
      const frame = find(nested.frameSelector);
      const record = frame && nestedFrames.get(frame);
      if (!frame || !record || !nestedDocument(record)) {
        return { status: 'not-found', rect: null, viewport };
      }
      if (!isLinkTargetVisible(frame)) {
        return { status: 'hidden', rect: null, viewport };
      }
      const inner = record.linkAnchors?.[id];
      if (!inner) return { status: 'not-found', rect: null, viewport };
      if (inner.status !== 'resolved' || !inner.rect) {
        return { status: inner.status ?? 'not-found', rect: null, viewport };
      }
      const fr = frame.getBoundingClientRect();
      const sx = frame.offsetWidth ? fr.width / frame.offsetWidth : 1;
      const sy = frame.offsetHeight ? fr.height / frame.offsetHeight : 1;
      const ox = fr.left + frame.clientLeft * sx + inner.rect.x * sx;
      const oy = fr.top + frame.clientTop * sy + inner.rect.y * sy;
      const clipped = clipRectToAncestors({
        left: ox, top: oy, right: ox + inner.rect.w * sx, bottom: oy + inner.rect.h * sy,
      }, frame);
      return clipped ? { status: 'resolved', rect: clipped, viewport } : { status: 'offscreen', rect: null, viewport };
    }
    let el = null;
    if (selector) el = find(selector);
    else if (typeof anchor.text === 'string' && anchor.text.trim()) el = resolveLinkByText(anchor.text);
    else if (anchor.point) el = resolveLinkByPoint(anchor.point);
    if (!el) return { status: 'not-found', rect: null, viewport };
    if (!isLinkTargetVisible(el)) return { status: 'hidden', rect: null, viewport };
    const clipped = clipRectToAncestors(el.getBoundingClientRect(), el);
    return clipped ? { status: 'resolved', rect: clipped, viewport } : { status: 'offscreen', rect: null, viewport };
  }

  function updateLinkResizeObserver() {
    if (typeof ResizeObserver === 'undefined') return;
    if (!linkAnchorEntries.length) {
      linkResizeObserver?.disconnect();
      return;
    }
    linkResizeObserver ??= new ResizeObserver(() => scheduleLinkAnchors());
    linkResizeObserver.disconnect();
    linkResizeObserver.observe(document.documentElement);
    if (document.body) linkResizeObserver.observe(document.body);
  }

  function scheduleLinkAnchors() {
    if (!binding || linkAnchorFrame || (!linkAnchorEntries.length && !linkAnchorSignature)) return;
    linkAnchorFrame = requestAnimationFrame(() => {
      linkAnchorFrame = 0;
      if (!binding) return;
      const viewport = { w: innerWidth, h: innerHeight };
      const anchors = Object.create(null);
      for (const entry of linkAnchorEntries) {
        if (typeof entry?.id !== 'string') continue;
        anchors[entry.id] = measureLinkAnchor(entry, viewport);
      }
      const signature = JSON.stringify(anchors);
      if (signature !== linkAnchorSignature) {
        linkAnchorSignature = signature;
        signal('link-anchors', { anchors });
      }
    });
  }

  function syncLinkAnchors({ anchors: entries }) {
    linkAnchorEntries = Array.isArray(entries) ? entries : [];
    for (const record of nestedFrames.values()) {
      if (record.connected) nestedPost(record, 'syncLinkAnchors', { anchors: nestedLinkAnchors(record) });
    }
    updateLinkResizeObserver();
    scheduleLinkAnchors();
  }

  function clearLinkAnchors() {
    linkAnchorEntries = [];
    linkAnchorSignature = '';
    linkResizeObserver?.disconnect();
    if (linkAnchorFrame) { cancelAnimationFrame(linkAnchorFrame); linkAnchorFrame = 0; }
  }

  for (const name of ['transitionend', 'animationend']) {
    window.addEventListener(name, () => {
      if (linkAnchorEntries.length) scheduleLinkAnchors();
    }, { capture: true, passive: true });
  }
  function receiveNestedLinkEvent(event) {
    if (!binding || sandboxed || event.origin !== window.origin) return;
    const data = event.data;
    if (data?.channel !== channel) return;
    const record = [...nestedFrames.values()].find(item => event.source === item.frame.contentWindow);
    if (!record) return;
    if (data.type === 'pagehide') {
      record.linkAnchors = {};
      record.linkToken = undefined;
      if (linkAnchorEntries.length) scheduleLinkAnchors();
      return;
    }
    if (!nestedDocument(record) || !record.connected || data.frameId !== record.frameId || data.token !== record.token) return;
    if (data.type === 'state') {
      if (record.linkToken !== record.token) {
        record.linkToken = record.token;
        if (linkAnchorEntries.length) nestedPost(record, 'syncLinkAnchors', { anchors: nestedLinkAnchors(record) });
      }
      if (linkAnchorEntries.length) scheduleLinkAnchors();
    } else if (data.type === 'link-anchors') {
      record.linkAnchors = data.anchors && typeof data.anchors === 'object' ? data.anchors : {};
      if (linkAnchorEntries.length) scheduleLinkAnchors();
    }
  }

  document.addEventListener?.('click', event => {
    if (!binding || !stackEnabled || canvasTool !== 'preview' || event.defaultPrevented) return;
    if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    const anchor = event.target?.closest?.('a[href]');
    if (!anchor) return;
    const classified = classifyStackNavigation(anchor.getAttribute('href'), anchor.getAttribute('target'), {
      hasDownload: anchor.hasAttribute('download'),
    });
    if (!classified.intercept) return;
    event.preventDefault();
    signal('push-page', { url: classified.url, presentation: presentationOf(classified.url) });
  });

  if (typeof window.open === 'function') {
    const origOpen = window.open;
    window.open = function (url, target, ...rest) {
      if (binding && stackEnabled) {
        const classified = classifyStackNavigation(typeof url === 'string' ? url : String(url ?? ''), target);
        if (classified.intercept) {
          signal('push-page', { url: classified.url, presentation: presentationOf(classified.url) });
          return null;
        }
      }
      return Reflect.apply(origOpen, this, [url, target, ...rest]);
    };
  }

  if (origHistoryBack) {
    history.back = function () {
      if (stackEnabled) return performLayerBack(arguments);
      return Reflect.apply(origHistoryBack, this, arguments);
    };
  }

  if (origHistoryGo) {
    history.go = function (delta) {
      if (stackEnabled && typeof delta === 'number' && delta < 0) {
        if (!canGoBackInLayer()) {
          if (hasStackParent && delta === -1) signal('pop-page');
          return;
        }
      }
      return Reflect.apply(origHistoryGo, this, arguments);
    };
  }

  window.navigation?.addEventListener?.('navigate', event => {
    if (!binding || !stackEnabled || inHistoryCall > 0) return;
    if (!event.canIntercept || event.hashChange || event.formData || event.downloadRequest) return;
    if (event.navigationType === 'traverse' || event.navigationType === 'reload') return;
    const classified = classifyStackNavigation(event.destination?.url, '');
    if (!classified.intercept) return;
    event.preventDefault();
    signal('push-page', { url: classified.url, presentation: presentationOf(classified.url) });
  });

  window.navigation?.addEventListener?.('currententrychange', updatePage);
  if (typeof globalThis !== 'undefined' && script?.dataset?.miyooTestHooks === 'true') {
    globalThis.__miyooClassifyStackNavigation = classifyStackNavigation;
  }
})();
