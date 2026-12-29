// @ts-check
import { BRIDGE_PAGE_TYPES } from '@miyoo/schema/bridge-messages';
import {
  MAX_NATIVE_PARAM_KEYS,
  MAX_NATIVE_PARAM_VALUE_LENGTH,
  isForbiddenPrototypeKey,
  isValidNativePresentation,
  isValidNativeRoute,
  isValidNativeScheme,
} from '@miyoo/schema/container';
import { createLegacyBridgeSync } from './container-legacy.js';
import { createSafeAreaCssController, normalizeSafeArea, scanQuoted } from './safe-area-css.js';
import { createSafeAreaWaiter } from './safe-area-wait.js';
import { createStatusSampler, isElementNode } from './status-sampler.js';
import { createVirtualScrollbarController } from './virtual-scrollbar.js';

export { normalizeSafeArea };

/**
 * 同步 `<style id="miyoo-safe-area-adapt">`：仅在移动端 cover 且有编译后 CSS 时写入，否则移除全部匹配节点。
 * @param {import('./bridge-env.d.ts').BridgeState} state
 * @param {import('./bridge-env.d.ts').BridgeEnv['script']} script
 */
function syncSafeAreaAdaptStyle(state, script) {
  const activeCss = (!state.isPc && state.safeAreaMode === 'cover' && state.safeAreaAdaptCss) ? state.safeAreaAdaptCss : '';
  const queried = document.querySelectorAll?.('style#miyoo-safe-area-adapt');
  const nodes = queried ? Array.from(queried) : [];
  if (nodes.length === 0) {
    const fallback = document.getElementById?.('miyoo-safe-area-adapt');
    if (fallback) nodes.push(fallback);
  }
  if (!activeCss) {
    for (const node of nodes) node?.remove?.();
    return;
  }
  if (nodes.length > 0) {
    const primary = nodes[0];
    if (primary.textContent !== activeCss) primary.textContent = activeCss;
    for (let i = 1; i < nodes.length; i += 1) nodes[i]?.remove?.();
    return;
  }
  const styleEl = document.createElement?.('style');
  if (!styleEl) return;
  styleEl.id = 'miyoo-safe-area-adapt';
  if (script?.dataset?.miyooStyleNonce) styleEl.setAttribute?.('nonce', script.dataset.miyooStyleNonce);
  styleEl.textContent = activeCss;
  (document.head || document.documentElement)?.appendChild?.(styleEl);
}

/**
 * @param {import('./bridge-env.d.ts').BridgeEnv} env
 * @param {import('./bridge-env.d.ts').BridgeState} state
 * @param {Record<string, any>} [deps]
 */
