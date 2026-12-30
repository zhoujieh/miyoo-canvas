// @ts-check
import { BRIDGE_CHANNEL } from '@miyoo/schema/bridge-messages';
import { sanitizeAnchorRoute } from '@miyoo/schema/element-anchor';
import { createAnchorReplayModule } from './anchor-replay.js';
import { createAnchorsModule } from './anchors.js';
import { createContainerModule, normalizeSafeArea } from './container.js';
import { createLoginMonitor } from './login-monitor.js';
import { createMeasureModule } from './measure.js';
import { createMessagingModule } from './messaging.js';
import { createNavigationModule } from './navigation.js';
import { createNestedModule } from './nested.js';
import { installPhishingHint } from './phishing-hint.js';
import { createSelectionModule } from './selection.js';
import { createSnapshotModule } from './snapshot.js';
import { createStylesModule } from './styles.js';

/**
 * @param {import('./bridge-env.d.ts').BridgeEnv} env
 * @param {import('./bridge-env.d.ts').BridgeState} state
 * @param {any} hooks
 */
function createLazyEditTools(env, state, hooks) {
  const { find, getSelection, getAnchors, getNestedFrames, nestedPost } = hooks;
  /** @type {ReturnType<typeof createStylesModule> | null} */
  let stylesInst = null;
  /** @type {ReturnType<typeof createMeasureModule> | null} */
  let measureInst = null;

  const peekStyles = () => stylesInst;
  const peekMeasure = () => measureInst;
  const getStyles = () => {
    stylesInst ??= createStylesModule(env, {
      find,
      describe: (/** @type {any} */ el, /** @type {any} */ sel, /** @type {any} */ includeTokens) =>
        getSelection()?.describe(el, sel, includeTokens) ?? null,
      renderOverlay: () => getSelection()?.renderOverlay(),
      getNestedFrames,
      nestedPost,
    });
    return stylesInst;
  };
  const getMeasure = () => {
    measureInst ??= createMeasureModule(env, state, {
      find,
      visible: (/** @type {any} */ el) => getAnchors()?.visible(el) ?? false,
    });
    return measureInst;
  };
  const renderMeasurement = () => {
    if ((state.canvasTool === 'edit' || state.locatingElement) && state.editTarget) {
      getMeasure().renderMeasurement();
    } else {
      measureInst?.renderMeasurement();
    }
  };
  return { peekStyles, peekMeasure, getStyles, getMeasure, renderMeasurement };
}

/**
 * @param {import('./bridge-env.d.ts').BridgeEnv} env
 * @param {import('./bridge-env.d.ts').BridgeState} state
 * @param {any} hooks
 */
