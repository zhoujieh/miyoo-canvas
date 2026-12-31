// @ts-check
import { BRIDGE_COMMANDS, BRIDGE_PAGE_TYPES } from '@miyoo/schema/bridge-messages';

const EDITABLE_SELECTOR = 'input,textarea,select,[role="textbox"],[role="searchbox"],[role="combobox"],[role="spinbutton"]';
const PREVIEW_INTERACTIVE_BASE_SELECTOR =
  'input,textarea,select,button,a,summary,[role="button"],[role="switch"],[role="checkbox"],[role="tab"],[role="textbox"],[role="searchbox"],[role="combobox"],[role="spinbutton"],[tabindex]';
const PREVIEW_INTERACTIVE_SELECTOR = PREVIEW_INTERACTIVE_BASE_SELECTOR + ',[contenteditable]:not([contenteditable="false"])';
const BASE_OPEN_OVERLAY_SELECTOR = 'dialog[open],[role="dialog"],[aria-modal="true"]';
const FULL_OPEN_OVERLAY_SELECTOR = BASE_OPEN_OVERLAY_SELECTOR + ',[popover]:popover-open';
const NON_TEXT_INPUT_TYPES = new Set(['button', 'checkbox', 'radio', 'file', 'range', 'submit', 'reset', 'image', 'color', 'hidden']);

/** @param {any} event */
export const hasPickModifier = event => Boolean((event.metaKey || event.ctrlKey) && !event.altKey);
/** @param {any} event */
export const isSpaceKey = event => event.code === 'Space' || event.key === ' ';
/** @param {any} event */
export const isZoomWheel = event => Boolean((event.metaKey || event.ctrlKey) && !event.altKey);

/** @param {any} node */
const isTextInputNode = node => {
  if (!node || typeof node !== 'object') return false;
  if (node.isContentEditable === true) return true;
  const tag = String(node.tagName ?? node.localName ?? '').toUpperCase();
  if (tag === 'TEXTAREA') return true;
  if (tag === 'INPUT') return !NON_TEXT_INPUT_TYPES.has(String(node.type ?? node.getAttribute?.('type') ?? 'text').toLowerCase());
  const role = String(node.getAttribute?.('role') ?? node.role ?? '').toLowerCase();
  if (role === 'textbox' || role === 'searchbox' || role === 'spinbutton') return true;
  if (role === 'combobox') return String(node.getAttribute?.('aria-expanded') ?? node['aria-expanded'] ?? '') === 'true';
  return typeof node.isContentEditable !== 'boolean' && Boolean(node.matches?.('[contenteditable]:not([contenteditable="false"])'));
};

/** @param {any} node */
const isEditableNode = node => Boolean(node && typeof node === 'object' && (node.isContentEditable === true ||
  node.matches?.(typeof node.isContentEditable === 'boolean' ? EDITABLE_SELECTOR : EDITABLE_SELECTOR + ',[contenteditable]:not([contenteditable="false"])')));

/** @param {any} event */
const isTextInputEvent = event => {
  const path = typeof event.composedPath === 'function' ? event.composedPath() : null;
  if (path?.length) return path.some(isTextInputNode);
  const target = event.target === window || event.target === document ? document.activeElement : event.target;
  for (let cur = target; cur; cur = cur.parentElement) if (isTextInputNode(cur)) return true;
  return false;
};

/** @param {any} event */
export function isEditableEvent(event) {
  const path = typeof event.composedPath === 'function' ? event.composedPath() : null;
  const primary = path?.find((/** @type {any} */ n) => n && (typeof n.matches === 'function' || typeof n.closest === 'function' || typeof n.isContentEditable === 'boolean'));
  if (primary) {
    if (primary.isContentEditable === true) return true;
    const sel = typeof primary.isContentEditable === 'boolean' ? EDITABLE_SELECTOR : EDITABLE_SELECTOR + ',[contenteditable]:not([contenteditable="false"])';
    return path.some((/** @type {any} */ n) => n && (typeof primary.isContentEditable === 'boolean' ? Boolean(n.matches?.(EDITABLE_SELECTOR)) : isEditableNode(n))) || Boolean(primary.closest?.(sel));
  }
  const target = event.target === window || event.target === document ? document.activeElement : event.target;
  return isEditableNode(target) || Boolean(target?.closest?.(EDITABLE_SELECTOR + ',[contenteditable]:not([contenteditable="false"])'));
}

