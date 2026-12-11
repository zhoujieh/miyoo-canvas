import React, { useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react';
import { measureViewport } from '../workspace/viewport-insets.mjs';

const channel = 'miyoo-bridge/1';

export function useBoardBridges() {
  const [bridges] = useState(() => {
    const frames = new Map();
    const listeners = new Set();
    let version = 0;
    const changed = () => {
      version += 1;
      for (const listener of listeners) listener();
    };
    return {
      get: id => frames.get(id),
      version: () => version,
      subscribe(listener) {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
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
      changed,
    };
  });
  return bridges;
}

export function useBridgeUpdates(bridges) {
  useSyncExternalStore(bridges.subscribe, bridges.version);
}

export function useBridgeDocument(bridges, id) {
  return useSyncExternalStore(bridges.subscribe, () => bridges.get(id)?.documentKey);
}

const defaultConsumed = Object.freeze({ top: false, right: false, bottom: false, left: false });
const defaultShellSnapshot = Object.freeze({ consumed: defaultConsumed, statusAppearance: null });

export function useBridgeShell(bridges, id) {
  return useSyncExternalStore(bridges.subscribe, () => bridges.get(id)?.shellState ?? defaultShellSnapshot);
}

function normalizeConsumed(value) {
  if (!value || typeof value !== 'object') return null;
  return {
    top: Boolean(value.top),
    right: Boolean(value.right),
    bottom: Boolean(value.bottom),
    left: Boolean(value.left),
  };
}

const hasAnyConsumed = value => Boolean(value && (value.top || value.right || value.bottom || value.left));

function validState(state, sandboxed) {
  return state && state.sandboxed === sandboxed && typeof state.route === 'string' &&
    Number.isFinite(state.scrollX) && Number.isFinite(state.scrollY) &&
    Number.isFinite(state.viewport?.w) && state.viewport.w > 0 &&
    Number.isFinite(state.viewport?.h) && state.viewport.h > 0;
}

function connect(iframe, source, changed, onStatus, onLinkAnchors) {
  const frameId = crypto.randomUUID();
  const pending = new Map();
  const inspectionListeners = new Set();
  let binding;
  let loaded = false;
  let space = false;
  let state;
  let appliedTheme;
  let anchorPoints = {}, linkAnchors = {};
  let consumed = defaultConsumed;
  let statusAppearance = null;
  let shellSnapshot = defaultShellSnapshot;
  let desiredSafeArea = null;
  let appliedSafeAreaSig = '';
  let pendingEarlyAck = null;
  let ackTimer = null;
  const plane = iframe.closest('.canvas-plane');
  function setSpace(active) {
    if (active || space) plane?.toggleAttribute('data-space-pan', active);
    space = active;
  }

  function updateShell(nextConsumed, nextAppearance) {
    const cChanged = JSON.stringify(consumed) !== JSON.stringify(nextConsumed);
    const aChanged = JSON.stringify(statusAppearance) !== JSON.stringify(nextAppearance);
    if (!cChanged && !aChanged) return false;
    consumed = nextConsumed;
    statusAppearance = nextAppearance;
    shellSnapshot = { consumed, statusAppearance };
    return true;
  }

  function clearAckTimer() {
    if (ackTimer) {
      clearTimeout(ackTimer);
      ackTimer = null;
    }
  }

  function scheduleAckFallback() {
    clearAckTimer();
    if (!hasAnyConsumed(consumed)) return;
    ackTimer = setTimeout(() => {
      ackTimer = null;
      if (updateShell(defaultConsumed, statusAppearance)) changed();
    }, 4500);
  }

  function send(data) {
    iframe.contentWindow.postMessage({ channel, frameId, token: binding.token, ...data }, binding.target);
  }

  function reset(clearShell = false) {
    const hadLinks = Object.keys(linkAnchors).length > 0;
    binding = undefined;
    state = undefined;
    appliedTheme = undefined;
    appliedSafeAreaSig = '';
    anchorPoints = {};
    linkAnchors = {};
    if (clearShell) {
      clearAckTimer();
      pendingEarlyAck = null;
      updateShell(defaultConsumed, null);
    } else {
      updateShell(consumed, null);
    }
    setSpace(false);
    for (const request of pending.values()) {
      clearTimeout(request.timer);
      request.reject(new Error('页面桥已断开'));
    }
    pending.clear(); if (hadLinks) onLinkAnchors?.();
  }

  function invalidate(notifyLoading = true) {
    reset(false);
    iframe.dataset.miyooBridge = source.bridgeOrigin ? 'waiting' : 'disabled';
    if (notifyLoading) onStatus('loading');
    changed();
  }

  function onLoad() {
    loaded = true;
    invalidate(false);
    if (hasAnyConsumed(consumed) && !ackTimer) scheduleAckFallback();
    if (!source.bridgeOrigin) onStatus('ready');
  }

  function receive(event) {
    if (!source.bridgeOrigin || event.source !== iframe.contentWindow) return;
    const data = event.data;
    if (data?.channel !== channel) return;
    if (data.type === 'hello') {
      if (!loaded || binding) return;
      const sandboxed = event.origin === 'null' && data.sandboxed === true;
      if (!sandboxed && (event.origin !== source.bridgeOrigin || data.sandboxed !== false)) return;
      binding = { token: crypto.randomUUID(), origin: event.origin, target: sandboxed ? '*' : source.bridgeOrigin };
      send({ type: 'init' });
      if (desiredSafeArea) {
        appliedSafeAreaSig = JSON.stringify(desiredSafeArea);
        send({ type: 'safeAreaUpdate', ...desiredSafeArea });
      }
      if (pendingEarlyAck) {
        clearAckTimer();
        const next = pendingEarlyAck;
        pendingEarlyAck = null;
        if (updateShell(next, statusAppearance)) changed();
      }
      return;
    }
    if (data.type === 'safeAreaAck') {
      const hasIds = data.frameId !== undefined || data.token !== undefined;
      if (hasIds) {
        if (!binding || event.origin !== binding.origin || data.frameId !== frameId || data.token !== binding.token) return;
      } else if (binding) {
        if (event.origin !== binding.origin) return;
      } else if (event.origin !== 'null' && event.origin !== source.bridgeOrigin) {
        return;
      }
      const nextConsumed = normalizeConsumed(data.consumed);
      if (!nextConsumed) return;
      clearAckTimer();
      if (!binding) {
        pendingEarlyAck = nextConsumed;
        return;
      }
      if (updateShell(nextConsumed, statusAppearance)) changed();
      return;
    }
    if (!binding || event.origin !== binding.origin || data.frameId !== frameId || data.token !== binding.token) return;
    if (data.type === 'pagehide') {
      pendingEarlyAck = null;
      scheduleAckFallback();
      invalidate();
    } else if (data.type === 'statusBarAppearance' && data.appearance && typeof data.appearance === 'object') {
      const a = data.appearance;
      const validTone = v => v === 'light' || v === 'dark';
      const next = {
        leftTone: validTone(a.leftTone) ? a.leftTone : 'dark',
        rightTone: validTone(a.rightTone) ? a.rightTone : 'dark',
        bottomTone: validTone(a.bottomTone) ? a.bottomTone : 'dark',
        stripColor: typeof a.stripColor === 'string' && /^#[0-9a-f]{6}$/i.test(a.stripColor) ? a.stripColor : null,
        confidence: a.confidence === 'low' ? 'low' : 'high',
      };
      if (updateShell(consumed, next)) changed();
    } else if (data.type === 'state' && validState(data.state, binding.origin === 'null')) {
      if (data.state.loadFailed === true) {
        iframe.dataset.miyooBridge = 'failed';
        onStatus('failed');
        return;
      }
      state = data.state;
      onStatus('ready');
      iframe.dataset.miyooBridge = state.sandboxed ? 'sandboxed' : 'ready';
      changed();
    } else if (data.type === 'response') {
      const request = pending.get(data.id);
      if (!request) return;
      pending.delete(data.id);
      clearTimeout(request.timer);
      if (data.ok === true) request.resolve(data.result);
      else request.reject(new Error(typeof data.error === 'string' ? data.error : '桥接指令失败'));
    } else if (data.type === 'anchor-points' && data.points && typeof data.points === 'object') {
      anchorPoints = data.points;
    } else if (['inspect-select', 'shortcut', 'annotation-add'].includes(data.type)) {
      for (const listener of inspectionListeners) listener(data);
    } else if (data.type === 'space' && typeof data.active === 'boolean') {
      setSpace(data.active);
    } else if (data.type === 'contextmenu' && Number.isFinite(data.x) && Number.isFinite(data.y)) {
      const rect = iframe.getBoundingClientRect();
      iframe.closest('[data-board-surface]')?.dispatchEvent(new MouseEvent('contextmenu', {
        bubbles: true, cancelable: true, button: 2,
        clientX: rect.left + data.x * rect.width / iframe.clientWidth,
        clientY: rect.top + data.y * rect.height / iframe.clientHeight,
      }));
    } else if (data.type === 'link-anchors') {
      const next = normalizeLinkAnchors(data.anchors); if (next) { linkAnchors = next; onLinkAnchors?.(); }
    }
  }
  const onError = () => onStatus('failed');
  iframe.addEventListener('load', onLoad);
  iframe.addEventListener('error', onError);
  if (source.bridgeOrigin) window.addEventListener('message', receive);
  return {
    get state() { return state; },
    get anchorPoints() { return anchorPoints; },
    get linkAnchors() { return linkAnchors; },
    get ready() { return Boolean(state); },
    get documentKey() { return state ? binding.token : undefined; },
    get shellState() { return shellSnapshot; },
    supportsInspection: Boolean(source.bridgeOrigin),
    subscribeInspection(listener) {
      inspectionListeners.add(listener);
      return () => inspectionListeners.delete(listener);
    },
    request(cmd, payload) {
      if (!state) return Promise.reject(new Error('页面桥尚未就绪'));
      const id = crypto.randomUUID();
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          pending.delete(id);
          reject(new Error('页面桥响应超时'));
        }, cmd === 'focusAnchor' ? 16000 : 1500);
        pending.set(id, { resolve, reject, timer });
        send({ type: 'request', id, cmd, payload });
      });
    },
    applyTheme(theme) {
      if (!this.ready || source.themeVia !== 'bridge' || appliedTheme === theme) return;
      appliedTheme = theme;
      void this.request('setTheme', { theme }).catch(() => {});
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
      };
      desiredSafeArea = normalized;
      if (!binding) return;
      const sig = JSON.stringify(normalized);
      if (sig === appliedSafeAreaSig) return;
      appliedSafeAreaSig = sig;
      send({ type: 'safeAreaUpdate', ...normalized });
    },
    reload() {
      loaded = false;
      pendingEarlyAck = null;
      scheduleAckFallback();
      invalidate();
      iframe.src = source.url;
    },
    close() {
      iframe.removeEventListener('load', onLoad);
      iframe.removeEventListener('error', onError);
      window.removeEventListener('message', receive);
      reset(true);
    },
  };
}
export function LiveFrame({ board, source, interactive, mode, bridges, hidden, onStatus }) {
  const ref = useRef(null);
  const theme = useRef(board.theme);
  const controller = useRef(null);
  useLayoutEffect(() => { theme.current = board.theme; }, [board.theme]);
  useLayoutEffect(() => {
    const frame = connect(ref.current, source, () => {
      frame.applyTheme(theme.current);
      bridges.changed();
    }, onStatus, () => notifyLinkAnchors(bridges));
    controller.current = frame;
    const unmount = bridges.mount(board.id, frame);
    return () => {
      frame.close();
      controller.current = null;
      unmount();
    };
  }, [board.id, bridges, source.url, source.bridgeOrigin, source.themeVia, onStatus]);
  useLayoutEffect(() => {
    controller.current?.applyTheme(board.theme);
  }, [board.theme]);

  const key = useBridgeDocument(bridges, board.id);
  useLayoutEffect(() => {
    const frame = controller.current;
    if (!key) return;
    void frame.request('setCanvasTool', { tool: interactive ? mode : 'preview' }).catch(() => {});
    void frame.request('canvas-zoom-shortcuts', { active: interactive }).catch(() => {});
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
        void frame.request('canvas-metrics', { active: interactive, metrics }).catch(() => {});
      }
      if (interactive) animation = requestAnimationFrame(measure);
    }
    measure();
    return () => cancelAnimationFrame(animation);
  }, [key, interactive, mode]);

  const { top, right, bottom, left, isPc } = board.device;
  useLayoutEffect(() => {
    controller.current?.applySafeArea({ top, right, bottom, left, isPc, theme: board.theme });
  }, [key, top, right, bottom, left, isPc, board.theme]);

  return <iframe ref={ref} className="board-live-frame" title={board.title} src={source.url}
    style={hidden ? { position: 'absolute', inset: 0, visibility: 'hidden' } : undefined}
    tabIndex={interactive && !hidden ? 0 : -1} data-interactive={interactive} />;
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
