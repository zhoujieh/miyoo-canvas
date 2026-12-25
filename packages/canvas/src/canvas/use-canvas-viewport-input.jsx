import { useEffect } from 'react';
import { BRIDGE_COMMANDS } from '@miyoo/schema/bridge-messages';
import { composingEvent, dispatchCanvasDeleteKeydown, editingEvent, openLayer } from '../review/review-tools';
import { bindCanvasZoom } from './canvas-zoom-input.mjs';
import { dispatchCanvasSelectAllKeydown } from './top-level-selection.mjs';

export const isSpaceKey = event => event.code === 'Space' || event.key === ' ';

export function broadcastBridgeCommand(bridges, cmd, payload, excludeFrame = null) {
  for (const [, targetFrame] of bridges.entries()) {
    if (!targetFrame?.ready || targetFrame === excludeFrame) continue;
    void targetFrame.request(cmd, payload).catch(() => {});
  }
}

export function commandZoom(event) {
  if (!event.metaKey || event.ctrlKey || event.altKey) return;
  if (event.key === '0') return 'zoom-fit';
  if (event.key === '-' || event.key === '−') return 'zoom-out';
  if (event.key === '+' || event.key === '=') return 'zoom-in';
}

/**
 * 绑定画布视口级键盘快捷键、空格平移、Cmd/Ctrl 拾取、指针跟踪与滚轮/双指缩放。
 */
