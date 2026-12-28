// @ts-check
import { useCallback, useEffect, useRef } from 'react';
import {
  CUSTOM_BOARD_MAX_SIZE,
  CUSTOM_BOARD_MIN_HEIGHT,
  CUSTOM_BOARD_MIN_WIDTH,
  resizeRect,
} from './section-model.mjs';
import { boardLocalPosition } from './canvas-guides.mjs';

const coordOf = (/** @type {any} */ node) => (node && Number.isFinite(node.x) && Number.isFinite(node.y)
  ? { x: node.x, y: node.y }
  : null);

/**
 * 自定义尺寸画板 8 向自由缩放交互 hook：
 * - 严格仅对 `board.device.isCustomSize === true` 的自定义画板生效；固定设备预设画板不可拖动缩放；
 * - 拖动过程实时更新宽高与坐标预览，松手原子写盘 `canvas.json`（device）与 `layout.json`（位移/Section 自动外扩）并接入单步撤销栈。
 */
export function useBoardResize(/** @type {any} */ {
  active,
  data,
  model,
  scene,
  mode,
  area,
  camera,
  canMoveBoards,
  propertyHistory,
  suppressBoardClick,
  onPreview,
  onStopCamera,
}) {
  const gestureRef = useRef(/** @type {any} */ (null));
  const stateRef = useRef(/** @type {any} */ (null));
  stateRef.current = {
    active, data, model, scene, mode, area, camera, canMoveBoards,
    propertyHistory, suppressBoardClick, onPreview, onStopCamera,
  };

  const stopGesture = useCallback((/** @type {any} */ { keepPreview = false } = {}) => {
    const drag = gestureRef.current;
    if (!drag) return null;
    gestureRef.current = null;
    cancelAnimationFrame(drag.frame);
    if (drag.viewport?.hasPointerCapture?.(drag.pointerId)) {
      try { drag.viewport.releasePointerCapture(drag.pointerId); } catch { /* 忽略已失效捕获 */ }
    }
    if (drag.target?.hasPointerCapture?.(drag.pointerId)) {
      try { drag.target.releasePointerCapture(drag.pointerId); } catch { /* 忽略已失效捕获 */ }
    }
    if (drag.dragging && !keepPreview) stateRef.current?.onPreview?.(null);
    return drag;
  }, []);

  useEffect(() => {
    if (!active) stopGesture();
    return () => { stopGesture(); };
  }, [active, stopGesture]);

  const computeNextRect = useCallback((/** @type {any} */ drag) => {
    const zoom = drag.zoom > 0 ? drag.zoom : 1;
    const rawDx = (drag.point.x - drag.origin.x) / zoom;
    const rawDy = (drag.point.y - drag.origin.y) / zoom;
    return resizeRect(drag.originFrame, drag.handle, { x: rawDx, y: rawDy }, {
      minW: CUSTOM_BOARD_MIN_WIDTH,
      minH: CUSTOM_BOARD_MIN_HEIGHT,
      maxW: CUSTOM_BOARD_MAX_SIZE,
      maxH: CUSTOM_BOARD_MAX_SIZE,
      snap: drag.snap,
    });
  }, []);

  const schedulePreview = useCallback((/** @type {any} */ drag) => {
    if (drag.frame) return;
    drag.frame = requestAnimationFrame(() => {
      drag.frame = 0;
      const current = gestureRef.current;
      if (!current || !current.dragging) return;
      const nextRect = computeNextRect(current);
      stateRef.current?.onPreview?.({
        id: current.board.id,
        position: nextRect,
        moving: false,
        resizing: true,
        alignment: null,
        spacing: [],
      });
    });
  }, [computeNextRect]);

  const handlePointerDown = useCallback((/** @type {any} */ event, /** @type {any} */ space) => {
    const current = stateRef.current;
    if (!current.canMoveBoards || current.mode !== 'preview' || space || gestureRef.current) return false;
    if (!event.isPrimary || event.button !== 0) return false;
    const handleNode = event.target.closest?.('[data-board-resize-handle]');
    if (!handleNode) return false;
    const id = handleNode.dataset.boardId ?? handleNode.closest?.('[data-board]')?.dataset?.board;
    const board = id ? current.scene?.boards?.find((/** @type {any} */ item) => item.id === id) : null;
    if (!board || !board.device?.isCustomSize) return false;

    const point = { x: event.clientX, y: event.clientY };
    const drag = {
      pointerId: event.pointerId,
      board,
      handle: handleNode.dataset.boardResizeHandle,
      originFrame: { x: board.x, y: board.y, w: board.w, h: board.h },
      origin: point,
      point,
      snap: !event.altKey,
      dragging: false,
      zoom: current.camera.current?.zoom || 1,
      viewport: current.area.current,
      target: event.target,
      frame: 0,
    };
    gestureRef.current = drag;
    try { drag.target.setPointerCapture?.(drag.pointerId); } catch { /* 忽略 */ }
    event.stopPropagation();
    return true;
  }, []);

  const handlePointerMove = useCallback((/** @type {any} */ event) => {
    const drag = gestureRef.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    if (event.pointerType === 'mouse' && event.buttons === 0) {
      stopGesture();
      return;
    }
    drag.point = { x: event.clientX, y: event.clientY };
    drag.snap = !event.altKey;
    if (!drag.dragging) {
      if (Math.hypot(drag.point.x - drag.origin.x, drag.point.y - drag.origin.y) < 4) return;
      stateRef.current.onStopCamera?.();
      drag.dragging = true;
      drag.zoom = stateRef.current.camera.current?.zoom || 1;
      try { drag.viewport?.setPointerCapture?.(drag.pointerId); } catch { /* 忽略 */ }
      if (stateRef.current.suppressBoardClick) stateRef.current.suppressBoardClick.current = true;
    }
    schedulePreview(drag);
  }, [schedulePreview, stopGesture]);

  const handlePointerUp = useCallback(async (/** @type {any} */ event) => {
    if (gestureRef.current?.pointerId !== event.pointerId) return;
    const drag = stopGesture({ keepPreview: true });
    if (!drag?.dragging) {
      stateRef.current?.onPreview?.(null);
      return;
    }
    drag.point = { x: event.clientX, y: event.clientY };
    drag.snap = !event.altKey;
    const nextRect = computeNextRect(drag);
    const { originFrame, board } = drag;
    const unchanged = nextRect.x === originFrame.x && nextRect.y === originFrame.y
      && nextRect.w === originFrame.w && nextRect.h === originFrame.h;
    if (unchanged) {
      stateRef.current?.onPreview?.(null);
      return;
    }

    const current = stateRef.current;
    const rawScene = (current.data?.canvas?.scenes ?? []).find((/** @type {any} */ item) => item.id === board.id);
    if (!rawScene || current.propertyHistory?.pending) {
      current.onPreview?.(null);
      return;
    }
    const baseDevice = rawScene.device && typeof rawScene.device === 'object'
      ? rawScene.device
      : (current.data?.canvas?.defaults?.device && typeof current.data.canvas.defaults.device === 'object'
          ? current.data.canvas.defaults.device
          : {});
    const nextDevice = { ...baseDevice, w: nextRect.w, h: nextRect.h };

    let nodePositionPatch = null;
    if (nextRect.x !== originFrame.x || nextRect.y !== originFrame.y) {
      const existingNode = current.data?.layout?.nodes?.[board.id];
      const localAfter = boardLocalPosition(current.model, board, { x: nextRect.x, y: nextRect.y });
      nodePositionPatch = {
        id: board.id,
        before: coordOf(existingNode),
        after: { x: Math.round(localAfter.x), y: Math.round(localAfter.y) },
      };
    }

    try {
      const result = await current.propertyHistory.save(
        { scene: board.id },
        { device: nextDevice },
        { item: rawScene, etag: current.data?.etags?.canvas },
        { nodePositionPatch, skipAvoidance: true },
      );
      if (result && !result.ok) current.propertyHistory.report?.(result);
    } finally {
      current.onPreview?.(null);
    }
  }, [computeNextRect, stopGesture]);

  const handleKeyDown = useCallback((/** @type {any} */ event) => {
    if (event.key === 'Escape' && gestureRef.current) {
      stopGesture();
      event.preventDefault();
      return true;
    }
    return false;
  }, [stopGesture]);

  const isRecapturable = useCallback((/** @type {any} */ pointerId) => Boolean(
    gestureRef.current?.pointerId === pointerId && gestureRef.current.dragging,
  ), []);

  return {
    handlePointerDown,
    handlePointerMove,
    handlePointerUp,
    stopGesture,
    handleKeyDown,
    isRecapturable,
  };
}