function wireAnchorAndSelectionModules(env, state, hooks) {
  const {
    signal, find, updatePage, scheduleAnchors, getNestedFrames, nestedPost,
    getNested, getNavigation, container, lazyTools,
  } = hooks;
  /** @type {ReturnType<typeof createAnchorsModule> | null} */
  let anchors = null;

  const anchorReplay = createAnchorReplayModule(env, state, {
    signal,
    find,
    visible: (/** @type {any} */ el) => anchors?.visible(el) ?? false,
    point: (/** @type {any} */ el, /** @type {any} */ anchor) => anchors?.point(el, anchor) ?? null,
    isUnsafeReplayTarget: (/** @type {any} */ el) => anchors?.isUnsafeReplayTarget(el) ?? false,
    scheduleAnchors,
    presentationOf: (/** @type {string} */ url) => container.presentationOf(url),
    classifyStackNavigation: (/** @type {any} */ rawHref, /** @type {any} */ targetAttr, /** @type {any} */ options) =>
      getNavigation()?.classifyStackNavigation(rawHref, targetAttr, options),
    updatePage,
    getNestedFrames,
    nestedRequest: (/** @type {any} */ record, /** @type {string} */ cmd, /** @type {any} */ payload) =>
      getNested()?.nestedRequest(record, cmd, payload),
  });

  anchors = createAnchorsModule(env, state, {
    signal,
    find,
    getNestedFrames,
    nestedDocument: (/** @type {any} */ record) => getNested()?.nestedDocument(record) ?? null,
    nestedNotes: (/** @type {any} */ record) => getNested()?.nestedNotes(record) ?? [],
    nestedPoint: (/** @type {any} */ record, /** @type {any} */ pt) => getNested()?.nestedPoint(record, pt) ?? null,
    nestedPost,
    pushTrailStep: (/** @type {any} */ step) => anchorReplay.pushTrailStep(step),
    recordRouteTransition: (/** @type {any} */ prev, /** @type {any} */ next, /** @type {any} */ meta) =>
      anchorReplay.recordRouteTransition(prev, next, meta),
    resolveByFingerprint: (/** @type {any} */ anchor, /** @type {any} */ opts) => anchorReplay.resolveByFingerprint(anchor, opts),
    restoreAnchorV2: (/** @type {any} */ payload) => anchorReplay.restoreAnchorV2(payload),
    scheduleAsyncCropCapture: (/** @type {any} */ el, /** @type {any} */ cb) => anchorReplay.scheduleAsyncCropCapture(el, cb),
  });

  const selection = createSelectionModule(env, state, {
    signal,
    clearSharedOutlines: () => lazyTools.peekStyles()?.clearSharedOutlines(),
    renderMeasurement: lazyTools.renderMeasurement,
    onEnterEditMode: () => { lazyTools.getStyles(); lazyTools.getMeasure(); },
    buildElementAnchorV2: (/** @type {any} */ el, /** @type {number} */ x, /** @type {number} */ y, /** @type {any} */ opts) =>
      anchors?.buildElementAnchorV2(el, x, y, opts),
    context: (/** @type {any} */ el, /** @type {number} */ x, /** @type {number} */ y, /** @type {any} */ opts) =>
      anchors?.context(el, x, y, opts),
    findMatchingLinkAnchor: (/** @type {any} */ target) => anchors?.findMatchingLinkAnchor(target) ?? null,
    scheduleAnchors,
    buildExpandableElementInfo: (/** @type {any} */ node, /** @type {any} */ sel, /** @type {any} */ computed) =>
      getNavigation()?.buildExpandableElementInfo(node, sel, computed) ?? null,
    resolveExpandableTarget: (/** @type {any} */ rawTarget, /** @type {any} */ opts) =>
      getNavigation()?.resolveExpandableTarget(rawTarget, opts) ?? null,
    getNestedFrames,
    nestedPost,
  });

  return { anchorReplay, anchors, selection };
}

/**
 * @param {import('./bridge-env.d.ts').BridgeEnv} env
 * @param {import('./bridge-env.d.ts').BridgeState} state
 */