export function useCanvasViewportInput({
  active,
  area,
  bridges,
  canMoveBoards,
  canUndoRedo = canMoveBoards,
  gesture,
  lastPointer,
  sectionsRef,
  boardResizeRef,
  boardDragRef,
  flowLinksRef,
  guidesRef,
  sceneRef,
  modelRef = null,
  selectedListRef,
  isFreeTextEditingRef = null,
  onSelectAllRef = null,
  onDeleteSelectedRef,
  restore,
  pan,
  runZoomCommand,
  setHostPick,
  setMarquee,
  setSpacePan,
  stopCamera,
  zoomAt,
  zoomToolRef = null,
}) {
  useEffect(() => {
    if (!active) return;
    const viewport = area.current;
    const controller = new AbortController();
    const options = { capture: true, signal: controller.signal };
    const releaseSpace = () => setSpacePan(false);
    const releaseModPick = () => setHostPick(false);
    window.addEventListener('keydown', event => {
      if (event.defaultPrevented || composingEvent(event) || editingEvent(event) ||
        document.querySelector('dialog[open]') || event.target.closest?.('[role="menu"]')) return;
      if (event.key === 'Escape' && (gesture.current?.kind === 'marquee' || gesture.current?.kind === 'zoom')) {
        const current = gesture.current;
        gesture.current = null;
        if (current.kind === 'marquee') setMarquee(null);
        else zoomToolRef?.current?.cancelBox?.();
        if (viewport.hasPointerCapture(current.id)) viewport.releasePointerCapture(current.id);
        event.preventDefault();
        return;
      }
      if (sectionsRef.current?.handleKeyDown(event) || boardResizeRef.current?.handleKeyDown(event)) return;
      if (event.key === 'Escape' && boardDragRef.current?.gestureRef.current) {
        boardDragRef.current.stopBoardDrag({ animateBack: true });
        event.preventDefault();
        return;
      }
      if (flowLinksRef.current?.handleKeyDown(event, { active, mode: viewport.dataset.mode, hasGuideSelection: Boolean(guidesRef.current?.selected) })) return;
      if (dispatchCanvasSelectAllKeydown(event, {
        active,
        mode: viewport.dataset.mode,
        isEditing: editingEvent(event),
        isFreeTextEditing: Boolean(isFreeTextEditingRef?.current),
        isComposing: composingEvent(event),
        hasOpenLayer: Boolean(
          openLayer()
          || event.target?.closest?.('[role="menu"], [role="listbox"], [role="dialog"]')
          || document.getElementById('unified-change-sheet-popover'),
        ),
        selectedList: selectedListRef.current,
        scene: sceneRef.current,
        model: modelRef?.current ?? null,
        onSelectAll: nextIds => onSelectAllRef?.current?.(nextIds),
      })) return;
      if (canMoveBoards && dispatchCanvasDeleteKeydown(event, {
        active,
        mode: viewport.dataset.mode,
        hasGuideSelection: Boolean(guidesRef.current?.selected),
        selectedCount: selectedListRef.current.length,
        canDeleteSingle: selectedListRef.current.some(id =>
          sceneRef.current.boards?.some(board => board.id === id) ||
          sceneRef.current.elements?.some(el => el.id === id) ||
          sectionsRef.current?.hasSection(id)),
        onDelete: () => onDeleteSelectedRef.current?.(),
      })) return;
      if (!event.altKey && !event.repeat && event.metaKey !== event.ctrlKey && event.key.toLowerCase() === 'z') {
        // 编辑元素时由原有快捷键分发处理，局部控件先接收按键。
        if (canUndoRedo && (boardDragRef.current?.gestureRef.current?.dragging || (viewport.dataset.mode !== 'edit' &&
            !document.querySelector(':popover-open :is([role="menu"],[role="dialog"],[role="listbox"]), :popover-open:is([role="menu"],[role="dialog"],[role="listbox"])') &&
            restore.current(event.shiftKey)))) event.preventDefault();
        return;
      }
      const command = commandZoom(event);
      if (command) {
        event.preventDefault();
        runZoomCommand(command);
      }
      if (zoomToolRef?.current?.handleKeyDown?.(event)) return;
      if ((event.key === 'Meta' || event.key === 'Control') && !event.altKey && (event.metaKey || event.ctrlKey) &&
          viewport.dataset.mode === 'preview' && !viewport.hasAttribute('data-space-pan')) {
        setHostPick(true);
      }
      if (!isSpaceKey(event) || event.altKey || event.ctrlKey || event.metaKey ||
          (!viewport.matches(':hover') && !viewport.contains(event.target)) ||
          (event.target.closest?.('button,a,[role="button"]') && !event.target.closest?.('.board-title, .board-hit-target, .section-title-btn'))) return;
      event.preventDefault();
      releaseModPick();
      setSpacePan(true);
    }, options);
    window.addEventListener('keyup', event => {
      if (isSpaceKey(event)) releaseSpace();
      if (event.key === 'Meta' || event.key === 'Control') releaseModPick();
      zoomToolRef?.current?.handleKeyUp?.(event);
    }, options);
    window.addEventListener('blur', () => { releaseSpace(); releaseModPick(); zoomToolRef?.current?.handleBlur?.(); }, options);
    document.addEventListener('visibilitychange', () => { if (document.hidden) { releaseSpace(); releaseModPick(); zoomToolRef?.current?.handleBlur?.(); } }, options);
    viewport.addEventListener('pointermove', event => {
      lastPointer.current = { x: event.clientX, y: event.clientY };
    }, options);
    viewport.addEventListener('pointerleave', () => { lastPointer.current = null; }, options);
    const stopZoom = bindCanvasZoom(viewport, {
      pointAt(x, y, event) {
        if (boardDragRef.current?.gestureRef.current?.dragging && event.type !== 'touchstart') return;
        if (event.target.closest?.('[data-canvas-controls]')) return;
        const point = Number.isFinite(x) && Number.isFinite(y) ? { x, y } : lastPointer.current;
        const hit = point && document.elementFromPoint(point.x, point.y);
        if (hit && viewport.contains(hit) && !hit.closest('[data-canvas-controls]')) return point;
      },
      zoom({ x, y, factor, dx, dy }) {
        stopCamera();
        broadcastBridgeCommand(bridges, BRIDGE_COMMANDS.CLEAR_HOVER);
        const rect = viewport.getBoundingClientRect();
        zoomAt(previous => previous * factor, x - rect.left, y - rect.top, dx, dy);
      },
      pageHeight: () => viewport.clientHeight,
      onTouchStart() {
        boardDragRef.current?.stopBoardDrag();
        setMarquee(null);
        const current = gesture.current;
        gesture.current = null;
        if (current && viewport.hasPointerCapture(current.id)) viewport.releasePointerCapture(current.id);
      },
      onOtherWheel(event) {
        if (event.target.closest?.('[data-canvas-controls], [data-native-live-active="true"]') || event.metaKey || event.ctrlKey) return;
        event.preventDefault();
        if (viewport.hasAttribute('data-space-pan')) return;
        if (!boardDragRef.current?.gestureRef.current?.dragging) pan(-event.deltaX, -event.deltaY);
      },
    });
    return () => { controller.abort(); stopZoom(); releaseSpace(); releaseModPick(); };
  }, [
    active, area, bridges, canMoveBoards, gesture, lastPointer,
    sectionsRef, boardResizeRef, boardDragRef, flowLinksRef, guidesRef,
    sceneRef, modelRef, selectedListRef, isFreeTextEditingRef, onSelectAllRef, onDeleteSelectedRef, restore,
    pan, runZoomCommand, setHostPick, setMarquee, setSpacePan, stopCamera, zoomAt, zoomToolRef,
  ]);
}
