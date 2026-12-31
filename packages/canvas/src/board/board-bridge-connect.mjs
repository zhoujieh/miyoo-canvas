// @ts-check
import { BRIDGE_CHANNEL, BRIDGE_COMMANDS, BRIDGE_HOST_TYPES, BRIDGE_INSPECTION_EVENTS, BRIDGE_PAGE_TYPES } from '@miyoo/schema/bridge-messages';
import { disposeQuietly } from '@miyoo/schema/errors';
import { isSnapshotDirtyReason } from '@miyoo/schema/snapshot-css';
import { safeRandomUUID } from '@miyoo/schema/uuid';
import { projectUrl } from '../canvas/project-path.mjs';
import { createContainerHandshakeGuard, createIframeReloader } from './container-handshake.mjs';
import { markPointerModality } from '../workspace/preferences.mjs';
import { createFrameAnchorController } from '../canvas/canvas-anchor-store.mjs';
import { attachContextMenuExpandableElement } from '../flow/expand-board-model.mjs';
import { sanitizeOpenNativeMessage } from './native-live-model.mjs';

/**
 * @typedef {import('@miyoo/schema/bridge-messages').BridgeCommand} BridgeCommand
 * @typedef {import('@miyoo/schema/bridge-messages').BridgeRpcMap} BridgeRpcMap
 * @typedef {import('@miyoo/schema/bridge-messages').BridgePageState} BridgePageState
 * @typedef {import('@miyoo/schema/bridge-messages').BridgeViewportFit} BridgeViewportFit
 * @typedef {ReturnType<typeof connect> & { pageOwner?: string }} BridgeFrameController
 */

const channel = BRIDGE_CHANNEL;
const CANVAS_ZOOM_MIN_FACTOR = 0.25;
const CANVAS_ZOOM_MAX_FACTOR = 4;

function sanitizeRgbColor(/** @type {any} */ value) {
  if (typeof value !== 'string') return null;
  const match = /^rgb\(\s*(\d{1,3})\s*,\s*(\d{1,3})\s*,\s*(\d{1,3})\s*\)$/.exec(value.trim());
  if (!match) return null;
  const r = Number(match[1]);
  const g = Number(match[2]);
  const b = Number(match[3]);
  if (r > 255 || g > 255 || b > 255) return null;
  return `rgb(${r}, ${g}, ${b})`;
}

export const defaultShellSnapshot = Object.freeze({ statusAppearance: null, native: Object.freeze([]) });

/**
 * 校验并归一化来自被代理画板的 canvas-zoom 消息，防止非有限数值污染相机状态。
 */
export function sanitizeCanvasZoomMessage(/** @type {any} */ data) {
  if (!data || typeof data !== 'object') return null;
  if (!Number.isFinite(data.x) || !Number.isFinite(data.y)) return null;
  const dx = Number.isFinite(data.dx) ? data.dx : 0;
  const dy = Number.isFinite(data.dy) ? data.dy : 0;
  if (data.factor !== undefined) {
    if (!Number.isFinite(data.factor) || data.factor <= 0) return null;
    const factor = Math.max(CANVAS_ZOOM_MIN_FACTOR, Math.min(CANVAS_ZOOM_MAX_FACTOR, data.factor));
    return { type: BRIDGE_PAGE_TYPES.CANVAS_ZOOM, x: data.x, y: data.y, factor, dx, dy };
  }
  if (!Number.isFinite(data.deltaY)) return null;
  const deltaMode = data.deltaMode === 1 || data.deltaMode === 2 ? data.deltaMode : 0;
  const pageHeight = Number.isFinite(data.pageHeight) && data.pageHeight > 0 ? data.pageHeight : 0;
  return { type: BRIDGE_PAGE_TYPES.CANVAS_ZOOM, x: data.x, y: data.y, deltaY: data.deltaY, deltaMode, pageHeight, dx, dy };
}

function sanitizeLoadError(/** @type {any} */ raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const pick = (/** @type {any} */ v, max = 240) => (typeof v === 'string' ? v.slice(0, max) : '');
  return {
    kind: raw.kind === 'upstream-down' ? 'upstream-down' : 'page-load-failed',
    code: pick(raw.code, 64),
    serviceId: pick(raw.serviceId, 128),
    target: pick(raw.target, 240),
    port: pick(raw.port, 16),
    route: pick(raw.route, 240),
    summary: pick(raw.summary, 240),
    statusCode: Number.isFinite(raw.statusCode) ? raw.statusCode : 502,
  };
}

