// @ts-check
/**
 * 画布相机单一真源外部 Store（`useSyncExternalStore` 兼容）与同帧 DOM 同步原语。
 *
 * 职责边界：
 * - 维护画布相机实时快照 `{ x, y, zoom, moving }`（均为 React Flow / `.canvas-plane` 屏幕平移口径）；
 * - 提供 `syncPlaneCameraVars(plane, viewport)` 在单次 `rAF` 帧内同帧同步写入 `.canvas-plane` 的
 *   `--miyoo-camera-x/y/zoom` 与 `.react-flow__viewport` 的 `style.transform`，消除跨帧相位差；
 * - 提供全量订阅、离散选择器订阅、节流订阅与停稳（settle）订阅，消除滚轮缩放热路径上的 `<Canvas>` 全树重渲染；
 * - 提供纯代数 `worldToScreen` / `worldRectToScreen` / `screenToWorld` 投影工具（零 DOM 回流）。
 */

export const CAMERA_SETTLE_DELAY_MS = 160;

export const DEFAULT_CAMERA_SNAPSHOT = Object.freeze({
  x: 0,
  y: 0,
  zoom: 1,
  moving: false,
});

function finiteNumber(/** @type {any} */ value, /** @type {any} */ fallback) {
  return Number.isFinite(value) ? value : fallback;
}

export function normalizeCameraSnapshot(/** @type {any} */ raw, /** @type {any} */ fallback = DEFAULT_CAMERA_SNAPSHOT) {
  const base = fallback && typeof fallback === 'object' ? fallback : DEFAULT_CAMERA_SNAPSHOT;
  if (!raw || typeof raw !== 'object') {
    return Object.freeze({
      x: finiteNumber(base.x, 0),
      y: finiteNumber(base.y, 0),
      zoom: finiteNumber(base.zoom, 1) > 0 ? base.zoom : 1,
      moving: Boolean(base.moving),
    });
  }
  const rawZoom = raw.zoom ?? raw.s;
  const fallbackZoom = finiteNumber(base.zoom, 1) > 0 ? base.zoom : 1;
  const zoom = Number.isFinite(rawZoom) && rawZoom > 0 ? rawZoom : fallbackZoom;
  return Object.freeze({
    x: finiteNumber(raw.x, finiteNumber(base.x, 0)),
    y: finiteNumber(raw.y, finiteNumber(base.y, 0)),
    zoom,
    moving: typeof raw.moving === 'boolean' ? raw.moving : Boolean(base.moving),
  });
}

export function sameCameraSnapshot(/** @type {any} */ a, /** @type {any} */ b) {
  if (a === b) return true;
  if (!a || !b) return false;
  return a.x === b.x && a.y === b.y && a.zoom === b.zoom && a.moving === b.moving;
}

export function formatViewportTransform(/** @type {any} */ viewport) {
  const normalized = normalizeCameraSnapshot(viewport);
  return `translate(${normalized.x}px,${normalized.y}px) scale(${normalized.zoom})`;
}

/**
 * 在当前帧同步写入 `.canvas-plane` 的 `--miyoo-camera-x/y/zoom` CSS 变量，
 * 并在存在 `.react-flow__viewport` 时同帧对齐其 `style.transform`，确保画板画面与世界锚点层 0 帧相位差。
 */
export function syncPlaneCameraVars(/** @type {any} */ plane, /** @type {any} */ viewport, /** @type {any} */ { syncFlowViewport = true } = {}) {
  if (!plane || !viewport) return null;
  const normalized = normalizeCameraSnapshot(viewport);
  const style = plane.style;
  if (style && typeof style.setProperty === 'function') {
    style.setProperty('--miyoo-camera-x', `${normalized.x}px`);
    style.setProperty('--miyoo-camera-y', `${normalized.y}px`);
    style.setProperty('--miyoo-camera-zoom', String(normalized.zoom));
  }
  if (syncFlowViewport && typeof plane.querySelector === 'function') {
    const flowViewport = plane.querySelector('.react-flow__viewport');
    if (flowViewport?.style) {
      const nextTransform = `translate(${normalized.x}px,${normalized.y}px) scale(${normalized.zoom})`;
      if (flowViewport.style.transform !== nextTransform) {
        flowViewport.style.transform = nextTransform;
      }
    }
  }
  return normalized;
}

/**
 * 纯代数世界点 → 屏幕坐标投影（保留亚像素浮点精度，零 `getBoundingClientRect` 回流）。
 */
export function worldToScreen(/** @type {any} */ worldPt, /** @type {any} */ camera, /** @type {any} */ planeRect = null, /** @type {any} */ offset = null) {
  if (!worldPt || !Number.isFinite(worldPt.x) || !Number.isFinite(worldPt.y)) return null;
  const cam = normalizeCameraSnapshot(camera);
  const planeLeft = finiteNumber(planeRect?.left ?? planeRect?.x, 0);
  const planeTop = finiteNumber(planeRect?.top ?? planeRect?.y, 0);
  const ox = finiteNumber(offset?.x ?? offset?.ox, 0);
  const oy = finiteNumber(offset?.y ?? offset?.oy, 0);
  return {
    x: planeLeft + cam.x + worldPt.x * cam.zoom + ox,
    y: planeTop + cam.y + worldPt.y * cam.zoom + oy,
  };
}

