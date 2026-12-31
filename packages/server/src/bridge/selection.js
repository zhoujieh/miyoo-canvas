// @ts-check
import { BRIDGE_COMMANDS, BRIDGE_PAGE_TYPES } from '@miyoo/schema/bridge-messages';
import { buildSafeSelector } from './anchor-fingerprint.js';
import {
  hasOpenOverlay,
  hasPickModifier,
  installGesturesAndKeys,
  isEditableEvent,
  isPreviewInteractiveFocus,
  isSpaceKey,
} from './gestures-zoom.js';
import { createCommentPointerController } from './selection-comment-pointer.js';
import { describeElement, pickedElementFromNode } from './selection-describe.js';
import {
  canvasHit,
  installContextMenuListeners,
  installSelectionPointerListeners,
  installViewportBoundaryGuards,
} from './selection-events.js';

/**
 * @param {import('./bridge-env.d.ts').BridgeState} state
 * @param {string} accentBlue
 */
function ensureOverlaySurfaceMounted(state, accentBlue) {
  if (state.host) return;
  state.host = document.createElement('miyoo-review-surface');
  const shadow = state.host.attachShadow({ mode: 'open' });
  const style = document.createElement('style');
  state.host.setAttribute('data-miyoo-overlay', '');
  state.host.setAttribute('aria-hidden', 'true');
  style.textContent = `:host{all:initial;--review-bubble-blue:${accentBlue};position:fixed;inset:0;z-index:2147483647;pointer-events:none}*{box-sizing:border-box}
    .measure{position:fixed;pointer-events:none;overflow:hidden;inset:0}
    .measure-area{position:fixed;pointer-events:none;overflow:hidden}
    .measure-label{position:fixed;pointer-events:none;max-width:min(180px,100vw);overflow:hidden;text-overflow:ellipsis;white-space:nowrap;padding:1px 4px;border-radius:3px;background:var(--review-bubble-blue);color:white;font:11px/16px system-ui,sans-serif}
    .measure-label.size{background:#9533ec;transform-origin:0 0}
    .measure-label.spacing{transform-origin:0 0}`;
  shadow.append(style);
  state.measurement = document.createElement('div');
  state.measurement.className = 'measure';
  state.measurement.setAttribute('aria-hidden', 'true');
  shadow.append(state.measurement);
  (document.body || document.documentElement).append(state.host);
  const selectionStyle = document.createElement('style');
  selectionStyle.textContent = `
    :root[data-miyoo-comment-pointer], :root[data-miyoo-comment-pointer] * { cursor: none !important; }
    :root:not([data-miyoo-measuring-cursor]):is([data-miyoo-canvas-tool="edit"], [data-miyoo-canvas-pick="true"]),
    :root:not([data-miyoo-measuring-cursor]):is([data-miyoo-canvas-tool="edit"], [data-miyoo-canvas-pick="true"]) * { cursor: crosshair !important; }
    :root:is([data-miyoo-canvas-tool="edit"], [data-miyoo-canvas-tool="comment"], [data-miyoo-canvas-pick="true"]) [data-miyoo-canvas-hover] { outline: 1px dashed #9533ec !important; outline-offset: -1px !important; }
  `;
  (document.head || document.documentElement).append(selectionStyle);
}

/**
 * @param {any} ctx
 * @param {'preview' | 'edit' | 'comment'} tool
 */