/** @param {any} node */
function isPreviewInteractiveNode(node) {
  if (!node || typeof node !== 'object' || node === window || node === document) return false;
  if (node === document?.body || node === document?.documentElement) {
    if (node.isContentEditable === true) return true;
    const ce = node.getAttribute?.('contenteditable');
    if (ce !== null && ce !== undefined && String(ce).toLowerCase() !== 'false') return true;
    return Boolean(node.hasAttribute?.('tabindex'));
  }
  if (node.isContentEditable === true) return true;
  const rawCe = node.getAttribute?.('contenteditable');
  if (rawCe !== null && rawCe !== undefined && String(rawCe).toLowerCase() !== 'false') return true;
  const tag = String(node.tagName ?? node.localName ?? '').toLowerCase();
  if (tag === 'input' || tag === 'textarea' || tag === 'select' || tag === 'button' || tag === 'a' || tag === 'summary') {
    return true;
  }
  const role = String(node.getAttribute?.('role') ?? node.role ?? '').toLowerCase();
  if (
    role === 'button' || role === 'switch' || role === 'checkbox' || role === 'tab' ||
    role === 'textbox' || role === 'searchbox' || role === 'combobox' || role === 'spinbutton'
  ) {
    return true;
  }
  if (node.hasAttribute?.('tabindex') || (node.getAttribute?.('tabindex') ?? null) !== null) return true;
  if (node.isContentEditable === false || String(rawCe ?? '').toLowerCase() === 'false') {
    return Boolean(node.matches?.(PREVIEW_INTERACTIVE_BASE_SELECTOR));
  }
  return Boolean(node.matches?.(PREVIEW_INTERACTIVE_SELECTOR));
}

/** @param {any} event */
export function isPreviewInteractiveFocus(event) {
  const path = typeof event?.composedPath === 'function' ? event.composedPath() : null;
  if (Array.isArray(path) && path.length > 0) {
    if (path.some(isPreviewInteractiveNode)) return true;
  } else {
    for (let cur = event?.target; cur; cur = cur.parentElement) {
      if (isPreviewInteractiveNode(cur)) return true;
    }
  }
  const active = typeof document !== 'undefined' ? document?.activeElement : null;
  for (let cur = active; cur; cur = cur.parentElement) {
    if (isPreviewInteractiveNode(cur)) return true;
  }
  return false;
}

/**
 * @param {any} el
 * @param {string} [miyooOverlaySelector]
 */
function isOpenOverlayNode(el, miyooOverlaySelector) {
  if (!el || typeof el !== 'object') return false;
  if (miyooOverlaySelector && el.closest?.(miyooOverlaySelector)) return false;
  if (el.hasAttribute?.('hidden') || el.hasAttribute?.('inert') || el.getAttribute?.('aria-hidden') === 'true') return false;
  const tag = String(el.tagName ?? el.localName ?? '').toLowerCase();
  if (tag === 'dialog' && typeof el.open === 'boolean' && !el.open && !el.hasAttribute?.('open')) return false;
  if (typeof getComputedStyle === 'function') {
    try {
      const cs = getComputedStyle(el);
      if (cs && (cs.display === 'none' || cs.visibility === 'hidden')) return false;
    } catch { /* 忽略非真实 DOM 节点的样式查询降级 */ }
  }
  if (typeof el.getBoundingClientRect === 'function') {
    const r = el.getBoundingClientRect();
    if (r && r.width <= 0 && r.height <= 0) return false;
  }
  return true;
}