/**
 * 纯代数世界矩形 → 屏幕矩形投影。
 */
export function worldRectToScreen(/** @type {any} */ worldRect, /** @type {any} */ camera, /** @type {any} */ planeRect = null) {
  if (!worldRect || typeof worldRect !== 'object') return null;
  const wx = Number(worldRect.x ?? worldRect.left);
  const wy = Number(worldRect.y ?? worldRect.top);
  const ww = Number(worldRect.w ?? worldRect.width);
  const wh = Number(worldRect.h ?? worldRect.height);
  if (![wx, wy, ww, wh].every(Number.isFinite) || ww < 0 || wh < 0) return null;
  const cam = normalizeCameraSnapshot(camera);
  const planeLeft = finiteNumber(planeRect?.left ?? planeRect?.x, 0);
  const planeTop = finiteNumber(planeRect?.top ?? planeRect?.y, 0);
  const left = planeLeft + cam.x + wx * cam.zoom;
  const top = planeTop + cam.y + wy * cam.zoom;
  const width = ww * cam.zoom;
  const height = wh * cam.zoom;
  return {
    left,
    top,
    right: left + width,
    bottom: top + height,
    width,
    height,
  };
}

/**
 * 纯代数屏幕点 → 世界坐标反投影。
 */
export function screenToWorld(/** @type {any} */ screenPt, /** @type {any} */ camera, /** @type {any} */ planeRect = null) {
  if (!screenPt || !Number.isFinite(screenPt.x) || !Number.isFinite(screenPt.y)) return null;
  const cam = normalizeCameraSnapshot(camera);
  const planeLeft = finiteNumber(planeRect?.left ?? planeRect?.x, 0);
  const planeTop = finiteNumber(planeRect?.top ?? planeRect?.y, 0);
  return {
    x: (screenPt.x - planeLeft - cam.x) / cam.zoom,
    y: (screenPt.y - planeTop - cam.y) / cam.zoom,
  };
}

/**
 * 创建画布相机外部 Store，支持注入定时器与时钟以便单测确定性验证停稳与节流语义。
 */
