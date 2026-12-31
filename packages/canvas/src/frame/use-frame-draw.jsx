// @ts-check
import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  computeFrameDrawGeometry,
  formatFrameDimensions,
  isFrameDragThresholdMet,
} from './frame-preset-model.mjs';
import './frame-draw.css';

const INTERACTIVE_TARGET_SELECTOR = '[data-canvas-controls], [data-board], [data-element], [data-section]';

/** @param {any} cam */
function normalizeDrawCamera(cam) {
  if (!cam) return { x: 0, y: 0, zoom: 1 };
  if (Number.isFinite(cam.zoom)) return cam;
  const zoom = Number.isFinite(cam.s) && cam.s > 0 ? cam.s : 1;
  const wx = Number.isFinite(cam.x) ? cam.x : 0;
  const wy = Number.isFinite(cam.y) ? cam.y : 0;
  return { x: -wx * zoom, y: -wy * zoom, zoom };
}

/** @param {any} drag */
function releaseDragCapture(drag) {
  if (!drag?.target?.releasePointerCapture) return;
  try { drag.target.releasePointerCapture(drag.pointerId); } catch { /* 忽略捕获释放异常 */ }
}

/**
 * 画布空白处拖拽绘制 Frame 交互 Hook（8px 网格对齐、最小 64×64、Esc 取消）
 * @param {{
 *   active?: boolean,
 *   mode?: string,
 *   area?: { current: HTMLElement | null } | null,
 *   adapter?: { getCamera?: () => any } | null,
 *   onCreateFrame?: ((rect: { x: number, y: number, w: number, h: number }) => void) | null,
 *   canEditCanvas?: boolean,
 * }} params
 */
export function useFrameDraw({
  active = true,
  mode = 'preview',
  area = null,
  adapter = null,
  onCreateFrame = null,
  canEditCanvas = true,
}) {
  const [previewRect, setPreviewRect] = useState(/** @type {any} */ (null));
  /** @type {import('react').MutableRefObject<any>} */
  const gestureRef = useRef(null);
  const stateRef = useRef({ active, mode, area, adapter, onCreateFrame, canEditCanvas });
  stateRef.current = { active, mode, area, adapter, onCreateFrame, canEditCanvas };

  const cancel = useCallback(() => {
    const drag = gestureRef.current;
    gestureRef.current = null;
    releaseDragCapture(drag);
    setPreviewRect(null);
  }, []);

  const handlePointerDown = useCallback((/** @type {PointerEvent | any} */ event) => {
    const s = stateRef.current;
    if (!s.active || s.mode !== 'frame' || !s.canEditCanvas) return false;
    if (gestureRef.current || !event?.isPrimary || event.button !== 0) return false;
    if (event.target?.closest?.(INTERACTIVE_TARGET_SELECTOR)) return false;
    const host = s.area?.current;
    if (!host || host.hasAttribute?.('data-space-pan')) return false;
    const point = { x: event.clientX, y: event.clientY };
    gestureRef.current = {
      pointerId: event.pointerId,
      origin: point,
      current: point,
      rect: host.getBoundingClientRect(),
      camera: normalizeDrawCamera(s.adapter?.getCamera?.()),
      snap: !event.altKey,
      dragging: false,
      target: host,
    };
    try { host.setPointerCapture?.(event.pointerId); } catch { /* 忽略不支持捕获的节点 */ }
    host.focus?.({ preventScroll: true });
    event.preventDefault?.();
    event.stopPropagation?.();
    return true;
  }, []);

  const handlePointerMove = useCallback((/** @type {PointerEvent | any} */ event) => {
    const drag = gestureRef.current;
    if (!drag || drag.pointerId !== event?.pointerId) return false;
    if (event.pointerType === 'mouse' && event.buttons === 0) {
      cancel();
      return true;
    }
    drag.current = { x: event.clientX, y: event.clientY };
    drag.snap = !event.altKey;
    if (!drag.dragging) {
      if (!isFrameDragThresholdMet(drag.origin, drag.current)) return true;
      drag.dragging = true;
    }
    setPreviewRect(computeFrameDrawGeometry({
      origin: drag.origin,
      current: drag.current,
      rect: drag.rect,
      camera: drag.camera,
      snap: drag.snap,
    }));
    return true;
  }, [cancel]);

  const handlePointerUp = useCallback((/** @type {PointerEvent | any} */ event) => {
    const drag = gestureRef.current;
    if (!drag || drag.pointerId !== event?.pointerId) return false;
    const finalPoint = { x: event.clientX, y: event.clientY };
    const shouldCreate = drag.dragging || isFrameDragThresholdMet(drag.origin, finalPoint);
    const snap = !event.altKey;
    cancel();
    if (!shouldCreate) return true;
    const geometry = computeFrameDrawGeometry({
      origin: drag.origin,
      current: finalPoint,
      rect: drag.rect,
      camera: drag.camera,
      snap,
    });
    stateRef.current.onCreateFrame?.({ ...geometry.worldRect });
    return true;
  }, [cancel]);

  useEffect(() => {
    if (!active || mode !== 'frame' || !canEditCanvas) {
      cancel();
      return undefined;
    }
    const host = area?.current;
    if (!host) return undefined;
    const onDown = (/** @type {PointerEvent} */ event) => { handlePointerDown(event); };
    const onMove = (/** @type {PointerEvent} */ event) => { handlePointerMove(event); };
    const onUp = (/** @type {PointerEvent} */ event) => { handlePointerUp(event); };
    const onCancel = () => { cancel(); };
    const onKeyDown = (/** @type {KeyboardEvent} */ event) => {
      if (event.key === 'Escape' && gestureRef.current) {
        event.preventDefault();
        event.stopPropagation();
        cancel();
      }
    };
    host.addEventListener('pointerdown', onDown);
    host.addEventListener('pointermove', onMove);
    host.addEventListener('pointerup', onUp);
    host.addEventListener('pointercancel', onCancel);
    window.addEventListener('keydown', onKeyDown);
    return () => {
      host.removeEventListener('pointerdown', onDown);
      host.removeEventListener('pointermove', onMove);
      host.removeEventListener('pointerup', onUp);
      host.removeEventListener('pointercancel', onCancel);
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [active, mode, canEditCanvas, area, cancel, handlePointerDown, handlePointerMove, handlePointerUp]);

  return {
    previewRect,
    isDrawing: Boolean(previewRect),
    cancel,
    handlePointerDown,
    handlePointerMove,
    handlePointerUp,
    handlePointerCancel: cancel,
  };
}

/**
 * 画布拖拽拉框创建 Frame 的实时虚线预览与 W × H 尺寸胶囊
 * @param {{ rect?: any }} props
 */
export function FrameDrawPreview({ rect }) {
  if (!rect) return null;
  const box = rect.box ?? rect;
  const left = Number(box.left ?? 0);
  const top = Number(box.top ?? 0);
  const width = Number(box.width ?? 0);
  const height = Number(box.height ?? 0);
  if (!(width > 0) || !(height > 0)) return null;
  const label = rect.label
    ?? formatFrameDimensions(rect.worldRect?.w ?? rect.w ?? width, rect.worldRect?.h ?? rect.h ?? height);

  return (
    <div
      className="frame-draw-preview"
      data-testid="frame-draw-preview"
      style={{ left, top, width, height }}
      aria-hidden="true"
    >
      <span className="frame-draw-size-pill ui-pill" data-testid="frame-draw-size-pill">
        {label}
      </span>
    </div>
  );
}