export function createBridgeKernel(env, state) {
  /** @type {ReturnType<typeof createMessagingModule> | null} */
  let messaging = null;
  /** @type {ReturnType<typeof createSelectionModule> | null} */
  let selection = null;
  /** @type {ReturnType<typeof createNavigationModule> | null} */
  let navigation = null;
  /** @type {ReturnType<typeof createAnchorsModule> | null} */
  let anchors = null;
  /** @type {ReturnType<typeof createNestedModule> | null} */
  let nested = null;
  /** @type {ReturnType<typeof createSnapshotModule> | null} */
  let snapshot = null;

  /**
   * @param {string} type
   * @param {Record<string, unknown>} [detail]
   */
  const signal = (type, detail) => messaging?.signal(type, detail);
  const updatePage = () => messaging?.updatePage();
  /** @param {string} selector */
  const find = selector => selection?.find(selector) ?? null;
  /** @param {Element} element */
  const selectorOf = element => selection?.selectorOf(element) ?? '';
  /** @param {boolean} [force] */
  const scheduleAnchors = force => anchors?.scheduleAnchors(force);
  const getNestedFrames = () => nested?.nestedFrames ?? new Map();
  /**
   * @param {any} record
   * @param {string} cmd
   * @param {Record<string, unknown>} [payload]
   * @param {string} [id]
   */
  const nestedPost = (record, cmd, payload, id) => nested?.nestedPost(record, cmd, payload, id);

  const lazyTools = createLazyEditTools(env, state, {
    find, getSelection: () => selection, getAnchors: () => anchors, getNestedFrames, nestedPost,
  });
  const { peekStyles, peekMeasure, getStyles, getMeasure, renderMeasurement } = lazyTools;

  const container = createContainerModule(env, state, {
    signal,
    applyNavigationSafeAreaUpdate: (/** @type {any} */ data) => navigation?.applyNavigationSafeAreaUpdate(data),
    classifyStackNavigation: (/** @type {any} */ rawHref, /** @type {any} */ targetAttr, /** @type {any} */ options) =>
      navigation?.classifyStackNavigation(rawHref, targetAttr, options),
    performLayerBack: (/** @type {any} */ args) => navigation?.performLayerBack(args),
    markSnapshotDirty: (/** @type {string} */ reason) => snapshot?.markSnapshotDirty(reason),
    syncNestedSafeArea: () => nested?.syncNestedSafeArea(),
  });

  snapshot = createSnapshotModule(env, state, { signal, waitForSafeArea: () => container.waitForSafeArea() });

  nested = createNestedModule(env, state, {
    signal, find, selectorOf,
    pointerEnabled: () => Boolean(selection?.pointerEnabled()),
    clearCommentPointer: () => selection?.clearCommentPointer(),
    commentPointer: (/** @type {number} */ x, /** @type {number} */ y, /** @type {any} */ owner) =>
      selection?.commentPointer(x, y, owner),
    renderMeasurement,
    scheduleAnchors,
  });

  const wired = wireAnchorAndSelectionModules(env, state, {
    signal, find, updatePage, scheduleAnchors, getNestedFrames, nestedPost,
    getNested: () => nested, getNavigation: () => navigation, container, lazyTools,
  });
  const { anchorReplay } = wired;
  anchors = wired.anchors;
  selection = wired.selection;

  navigation = createNavigationModule(env, state, {
    signal, find, selectorOf,
    presentationOf: (/** @type {string} */ url) => container.presentationOf(url),
    updatePage,
    onScroll: () => container.notifyScrollActivity(),
  });

  const loginMonitor = createLoginMonitor(env, state);

  messaging = createMessagingModule(env, state, {
    container, getStyles, peekStyles, getMeasure, peekMeasure,
    snapshot, nested, anchorReplay, anchors, selection, navigation, loginMonitor,
  });

  return {
    env, state, container, getStyles, peekStyles, getMeasure, peekMeasure,
    snapshot, nested, anchorReplay, anchors, selection, navigation, loginMonitor, messaging,
  };
}

function parentBridgeOrigin() {
  try {
    const root = window.parent.document.documentElement;
    if (
      window.parent.origin === window.origin
      && window.origin !== 'null'
      && (root.hasAttribute('data-miyoo-loader') || root.hasAttribute('data-miyoo-bridge'))
    ) {
      return window.origin;
    }
  } catch { /* 跨源父页不能作为同源设计桥 */ }
  return null;
}

/**
 * @param {string} search
 * @param {string} name
 * @param {string} value
 */
function appendRawParam(search, name, value) {
  const pair = encodeURIComponent(name) + '=' + encodeURIComponent(value);
  return search ? search + '&' + pair : '?' + pair;
}

/** @param {string} part */
function paramName(part) {
  const key = part.split('=', 1)[0];
  try { return decodeURIComponent(key.replace(/\+/g, ' ')); } catch { return key; }
}

function stripInitialBoardParam() {
  const boardParam = '__miyoo_board';
  const searchParts = location.search ? location.search.slice(1).split('&') : [];
  const businessParts = searchParts.filter(part => paramName(part) !== boardParam);
  if (businessParts.length !== searchParts.length) {
    const cleanSearch = businessParts.length ? '?' + businessParts.join('&') : '';
    try {
      history.replaceState(history.state, '', location.pathname + cleanSearch + location.hash);
    } catch { /* 沙箱可能禁止改写地址 */ }
  }
}

/**
 * @param {HTMLScriptElement | null} script
 * @param {string} canvasOrigin
 */
