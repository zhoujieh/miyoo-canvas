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
import {
  createContainerTemplateSync,
  createSafeAreaDomController,
  initSafeAreaModeFromScript,
  installScopedLocalStorage,
} from './container-safe-area.js';
import { createSafeAreaCssController, normalizeSafeArea, scanQuoted } from './safe-area-css.js';
import { createSafeAreaWaiter } from './safe-area-wait.js';
import { createStatusSampler, isElementNode } from './status-sampler.js';
import { createVirtualScrollbarController } from './virtual-scrollbar.js';

export { normalizeSafeArea };

/** @param {unknown} value */
function isValidBridgeUrl(value) {
  if (typeof value !== 'string' || value.length === 0 || value.length > 2048 || /[\s\p{Cc}\\]/u.test(value)) return false;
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
 * @param {unknown} pathExpr
 */
function pickSafePath(data, pathExpr) {
  if (typeof pathExpr !== 'string' || !pathExpr) return undefined;
  let node = data;
  for (const seg of pathExpr.split('.')) {
    if (!seg || isForbiddenPrototypeKey(seg) || !node || typeof node !== 'object' || !Object.hasOwn(node, seg)) return undefined;
    node = node[seg];
  }
  return node;
}

/**
 * @param {unknown} template
 * @param {any} data
 * @param {{ encodeValues?: boolean }} [options]
 */
function interpolateNativeTemplate(template, data, { encodeValues = false } = {}) {
  if (typeof template !== 'string') return '';
  return template.replace(/\$\{([A-Za-z0-9_.-]+)\}/g, (_, expr) => {
    const value = pickSafePath(data, expr);
    if (value === undefined || value === null) return '';
    const str = typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean' ? String(value) : '';
    return encodeValues ? encodeURIComponent(str) : str;
  });
}

/**
 * @param {any} spec
 * @param {any} data
 * @param {unknown} defaultClientType
 */
function extractOpenNativePayload(spec, data, defaultClientType) {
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
  const targetBoardId = typeof spec?.targetBoardId === 'string' && spec.targetBoardId.trim() ? spec.targetBoardId.trim().slice(0, 128) : '';
  const targetTitle = typeof spec?.targetTitle === 'string' && spec.targetTitle.trim() ? spec.targetTitle.trim().slice(0, 128) : '';
  if (!route && !scheme && !targetBoardId && !targetTitle) return null;
  const rawPlatform = typeof spec?.platform === 'string' && spec.platform.trim()
    ? spec.platform.trim().toLowerCase()
    : (typeof defaultClientType === 'string' ? defaultClientType.trim().toLowerCase() : '');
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
}

/**
 * @param {any} data
 * @param {string | undefined} pathExpr
 */
const pickPath = (data, pathExpr) => String(pathExpr || 'id').split('.').reduce(
  (node, key) => (node && typeof node === 'object' ? node[key] : undefined),
  data,
);

/**
 * @param {any} spec
 * @param {any} data
 * @param {any} ctx
 */
function executeNativeAction(spec, data, ctx) {
  const { state, getClientType, presentationOf, performLayerBack, classifyStackNavigation, signal, traceNative } = ctx;
  const action = spec?.action;
  if (action === 'back') {
    try { performLayerBack?.(); } catch { /* 忽略 */ }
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
        signal(BRIDGE_PAGE_TYPES.PUSH_PAGE, {
          url: classified.url,
          presentation: spec.presentation === 'present' ? 'present' : presentationOf(classified.url),
        });
        return true;
      }
    }
    location.href = target;
    return true;
  }
  if (action === 'openNative') {
    const payload = extractOpenNativePayload(spec, data, getClientType());
    const traceLabel = (payload?.targetTitle || payload?.label || payload?.route || payload?.scheme || spec?.label || spec?.route || spec?.scheme || 'openNative');
    if (!payload) { traceNative('openNative', traceLabel, false); return false; }
    signal(BRIDGE_PAGE_TYPES.OPEN_NATIVE, payload);
    traceNative('openNative', traceLabel, true);
    return true;
  }
  return action === 'none';
}