function validState(/** @type {any} */ state, /** @type {any} */ sandboxed) {
  return state && state.sandboxed === sandboxed && typeof state.route === 'string' &&
    Number.isFinite(state.scrollX) && Number.isFinite(state.scrollY) &&
    Number.isFinite(state.viewport?.w) && state.viewport.w > 0 &&
    Number.isFinite(state.viewport?.h) && state.viewport.h > 0;
}

const linkAnchorStatuses = new Set(['resolved', 'not-found', 'hidden', 'offscreen']);
export function normalizeLinkAnchors(/** @type {any} */ raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const out = Object.create(null);
  for (const [id, entry] of Object.entries(raw)) {
    if (!entry || typeof entry !== 'object' || !linkAnchorStatuses.has(entry.status)) continue;
    const vp = entry.viewport;
    if (!vp || !(Number.isFinite(vp.w) && vp.w > 0 && Number.isFinite(vp.h) && vp.h > 0)) continue;
    const r = entry.rect;
    const validRect = entry.status === 'resolved' && r &&
      Number.isFinite(r.x) && Number.isFinite(r.y) &&
      Number.isFinite(r.w) && r.w > 0 && Number.isFinite(r.h) && r.h > 0;
    out[id] = {
      status: validRect ? 'resolved' : (entry.status === 'resolved' ? 'not-found' : entry.status),
      rect: validRect ? { x: r.x, y: r.y, w: r.w, h: r.h } : null,
      viewport: { w: vp.w, h: vp.h },
    };
  }
  return out;
}

