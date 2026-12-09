import React, { useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react';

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

function validState(state, sandboxed) {
  return state && state.sandboxed === sandboxed && typeof state.route === 'string' &&
    Number.isFinite(state.scrollX) && Number.isFinite(state.scrollY) &&
    Number.isFinite(state.viewport?.w) && state.viewport.w > 0 &&
    Number.isFinite(state.viewport?.h) && state.viewport.h > 0;
}

function connect(iframe, source, changed) {
  const frameId = crypto.randomUUID();
  const pending = new Map();
  const inspectionListeners = new Set();
  let binding;
  let loaded = false;
  let space = false;
  let state;
  let appliedTheme;
  let anchorPoints = {};
  const plane = iframe.closest('.canvas-plane');
  function setSpace(active) {
    if (active || space) plane?.toggleAttribute('data-space-pan', active);
    space = active;
  }

  function send(data) {
    iframe.contentWindow.postMessage({ channel, frameId, token: binding.token, ...data }, binding.target);
  }

  function reset() {
    binding = undefined;
    state = undefined;
    appliedTheme = undefined;
    anchorPoints = {};
    setSpace(false);
    for (const request of pending.values()) {
      clearTimeout(request.timer);
      request.reject(new Error('页面桥已断开'));
    }
    pending.clear();
  }

  function invalidate() {
    reset();
    iframe.dataset.miyooBridge = source.bridgeOrigin ? 'waiting' : 'disabled';
    changed();
  }

  function onLoad() {
    loaded = true;
    invalidate();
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
      return;
    }
    if (!binding || event.origin !== binding.origin || data.frameId !== frameId || data.token !== binding.token) return;
    if (data.type === 'pagehide') {
      invalidate();
    } else if (data.type === 'state' && validState(data.state, binding.origin === 'null')) {
      state = data.state;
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
    }
  }

  iframe.addEventListener('load', onLoad);
  if (source.bridgeOrigin) window.addEventListener('message', receive);

  return {
    get state() { return state; },
    get anchorPoints() { return anchorPoints; },
    get ready() { return Boolean(state); },
    get documentKey() { return state ? binding.token : undefined; },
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
    reload() {
      reset();
      loaded = false;
      iframe.dataset.miyooBridge = source.bridgeOrigin ? 'waiting' : 'disabled';
      iframe.src = source.url;
      changed();
    },
    close() {
      iframe.removeEventListener('load', onLoad);
      window.removeEventListener('message', receive);
      reset();
    },
  };
}

export function LiveFrame({ board, source, interactive, mode, bridges }) {
  const ref = useRef(null);
  const theme = useRef(board.theme);
  const controller = useRef(null);
  useLayoutEffect(() => { theme.current = board.theme; }, [board.theme]);
  useLayoutEffect(() => {
    const frame = connect(ref.current, source, () => {
      frame.applyTheme(theme.current);
      bridges.changed();
    });
    controller.current = frame;
    const unmount = bridges.mount(board.id, frame);
    return () => {
      frame.close();
      controller.current = null;
      unmount();
    };
  }, [board.id, bridges, source.url, source.bridgeOrigin, source.themeVia]);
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
      const plane = node.closest('.canvas-plane').getBoundingClientRect();
      const left = document.querySelector('.desktop-panel--left:not([inert])')?.getBoundingClientRect();
      const right = document.querySelector('.desktop-panel--right:not([inert])')?.getBoundingClientRect();
      const metrics = {
        x: rect.left, y: rect.top, sx: rect.width / node.clientWidth, sy: rect.height / node.clientHeight,
        dpr: window.devicePixelRatio || 1,
        clip: {
          left: Math.max(0, plane.left, left?.right ?? 0), right: Math.min(innerWidth, plane.right, right?.left ?? innerWidth),
          top: Math.max(0, plane.top), bottom: Math.min(innerHeight, plane.bottom),
        },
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

  return <iframe ref={ref} className="board-live-frame" title={board.title} src={source.url}
    tabIndex={interactive ? 0 : -1} data-interactive={interactive} />;
}