/** @param {string} [miyooOverlaySelector] */
export function hasOpenOverlay(miyooOverlaySelector = '[data-miyoo-overlay],[data-miyoo-vscroll]') {
  if (typeof document === 'undefined' || !document) return false;
  if (typeof document.querySelectorAll === 'function') {
    /** @type {any[]} */
    let nodes = [];
    try {
      nodes = Array.from(document.querySelectorAll(FULL_OPEN_OVERLAY_SELECTOR) ?? []);
    } catch {
      try { nodes = Array.from(document.querySelectorAll(BASE_OPEN_OVERLAY_SELECTOR) ?? []); } catch { nodes = []; }
    }
    if (nodes.some(el => isOpenOverlayNode(el, miyooOverlaySelector))) return true;
  }
  if (typeof document.querySelector === 'function') {
    for (const sel of ['dialog[open]', '[role="dialog"]', '[aria-modal="true"]']) {
      try {
        const hit = document.querySelector(sel);
        if (isOpenOverlayNode(hit, miyooOverlaySelector)) return true;
      } catch { /* 忽略不受支持的选择器 */ }
    }
  }
  return false;
}

/**
 * @param {import('./bridge-env.d.ts').BridgeState} state
 */
function createCanvasPointMappers(state) {
  /**
   * @param {number} clientX
   * @param {number} clientY
   */
  function canvasPointToScreen(clientX, clientY) {
    if (!Number.isFinite(clientX) || !Number.isFinite(clientY) || clientX < 0 || clientY < 0 || clientX >= innerWidth || clientY >= innerHeight) return null;
    const x = state.canvasMetrics.x + clientX * state.canvasMetrics.sx;
    const y = state.canvasMetrics.y + clientY * state.canvasMetrics.sy;
    const clip = state.canvasMetrics.clip;
    if (clip && (x < clip.left || x >= clip.right || y < clip.top || y >= clip.bottom)) return null;
    return { x, y };
  }

  /**
   * @param {number} clientX
   * @param {number} clientY
   */
  function zoomScreenPoint(clientX, clientY) {
    if (state.canvasMetrics.clip) return canvasPointToScreen(clientX, clientY);
    if (!Number.isFinite(clientX) || !Number.isFinite(clientY)) return null;
    return { x: state.canvasMetrics.x + clientX * state.canvasMetrics.sx, y: state.canvasMetrics.y + clientY * state.canvasMetrics.sy };
  }

  return { canvasPointToScreen, zoomScreenPoint };
}

/**
 * @param {import('./bridge-env.d.ts').BridgeState} state
 * @param {(event: Event) => void} block
 */
function installMultiTouchClickSuppression(state, block) {
  let multiTouch = false;
  /** @type {any} */
  let touchReset;
  window.addEventListener('touchstart', event => {
    clearTimeout(touchReset);
    if (event.touches.length === 1 && !multiTouch) state.suppressTouchClick = false;
    if (event.touches.length >= 2) multiTouch = true;
  }, true);
  for (const type of /** @type {const} */ (['touchend', 'touchcancel'])) {
    window.addEventListener(type, event => {
      if (!event.touches.length) touchReset = setTimeout(() => { multiTouch = false; }, 0);
    }, true);
  }
  window.addEventListener('pointerup', event => {
    if (state.canvas && state.canvasTool !== 'preview' && multiTouch && event.pointerType === 'touch') {
      state.suppressTouchClick = true;
      block(event);
    }
  }, true);
  window.addEventListener('click', event => {
    if (state.canvas && !state.probingNavigation && state.suppressTouchClick) {
      state.suppressTouchClick = false;
      block(event);
    }
  }, true);
  window.addEventListener('pointerdown', event => {
    if (event.pointerType === 'touch') return;
    state.suppressTouchClick = false;
  }, true);
}

/**
 * @param {import('./bridge-env.d.ts').BridgeState} state
 * @param {(clientX: number, clientY: number) => { x: number, y: number } | null} zoomScreenPoint
 * @param {{
 *   block: (event: Event) => void,
 *   signal: (type: string, detail?: Record<string, unknown>) => void,
 *   getNestedFrames: () => Map<Element, any>,
 *   nestedPost: (record: any, cmd: string, payload?: Record<string, unknown>) => void,
 *   setCanvasHover: (el: Element | null) => void,
 * }} deps
 */