function applyCanvasToolTransition(ctx, tool) {
  const {
    state, cancelRelease, clearSharedOutlines, renderMeasurement, onEnterEditMode,
    setCanvasHover, setHoveredLinkAnchor, clearCommentPointer, getNestedFrames, nestedPost,
  } = ctx;
  if (state.canvasTool === tool) {
    if (document.documentElement) document.documentElement.dataset.miyooCanvasTool = tool;
    if (tool === 'edit') onEnterEditMode?.();
    return;
  }
  cancelRelease();
  if (tool === 'edit') onEnterEditMode?.();
  const keepSelection = tool === 'edit' && (
    (state.pendingEditTarget && state.pendingEditTarget === state.editTarget)
    || (state.pendingEnterEdit && state.activeNested)
  );
  state.pendingEditTarget = null;
  state.pendingEnterEdit = false;
  state.modifierPickPress = false;
  if (!keepSelection) {
    state.editTarget?.removeAttribute('data-miyoo-canvas-selected');
    state.editTarget = null;
    state.editHit = null;
    state.activeNested = null;
    clearSharedOutlines?.();
    renderMeasurement?.();
  }
  setCanvasHover(null);
  setHoveredLinkAnchor(null);
  clearCommentPointer();
  state.canvasTool = tool;
  if (tool !== 'preview') {
    state.modifierPick = false;
    document.documentElement?.removeAttribute?.('data-miyoo-canvas-pick');
  }
  for (const record of getNestedFrames().values()) {
    nestedPost(record, BRIDGE_COMMANDS.SET_CANVAS_TOOL, {
      tool,
      ...(keepSelection && record === state.activeNested ? { preserveSelection: true } : null),
    });
  }
  state.mode = tool === 'comment';
  document.documentElement.dataset.miyooCanvasTool = tool;
  if (state.mode) {
    const modal = document.querySelector('dialog:modal');
    if (modal && state.host) modal.append(state.host);
  } else if (state.host && state.host.parentElement !== document.body && document.body) {
    document.body.append(state.host);
  }
}

/** @param {any} ctx */
function createSelectionModeController(ctx) {
  const {
    state, miyooOverlaySelector, targetAt, setCanvasHover, setHoveredLinkAnchor,
    commentCtrl, clearSharedOutlines, renderMeasurement, renderOverlay,
    onEnterEditMode, getNestedFrames, nestedPost,
  } = ctx;

  /** @param {boolean} active */
  function setCanvasPick(active) {
    const next = Boolean(
      active && state.canvas && state.binding && state.canvasInteractive
      && state.canvasTool === 'preview' && !state.space && !state.hostSpace && !state.restoring,
    );
    if (state.modifierPick !== next) {
      state.modifierPick = next;
      if (next) {
        setHoveredLinkAnchor(null);
        document.documentElement?.setAttribute?.('data-miyoo-canvas-pick', 'true');
      } else {
        document.documentElement?.removeAttribute?.('data-miyoo-canvas-pick');
      }
      for (const record of getNestedFrames().values()) nestedPost(record, BRIDGE_COMMANDS.CANVAS_PICK, { active: next });
    }
    if (!next) {
      if (state.canvasTool === 'preview') setCanvasHover(null);
      return;
    }
    if (state.lastPointerClient && !state.canvasHover) {
      const hit = targetAt(state.lastPointerClient.x, state.lastPointerClient.y);
      const picked = hit && !getNestedFrames().has(hit) ? pickedElementFromNode(hit, miyooOverlaySelector) : null;
      setCanvasHover(picked);
    }
  }

  /** @param {boolean} active */
  function setSpaceOverlay(active) {
    state.hostSpace = Boolean(active);
    if (state.hostSpace) {
      state.modifierPickPress = false;
      setCanvasPick(false);
      setCanvasHover(null);
      setHoveredLinkAnchor(null);
      commentCtrl.clearCommentPointer();
    }
    for (const record of getNestedFrames().values()) nestedPost(record, BRIDGE_COMMANDS.CANVAS_SPACE, { active: state.hostSpace });
  }

  /** @param {'preview' | 'edit' | 'comment'} tool */
  const setCanvasTool = tool => applyCanvasToolTransition({
    state, cancelRelease: commentCtrl.cancelRelease, clearSharedOutlines,
    renderMeasurement, onEnterEditMode, setCanvasHover, setHoveredLinkAnchor,
    clearCommentPointer: commentCtrl.clearCommentPointer, getNestedFrames, nestedPost,
  }, tool);

  /**
   * @param {'preview' | 'edit' | 'comment'} tool
   * @param {{ preserveSelection?: boolean }} [options]
   */
  function changeCanvasTool(tool, options) {
    if (state.canvasTool === tool) {
      if (document.documentElement) document.documentElement.dataset.miyooCanvasTool = tool;
      if (tool === 'edit') onEnterEditMode?.();
      return;
    }
    state.disclosureAction += 1;
    state.locatingElement = false;
    state.suppressTouchClick = false;
    if (options?.preserveSelection) {
      if (state.editTarget) state.pendingEditTarget = state.editTarget;
      if (state.activeNested) state.pendingEnterEdit = true;
    }
    setCanvasTool(tool);
    renderOverlay();
  }

  return { setCanvasPick, setSpaceOverlay, setCanvasTool, changeCanvasTool };
}

