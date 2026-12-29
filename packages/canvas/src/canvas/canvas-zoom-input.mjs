// @ts-check
const listenerOptions = { capture: true, passive: false };

export const isZoomWheel = (/** @type {any} */ event) => (event.metaKey || event.ctrlKey) && !event.altKey;

// Bind in the document receiving the native event so browser zoom can be canceled there.
export function bindCanvasZoom(/** @type {any} */ target, /** @type {any} */ { pointAt, zoom, pageHeight, onTouchStart, onOtherWheel }) {
  /** @type {any} */
  let pinch;
  /** @type {any} */
  let gestureScale;
  let lastWheel = -Infinity;
  let suppressClickUntil = 0;
  const consume = (/** @type {any} */ event) => {
    if (event.cancelable) event.preventDefault();
    event.stopImmediatePropagation();
  };
  const touchSample = (/** @type {any} */ event) => {
    const [a, b] = event.touches;
    if (event.touches.length !== 2) return;
    const point = pointAt((a.clientX + b.clientX) / 2, (a.clientY + b.clientY) / 2, event);
    const distance = Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY);
    if (point && distance > 0) return { ...point, distance };
  };
  const finishTouch = (/** @type {any} */ event) => {
    if (!pinch) return;
    consume(event);
    suppressClickUntil = performance.now() + 700;
    pinch = undefined;
  };
  const handlers = {
    wheel(/** @type {any} */ event) {
      if (!isZoomWheel(event)) {
        lastWheel = -Infinity;
        onOtherWheel?.(event);
        return;
      }
      const point = pointAt(event.clientX, event.clientY, event);
      const now = performance.now();
      if (!point || event.defaultPrevented || (!event.cancelable && now - lastWheel > 160)) return;
      const unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? pageHeight() : 1;
      lastWheel = now;
      consume(event);
      const factor = Math.exp(Math.max(-4, Math.min(4, -event.deltaY * unit * 0.005)));
      if (Number.isFinite(factor) && factor !== 1) zoom({ ...point, factor });
    },
    touchstart(/** @type {any} */ event) {
      if (event.touches.length > 2) { finishTouch(event); return; }
      const sample = touchSample(event);
      if (!sample) return;
      pinch = sample;
      gestureScale = undefined;
      onTouchStart?.();
      consume(event);
    },
    touchmove(/** @type {any} */ event) {
      if (!pinch) return;
      consume(event);
      const next = touchSample(event);
      if (!next) return;
      zoom({ ...pinch, factor: next.distance / pinch.distance, dx: next.x - pinch.x, dy: next.y - pinch.y });
      pinch = next;
    },
    touchend: finishTouch,
    touchcancel: finishTouch,
    gesturestart(/** @type {any} */ event) {
      if (!pointAt(event.clientX, event.clientY, event)) return;
      consume(event);
      if (!pinch) gestureScale = 1;
    },
    gesturechange(/** @type {any} */ event) {
      if (pinch) { consume(event); return; }
      if (!gestureScale) return;
      consume(event);
      const point = pointAt(event.clientX, event.clientY, event);
      if (!point || !Number.isFinite(event.scale) || event.scale <= 0) return;
      zoom({ ...point, factor: event.scale / gestureScale });
      gestureScale = event.scale;
    },
    gestureend(/** @type {any} */ event) {
      if (pinch || gestureScale) consume(event);
      gestureScale = undefined;
    },
    click(/** @type {any} */ event) {
      if ((pinch || performance.now() < suppressClickUntil) &&
        (event.pointerType === 'touch' || event.sourceCapabilities?.firesTouchEvents)) consume(event);
    },
  };
  for (const [type, listener] of Object.entries(handlers)) target.addEventListener(type, listener, listenerOptions);
  return () => {
    for (const [type, listener] of Object.entries(handlers)) target.removeEventListener(type, listener, listenerOptions);
  };
}