function registerZoomListeners(state, zoomScreenPoint, { block, signal, getNestedFrames, nestedPost, setCanvasHover }) {
  /** @type {{ x: number, y: number, distance: number } | null} */
  let pinch = null;
  /** @type {number | undefined} */
  let gestureScale;
  let lastZoomWheel = -Infinity;

  /** @param {TouchEvent} event */
  function pinchSample(event) {
    if (event.touches?.length !== 2) return null;
    const [a, b] = event.touches;
    const pt = zoomScreenPoint((a.clientX + b.clientX) / 2, (a.clientY + b.clientY) / 2);
    const distance = Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY);
    return pt && distance > 0 ? { ...pt, distance } : null;
  }

  window.addEventListener('wheel', event => {
    if (!state.canvas) return;
    if (state.space || state.hostSpace) {
      setCanvasHover(null);
      block(event);
      return;
    }
    if (state.canvasInteractive && isZoomWheel(event)) {
      const pt = zoomScreenPoint(event.clientX, event.clientY);
      const now = performance.now();
      if (pt && !event.defaultPrevented && (event.cancelable || now - lastZoomWheel <= 160)) {
        lastZoomWheel = now;
        setCanvasHover(null);
        for (const record of getNestedFrames().values()) nestedPost(record, BRIDGE_COMMANDS.CLEAR_HOVER);
        block(event);
        signal(BRIDGE_PAGE_TYPES.CANVAS_ZOOM, { x: pt.x, y: pt.y, deltaY: event.deltaY, deltaMode: event.deltaMode, pageHeight: innerHeight });
        return;
      }
    } else {
      lastZoomWheel = -Infinity;
    }
    if (state.canvasTool !== 'preview') block(event);
  }, { capture: true, passive: false });

  for (const type of /** @type {const} */ (['touchstart', 'touchmove', 'touchend', 'touchcancel'])) {
    window.addEventListener(type, event => {
      if (!state.canvas) return;
      if (state.space || state.hostSpace) {
        setCanvasHover(null);
        block(event);
        return;
      }
      if (state.canvasInteractive) {
        if (type === 'touchstart') {
          if (event.touches.length > 2) {
            if (pinch) {
              block(event);
              state.suppressTouchClick = true;
              setTimeout(() => { state.suppressTouchClick = false; }, 700);
              pinch = null;
            }
            return;
          }
          const sample = pinchSample(event);
          if (sample) {
            pinch = sample;
            gestureScale = undefined;
            setCanvasHover(null);
            block(event);
            return;
          }
        } else if (type === 'touchmove' && pinch) {
          block(event);
          const next = pinchSample(event);
          if (next) {
            signal(BRIDGE_PAGE_TYPES.CANVAS_ZOOM, { x: pinch.x, y: pinch.y, factor: next.distance / pinch.distance, dx: next.x - pinch.x, dy: next.y - pinch.y });
            pinch = next;
          }
          return;
        } else if ((type === 'touchend' || type === 'touchcancel') && pinch) {
          block(event);
          state.suppressTouchClick = true;
          setTimeout(() => { state.suppressTouchClick = false; }, 700);
          pinch = null;
          return;
        }
      }
      if (state.canvasTool !== 'preview') block(event);
    }, { capture: true, passive: false });
  }

  window.addEventListener('gesturestart', (/** @type {any} */ event) => {
    if (!state.canvas || !state.canvasInteractive || !zoomScreenPoint(event.clientX, event.clientY)) return;
    setCanvasHover(null);
    block(event);
    if (!pinch) gestureScale = 1;
  }, { capture: true, passive: false });

  window.addEventListener('gesturechange', (/** @type {any} */ event) => {
    if (!state.canvas || !state.canvasInteractive) return;
    if (pinch) { block(event); return; }
    if (!gestureScale) return;
    block(event);
    const pt = zoomScreenPoint(event.clientX, event.clientY);
    if (!pt || !Number.isFinite(event.scale) || event.scale <= 0) return;
    signal(BRIDGE_PAGE_TYPES.CANVAS_ZOOM, { x: pt.x, y: pt.y, factor: event.scale / gestureScale });
    gestureScale = event.scale;
  }, { capture: true, passive: false });

  window.addEventListener('gestureend', (/** @type {any} */ event) => {
    if (!state.canvas || !state.canvasInteractive) return;
    if (pinch || gestureScale) block(event);
    gestureScale = undefined;
  }, { capture: true, passive: false });
}