/**
 * @param {any} config
 * @param {any} helpers
 */
function mountAppBridgeGlobal(config, { runNativeAction, fillTemplate, traceNative }) {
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
  const fire = () => { try { document.dispatchEvent(new Event(ready)); } catch { /* 忽略 */ } };
  if (ready) {
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', fire, { once: true });
    else fire();
  }
}

/** @param {any} ctx */
function createNativeBridgeController(ctx) {
  const {
    state, activeInitialContainer, container, isAppContainer, getClientType,
    fillTemplate, syncContainerQuery, seedContainerStorage, presentationOf,
    performLayerBack, classifyStackNavigation, signal,
  } = ctx;

  const nativeCalls = new Map();
  let nativeFlushQueued = false;
  function flushNativeCalls() {
    if (state.binding && nativeCalls.size) {
      signal(BRIDGE_PAGE_TYPES.NATIVE_CALLS, { calls: [...nativeCalls.values()].slice(0, 24) });
    }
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
      try { console.warn('[MiYoo] 未模拟的原生方法 ' + channelName + ' ' + entry.name); } catch { /* 忽略 */ }
    }
    if ((isNew || handledChanged) && !nativeFlushQueued) {
      nativeFlushQueued = true;
      Promise.resolve().then(() => { nativeFlushQueued = false; flushNativeCalls(); });
    }
  }

  /**
   * @param {any} spec
   * @param {any} data
   */
  const runNativeAction = (spec, data) => executeNativeAction(spec, data, {
    state, getClientType, presentationOf, performLayerBack, classifyStackNavigation, signal, traceNative,
  });

  const syncLegacyBridge = createLegacyBridgeSync({
    isAppContainer, container, getClientType, runNativeAction, traceNative,
  });

  function installContainer() {
    if (!activeInitialContainer) return;
    if (typeof activeInitialContainer.userAgentAppend === 'string' && activeInitialContainer.userAgentAppend) {
      try {
        const original = navigator.userAgent;
        Object.defineProperty(navigator, 'userAgent', { configurable: true, get: () => original + activeInitialContainer.userAgentAppend });
      } catch { /* 运行环境不允许覆盖时跳过 */ }
    }
    if (activeInitialContainer.kind !== 'app') return;
    syncContainerQuery(false);
    seedContainerStorage();
    const config = activeInitialContainer.bridge;
    if (!config || typeof config !== 'object') return;
    syncLegacyBridge();
    mountAppBridgeGlobal(config, { runNativeAction, fillTemplate, traceNative });
  }

  return { flushNativeCalls, syncLegacyBridge, installContainer };
}

/**
 * @param {any} data
 * @param {any} ctx
 */
