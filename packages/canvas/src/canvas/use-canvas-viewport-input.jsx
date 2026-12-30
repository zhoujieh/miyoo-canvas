// @ts-check
import { useEffect } from 'react';
import { BRIDGE_COMMANDS } from '@miyoo/schema/bridge-messages';
import { disposeQuietly } from '@miyoo/schema/errors';
import { composingEvent, dispatchCanvasDeleteKeydown, editingEvent, openLayer } from '../review/review-shortcuts.mjs';
import { bindCanvasZoom } from './canvas-zoom-input.mjs';
import { dispatchCanvasSelectAllKeydown } from './top-level-selection.mjs';

export const isSpaceKey = (/** @type {any} */ event) => event.code === 'Space' || event.key === ' ';

export function broadcastBridgeCommand(/** @type {any} */ bridges, /** @type {any} */ cmd, /** @type {any} */ payload = undefined, /** @type {any} */ excludeFrame = null) {
  for (const [, targetFrame] of bridges.entries()) {
    if (!targetFrame?.ready || targetFrame === excludeFrame) continue;
    void disposeQuietly(targetFrame.request(cmd, payload));
  }
}

export function commandZoom(/** @type {any} */ event) {
  if (!event.metaKey || event.ctrlKey || event.altKey) return;
  if (event.key === '0') return 'zoom-fit';
  if (event.key === '-' || event.key === '−') return 'zoom-out';
  if (event.key === '+' || event.key === '=') return 'zoom-in';
}

/**
 * 绑定画布视口级键盘快捷键、空格平移、Cmd/Ctrl 拾取、指针跟踪与滚轮/双指缩放。
 */