/**
 * @param {Pick<import('./bridge-env.d.ts').BridgeEnv, 'channel' | 'miyooOverlaySelector'>} env
 * @param {import('./bridge-env.d.ts').BridgeState} state
 * @param {KeyboardEvent} event
 * @param {{ block: (event: Event) => void, signal: (type: string, detail?: Record<string, unknown>) => void }} deps
 */
function forwardExplicitModifierKey(env, state, event, { block, signal }) {
  const { channel, miyooOverlaySelector } = env;
  if (!state.canvas || !channel || event.isComposing || event.defaultPrevented) return false;
  if (event.isTrusted && !event.repeat && event.metaKey !== event.ctrlKey && !event.altKey && !event.shiftKey &&
      event.key === '.' && !hasOpenOverlay(miyooOverlaySelector)) {
    if (document.documentElement?.matches?.(':hover')) block(event);
    signal(BRIDGE_PAGE_TYPES.SHORTCUT, { key: 'toggle-overlays' });
    return true;
  }
  if (event.composedPath?.().includes(state.host)) return true;
  const input = isEditableEvent(event);
  if (input) return false;
  const key = String(event.key ?? '').toLowerCase();
  if (state.canvasZoomShortcuts && event.isTrusted && event.metaKey && !event.ctrlKey && !event.altKey) {
    const zoom = key === '0' ? 'zoom-fit' : key === '-' || key === '−' ? 'zoom-out'
      : key === '+' || key === '=' ? 'zoom-in' : '';
    if (zoom) {
      block(event);
      signal(BRIDGE_PAGE_TYPES.SHORTCUT, { key: zoom });
      return true;
    }
  }
  if (state.canvasTool === 'edit' && event.isTrusted && key === 'z' && !event.repeat && !event.altKey && !event.shiftKey &&
      event.ctrlKey !== event.metaKey) {
    block(event);
    signal(BRIDGE_PAGE_TYPES.SHORTCUT, { key: 'undo-style' });
    return true;
  }
  if (event.isTrusted && !event.repeat && !event.ctrlKey && !event.metaKey && !event.shiftKey && event.altKey && event.code === 'KeyZ') {
    block(event);
    signal(BRIDGE_PAGE_TYPES.SHORTCUT, { key: 'z' });
    return true;
  }
  return false;
}

/**
 * @param {Pick<import('./bridge-env.d.ts').BridgeEnv, 'channel' | 'miyooOverlaySelector'>} env
 * @param {import('./bridge-env.d.ts').BridgeState} state
 * @param {KeyboardEvent} event
 * @param {{ block: (event: Event) => void, signal: (type: string, detail?: Record<string, unknown>) => void }} deps
 */
function forwardNonPreviewKey(env, state, event, deps) {
  if (!state.canvas || !env.channel || event.isComposing || event.defaultPrevented) return;
  if (forwardExplicitModifierKey(env, state, event, deps)) return;
  if (event.composedPath?.().includes(state.host)) return;
  const { block, signal } = deps;
  const key = String(event.key ?? '').toLowerCase();
  if (event.isTrusted && !event.repeat && key === 'tab' && !event.shiftKey && !event.ctrlKey && !event.metaKey && !event.altKey &&
      !isTextInputEvent(event) && !document.querySelector?.('dialog[open]')) {
    block(event);
    signal(BRIDGE_PAGE_TYPES.SHORTCUT, { key: 'toggle-panels' });
    return;
  }
  const input = isEditableEvent(event);
  if (input && key !== 'escape') return;
  if (event.isTrusted && !input && !event.repeat && !event.ctrlKey && !event.metaKey && !event.shiftKey && !event.altKey && key === 'z') {
    block(event);
    signal(BRIDGE_PAGE_TYPES.SHORTCUT, { key: 'z' });
    return;
  }
  if (event.isTrusted && !event.repeat && !event.ctrlKey && !event.metaKey && !event.altKey && !event.shiftKey &&
      (key === 'escape' || (!input && (key === 'v' || key === 'c')))) {
    block(event);
    signal(BRIDGE_PAGE_TYPES.SHORTCUT, { key });
  } else if (key !== 'tab' && !event.metaKey && !event.ctrlKey) {
    block(event);
  }
}