export function connect(/** @type {any} */ iframe, /** @type {any} */ source, /** @type {any} */ boardId, /** @type {any} */ changed, /** @type {any} */ onStatus, /** @type {any} */ onLinkAnchors, /** @type {any} */ onStackEvent, /** @type {any} */ resume, /** @type {any} */ fallback, /** @type {any} */ options = {}) {
  const frameId = safeRandomUUID();
  const pending = new Map(), inspectionListeners = new Set(), contentListeners = new Set();
  const handshakeGuard = createContainerHandshakeGuard({ expectAppContainer: Boolean(options?.expectAppContainer) });
  const reloader = createIframeReloader(iframe, source.url);
  let contentRevision = 0;
  /** @type {any} */
  let binding;
  /** @type {any} */
  let probingBinding;
  /** @type {any} */
  let pendingHello = null;
  let loaded = false;
  let failed = false;
  /** @type {any} */
  let loadingNonce, hasLoader = false;
  let space = false;
  let canGoBack = false;
  let canGoForward = false;
  /** @type {any} */
  let state;
  /** @type {any} */
  let appliedTheme;
  let linkAnchors = {};
  const anchorCtrl = createFrameAnchorController({ onRecord: options?.onAnchorPoints });
  /** @type {any} */
  let statusAppearance = null;
  /** @type {any} */
  let shellSnapshot = defaultShellSnapshot;
  /** @type {any[]} */
  let nativeList = [];
  /** @type {any} */
  let desiredSafeArea = null;
  /** @type {any} */
  let desiredDeclaredMode = null;
  let desiredCoverSafeAreaAdaptCss = '';
  let appliedSafeAreaSig = '';
  /** @type {any} */
  let detectedViewportFit = null;
  const plane = iframe.closest('.canvas-plane');
  function setSpace(/** @type {any} */ active) {
    if (active || space) plane?.toggleAttribute('data-space-pan', active);
    space = active;
  }

  function updateShell(/** @type {any} */ nextAppearance) {
    if (JSON.stringify(statusAppearance) === JSON.stringify(nextAppearance)) return false;
    statusAppearance = nextAppearance;
    shellSnapshot = { statusAppearance, native: nativeList };
    return true;
  }

  function send(/** @type {any} */ data) {
    iframe.contentWindow.postMessage({ channel, frameId, token: binding.token, ...data }, binding.target);
  }

  function reset() {
    const hadLinks = Object.keys(linkAnchors).length > 0;
    binding = undefined;
    probingBinding = undefined;
    pendingHello = null;
    state = undefined;
    contentRevision = 0;
    canGoBack = false;
    canGoForward = false;
    appliedTheme = undefined;
    appliedSafeAreaSig = '';
    detectedViewportFit = null;
    anchorCtrl.reset();
    linkAnchors = {};
    updateShell(null);
    setSpace(false);
    for (const request of pending.values()) {
      clearTimeout(request.timer);
      request.reject(new Error('页面桥已断开'));
    }
    pending.clear(); if (hadLinks) onLinkAnchors?.();
  }

  function invalidate(notifyLoading = true) {
    reset();
    iframe.dataset.miyooBridge = source.bridgeOrigin ? 'waiting' : 'disabled';
    if (notifyLoading) onStatus('loading');
    changed();
  }

  /** @template {keyof BridgeRpcMap} K @param {K} cmd @param {BridgeRpcMap[K]['request']} [payload] @param {number} [timeoutMs] @returns {Promise<BridgeRpcMap[K]['response']>} */
  function sendRequest(cmd, payload, timeoutMs = (cmd === BRIDGE_COMMANDS.FOCUS_ANCHOR || cmd === BRIDGE_COMMANDS.RESTORE_ANCHOR_V2) ? 16000 : 1500) {
    const id = safeRandomUUID();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error('页面桥响应超时'));
      }, timeoutMs);
      pending.set(id, { resolve, reject, timer });
      send({ type: BRIDGE_HOST_TYPES.REQUEST, id, cmd, payload });
    });
  }

  function acceptHello(/** @type {any} */ { origin, sandboxed, containerBound, viewportFit }) {
    if (binding && binding !== probingBinding) return;
    const verdict = handshakeGuard.onHello(containerBound, { sandboxed });
    if (verdict.ignored) return;
    if (verdict.degraded) {
      iframe.dataset.miyooContainerDegraded = 'true';
      if (verdict.shouldRetry) { handshakeGuard.scheduleRetry(() => api.reload()); changed(); return; }
    } else delete iframe.dataset.miyooContainerDegraded;
    if (binding && binding === probingBinding) { probingBinding = undefined; invalidate(false); }
    const normalizedFit = viewportFit === 'cover' || viewportFit === 'contain' || viewportFit === 'auto' ? viewportFit : null;
    const fitChanged = normalizedFit !== null && normalizedFit !== detectedViewportFit;
    if (normalizedFit !== null) detectedViewportFit = normalizedFit;
    binding = { token: safeRandomUUID(), origin, target: sandboxed ? '*' : source.bridgeOrigin };
    // 首帧握手直接随 INIT 携带目标安全区，确保子页在重写 CSS 并等待两帧落稳后再上报 STATE 揭开快照，杜绝 0px->真实高度跳变。
    let initSafeArea = desiredSafeArea;
    if (
      normalizedFit === 'cover'
      && desiredDeclaredMode === 'auto'
      && desiredSafeArea
      && !desiredSafeArea.isPc
      && desiredSafeArea.safeAreaMode === 'inset'
      && desiredSafeArea.deviceSafeArea
    ) {
      initSafeArea = {
        ...desiredSafeArea,
        safeAreaMode: 'cover',
        safeArea: { ...desiredSafeArea.deviceSafeArea },
        ...(desiredCoverSafeAreaAdaptCss ? { safeAreaAdaptCss: desiredCoverSafeAreaAdaptCss } : {}),
      };
    }
    if (initSafeArea) appliedSafeAreaSig = JSON.stringify(initSafeArea);
    send({ type: BRIDGE_HOST_TYPES.INIT, ...(initSafeArea ? { initialSafeArea: initSafeArea } : {}) });
    if (fitChanged) changed();
  }

  function onLoad() {
    if (reloader.consumeBlankLoad()) return;
    // 非 HTML 错误页没有代理加载器，不会再有可验证的状态消息。
    if (resume && !hasLoader) { fallback(); return; }
    loaded = true;
    if (binding) {
      // Chromium 跨域 OOPIF 在同文档 history.pushState + history.back() 后会补发一次 load；若 ping 仍响应则保留现存绑定。
      const current = binding;
      probingBinding = current;
      void sendRequest(BRIDGE_COMMANDS.PING, {}, 400).then(() => {
        if (probingBinding === current) probingBinding = undefined;
      }, () => {
        if (probingBinding === current) probingBinding = undefined;
        if (binding === current) invalidate(false);
      });
      return;
    }
    const earlyHello = pendingHello;
    const readyFit = hasLoader && loadingNonce === undefined ? detectedViewportFit : null;
    pendingHello = null;
    invalidate(false);
    if (readyFit !== null && !earlyHello) detectedViewportFit = readyFit;
    if (!source.bridgeOrigin) { onStatus('ready'); changed(); }
    else if (earlyHello) acceptHello(earlyHello);
    else if (!hasLoader) changed();
  }

  function receive(/** @type {any} */ event) {
    if (!event.source || event.source !== iframe.contentWindow) return;
    const data = event.data;
    if (data?.channel !== channel) return;
    // 只由实际承载该文档的宿主确认，不向子窗口发身份。禁用桥时立即放行无身份文档。
    if (data.type === BRIDGE_PAGE_TYPES.BOARD_REQUEST || data.type === BRIDGE_PAGE_TYPES.NESTED_RELEASE) {
      const nested = data.type === BRIDGE_PAGE_TYPES.NESTED_RELEASE;
      const format = nested ? /^[a-f0-9]{36}$/ : /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/;
      if (event.origin !== (source.bridgeOrigin || source.disabledBridgeOrigin) ||
          typeof data.nonce !== 'string' || !format.test(data.nonce)) return;
      if (!nested) {
        loadingNonce = data.nonce;
        hasLoader = true;
      }
      if (options?.skipFrameContext) return;
      const rawOverride = typeof options?.frameOverride === 'function' ? options.frameOverride() : options?.frameOverride;
      const frameHeaders = {
        'X-Miyoo-Frame': data.nonce,
        'X-Miyoo-Origin': event.origin,
        'X-Miyoo-Board': !nested && source.bridgeOrigin ? encodeURIComponent(boardId) : '',
        ...(!nested && source.bridgeOrigin && rawOverride && typeof rawOverride === 'object'
          ? { 'X-Miyoo-Frame-Override': JSON.stringify(rawOverride) }
          : {}),
      };
      void disposeQuietly(fetch(projectUrl('/api/frame-context'), {
        method: 'POST',
        headers: frameHeaders,
      })); // 宿主关闭或请求中断时，代理按文档独立超时放行。
      return;
    }
    if (!source.bridgeOrigin) return;
    if (data.type === BRIDGE_PAGE_TYPES.CONTENT_READY) {
      if (event.origin === source.bridgeOrigin && loadingNonce && data.nonce === loadingNonce) {
        loadingNonce = undefined;
        const normalizedFit = data.viewportFit === 'cover' || data.viewportFit === 'contain' || data.viewportFit === 'auto'
          ? data.viewportFit
          : null;
        const fitChanged = normalizedFit !== null && normalizedFit !== detectedViewportFit;
        if (normalizedFit !== null) detectedViewportFit = normalizedFit;
        onStatus('ready');
        if (fitChanged) changed();
      }
      return;
    }
    if (data.type === BRIDGE_PAGE_TYPES.HELLO) {
      const sandboxed = event.origin === 'null' && data.sandboxed === true;
      if (!sandboxed && (event.origin !== source.bridgeOrigin || data.sandboxed !== false)) return;
      const viewportFit = data.viewportFit === 'cover' || data.viewportFit === 'contain' || data.viewportFit === 'auto'
        ? data.viewportFit
        : null;
      const helloInfo = {
        origin: event.origin,
        sandboxed,
        containerBound: typeof data.containerBound === 'boolean' ? data.containerBound : null,
        viewportFit,
      };
      if (!loaded) {
        if (!reloader.reloadingBlank) {
          pendingHello = helloInfo;
          if (viewportFit !== null && viewportFit !== detectedViewportFit) {
            detectedViewportFit = viewportFit;
            changed();
          }
        }
        return;
      }
      acceptHello(helloInfo);
      return;
    }
    if (!binding || event.origin !== binding.origin || data.frameId !== frameId || data.token !== binding.token) return;
    if (data.type === BRIDGE_PAGE_TYPES.PAGEHIDE) {
      resume = null;
      invalidate();
    } else if (data.type === BRIDGE_PAGE_TYPES.NATIVE_CALLS && Array.isArray(data.calls)) {
      nativeList = data.calls.filter((/** @type {any} */ item) => item && typeof item.name === 'string' && typeof item.channel === 'string')
        .slice(0, 24).map((/** @type {any} */ { channel, name, handled, count }) => ({ channel, name, handled: Boolean(handled), count: Number(count) || 1 }));
      shellSnapshot = { ...shellSnapshot, native: nativeList };
      changed();
    } else if (data.type === BRIDGE_PAGE_TYPES.STATUS_BAR_APPEARANCE && data.appearance && typeof data.appearance === 'object') {
      const a = data.appearance;
      const validTone = (/** @type {any} */ v) => v === 'light' || v === 'dark';
      const topBg = sanitizeRgbColor(a.topBg);
      const bottomBg = sanitizeRgbColor(a.bottomBg);
      const next = {
        leftTone: validTone(a.leftTone) ? a.leftTone : 'dark',
        rightTone: validTone(a.rightTone) ? a.rightTone : 'dark',
        bottomTone: validTone(a.bottomTone) ? a.bottomTone : 'dark',
        confidence: a.confidence === 'low' ? 'low' : 'high',
        ...(topBg && { topBg }),
        ...(bottomBg && { bottomBg }),
      };
      if (updateShell(next)) changed();
    } else if (data.type === BRIDGE_PAGE_TYPES.STATE && validState(data.state, binding.origin === 'null')) {
      if (data.state.loadFailed === true) {
        if (resume) { fallback(); return; }
        failed = true;
        iframe.dataset.miyooBridge = 'failed';
        onStatus('failed', sanitizeLoadError(data.state.loadError));
        changed();
        return;
      }
      if (resume && data.state.url !== resume.href) resume = null;
      const prevRoute = state?.route;
      failed = false;
      state = data.state;
      if (state.viewportFit === 'cover' || state.viewportFit === 'contain' || state.viewportFit === 'auto') {
        detectedViewportFit = state.viewportFit;
      }
      if (prevRoute && prevRoute !== state.route) anchorCtrl.onRouteChange(state.route);
      onStatus('ready');
      iframe.dataset.miyooBridge = state.sandboxed ? 'sandboxed' : 'ready';
      changed();
    } else if (data.type === BRIDGE_PAGE_TYPES.RESPONSE) {
      const request = pending.get(data.id);
      if (!request) return;
      pending.delete(data.id);
      clearTimeout(request.timer);
      if (data.ok === true) request.resolve(data.result);
      else request.reject(new Error(typeof data.error === 'string' ? data.error : '桥接指令失败'));
    } else if (data.type === BRIDGE_PAGE_TYPES.ANCHOR_POINTS && data.points && typeof data.points === 'object') {
      const pointRoute = typeof data.route === 'string' && data.route ? data.route : (state?.route ?? null);
      if (anchorCtrl.applyIncoming(data.points, pointRoute)) changed();
    } else if (data.type === BRIDGE_PAGE_TYPES.COMMENT_POINTER && state && iframe.isConnected &&
        iframe.dataset.interactive === 'true' && plane?.dataset.mode === 'comment') {
      let point = null;
      if (data.point !== null) {
        const { x, y } = data.point ?? {};
        if (!Number.isFinite(x) || !Number.isFinite(y) || x < 0 || y < 0 ||
            x >= iframe.clientWidth || y >= iframe.clientHeight) return;
        const rect = iframe.getBoundingClientRect();
        point = { x: rect.left + x * rect.width / iframe.clientWidth, y: rect.top + y * rect.height / iframe.clientHeight };
        if (document.elementFromPoint(point.x, point.y) !== iframe) return;
      }
      if (typeof document !== 'undefined') markPointerModality(document);
      const type = data.released === true ? BRIDGE_INSPECTION_EVENTS.COMMENT_POINTER_RELEASE : data.type;
      for (const listener of inspectionListeners) listener({ type, point });
    } else if (data.type === BRIDGE_PAGE_TYPES.CANVAS_POINTER) {
      if (!Number.isFinite(data.x) || !Number.isFinite(data.y)) return;
      if (typeof document !== 'undefined') markPointerModality(document);
      const phase = data.phase === 'down' ? 'down' : 'click';
      for (const listener of inspectionListeners) {
        listener({ type: BRIDGE_PAGE_TYPES.CANVAS_POINTER, x: Math.round(data.x), y: Math.round(data.y), phase });
      }
    } else if (data.type === BRIDGE_PAGE_TYPES.CANVAS_ZOOM) {
      const sanitized = sanitizeCanvasZoomMessage(data);
      if (!sanitized) return;
      for (const listener of inspectionListeners) listener(sanitized);
    } else if ([BRIDGE_PAGE_TYPES.INSPECT_SELECT, BRIDGE_PAGE_TYPES.SHORTCUT, BRIDGE_PAGE_TYPES.ANNOTATION_ADD, BRIDGE_PAGE_TYPES.FOLLOW_LINK, BRIDGE_PAGE_TYPES.LINK_ANCHOR_HOVER, BRIDGE_PAGE_TYPES.ANCHOR_CROP].includes(data.type)) {
      if (data.type !== BRIDGE_PAGE_TYPES.SHORTCUT && data.type !== BRIDGE_PAGE_TYPES.ANCHOR_CROP && typeof document !== 'undefined') markPointerModality(document);
      for (const listener of inspectionListeners) listener(data);
    } else if (data.type === BRIDGE_PAGE_TYPES.SPACE && typeof data.active === 'boolean') {
      const keepSpace = data.reason === 'blur' && typeof document !== 'undefined' && document.hasFocus?.() && document.activeElement === plane;
      if (!keepSpace) setSpace(data.active);
      for (const listener of inspectionListeners) listener(data);
    } else if (data.type === BRIDGE_PAGE_TYPES.CONTEXTMENU && Number.isFinite(data.x) && Number.isFinite(data.y)) {
      if (typeof document !== 'undefined') markPointerModality(document);
      const rect = iframe.getBoundingClientRect();
      const contextEvent = new MouseEvent('contextmenu', {
        bubbles: true, cancelable: true, button: 2,
        clientX: rect.left + data.x * rect.width / iframe.clientWidth,
        clientY: rect.top + data.y * rect.height / iframe.clientHeight,
      });
      attachContextMenuExpandableElement(contextEvent, data.element);
      iframe.closest('[data-board-surface]')?.dispatchEvent(contextEvent);
    } else if (data.type === BRIDGE_PAGE_TYPES.NAVIGATION_STATE && typeof data.canGoBack === 'boolean') {
      const nextForward = typeof data.canGoForward === 'boolean' ? data.canGoForward : canGoForward;
      if (canGoBack !== data.canGoBack || canGoForward !== nextForward) {
        canGoBack = data.canGoBack;
        canGoForward = nextForward;
        changed();
      }
    } else if (data.type === BRIDGE_PAGE_TYPES.PUSH_PAGE && typeof data.url === 'string' && data.url) {
      onStackEvent?.({ type: BRIDGE_PAGE_TYPES.PUSH_PAGE, url: data.url, presentation: data.presentation === 'present' ? 'present' : 'push' });
    } else if (data.type === BRIDGE_PAGE_TYPES.POP_PAGE) {
      onStackEvent?.({ type: BRIDGE_PAGE_TYPES.POP_PAGE });
    } else if (data.type === BRIDGE_PAGE_TYPES.BACK_BOUNDARY) {
      onStackEvent?.({ type: BRIDGE_PAGE_TYPES.BACK_BOUNDARY });
    } else if (data.type === BRIDGE_PAGE_TYPES.OPEN_NATIVE) {
      const payload = sanitizeOpenNativeMessage(data);
      if (payload) options?.onOpenNative?.(payload);
    } else if (data.type === BRIDGE_PAGE_TYPES.LINK_ANCHORS) {
      const next = normalizeLinkAnchors(data.anchors); if (next) { linkAnchors = next; onLinkAnchors?.(); }
    } else if (data.type === BRIDGE_PAGE_TYPES.SNAPSHOT_DIRTY && Number.isSafeInteger(data.revision) && data.revision > 0 &&
        isSnapshotDirtyReason(data.reason)) {
      contentRevision = data.revision;
      for (const listener of contentListeners) listener(data.reason, data.revision);
    } else if (data.type === BRIDGE_PAGE_TYPES.AUTH_REQUIRED && data.status === 401) {
      options?.onAuthRequired?.();
    }
  }
  const onError = () => { failed = true; onStatus('failed'); changed(); };
  iframe.addEventListener('load', onLoad);
  iframe.addEventListener('error', onError);
  if (source.bridgeOrigin || source.disabledBridgeOrigin) window.addEventListener('message', receive);
  const api = {
    get state() { return state; },
    get anchorPoints() { return anchorCtrl.anchorPoints; },
    get linkAnchors() { return linkAnchors; },
    get ready() { return Boolean(state); },
    get settled() { return Boolean(state) || failed || (loaded && (!source.bridgeOrigin || !hasLoader)); },
    markFailed() { if (failed) return; failed = true; handshakeGuard.cancelRetry(); changed(); },
    get containerBound() { return handshakeGuard.containerBound; },
    get containerDegraded() { return handshakeGuard.degraded; },
    get canCaptureSnapshot() { return handshakeGuard.canCaptureSnapshot; },
    get resumedRoute() { return state && resume?.route; },
    returnToEntry() { if (resume) fallback(); },
    get canGoBack() { return canGoBack; },
    get canGoForward() { return canGoForward; },
    get documentKey() { return state ? binding.token : undefined; },
    get shellState() { return shellSnapshot; },
    get viewportFit() { return state?.viewportFit ?? detectedViewportFit; },
    supportsInspection: Boolean(source.bridgeOrigin),
    get contentRevision() { return contentRevision; },
    subscribeContentChange(/** @type {any} */ listener) {
      contentListeners.add(listener);
      return () => contentListeners.delete(listener);
    },
    subscribeInspection(/** @type {any} */ listener) {
      inspectionListeners.add(listener);
      return () => inspectionListeners.delete(listener);
    },
    /** @template {keyof BridgeRpcMap} K @param {K} cmd @param {BridgeRpcMap[K]['request']} [payload] @param {number} [timeoutMs] @returns {Promise<BridgeRpcMap[K]['response']>} */
    request(cmd, payload = undefined, timeoutMs = undefined) {
      if (!state) return Promise.reject(new Error('页面桥尚未就绪'));
      return sendRequest(cmd, cmd === BRIDGE_COMMANDS.SYNC_ANCHORS ? /** @type {BridgeRpcMap[K]['request']} */ (anchorCtrl.prepareSyncPayload(payload)) : payload, timeoutMs);
    },
    applyTheme(/** @type {any} */ theme) {
      if (!this.ready || source.themeVia !== 'bridge' || appliedTheme === theme) return;
      appliedTheme = theme;
      void disposeQuietly(this.request(BRIDGE_COMMANDS.SET_THEME, { theme }));
    },
    applySafeArea(/** @type {any} */ next) {
      const normalized = {
        safeArea: {
          top: Number.isFinite(next?.top) ? Math.round(next.top * 100) / 100 : 0,
          right: Number.isFinite(next?.right) ? Math.round(next.right * 100) / 100 : 0,
          bottom: Number.isFinite(next?.bottom) ? Math.round(next.bottom * 100) / 100 : 0,
          left: Number.isFinite(next?.left) ? Math.round(next.left * 100) / 100 : 0,
        },
        isPc: Boolean(next?.isPc),
        theme: next?.theme === 'dark' ? 'dark' : 'light',
        stackEnabled: Boolean(next?.stackEnabled),
        hasStackParent: Boolean(next?.hasStackParent),
        themeParam: typeof next?.themeParam === 'string' ? next.themeParam : '',
        ...(next?.deviceSafeArea && { deviceSafeArea: next.deviceSafeArea }),
        ...(typeof next?.clientType === 'string' && next.clientType && { clientType: next.clientType }),
        ...(typeof next?.version === 'string' && next.version && { version: next.version }),
        ...(next?.safeAreaMode === 'inset' || next?.safeAreaMode === 'cover' ? { safeAreaMode: next.safeAreaMode } : {}),
        ...(typeof next?.safeAreaAdaptCss === 'string' ? { safeAreaAdaptCss: next.safeAreaAdaptCss } : {}),
      };
      desiredSafeArea = normalized;
      desiredDeclaredMode = next?.declaredSafeAreaMode ?? desiredDeclaredMode;
      desiredCoverSafeAreaAdaptCss = typeof next?.coverSafeAreaAdaptCss === 'string' ? next.coverSafeAreaAdaptCss : '';
      if (!binding) return;
      const sig = JSON.stringify(normalized);
      if (sig === appliedSafeAreaSig) return;
      appliedSafeAreaSig = sig;
      send({ type: BRIDGE_HOST_TYPES.SAFE_AREA_UPDATE, ...normalized });
    },
    reload() { handshakeGuard.cancelRetry(); loaded = false; failed = false; hasLoader = false; loadingNonce = undefined; invalidate(); reloader.reload(); },
    close() { handshakeGuard.cancelRetry(); reloader.cancel(); iframe.removeEventListener('load', onLoad); iframe.removeEventListener('error', onError); window.removeEventListener('message', receive); reset(); },
  };
  return api;
}