/** @param {any} ctx */
function createSelectionEditTargets(ctx) {
  const { state, clearSharedOutlines, getNestedFrames, nestedPost, mountSurface, renderOverlay, describe, signal } = ctx;

  /**
   * @param {any} el
   * @param {string} [selector]
   * @param {boolean} [locating]
   * @param {{ enterEdit?: boolean } | null} [options]
   */
  function selectForEdit(el, selector, locating = false, options = null) {
    if (!el?.style) return null;
    clearSharedOutlines?.();
    state.activeNested = null;
    for (const record of getNestedFrames().values()) nestedPost(record, BRIDGE_COMMANDS.CLEAR_SELECTION);
    state.editTarget?.removeAttribute('data-miyoo-canvas-selected');
    state.editTarget = el;
    state.editTarget.setAttribute('data-miyoo-canvas-selected', '');
    state.locatingElement = locating;
    state.pendingEditTarget = options?.enterEdit ? el : null;
    state.pendingEnterEdit = false;
    mountSurface();
    renderOverlay();
    const element = describe(el, selector);
    signal(BRIDGE_PAGE_TYPES.INSPECT_SELECT, { element, ...(options?.enterEdit ? { enterEdit: true } : null) });
    return element;
  }

  /** @param {any} el */
  function selectForHit(el) {
    if (!el?.style) return;
    if (state.editHit === el && state.editTarget?.isConnected && (state.editTarget === el || state.editTarget.contains(el))) {
      selectForEdit(state.editTarget.parentElement || el);
    } else {
      state.editHit = el;
      selectForEdit(el);
    }
  }

  function clearSelection() {
    state.editTarget?.removeAttribute('data-miyoo-canvas-selected');
    state.editTarget = state.editHit = null;
    state.locatingElement = false;
    clearSharedOutlines?.();
    for (const record of getNestedFrames().values()) nestedPost(record, BRIDGE_COMMANDS.CLEAR_SELECTION);
    state.activeNested = null;
    renderOverlay();
  }

  return { selectForEdit, selectForHit, clearSelection };
}

/**
 * @param {import('./bridge-env.d.ts').BridgeEnv} env
 * @param {import('./bridge-env.d.ts').BridgeState} state
 * @param {Record<string, any>} [deps]
 */
