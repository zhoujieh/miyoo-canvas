import { BRIDGE_COMMANDS, BRIDGE_PAGE_TYPES } from '@miyoo/schema/bridge-messages';
import { buildSafeSelector } from './anchor-replay.js';
import { hasPickModifier, installGesturesAndKeys, isEditableEvent, isSpaceKey } from './gestures-zoom.js';
import { STYLE_PROPERTIES, TOKEN_NAME_RE } from './styles.js';

export function installSelectionModule(ctx) {
  const { miyooOverlaySelector, block } = ctx;
  const properties = STYLE_PROPERTIES;
  const tokenName = TOKEN_NAME_RE;

  function find(selector) {
    if (typeof selector !== 'string') return null;
    try {
      const element = document.querySelector(selector);
      return element?.closest(miyooOverlaySelector) ? null : element;
    } catch {
      return null;
    }
  }

  function selectorOf(element) {
    return buildSafeSelector(element, find, { preserveShortFull: true });
  }

  function collectTokens(element, computed) {
    const tokens = new Map();
    const names = new Set();
    const visited = new Set();
    let budget = 8192;
    const canScan = () => tokens.size < 256 && budget > 0;
    function scanStyle(style) {
      for (let i = 0; style && i < style.length && canScan(); i += 1) {
        budget -= 1;
        const name = style.item(i);
        if (!tokenName.test(name) || names.has(name)) continue;
        names.add(name);
        const value = computed.getPropertyValue(name).trim();
        if (value && !/\bvar\s*\(/i.test(value)) tokens.set(name, value);
      }
    }
    function scanRules(rules) {
      for (let i = 0; rules && i < rules.length && canScan(); i += 1) {
        budget -= 1;
        const rule = rules[i];
        scanStyle(rule.style);
        if (rule.cssRules) scanRules(rule.cssRules);
        if (rule.styleSheet) scanSheet(rule.styleSheet);
      }
    }
    function scanSheet(sheet) {
      if (visited.has(sheet)) return;
      visited.add(sheet);
      try { scanRules(sheet.cssRules); } catch { /* 跨域样式表不可读。 */ }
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
    const expandableTarget = ctx.resolveExpandableTarget?.(element, { selector, computed }) ?? null;
    const expandable = Boolean(expandableTarget);
    const expandTarget = expandableTarget && expandableTarget.node !== element
      ? ctx.buildExpandableElementInfo?.(expandableTarget.node, expandableTarget.selector)
      : null;
    const anchor = includeTokens && typeof ctx.buildElementAnchorV2 === 'function'
      ? ctx.buildElementAnchorV2(element, x + w / 2, y + h / 2, { includeSourceHint: true })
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
    if (ctx.host) return;
    ctx.host = document.createElement('miyoo-review-surface');
    const shadow = ctx.host.attachShadow({ mode: 'open' });
    const style = document.createElement('style');
    ctx.host.setAttribute('data-miyoo-overlay', '');
    ctx.host.setAttribute('aria-hidden', 'true');
    style.textContent = `:host{all:initial;--review-bubble-blue:${ctx.accentBlue};position:fixed;inset:0;z-index:2147483647;pointer-events:none}*{box-sizing:border-box}
    .measure{position:fixed;pointer-events:none;overflow:hidden;inset:0}
    .measure-area{position:fixed;pointer-events:none;overflow:hidden}
    .measure-label{position:fixed;pointer-events:none;max-width:min(180px,100vw);overflow:hidden;text-overflow:ellipsis;white-space:nowrap;padding:1px 4px;border-radius:3px;background:var(--review-bubble-blue);color:white;font:11px/16px system-ui,sans-serif}
    .measure-label.size{background:#9533ec;transform-origin:0 0}
    .measure-label.spacing{transform-origin:0 0}`;
    shadow.append(style);
    ctx.measurement = document.createElement('div');
    ctx.measurement.className = 'measure';
    ctx.measurement.setAttribute('aria-hidden', 'true');
    shadow.append(ctx.measurement);
    (document.body || document.documentElement).append(ctx.host);
    const selectionStyle = document.createElement('style');
    selectionStyle.textContent = `
    :root[data-miyoo-comment-pointer], :root[data-miyoo-comment-pointer] * { cursor: none !important; }
    :root:not([data-miyoo-measuring-cursor]):is([data-miyoo-canvas-tool="edit"], [data-miyoo-canvas-pick="true"]),
    :root:not([data-miyoo-measuring-cursor]):is([data-miyoo-canvas-tool="edit"], [data-miyoo-canvas-pick="true"]) * { cursor: crosshair !important; }
    :root:is([data-miyoo-canvas-tool="edit"], [data-miyoo-canvas-tool="comment"], [data-miyoo-canvas-pick="true"]) [data-miyoo-canvas-hover] { outline: 1px dashed #9533ec !important; outline-offset: -1px !important; }
  `;
    (document.head || document.documentElement).append(selectionStyle);
  }

  function renderOverlay() {
    if (!ctx.host) return;
    const modal = document.querySelector('dialog:modal');
    const container = modal || document.body || document.documentElement;
    if (ctx.host.parentElement !== container) container.append(ctx.host);
    ctx.renderMeasurement();
    ctx.scheduleAnchors();
  }

  function canvasHit(event) {
    if (ctx.canvasTool === 'preview' || ctx.space || ctx.restoring) return true;
    if (!ctx.canvasInteractive || !ctx.canvasMetrics.clip) return false;
    const points = event.touches?.length ? [...event.touches] : event.changedTouches?.length ? [...event.changedTouches] : [event];
    return points.every(pt => {
      let x = pt.clientX;
      let y = pt.clientY;
      if (!Number.isFinite(x) || !Number.isFinite(y) || x < 0 || y < 0 || x >= innerWidth || y >= innerHeight) return false;
      const screenX = ctx.canvasMetrics.x + x * ctx.canvasMetrics.sx;
      const screenY = ctx.canvasMetrics.y + y * ctx.canvasMetrics.sy;
      const c = ctx.canvasMetrics.clip;
      if (screenX < c.left || screenX >= c.right || screenY < c.top || screenY >= c.bottom) return false;
      const hit = document.elementFromPoint(x, y);
      const target = event.target;
      if (target instanceof Element && hit && target !== hit && !target.contains(hit) && !hit.contains(target)) return false;
      let child = window;
      try {
        while (child !== child.parent) {
          const element = child.frameElement;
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
      if (!ctx.canvas || ctx.probingNavigation || event.composedPath().includes(ctx.host)) return;
      if (!canvasHit(event)) { setCanvasHover(null); block(event); }
    }, { capture: true, passive: false });
  }

  function contextMenuTarget(event) {
    const pointHit = Number.isFinite(event?.clientX) && Number.isFinite(event?.clientY)
      ? document.elementFromPoint?.(event.clientX, event.clientY)
      : null;
    const rawTarget = (pointHit?.nodeType === 1 ? pointHit : pointHit?.parentElement)
      ?? event?.composedPath?.().find(node => node?.nodeType === 1)
      ?? (event?.target?.nodeType === 1 ? event.target : event?.target?.parentElement)
      ?? null;
    const hit = ctx.resolveExpandableTarget?.(rawTarget);
    return hit ? ctx.buildExpandableElementInfo?.(hit.node, hit.selector) ?? null : null;
  }

  function reportContextMenu(event) {
    if (!ctx.binding || event.defaultPrevented) return;
    event.preventDefault();
    const element = contextMenuTarget(event);
    ctx.signal(BRIDGE_PAGE_TYPES.CONTEXTMENU, {
      x: event.clientX,
      y: event.clientY,
      ...(element ? { element } : {}),
    });
  }

  window.addEventListener('contextmenu', event => {
    if (ctx.canvasTool !== 'preview') reportContextMenu(event);
  }, true);
  window.addEventListener('contextmenu', event => {
    if (ctx.canvasTool === 'preview') reportContextMenu(event);
  });

  function setCanvasHover(element) {
    if (ctx.canvasHover === element) return;
    ctx.canvasHover?.removeAttribute('data-miyoo-canvas-hover');
    ctx.canvasHover = element;
    ctx.canvasHover?.setAttribute('data-miyoo-canvas-hover', '');
    if (ctx.canvasTool === 'edit' && ctx.editTarget) ctx.renderMeasurement();
  }

  let hoveredLinkAnchorId = null;
  function setHoveredLinkAnchor(edgeId) {
    const next = typeof edgeId === 'string' && edgeId ? edgeId : null;
    if (hoveredLinkAnchorId === next) return;
    hoveredLinkAnchorId = next;
    ctx.signal(BRIDGE_PAGE_TYPES.LINK_ANCHOR_HOVER, { edgeId: next });
  }

  function setSpaceOverlay(active) {
    ctx.hostSpace = Boolean(active);
    if (ctx.hostSpace) {
      ctx.modifierPickPress = false;
      setCanvasPick(false);
      setCanvasHover(null);
      setHoveredLinkAnchor(null);
      clearCommentPointer();
    }
    for (const record of ctx.nestedFrames.values()) ctx.nestedPost(record, BRIDGE_COMMANDS.CANVAS_SPACE, { active: ctx.hostSpace });
  }

  function setCanvasPick(active) {
    const next = Boolean(active && ctx.canvas && ctx.binding && ctx.canvasInteractive && ctx.canvasTool === 'preview' && !ctx.space && !ctx.hostSpace && !ctx.restoring);
    if (ctx.modifierPick !== next) {
      ctx.modifierPick = next;
      if (next) {
        setHoveredLinkAnchor(null);
        document.documentElement?.setAttribute?.('data-miyoo-canvas-pick', 'true');
      } else document.documentElement?.removeAttribute?.('data-miyoo-canvas-pick');
      for (const record of ctx.nestedFrames.values()) ctx.nestedPost(record, BRIDGE_COMMANDS.CANVAS_PICK, { active: next });
    }
    if (!next) {
      if (ctx.canvasTool === 'preview') setCanvasHover(null);
      return;
    }
    if (ctx.lastPointerClient && !ctx.canvasHover) {
      const hit = targetAt(ctx.lastPointerClient.x, ctx.lastPointerClient.y);
      const picked = hit && !ctx.nestedFrames.has(hit) ? pickedElementFromNode(hit) : null;
      setCanvasHover(picked);
    }
  }

  let pointerFrame = 0;
  let pointerPoint;
  function clearCommentPointer() {
    if (!pointerPoint) return;
    cancelAnimationFrame(pointerFrame);
    pointerFrame = 0;
    pointerPoint = ctx.pointerOwner = null;
    document.documentElement.removeAttribute('data-miyoo-comment-pointer');
    ctx.signal(BRIDGE_PAGE_TYPES.COMMENT_POINTER, { point: null });
  }

  function pointerEnabled() {
    return ctx.canvas && ctx.binding && ctx.canvasInteractive && ctx.canvasTool === 'comment' && !ctx.space && !ctx.hostSpace && !ctx.restoring &&
      !document.hidden && ctx.canvasMetrics.clip;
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
    localPress = pointerEnabled() && event.isTrusted && event.pointerType === 'mouse';
  }, true);
  window.addEventListener('pointerup', event => {
    const local = localPress;
    cancelRelease();
    if (local || !pointerEnabled() || !event.isTrusted || !event.isPrimary || event.button !== 0 ||
        event.pointerType !== 'mouse' || !canvasHit(event)) return;
    const pt = { x: event.clientX, y: event.clientY };
    releaseFrame = requestAnimationFrame(() => {
      releaseFrame = 0;
      if (pointerEnabled()) ctx.signal(BRIDGE_PAGE_TYPES.COMMENT_POINTER, { point: pt, released: true });
    });
  }, true);
  for (const type of ['click', 'pointercancel', 'keydown']) window.addEventListener(type, cancelRelease, true);
  for (const type of ['blur', 'pagehide']) window.addEventListener(type, cancelRelease);

  function commentPointer(x, y, owner = null) {
    if (!pointerEnabled() || !Number.isFinite(x) || !Number.isFinite(y) ||
        x < 0 || x >= innerWidth || y < 0 || y >= innerHeight) return clearCommentPointer();
    pointerPoint = { x, y };
    ctx.pointerOwner = owner;
    if (pointerFrame) return;
    pointerFrame = requestAnimationFrame(() => {
      pointerFrame = 0;
      if (!pointerEnabled() || (ctx.pointerOwner && document.elementFromPoint(pointerPoint.x, pointerPoint.y) !== ctx.pointerOwner.frame)) return clearCommentPointer();
      if (!ctx.pointerOwner) document.documentElement.toggleAttribute('data-miyoo-comment-pointer', true);
      ctx.signal(BRIDGE_PAGE_TYPES.COMMENT_POINTER, { point: pointerPoint });
    });
  }

  window.addEventListener('pointermove', event => {
    if (event.buttons && pointerEnabled()) localPress = true;
    if (!pointerEnabled() || event.pointerType === 'touch' || event.buttons || !canvasHit(event)) return clearCommentPointer();
    commentPointer(event.clientX, event.clientY);
  }, true);
  window.addEventListener('pointerout', event => {
    if (!event.relatedTarget && !ctx.pointerOwner) clearCommentPointer();
  }, true);
  window.addEventListener('touchstart', clearCommentPointer, { capture: true, passive: true });
  for (const type of ['pointercancel', 'blur', 'pagehide']) window.addEventListener(type, clearCommentPointer);
  document.addEventListener('visibilitychange', clearCommentPointer);

  function setCanvasTool(tool) {
    if (ctx.canvasTool === tool) {
      if (document.documentElement) document.documentElement.dataset.miyooCanvasTool = tool;
      return;
    }
    cancelRelease();
    const keepSelection = tool === 'edit' && ((ctx.pendingEditTarget && ctx.pendingEditTarget === ctx.editTarget) || (ctx.pendingEnterEdit && ctx.activeNested));
    ctx.pendingEditTarget = null;
    ctx.pendingEnterEdit = false;
    ctx.modifierPickPress = false;
    if (!keepSelection) {
      ctx.editTarget?.removeAttribute('data-miyoo-canvas-selected');
      ctx.editTarget = null;
      ctx.editHit = null;
      ctx.activeNested = null;
      ctx.clearSharedOutlines();
      ctx.renderMeasurement();
    }
    setCanvasHover(null);
    setHoveredLinkAnchor(null);
    clearCommentPointer();
    ctx.canvasTool = tool;
    if (tool !== 'preview') {
      ctx.modifierPick = false;
      document.documentElement?.removeAttribute?.('data-miyoo-canvas-pick');
    }
    for (const record of ctx.nestedFrames.values()) {
      ctx.nestedPost(record, BRIDGE_COMMANDS.SET_CANVAS_TOOL, { tool, ...(keepSelection && record === ctx.activeNested ? { preserveSelection: true } : null) });
    }
    ctx.mode = tool === 'comment';
    document.documentElement.dataset.miyooCanvasTool = tool;
    if (ctx.mode) {
      const modal = document.querySelector('dialog:modal');
      if (modal) modal.append(ctx.host);
    } else if (ctx.host.parentElement !== document.body) {
      document.body.append(ctx.host);
    }
  }

  function changeCanvasTool(tool, options) {
    if (ctx.canvasTool === tool) {
      if (document.documentElement) document.documentElement.dataset.miyooCanvasTool = tool;
      return;
    }
    ctx.disclosureAction += 1;
    ctx.locatingElement = false;
    ctx.suppressTouchClick = false;
    if (options?.preserveSelection) {
      if (ctx.editTarget) ctx.pendingEditTarget = ctx.editTarget;
      if (ctx.activeNested) ctx.pendingEnterEdit = true;
    }
    setCanvasTool(tool);
    renderOverlay();
  }

  function pickedElementFromNode(element) {
    if (!(element instanceof Element) || element.closest?.(miyooOverlaySelector)) return null;
    return element.closest?.('button,a,input,textarea,select,[role="button"]')
      || element.closest?.('svg') || element;
  }

  function pickedElement(event) {
    const element = event.composedPath().find(node => node instanceof Element);
    return pickedElementFromNode(element);
  }

  function selectForEdit(el, selector, locating = false, options = null) {
    if (!el?.style) return null;
    ctx.clearSharedOutlines();
    ctx.activeNested = null;
    for (const record of ctx.nestedFrames.values()) ctx.nestedPost(record, BRIDGE_COMMANDS.CLEAR_SELECTION);
    ctx.editTarget?.removeAttribute('data-miyoo-canvas-selected');
    ctx.editTarget = el;
    ctx.editTarget.setAttribute('data-miyoo-canvas-selected', '');
    ctx.locatingElement = locating;
    ctx.pendingEditTarget = options?.enterEdit ? el : null;
    ctx.pendingEnterEdit = false;
    mountSurface();
    renderOverlay();
    const element = describe(el, selector);
    ctx.signal(BRIDGE_PAGE_TYPES.INSPECT_SELECT, { element, ...(options?.enterEdit ? { enterEdit: true } : null) });
    return element;
  }

  function selectForHit(el) {
    if (!el?.style) return;
    if (ctx.editHit === el && ctx.editTarget?.isConnected && (ctx.editTarget === el || ctx.editTarget.contains(el))) {
      selectForEdit(ctx.editTarget.parentElement || el);
    } else {
      ctx.editHit = el;
      selectForEdit(el);
    }
  }

  function clearSelection() {
    ctx.editTarget?.removeAttribute('data-miyoo-canvas-selected');
    ctx.editTarget = ctx.editHit = null;
    ctx.locatingElement = false;
    ctx.clearSharedOutlines();
    for (const record of ctx.nestedFrames.values()) ctx.nestedPost(record, BRIDGE_COMMANDS.CLEAR_SELECTION);
    ctx.activeNested = null;
    renderOverlay();
  }

  const gestures = installGesturesAndKeys(ctx, { block, setCanvasHover, setCanvasPick, setHoveredLinkAnchor });

  function edit(el, x, y) {
    clearCommentPointer();
    ctx.signal(BRIDGE_PAGE_TYPES.ANNOTATION_ADD, { anchor: ctx.context(el, x, y), point: { x, y, width: innerWidth, height: innerHeight } });
  }

  window.addEventListener('pointermove', event => {
    if (!ctx.canvas || ctx.canvasTool === 'preview' || ctx.space || ctx.hostSpace || ctx.restoring || event.composedPath().includes(ctx.host)) return;
    const el = ctx.canvasTool === 'comment' ? pickedElement(event) : event.composedPath().find(node => node instanceof Element);
    if (ctx.canvasHover === el) return;
    ctx.signal(BRIDGE_PAGE_TYPES.INSPECT_HOVER, { element: el ? describe(el, undefined, false) : null });
  }, true);

  let previewDownClient = null;
  for (const type of ['pointerdown', 'pointerup', 'mousedown', 'mouseup',
    'pointermove', 'click', 'dblclick', 'auxclick', 'contextmenu', 'dragstart']) {
    window.addEventListener(type, event => {
      if (!ctx.canvas || ctx.restoring || ctx.probingNavigation || event.composedPath().includes(ctx.host)) return;
      if (ctx.space || ctx.hostSpace) {
        setCanvasHover(null);
        setCanvasPick(false);
        setHoveredLinkAnchor(null);
        block(event);
        return;
      }
      if (ctx.canvasTool === 'preview') {
        if (type === 'pointermove') {
          ctx.lastPointerClient = Number.isFinite(event.clientX) && Number.isFinite(event.clientY)
            ? { x: event.clientX, y: event.clientY } : null;
          if (ctx.canvasInteractive && hasPickModifier(event) && (!ctx.canvasMetrics.clip || gestures.canvasPointToScreen(event.clientX, event.clientY))) {
            setHoveredLinkAnchor(null);
            setCanvasPick(true);
            const hit = event.composedPath().find(node => node instanceof Element);
            const el = hit && !ctx.nestedFrames.has(hit) ? pickedElementFromNode(hit) : null;
            setCanvasHover(el);
          } else {
            setCanvasPick(false);
            const hit = ctx.canvasInteractive && (!ctx.canvasMetrics.clip || gestures.canvasPointToScreen(event.clientX, event.clientY))
              ? event.composedPath().find(node => node instanceof Element) : null;
            const match = hit && !hit.closest?.(miyooOverlaySelector) ? ctx.findMatchingLinkAnchor(hit) : null;
            setHoveredLinkAnchor(match?.id ?? null);
          }
          return;
        }
        const primary = event.button === 0 || (type === 'pointerup' && event.pointerType === 'touch');
        const modifierActive = ctx.canvasInteractive && hasPickModifier(event);
        if ((primary && modifierActive) || (ctx.modifierPickPress && type !== 'contextmenu')) {
          if (type === 'pointerdown' || type === 'mousedown') {
            ctx.modifierPickPress = true;
            block(event);
            return;
          }
          const picking = type === 'click' || type === 'auxclick' || (type === 'pointerup' && event.pointerType === 'touch');
          if (!picking || (type === 'click' && event.pointerType === 'touch')) {
            block(event);
            return;
          }
          if (type === 'pointerup' && event.pointerType === 'touch') {
            ctx.suppressTouchClick = true;
            setTimeout(() => { ctx.suppressTouchClick = false; }, 700);
          }
          if (type === 'click' || type === 'auxclick' || type === 'pointerup') ctx.modifierPickPress = false;
          block(event);
          const el = pickedElement(event);
          setCanvasHover(null);
          setCanvasPick(false);
          if (el) selectForEdit(el, undefined, false, { enterEdit: true });
          return;
        }
        if (ctx.canvasInteractive && event.button === 0 && (type === 'pointerdown' || type === 'click')) {
          if (type === 'pointerdown') {
            previewDownClient = { x: event.clientX, y: event.clientY };
            const pt = gestures.canvasPointToScreen(event.clientX, event.clientY);
            if (pt) ctx.signal(BRIDGE_PAGE_TYPES.CANVAS_POINTER, { x: Math.round(pt.x), y: Math.round(pt.y), phase: 'down' });
          } else {
            const moved = previewDownClient ? Math.hypot(event.clientX - previewDownClient.x, event.clientY - previewDownClient.y) : 0;
            previewDownClient = null;
            if (moved <= 12) {
              const pt = gestures.canvasPointToScreen(event.clientX, event.clientY);
              if (pt) ctx.signal(BRIDGE_PAGE_TYPES.CANVAS_POINTER, { x: Math.round(pt.x), y: Math.round(pt.y), phase: 'click' });
            }
          }
        }
        if (type === 'click' && event.button === 0 && !event.altKey && !event.shiftKey && !event.defaultPrevented && ctx.canvasInteractive) {
          const target = event.composedPath().find(node => node instanceof Element);
          const match = target && !target.closest?.(miyooOverlaySelector) ? ctx.findMatchingLinkAnchor(target) : null;
          if (match) {
            setHoveredLinkAnchor(null);
            block(event);
            ctx.signal(BRIDGE_PAGE_TYPES.FOLLOW_LINK, { edgeId: match.id });
          }
        }
        return;
      }
      const picking = type === 'click' || (type === 'pointerup' && event.pointerType === 'touch');
      if (type !== 'pointermove' && !picking) { block(event); return; }
      if (type === 'click' && event.pointerType === 'touch') { block(event); return; }
      if (type === 'pointerup' && event.pointerType === 'touch') {
        ctx.suppressTouchClick = true;
        setTimeout(() => { ctx.suppressTouchClick = false; }, 700);
      }
      const el = ctx.canvasTool === 'comment' ? pickedElement(event) : event.composedPath().find(node => node instanceof Element);
      block(event);
      if (type === 'pointermove') {
        setCanvasHover(el);
      } else if (el && ctx.canvasTool === 'comment') {
        setCanvasHover(null);
        edit(el, event.clientX, event.clientY);
      } else if (el) selectForHit(pickedElement(event));
    }, { capture: true, passive: false });
  }

  gestures.registerZoomAndKeyListeners();

  function targetAt(x, y) {
    if (!Number.isFinite(x) || !Number.isFinite(y)) throw new Error('点选坐标无效');
    return document.elementsFromPoint(x, y).find(element => !element.closest(miyooOverlaySelector));
  }

  Object.assign(ctx, {
    find, selectorOf, describe, mountSurface, renderOverlay, setCanvasHover,
    hasPickModifier, isSpaceKey, isEditableEvent, setSpaceOverlay, setCanvasPick,
    clearCommentPointer, pointerEnabled, commentPointer, setCanvasTool,
    changeCanvasTool, selectForEdit, clearSelection, targetAt,
  });
}
