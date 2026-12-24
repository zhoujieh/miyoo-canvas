import React, { createContext, useContext, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react';
import { resumePage } from './route-recovery.mjs';
import { createBackBoundaryHub } from './back-boundary.mjs';
import { createBoardSnapshotController } from './snapshot-store.mjs';
import { measureViewport } from '../workspace/viewport-insets.mjs';
import { projectUrl } from '../canvas/project-path.mjs';
import { BRIDGE_CHANNEL, BRIDGE_COMMANDS, BRIDGE_HOST_TYPES, BRIDGE_INSPECTION_EVENTS, BRIDGE_PAGE_TYPES } from '@miyoo/schema/bridge-messages';
import { resolveContainerClientType } from '@miyoo/schema/container';
import { isSnapshotDirtyReason } from '@miyoo/schema/snapshot-css';
import { safeRandomUUID } from '@miyoo/schema/uuid';
import {
  clearExitingLayer, createStackState, markStackUnloaded, MAX_STACK_DEPTH,
  popStackLayer, pushStackLayer, switchStackTab, syncStackConfig,
} from './app-stack.mjs';
import { createContainerHandshakeGuard, createIframeReloader, shouldExpectAppContainer } from './container-handshake.mjs';
import { emitBoardAuthRequired } from '../workspace/service-login-model.mjs';
import { markPointerModality } from '../workspace/preferences.mjs';
import { createBoardAnchorCache, createFrameAnchorController } from '../canvas/canvas-anchor-store.mjs';

export const PageRecovery = createContext(null);

const channel = BRIDGE_CHANNEL;
const noopSubscribe = () => () => {};
const CANVAS_ZOOM_MIN_FACTOR = 0.25;
const CANVAS_ZOOM_MAX_FACTOR = 4;

/**
 * 校验并归一化来自被代理画板的 canvas-zoom 消息，防止非有限数值污染相机状态。
 */
export function sanitizeCanvasZoomMessage(data) {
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

function toStackSnapshot(stack) {
  if (!stack) return null;
  const activeLayer = stack.layers[stack.layers.length - 1] ?? null;
  return {
    ...stack,
    depth: stack.layers.length,
    maxDepth: MAX_STACK_DEPTH,
    activeLayerId: activeLayer?.id ?? null,
    activeLayerIndex: Math.max(0, stack.layers.length - 1),
  };
}

export function useBoardBridges({ isPublicReview = false } = {}) {
  const isPublicReviewRef = useRef(isPublicReview);
  isPublicReviewRef.current = isPublicReview;
  const [bridges] = useState(() => {
    const frames = new Map();
    const layerFrames = new Map();
    const stacks = new Map();
    const stackSnapshots = new WeakMap();
    const exitTimers = new Map();
    const listeners = new Set();
    const backBoundary = createBackBoundaryHub();
    let version = 0;
    const changed = () => {
      version += 1;
      for (const listener of listeners) listener();
    };
    const snapshotCtrl = createBoardSnapshotController({ isPublicReviewRef, changed });
    const anchorCache = createBoardAnchorCache();
    const clearExitTimer = id => {
      const timer = exitTimers.get(id);
      if (timer) {
        clearTimeout(timer);
        exitTimers.delete(id);
      }
    };
    const snapshotFor = stack => {
      if (!stack) return null;
      let snap = stackSnapshots.get(stack);
      if (!snap) {
        snap = toStackSnapshot(stack);
        stackSnapshots.set(stack, snap);
      }
      return snap;
    };
    const api = {
      get: id => frames.get(id),
      entries: () => frames.entries(),
      getLayer: (id, layerId) => layerFrames.get(id)?.get(layerId),
      version: () => version,
      subscribe(listener) {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      // 页面在层内无历史可退且处于首层时发出的边界事件（原生返回已被桥拦截，画布保持不动）。
      onBackBoundary: backBoundary.subscribe,
      emitBackBoundary: backBoundary.emit,
      mount(id, frame) {
        frames.set(id, frame);
        changed();
        return () => {
          if (frames.get(id) === frame) {
            frames.delete(id);
            changed();
          }
        };
      },
      mountLayer(id, layerId, isTop, frame) {
        let boardLayers = layerFrames.get(id);
        if (!boardLayers) {
          boardLayers = new Map();
          layerFrames.set(id, boardLayers);
        }
        boardLayers.set(layerId, frame);
        if (isTop) frames.set(id, frame);
        else if (frames.get(id) === frame) frames.delete(id);
        changed();
        return () => {
          const current = layerFrames.get(id);
          if (current?.get(layerId) === frame) {
            current.delete(layerId);
            if (!current.size) layerFrames.delete(id);
          }
          if (frames.get(id) === frame) frames.delete(id);
          changed();
        };
      },
      peekOrInitStack(id, baseUrl, tabBar, stackActive) {
        let current = stacks.get(id);
        if (!current) {
          current = createStackState(baseUrl, tabBar, { stackActive });
          stacks.set(id, current);
        }
        return snapshotFor(current);
      },
      syncStack(id, baseUrl, tabBar, stackActive) {
        const prev = stacks.get(id);
        const next = prev ? syncStackConfig(prev, { baseUrl, tabBar, stackActive }) : createStackState(baseUrl, tabBar, { stackActive });
        if (next !== prev) {
          if (prev && next.layers.length === 1 && prev.baseUrl !== next.baseUrl) clearExitTimer(id);
          stacks.set(id, next);
          changed();
        }
        return snapshotFor(next);
      },
      getStack: id => snapshotFor(stacks.get(id)),
      pushPage(id, payload) {
        const prev = stacks.get(id);
        if (!prev) return { pushed: false };
        const next = pushStackLayer(prev, payload);
        if (next === prev) return { pushed: false, depth: prev.layers.length };
        if (next.layers.length > prev.layers.length) clearExitTimer(id);
        stacks.set(id, next);
        changed();
        return { pushed: next.layers.length > prev.layers.length, depth: next.layers.length };
      },
      popPage(id) {
        const prev = stacks.get(id);
        if (!prev || prev.layers.length <= 1) return false;
        const next = popStackLayer(prev);
        if (next === prev) return false;
        stacks.set(id, next);
        const topLayerId = next.layers[next.layers.length - 1]?.id;
        const nextFrame = topLayerId ? layerFrames.get(id)?.get(topLayerId) : undefined;
        if (nextFrame) frames.set(id, nextFrame);
        else frames.delete(id);
        clearExitTimer(id);
        const reduced = typeof window !== 'undefined' && window.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches;
        exitTimers.set(id, setTimeout(() => api.clearExit(id), reduced ? 16 : 360));
        changed();
        return true;
      },
      // 统一的「返回」：画板右键菜单、App 标题栏返回键、桥的 back / close 都走这一处——先消费当前页自己的历史，用尽后弹栈。
      back(id) {
        const frame = frames.get(id);
        const stack = stacks.get(id);
        // 实际回收重建的同层详情没有原浏览历史，先退到该层入口，再按原栈处理。
        if (frame?.resumedRoute && !frame.canGoBack) { frame.returnToEntry(); return true; }
        if (stack && stack.layers.length > 1 && !frame?.ready) return api.popPage(id);
        if (frame?.ready) { void frame.request(BRIDGE_COMMANDS.NAVIGATE, { action: 'back' }).catch(() => {}); return true; }
        return false;
      },
      selectTab(id, item, source) {
        const prev = stacks.get(id);
        if (!prev) return;
        const next = switchStackTab(prev, item, source);
        if (next !== prev) {
          clearExitTimer(id);
          stacks.set(id, next);
          changed();
        }
      },
      markStackUnloaded(id) {
        const prev = stacks.get(id);
        if (!prev) return;
        const next = markStackUnloaded(prev);
        if (next !== prev) {
          clearExitTimer(id);
          stacks.set(id, next);
          changed();
        }
      },
      clearExit(id) {
        clearExitTimer(id);
        const prev = stacks.get(id);
        const next = clearExitingLayer(prev);
        if (next && next !== prev) {
          stacks.set(id, next);
          changed();
        }
      },
      clearStack(id) {
        clearExitTimer(id);
        if (stacks.delete(id)) changed();
      },
      ...snapshotCtrl,
      ...anchorCache,
      get isPublicReview() { return Boolean(isPublicReviewRef.current); },
      changed,
    };
    return api;
  });
  useEffect(() => () => bridges.clearSnapshots(), [bridges]);
  return bridges;
}

function useExternal(subscribe, getSnapshot) {
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

export function useAppStackState(bridges, id) {
  return useExternal(bridges?.subscribe ?? noopSubscribe, () => bridges?.getStack?.(id) ?? null);
}

import { attachContextMenuExpandableElement } from '../flow/expand-board-model.mjs';

export function useBridgeUpdates(bridges) {
  useExternal(bridges.subscribe, bridges.version);
}

export function useBridgeDocument(bridges, id) {
  return useExternal(bridges.subscribe, () => bridges.get(id)?.documentKey);
}

const defaultShellSnapshot = Object.freeze({ statusAppearance: null, native: Object.freeze([]) });

export function useBridgeShell(bridges, id) {
  return useExternal(bridges.subscribe, () => bridges.get(id)?.shellState ?? defaultShellSnapshot);
}

/**
 * Subscribe an inspection callback across all currently mounted ready frames
 * and automatically attach/detach as frames mount or unmount.
 */
export function subscribeAllBridgeInspections(bridges, listener) {
  const subscriptions = new Map();
  const sync = () => {
    const liveFrames = new Set();
    for (const [boardId, frame] of bridges.entries()) {
      if (!frame?.documentKey) continue;
      liveFrames.add(frame);
      if (subscriptions.has(frame)) continue;
      subscriptions.set(frame, frame.subscribeInspection(message => listener(boardId, frame, message)));
    }
    for (const [frame, unsub] of subscriptions) {
      if (!liveFrames.has(frame)) {
        unsub();
        subscriptions.delete(frame);
      }
    }
  };
  sync();
  const stopBridges = bridges.subscribe(sync);
  return () => {
    stopBridges();
    for (const unsub of subscriptions.values()) unsub();
    subscriptions.clear();
  };
}

function sanitizeLoadError(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const pick = (v, max = 240) => (typeof v === 'string' ? v.slice(0, max) : '');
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

function validState(state, sandboxed) {
  return state && state.sandboxed === sandboxed && typeof state.route === 'string' &&
    Number.isFinite(state.scrollX) && Number.isFinite(state.scrollY) &&
    Number.isFinite(state.viewport?.w) && state.viewport.w > 0 &&
    Number.isFinite(state.viewport?.h) && state.viewport.h > 0;
}

export function connect(iframe, source, boardId, changed, onStatus, onLinkAnchors, onStackEvent, resume, fallback, options = {}) {
  const frameId = safeRandomUUID();
  const pending = new Map(), inspectionListeners = new Set(), contentListeners = new Set();
  const handshakeGuard = createContainerHandshakeGuard({ expectAppContainer: Boolean(options?.expectAppContainer) });
  const reloader = createIframeReloader(iframe, source.url);
  let contentRevision = 0;
  let binding;
  let probingBinding;
  let pendingHello = null;
  let loaded = false;
  let failed = false;
  let loadingNonce, hasLoader = false;
  let space = false;
  let canGoBack = false;
  let state;
  let appliedTheme;
  let linkAnchors = {};
  const anchorCtrl = createFrameAnchorController({ onRecord: options?.onAnchorPoints });
  let statusAppearance = null;
  let shellSnapshot = defaultShellSnapshot;
  let nativeList = [];
  let desiredSafeArea = null;
  let appliedSafeAreaSig = '';
  const plane = iframe.closest('.canvas-plane');
  function setSpace(active) {
    if (active || space) plane?.toggleAttribute('data-space-pan', active);
    space = active;
  }

  function updateShell(nextAppearance) {
    if (JSON.stringify(statusAppearance) === JSON.stringify(nextAppearance)) return false;
    statusAppearance = nextAppearance;
    shellSnapshot = { statusAppearance, native: nativeList };
    return true;
  }

  function send(data) {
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
    appliedTheme = undefined;
    appliedSafeAreaSig = '';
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

  function acceptHello({ origin, sandboxed, containerBound }) {
    if (binding && binding !== probingBinding) return;
    const verdict = handshakeGuard.onHello(containerBound, { sandboxed });
    if (verdict.ignored) return;
    if (verdict.degraded) {
      iframe.dataset.miyooContainerDegraded = 'true';
      if (verdict.shouldRetry) { handshakeGuard.scheduleRetry(() => api.reload()); changed(); return; }
    } else delete iframe.dataset.miyooContainerDegraded;
    if (binding && binding === probingBinding) { probingBinding = undefined; invalidate(false); }
    binding = { token: safeRandomUUID(), origin, target: sandboxed ? '*' : source.bridgeOrigin };
    // 首帧握手直接随 INIT 携带目标安全区，确保子页在重写 CSS 并等待两帧落稳后再上报 STATE 揭开快照，杜绝 0px->真实高度跳变。
    if (desiredSafeArea) appliedSafeAreaSig = JSON.stringify(desiredSafeArea);
    send({ type: BRIDGE_HOST_TYPES.INIT, ...(desiredSafeArea ? { initialSafeArea: desiredSafeArea } : {}) });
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
    pendingHello = null;
    invalidate(false);
    if (!source.bridgeOrigin) { onStatus('ready'); changed(); }
    else if (earlyHello) acceptHello(earlyHello);
    else if (!hasLoader) changed();
  }

  function receive(event) {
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
      void fetch(projectUrl('/api/frame-context'), {
        method: 'POST',
        headers: {
          'X-Miyoo-Frame': data.nonce,
          'X-Miyoo-Origin': event.origin,
          'X-Miyoo-Board': !nested && source.bridgeOrigin ? encodeURIComponent(boardId) : '',
        },
      }).catch(() => {}); // 宿主关闭或请求中断时，代理按文档独立超时放行。
      return;
    }
    if (!source.bridgeOrigin) return;
    if (data.type === BRIDGE_PAGE_TYPES.CONTENT_READY) {
      if (event.origin === source.bridgeOrigin && loadingNonce && data.nonce === loadingNonce) {
        loadingNonce = undefined;
        onStatus('ready');
      }
      return;
    }
    if (data.type === BRIDGE_PAGE_TYPES.HELLO) {
      const sandboxed = event.origin === 'null' && data.sandboxed === true;
      if (!sandboxed && (event.origin !== source.bridgeOrigin || data.sandboxed !== false)) return;
      const helloInfo = { origin: event.origin, sandboxed, containerBound: typeof data.containerBound === 'boolean' ? data.containerBound : null };
      if (!loaded) { if (!reloader.reloadingBlank) pendingHello = helloInfo; return; }
      acceptHello(helloInfo);
      return;
    }
    if (!binding || event.origin !== binding.origin || data.frameId !== frameId || data.token !== binding.token) return;
    if (data.type === BRIDGE_PAGE_TYPES.PAGEHIDE) {
      resume = null;
      invalidate();
    } else if (data.type === BRIDGE_PAGE_TYPES.NATIVE_CALLS && Array.isArray(data.calls)) {
      nativeList = data.calls.filter(item => item && typeof item.name === 'string' && typeof item.channel === 'string')
        .slice(0, 24).map(({ channel, name, handled, count }) => ({ channel, name, handled: Boolean(handled), count: Number(count) || 1 }));
      shellSnapshot = { ...shellSnapshot, native: nativeList };
      changed();
    } else if (data.type === BRIDGE_PAGE_TYPES.STATUS_BAR_APPEARANCE && data.appearance && typeof data.appearance === 'object') {
      const a = data.appearance;
      const validTone = v => v === 'light' || v === 'dark';
      const next = {
        leftTone: validTone(a.leftTone) ? a.leftTone : 'dark',
        rightTone: validTone(a.rightTone) ? a.rightTone : 'dark',
        bottomTone: validTone(a.bottomTone) ? a.bottomTone : 'dark',
        confidence: a.confidence === 'low' ? 'low' : 'high',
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
      if (anchorCtrl.applyIncoming(data.points, state?.route ?? null)) changed();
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
      if (canGoBack !== data.canGoBack) {
        canGoBack = data.canGoBack;
        changed();
      }
    } else if (data.type === BRIDGE_PAGE_TYPES.PUSH_PAGE && typeof data.url === 'string' && data.url) {
      onStackEvent?.({ type: BRIDGE_PAGE_TYPES.PUSH_PAGE, url: data.url, presentation: data.presentation === 'present' ? 'present' : 'push' });
    } else if (data.type === BRIDGE_PAGE_TYPES.POP_PAGE) {
      onStackEvent?.({ type: BRIDGE_PAGE_TYPES.POP_PAGE });
    } else if (data.type === BRIDGE_PAGE_TYPES.BACK_BOUNDARY) {
      onStackEvent?.({ type: BRIDGE_PAGE_TYPES.BACK_BOUNDARY });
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
    get documentKey() { return state ? binding.token : undefined; },
    get shellState() { return shellSnapshot; },
    supportsInspection: Boolean(source.bridgeOrigin),
    get contentRevision() { return contentRevision; },
    subscribeContentChange(listener) {
      contentListeners.add(listener);
      return () => contentListeners.delete(listener);
    },
    subscribeInspection(listener) {
      inspectionListeners.add(listener);
      return () => inspectionListeners.delete(listener);
    },
    request(cmd, payload, timeoutMs) {
      if (!state) return Promise.reject(new Error('页面桥尚未就绪'));
      return sendRequest(cmd, cmd === BRIDGE_COMMANDS.SYNC_ANCHORS ? anchorCtrl.prepareSyncPayload(payload) : payload, timeoutMs);
    },
    applyTheme(theme) {
      if (!this.ready || source.themeVia !== 'bridge' || appliedTheme === theme) return;
      appliedTheme = theme;
      void this.request(BRIDGE_COMMANDS.SET_THEME, { theme }).catch(() => {});
    },
    applySafeArea(next) {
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
      };
      desiredSafeArea = normalized;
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

export function LiveFrame({
  board, source, url, layerId, isTop = true, stackEnabled = false, hasStackParent = false,
  interactive, mode, bridges, hidden, onStatus, onStackEvent, deviceSafeArea,
}) {
  const ref = useRef(null);
  const theme = useRef(board.theme);
  const controller = useRef(null);
  const stackEventRef = useRef(onStackEvent);
  const [frameInstance, setFrameInstance] = useState(null);
  stackEventRef.current = onStackEvent;
  const pages = useContext(PageRecovery);
  const entry = url ?? source.url;
  // 只在真实挂载时选一次地址。收到 pushState 不应改写存活 iframe 的 src。
  const [resume, setResume] = useState(() => resumePage(pages?.get(layerId), entry));
  const frameUrl = resume?.href ?? entry;
  const expectAppContainer = shouldExpectAppContainer(board, source);
  useLayoutEffect(() => { theme.current = board.theme; }, [board.theme]);
  useLayoutEffect(() => {
    const layerSource = frameUrl === source.url ? source : { ...source, url: frameUrl };
    const frame = connect(
      ref.current,
      layerSource,
      board.id,
      () => {
        frame.applyTheme(theme.current);
        bridges.changed();
      },
      onStatus,
      () => notifyLinkAnchors(bridges),
      event => stackEventRef.current?.(event),
      resume,
      () => {
        pages.delete(layerId);
        onStatus('loading');
        setResume(null);
      },
      { expectAppContainer, onAuthRequired: () => emitBoardAuthRequired(bridges, board.id), onAnchorPoints: (pts, route) => bridges.recordAnchorPoints?.(board.id, pts, route) },
    );
    // 会话内校验草稿的来源和栈层，不写入修改单。
    frame.pageOwner = JSON.stringify([source.bridgeOrigin, source.url, layerId]);
    controller.current = frame;
    setFrameInstance(frame);
    return () => {
      frame.close();
      controller.current = null;
      setFrameInstance(null);
    };
  }, [board.id, bridges, expectAppContainer, frameUrl, source.bridgeOrigin, source.disabledBridgeOrigin, source.themeVia, onStatus]);

  useLayoutEffect(() => {
    if (!frameInstance) return undefined;
    if (layerId) return bridges.mountLayer(board.id, layerId, isTop, frameInstance);
    return bridges.mount(board.id, frameInstance);
  }, [board.id, bridges, layerId, isTop, frameInstance]);

  useLayoutEffect(() => {
    controller.current?.applyTheme(board.theme);
  }, [board.theme]);

  const key = useSyncExternalStore(bridges.subscribe, () => frameInstance?.documentKey, () => frameInstance?.documentKey);
  const getTransparentBg = () => {
    const frameState = frameInstance?.state;
    return !frameState || Boolean(frameState.transparentBackground);
  };
  const transparentBg = useSyncExternalStore(bridges.subscribe, getTransparentBg, getTransparentBg);
  const activeInteractive = Boolean(interactive && isTop);
  useLayoutEffect(() => {
    const frame = controller.current;
    if (!key) return;
    void frame.request(BRIDGE_COMMANDS.SET_CANVAS_TOOL, { tool: activeInteractive ? mode : 'preview' }).catch(() => {});
    void frame.request(BRIDGE_COMMANDS.CANVAS_ZOOM_SHORTCUTS, { active: activeInteractive }).catch(() => {});
    const node = ref.current;
    let animation, prior;
    function measure() {
      const rect = node.getBoundingClientRect();
      const { bounds } = measureViewport(node.closest('.canvas-plane'));
      const metrics = {
        x: rect.left, y: rect.top, sx: rect.width / node.clientWidth, sy: rect.height / node.clientHeight,
        dpr: window.devicePixelRatio || 1,
        clip: bounds,
      };
      const signature = JSON.stringify(metrics);
      if (signature !== prior) {
        prior = signature;
        void frame.request(BRIDGE_COMMANDS.CANVAS_METRICS, { active: activeInteractive, metrics }).catch(() => {});
      }
      if (activeInteractive) animation = requestAnimationFrame(measure);
    }
    measure();
    return () => cancelAnimationFrame(animation);
  }, [key, activeInteractive, mode]);

  const { top, right, bottom, left, isPc } = board.device;
  const resolvedClientType = resolveContainerClientType(source.container, board.context, board.device);
  useLayoutEffect(() => {
    controller.current?.applySafeArea({
      top, right, bottom, left, isPc, theme: board.theme,
      stackEnabled, hasStackParent, themeParam: source.themeParam ?? '',
      clientType: resolvedClientType, version: board.context?.version,
      deviceSafeArea,
    });
  }, [key, top, right, bottom, left, isPc, board.theme, stackEnabled, hasStackParent, source.themeParam, deviceSafeArea,
    resolvedClientType, board.context?.version]);

  return <iframe ref={ref} className="board-live-frame" title={board.title} src={frameUrl}
    style={hidden ? { position: 'absolute', inset: 0, visibility: 'hidden' } : undefined}
    tabIndex={activeInteractive && !hidden ? 0 : -1} data-interactive={activeInteractive}
    data-frame-ready={hidden ? undefined : 'true'}
    data-transparent-bg={transparentBg ? 'true' : undefined} />;
}

const linkAnchorStatuses = new Set(['resolved', 'not-found', 'hidden', 'offscreen']);
function normalizeLinkAnchors(raw) {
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

const linkAnchorChannels = new WeakMap();
function linkChannel(bridges) {
  let entry = linkAnchorChannels.get(bridges);
  if (!entry) {
    entry = { version: 0, listeners: new Set() };
    linkAnchorChannels.set(bridges, entry);
  }
  return entry;
}

export function notifyLinkAnchors(bridges) {
  const entry = linkChannel(bridges);
  entry.version += 1;
  for (const listener of entry.listeners) listener();
}

export function useLinkAnchorUpdates(bridges) {
  return useSyncExternalStore(listener => {
    const entry = linkChannel(bridges);
    entry.listeners.add(listener);
    const unsubBridge = bridges.subscribe(listener);
    return () => {
      entry.listeners.delete(listener);
      unsubBridge();
    };
  }, () => bridges.version() + ':' + linkChannel(bridges).version);
}