/**
 * @param {Pick<import('./bridge-env.d.ts').BridgeEnv, 'channel' | 'miyooOverlaySelector'>} env
 * @param {import('./bridge-env.d.ts').BridgeState} state
 * @param {{
 *   block: (event: Event) => void,
 *   signal: (type: string, detail?: Record<string, unknown>) => void,
 *   getNestedFrames: () => Map<Element, any>,
 *   nestedPost: (record: any, cmd: string, payload?: Record<string, unknown>) => void,
 *   setCanvasHover: (el: Element | null) => void,
 *   setCanvasPick: (active: boolean) => void,
 *   setHoveredLinkAnchor: (edgeId: string | null) => void,
 * }} deps
 */
export function installGesturesAndKeys(env, state, deps) {
  const { block, signal, getNestedFrames, nestedPost, setCanvasHover, setCanvasPick, setHoveredLinkAnchor } = deps;
  const { canvasPointToScreen, zoomScreenPoint } = createCanvasPointMappers(state);
  /** @type {WeakSet<object>} */
  const previewGuardedEvents = new WeakSet();

  installMultiTouchClickSuppression(state, block);

  function registerZoomAndKeyListeners() {
    registerZoomListeners(state, zoomScreenPoint, { block, signal, getNestedFrames, nestedPost, setCanvasHover });

    const clearPointerHover = () => {
      state.lastPointerClient = null;
      setCanvasPick(false);
      setCanvasHover(null);
      setHoveredLinkAnchor(null);
    };
    window.addEventListener('pointerout', event => {
      if (!event.relatedTarget) clearPointerHover();
    }, true);
    document.addEventListener?.('mouseleave', clearPointerHover);

    window.addEventListener('keydown', event => {
      if (!state.canvasInteractive || isSpaceKey(event)) return;
      if (state.canvasTool === 'preview') {
        if (!state.space && !state.hostSpace && hasPickModifier(event) && (event.key === 'Meta' || event.key === 'Control')) {
          setCanvasPick(true);
        }
        if (event && typeof event === 'object' && (isPreviewInteractiveFocus(event) || hasOpenOverlay(env.miyooOverlaySelector))) {
          previewGuardedEvents.add(event);
        }
        forwardExplicitModifierKey(env, state, event, { block, signal });
        return;
      }
      forwardNonPreviewKey(env, state, event, { block, signal });
    }, true);

    window.addEventListener('keydown', event => {
      if (!state.canvas || !state.canvasInteractive || state.canvasTool !== 'preview') return;
      if (!env.channel || event.isComposing || event.defaultPrevented || !event.isTrusted || event.repeat) return;
      if (event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) return;
      if (isSpaceKey(event) || event.composedPath?.().includes(state.host)) return;
      const key = String(event.key ?? '').toLowerCase();
      if (key !== 'escape' && key !== 'tab' && key !== 'v' && key !== 'c' && key !== 'z') return;
      if (previewGuardedEvents.has(event) || isPreviewInteractiveFocus(event) || hasOpenOverlay(env.miyooOverlaySelector)) return;
      event.preventDefault();
      signal(BRIDGE_PAGE_TYPES.SHORTCUT, { key: key === 'tab' ? 'toggle-panels' : key });
    });

    window.addEventListener('keydown', event => {
      if (!state.canvas || !state.canvasInteractive || state.canvasTool !== 'edit' || event.defaultPrevented ||
          !event.isTrusted || event.isComposing || event.repeat || event.altKey || !event.shiftKey ||
          event.ctrlKey === event.metaKey || event.key.toLowerCase() !== 'z' ||
          isEditableEvent(event)) return;
      block(event);
      signal(BRIDGE_PAGE_TYPES.SHORTCUT, { key: 'undo-style', redo: true });
    }, true);
  }

  return { canvasPointToScreen, registerZoomAndKeyListeners };
}
