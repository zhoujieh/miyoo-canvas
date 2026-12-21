import { BRIDGE_CHANNEL, BRIDGE_COMMANDS, BRIDGE_PAGE_TYPES } from '@miyoo/schema/bridge-messages';

export function installAnchorsModule(ctx) {
  const { miyooOverlaySelector, sandboxed } = ctx;
  let anchorFrame = 0, anchorSignature = '';

  function selector(el) {
    if (!el || el === document.body) return 'body';
    if (el === document.documentElement) return 'html';
    if (el.id && document.querySelectorAll('#' + CSS.escape(el.id)).length === 1) return '#' + CSS.escape(el.id);
    const parts = [];
    for (let node = el; node?.parentElement && node !== document.body && parts.length < 12; node = node.parentElement) {
      const peers = [...node.parentElement.children].filter(x => x.tagName === node.tagName);
      parts.unshift(node.tagName.toLowerCase() + ':nth-of-type(' + (peers.indexOf(node) + 1) + ')');
      if (node.parentElement === document.body) parts.unshift('body');
    }
    return parts.join(' > ');
  }
  const textOf = el => (el?.getAttribute('aria-label') || el?.textContent || '').trim().replace(/\s+/g, ' ').slice(0, 160);
  function locator(el) { return { css: selector(el), tag: el.tagName, text: textOf(el) }; }
  function resolve(l) {
    if (!l) return null;
    let el;
    try { el = document.querySelector(l.css); } catch {}
    if (el?.tagName === l.tag && textOf(el) === l.text) return el;
    if (!l.text) return null;
    const matches = [...document.getElementsByTagName(l.tag)].filter(x => textOf(x) === l.text);
    return matches.length === 1 ? matches[0] : null;
  }
  function visible(el) {
    if (!el?.isConnected || el.closest('[hidden],[inert],[aria-hidden="true"]')) return false;
    const r = el.getBoundingClientRect(), s = getComputedStyle(el);
    return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none';
  }
  function establishesFixedContainingBlock(style) {
    if (!style) return false;
    if (style.transform && style.transform !== 'none') return true;
    if (style.translate && style.translate !== 'none') return true;
    if (style.rotate && style.rotate !== 'none') return true;
    if (style.scale && style.scale !== 'none') return true;
    if (style.perspective && style.perspective !== 'none') return true;
    if (style.filter && style.filter !== 'none') return true;
    if (style.backdropFilter && style.backdropFilter !== 'none') return true;
    if (style.contain && /\b(paint|layout|strict|content)\b/.test(style.contain)) return true;
    if (style.willChange && /\b(transform|perspective|filter|backdrop-filter)\b/.test(style.willChange)) return true;
    return false;
  }
  function forEachClippingAncestor(el, visitor) {
    if (!el) return true;
    let waitingForFixedContainer = getComputedStyle(el)?.position === 'fixed';
    for (let p = el.parentElement; p; p = p.parentElement) {
      if (p === document.body || p === document.documentElement) continue;
      const s = getComputedStyle(p);
      if (waitingForFixedContainer) {
        if (!establishesFixedContainingBlock(s)) continue;
        waitingForFixedContainer = s?.position === 'fixed';
      } else if (s?.position === 'fixed') {
        waitingForFixedContainer = true;
      }
      const overflowX = /(auto|scroll|hidden|clip)/.test(s?.overflowX || '');
      const overflowY = /(auto|scroll|hidden|clip)/.test(s?.overflowY || '');
      if (!overflowX && !overflowY) continue;
      if (visitor(p, overflowX, overflowY) === false) return false;
    }
    return true;
  }
  function point(el, anchor) {
    if (!visible(el)) return null;
    const r = el.getBoundingClientRect();
    const x = r.left + r.width * anchor.x, y = r.top + r.height * anchor.y;
    if (x < 0 || x > innerWidth || y < 0 || y > innerHeight) return null;
    const inside = forEachClippingAncestor(el, (p, overflowX, overflowY) => {
      const b = p.getBoundingClientRect();
      if (overflowY && (y < b.top || y > b.bottom)) return false;
      if (overflowX && (x < b.left || x > b.right)) return false;
      return true;
    });
    if (!inside) return null;
    const hit = document.elementsFromPoint(x, y).find(e => e !== ctx.host);
    if (hit && hit !== el && !el.contains(hit) && !hit.contains(el)) return null;
    return { x, y, r };
  }
  function scrollState(el) {
    const out = [];
    for (let p = el.parentElement; p; p = p.parentElement) {
      if (p.scrollHeight > p.clientHeight + 2 || p.scrollWidth > p.clientWidth + 2) {
        out.push({ target: locator(p), top: p.scrollTop, left: p.scrollLeft });
      }
    }
    return { window: { x: scrollX, y: scrollY }, containers: out };
  }
  // Only UI disclosure actions that actually reveal an overlay are eligible for replay.
  const overlaySelector = '[role="dialog"],[aria-modal="true"],dialog[open],[popover]:popover-open,[class*="modal"],[class*="Modal"],[class*="drawer"],[class*="Drawer"],[class*="popup"],[class*="Popup"],[class*="sheet"],[class*="Sheet"]';
  const overlays = () => [...document.querySelectorAll(overlaySelector)].filter(visible);
  ctx.trail = [];
  ctx.lastRoute = ctx.cleanURL();
  const unsafe = el => el.closest('form') || /保存|提交|确认支付|删除|清空|发送|发放|下单|购买|充值|启用|停用|退出|登录/.test(textOf(el));
  document.addEventListener('click', e => {
    if (ctx.mode || ctx.restoring || ctx.probingNavigation || e.composedPath().includes(ctx.host) || !e.isTrusted) return;
    const el = e.target.closest('button,a,[role="button"],[role="tab"],[aria-controls],[tabindex]') || e.target;
    if (unsafe(el)) return;
    const before = new Set(overlays()), route = ctx.cleanURL(), target = locator(el);
    scheduleDisclosure(() => {
      if (route !== ctx.cleanURL()) { ctx.trail = []; ctx.lastRoute = ctx.cleanURL(); return; }
      const opened = overlays().filter(x => !before.has(x));
      if (opened.length && !ctx.trail.some(a => a.target.css === target.css)) ctx.trail.push({ target, overlay: locator(opened[opened.length - 1]) });
      else if (el.getAttribute('role') === 'tab' && overlays().length) ctx.trail.push({ target });
      if (ctx.trail.length > 8) ctx.trail = ctx.trail.slice(-8);
    }, 180);
  }, true);
  function context(el, x, y) {
    const r = el.getBoundingClientRect();
    const open = overlays();
    return { route: ctx.cleanURL(), title: document.title, target: locator(el), x: (x - r.left) / r.width, y: (y - r.top) / r.height, scroll: scrollState(el), trail: open.length ? ctx.trail : [], overlay: open.length ? locator(open[open.length - 1]) : null };
  }

  function scheduleDisclosure(callback, delay) {
    const action = ++ctx.disclosureAction;
    setTimeout(() => {
      if (action === ctx.disclosureAction) callback();
    }, delay);
  }

  const wait = ctx.wait;
  async function focus(note, request) {
    ctx.restoring = request;
    try {
      if (ctx.cleanURL() !== note.anchor.route) return navigateAnchor(note.anchor.route);
      if (note.anchor.frames?.length) return await focusNested(note, request);
      if (note.anchor.overlay && !visible(resolve(note.anchor.overlay))) {
        for (const action of note.anchor.trail || []) {
          if (ctx.restoring !== request) return;
          let opener;
          for (let i = 0; i < 30; i++) { opener = resolve(action.target); if (visible(opener)) break; await wait(100); }
          if (!visible(opener) || unsafe(opener)) throw Error('无法恢复弹窗入口，请先打开对应弹窗');
          if (action.overlay && visible(resolve(action.overlay))) continue;
          opener.click();
          await wait(250);
        }
      }
      let el;
      for (let i = 0; i < 60; i++) {
        if (ctx.restoring !== request) return;
        el = resolve(note.anchor.target);
        if (visible(el) && (!note.anchor.overlay || visible(resolve(note.anchor.overlay)))) break;
        await wait(100);
      }
      if (!visible(el) || note.anchor.overlay && !visible(resolve(note.anchor.overlay))) throw Error('目标模块尚未加载，请打开对应页面后重试');
      for (const s of [...(note.anchor.scroll?.containers || [])].reverse()) {
        const c = resolve(s.target);
        if (c) c.scrollTo({ top: s.top, left: s.left, behavior: 'instant' });
      }
      window.scrollTo({ top: note.anchor.scroll?.window.y || 0, left: note.anchor.scroll?.window.x || 0, behavior: 'instant' });
      await wait(100);
      if (!point(el, note.anchor)) el.scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'instant' });
      await wait(160);
      if (ctx.restoring !== request) return;
      if (!point(el, note.anchor)) throw Error('目标被遮挡，请关闭遮挡层后重试');
      return { located: true };
    } catch (error) {
      if (ctx.restoring === request) throw error;
    } finally {
      if (ctx.restoring === request) ctx.restoring = 0;
    }
  }
  async function focusNested(note, request) {
    const frame = ctx.find(note.anchor.frames[0].selector), record = ctx.nestedFrames.get(frame);
    if (!record || !visible(frame)) throw Error('请先打开对应的组件页面');
    frame.scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'instant' });
    const child = {
      ...note,
      anchor: {
        ...note.anchor,
        route: note.anchor.frames[0].route,
        frames: note.anchor.frames.slice(1),
      },
    };
    const result = await ctx.nestedRequest(record, BRIDGE_COMMANDS.FOCUS_ANCHOR, { note: child, request });
    if (!result?.navigating) return result;
    for (let i = 0; i < 20; i++) {
      await wait(100);
      if (ctx.restoring !== request) return;
      if (record.synced && (await ctx.nestedRequest(record, BRIDGE_COMMANDS.GET_STATE)).route === child.anchor.route) {
        return await ctx.nestedRequest(record, BRIDGE_COMMANDS.FOCUS_ANCHOR, { note: child, request });
      }
    }
    throw Error('请先打开对应的组件页面');
  }

  function syncAnchors({ notes: entries }) {
    ctx.notes = Array.isArray(entries) ? entries : [];
    for (const record of ctx.nestedFrames.values()) ctx.nestedPost(record, BRIDGE_COMMANDS.SYNC_ANCHORS, { notes: ctx.nestedNotes(record) });
    scheduleAnchors();
  }

  function scheduleAnchors() {
    if (!ctx.binding || anchorFrame || !ctx.notes.length && !anchorSignature) return;
    anchorFrame = requestAnimationFrame(() => {
      anchorFrame = 0;
      const route = ctx.cleanURL();
      const points = Object.create(null);
      for (const { id, anchor } of ctx.notes) {
        if (anchor?.route !== route) continue;
        if (anchor.frames?.length) {
          const record = ctx.nestedFrames.get(ctx.find(anchor.frames[0].selector));
          const local = record?.points?.[id];
          if (local === null || record && !visible(record.frame)) points[id] = null;
          else if (local) {
            const screen = ctx.nestedPoint(record, local);
            const hit = document.elementFromPoint(screen.x, screen.y);
            points[id] = hit === record.frame ? screen : null;
          }
          continue;
        }
        const el = resolve(anchor.target);
        if (!el) continue;
        const visiblePoint = point(el, anchor);
        points[id] = visiblePoint ? { x: visiblePoint.x, y: visiblePoint.y, width: innerWidth, height: innerHeight } : null;
      }
      const signature = JSON.stringify(points);
      if (signature !== anchorSignature) {
        anchorSignature = signature;
        ctx.signal(BRIDGE_PAGE_TYPES.ANCHOR_POINTS, { points });
      }
      if (ctx.notes.length) scheduleAnchors();
    });
  }

  function navigateAnchor(route) {
    if (typeof route !== 'string' || !route.startsWith('/') || route.startsWith('//')) return null;
    const url = new URL(route, location.href);
    if (url.origin !== location.origin) return null;
    setTimeout(() => location.assign(url.href), 0);
    return { navigating: true };
  }

  let linkAnchorEntries = [], linkAnchorFrame = 0, linkAnchorSignature = '', linkResizeObserver;
  const roundCoord = value => Math.round(value * 100) / 100;
  const normAnchorText = value => String(value ?? '').trim().replace(/\s+/g, ' ');
  const interactiveAnchorSelector = 'button,a,[role="button"],[role="tab"],[role="menuitem"],[role="link"],input,select,textarea,[tabindex]';

  function anchorRouteMatches(expected) {
    if (typeof expected !== 'string' || !expected.trim()) return true;
    const target = expected.trim();
    const current = ctx.cleanURL();
    if (current === target) return true;
    return !/[?#]/.test(target) && location.pathname === target;
  }

  function isLinkTargetVisible(el) {
    if (!el?.isConnected) return false;
    for (let node = el; node && node.nodeType === 1; node = node.parentElement) {
      if (node.hasAttribute('hidden') || node.hasAttribute('inert') || node.getAttribute('aria-hidden') === 'true') return false;
      if (node.tagName === 'DETAILS' && !node.open && !el.closest('summary')) return false;
      const cs = getComputedStyle(node);
      if (cs.display === 'none' || cs.visibility === 'hidden' || Number.parseFloat(cs.opacity) === 0) return false;
    }
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0;
  }

  function clipRectToAncestors(rect, referenceEl) {
    let left = Math.max(rect.left, 0), top = Math.max(rect.top, 0);
    let right = Math.min(rect.right, innerWidth), bottom = Math.min(rect.bottom, innerHeight);
    forEachClippingAncestor(referenceEl, (p, overflowX, overflowY) => {
      const b = p.getBoundingClientRect();
      if (overflowX) { left = Math.max(left, b.left); right = Math.min(right, b.right); }
      if (overflowY) { top = Math.max(top, b.top); bottom = Math.min(bottom, b.bottom); }
      return right > left && bottom > top;
    });
    if (right <= left || bottom <= top) return null;
    return { x: roundCoord(left), y: roundCoord(top), w: roundCoord(right - left), h: roundCoord(bottom - top) };
  }

  function resolveLinkByText(rawText) {
    const target = normAnchorText(rawText);
    if (!target) return null;
    const matches = [];
    for (const el of document.querySelectorAll('*')) {
      if (el === document.documentElement || el === document.body) continue;
      if (el.closest(miyooOverlaySelector + ',script,style,noscript,template,svg')) continue;
      const aria = normAnchorText(el.getAttribute('aria-label'));
      const text = el.tagName === 'INPUT' && /^(button|submit|reset)$/i.test(el.type)
        ? normAnchorText(el.value)
        : normAnchorText(el.textContent);
      if (aria !== target && text !== target) continue;
      matches.push(el);
    }
    if (!matches.length) return null;
    const hasChildMatch = (el, onlyInteractive) => matches.some(other =>
      other !== el && el.contains(other) && (!onlyInteractive || other.matches(interactiveAnchorSelector)));
    matches.sort((a, b) => {
      const visDiff = Number(isLinkTargetVisible(b)) - Number(isLinkTargetVisible(a));
      if (visDiff) return visDiff;
      const intLeafA = a.matches(interactiveAnchorSelector) && !hasChildMatch(a, true) ? 0 : 1;
      const intLeafB = b.matches(interactiveAnchorSelector) && !hasChildMatch(b, true) ? 0 : 1;
      if (intLeafA !== intLeafB) return intLeafA - intLeafB;
      const leafA = hasChildMatch(a, false) ? 1 : 0;
      const leafB = hasChildMatch(b, false) ? 1 : 0;
      if (leafA !== leafB) return leafA - leafB;
      const ra = a.getBoundingClientRect(), rb = b.getBoundingClientRect();
      return (ra.width * ra.height) - (rb.width * rb.height);
    });
    return matches[0];
  }

  function resolveLinkByPoint(pt) {
    if (!pt || !Number.isFinite(pt.x) || !Number.isFinite(pt.y)) return null;
    if (pt.x < 0 || pt.x > 1 || pt.y < 0 || pt.y > 1) return null;
    const px = Math.min(Math.max(pt.x * innerWidth, 0), Math.max(0, innerWidth - 0.5));
    const py = Math.min(Math.max(pt.y * innerHeight, 0), Math.max(0, innerHeight - 0.5));
    const hits = document.elementsFromPoint(px, py);
    const vpArea = innerWidth * innerHeight || 1;
    for (const hit of hits) {
      if (!hit || hit === document.documentElement || hit === document.body) continue;
      if (hit.closest(miyooOverlaySelector)) continue;
      const interactive = hit.closest(interactiveAnchorSelector);
      const candidate = interactive && interactive !== document.body && interactive !== document.documentElement ? interactive : hit;
      const r = candidate.getBoundingClientRect();
      if (r.width <= 0 || r.height <= 0) continue;
      if ((r.width * r.height) / vpArea >= 0.85) continue;
      return candidate;
    }
    return null;
  }

  function parseNestedLinkSelector(sel) {
    if (typeof sel !== 'string' || !sel.startsWith('miyoo-frame:')) return null;
    try {
      const parsed = JSON.parse(sel.slice('miyoo-frame:'.length));
      if (Array.isArray(parsed) && parsed.length === 2 && typeof parsed[0] === 'string' && typeof parsed[1] === 'string') {
        return { frameSelector: parsed[0], innerSelector: parsed[1] };
      }
    } catch {}
    return null;
  }

  function nestedLinkAnchors(record) {
    const out = [];
    for (const entry of linkAnchorEntries) {
      const parsed = parseNestedLinkSelector(entry?.anchor?.selector);
      if (!parsed) continue;
      if (ctx.find(parsed.frameSelector) !== record.frame) continue;
      out.push({ id: entry.id, anchor: { ...entry.anchor, selector: parsed.innerSelector, route: undefined } });
    }
    return out;
  }

  function resolveLinkElement(anchor) {
    if (!anchor || typeof anchor !== 'object' || !anchorRouteMatches(anchor.route)) return null;
    const sel = typeof anchor.selector === 'string' ? anchor.selector.trim() : '';
    if (parseNestedLinkSelector(sel)) return null;
    if (sel) return ctx.find(sel);
    if (typeof anchor.text === 'string' && anchor.text.trim()) return resolveLinkByText(anchor.text);
    if (anchor.point) return resolveLinkByPoint(anchor.point);
    return null;
  }

  function findMatchingLinkAnchor(target) {
    if (!(target instanceof Element) || !linkAnchorEntries.length) return null;
    const matches = [];
    for (const entry of linkAnchorEntries) {
      if (typeof entry?.id !== 'string') continue;
      const el = resolveLinkElement(entry.anchor);
      if (!el || !isLinkTargetVisible(el)) continue;
      if (el === target || el.contains(target)) matches.push({ id: entry.id, el });
    }
    if (!matches.length) return null;
    if (matches.length === 1) return matches[0];
    matches.sort((a, b) => {
      if (a.el !== b.el) {
        if (b.el.contains(a.el)) return -1;
        if (a.el.contains(b.el)) return 1;
      }
      const ra = a.el.getBoundingClientRect();
      const rb = b.el.getBoundingClientRect();
      return (ra.width * ra.height) - (rb.width * rb.height);
    });
    return matches[0];
  }

  function measureLinkAnchor(entry, viewport) {
    const id = entry?.id;
    const anchor = entry?.anchor;
    if (typeof id !== 'string' || !anchor || typeof anchor !== 'object') {
      return { status: 'not-found', rect: null, viewport };
    }
    if (!anchorRouteMatches(anchor.route)) {
      return { status: 'not-found', rect: null, viewport };
    }
    const sel = typeof anchor.selector === 'string' ? anchor.selector.trim() : '';
    const nested = parseNestedLinkSelector(sel);
    if (nested) {
      const frame = ctx.find(nested.frameSelector);
      const record = frame && ctx.nestedFrames.get(frame);
      if (!frame || !record || !ctx.nestedDocument(record)) {
        return { status: 'not-found', rect: null, viewport };
      }
      if (!isLinkTargetVisible(frame)) {
        return { status: 'hidden', rect: null, viewport };
      }
      const inner = record.linkAnchors?.[id];
      if (!inner) return { status: 'not-found', rect: null, viewport };
      if (inner.status !== 'resolved' || !inner.rect) {
        return { status: inner.status ?? 'not-found', rect: null, viewport };
      }
      const fr = frame.getBoundingClientRect();
      const sx = frame.offsetWidth ? fr.width / frame.offsetWidth : 1;
      const sy = frame.offsetHeight ? fr.height / frame.offsetHeight : 1;
      const ox = fr.left + frame.clientLeft * sx + inner.rect.x * sx;
      const oy = fr.top + frame.clientTop * sy + inner.rect.y * sy;
      const clipped = clipRectToAncestors({
        left: ox, top: oy, right: ox + inner.rect.w * sx, bottom: oy + inner.rect.h * sy,
      }, frame);
      return clipped ? { status: 'resolved', rect: clipped, viewport } : { status: 'offscreen', rect: null, viewport };
    }
    let el = null;
    if (sel) el = ctx.find(sel);
    else if (typeof anchor.text === 'string' && anchor.text.trim()) el = resolveLinkByText(anchor.text);
    else if (anchor.point) el = resolveLinkByPoint(anchor.point);
    if (!el) return { status: 'not-found', rect: null, viewport };
    if (!isLinkTargetVisible(el)) return { status: 'hidden', rect: null, viewport };
    const clipped = clipRectToAncestors(el.getBoundingClientRect(), el);
    return clipped ? { status: 'resolved', rect: clipped, viewport } : { status: 'offscreen', rect: null, viewport };
  }

  function updateLinkResizeObserver() {
    if (typeof ResizeObserver === 'undefined') return;
    if (!linkAnchorEntries.length) {
      linkResizeObserver?.disconnect();
      return;
    }
    linkResizeObserver ??= new ResizeObserver(() => scheduleLinkAnchors());
    linkResizeObserver.disconnect();
    linkResizeObserver.observe(document.documentElement);
    if (document.body) linkResizeObserver.observe(document.body);
  }

  function scheduleLinkAnchors() {
    if (!ctx.binding || linkAnchorFrame || (!linkAnchorEntries.length && !linkAnchorSignature)) return;
    linkAnchorFrame = requestAnimationFrame(() => {
      linkAnchorFrame = 0;
      if (!ctx.binding) return;
      const viewport = { w: innerWidth, h: innerHeight };
      const anchors = Object.create(null);
      for (const entry of linkAnchorEntries) {
        if (typeof entry?.id !== 'string') continue;
        anchors[entry.id] = measureLinkAnchor(entry, viewport);
      }
      const signature = JSON.stringify(anchors);
      if (signature !== linkAnchorSignature) {
        linkAnchorSignature = signature;
        ctx.signal(BRIDGE_PAGE_TYPES.LINK_ANCHORS, { anchors });
      }
    });
  }

  function syncLinkAnchors({ anchors: entries }) {
    linkAnchorEntries = Array.isArray(entries) ? entries : [];
    for (const record of ctx.nestedFrames.values()) {
      if (record.connected) ctx.nestedPost(record, BRIDGE_COMMANDS.SYNC_LINK_ANCHORS, { anchors: nestedLinkAnchors(record) });
    }
    updateLinkResizeObserver();
    scheduleLinkAnchors();
  }

  function clearLinkAnchors() {
    linkAnchorEntries = [];
    linkAnchorSignature = '';
    linkResizeObserver?.disconnect();
    if (linkAnchorFrame) { cancelAnimationFrame(linkAnchorFrame); linkAnchorFrame = 0; }
  }

  for (const name of ['transitionend', 'animationend']) {
    window.addEventListener(name, () => {
      if (linkAnchorEntries.length) scheduleLinkAnchors();
    }, { capture: true, passive: true });
  }
  function receiveNestedLinkEvent(event) {
    if (!ctx.binding || sandboxed || event.origin !== window.origin) return;
    const data = event.data;
    if (data?.channel !== BRIDGE_CHANNEL) return;
    const record = [...ctx.nestedFrames.values()].find(item => event.source === item.frame.contentWindow);
    if (!record) return;
    if (data.type === BRIDGE_PAGE_TYPES.PAGEHIDE) {
      record.linkAnchors = {};
      record.linkToken = undefined;
      if (linkAnchorEntries.length) scheduleLinkAnchors();
      return;
    }
    if (!ctx.nestedDocument(record) || !record.connected || data.frameId !== record.frameId || data.token !== record.token) return;
    if (data.type === BRIDGE_PAGE_TYPES.STATE) {
      if (record.linkToken !== record.token) {
        record.linkToken = record.token;
        if (linkAnchorEntries.length) ctx.nestedPost(record, BRIDGE_COMMANDS.SYNC_LINK_ANCHORS, { anchors: nestedLinkAnchors(record) });
      }
      if (linkAnchorEntries.length) scheduleLinkAnchors();
    } else if (data.type === BRIDGE_PAGE_TYPES.LINK_ANCHORS) {
      record.linkAnchors = data.anchors && typeof data.anchors === 'object' ? data.anchors : {};
      if (linkAnchorEntries.length) scheduleLinkAnchors();
    }
  }

  ctx.visible = visible;
  ctx.context = context;
  ctx.focus = focus;
  ctx.syncAnchors = syncAnchors;
  ctx.scheduleAnchors = scheduleAnchors;
  ctx.findMatchingLinkAnchor = findMatchingLinkAnchor;
  ctx.syncLinkAnchors = syncLinkAnchors;
  ctx.clearLinkAnchors = clearLinkAnchors;
  ctx.receiveNestedLinkEvent = receiveNestedLinkEvent;
  ctx.refreshLinkAnchors = () => {
    if (linkAnchorEntries.length || linkAnchorSignature) scheduleLinkAnchors();
  };
}