export function createCanvasCameraStore(
  /** @type {any} */ initial = DEFAULT_CAMERA_SNAPSHOT,
  /** @type {any} */ {
    settleDelayMs = CAMERA_SETTLE_DELAY_MS,
    setTimer = (/** @type {any} */ fn, /** @type {any} */ ms) => setTimeout(fn, ms),
    clearTimer = (/** @type {any} */ id) => clearTimeout(id),
    now = () => (typeof performance !== 'undefined' && typeof performance.now === 'function' ? performance.now() : Date.now()),
  } = {},
) {
  let snapshot = normalizeCameraSnapshot(initial, DEFAULT_CAMERA_SNAPSHOT);
  /** @type {any} */
  let boundPlane = null;
  /** @type {any} */
  let settleTimer = null;
  const listeners = new Set();
  const settledListeners = new Set();

  const resolvedSettleDelay = Number.isFinite(settleDelayMs) && settleDelayMs >= 0
    ? settleDelayMs
    : CAMERA_SETTLE_DELAY_MS;

  function emit() {
    for (const listener of listeners) listener();
  }

  function emitSettled() {
    for (const listener of settledListeners) listener(snapshot);
  }

  function clearSettleTimer() {
    if (settleTimer !== null) {
      clearTimer(settleTimer);
      settleTimer = null;
    }
  }

  function scheduleSettle() {
    clearSettleTimer();
    settleTimer = setTimer(() => {
      settleTimer = null;
      if (!snapshot.moving) {
        emitSettled();
        return;
      }
      snapshot = Object.freeze({ ...snapshot, moving: false });
      emit();
      emitSettled();
    }, resolvedSettleDelay);
  }

  function getSnapshot() {
    return snapshot;
  }

  function subscribe(/** @type {any} */ listener) {
    if (typeof listener !== 'function') return () => {};
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  }

  function subscribeSelector(/** @type {any} */ selector, /** @type {any} */ listener, /** @type {any} */ equalityFn = Object.is) {
    if (typeof selector !== 'function' || typeof listener !== 'function') return () => {};
    let previous = selector(snapshot);
    return subscribe(() => {
      const next = selector(snapshot);
      if (equalityFn(previous, next)) return;
      const prev = previous;
      previous = next;
      listener(next, prev, snapshot);
    });
  }

  function subscribeThrottled(/** @type {any} */ listener, /** @type {any} */ { intervalMs = 50, leading = true, trailing = true } = {}) {
    if (typeof listener !== 'function') return () => {};
    const interval = Number.isFinite(intervalMs) && intervalMs > 0 ? intervalMs : 50;
    let lastCalled = -Infinity;
    /** @type {any} */
    let pendingTimer = null;
    let hasTrailing = false;

    const invoke = () => {
      lastCalled = now();
      hasTrailing = false;
      listener(snapshot);
    };

    const unsub = subscribe(() => {
      const current = now();
      const elapsed = current - lastCalled;
      if (elapsed >= interval) {
        if (pendingTimer !== null) {
          clearTimer(pendingTimer);
          pendingTimer = null;
        }
        if (leading || lastCalled !== -Infinity) {
          invoke();
          return;
        }
      }
      if (!trailing) return;
      hasTrailing = true;
      if (pendingTimer === null) {
        const remaining = lastCalled === -Infinity ? interval : Math.max(0, interval - elapsed);
        pendingTimer = setTimer(() => {
          pendingTimer = null;
          if (hasTrailing) invoke();
        }, remaining);
      }
    });

    return () => {
      unsub();
      if (pendingTimer !== null) {
        clearTimer(pendingTimer);
        pendingTimer = null;
      }
      hasTrailing = false;
    };
  }

  function subscribeSettled(/** @type {any} */ listener, /** @type {any} */ { delayMs = null } = {}) {
    if (typeof listener !== 'function') return () => {};
    if (delayMs === null || delayMs === resolvedSettleDelay) {
      settledListeners.add(listener);
      return () => {
        settledListeners.delete(listener);
      };
    }
    const customDelay = Number.isFinite(delayMs) && delayMs >= 0 ? delayMs : resolvedSettleDelay;
    /** @type {any} */
    let timer = null;
    let lastCoords = { x: snapshot.x, y: snapshot.y, zoom: snapshot.zoom };
    const unsub = subscribe(() => {
      const coordsChanged = snapshot.x !== lastCoords.x || snapshot.y !== lastCoords.y || snapshot.zoom !== lastCoords.zoom;
      lastCoords = { x: snapshot.x, y: snapshot.y, zoom: snapshot.zoom };
      if (!coordsChanged && snapshot.moving) return;
      if (timer !== null) clearTimer(timer);
      if (!snapshot.moving && !coordsChanged) {
        timer = null;
        listener(snapshot);
        return;
      }
      timer = setTimer(() => {
        timer = null;
        listener(snapshot);
      }, customDelay);
    });
    return () => {
      unsub();
      if (timer !== null) {
        clearTimer(timer);
        timer = null;
      }
    };
  }

  function bindPlane(/** @type {any} */ plane) {
    boundPlane = plane ?? null;
  }

  function unbindPlane(/** @type {any} */ plane) {
    if (!plane || boundPlane === plane) boundPlane = null;
  }

  function update(/** @type {any} */ viewport, /** @type {any} */ { plane = undefined, moving = undefined, syncDom = true, syncFlowViewport = true } = {}) {
    const targetPlane = plane !== undefined ? plane : boundPlane;
    const base = normalizeCameraSnapshot(viewport, snapshot);
    const coordsChanged = base.x !== snapshot.x || base.y !== snapshot.y || base.zoom !== snapshot.zoom;
    const planeMoving = Boolean(targetPlane?.hasAttribute?.('data-camera-moving'));
    const nextMoving = typeof moving === 'boolean'
      ? moving
      : (planeMoving || coordsChanged || snapshot.moving);
    const next = Object.freeze({
      x: base.x,
      y: base.y,
      zoom: base.zoom,
      moving: nextMoving,
    });

    if (syncDom && targetPlane) {
      syncPlaneCameraVars(targetPlane, next, { syncFlowViewport });
    }

    const wasMoving = snapshot.moving;
    const changed = !sameCameraSnapshot(snapshot, next);
    if (changed) {
      snapshot = next;
    }

    if (nextMoving) {
      scheduleSettle();
    } else {
      clearSettleTimer();
    }

    if (changed) {
      emit();
    }
    if (wasMoving && !nextMoving) {
      emitSettled();
    }
    return snapshot;
  }

  function setMoving(/** @type {any} */ moving) {
    const nextMoving = Boolean(moving);
    if (nextMoving) {
      if (!snapshot.moving) {
        snapshot = Object.freeze({ ...snapshot, moving: true });
        emit();
      }
      scheduleSettle();
      return snapshot;
    }
    clearSettleTimer();
    if (!snapshot.moving) return snapshot;
    snapshot = Object.freeze({ ...snapshot, moving: false });
    emit();
    emitSettled();
    return snapshot;
  }

  function reset(/** @type {any} */ next = DEFAULT_CAMERA_SNAPSHOT) {
    clearSettleTimer();
    const normalized = normalizeCameraSnapshot({ ...next, moving: false }, DEFAULT_CAMERA_SNAPSHOT);
    if (sameCameraSnapshot(snapshot, normalized)) return snapshot;
    snapshot = normalized;
    emit();
    return snapshot;
  }

  function dispose() {
    clearSettleTimer();
    boundPlane = null;
    listeners.clear();
    settledListeners.clear();
  }

  return {
    getSnapshot,
    getCamera: getSnapshot,
    subscribe,
    subscribeSelector,
    subscribeThrottled,
    subscribeSettled,
    bindPlane,
    unbindPlane,
    getPlane: () => boundPlane,
    update,
    setMoving,
    reset,
    dispose,
  };
}

export const canvasCameraStore = createCanvasCameraStore();
