import { BRIDGE_COMMANDS, BRIDGE_PAGE_TYPES } from '@miyoo/schema/bridge-messages';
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

  const ATOMIC_CLASS_RE = /^x[a-z0-9]{5,7}$/;
  function compactClasses(node) {
    const list = [...node.classList];
    const full = list.map(name => '.' + CSS.escape(name)).join('');
    if (!list.length || (full.length <= 64 && list.length <= 4)) return full;
    // 对大量原子类（StyleX / Tailwind）优先保留语义类并限长，避免变更单 id 超 schema maxLength。
    const preferred = list.filter(name => !ATOMIC_CLASS_RE.test(name));
    let out = '', count = 0;
    for (const name of (preferred.length ? preferred : list)) {
      const part = '.' + CSS.escape(name);
      if (count >= 3) break;
      if (out.length + part.length > 64) continue;
      out += part;
      count += 1;
    }
    return out;
  }

  function selectorOf(element) {
    const unique = candidate => find(candidate) === element && document.querySelectorAll(candidate).length === 1;
    if (element.id && unique('#' + CSS.escape(element.id))) return '#' + CSS.escape(element.id);
    if (element.hasAttribute('data-testid')) {
      const testId = '[data-testid="' + CSS.escape(element.getAttribute('data-testid')) + '"]';
      if (unique(testId)) return testId;
    }
    let path = '';
    for (let node = element; node; node = node.parentElement) {
      const tag = CSS.escape(node.localName), classes = compactClasses(node);
      const siblings = [...(node.parentElement?.children ?? [])].filter(sibling => sibling.localName === node.localName);
      const suffix = siblings.length > 1 ? ':nth-of-type(' + (siblings.indexOf(node) + 1) + ')' : '';
      const tail = path ? ' > ' + path : '';
      const anchor = node !== element && (node.id ? '#' + CSS.escape(node.id)
        : node.hasAttribute('data-testid') ? '[data-testid="' + CSS.escape(node.getAttribute('data-testid')) + '"]' : null);
      if (anchor && unique(anchor + tail)) return anchor + tail;
      if (unique(tag + classes + tail)) return tag + classes + tail;
      path = tag + classes + suffix + tail;
      if (unique(path)) return path;
    }
    return null;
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
    return {
      selector, canSelectParent: Boolean(element.parentElement), tag: element.localName, id: element.id, classes: [...element.classList],
      text, hasDirectText, isSvg, isSvgGraphic, expandable,
      ...(expandTarget ? { expandTarget } : {}),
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
      let x = pt.clientX, y = pt.clientY;
      if (!Number.isFinite(x) || !Number.isFinite(y) || x < 0 || y < 0 || x >= innerWidth || y >= innerHeight) return false;
      const screenX = ctx.canvasMetrics.x + x * ctx.canvasMetrics.sx, screenY = ctx.canvasMetrics.y + y * ctx.canvasMetrics.sy, c = ctx.canvasMetrics.clip;
      if (screenX < c.left || screenX >= c.right || screenY < c.top || screenY >= c.bottom) return false;
      const hit = document.elementFromPoint(x, y), target = event.target;
      if (target instanceof Element && hit && target !== hit && !target.contains(hit) && !hit.contains(target)) return false;
      let child = window;
      try {
        while (child !== child.parent) {
          const element = child.frameElement;
          if (!element) break;
          const rect = element.getBoundingClientRect(), sx = rect.width / element.offsetWidth, sy = rect.height / element.offsetHeight;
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

  // 点选态先报告画板菜单，再由页面输入隔离器阻止事件。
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
  const hasPickModifier = event => Boolean((event.metaKey || event.ctrlKey) && !event.altKey);
  const isSpaceKey = event => event.code === 'Space' || event.key === ' ';
  const isZoomWheel = event => Boolean((event.metaKey || event.ctrlKey) && !event.altKey);
  const editableSelector = 'input,textarea,select,[role="textbox"],[role="searchbox"],[role="combobox"],[role="spinbutton"]';
  const nonTextInputTypes = new Set(['button', 'checkbox', 'radio', 'file', 'range', 'submit', 'reset', 'image', 'color', 'hidden']);
  const isTextInputNode = node => {
    if (!node || typeof node !== 'object') return false;
    if (node.isContentEditable === true) return true;
    const tag = String(node.tagName ?? node.localName ?? '').toUpperCase();
    if (tag === 'TEXTAREA') return true;
    if (tag === 'INPUT') return !nonTextInputTypes.has(String(node.type ?? node.getAttribute?.('type') ?? 'text').toLowerCase());
    const role = String(node.getAttribute?.('role') ?? node.role ?? '').toLowerCase();
    if (role === 'textbox' || role === 'searchbox' || role === 'spinbutton') return true;
    if (role === 'combobox') return String(node.getAttribute?.('aria-expanded') ?? node['aria-expanded'] ?? '') === 'true';
    return typeof node.isContentEditable !== 'boolean' && Boolean(node.matches?.('[contenteditable]:not([contenteditable="false"])'));
  };
  const isEditableNode = node => Boolean(node && typeof node === 'object' && (node.isContentEditable === true ||
    node.matches?.(typeof node.isContentEditable === 'boolean' ? editableSelector : editableSelector + ',[contenteditable]:not([contenteditable="false"])')));
  const isTextInputEvent = event => {
    const path = typeof event.composedPath === 'function' ? event.composedPath() : null;
    if (path?.length) return path.some(isTextInputNode);
    const target = event.target === window || event.target === document ? document.activeElement : event.target;
    for (let cur = target; cur; cur = cur.parentElement) if (isTextInputNode(cur)) return true;
    return false;
  };
  function isEditableEvent(event) {
    const path = typeof event.composedPath === 'function' ? event.composedPath() : null;
    const primary = path?.find(n => n && (typeof n.matches === 'function' || typeof n.closest === 'function' || typeof n.isContentEditable === 'boolean'));
    if (primary) {
      if (primary.isContentEditable === true) return true;
      const sel = typeof primary.isContentEditable === 'boolean' ? editableSelector : editableSelector + ',[contenteditable]:not([contenteditable="false"])';
      return path.some(n => n && (typeof primary.isContentEditable === 'boolean' ? Boolean(n.matches?.(editableSelector)) : isEditableNode(n))) || Boolean(primary.closest?.(sel));
    }
    const target = event.target === window || event.target === document ? document.activeElement : event.target;
    return isEditableNode(target) || Boolean(target?.closest?.(editableSelector + ',[contenteditable]:not([contenteditable="false"])'));
  }
  function canvasPointToScreen(clientX, clientY) {
    if (!Number.isFinite(clientX) || !Number.isFinite(clientY) || clientX < 0 || clientY < 0 || clientX >= innerWidth || clientY >= innerHeight) return null;
    const x = ctx.canvasMetrics.x + clientX * ctx.canvasMetrics.sx;
    const y = ctx.canvasMetrics.y + clientY * ctx.canvasMetrics.sy;
    const clip = ctx.canvasMetrics.clip;
    if (clip && (x < clip.left || x >= clip.right || y < clip.top || y >= clip.bottom)) return null;
    return { x, y };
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
  // 仅向已绑定的父画布发送当前文档的像素坐标。与元素级 inspect-hover 独立。
  let pointerFrame = 0, pointerPoint;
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
  // 镜头瞬移时，浏览器可能把按下交给父页 iframe 元素，只将松开发给子页。
  // 同文档点击仍完全由原 annotation-add 处理。无按下的释放只传坐标，不能单独创建标记。
  let localPress = false, releaseFrame = 0;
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

  let hoveredLinkAnchorId = null;
  function setHoveredLinkAnchor(edgeId) {
    const next = typeof edgeId === 'string' && edgeId ? edgeId : null;
    if (hoveredLinkAnchorId === next) return;
    hoveredLinkAnchorId = next;
    ctx.signal(BRIDGE_PAGE_TYPES.LINK_ANCHOR_HOVER, { edgeId: next });
  }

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
    // Icons and inline spans inside a control are selected as their control.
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
    } else { ctx.editHit = el; selectForEdit(el); }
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

  let multiTouch = false, touchReset;
  window.addEventListener('touchstart', event => {
    clearTimeout(touchReset);
    if (event.touches.length === 1 && !multiTouch) ctx.suppressTouchClick = false;
    if (event.touches.length >= 2) multiTouch = true;
  }, true);
  for (const type of ['touchend', 'touchcancel']) {
    window.addEventListener(type, event => {
      if (!event.touches.length) touchReset = setTimeout(() => { multiTouch = false; }, 0);
    }, true);
  }
  window.addEventListener('pointerup', event => {
    if (ctx.canvas && ctx.canvasTool !== 'preview' && multiTouch && event.pointerType === 'touch') {
      ctx.suppressTouchClick = true;
      block(event);
    }
  }, true);
  window.addEventListener('click', event => {
    if (ctx.canvas && !ctx.probingNavigation && ctx.suppressTouchClick) { ctx.suppressTouchClick = false; block(event); }
  }, true);
  window.addEventListener('pointerdown', event => {
    if (event.pointerType === 'touch') return;
    ctx.suppressTouchClick = false;
  }, true);

  function edit(el, x, y) {
    clearCommentPointer();
    ctx.signal(BRIDGE_PAGE_TYPES.ANNOTATION_ADD, { anchor: ctx.context(el, x, y), point: { x, y, width: innerWidth, height: innerHeight } });
  }

  let pinch = null, gestureScale, lastZoomWheel = -Infinity;
  function zoomScreenPoint(clientX, clientY) {
    if (ctx.canvasMetrics.clip) return canvasPointToScreen(clientX, clientY);
    if (!Number.isFinite(clientX) || !Number.isFinite(clientY)) return null;
    return { x: ctx.canvasMetrics.x + clientX * ctx.canvasMetrics.sx, y: ctx.canvasMetrics.y + clientY * ctx.canvasMetrics.sy };
  }
  function pinchSample(event) {
    if (event.touches?.length !== 2) return null;
    const [a, b] = event.touches;
    const pt = zoomScreenPoint((a.clientX + b.clientX) / 2, (a.clientY + b.clientY) / 2);
    const distance = Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY);
    if (pt && distance > 0) return { ...pt, distance };
    return null;
  }

  window.addEventListener('pointermove', event => {
    if (!ctx.canvas || ctx.canvasTool === 'preview' || ctx.space || ctx.hostSpace || ctx.restoring || event.composedPath().includes(ctx.host)) return;
    const el = ctx.canvasTool === 'comment' ? pickedElement(event) : event.composedPath().find(node => node instanceof Element);
    if (ctx.canvasHover === el) return;
    ctx.signal(BRIDGE_PAGE_TYPES.INSPECT_HOVER, { element: el ? describe(el, undefined, false) : null });
  }, true);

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
          if (ctx.canvasInteractive && hasPickModifier(event) && (!ctx.canvasMetrics.clip || canvasPointToScreen(event.clientX, event.clientY))) {
            setHoveredLinkAnchor(null);
            setCanvasPick(true);
            const hit = event.composedPath().find(node => node instanceof Element);
            const el = hit && !ctx.nestedFrames.has(hit) ? pickedElementFromNode(hit) : null;
            setCanvasHover(el);
          } else {
            setCanvasPick(false);
            const hit = ctx.canvasInteractive && (!ctx.canvasMetrics.clip || canvasPointToScreen(event.clientX, event.clientY))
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
          if (!picking) {
            block(event);
            return;
          }
          if (type === 'click' && event.pointerType === 'touch') {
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

  window.addEventListener('wheel', event => {
    if (!ctx.canvas) return;
    if (ctx.space || ctx.hostSpace) {
      setCanvasHover(null);
      block(event);
      return;
    }
    if (ctx.canvasInteractive && isZoomWheel(event)) {
      const pt = zoomScreenPoint(event.clientX, event.clientY);
      const now = performance.now();
      if (pt && !event.defaultPrevented && (event.cancelable || now - lastZoomWheel <= 160)) {
        lastZoomWheel = now;
        setCanvasHover(null);
        for (const record of ctx.nestedFrames.values()) ctx.nestedPost(record, BRIDGE_COMMANDS.CLEAR_HOVER);
        block(event);
        ctx.signal(BRIDGE_PAGE_TYPES.CANVAS_ZOOM, { x: pt.x, y: pt.y, deltaY: event.deltaY, deltaMode: event.deltaMode, pageHeight: innerHeight });
        return;
      }
    } else {
      lastZoomWheel = -Infinity;
    }
    if (ctx.canvasTool !== 'preview') block(event);
  }, { capture: true, passive: false });

  for (const type of ['touchstart', 'touchmove', 'touchend', 'touchcancel']) {
    window.addEventListener(type, event => {
      if (!ctx.canvas) return;
      if (ctx.space || ctx.hostSpace) {
        setCanvasHover(null);
        block(event);
        return;
      }
      if (ctx.canvasInteractive) {
        if (type === 'touchstart') {
          if (event.touches.length > 2) {
            if (pinch) { block(event); ctx.suppressTouchClick = true; setTimeout(() => { ctx.suppressTouchClick = false; }, 700); pinch = null; }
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
            ctx.signal(BRIDGE_PAGE_TYPES.CANVAS_ZOOM, { x: pinch.x, y: pinch.y, factor: next.distance / pinch.distance, dx: next.x - pinch.x, dy: next.y - pinch.y });
            pinch = next;
          }
          return;
        } else if ((type === 'touchend' || type === 'touchcancel') && pinch) {
          block(event);
          ctx.suppressTouchClick = true;
          setTimeout(() => { ctx.suppressTouchClick = false; }, 700);
          pinch = null;
          return;
        }
      }
      if (ctx.canvasTool !== 'preview') block(event);
    }, { capture: true, passive: false });
  }
  window.addEventListener('gesturestart', event => {
    if (!ctx.canvas || !ctx.canvasInteractive) return;
    if (!zoomScreenPoint(event.clientX, event.clientY)) return;
    setCanvasHover(null);
    block(event);
    if (!pinch) gestureScale = 1;
  }, { capture: true, passive: false });
  window.addEventListener('gesturechange', event => {
    if (!ctx.canvas || !ctx.canvasInteractive) return;
    if (pinch) { block(event); return; }
    if (!gestureScale) return;
    block(event);
    const pt = zoomScreenPoint(event.clientX, event.clientY);
    if (!pt || !Number.isFinite(event.scale) || event.scale <= 0) return;
    ctx.signal(BRIDGE_PAGE_TYPES.CANVAS_ZOOM, { x: pt.x, y: pt.y, factor: event.scale / gestureScale });
    gestureScale = event.scale;
  }, { capture: true, passive: false });
  window.addEventListener('gestureend', event => {
    if (!ctx.canvas || !ctx.canvasInteractive) return;
    if (pinch || gestureScale) block(event);
    gestureScale = undefined;
  }, { capture: true, passive: false });
  const clearPointerHover = () => {
    ctx.lastPointerClient = null;
    setCanvasPick(false);
    setCanvasHover(null);
    setHoveredLinkAnchor(null);
  };
  window.addEventListener('pointerout', event => {
    if (!event.relatedTarget) clearPointerHover();
  }, true);
  document.addEventListener('mouseleave', clearPointerHover);

  window.addEventListener('keydown', event => {
    if (!ctx.canvasInteractive || isSpaceKey(event)) return;
    if (ctx.canvasTool === 'preview' && !ctx.space && !ctx.hostSpace && hasPickModifier(event) &&
        (event.key === 'Meta' || event.key === 'Control')) {
      setCanvasPick(true);
    }
    forwardCanvasKey(event, ctx.signal);
  }, true);

  function forwardCanvasKey(event, sendSignal) {
    if (!ctx.canvas || !ctx.channel || event.isComposing || event.defaultPrevented) return;
    if (event.isTrusted && !event.repeat && event.metaKey && !event.ctrlKey && !event.altKey && !event.shiftKey &&
        event.key === '.' && !document.querySelector('dialog[open]')) {
      // The iframe can keep keyboard focus after the pointer moves back to the canvas.
      if (document.documentElement.matches(':hover')) block(event);
      sendSignal(BRIDGE_PAGE_TYPES.SHORTCUT, { key: 'toggle-panels' });
      return;
    }
    if (event.composedPath().includes(ctx.host)) {
      return;
    }
    const picking = ctx.canvasTool !== 'preview', key = event.key.toLowerCase();
    if (event.isTrusted && !event.repeat && key === 'tab' && !event.shiftKey && !event.ctrlKey && !event.metaKey && !event.altKey &&
        !isTextInputEvent(event) && !document.querySelector('dialog[open]')) {
      block(event);
      sendSignal(BRIDGE_PAGE_TYPES.SHORTCUT, { key: 'toggle-panels' });
      return;
    }
    const input = isEditableEvent(event);
    if (input && key !== 'escape') return;
    if (ctx.canvasZoomShortcuts && event.isTrusted && event.metaKey && !event.ctrlKey && !event.altKey) {
      const zoom = key === '0' ? 'zoom-fit' : key === '-' || key === '−' ? 'zoom-out'
        : key === '+' || key === '=' ? 'zoom-in' : '';
      if (zoom) {
        block(event);
        sendSignal(BRIDGE_PAGE_TYPES.SHORTCUT, { key: zoom });
        return;
      }
    }
    if (ctx.canvasTool === 'edit' && event.isTrusted && key === 'z' && !event.repeat && !event.altKey && !event.shiftKey &&
      event.ctrlKey !== event.metaKey) {
      block(event);
      sendSignal(BRIDGE_PAGE_TYPES.SHORTCUT, { key: 'undo-style' });
      return;
    }
    const escapeAllowed = key === 'escape' && (picking || !document.querySelector('dialog[open]'));
    if (event.isTrusted && !event.repeat && !event.ctrlKey && !event.metaKey && !event.altKey && !event.shiftKey &&
      (escapeAllowed || (!input && (key === 'v' || key === 'c')))) {
      block(event);
      sendSignal(BRIDGE_PAGE_TYPES.SHORTCUT, { key });
    } else if (picking && key !== 'tab' && !event.metaKey && !event.ctrlKey) block(event);
  }

  window.addEventListener('keydown', event => {
    if (!ctx.canvas || !ctx.canvasInteractive || ctx.canvasTool !== 'edit' || event.defaultPrevented ||
        !event.isTrusted || event.isComposing || event.repeat || event.altKey || !event.shiftKey ||
        event.ctrlKey === event.metaKey || event.key.toLowerCase() !== 'z' ||
        isEditableEvent(event)) return;
    block(event);
    ctx.signal(BRIDGE_PAGE_TYPES.SHORTCUT, { key: 'undo-style', redo: true });
  }, true);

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
