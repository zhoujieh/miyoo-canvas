// @ts-check
import { BRIDGE_PAGE_TYPES } from '@miyoo/schema/bridge-messages';
import { hasPickModifier } from './gestures-zoom.js';
import { pickedElement, pickedElementFromNode } from './selection-describe.js';

const BOUNDARY_EVENT_TYPES = [
  'pointerdown', 'pointerup', 'pointermove', 'mousedown', 'mouseup',
  'click', 'dblclick', 'auxclick', 'contextmenu', 'touchstart', 'touchmove', 'touchend', 'wheel',
];

const SELECTION_EVENT_TYPES = [
  'pointerdown', 'pointerup', 'mousedown', 'mouseup',
  'pointermove', 'click', 'dblclick', 'auxclick', 'contextmenu', 'dragstart',
];

/**
 * @param {any} event
 * @param {import('./bridge-env.d.ts').BridgeState} state
 */
export function canvasHit(event, state) {
  if (state.canvasTool === 'preview' || state.space || state.restoring) return true;
  if (!state.canvasInteractive || !state.canvasMetrics.clip) return false;
  const points = event.touches?.length ? [...event.touches] : event.changedTouches?.length ? [...event.changedTouches] : [event];
  return points.every(pt => {
    let x = pt.clientX;
    let y = pt.clientY;
    if (!Number.isFinite(x) || !Number.isFinite(y) || x < 0 || y < 0 || x >= innerWidth || y >= innerHeight) return false;
    const screenX = state.canvasMetrics.x + x * state.canvasMetrics.sx;
    const screenY = state.canvasMetrics.y + y * state.canvasMetrics.sy;
    const c = state.canvasMetrics.clip;
    if (!c || screenX < c.left || screenX >= c.right || screenY < c.top || screenY >= c.bottom) return false;
    const hit = document.elementFromPoint(x, y);
    const target = event.target;
    if (target instanceof Element && hit && target !== hit && !target.contains(hit) && !hit.contains(target)) return false;
    /** @type {Window} */
    let child = window;
    try {
      while (child !== child.parent) {
        const element = /** @type {HTMLElement | null} */ (child.frameElement);
        if (!element) break;
        const rect = element.getBoundingClientRect();
        const sx = rect.width / element.offsetWidth;
        const sy = rect.height / element.offsetHeight;
        x = rect.left + (element.clientLeft + x) * sx;
        y = rect.top + (element.clientTop + y) * sy;
        if (element.ownerDocument.elementFromPoint(x, y) !== element) return false;
        child = child.parent;
      }
    } catch { /* 跨源父帧仅校验可见边界 */ }
    return true;
  });
}

/**
 * @param {{
 *   state: import('./bridge-env.d.ts').BridgeState,
 *   setCanvasHover: (el: Element | null) => void,
 *   block: (event: Event) => void,
 * }} ctx
 */
export function installViewportBoundaryGuards({ state, setCanvasHover, block }) {
  for (const type of BOUNDARY_EVENT_TYPES) {
    window.addEventListener(type, event => {
      if (!state.canvas || state.probingNavigation || event.composedPath().includes(state.host)) return;
      if (!canvasHit(event, state)) {
        setCanvasHover(null);
        block(event);
      }
    }, { capture: true, passive: false });
  }
}

/**
 * @param {{
 *   state: import('./bridge-env.d.ts').BridgeState,
 *   signal: (type: string, detail?: Record<string, unknown>) => void,
 *   resolveExpandableTarget?: (rawTarget: any) => any,
 *   buildExpandableElementInfo?: (node: any, sel: string) => any,
 * }} ctx
 */
