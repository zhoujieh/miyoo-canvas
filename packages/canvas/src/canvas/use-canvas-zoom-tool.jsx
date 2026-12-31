// @ts-check
import { useCallback, useEffect, useRef, useState } from 'react';
import { openLayer } from '../review/review-shortcuts.mjs';
import { animateCamera } from '../ui/motion';
import { measureViewport } from '../workspace/viewport-insets.mjs';
import { clampZoom } from '../flow/flow-adapter';
import { marqueeRect } from './board-selection.mjs';
import {
  computeBoxZoomCamera,
  computeClickZoomCamera,
  createZoomKeySession,
  isZoomDragGesture,
  isZoomToolKeyDown,
  isZoomToolKeyUp,
} from './canvas-zoom-tool.mjs';

/**
 * Figma 原生 `Z` 键框选放大 / 单击定点缩放交互 hook：
 * 负责 Z 键短按持续态与按住临时态（Spring-loaded）、Alt/Option 缩小镜切换、画板 iframe 快捷键透传与拖拽选框缩放动画。
 */
export function useCanvasZoomTool(/** @type {any} */ {
  active,
  mode,
  onMode,
  area,
  adapter,
  behavior,
  clusterZoom,
  gesture,
  isFreeTextEditingRef,
  suppressBoardClick,
  setHostPick,
  stopCamera,
}) {
  const [zoomBox, setZoomBox] = useState(/** @type {any} */ (null));
  const [zoomOutMod, setZoomOutMod] = useState(false);
  const sessionRef = useRef(/** @type {any} */ (null));
  if (!sessionRef.current) sessionRef.current = createZoomKeySession();
  const stateRef = useRef(/** @type {any} */ (null));
  stateRef.current = {
    active, mode, onMode, area, adapter, behavior, clusterZoom, gesture,
    isFreeTextEditingRef, suppressBoardClick, setHostPick, stopCamera,
  };

  const resetForScene = useCallback(() => {
    setZoomBox(null);
    setZoomOutMod(false);
  }, []);

  const cancelBox = useCallback(() => {
    setZoomBox(null);
    const { onMode: switchMode } = stateRef.current;
    if (sessionRef.current.onPointerCancel().exitToPreview) switchMode('preview');
  }, []);

  useEffect(() => {
    if (!active || mode !== 'zoom') {
      setZoomBox(null);
      setZoomOutMod(false);
      if (gesture.current?.kind === 'zoom') gesture.current = null;
      if (!active) sessionRef.current.reset();
    }
  }, [active, mode, gesture]);

  const handleKeyDown = useCallback((/** @type {any} */ event) => {
    const s = stateRef.current;
    if (s.mode === 'zoom' && (event.key === 'Alt' || event.altKey)) setZoomOutMod(true);
    if (!isZoomToolKeyDown(event) || s.isFreeTextEditingRef.current || openLayer()) return false;
    event.preventDefault();
    s.setHostPick(false);
    setZoomOutMod(Boolean(event.altKey));
    const { nextMode } = sessionRef.current.onKeyDown({ mode: s.mode });
    if (nextMode) s.onMode(nextMode);
    return true;
  }, []);

  const handleKeyUp = useCallback((/** @type {any} */ event) => {
    const s = stateRef.current;
    if (event.key === 'Alt' || !event.altKey) setZoomOutMod(false);
    if (isZoomToolKeyUp(event) && sessionRef.current.onKeyUp({ mode: s.mode }).exitToPreview) {
      s.onMode('preview');
    }
  }, []);

  const handleBridgeKeyDown = useCallback(() => {
    const s = stateRef.current;
    if (s.isFreeTextEditingRef.current || openLayer()) return;
    s.setHostPick(false);
    const { nextMode } = sessionRef.current.onKeyDown({ mode: s.mode });
    if (nextMode) s.onMode(nextMode);
  }, []);

  const handleBridgeKeyUp = useCallback(() => {
    const s = stateRef.current;
    if (sessionRef.current.onKeyUp({ mode: s.mode }).exitToPreview) s.onMode('preview');
  }, []);

  const handleBlur = useCallback(() => {
    const s = stateRef.current;
    setZoomOutMod(false);
    if (sessionRef.current.onKeyUp({ mode: s.mode }).exitToPreview) s.onMode('preview');
    sessionRef.current.reset();
  }, []);

  const handlePointerDown = useCallback((/** @type {any} */ event, /** @type {any} */ space) => {
    const s = stateRef.current;
    if (s.mode !== 'zoom' || space) return false;
    if (!event.isPrimary || event.button !== 0 || event.target.closest('[data-canvas-controls]')) return true;
    event.preventDefault();
    s.stopCamera();
    const rect = s.area.current.getBoundingClientRect();
    const start = { x: event.clientX - rect.left, y: event.clientY - rect.top };
    setZoomOutMod(Boolean(event.altKey));
    sessionRef.current.onPointerDown();
    s.gesture.current = { id: event.pointerId, kind: 'zoom', start, current: start, moved: false, altKey: Boolean(event.altKey) };
    event.currentTarget.setPointerCapture(event.pointerId);
    event.currentTarget.focus({ preventScroll: true });
    return true;
  }, []);

  const handlePointerMove = useCallback((/** @type {any} */ event) => {
    const s = stateRef.current;
    if (s.mode === 'zoom') setZoomOutMod(Boolean(event.altKey));
    const previous = s.gesture.current;
    if (!previous || previous.kind !== 'zoom' || previous.id !== event.pointerId) return false;
    const rect = s.area.current.getBoundingClientRect();
    const current = { x: event.clientX - rect.left, y: event.clientY - rect.top };
    previous.altKey = Boolean(event.altKey);
    if (!previous.moved && !isZoomDragGesture(previous.start, current)) return true;
    previous.moved = true;
    previous.current = current;
    setZoomBox(marqueeRect(previous.start, current));
    return true;
  }, []);

  const handlePointerEnd = useCallback((/** @type {any} */ previous, /** @type {any} */ event, /** @type {any} */ options = {}) => {
    const s = stateRef.current;
    setZoomBox(null);
    const rect = s.area.current.getBoundingClientRect();
    const end = (options?.lostCapture && previous.current)
      ? previous.current
      : { x: event.clientX - rect.left, y: event.clientY - rect.top };
    const isBox = previous.moved || isZoomDragGesture(previous.start, end);
    const target = isBox
      ? computeBoxZoomCamera({
          camera: s.adapter.getCamera(),
          box: marqueeRect(previous.start, end),
          viewportLocal: measureViewport(s.area.current).local,
          clamp: clampZoom,
        })
      : computeClickZoomCamera({
          camera: s.adapter.getCamera(),
          anchorX: previous.start.x,
          anchorY: previous.start.y,
          zoomOut: Boolean(event.altKey || previous.altKey),
          clamp: clampZoom,
        });
    s.behavior.current = 'free';
    animateCamera(s.adapter, target, s.clusterZoom, s.area.current, undefined, { pace: 'base', ease: 'ease-out' });
    s.suppressBoardClick.current = true;
    if (sessionRef.current.onPointerEnd().exitToPreview) s.onMode('preview');
  }, []);

  return {
    zoomBox,
    zoomOutMod,
    resetForScene,
    cancelBox,
    handleKeyDown,
    handleKeyUp,
    handleBridgeKeyDown,
    handleBridgeKeyUp,
    handleBlur,
    handlePointerDown,
    handlePointerMove,
    handlePointerEnd,
  };
}
