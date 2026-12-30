// @ts-check
import { createStore } from '../lib/create-store.mjs';
import {
  finishMarqueeGesture,
  mergeMarqueeSelection,
  shouldRecaptureMarquee,
} from './board-selection.mjs';

/**
 * @typedef {{ x: number, y: number }} Point2D
 * @typedef {{ left: number, top: number, right?: number, bottom?: number, width?: number, height?: number }} ViewportRect
 * @typedef {{ left: number, top: number, right: number, bottom: number, width: number, height: number }} MarqueeBox
 * @typedef {{ box: MarqueeBox, selection: string[] }} MarqueeState
 * @typedef {{ id: number, kind: 'marquee', additive: boolean, baseSelection: string[], start: Point2D, current: Point2D, moved: boolean, blank: true }} MarqueeGesture
 * @typedef {{ id: number, kind: 'pan', x: number, y: number, moved: boolean, blank: boolean, space: boolean }} PanGesture
 * @typedef {{ id: number, kind: 'zoom', start: Point2D, current: Point2D, moved: boolean, altKey: boolean }} ZoomGesture
 * @typedef {MarqueeGesture | PanGesture | ZoomGesture} CanvasPointerGesture
 * @typedef {{ id?: number, dragging?: boolean, touch?: boolean }} BoardGestureLike
 * @typedef {(start: Point2D, end: Point2D) => { box: MarqueeBox, hits: string[] }} MarqueeHitsResolver
 */

const GESTURE_MOVE_THRESHOLD = 4;

/**
 * 画布瞬态手势纯状态机控制器（零 DOM 全局依赖）：
 * 统一收拢 `gesture`、`spacePan`、`hostPick`、`suppressBoardClick`、`lastPointer`、`marquee` 等瞬态交互状态，
 * 输入标准化指针/键盘事件与视口矩形，输出确定性状态迁移与副作用指令。
 */