function applySafeAreaPayloadToContainer(data, ctx) {
  const {
    state, box, container, isAppContainer, rewriteEnabled, domCtrl, tplSync, nativeCtrl,
    installCssomHooks, rewriteAllDomCssNodes, applyNavigationSafeAreaUpdate,
    syncNestedSafeArea, safeAreaWaiter, markSnapshotDirty,
  } = ctx;
  const nextIsPc = data.isPc ?? state.isPc;
  const nextMode = data.safeAreaMode === 'inset' || data.safeAreaMode === 'cover' ? data.safeAreaMode : state.safeAreaMode;
  if (typeof data.safeAreaAdaptCss === 'string') state.safeAreaAdaptCss = data.safeAreaAdaptCss;
  const isInset = !nextIsPc && nextMode === 'inset';
  if (nextIsPc || isInset) box.deviceSafeArea = { top: 0, right: 0, bottom: 0, left: 0 };
  else if (data.deviceSafeArea || data.safeArea || data.top !== undefined) {
    box.deviceSafeArea = normalizeSafeArea(data.deviceSafeArea ?? data.safeArea ?? data);
  }
  domCtrl.applySafeArea(isInset ? { top: 0, right: 0, bottom: 0, left: 0 } : (isAppContainer ? box.deviceSafeArea : (data.safeArea ?? data)), nextIsPc, nextMode);
  if (!state.isPc && rewriteEnabled) {
    installCssomHooks();
    if (domCtrl.canMountAuxiliaryDom()) rewriteAllDomCssNodes();
  }
  if (typeof data.themeParam === 'string') state.themeParam = data.themeParam;
  applyNavigationSafeAreaUpdate?.(data);
  if (nextIsPc) {
    const nextVars = { ...box.containerVars };
    delete nextVars.clientType;
    if (typeof data.version === 'string' && data.version) { nextVars.version = data.version; state.version = data.version; }
    box.containerVars = nextVars;
    state.clientType = '';
  } else {
    const fallbackClient = typeof container?.vars?.clientType === 'string' ? container.vars.clientType : '';
    const resolvedClient = typeof data.clientType === 'string' && data.clientType ? data.clientType : (box.containerVars.clientType || fallbackClient);
    box.containerVars = {
      ...box.containerVars,
      ...(resolvedClient && { clientType: resolvedClient }),
      ...(typeof data.version === 'string' && data.version && { version: data.version }),
    };
    if (resolvedClient) state.clientType = resolvedClient;
    if (typeof data.version === 'string' && data.version) state.version = data.version;
  }
  if (isAppContainer) {
    tplSync.syncContainerQuery(true);
    tplSync.seedContainerStorage();
    nativeCtrl.syncLegacyBridge();
  }
  if (typeof data.theme === 'string') state.boardTheme = data.theme === 'dark' ? 'dark' : 'light';
  syncNestedSafeArea?.();
  const nextSig = JSON.stringify({
    isPc: state.isPc,
    safeAreaMode: state.safeAreaMode ?? null,
    safeArea: state.currentSafeArea,
    deviceSafeArea: box.deviceSafeArea,
    safeAreaAdaptCss: state.safeAreaAdaptCss || '',
  });
  const changed = Boolean(box.lastSafeAreaSig && box.lastSafeAreaSig !== nextSig);
  box.lastSafeAreaSig = nextSig;
  safeAreaWaiter.notify();
  if (changed) markSnapshotDirty?.('safe-area');
  if (typeof CustomEvent === 'function') window.dispatchEvent?.(new CustomEvent('miyoo:safe-area', { detail: { ...state.currentSafeArea } }));
}

/**
 * @param {import('./bridge-env.d.ts').BridgeEnv} env
 * @param {import('./bridge-env.d.ts').BridgeState} state
 * @param {Record<string, any>} [deps]
 */
