import { BRIDGE_CHANNEL } from '@miyoo/schema/bridge-messages';
import { sanitizeAnchorRoute } from '@miyoo/schema/element-anchor';
import { installAnchorReplayModule } from './anchor-replay.js';
import { installAnchorsModule } from './anchors.js';
import { installContainerModule, normalizeSafeArea } from './container.js';
import { installLoginMonitor } from './login-monitor.js';
import { installMeasureModule } from './measure.js';
import { installMessagingModule } from './messaging.js';
import { installNavigationModule } from './navigation.js';
import { installNestedModule } from './nested.js';
import { installPhishingHint } from './phishing-hint.js';
import { installSelectionModule } from './selection.js';
import { installSnapshotModule } from './snapshot.js';
import { installStylesModule } from './styles.js';

function installBridge(entry) {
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
  installPhishingHint(document, script?.dataset?.miyooPhishingMode);
  const canvasOrigin = parentBridgeOrigin() ?? script?.dataset.miyooCanvasOrigin;
  if (!canvasOrigin || window.parent === window || document.documentElement.hasAttribute('data-miyoo-bridge')) return;
  document.documentElement.setAttribute('data-miyoo-bridge', '');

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

  let currentSafeArea = { top: 0, right: 0, bottom: 0, left: 0 };
  try {
    const initial = script?.dataset.miyooSafeArea && JSON.parse(script.dataset.miyooSafeArea);
    if (initial && typeof initial === 'object') currentSafeArea = normalizeSafeArea(initial);
  } catch { /* 忽略格式异常的初始安全区。 */ }

  const later = (fn, ms) => (typeof setTimeout === 'function' ? setTimeout(fn, ms) : 0);
  const unlater = id => { if (id && typeof clearTimeout === 'function') clearTimeout(id); };
  const cleanURL = () => location.pathname + location.search + location.hash;
  const wait = ms => new Promise(r => setTimeout(r, ms));
  const block = event => { if (event.cancelable) event.preventDefault(); event.stopImmediatePropagation(); };

  let loadError = null;
  try {
    const rawLoadError = script?.dataset.miyooLoadError && JSON.parse(script.dataset.miyooLoadError);
    if (rawLoadError && typeof rawLoadError === 'object' && !Array.isArray(rawLoadError)) loadError = rawLoadError;
  } catch { /* 忽略格式异常的错误元数据。 */ }

  const ctx = {
    script,
    bridgeURL,
    parentBridgeOrigin,
    canvasOrigin,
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
    isPc: script?.dataset.miyooPc === 'true',
    rewriteEnabled: script?.dataset.miyooSafeAreaRewrite !== 'false',
    currentSafeArea,
    boardTheme: 'light',
    binding: undefined,
    publishedState: undefined,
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
    accentBlue: '#009bff',
    activeNested: undefined,
    pointerOwner: null,
    notes: [],
    stackEnabled: false,
    stackDeclared: false,
    hasStackParent: false,
    probingNavigation: false,
    navProbe: null,
    themeParam: script?.dataset?.miyooThemeParam || '',
    appendRawParam,
    paramName,
    later,
    unlater,
    cleanURL,
    wait,
    block,
  };

  installContainerModule(ctx);
  installStylesModule(ctx);
  installMeasureModule(ctx);
  installSnapshotModule(ctx);
  installNestedModule(ctx);
  installAnchorReplayModule(ctx);
  installAnchorsModule(ctx);
  installSelectionModule(ctx);
  installNavigationModule(ctx);
  installLoginMonitor(ctx);
  installMessagingModule(ctx);

  if (typeof globalThis !== 'undefined' && script?.dataset?.miyooTestHooks === 'true') {
    globalThis.__miyooClassifyStackNavigation = ctx.classifyStackNavigation;
    globalThis.__miyooValidateExpandTarget = ctx.validateSafeSameOriginTarget;
    globalThis.__miyooIsExpandableElement = ctx.isExpandableElement;
  }
}

installBridge();