export function createCanvasGestureController() {
  /** @type {CanvasPointerGesture | null} */
  let gesture = null;
  /** @type {boolean} */
  let spacePan = false;
  /** @type {boolean} */
  let hostPick = false;
  /** @type {boolean} */
  let suppressBoardClick = false;
  /** @type {Point2D | null} */
  let lastPointer = null;
  /** @type {MarqueeState | null} */
  let marquee = null;

  /** @type {{ current: CanvasPointerGesture | null }} */
  const gestureRef = {
    get current() { return gesture; },
    set current(value) { gesture = value; },
  };

  /** @type {{ current: Point2D | null }} */
  const lastPointerRef = {
    get current() { return lastPointer; },
    set current(value) { lastPointer = value; },
  };

  /** @type {{ current: boolean }} */
  const suppressBoardClickRef = {
    get current() { return suppressBoardClick; },
    set current(value) { suppressBoardClick = Boolean(value); },
  };

  /**
   * @param {boolean} next
   * @param {{ hasSourceFrame?: boolean }} [options]
   */
  function setSpacePan(next, { hasSourceFrame = false } = {}) {
    const activeSpace = Boolean(next);
    /** @type {number | null} */
    let releasePointerId = null;
    let clearPointer = false;
    let cancelZoomBox = false;
    let clearMarquee = false;

    if (activeSpace) {
      clearPointer = true;
      clearMarquee = true;
      cancelZoomBox = true;
      marquee = null;
      if (gesture?.kind === 'marquee' || gesture?.kind === 'zoom') {
        releasePointerId = gesture.id;
        gesture = null;
      }
    }

    const viewportAttr = activeSpace ? 'set' : 'remove';
    if (spacePan === activeSpace && !hasSourceFrame) {
      return {
        changed: false,
        active: activeSpace,
        viewportAttr,
        clearPointer,
        cancelZoomBox,
        clearMarquee,
        releasePointerId,
        broadcast: false,
      };
    }

    spacePan = activeSpace;
    return {
      changed: true,
      active: activeSpace,
      viewportAttr,
      clearPointer,
      cancelZoomBox,
      clearMarquee,
      releasePointerId,
      broadcast: true,
    };
  }

  /**
   * @param {boolean} next
   */
  function setHostPick(next) {
    const activePick = Boolean(next);
    if (hostPick === activePick) {
      return { changed: false, active: activePick, broadcast: false };
    }
    hostPick = activePick;
    return { changed: true, active: activePick, broadcast: true };
  }

  /**
   * @param {{ active: boolean, mode: string }} params
   */
  function syncMode({ active, mode }) {
    if (!active || mode !== 'preview') {
      const hostPickResult = setHostPick(false);
      marquee = null;
      let clearedGesture = false;
      if (gesture?.kind === 'marquee') {
        gesture = null;
        clearedGesture = true;
      }
      return { hostPick: hostPickResult, clearMarquee: true, clearedGesture };
    }
    return {
      hostPick: { changed: false, active: hostPick, broadcast: false },
      clearMarquee: false,
      clearedGesture: false,
    };
  }

  function resetForScene() {
    gesture = null;
    marquee = null;
    suppressBoardClick = false;
    const spaceResult = setSpacePan(false);
    return { spacePan: spaceResult, clearMarquee: true, clearPointer: true };
  }

  /**
   * @param {Point2D | null} point
   */
  function updatePointer(point) {
    lastPointer = point ? { x: point.x, y: point.y } : null;
  }

  /**
   * @param {number} detail
   */
  function consumeBoardClickSuppression(detail) {
    if (!detail || !suppressBoardClick) return false;
    suppressBoardClick = false;
    return true;
  }

  /**
   * @param {boolean} [value]
   */
  function markSuppressBoardClick(value = true) {
    suppressBoardClick = Boolean(value);
  }

  /**
   * @param {{
   *   pointerId: number,
   *   isPrimary?: boolean,
   *   button?: number,
   *   clientX: number,
   *   clientY: number,
   *   shiftKey?: boolean,
   *   viewportRect: ViewportRect,
   *   mode?: string,
   *   space?: boolean,
   *   selectedList?: string[],
   *   blockedByControl?: boolean,
   *   blockedByInteractive?: boolean,
   *   hasAddDraft?: boolean,
   * }} input
   */
  function beginPointer({
    pointerId,
    isPrimary = true,
    button = 0,
    clientX,
    clientY,
    shiftKey = false,
    viewportRect,
    mode = 'preview',
    space = false,
    selectedList = [],
    blockedByControl = false,
    blockedByInteractive = false,
    hasAddDraft = false,
  }) {
    suppressBoardClick = false;
    const clearPointer = mode === 'comment';
    if (!isPrimary || button !== 0 || blockedByControl || (!space && blockedByInteractive)) {
      return {
        handled: false,
        kind: /** @type {null} */ (null),
        pointerId,
        preventDefault: false,
        stopCamera: false,
        capturePointer: false,
        focusViewport: false,
        clearPointer,
      };
    }

    const stopCamera = Boolean(hasAddDraft);
    const preventDefault = Boolean(space);

    if (mode === 'preview' && !space) {
      const start = { x: clientX - viewportRect.left, y: clientY - viewportRect.top };
      gesture = {
        id: pointerId,
        kind: 'marquee',
        additive: Boolean(shiftKey),
        baseSelection: selectedList,
        start,
        current: start,
        moved: false,
        blank: true,
      };
      return {
        handled: true,
        kind: /** @type {'marquee'} */ ('marquee'),
        pointerId,
        preventDefault: false,
        stopCamera,
        capturePointer: true,
        focusViewport: true,
        clearPointer,
      };
    }

    gesture = {
      id: pointerId,
      kind: 'pan',
      x: clientX,
      y: clientY,
      moved: false,
      blank: !space,
      space: Boolean(space),
    };
    return {
      handled: true,
      kind: /** @type {'pan'} */ ('pan'),
      pointerId,
      preventDefault,
      stopCamera,
      capturePointer: true,
      focusViewport: true,
      clearPointer,
    };
  }

  /**
   * @param {{
   *   pointerId: number,
   *   clientX: number,
   *   clientY: number,
   *   viewportRect: ViewportRect,
   *   computeMarqueeHits: MarqueeHitsResolver,
   * }} input
   */
  function movePointer({ pointerId, clientX, clientY, viewportRect, computeMarqueeHits }) {
    const previous = gesture;
    if (!previous || previous.id !== pointerId) return { kind: /** @type {'none'} */ ('none') };

    if (previous.kind === 'marquee') {
      const current = { x: clientX - viewportRect.left, y: clientY - viewportRect.top };
      if (!previous.moved && Math.hypot(current.x - previous.start.x, current.y - previous.start.y) < GESTURE_MOVE_THRESHOLD) {
        return { kind: /** @type {'marquee'} */ ('marquee'), moved: false, marquee: null };
      }
      previous.moved = true;
      previous.current = current;
      const { box, hits } = computeMarqueeHits(previous.start, current);
      const selection = mergeMarqueeSelection(previous.baseSelection, hits, { additive: previous.additive });
      marquee = { box, selection };
      return { kind: /** @type {'marquee'} */ ('marquee'), moved: true, marquee };
    }

    if (previous.kind === 'pan') {
      const dx = clientX - previous.x;
      const dy = clientY - previous.y;
      if (!previous.moved && Math.hypot(dx, dy) < GESTURE_MOVE_THRESHOLD) {
        return { kind: /** @type {'pan'} */ ('pan'), moved: false, dx: 0, dy: 0 };
      }
      gesture = { ...previous, x: clientX, y: clientY, moved: true };
      return { kind: /** @type {'pan'} */ ('pan'), moved: true, dx, dy };
    }

    return { kind: /** @type {'delegated'} */ ('delegated'), gestureKind: previous.kind };
  }

  /**
   * @param {{
   *   pointerId: number,
   *   clientX: number,
   *   clientY: number,
   *   viewportRect: ViewportRect,
   *   lostCapture?: boolean,
   *   mode?: string,
   *   canFreeCanvasChat?: boolean,
   *   inCommentSafeZone?: boolean,
   *   computeMarqueeHits: MarqueeHitsResolver,
   * }} input
   */
  function endPointer({
    pointerId,
    clientX,
    clientY,
    viewportRect,
    lostCapture = false,
    mode = 'preview',
    canFreeCanvasChat = false,
    inCommentSafeZone = false,
    computeMarqueeHits,
  }) {
    const previous = gesture;
    if (!previous || previous.id !== pointerId) return { action: /** @type {'none'} */ ('none') };
    gesture = null;

    if (previous.kind === 'zoom') {
      return { action: /** @type {'zoom-end'} */ ('zoom-end'), previous, lostCapture: Boolean(lostCapture) };
    }

    if (previous.kind === 'marquee') {
      marquee = null;
      /** @type {string[] | null} */
      let committedSelection = null;
      let cleared = false;
      finishMarqueeGesture({
        previous,
        event: { clientX, clientY },
        rect: viewportRect,
        lostCapture: Boolean(lostCapture),
        marqueeHits: computeMarqueeHits,
        suppressBoardClick: suppressBoardClickRef,
        onCommit: /** @param {string[]} nextSelection */ nextSelection => { committedSelection = nextSelection; },
        onClear: () => { cleared = true; },
      });
      if (committedSelection !== null) {
        return { action: /** @type {'marquee-commit'} */ ('marquee-commit'), selection: committedSelection, clearMarquee: true };
      }
      if (cleared) {
        return { action: /** @type {'clear-selection'} */ ('clear-selection'), clearMarquee: true };
      }
      return { action: /** @type {'marquee-noop'} */ ('marquee-noop'), clearMarquee: true };
    }

    if (previous.blank && !previous.moved) {
      if (mode === 'comment' && canFreeCanvasChat && !previous.space) {
        if (inCommentSafeZone) {
          return { action: /** @type {'comment-safe-zone'} */ ('comment-safe-zone'), clearPointer: true };
        }
        return {
          action: /** @type {'free-canvas-chat'} */ ('free-canvas-chat'),
          clientPoint: { x: clientX, y: clientY },
          clearPointer: true,
        };
      }
      return { action: /** @type {'clear-selection'} */ ('clear-selection'), clearMarquee: false };
    }

    return { action: /** @type {'pan-end'} */ ('pan-end') };
  }

  /**
   * @param {number | null} [pointerId]
   */
  function cancelPointer(pointerId = null) {
    if (!gesture || (pointerId != null && gesture.id !== pointerId)) {
      return {
        cancelled: false,
        kind: /** @type {CanvasPointerGesture['kind'] | null} */ (null),
        releasePointerId: /** @type {number | null} */ (null),
        clearMarquee: false,
        cancelZoomBox: false,
      };
    }
    const { id, kind } = gesture;
    gesture = null;
    marquee = null;
    return {
      cancelled: true,
      kind,
      releasePointerId: id,
      clearMarquee: true,
      cancelZoomBox: kind === 'zoom',
    };
  }

  function handleEscape() {
    if (gesture?.kind === 'marquee' || gesture?.kind === 'zoom') {
      const { id, kind } = gesture;
      gesture = null;
      if (kind === 'marquee') marquee = null;
      return {
        handled: true,
        kind,
        releasePointerId: id,
        clearMarquee: kind === 'marquee',
        cancelZoomBox: kind === 'zoom',
      };
    }
    return {
      handled: false,
      kind: /** @type {null} */ (null),
      releasePointerId: /** @type {null} */ (null),
      clearMarquee: false,
      cancelZoomBox: false,
    };
  }

  /**
   * @param {{
   *   pointerId: number,
   *   buttons: number,
   *   boardGesture?: BoardGestureLike | null,
   *   freeRecapture?: boolean,
   *   boardResizeRecapture?: boolean,
   *   sectionsRecapture?: boolean,
   * }} input
   */
  function shouldRecapture({
    pointerId,
    buttons,
    boardGesture = null,
    freeRecapture = false,
    boardResizeRecapture = false,
    sectionsRecapture = false,
  }) {
    return Boolean(
      buttons !== 0 && (
        (boardGesture?.id === pointerId && boardGesture.dragging)
        || (gesture?.kind === 'zoom' && gesture.id === pointerId)
        || shouldRecaptureMarquee(gesture, pointerId, buttons)
        || freeRecapture
        || boardResizeRecapture
        || sectionsRecapture
      ),
    );
  }

  /**
   * @param {{ hasFocus?: boolean, isViewportFocused?: boolean }} [input]
   */
  function shouldKeepSpaceOnBridgeBlur({ hasFocus = false, isViewportFocused = false } = {}) {
    return Boolean(hasFocus && (isViewportFocused || Boolean(gesture?.kind === 'pan' && gesture.space)));
  }

  function getState() {
    return {
      gesture,
      spacePan,
      hostPick,
      suppressBoardClick,
      lastPointer,
      marquee,
    };
  }

  return {
    gestureRef,
    lastPointerRef,
    suppressBoardClickRef,
    getState,
    setSpacePan,
    setHostPick,
    syncMode,
    resetForScene,
    updatePointer,
    consumeBoardClickSuppression,
    markSuppressBoardClick,
    beginPointer,
    movePointer,
    endPointer,
    cancelPointer,
    handleEscape,
    shouldRecapture,
    shouldKeepSpaceOnBridgeBlur,
  };
}

