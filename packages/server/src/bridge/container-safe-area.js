// @ts-check
import { normalizeSafeArea } from './safe-area-css.js';

/**
 * @param {import('./bridge-env.d.ts').BridgeEnv['script']} script
 * @param {import('./bridge-env.d.ts').BridgeState} state
 * @param {{ detectViewportFit: () => 'cover' | 'contain' | 'auto', isAppContainer: boolean, fullscreenParam: string }} opts
 */
export function initSafeAreaModeFromScript(script, state, { detectViewportFit, isAppContainer, fullscreenParam }) {
  const rawInitialMode = script?.dataset?.miyooSafeAreaMode;
  if (rawInitialMode === 'inset' || rawInitialMode === 'cover') {
    state.safeAreaMode = rawInitialMode;
  } else if (rawInitialMode === 'auto') {
    state.safeAreaMode = (detectViewportFit() === 'cover' || Boolean(isAppContainer && fullscreenParam)) ? 'cover' : 'inset';
    if (state.safeAreaMode === 'inset') state.currentSafeArea = { top: 0, right: 0, bottom: 0, left: 0 };
  }
  state.safeAreaAdaptCss = typeof script?.dataset?.miyooSafeAreaAdapt === 'string' ? script.dataset.miyooSafeAreaAdapt : '';
}

/**
 * @param {import('./bridge-env.d.ts').BridgeState} state
 * @param {import('./bridge-env.d.ts').BridgeEnv['script']} script
 */
export function syncSafeAreaAdaptStyle(state, script) {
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
 * 隔离 App 容器声明的参数与存储键，避免主画布 App 画板写入的 `client_type`/`version` 等
 * 污染同源下的 H5 / 平板 / PC 浏览器视图（或反之）。
 * @param {Set<string>} isolatedKeys
 * @param {string} scopeId
 * @param {{ clearUnscoped?: boolean }} [options]
 */
export function installScopedLocalStorage(isolatedKeys, scopeId, { clearUnscoped = false } = {}) {
  if (!isolatedKeys.size || !scopeId || typeof Storage !== 'function') return;
  try {
    const nativeLocal = window.localStorage;
    const prefix = '__miyoo_b_' + scopeId + ':';
    const origGet = Storage.prototype.getItem;
    const origSet = Storage.prototype.setItem;
    const origRemove = Storage.prototype.removeItem;
    if (clearUnscoped) {
      const hostParts = (typeof location !== 'undefined' && typeof location.hostname === 'string' ? location.hostname : '').split('.').filter(Boolean);
      for (const key of isolatedKeys) {
        try { origRemove.call(nativeLocal, key); } catch { /* 忽略单键清理异常 */ }
        try {
          if (typeof document !== 'undefined') {
            document.cookie = key + '=; Max-Age=0; Path=/';
            for (let i = 1; i < hostParts.length; i += 1) {
              document.cookie = key + '=; Max-Age=0; Path=/; Domain=' + hostParts.slice(i).join('.');
            }
          }
        } catch { /* 沙箱禁用 cookie 时跳过 */ }
      }
    }
    /**
     * @param {Storage} target
     * @param {string} key
     */
    const scopeKey = (target, key) => (target === nativeLocal && isolatedKeys.has(String(key)) ? prefix + String(key) : String(key));
    Storage.prototype.getItem = function getItem(/** @type {string} */ key) { return origGet.call(this, scopeKey(this, key)); };
    Storage.prototype.setItem = function setItem(/** @type {string} */ key, /** @type {string} */ val) { return origSet.call(this, scopeKey(this, key), val); };
    Storage.prototype.removeItem = function removeItem(/** @type {string} */ key) { return origRemove.call(this, scopeKey(this, key)); };
  } catch { /* 沙箱或禁用存储时跳过 */ }
}

/**
 * @param {{
 *   script: import('./bridge-env.d.ts').BridgeEnv['script'],
 *   state: import('./bridge-env.d.ts').BridgeState,
 *   virtualScrollbar: { sync: () => void, remove: () => void },
 *   rewriteAllDomCssNodes: () => void,
 * }} ctx
 */
export function createSafeAreaDomController({ script, state, virtualScrollbar, rewriteAllDomCssNodes }) {
  let hydrationManaged = false;
  let postHydrationReady = false;
  const canMountAuxiliaryDom = () => !hydrationManaged || postHydrationReady;

  function ensureSafeStyleTag() {
    if (state.isPc) return;
    const cssText = `:root{--miyoo-safe-top:${state.currentSafeArea.top}px;--miyoo-safe-right:${state.currentSafeArea.right}px;--miyoo-safe-bottom:${state.currentSafeArea.bottom}px;--miyoo-safe-left:${state.currentSafeArea.left}px;}`;
    const existing = document.getElementById?.('miyoo-safe-style');
    if (existing) {
      existing.textContent = cssText;
      return;
    }
    if (!canMountAuxiliaryDom()) return;
    const styleEl = document.createElement?.('style');
    if (!styleEl) return;
    styleEl.id = 'miyoo-safe-style';
    if (script?.dataset?.miyooStyleNonce) styleEl.setAttribute?.('nonce', script.dataset.miyooStyleNonce);
    styleEl.textContent = cssText;
    (document.head || document.documentElement)?.appendChild?.(styleEl);
  }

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
      virtualScrollbar.remove();
      return;
    }
    state.currentSafeArea = normalizeSafeArea(area);
    for (const edge of /** @type {const} */ (['top', 'right', 'bottom', 'left'])) {
      root.style?.setProperty?.('--miyoo-safe-' + edge, state.currentSafeArea[edge] + 'px');
    }
    ensureSafeStyleTag();
    syncSafeAreaAdaptStyle(state, script);
    try { window.__MIYOO_SAFE_AREA__ = Object.freeze({ ...state.currentSafeArea }); } catch { /* 只读属性场景跳过 */ }
    if (script?.dataset) {
      if (state.safeAreaMode === 'inset' || state.safeAreaMode === 'cover') script.dataset.miyooSafeAreaMode = state.safeAreaMode;
      script.dataset.miyooSafeArea = JSON.stringify(state.currentSafeArea);
    }
    if (canMountAuxiliaryDom()) virtualScrollbar.sync();
  }

  /** @param {boolean} [managed] */
  function setHydrationManaged(managed = true) {
    hydrationManaged = Boolean(managed);
    if (hydrationManaged && !postHydrationReady) virtualScrollbar.remove();
  }

  function activatePostHydrationDom() {
    postHydrationReady = true;
    if (state.isPc) {
      virtualScrollbar.remove();
      return;
    }
    ensureSafeStyleTag();
    syncSafeAreaAdaptStyle(state, script);
    virtualScrollbar.sync();
    rewriteAllDomCssNodes();
  }

  return {
    canMountAuxiliaryDom,
    applySafeArea,
    setHydrationManaged,
    activatePostHydrationDom,
  };
}