export function createContainerModule(env, state, deps = {}) {
  const { script, boardId, miyooOverlaySelector, rewriteEnabled, later, unlater } = env;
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
    detectViewportFit, rewriteDomCssNode, queueRewriteDomCssNode, rewriteAllDomCssNodes, installCssomHooks,
  } = createSafeAreaCssController(env, state);

  /** @type {any} */
  let container = null;
  try {
    const raw = script?.dataset.miyooContainer && JSON.parse(script.dataset.miyooContainer);
    if (raw && typeof raw === 'object' && !Array.isArray(raw)) container = raw;
  } catch { /* 忽略格式异常的容器配置 */ }
  const activeInitialContainer = !state.isPc ? container : null;
  state.containerBound = Boolean(activeInitialContainer);
  /** @type {{ deviceSafeArea: import('./bridge-env.d.ts').BridgeSafeArea, containerVars: Record<string, any>, lastSafeAreaSig: string }} */
  const box = {
    deviceSafeArea: { ...state.currentSafeArea },
    containerVars: { ...(activeInitialContainer?.vars && typeof activeInitialContainer.vars === 'object' ? activeInitialContainer.vars : {}) },
    lastSafeAreaSig: '',
  };
  if (!state.isPc && typeof box.containerVars.clientType === 'string' && box.containerVars.clientType) state.clientType = box.containerVars.clientType;
  if (typeof box.containerVars.version === 'string' && box.containerVars.version) state.version = box.containerVars.version;
  const fullscreenParam = typeof container?.fullscreen?.param === 'string' ? container.fullscreen.param : '';
  const fullscreenValue = container?.fullscreen?.value != null ? String(container.fullscreen.value) : '1';
  const isAppContainer = container?.kind === 'app';

  initSafeAreaModeFromScript(script, state, { detectViewportFit, isAppContainer, fullscreenParam });
  const domCtrl = createSafeAreaDomController({ script, state, virtualScrollbar, rewriteAllDomCssNodes });
  if (!state.isPc) domCtrl.applySafeArea(state.currentSafeArea, false, state.safeAreaMode);

  const getContainerValues = () => ({
    top: box.deviceSafeArea.top,
    right: box.deviceSafeArea.right,
    bottom: box.deviceSafeArea.bottom,
    left: box.deviceSafeArea.left,
    ...box.containerVars,
  });
  /** @type {Set<string>} */
  const isolatedKeys = new Set();
  try {
    const rawIsolate = script?.dataset.miyooStorageIsolate && JSON.parse(script.dataset.miyooStorageIsolate);
    if (Array.isArray(rawIsolate)) {
      for (const k of rawIsolate) if (typeof k === 'string' && k) isolatedKeys.add(k);
    }
  } catch { /* 忽略格式异常的隔离键列表 */ }
  if (isAppContainer) {
    if (container?.storage && typeof container.storage === 'object') {
      for (const k of Object.keys(container.storage)) if (k) isolatedKeys.add(k);
    }
    if (container?.query && typeof container.query === 'object') {
      for (const k of Object.keys(container.query)) if (k) isolatedKeys.add(k);
    }
    if (fullscreenParam) isolatedKeys.add(fullscreenParam);
  }
  const storageScopeId = isAppContainer ? (boardId || '') : (isolatedKeys.size ? 'browser:' + (boardId || 'page') : '');
  installScopedLocalStorage(isolatedKeys, storageScopeId, { clearUnscoped: !isAppContainer });

  const tplSync = createContainerTemplateSync({
    env, state, container, isAppContainer, fullscreenParam, fullscreenValue, getContainerValues,
  });

  const presentParam = typeof container?.presentation?.param === 'string' ? container.presentation.param : '';
  /** @param {string} rawUrl */
  const presentationOf = rawUrl => {
    if (!presentParam) return 'push';
    try { return new URL(rawUrl, location.href).searchParams.get(presentParam) ? 'present' : 'push'; } catch { return 'push'; }
  };

  const nativeCtrl = createNativeBridgeController({
    state, activeInitialContainer, container, isAppContainer,
    getClientType: () => box.containerVars.clientType,
    fillTemplate: tplSync.fillTemplate, syncContainerQuery: tplSync.syncContainerQuery,
    seedContainerStorage: tplSync.seedContainerStorage, presentationOf,
    performLayerBack, classifyStackNavigation, signal,
  });
  nativeCtrl.installContainer();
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
    later, unlater,
  }, now);

  /** @param {any} data */
  const applyContainerSafeAreaUpdate = data => applySafeAreaPayloadToContainer(data, {
    state, box, container, isAppContainer, rewriteEnabled, domCtrl, tplSync, nativeCtrl,
    installCssomHooks, rewriteAllDomCssNodes, applyNavigationSafeAreaUpdate,
    syncNestedSafeArea, safeAreaWaiter, markSnapshotDirty,
  });

  return {
    applySafeArea: domCtrl.applySafeArea,
    detectViewportFit,
    presentationOf,
    flushNativeCalls: nativeCtrl.flushNativeCalls,
    rewriteDomCssNode,
    queueRewriteDomCssNode,
    rewriteAllDomCssNodes,
    setHydrationManaged: domCtrl.setHydrationManaged,
    activatePostHydrationDom: domCtrl.activatePostHydrationDom,
    isElementNode,
    scheduleStatusSample: statusSampler.scheduleStatusSample,
    notifyScrollActivity: statusSampler.notifyScrollActivity,
    waitForSafeArea: safeAreaWaiter.wait,
    applyContainerSafeAreaUpdate,
  };
}