/**
 * 评论模式高频指针坐标外部 Store：下沉跟随鼠标头像渲染并直写 `.canvas-plane` 的 `data-marker-cursor`，避免击穿 `<Canvas>` 全树重绘
 */
export function createCommentPointerStore() {
  const store = createStore({ pointer: /** @type {any} */ (null) });
  let areaEl = /** @type {any} */ (null);
  let isActive = false;
  let currentMode = 'preview';

  const syncAttr = (/** @type {any} */ pt = store.getState().pointer) => {
    if (!areaEl) return;
    const show = Boolean(isActive && currentMode === 'comment' && pt && !pt.frame);
    if (show) areaEl.setAttribute?.('data-marker-cursor', 'true');
    else areaEl.removeAttribute?.('data-marker-cursor');
  };

  return {
    ...store,
    syncContext(/** @type {{ area?: any, active?: boolean, mode?: string }} */ { area, active, mode } = {}) {
      areaEl = area ?? null;
      isActive = Boolean(active);
      currentMode = mode ?? 'preview';
      syncAttr();
    },
    setPointer(/** @type {any} */ nextOrUpdater) {
      const prev = store.getState().pointer;
      const next = typeof nextOrUpdater === 'function' ? nextOrUpdater(prev) : nextOrUpdater;
      if (prev === next || (prev && next && prev.x === next.x && prev.y === next.y && prev.frame === next.frame)) {
        syncAttr(prev);
        return;
      }
      store.setState({ pointer: next }, true);
      syncAttr(next);
    },
  };
}