export function createContainerModule(env, state, deps = {}) {
  const { script, boardId, appendRawParam, paramName, miyooOverlaySelector, rewriteEnabled, later, unlater } = env;
  const {
    signal = () => {},
    applyNavigationSafeAreaUpdate,
    classifyStackNavigation,
    performLayerBack,
    markSnapshotDirty,
    syncNestedSafeArea,
  } = deps;
  const virtualScrollbar = createVirtualScrollbarController(env, state);
  const {
    detectViewportFit,
    rewriteDomCssNode,
    installCssomHooks,
  } = createSafeAreaCssController(env, state);

  // —— 容器适配器：把画板模拟成真实 App 容器（由服务配置 container 声明，核心代码不含任何业务写死） ——
  /** @type {any} */
  let container = null;
  try {
    const raw = !state.isPc && script?.dataset.miyooContainer && JSON.parse(script.dataset.miyooContainer);
    if (raw && typeof raw === 'object' && !Array.isArray(raw)) container = raw;
  } catch { /* 忽略格式异常的容器配置。 */ }
  state.containerBound = Boolean(container);
  /** @type {Record<string, any>} */
  let containerVars = { ...(container?.vars && typeof container.vars === 'object' ? container.vars : {}) };
  const fullscreenParam = typeof container?.fullscreen?.param === 'string' ? container.fullscreen.param : '';
  const fullscreenValue = container?.fullscreen?.value != null ? String(container.fullscreen.value) : '1';
  const isAppContainer = container?.kind === 'app';

  const rawInitialMode = script?.dataset?.miyooSafeAreaMode;
  if (rawInitialMode === 'inset' || rawInitialMode === 'cover') {
    state.safeAreaMode = rawInitialMode;
  } else if (rawInitialMode === 'auto') {
    const isFullscreen = Boolean(isAppContainer && fullscreenParam);
    state.safeAreaMode = (detectViewportFit() === 'cover' || isFullscreen) ? 'cover' : 'inset';
    if (state.safeAreaMode === 'inset') state.currentSafeArea = { top: 0, right: 0, bottom: 0, left: 0 };
  }
  state.safeAreaAdaptCss = typeof script?.dataset?.miyooSafeAreaAdapt === 'string' ? script.dataset.miyooSafeAreaAdapt : '';

  /**
   * @param {any} area
   * @param {boolean} [pc]
   * @param {'inset' | 'cover' | undefined} [mode]
   */
  function applySafeArea(area, pc = state.isPc, mode = state.safeAreaMode) {
    state.isPc = Boolean(pc);
    if (mode === 'inset' || mode === 'cover') state.safeAreaMode = mode;
    const root = document.documentElement;
    if (state.isPc) {
      for (const edge of ['top', 'right', 'bottom', 'left']) root.style?.removeProperty?.('--miyoo-safe-' + edge);
      document.getElementById?.('miyoo-safe-style')?.remove?.();
      syncSafeAreaAdaptStyle(state, script);
      virtualScrollbar.sync();
      return;
    }
    state.currentSafeArea = normalizeSafeArea(area);
    for (const edge of /** @type {const} */ (['top', 'right', 'bottom', 'left'])) {
      root.style?.setProperty?.('--miyoo-safe-' + edge, state.currentSafeArea[edge] + 'px');
    }
    const styleEl = document.getElementById?.('miyoo-safe-style');
    if (styleEl) {
      styleEl.textContent = `:root{--miyoo-safe-top:${state.currentSafeArea.top}px;--miyoo-safe-right:${state.currentSafeArea.right}px;--miyoo-safe-bottom:${state.currentSafeArea.bottom}px;--miyoo-safe-left:${state.currentSafeArea.left}px;}`;
    }
    syncSafeAreaAdaptStyle(state, script);
    try {
      window.__MIYOO_SAFE_AREA__ = Object.freeze({ ...state.currentSafeArea });
    } catch { /* 只读属性场景跳过。 */ }
    if (script?.dataset) {
      if (state.safeAreaMode === 'inset' || state.safeAreaMode === 'cover') {
        script.dataset.miyooSafeAreaMode = state.safeAreaMode;
      }
      script.dataset.miyooSafeArea = JSON.stringify(state.currentSafeArea);
    }
    virtualScrollbar.sync();
  }

  if (!state.isPc) applySafeArea(state.currentSafeArea, false, state.safeAreaMode);

  let deviceSafeArea = { ...state.currentSafeArea };
  const containerValues = () => ({ top: deviceSafeArea.top, right: deviceSafeArea.right, bottom: deviceSafeArea.bottom, left: deviceSafeArea.left, ...containerVars });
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
      /**
       * @param {Storage} target
       * @param {string} key
       */
      const scopeKey = (target, key) => {
        const name = String(key);
        return target === nativeLocal && isolatedStorageKeys.has(name) ? prefix + name : name;
      };
      Storage.prototype.getItem = function getItem(/** @type {string} */ key) {
        return origGetItem.call(this, scopeKey(this, key));
      };
      Storage.prototype.setItem = function setItem(/** @type {string} */ key, /** @type {string} */ value) {
        return origSetItem.call(this, scopeKey(this, key), value);
      };
      Storage.prototype.removeItem = function removeItem(/** @type {string} */ key) {
        return origRemoveItem.call(this, scopeKey(this, key));
      };
    } catch { /* 沙箱或禁用存储时跳过。 */ }
  }

  /**
   * @param {any} value
   * @returns {any}
   */
  function fillTemplate(value) {
    if (typeof value === 'string') {
      const whole = /^\$\{(\w+)\}$/.exec(value);
      if (whole) return /** @type {Record<string, any>} */ (containerValues())[whole[1]] ?? '';
      return value.replace(/\$\{(\w+)\}/g, (_, key) => String(/** @type {Record<string, any>} */ (containerValues())[key] ?? ''));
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
    if (state.binding && nativeCalls.size) signal(BRIDGE_PAGE_TYPES.NATIVE_CALLS, { calls: [...nativeCalls.values()].slice(0, 24) });
  }
  /**
   * @param {string} channelName
   * @param {string} name
   * @param {boolean} handled
   */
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

  /**
   * @param {any} data
   * @param {string | undefined} path
   */
  const pickPath = (data, path) => String(path || 'id').split('.').reduce((node, key) => (node && typeof node === 'object' ? node[key] : undefined), data);
  const presentParam = typeof container?.presentation?.param === 'string' ? container.presentation.param : '';
  /** @param {string} rawUrl */
  function presentationOf(rawUrl) {
    if (!presentParam) return 'push';
    try { return new URL(rawUrl, location.href).searchParams.get(presentParam) ? 'present' : 'push'; } catch { return 'push'; }
  }
  /** @param {unknown} value */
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
  /**
   * @param {any} data
   * @param {unknown} path
   */
  const pickSafePath = (data, path) => {
    if (typeof path !== 'string' || !path) return undefined;
    const segments = path.split('.');
    let node = data;
    for (const seg of segments) {
      if (!seg || isForbiddenPrototypeKey(seg) || !node || typeof node !== 'object') return undefined;
      if (!Object.hasOwn(node, seg)) return undefined;
      node = node[seg];
    }
    return node;
  };
  /**
   * @param {unknown} template
   * @param {any} data
   * @param {{ encodeValues?: boolean }} [options]
   */
  const interpolateNativeTemplate = (template, data, { encodeValues = false } = {}) => {
    if (typeof template !== 'string') return '';
    return template.replace(/\$\{([A-Za-z0-9_.-]+)\}/g, (_, expr) => {
      const value = pickSafePath(data, expr);
      if (value === undefined || value === null) return '';
      const str = typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean' ? String(value) : '';
      return encodeValues ? encodeURIComponent(str) : str;
    });
  };
  /**
   * @param {any} spec
   * @param {any} data
   */
  const extractOpenNativePayload = (spec, data) => {
    /** @type {Record<string, string | number | boolean>} */
    const rawParams = {};
    let paramCount = 0;
    /**
     * @param {string} key
     * @param {unknown} value
     */
    const addParam = (key, value) => {
      if (paramCount >= MAX_NATIVE_PARAM_KEYS || !key || isForbiddenPrototypeKey(key)) return;
      if (typeof value === 'string') {
        if (/[\r\n\0]/.test(value)) return;
        rawParams[key] = value.slice(0, MAX_NATIVE_PARAM_VALUE_LENGTH);
      } else if ((typeof value === 'number' && Number.isFinite(value)) || typeof value === 'boolean') {
        rawParams[key] = value;
      } else {
        return;
      }
      paramCount += 1;
    };
    if (spec?.params && typeof spec.params === 'object' && !Array.isArray(spec.params)) {
      for (const [key, value] of Object.entries(spec.params)) {
        addParam(key, typeof value === 'string' ? interpolateNativeTemplate(value, data) : value);
      }
    }
    if (spec?.paramPaths && typeof spec.paramPaths === 'object' && !Array.isArray(spec.paramPaths)) {
      for (const [key, pathExpr] of Object.entries(spec.paramPaths)) {
        if (typeof pathExpr === 'string' && pathExpr) addParam(key, pickSafePath(data, pathExpr));
      }
    }

    let route = '';
    if (typeof spec?.routePath === 'string' && spec.routePath) {
      const fromData = pickSafePath(data, spec.routePath);
      if (typeof fromData === 'string' && fromData.trim()) route = fromData.trim();
    }
    if (!route && typeof spec?.route === 'string' && spec.route.trim()) {
      route = interpolateNativeTemplate(spec.route.trim(), data, { encodeValues: false }).trim();
    }
    if (route && !isValidNativeRoute(route)) return null;

    let scheme = '';
    if (typeof spec?.schemePath === 'string' && spec.schemePath) {
      const fromData = pickSafePath(data, spec.schemePath);
      if (typeof fromData === 'string' && fromData.trim()) scheme = fromData.trim();
    }
    if (!scheme && typeof spec?.scheme === 'string' && spec.scheme.trim()) {
      scheme = interpolateNativeTemplate(spec.scheme.trim(), data, { encodeValues: true }).trim();
    }
    if (scheme && !isValidNativeScheme(scheme)) return null;

    const targetBoardId = typeof spec?.targetBoardId === 'string' && spec.targetBoardId.trim()
      ? spec.targetBoardId.trim().slice(0, 128) : '';
    const targetTitle = typeof spec?.targetTitle === 'string' && spec.targetTitle.trim()
      ? spec.targetTitle.trim().slice(0, 128) : '';
    if (!route && !scheme && !targetBoardId && !targetTitle) return null;

    const rawPlatform = typeof spec?.platform === 'string' && spec.platform.trim()
      ? spec.platform.trim().toLowerCase()
      : (typeof containerVars.clientType === 'string' ? containerVars.clientType.trim().toLowerCase() : '');
    const platform = rawPlatform === 'ios' || rawPlatform === 'android' || rawPlatform === 'harmony' ? rawPlatform : '';
    const presentation = isValidNativePresentation(spec?.presentation) ? spec.presentation : '';
    const label = typeof spec?.label === 'string' && spec.label.trim() ? spec.label.trim().slice(0, 80) : '';

    return {
      ...(route ? { route } : {}),
      ...(scheme ? { scheme } : {}),
      ...(paramCount > 0 ? { params: rawParams } : {}),
      ...(platform ? { platform } : {}),
      ...(presentation ? { presentation } : {}),
      ...(targetBoardId ? { targetBoardId } : {}),
      ...(targetTitle ? { targetTitle } : {}),
      ...(label ? { label } : {}),
    };
  };
  /**
   * @param {any} spec
   * @param {any} data
   */
  function runNativeAction(spec, data) {
    const action = spec?.action;
    if (action === 'back') {
      try { performLayerBack?.(); } catch { /* 忽略。 */ }
      return true;
    }
    if (action === 'close') {
      if (state.hasStackParent) signal(BRIDGE_PAGE_TYPES.POP_PAGE);
      else traceNative('action', 'close（已是最底层，画板里忽略）', true);
      return true;
    }
    if (action === 'openPage') {
      const hasUrlPath = typeof spec.urlPath === 'string' && spec.urlPath.length > 0;
      const fromData = hasUrlPath ? pickPath(data, spec.urlPath) : (spec.url === undefined ? pickPath(data, spec.urlPath) : undefined);
      const target = typeof fromData === 'string' && fromData.length > 0 ? fromData : spec.url;
      if (!isValidBridgeUrl(target)) return false;
      if (state.stackEnabled && state.binding && typeof classifyStackNavigation === 'function') {
        const classified = classifyStackNavigation(target, '');
        if (classified.intercept) {
          signal(BRIDGE_PAGE_TYPES.PUSH_PAGE, { url: classified.url, presentation: spec.presentation === 'present' ? 'present' : presentationOf(classified.url) });
          return true;
        }
      }
      location.href = target;
      return true;
    }
    if (action === 'openNative') {
      const payload = extractOpenNativePayload(spec, data);
      const traceLabel = (payload?.targetTitle || payload?.label || payload?.route || payload?.scheme || spec?.label || spec?.route || spec?.scheme || 'openNative');
      if (!payload) {
        traceNative('openNative', traceLabel, false);
        return false;
      }
      signal(BRIDGE_PAGE_TYPES.OPEN_NATIVE, payload);
      traceNative('openNative', traceLabel, true);
      return true;
    }
    return action === 'none';
  }

  const seededQueryValues = new Map();
  /**
   * @param {string} search
   * @param {string} name
   */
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
      /**
       * @param {string} name
       * @param {any} data
       * @param {((result: any) => void) | undefined} callback
       */
      callHandler(name, data, callback) {
        const handler = config.handlers && Object.hasOwn(config.handlers, name) ? config.handlers[name] : null;
        const method = pickPath(data, handler?.methodPath);
        const spec = handler?.methods && Object.hasOwn(handler.methods, method) ? handler.methods[method] : null;
        let result = null;
        if (spec) {
          const actionOk = spec.action ? runNativeAction(spec, data) : true;
          if (spec.response !== undefined) {
            const value = fillTemplate(spec.response);
            result = spec.as === 'string' && typeof value !== 'string' ? JSON.stringify(value) : value;
          }
          traceNative('callHandler', String(method), actionOk !== false);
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
    try { /** @type {Record<string, any>} */ (window)[config.global] = stub; } catch { return; }
    const ready = typeof config.readyEvent === 'string' && config.readyEvent;
    const fire = () => { try { document.dispatchEvent(new Event(ready)); } catch { /* 忽略。 */ } };
    if (ready) {
      if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', fire, { once: true });
      else fire();
    }
  }
  installContainer();
  installCssomHooks();

  const now = () => (typeof performance !== 'undefined' ? performance.now() : Date.now());
  const statusSampler = createStatusSampler({
    get binding() { return state.binding; },
    get boardTheme() { return state.boardTheme; },
    get currentSafeArea() { return state.currentSafeArea; },
    get isPc() { return state.isPc; },
    miyooOverlaySelector,
    signal: (/** @type {string} */ type, /** @type {Record<string, unknown> | undefined} */ detail) => signal(type, detail),
  }, { scanQuoted, now });

  const safeAreaWaiter = createSafeAreaWaiter({
    get isPc() { return state.isPc; },
    get hasReceivedSafeAreaUpdate() { return state.hasReceivedSafeAreaUpdate; },
    set hasReceivedSafeAreaUpdate(v) { state.hasReceivedSafeAreaUpdate = v; },
    later,
    unlater,
  }, now);

  let lastSafeAreaSig = '';
  /** @param {any} data */
  const applyContainerSafeAreaUpdate = data => {
    const nextIsPc = data.isPc ?? state.isPc;
    const nextMode = data.safeAreaMode === 'inset' || data.safeAreaMode === 'cover'
      ? data.safeAreaMode
      : state.safeAreaMode;
    if (typeof data.safeAreaAdaptCss === 'string') state.safeAreaAdaptCss = data.safeAreaAdaptCss;
    const isInset = !nextIsPc && nextMode === 'inset';
    if (nextIsPc || isInset) {
      deviceSafeArea = { top: 0, right: 0, bottom: 0, left: 0 };
    } else if (data.deviceSafeArea || data.safeArea || data.top !== undefined) {
      deviceSafeArea = normalizeSafeArea(data.deviceSafeArea ?? data.safeArea ?? data);
    }
    const targetSafeArea = isInset
      ? { top: 0, right: 0, bottom: 0, left: 0 }
      : (isAppContainer ? deviceSafeArea : (data.safeArea ?? data));
    applySafeArea(targetSafeArea, nextIsPc, nextMode);
    if (!state.isPc && rewriteEnabled) document.querySelectorAll?.('style, [style]')?.forEach?.(rewriteDomCssNode);
    applyNavigationSafeAreaUpdate?.(data);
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
    if (typeof data.theme === 'string') state.boardTheme = data.theme === 'dark' ? 'dark' : 'light';
    syncNestedSafeArea?.();
    const nextSig = JSON.stringify({ isPc: state.isPc, safeAreaMode: state.safeAreaMode ?? null, safeArea: state.currentSafeArea, deviceSafeArea, safeAreaAdaptCss: state.safeAreaAdaptCss || '' });
    const changed = Boolean(lastSafeAreaSig && lastSafeAreaSig !== nextSig);
    lastSafeAreaSig = nextSig;
    safeAreaWaiter.notify();
    if (changed) markSnapshotDirty?.('safe-area');
    if (typeof CustomEvent === 'function') {
      window.dispatchEvent?.(new CustomEvent('miyoo:safe-area', { detail: { ...state.currentSafeArea } }));
    }
  };

  return {
    applySafeArea,
    detectViewportFit,
    presentationOf,
    flushNativeCalls,
    rewriteDomCssNode,
    isElementNode,
    scheduleStatusSample: statusSampler.scheduleStatusSample,
    waitForSafeArea: safeAreaWaiter.wait,
    applyContainerSafeAreaUpdate,
  };
}
