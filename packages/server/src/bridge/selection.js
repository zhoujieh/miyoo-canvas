// @ts-check
import { BRIDGE_COMMANDS, BRIDGE_PAGE_TYPES } from '@miyoo/schema/bridge-messages';
import { buildSafeSelector } from './anchor-fingerprint.js';
import { hasOpenOverlay, hasPickModifier, installGesturesAndKeys, isEditableEvent, isPreviewInteractiveFocus, isSpaceKey } from './gestures-zoom.js';
import { STYLE_PROPERTIES, TOKEN_NAME_RE } from './styles.js';

/** @param {any} element @param {CSSStyleDeclaration} computed */
function collectTokens(element, computed) {
  const tokens = new Map(), names = new Set(), visited = new Set();
  let budget = 8192;
  const canScan = () => tokens.size < 256 && budget > 0;
  /** @param {CSSStyleDeclaration | undefined} style */
  function scanStyle(style) {
    for (let i = 0; style && i < style.length && canScan(); i += 1) {
      budget -= 1;
      const name = style.item(i);
      if (!TOKEN_NAME_RE.test(name) || names.has(name)) continue;
      names.add(name);
      const value = computed.getPropertyValue(name).trim();
      if (value && !/\bvar\s*\(/i.test(value)) tokens.set(name, value);
    }
  }
  /** @param {any} rules */
  function scanRules(rules) {
    for (let i = 0; rules && i < rules.length && canScan(); i += 1) {
      budget -= 1;
      const rule = rules[i];
      scanStyle(rule.style);
      if (rule.cssRules) scanRules(rule.cssRules);
      if (rule.styleSheet) scanSheet(rule.styleSheet);
    }
  }
  /** @param {any} sheet */
  function scanSheet(sheet) {
    if (visited.has(sheet)) return;
    visited.add(sheet);
    try { scanRules(sheet.cssRules); } catch { /* 跨域样式表不可读 */ }
  }
  scanStyle(element.style);
  scanStyle(document.documentElement.style);
  for (const sheet of document.styleSheets) {
    if (!canScan()) break;
    budget -= 1;
    scanSheet(sheet);
  }
  return [...tokens].map(([name, value]) => ({ name, value }));
}

/**
 * @param {import('./bridge-env.d.ts').BridgeEnv} env
 * @param {import('./bridge-env.d.ts').BridgeState} state
 * @param {Record<string, any>} [deps]
 */
export function createSelectionModule(env, state, deps = {}) {
  const { miyooOverlaySelector, accentBlue, block } = env;
  const {
    signal,
    clearSharedOutlines,
    renderMeasurement,
    buildElementAnchorV2,
    context,
    findMatchingLinkAnchor,
    scheduleAnchors,
    buildExpandableElementInfo,
    resolveExpandableTarget,
    getNestedFrames,
    nestedPost,
  } = deps;
  const properties = STYLE_PROPERTIES;

  /** @param {string} selector */
  function find(selector) {
    if (typeof selector !== 'string') return null;
    try {
      const element = document.querySelector(selector);
      return element?.closest(miyooOverlaySelector) ? null : element;
    } catch { return null; }
  }

  /** @param {Element} element */
  function selectorOf(element) {
    return buildSafeSelector(element, find, { preserveShortFull: true }) || '';
  }

  /**
   * @param {any} element
   * @param {string} [selector]
   * @param {boolean} [includeTokens]
   */
  function describe(element, selector = selectorOf(element), includeTokens = true) {
    if (!selector || !element.isConnected) return null;
    const { x, y, width: w, height: h } = element.getBoundingClientRect();
    const computed = getComputedStyle(element);
    const text = element.getClientRects().length && computed.visibility === 'visible'
      ? (element.innerText ?? element.textContent ?? '').trim().replace(/\s+/g, ' ').slice(0, 80) : '';
    const hasDirectText = element.childNodes
      ? [...element.childNodes].some(node => node.nodeType === 3 && /\S/.test(node.nodeValue ?? ''))
        || (element.localName === 'textarea' && Boolean(element.value?.trim()))
        || (element.localName === 'input' && !/^(hidden|checkbox|radio|range|color|file|image)$/i.test(element.type)
          && Boolean((element.value || element.placeholder)?.trim()))
      : Boolean(text);
    const isSvg = element.namespaceURI === 'http://www.w3.org/2000/svg';
    const isSvgGraphic = isSvg && (typeof SVGGraphicsElement === 'undefined'
      ? element.localName !== 'defs' : element instanceof SVGGraphicsElement);
    const expandableTarget = resolveExpandableTarget?.(element, { selector, computed }) ?? null;
    const expandable = Boolean(expandableTarget);
    const expandTarget = expandableTarget && expandableTarget.node !== element
      ? buildExpandableElementInfo?.(expandableTarget.node, expandableTarget.selector)
      : null;
    const anchor = includeTokens && typeof buildElementAnchorV2 === 'function'
      ? buildElementAnchorV2(element, x + w / 2, y + h / 2, { includeSourceHint: true })
      : null;
    return {
      selector, canSelectParent: Boolean(element.parentElement), tag: element.localName, id: element.id, classes: [...element.classList],
      text, hasDirectText, isSvg, isSvgGraphic, expandable,
      ...(expandTarget ? { expandTarget } : {}),
      ...(anchor ? { anchor, anchorId: anchor.anchorId } : {}),
      rect: { x, y, w, h },
      ...(includeTokens && { tokens: collectTokens(element, computed) }),
      styles: Object.fromEntries(Object.entries(properties).map(([prop, css]) => [prop, {
        computed: computed.getPropertyValue(css), inline: element.style?.getPropertyValue(css) ?? '',
      }])),
    };
  }

  function mountSurface() {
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

  /** @param {{ skipScheduleAnchors?: boolean }} [options] */
  function renderOverlay(options) {
    if (!state.host) return;
    const modal = document.querySelector('dialog:modal');
    const container = modal || document.body || document.documentElement;
    if (state.host.parentElement !== container) container.append(state.host);
    renderMeasurement();
    if (!options?.skipScheduleAnchors) scheduleAnchors();
  }

  /** @param {any} event */
  function canvasHit(event) {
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
      } catch { /* Cross-origin parents can only supply the visible bounds. */ }
      return true;
    });
  }

  for (const type of ['pointerdown', 'pointerup', 'pointermove', 'mousedown', 'mouseup', 'click', 'dblclick', 'auxclick', 'contextmenu', 'touchstart', 'touchmove', 'touchend', 'wheel']) {
    window.addEventListener(type, event => {
      if (!state.canvas || state.probingNavigation || event.composedPath().includes(state.host)) return;
      if (!canvasHit(event)) { setCanvasHover(null); block(event); }
    }, { capture: true, passive: false });
  }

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

  /** @param {Element | null} element */
  function setCanvasHover(element) {
    if (state.canvasHover === element) return;
    state.canvasHover?.removeAttribute('data-miyoo-canvas-hover');
    state.canvasHover = element;
    state.canvasHover?.setAttribute('data-miyoo-canvas-hover', '');
    if (state.canvasTool === 'edit' && state.editTarget) renderMeasurement();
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

  /** @param {boolean} active */
  function setSpaceOverlay(active) {
    state.hostSpace = Boolean(active);
    if (state.hostSpace) {
      state.modifierPickPress = false;
      setCanvasPick(false);
      setCanvasHover(null);
      setHoveredLinkAnchor(null);
      clearCommentPointer();
    }
    for (const record of getNestedFrames().values()) nestedPost(record, BRIDGE_COMMANDS.CANVAS_SPACE, { active: state.hostSpace });
  }

  /** @param {boolean} active */
  function setCanvasPick(active) {
    const next = Boolean(active && state.canvas && state.binding && state.canvasInteractive && state.canvasTool === 'preview' && !state.space && !state.hostSpace && !state.restoring);
    if (state.modifierPick !== next) {
      state.modifierPick = next;
      if (next) {
        setHoveredLinkAnchor(null);
        document.documentElement?.setAttribute?.('data-miyoo-canvas-pick', 'true');
      } else document.documentElement?.removeAttribute?.('data-miyoo-canvas-pick');
      for (const record of getNestedFrames().values()) nestedPost(record, BRIDGE_COMMANDS.CANVAS_PICK, { active: next });
    }
    if (!next) {
      if (state.canvasTool === 'preview') setCanvasHover(null);
      return;
    }
    if (state.lastPointerClient && !state.canvasHover) {
      const hit = targetAt(state.lastPointerClient.x, state.lastPointerClient.y);
      const picked = hit && !getNestedFrames().has(hit) ? pickedElementFromNode(hit) : null;
      setCanvasHover(picked);
    }
  }

  let pointerFrame = 0;
  /** @type {{ x: number, y: number } | null} */
  let pointerPoint = null;
  function clearCommentPointer() {
    if (!pointerPoint) return;
    cancelAnimationFrame(pointerFrame);
    pointerFrame = 0;
    pointerPoint = state.pointerOwner = null;
    document.documentElement.removeAttribute('data-miyoo-comment-pointer');
    signal(BRIDGE_PAGE_TYPES.COMMENT_POINTER, { point: null });
  }

  function pointerEnabled() {
    return state.canvas && state.binding && state.canvasInteractive && state.canvasTool === 'comment' && !state.space && !state.hostSpace && !state.restoring &&
      !document.hidden && state.canvasMetrics.clip;
  }

  let localPress = false;
  let releaseFrame = 0;
  function cancelRelease() {
    cancelAnimationFrame(releaseFrame);
    releaseFrame = 0;
    localPress = false;
  }
  window.addEventListener('pointerdown', event => {
    cancelRelease();
    localPress = Boolean(pointerEnabled()) && event.isTrusted && event.pointerType === 'mouse';
  }, true);
  window.addEventListener('pointerup', event => {
    const local = localPress;
    cancelRelease();
    if (local || !pointerEnabled() || !event.isTrusted || !event.isPrimary || event.button !== 0 ||
        event.pointerType !== 'mouse' || !canvasHit(event)) return;
    const pt = { x: event.clientX, y: event.clientY };
    releaseFrame = requestAnimationFrame(() => {
      releaseFrame = 0;
      if (pointerEnabled()) signal(BRIDGE_PAGE_TYPES.COMMENT_POINTER, { point: pt, released: true });
    });
  }, true);
  for (const type of ['click', 'pointercancel', 'keydown']) window.addEventListener(type, cancelRelease, true);
  for (const type of ['blur', 'pagehide']) window.addEventListener(type, cancelRelease);

  /**
   * @param {number} x
   * @param {number} y
   * @param {any} [owner]
   */
  function commentPointer(x, y, owner = null) {
    if (!pointerEnabled() || !Number.isFinite(x) || !Number.isFinite(y) ||
        x < 0 || x >= innerWidth || y < 0 || y >= innerHeight) return clearCommentPointer();
    pointerPoint = { x, y };
    state.pointerOwner = owner;
    if (pointerFrame) return;
    pointerFrame = requestAnimationFrame(() => {
      pointerFrame = 0;
      if (!pointerPoint || !pointerEnabled() || (state.pointerOwner && document.elementFromPoint(pointerPoint.x, pointerPoint.y) !== state.pointerOwner.frame)) return clearCommentPointer();
      if (!state.pointerOwner) document.documentElement.toggleAttribute('data-miyoo-comment-pointer', true);
      signal(BRIDGE_PAGE_TYPES.COMMENT_POINTER, { point: pointerPoint });
    });
  }

  window.addEventListener('pointermove', event => {
    if (event.buttons && pointerEnabled()) localPress = true;
    if (!pointerEnabled() || event.pointerType === 'touch' || event.buttons || !canvasHit(event)) return clearCommentPointer();
    commentPointer(event.clientX, event.clientY);
  }, true);
  window.addEventListener('pointerout', event => {
    if (!event.relatedTarget && !state.pointerOwner) clearCommentPointer();
  }, true);
  window.addEventListener('touchstart', clearCommentPointer, { capture: true, passive: true });
  for (const type of ['pointercancel', 'blur', 'pagehide']) window.addEventListener(type, clearCommentPointer);
  document.addEventListener('visibilitychange', clearCommentPointer);

  /** @param {'preview' | 'edit' | 'comment'} tool */
  function setCanvasTool(tool) {
    if (state.canvasTool === tool) {
      if (document.documentElement) document.documentElement.dataset.miyooCanvasTool = tool;
      return;
    }
    cancelRelease();
    const keepSelection = tool === 'edit' && ((state.pendingEditTarget && state.pendingEditTarget === state.editTarget) || (state.pendingEnterEdit && state.activeNested));
    state.pendingEditTarget = null;
    state.pendingEnterEdit = false;
    state.modifierPickPress = false;
    if (!keepSelection) {
      state.editTarget?.removeAttribute('data-miyoo-canvas-selected');
      state.editTarget = null;
      state.editHit = null;
      state.activeNested = null;
      clearSharedOutlines();
      renderMeasurement();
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
      nestedPost(record, BRIDGE_COMMANDS.SET_CANVAS_TOOL, { tool, ...(keepSelection && record === state.activeNested ? { preserveSelection: true } : null) });
    }
    state.mode = tool === 'comment';
    document.documentElement.dataset.miyooCanvasTool = tool;
    if (state.mode) {
      const modal = document.querySelector('dialog:modal');
      if (modal) modal.append(state.host);
    } else if (state.host.parentElement !== document.body) {
      document.body.append(state.host);
    }
  }

  /**
   * @param {'preview' | 'edit' | 'comment'} tool
   * @param {{ preserveSelection?: boolean }} [options]
   */
  function changeCanvasTool(tool, options) {
    if (state.canvasTool === tool) {
      if (document.documentElement) document.documentElement.dataset.miyooCanvasTool = tool;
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

  /** @param {any} element */
  function pickedElementFromNode(element) {
    if (!(element instanceof Element) || element.closest?.(miyooOverlaySelector)) return null;
    return element.closest?.('button,a,input,textarea,select,[role="button"]')
      || element.closest?.('svg') || element;
  }

  /** @param {Event} event */
  function pickedElement(event) {
    const element = event.composedPath().find(node => node instanceof Element);
    return pickedElementFromNode(element);
  }

  /**
   * @param {any} el
   * @param {string} [selector]
   * @param {boolean} [locating]
   * @param {{ enterEdit?: boolean } | null} [options]
   */
  function selectForEdit(el, selector, locating = false, options = null) {
    if (!el?.style) return null;
    clearSharedOutlines();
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
    clearSharedOutlines();
    for (const record of getNestedFrames().values()) nestedPost(record, BRIDGE_COMMANDS.CLEAR_SELECTION);
    state.activeNested = null;
    renderOverlay();
  }

  const gestures = installGesturesAndKeys(env, state, {
    block,
    signal,
    getNestedFrames,
    nestedPost,
    setCanvasHover,
    setCanvasPick,
    setHoveredLinkAnchor,
  });

  /**
   * @param {Element} el
   * @param {number} x
   * @param {number} y
   */
  function edit(el, x, y) {
    clearCommentPointer();
    signal(BRIDGE_PAGE_TYPES.ANNOTATION_ADD, { anchor: context(el, x, y), point: { x, y, width: innerWidth, height: innerHeight } });
  }

  window.addEventListener('pointermove', event => {
    if (!state.canvas || state.canvasTool === 'preview' || state.space || state.hostSpace || state.restoring || event.composedPath().includes(state.host)) return;
    const el = state.canvasTool === 'comment' ? pickedElement(event) : event.composedPath().find(node => node instanceof Element);
    if (state.canvasHover === el) return;
    signal(BRIDGE_PAGE_TYPES.INSPECT_HOVER, { element: el ? describe(el, undefined, false) : null });
  }, true);

  /** @type {{ x: number, y: number } | null} */
  let previewDownClient = null;
  for (const type of ['pointerdown', 'pointerup', 'mousedown', 'mouseup',
    'pointermove', 'click', 'dblclick', 'auxclick', 'contextmenu', 'dragstart']) {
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
        if (type === 'pointermove') {
          state.lastPointerClient = Number.isFinite(event.clientX) && Number.isFinite(event.clientY)
            ? { x: event.clientX, y: event.clientY } : null;
          if (state.canvasInteractive && hasPickModifier(event) && (!state.canvasMetrics.clip || gestures.canvasPointToScreen(event.clientX, event.clientY))) {
            setHoveredLinkAnchor(null);
            setCanvasPick(true);
            const hit = event.composedPath().find((/** @type {any} */ node) => node instanceof Element);
            const el = hit && !getNestedFrames().has(hit) ? pickedElementFromNode(hit) : null;
            setCanvasHover(el);
          } else {
            setCanvasPick(false);
            const hit = state.canvasInteractive && (!state.canvasMetrics.clip || gestures.canvasPointToScreen(event.clientX, event.clientY))
              ? event.composedPath().find((/** @type {any} */ node) => node instanceof Element) : null;
            const match = hit && !hit.closest?.(miyooOverlaySelector) ? findMatchingLinkAnchor(hit) : null;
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
          const el = pickedElement(event);
          setCanvasHover(null);
          setCanvasPick(false);
          if (el) selectForEdit(el, undefined, false, { enterEdit: true });
          return;
        }
        if (state.canvasInteractive && event.button === 0 && (type === 'pointerdown' || type === 'click')) {
          if (type === 'pointerdown') {
            previewDownClient = { x: event.clientX, y: event.clientY };
            const pt = gestures.canvasPointToScreen(event.clientX, event.clientY);
            if (pt) signal(BRIDGE_PAGE_TYPES.CANVAS_POINTER, { x: Math.round(pt.x), y: Math.round(pt.y), phase: 'down' });
          } else {
            const moved = previewDownClient ? Math.hypot(event.clientX - previewDownClient.x, event.clientY - previewDownClient.y) : 0;
            previewDownClient = null;
            if (moved <= 12) {
              const pt = gestures.canvasPointToScreen(event.clientX, event.clientY);
              if (pt) signal(BRIDGE_PAGE_TYPES.CANVAS_POINTER, { x: Math.round(pt.x), y: Math.round(pt.y), phase: 'click' });
            }
          }
        }
        if (type === 'click' && event.button === 0 && !event.altKey && !event.shiftKey && !event.defaultPrevented && state.canvasInteractive) {
          const target = event.composedPath().find((/** @type {any} */ node) => node instanceof Element);
          const match = target && !target.closest?.(miyooOverlaySelector) ? findMatchingLinkAnchor(target) : null;
          if (match) {
            setHoveredLinkAnchor(null);
            block(event);
            signal(BRIDGE_PAGE_TYPES.FOLLOW_LINK, { edgeId: match.id });
          }
        }
        return;
      }
      const picking = type === 'click' || (type === 'pointerup' && event.pointerType === 'touch');
      if (type !== 'pointermove' && !picking) { block(event); return; }
      if (type === 'click' && event.pointerType === 'touch') { block(event); return; }
      if (type === 'pointerup' && event.pointerType === 'touch') {
        state.suppressTouchClick = true;
        setTimeout(() => { state.suppressTouchClick = false; }, 700);
      }
      const el = state.canvasTool === 'comment' ? pickedElement(event) : event.composedPath().find((/** @type {any} */ node) => node instanceof Element);
      block(event);
      if (type === 'pointermove') {
        setCanvasHover(el);
      } else if (el && state.canvasTool === 'comment') {
        setCanvasHover(null);
        edit(el, event.clientX, event.clientY);
      } else if (el) selectForHit(pickedElement(event));
    }, { capture: true, passive: false });
  }

  gestures.registerZoomAndKeyListeners();

  /**
   * @param {number} x
   * @param {number} y
   */
  function targetAt(x, y) {
    if (!Number.isFinite(x) || !Number.isFinite(y)) throw new Error('点选坐标无效');
    return document.elementsFromPoint(x, y).find(element => !element.closest(miyooOverlaySelector));
  }

  return {
    find, selectorOf, describe, mountSurface, renderOverlay, setCanvasHover,
    hasPickModifier, isSpaceKey, isEditableEvent, isPreviewInteractiveFocus,
    hasOpenOverlay: () => hasOpenOverlay(miyooOverlaySelector),
    setSpaceOverlay, setCanvasPick,
    clearCommentPointer, pointerEnabled, commentPointer, setCanvasTool,
    changeCanvasTool, selectForEdit, clearSelection, targetAt,
  };
}