export function installContextMenuListeners({ state, signal, resolveExpandableTarget, buildExpandableElementInfo }) {
  /** @param {any} event */
  function contextMenuTarget(event) {
    const pointHit = Number.isFinite(event?.clientX) && Number.isFinite(event?.clientY)
      ? document.elementFromPoint?.(event.clientX, event.clientY)
      : null;
    const rawTarget = (pointHit?.nodeType === 1 ? pointHit : pointHit?.parentElement)
      ?? event?.composedPath?.().find((/** @type {any} */ node) => node?.nodeType === 1)
      ?? (event?.target?.nodeType === 1 ? event.target : event?.target?.parentElement)
      ?? null;
    const hit = resolveExpandableTarget?.(rawTarget);
    return hit ? buildExpandableElementInfo?.(hit.node, hit.selector) ?? null : null;
  }

  /** @param {MouseEvent} event */
  function reportContextMenu(event) {
    if (!state.binding || event.defaultPrevented) return;
    event.preventDefault();
    const element = contextMenuTarget(event);
    signal(BRIDGE_PAGE_TYPES.CONTEXTMENU, {
      x: event.clientX,
      y: event.clientY,
      ...(element ? { element } : {}),
    });
  }

  window.addEventListener('contextmenu', event => {
    if (state.canvasTool !== 'preview') reportContextMenu(event);
  }, true);
  window.addEventListener('contextmenu', event => {
    if (state.canvasTool === 'preview') reportContextMenu(event);
  });
}

/**
 * @param {any} ctx
 * @param {string} type
 * @param {any} event
 * @param {{ previewDownClient: { x: number, y: number } | null }} track
 */
function handlePreviewPointerEvent(ctx, type, event, track) {
  const {
    state, miyooOverlaySelector, block, signal, canvasPointToScreen,
    getNestedFrames, findMatchingLinkAnchor, setHoveredLinkAnchor,
    setCanvasPick, setCanvasHover, selectForEdit,
  } = ctx;

  if (type === 'pointermove') {
    state.lastPointerClient = Number.isFinite(event.clientX) && Number.isFinite(event.clientY)
      ? { x: event.clientX, y: event.clientY }
      : null;
    const inClip = !state.canvasMetrics.clip || Boolean(canvasPointToScreen(event.clientX, event.clientY));
    if (state.canvasInteractive && hasPickModifier(event) && inClip) {
      setHoveredLinkAnchor(null);
      setCanvasPick(true);
      const hit = event.composedPath().find((/** @type {any} */ node) => node instanceof Element);
      const el = hit && !getNestedFrames().has(hit) ? pickedElementFromNode(hit, miyooOverlaySelector) : null;
      setCanvasHover(el);
    } else {
      setCanvasPick(false);
      const hit = state.canvasInteractive && inClip
        ? event.composedPath().find((/** @type {any} */ node) => node instanceof Element)
        : null;
      const match = hit && !hit.closest?.(miyooOverlaySelector) ? findMatchingLinkAnchor?.(hit) : null;
      setHoveredLinkAnchor(match?.id ?? null);
    }
    return;
  }

  const primary = event.button === 0 || (type === 'pointerup' && event.pointerType === 'touch');
  const modifierActive = state.canvasInteractive && hasPickModifier(event);
  if ((primary && modifierActive) || (state.modifierPickPress && type !== 'contextmenu')) {
    if (type === 'pointerdown' || type === 'mousedown') {
      state.modifierPickPress = true;
      block(event);
      return;
    }
    const picking = type === 'click' || type === 'auxclick' || (type === 'pointerup' && event.pointerType === 'touch');
    if (!picking || (type === 'click' && event.pointerType === 'touch')) {
      block(event);
      return;
    }
    if (type === 'pointerup' && event.pointerType === 'touch') {
      state.suppressTouchClick = true;
      setTimeout(() => { state.suppressTouchClick = false; }, 700);
    }
    if (type === 'click' || type === 'auxclick' || type === 'pointerup') state.modifierPickPress = false;
    block(event);
    const el = pickedElement(event, miyooOverlaySelector);
    setCanvasHover(null);
    setCanvasPick(false);
    if (el) selectForEdit(el, undefined, false, { enterEdit: true });
    return;
  }

  if (state.canvasInteractive && event.button === 0 && (type === 'pointerdown' || type === 'click')) {
    if (type === 'pointerdown') {
      track.previewDownClient = { x: event.clientX, y: event.clientY };
      const pt = canvasPointToScreen(event.clientX, event.clientY);
      if (pt) signal(BRIDGE_PAGE_TYPES.CANVAS_POINTER, { x: Math.round(pt.x), y: Math.round(pt.y), phase: 'down' });
    } else {
      const moved = track.previewDownClient
        ? Math.hypot(event.clientX - track.previewDownClient.x, event.clientY - track.previewDownClient.y)
        : 0;
      track.previewDownClient = null;
      if (moved <= 12) {
        const pt = canvasPointToScreen(event.clientX, event.clientY);
        if (pt) signal(BRIDGE_PAGE_TYPES.CANVAS_POINTER, { x: Math.round(pt.x), y: Math.round(pt.y), phase: 'click' });
      }
    }
  }

  if (type === 'click' && event.button === 0 && !event.altKey && !event.shiftKey && !event.defaultPrevented && state.canvasInteractive) {
    const target = event.composedPath().find((/** @type {any} */ node) => node instanceof Element);
    const match = target && !target.closest?.(miyooOverlaySelector) ? findMatchingLinkAnchor?.(target) : null;
    if (match) {
      setHoveredLinkAnchor(null);
      block(event);
      signal(BRIDGE_PAGE_TYPES.FOLLOW_LINK, { edgeId: match.id });
    }
  }
}