export function useCanvasViewportInput(/** @type {any} */ {
  active,
  area,
  bridges,
  canMoveBoards,
  canUndoRedo = canMoveBoards,
  gestureController = null,
  latestRef = null,
  gesture = gestureController?.gestureRef,
  lastPointer = gestureController?.lastPointerRef,
  sectionsRef = null,
  boardResizeRef = null,
  boardDragRef = null,
  flowLinksRef = null,
  guidesRef = null,
  sceneRef = null,
  modelRef = null,
  selectedListRef = null,
  isFreeTextEditingRef = null,
  onSelectAllRef = null,
  onDeleteSelectedRef = null,
  restore = null,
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
    const getSections = () => latestRef?.current?.sections ?? sectionsRef?.current;
    const getBoardResize = () => latestRef?.current?.boardResize ?? boardResizeRef?.current;
    const getBoardDrag = () => latestRef?.current?.boardDrag ?? boardDragRef?.current;
    const getFlowLinks = () => latestRef?.current?.flowLinks ?? flowLinksRef?.current;
    const getGuides = () => latestRef?.current?.guides ?? guidesRef?.current;
    const getScene = () => latestRef?.current?.scene ?? sceneRef?.current;
    const getModel = () => latestRef?.current?.model ?? modelRef?.current ?? null;
    const getSelectedList = () => latestRef?.current?.selectedList ?? selectedListRef?.current ?? [];
    const getFreeTextEditing = () => Boolean(latestRef?.current?.isFreeTextEditing ?? isFreeTextEditingRef?.current);
    const getOnSelectAll = () => latestRef?.current?.onSelectAll ?? onSelectAllRef?.current;
    const getOnDeleteSelected = () => latestRef?.current?.onDeleteSelected ?? onDeleteSelectedRef?.current;
    const getRestore = () => latestRef?.current?.restoreCanvas ?? restore?.current;
    const getZoomTool = () => latestRef?.current?.zoomTool ?? zoomToolRef?.current;
    window.addEventListener('keydown', (/** @type {any} */ event) => {
      if (event.defaultPrevented || composingEvent(event) || editingEvent(event) ||
        document.querySelector('dialog[open]') || event.target.closest?.('[role="menu"]')) return;
      if (event.key === 'Escape') {
        const esc = gestureController?.handleEscape();
        if (esc?.handled) {
          if (esc.clearMarquee) setMarquee(null);
          if (esc.cancelZoomBox) getZoomTool()?.cancelBox?.();
          if (esc.releasePointerId != null && viewport.hasPointerCapture(esc.releasePointerId)) {
            viewport.releasePointerCapture(esc.releasePointerId);
          }
          event.preventDefault();
          return;
        }
        if (!gestureController && (gesture.current?.kind === 'marquee' || gesture.current?.kind === 'zoom')) {
          const current = gesture.current;
          gesture.current = null;
          if (current.kind === 'marquee') setMarquee(null);
          else getZoomTool()?.cancelBox?.();
          if (viewport.hasPointerCapture(current.id)) viewport.releasePointerCapture(current.id);
          event.preventDefault();
          return;
        }
      }
      if (getSections()?.handleKeyDown(event) || getBoardResize()?.handleKeyDown(event)) return;
      if (event.key === 'Escape' && getBoardDrag()?.gestureRef.current) {
        getBoardDrag().stopBoardDrag({ animateBack: true });
        event.preventDefault();
        return;
      }
      if (getFlowLinks()?.handleKeyDown(event, { active, mode: viewport.dataset.mode, hasGuideSelection: Boolean(getGuides()?.selected) })) return;
      if (dispatchCanvasSelectAllKeydown(event, {
        active,
        mode: viewport.dataset.mode,
        isEditing: editingEvent(event),
        isFreeTextEditing: getFreeTextEditing(),
        isComposing: composingEvent(event),
        hasOpenLayer: Boolean(
          openLayer()
          || event.target?.closest?.('[role="menu"], [role="listbox"], [role="dialog"]')
          || document.getElementById('unified-change-sheet-popover'),
        ),
        selectedList: getSelectedList(),
        scene: getScene(),
        model: getModel(),
        onSelectAll: (/** @type {any} */ nextIds) => getOnSelectAll()?.(nextIds),
      })) return;
      if (canMoveBoards && dispatchCanvasDeleteKeydown(event, {
        active,
        mode: viewport.dataset.mode,
        hasGuideSelection: Boolean(getGuides()?.selected),
        selectedCount: getSelectedList().length,
        canDeleteSingle: getSelectedList().some((/** @type {any} */ id) =>
          getScene()?.boards?.some((/** @type {any} */ board) => board.id === id) ||
          getScene()?.elements?.some((/** @type {any} */ el) => el.id === id) ||
          getSections()?.hasSection(id)),
        onDelete: () => getOnDeleteSelected()?.(),
      })) return;
      if (!event.altKey && !event.repeat && event.metaKey !== event.ctrlKey && event.key.toLowerCase() === 'z') {
        // 编辑元素时由原有快捷键分发处理，局部控件先接收按键。
        if (canUndoRedo && (getBoardDrag()?.gestureRef.current?.dragging || (viewport.dataset.mode !== 'edit' &&
            !document.querySelector(':popover-open :is([role="menu"],[role="dialog"],[role="listbox"]), :popover-open:is([role="menu"],[role="dialog"],[role="listbox"])') &&
            getRestore()?.(event.shiftKey)))) event.preventDefault();
        return;
      }
      const command = commandZoom(event);
      if (command) {
        event.preventDefault();
        runZoomCommand(command);
      }
      if (getZoomTool()?.handleKeyDown?.(event)) return;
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
    window.addEventListener('keyup', (/** @type {any} */ event) => {
      if (isSpaceKey(event)) releaseSpace();
      if (event.key === 'Meta' || event.key === 'Control') releaseModPick();
      getZoomTool()?.handleKeyUp?.(event);
    }, options);
    window.addEventListener('blur', () => { releaseSpace(); releaseModPick(); getZoomTool()?.handleBlur?.(); }, options);
    document.addEventListener('visibilitychange', () => { if (document.hidden) { releaseSpace(); releaseModPick(); getZoomTool()?.handleBlur?.(); } }, options);
    viewport.addEventListener('pointermove', (/** @type {any} */ event) => {
      const point = { x: event.clientX, y: event.clientY };
      if (gestureController) gestureController.updatePointer(point);
      else lastPointer.current = point;
    }, options);
    viewport.addEventListener('pointerleave', () => {
      if (gestureController) gestureController.updatePointer(null);
      else lastPointer.current = null;
    }, options);
    const stopZoom = bindCanvasZoom(viewport, {
      pointAt(/** @type {any} */ x, /** @type {any} */ y, /** @type {any} */ event) {
        if (getBoardDrag()?.gestureRef.current?.dragging && event.type !== 'touchstart') return;
        if (event.target.closest?.('[data-canvas-controls]')) return;
        const point = Number.isFinite(x) && Number.isFinite(y) ? { x, y } : lastPointer.current;
        const hit = point && document.elementFromPoint(point.x, point.y);
        if (hit && viewport.contains(hit) && !hit.closest('[data-canvas-controls]')) return point;
      },
      zoom(/** @type {any} */ { x, y, factor, dx, dy }) {
        stopCamera();
        broadcastBridgeCommand(bridges, BRIDGE_COMMANDS.CLEAR_HOVER);
        const rect = viewport.getBoundingClientRect();
        zoomAt((/** @type {any} */ previous) => previous * factor, x - rect.left, y - rect.top, dx, dy);
      },
      pageHeight: () => viewport.clientHeight,
      onTouchStart() {
        getBoardDrag()?.stopBoardDrag();
        setMarquee(null);
        const cancelled = gestureController?.cancelPointer();
        if (cancelled) {
          if (cancelled.releasePointerId != null && viewport.hasPointerCapture(cancelled.releasePointerId)) {
            viewport.releasePointerCapture(cancelled.releasePointerId);
          }
        } else {
          const current = gesture.current;
          gesture.current = null;
          if (current && viewport.hasPointerCapture(current.id)) viewport.releasePointerCapture(current.id);
        }
      },
      onOtherWheel(/** @type {any} */ event) {
        if (event.target.closest?.('[data-canvas-controls], [data-native-live-active="true"]') || event.metaKey || event.ctrlKey) return;
        event.preventDefault();
        if (viewport.hasAttribute('data-space-pan')) return;
        if (!getBoardDrag()?.gestureRef.current?.dragging) pan(-event.deltaX, -event.deltaY);
      },
    });
    return () => { controller.abort(); stopZoom(); releaseSpace(); releaseModPick(); };
  }, [
    active, area, bridges, canMoveBoards, canUndoRedo, gestureController, latestRef, gesture, lastPointer,
    sectionsRef, boardResizeRef, boardDragRef, flowLinksRef, guidesRef,
    sceneRef, modelRef, selectedListRef, isFreeTextEditingRef, onSelectAllRef, onDeleteSelectedRef, restore,
    pan, runZoomCommand, setHostPick, setMarquee, setSpacePan, stopCamera, zoomAt, zoomToolRef,
  ]);
}