function buildBridgeEnvAndState(script, canvasOrigin) {
  const bridgeURL = script?.dataset.miyooTrustedTypes === 'true' ? null : script?.src?.split('?')[0];
  let currentSafeArea = { top: 0, right: 0, bottom: 0, left: 0 };
  try {
    const initial = script?.dataset.miyooSafeArea && JSON.parse(script.dataset.miyooSafeArea);
    if (initial && typeof initial === 'object') currentSafeArea = normalizeSafeArea(initial);
  } catch { /* 忽略格式异常的初始安全区 */ }

  /** @type {Record<string, any> | null} */
  let loadError = null;
  try {
    const rawLoadError = script?.dataset.miyooLoadError && JSON.parse(script.dataset.miyooLoadError);
    if (rawLoadError && typeof rawLoadError === 'object' && !Array.isArray(rawLoadError)) loadError = rawLoadError;
  } catch { /* 忽略格式异常的错误元数据 */ }

  /**
   * @param {() => void} fn
   * @param {number} ms
   */
  const later = (fn, ms) => (typeof setTimeout === 'function' ? setTimeout(fn, ms) : 0);
  /** @param {any} id */
  const unlater = id => { if (id && typeof clearTimeout === 'function') clearTimeout(id); };
  const cleanURL = () => location.pathname + location.search + location.hash;
  /** @param {number} ms */
  const wait = ms => new Promise(/** @param {(value?: void) => void} r */ r => setTimeout(r, ms));
  /** @param {Event} event */
  const block = event => { if (event.cancelable) event.preventDefault(); event.stopImmediatePropagation(); };

  /** @type {import('./bridge-env.d.ts').BridgeEnv} */
  const env = Object.freeze({
    script,
    bridgeURL,
    parentBridgeOrigin,
    channel: BRIDGE_CHANNEL,
    miyooOverlaySelector: '[data-miyoo-overlay],[data-miyoo-vscroll]',
    sandboxed: window.origin === 'null',
    loadFailed: script?.dataset.miyooLoadFailed === 'true',
    loadError,
    boardId: script?.dataset.miyooBoard || '',
    serviceId: script?.dataset.miyooService || '',
    identityId: script?.dataset.miyooIdentity || '',
    mockId: script?.dataset.miyooMock || '',
    entryRoute: sanitizeAnchorRoute(cleanURL()),
    stackDepth: 0,
    rewriteEnabled: script?.dataset.miyooSafeAreaRewrite !== 'false',
    accentBlue: '#009bff',
    appendRawParam,
    paramName,
    later,
    unlater,
    cleanURL,
    wait,
    block,
  });

  /** @type {import('./bridge-env.d.ts').BridgeState} */
  const state = {
    canvasOrigin,
    currentSafeArea,
    safeAreaMode: undefined,
    safeAreaAdaptCss: '',
    isPc: script?.dataset.miyooPc === 'true',
    boardTheme: 'light',
    containerBound: false,
    hasReceivedSafeAreaUpdate: false,
    binding: undefined,
    publishedState: undefined,
    lastRoute: undefined,
    canvas: false,
    canvasInteractive: false,
    canvasTool: 'preview',
    canvasZoomShortcuts: false,
    editTarget: undefined,
    editHit: undefined,
    canvasHover: undefined,
    restoring: 0,
    locatingElement: false,
    mode: false,
    disclosureAction: 0,
    hostSpace: false,
    space: false,
    modifierPick: false,
    modifierPickPress: false,
    lastPointerClient: null,
    pendingEditTarget: null,
    pendingEnterEdit: false,
    canvasMetrics: { x: 0, y: 0, sx: 1, sy: 1, dpr: window.devicePixelRatio || 1 },
    suppressTouchClick: false,
    host: undefined,
    measurement: undefined,
    activeNested: undefined,
    pointerOwner: null,
    notes: [],
    trail: [],
    pendingClick: null,
    stackEnabled: false,
    stackDeclared: false,
    hasStackParent: false,
    probingNavigation: false,
    navProbe: null,
    lastRestoredStackPushUrl: null,
    themeParam: script?.dataset?.miyooThemeParam || '',
  };

  return { env, state };
}

/** @param {HTMLScriptElement | null} [entry] */
function installBridge(entry) {
  'use strict';
  if (typeof document === 'undefined' || typeof window === 'undefined') return;
  const script = /** @type {HTMLScriptElement | null} */ (
    entry ?? document.currentScript ?? (typeof miyooDeferredEntry === 'undefined' ? null : miyooDeferredEntry)
  );
  if (script?.hasAttribute?.('async') && document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', () => installBridge(script), { once: true });
    return;
  }
  installPhishingHint(document, script?.dataset?.miyooPhishingMode);
  const canvasOrigin = parentBridgeOrigin() ?? script?.dataset.miyooCanvasOrigin;
  if (!canvasOrigin || window.parent === window || document.documentElement.hasAttribute('data-miyoo-bridge')) return;
  document.documentElement.setAttribute('data-miyoo-bridge', '');
  stripInitialBoardParam();
  const { env, state } = buildBridgeEnvAndState(script, canvasOrigin);
  createBridgeKernel(env, state);
}

installBridge();