/** @param {any} ctx */
export function installSelectionPointerListeners(ctx) {
  const {
    state, miyooOverlaySelector, block, signal, describe,
    setCanvasHover, setCanvasPick, setHoveredLinkAnchor, addAnnotationAt, selectForHit,
  } = ctx;

  window.addEventListener('pointermove', event => {
    if (!state.canvas || state.canvasTool === 'preview' || state.space || state.hostSpace || state.restoring || event.composedPath().includes(state.host)) return;
    const el = state.canvasTool === 'comment'
      ? pickedElement(event, miyooOverlaySelector)
      : event.composedPath().find(node => node instanceof Element);
    if (state.canvasHover === el) return;
    signal(BRIDGE_PAGE_TYPES.INSPECT_HOVER, { element: el ? describe(el, undefined, false) : null });
  }, true);

  /** @type {{ previewDownClient: { x: number, y: number } | null }} */
  const track = { previewDownClient: null };
  for (const type of SELECTION_EVENT_TYPES) {
    window.addEventListener(type, (/** @type {any} */ event) => {
      if (!state.canvas || state.restoring || state.probingNavigation || event.composedPath().includes(state.host)) return;
      if (state.space || state.hostSpace) {
        setCanvasHover(null);
        setCanvasPick(false);
        setHoveredLinkAnchor(null);
        block(event);
        return;
      }
      if (state.canvasTool === 'preview') {
        handlePreviewPointerEvent(ctx, type, event, track);
        return;
      }
      const picking = type === 'click' || (type === 'pointerup' && event.pointerType === 'touch');
      if (type !== 'pointermove' && !picking) { block(event); return; }
      if (type === 'click' && event.pointerType === 'touch') { block(event); return; }
      if (type === 'pointerup' && event.pointerType === 'touch') {
        state.suppressTouchClick = true;
        setTimeout(() => { state.suppressTouchClick = false; }, 700);
      }
      const el = state.canvasTool === 'comment'
        ? pickedElement(event, miyooOverlaySelector)
        : event.composedPath().find((/** @type {any} */ node) => node instanceof Element);
      block(event);
      if (type === 'pointermove') {
        setCanvasHover(el);
      } else if (el && state.canvasTool === 'comment') {
        setCanvasHover(null);
        addAnnotationAt(el, event.clientX, event.clientY);
      } else if (el) {
        selectForHit(pickedElement(event, miyooOverlaySelector));
      }
    }, { capture: true, passive: false });
  }
}