export function createSelectionModule(env, state, deps = {}) {
  const { miyooOverlaySelector, accentBlue, block } = env;
  const {
    signal, clearSharedOutlines, renderMeasurement, onEnterEditMode,
    buildElementAnchorV2, context, findMatchingLinkAnchor, scheduleAnchors,
    buildExpandableElementInfo, resolveExpandableTarget, getNestedFrames, nestedPost,
  } = deps;

  /** @param {string} selector */
  function find(selector) {
    if (typeof selector !== 'string') return null;
    try {
      const element = document.querySelector(selector);
      return element?.closest(miyooOverlaySelector) ? null : element;
    } catch {
      return null;
    }
  }

  /** @param {Element} element */
  const selectorOf = element => buildSafeSelector(element, find, { preserveShortFull: true }) || '';

  /**
   * @param {any} element
   * @param {string} [selector]
   * @param {boolean} [includeTokens]
   */
  const describe = (element, selector, includeTokens = true) => describeElement(element, {
    selector, includeTokens, selectorOf, resolveExpandableTarget, buildExpandableElementInfo, buildElementAnchorV2,
  });

  const mountSurface = () => ensureOverlaySurfaceMounted(state, accentBlue);

  /** @param {{ skipScheduleAnchors?: boolean }} [options] */
  function renderOverlay(options) {
    if (!state.host) return;
    const modal = document.querySelector('dialog:modal');
    const container = modal || document.body || document.documentElement;
    if (state.host.parentElement !== container) container.append(state.host);
    renderMeasurement?.();
    if (!options?.skipScheduleAnchors) scheduleAnchors?.();
  }

  /** @param {Element | null} element */
  function setCanvasHover(element) {
    if (state.canvasHover === element) return;
    state.canvasHover?.removeAttribute('data-miyoo-canvas-hover');
    state.canvasHover = element;
    state.canvasHover?.setAttribute('data-miyoo-canvas-hover', '');
    if (state.canvasTool === 'edit' && state.editTarget) renderMeasurement?.();
  }

  /** @type {string | null} */
  let hoveredLinkAnchorId = null;
  /** @param {string | null} edgeId */
  function setHoveredLinkAnchor(edgeId) {
    const next = typeof edgeId === 'string' && edgeId ? edgeId : null;
    if (hoveredLinkAnchorId === next) return;
    hoveredLinkAnchorId = next;
    signal(BRIDGE_PAGE_TYPES.LINK_ANCHOR_HOVER, { edgeId: next });
  }

  /**
   * @param {number} x
   * @param {number} y
   */
  function targetAt(x, y) {
    if (!Number.isFinite(x) || !Number.isFinite(y)) throw new Error('点选坐标无效');
    return document.elementsFromPoint(x, y).find(element => !element.closest(miyooOverlaySelector));
  }

  installViewportBoundaryGuards({ state, setCanvasHover, block });
  installContextMenuListeners({ state, signal, resolveExpandableTarget, buildExpandableElementInfo });

  const commentCtrl = createCommentPointerController({
    state, signal, canvasHit: ev => canvasHit(ev, state),
  });

  const { setCanvasPick, setSpaceOverlay, setCanvasTool, changeCanvasTool } = createSelectionModeController({
    state, miyooOverlaySelector, targetAt, setCanvasHover, setHoveredLinkAnchor,
    commentCtrl, clearSharedOutlines, renderMeasurement, renderOverlay,
    onEnterEditMode, getNestedFrames, nestedPost,
  });

  const { selectForEdit, selectForHit, clearSelection } = createSelectionEditTargets({
    state, clearSharedOutlines, getNestedFrames, nestedPost, mountSurface, renderOverlay, describe, signal,
  });

  const gestures = installGesturesAndKeys(env, state, {
    block, signal, getNestedFrames, nestedPost, setCanvasHover, setCanvasPick, setHoveredLinkAnchor,
  });

  installSelectionPointerListeners({
    state, miyooOverlaySelector, block, signal, describe,
    canvasPointToScreen: gestures.canvasPointToScreen,
    getNestedFrames, findMatchingLinkAnchor, setHoveredLinkAnchor,
    setCanvasPick, setCanvasHover, selectForEdit, selectForHit,
    addAnnotationAt(/** @type {Element} */ el, /** @type {number} */ x, /** @type {number} */ y) {
      commentCtrl.clearCommentPointer();
      signal(BRIDGE_PAGE_TYPES.ANNOTATION_ADD, {
        anchor: context(el, x, y),
        point: { x, y, width: innerWidth, height: innerHeight },
      });
    },
  });

  gestures.registerZoomAndKeyListeners();

  return {
    find, selectorOf, describe, mountSurface, renderOverlay, setCanvasHover,
    hasPickModifier, isSpaceKey, isEditableEvent, isPreviewInteractiveFocus,
    hasOpenOverlay: () => hasOpenOverlay(miyooOverlaySelector),
    setSpaceOverlay, setCanvasPick,
    clearCommentPointer: commentCtrl.clearCommentPointer,
    pointerEnabled: commentCtrl.pointerEnabled,
    commentPointer: commentCtrl.commentPointer,
    setCanvasTool, changeCanvasTool, selectForEdit, clearSelection, targetAt,
  };
}