/**
 * @param {{
 *   env: Pick<import('./bridge-env.d.ts').BridgeEnv, 'appendRawParam' | 'paramName'>,
 *   state: import('./bridge-env.d.ts').BridgeState,
 *   container: any,
 *   isAppContainer: boolean,
 *   fullscreenParam: string,
 *   fullscreenValue: string,
 *   getContainerValues: () => Record<string, any>,
 * }} ctx
 */
export function createContainerTemplateSync({
  env, state, container, isAppContainer, fullscreenParam, fullscreenValue, getContainerValues,
}) {
  const { appendRawParam, paramName } = env;
  const seededQueryValues = new Map();

  /**
   * @param {any} value
   * @returns {any}
   */
  function fillTemplate(value) {
    if (typeof value === 'string') {
      const whole = /^\$\{(\w+)\}$/.exec(value);
      if (whole) return getContainerValues()[whole[1]] ?? '';
      return value.replace(/\$\{(\w+)\}/g, (_, key) => String(getContainerValues()[key] ?? ''));
    }
    if (Array.isArray(value)) return value.map(fillTemplate);
    if (value && typeof value === 'object') {
      return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, fillTemplate(item)]));
    }
    return value;
  }

  function seedContainerStorage() {
    if (state.isPc || !container?.storage || typeof container.storage !== 'object') return;
    for (const [key, template] of Object.entries(container.storage)) {
      try {
        const value = fillTemplate(template);
        window.localStorage.setItem(key, typeof value === 'string' ? value : JSON.stringify(value));
      } catch { /* 沙箱或禁用存储时跳过 */ }
    }
  }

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
    if (!isAppContainer || state.isPc) return;
    try {
      let nextSearch = location.search || '';
      let changed = false;
      const entries = Object.entries(container?.query && typeof container.query === 'object' ? container.query : {});
      if (fullscreenParam) entries.push([fullscreenParam, fullscreenValue]);
      for (const [key, template] of entries) {
        const value = String(fillTemplate(template));
        if (value === '') continue;
        if (readRawParam(nextSearch, key) === null && (!refresh || !seededQueryValues.has(key))) {
          nextSearch = appendRawParam(nextSearch, key, value);
          seededQueryValues.set(key, value);
          changed = true;
        } else if (
          refresh
          && seededQueryValues.has(key)
          && seededQueryValues.get(key) !== value
          && readRawParam(nextSearch, key) === seededQueryValues.get(key)
        ) {
          const parts = (nextSearch ? nextSearch.slice(1).split('&') : []).map(part =>
            (paramName(part) === key ? encodeURIComponent(key) + '=' + encodeURIComponent(value) : part));
          nextSearch = parts.length ? '?' + parts.join('&') : '';
          seededQueryValues.set(key, value);
          changed = true;
        }
      }
      if (changed) history.replaceState(history.state, '', location.pathname + nextSearch + location.hash);
    } catch { /* 无法改写地址时保持原样 */ }
  }

  return { fillTemplate, seedContainerStorage, syncContainerQuery };
}
