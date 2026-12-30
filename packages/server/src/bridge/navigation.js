// @ts-check
import { BRIDGE_PAGE_TYPES } from '@miyoo/schema/bridge-messages';

const PRIVATE_PARAM_TOKENS = new Set([
  'token', 'auth', 'authorization', 'session', 'sid', 'ticket',
  'password', 'passwd', 'secret', 'signature', 'sign', 'code', 'key', 'credential',
]);
const NON_EXPANDABLE_TAGS = new Set([
  'html', 'body', 'main', 'head', 'script', 'style', 'meta', 'link',
  'noscript', 'template', 'br', 'hr', 'iframe',
  'textarea', 'select', 'option', 'optgroup', 'label', 'fieldset', 'legend',
]);
const EXPANDABLE_INPUT_TYPES = new Set(['button', 'submit', 'image']);
const EXPANDABLE_ROLES = new Set(['button', 'link', 'menuitem', 'tab', 'option', 'treeitem']);
const MAX_EXPANDABLE_ANCESTOR_DEPTH = 6;
const STOP_EXPANDABLE_ANCESTOR_TAGS = new Set(['html', 'body', 'main']);
const NON_BUBBLING_EXPANDABLE_TAGS = new Set(['textarea', 'select', 'option', 'optgroup', 'iframe']);

/** @param {string} name @param {string} activeThemeParam */
function isPrivateParamName(name, activeThemeParam) {
  if (typeof name !== 'string' || !name) return false;
  if (/^__miyoo/i.test(name) || (activeThemeParam && name === activeThemeParam)) return true;
  const tokenized = name.replace(/([a-z0-9])([A-Z])/g, '$1_$2').replace(/([A-Z]+)([A-Z][a-z])/g, '$1_$2').toLowerCase().split(/[_-]+/).filter(Boolean);
  return tokenized.some(part => PRIVATE_PARAM_TOKENS.has(part));
}

/** @param {unknown} rawHref */
function hasUnsafeOrNonHttpScheme(rawHref) {
  if (typeof rawHref !== 'string' || /[\u0000-\u001F\u007F]/.test(rawHref)) return true;
  const trimmed = rawHref.trim();
  if (!trimmed) return false;
  const schemeMatch = /^([a-zA-Z][a-zA-Z0-9+.-]*):/.exec(trimmed);
  return Boolean(schemeMatch && schemeMatch[1].toLowerCase() !== 'http' && schemeMatch[1].toLowerCase() !== 'https');
}

/** @param {Element} node */
function isOversizedExpandableContainer(node) {
  const rect = node.getBoundingClientRect?.();
  const viewportArea = Math.max(1, (window.innerWidth || 0) * (window.innerHeight || 0));
  return Boolean(rect && rect.width > 0 && rect.height > 0 && rect.width * rect.height >= viewportArea * 0.85);
}

/** @param {URL} urlObj @param {string} activeThemeParam */
function stripInternalQueryParams(urlObj, activeThemeParam) {
  const clean = new URL(urlObj.href);
  for (const key of [...clean.searchParams.keys()]) {
    if (/^__miyoo/i.test(key) || (activeThemeParam && key === activeThemeParam)) clean.searchParams.delete(key);
  }
  return clean;
}

/** @param {string} key */
function readSessionJson(key) {
  try {
    const raw = typeof sessionStorage !== 'undefined' ? sessionStorage?.getItem?.(key) : null;
    return raw ? JSON.parse(raw) : null;
  } catch { return null; }
}

/** @param {string} key @param {unknown} value */
function writeSessionJson(key, value) {
  try {
    if (typeof sessionStorage !== 'undefined') sessionStorage?.setItem?.(key, JSON.stringify(value));
  } catch { /* 沙箱禁用 sessionStorage 时回退内存状态 */ }
}

/** @param {string} canvasOrigin */
function resolveExternalMpaReferrer(canvasOrigin) {
  try {
    const raw = typeof document !== 'undefined' && typeof document?.referrer === 'string' ? document.referrer.trim() : '';
    if (!raw) return '';
    const refOrigin = new URL(raw).origin;
    return refOrigin && refOrigin !== 'null' && refOrigin !== canvasOrigin ? raw : '';
  } catch { return ''; }
}

/** @param {{ miyooOverlaySelector: string, state: import('./bridge-env.d.ts').BridgeState, selectorOf?: (el: Element) => string }} ctx */
function createExpandableController({ miyooOverlaySelector, state, selectorOf }) {
  /** @param {unknown} rawHref @param {unknown} targetAttr @param {{ currentHref?: string, origin?: string, themeParam?: string, hasDownload?: boolean }} [options] */
  function classifyStackNavigation(rawHref, targetAttr, options = {}) {
    const currentHref = options.currentHref ?? location.href;
    const activeOrigin = options.origin ?? window.origin;
    const activeThemeParam = options.themeParam ?? state.themeParam;
    if (!rawHref || typeof rawHref !== 'string' || options.hasDownload) return { intercept: false };
    const normalizedTarget = typeof targetAttr === 'string' ? targetAttr.trim().toLowerCase() : '';
    if (normalizedTarget && normalizedTarget !== '_self' && normalizedTarget !== '_blank') return { intercept: false };
    if (/^[a-z][a-z0-9+.-]*:\/\/[^/?#]*@/i.test(rawHref)) return { intercept: false };
    let parsed, current;
    try { parsed = new URL(rawHref, currentHref); current = new URL(currentHref); } catch { return { intercept: false }; }
    if ((parsed.protocol !== 'http:' && parsed.protocol !== 'https:') || parsed.username || parsed.password) return { intercept: false };
    if (!activeOrigin || activeOrigin === 'null' || parsed.origin !== activeOrigin) return { intercept: false };
    if (parsed.pathname === current.pathname && parsed.search === current.search) return { intercept: false };
    for (const [param] of parsed.searchParams) {
      if (isPrivateParamName(param, activeThemeParam)) return { intercept: false };
    }
    return { intercept: true, url: parsed.href };
  }

  /** @param {any} element @param {CSSStyleDeclaration} [computed] */
  function isExpandableElement(element, computed) {
    if (!element || element.nodeType !== 1 || !element.isConnected) return false;
    const tag = (element.localName || '').toLowerCase();
    if (!tag || NON_EXPANDABLE_TAGS.has(tag)) return false;
    if (element.hasAttribute?.('disabled') || element.getAttribute?.('aria-disabled') === 'true') return false;
    const style = computed ?? (typeof getComputedStyle === 'function' ? getComputedStyle(element) : null);
    if (style?.pointerEvents === 'none') return false;
    if (tag === 'input') return EXPANDABLE_INPUT_TYPES.has((element.getAttribute?.('type') || element.type || 'text').toLowerCase());
    if (tag === 'a' || tag === 'area') return Boolean(element.hasAttribute?.('href') && !element.hasAttribute?.('download') && !hasUnsafeOrNonHttpScheme(element.getAttribute('href') ?? ''));
    if (tag === 'button' || tag === 'summary') return true;
    const role = (element.getAttribute?.('role') || '').trim().toLowerCase();
    if (role && EXPANDABLE_ROLES.has(role)) return true;
    if (element.hasAttribute?.('onclick') || typeof element.onclick === 'function' ||
        element.hasAttribute?.('data-href') || element.hasAttribute?.('data-to') ||
        element.hasAttribute?.('data-url') || element.hasAttribute?.('data-route')) return true;
    const root = document.documentElement;
    const bypass = Boolean(typeof getComputedStyle === 'function' && root && (root.dataset?.miyooCanvasTool === 'edit' || root.hasAttribute?.('data-miyoo-canvas-pick')));
    let nativeCursor = style?.cursor ?? '', parentCursor = '';
    if (bypass) {
      root.setAttribute('data-miyoo-measuring-cursor', '');
      try {
        nativeCursor = getComputedStyle(element)?.cursor ?? '';
        parentCursor = element.parentElement ? (getComputedStyle(element.parentElement)?.cursor ?? '') : '';
      } finally { root.removeAttribute('data-miyoo-measuring-cursor'); }
    } else if (element.parentElement && typeof getComputedStyle === 'function') {
      parentCursor = getComputedStyle(element.parentElement)?.cursor ?? '';
    }
    return nativeCursor === 'pointer' && parentCursor !== 'pointer' && !isOversizedExpandableContainer(element);
  }

  /** @param {any} rawTarget @param {{ selector?: string, computed?: CSSStyleDeclaration }} [options] */
  function resolveExpandableTarget(rawTarget, { selector: initialSelector = '', computed: initialComputed } = {}) {
    if (!rawTarget || rawTarget.nodeType !== 1 || !rawTarget.isConnected) return null;
    if (miyooOverlaySelector && rawTarget.closest?.(miyooOverlaySelector)) return null;
    const rawTag = (rawTarget.localName || '').toLowerCase();
    if (!rawTag || STOP_EXPANDABLE_ANCESTOR_TAGS.has(rawTag) || NON_BUBBLING_EXPANDABLE_TAGS.has(rawTag)) return null;
    if (rawTag === 'input' && !EXPANDABLE_INPUT_TYPES.has((rawTarget.getAttribute?.('type') || rawTarget.type || 'text').toLowerCase())) return null;
    for (let node = rawTarget, depth = 0; node && node.nodeType === 1 && depth <= MAX_EXPANDABLE_ANCESTOR_DEPTH; node = node.parentElement, depth += 1) {
      if (miyooOverlaySelector && node.closest?.(miyooOverlaySelector)) return null;
      const tag = (node.localName || '').toLowerCase();
      if (!tag || STOP_EXPANDABLE_ANCESTOR_TAGS.has(tag)) break;
      if (node.hasAttribute?.('disabled') || node.getAttribute?.('aria-disabled') === 'true') return null;
      if (depth > 0 && isOversizedExpandableContainer(node)) continue;
      if (!isExpandableElement(node, depth === 0 ? initialComputed : undefined)) continue;
      const selector = depth === 0 && initialSelector ? initialSelector : selectorOf?.(node);
      if (selector) return { node, selector };
    }
    return null;
  }

  /** @param {any} node @param {string} selector @param {CSSStyleDeclaration} [computed] */
  function buildExpandableElementInfo(node, selector, computed) {
    const rect = node.getBoundingClientRect?.();
    const style = computed ?? (typeof getComputedStyle === 'function' ? getComputedStyle(node) : null);
    const text = node.getClientRects?.().length && style?.visibility === 'visible'
      ? (node.innerText ?? node.textContent ?? '').trim().replace(/\s+/g, ' ').slice(0, 80) : '';
    return {
      selector, tag: (node.localName || '').toLowerCase(), text, expandable: true,
      ...(rect && Number.isFinite(rect.x) && Number.isFinite(rect.y) && Number.isFinite(rect.width) && Number.isFinite(rect.height)
        ? { rect: { x: rect.x, y: rect.y, w: rect.width, h: rect.height } } : {}),
    };
  }

  /** @param {unknown} rawUrl @param {{ currentHref?: string, origin?: string, themeParam?: string, hasDownload?: boolean }} [options] */
  function validateSafeSameOriginTarget(rawUrl, options = {}) {
    const currentHref = options.currentHref ?? location.href;
    const activeOrigin = options.origin ?? window.origin;
    const activeThemeParam = options.themeParam ?? state.themeParam;
    if (options.hasDownload) return { ok: false, reason: 'download' };
    if (typeof rawUrl !== 'string') return { ok: false, reason: 'invalid' };
    if (/[\u0000-\u001F\u007F]/.test(rawUrl)) return { ok: false, reason: 'unsafe-protocol' };
    const trimmed = rawUrl.trim();
    if (!trimmed || /^\\/.test(trimmed)) return { ok: false, reason: 'invalid' };
    if (trimmed === '#') return { ok: false, reason: 'same-page' };
    const schemeMatch = /^([a-zA-Z][a-zA-Z0-9+.-]*):/.exec(trimmed);
    if (schemeMatch && schemeMatch[1].toLowerCase() !== 'http' && schemeMatch[1].toLowerCase() !== 'https') return { ok: false, reason: 'unsafe-protocol' };
    if (/^(?:[a-zA-Z][a-zA-Z0-9+.-]*:)?\/\/[^/?#]*@/.test(trimmed)) return { ok: false, reason: 'credentials' };
    let parsed, current;
    try { parsed = new URL(trimmed, currentHref); current = new URL(currentHref); } catch { return { ok: false, reason: 'invalid' }; }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return { ok: false, reason: 'unsafe-protocol' };
    if (parsed.username || parsed.password) return { ok: false, reason: 'credentials' };
    if (!activeOrigin || activeOrigin === 'null' || parsed.origin !== activeOrigin || parsed.origin !== current.origin) return { ok: false, reason: 'cross-origin' };
    const cleanParsed = stripInternalQueryParams(parsed, activeThemeParam);
    if (cleanParsed.pathname.startsWith('//')) return { ok: false, reason: 'invalid' };
    const cleanCurrent = stripInternalQueryParams(current, activeThemeParam);
    const parsedHash = cleanParsed.hash === '#' ? '' : cleanParsed.hash;
    const currentHash = cleanCurrent.hash === '#' ? '' : cleanCurrent.hash;
    if (cleanParsed.pathname === cleanCurrent.pathname && cleanParsed.search === cleanCurrent.search && parsedHash === currentHash) {
      return { ok: false, reason: 'same-page' };
    }
    const path = cleanParsed.pathname + cleanParsed.search + parsedHash;
    return { ok: true, url: cleanParsed.origin + path, path };
  }

  return { classifyStackNavigation, isExpandableElement, resolveExpandableTarget, buildExpandableElementInfo, validateSafeSameOriginTarget };
}

/** @param {any} ctx @param {{ selector?: string, timeoutMs?: number }} [payload] */
function runProbeElementNavigation(ctx, { selector, timeoutMs } = {}) {
  const { state, find, validateSafeSameOriginTarget, origReplaceState, later, unlater } = ctx;
  if (state.navProbe) return Promise.resolve({ status: 'busy' });
  const element = find(selector || '');
  if (!element || !element.isConnected) return Promise.resolve({ status: 'not-found' });

  const staticAnchor = element.closest?.('a[href], area[href]') ?? null;
  if (staticAnchor) {
    if (staticAnchor.hasAttribute('download')) return Promise.resolve({ status: 'blocked', reason: 'download', source: 'anchor' });
    const checked = validateSafeSameOriginTarget(staticAnchor.getAttribute('href') ?? '');
    if (checked.ok) return Promise.resolve({ status: 'captured', url: checked.url, path: checked.path, source: 'anchor' });
    if (checked.reason === 'unsafe-protocol' || checked.reason === 'cross-origin' || checked.reason === 'credentials') {
      return Promise.resolve({ status: 'blocked', reason: checked.reason, source: 'anchor' });
    }
  }

  const waitMs = Math.min(1500, Math.max(50, Number.isFinite(Number(timeoutMs)) ? Math.round(Number(timeoutMs)) : 450));
  const initialHref = location.href, initialState = history?.state;

  return new Promise(resolve => {
    let settled = false, dispatching = false, teardownScheduled = false, cleanedUp = false;
    /** @type {any} */ let settledResult = null;
    /** @type {any} */ let timer = 0;

    /** @param {any} event */
    const onDocClick = event => {
      if (!state.navProbe || event.defaultPrevented) return;
      const anchor = event.target?.closest?.('a[href], area[href]');
      if (!anchor) return;
      if (event.cancelable) event.preventDefault();
      state.navProbe.capture(anchor.getAttribute('href') ?? '', 'anchor', { hasDownload: anchor.hasAttribute('download') });
    };
    /** @param {Event} event */
    const onDocSubmit = event => { if (state.navProbe && event.cancelable) event.preventDefault(); };
    const onHashChange = () => {
      if (!state.navProbe) return;
      const nextHref = location.href;
      if (origReplaceState && nextHref !== initialHref) {
        try { origReplaceState.call(history, initialState, '', initialHref); } catch { /* 忽略 */ }
      }
      state.navProbe.capture(nextHref, 'hashchange');
    };
    function teardown() {
      if (cleanedUp) return;
      cleanedUp = true;
      unlater(timer); timer = 0;
      document.removeEventListener?.('click', onDocClick);
      document.removeEventListener?.('submit', onDocSubmit);
      window.removeEventListener?.('hashchange', onHashChange, true);
      window.removeEventListener?.('pagehide', onPageHide);
      state.navProbe = null;
      state.probingNavigation = false;
    }
    const complete = () => { if (!cleanedUp) { teardown(); resolve(settledResult ?? { status: 'none' }); } };
    const scheduleComplete = () => { if (!teardownScheduled && !cleanedUp) { teardownScheduled = true; Promise.resolve().then(complete); } };
    /** @param {any} result @param {{ immediate?: boolean }} [options] */
    function finish(result, { immediate = false } = {}) {
      if (!settled) { settled = true; settledResult = result; unlater(timer); timer = 0; }
      if (immediate) complete();
      else if (!dispatching) scheduleComplete();
    }
    const onPageHide = () => finish({ status: 'none' }, { immediate: true });

    state.navProbe = {
      capture(/** @type {string} */ rawUrl, /** @type {string} */ source, /** @type {Record<string, any>} */ opts = {}) {
        if (settled) return;
        const checked = validateSafeSameOriginTarget(rawUrl, { ...opts, currentHref: initialHref });
        if (checked.ok) finish({ status: 'captured', url: checked.url, path: checked.path, source });
        else if (checked.reason !== 'same-page') finish({ status: 'blocked', reason: checked.reason, source });
      },
    };
    document.addEventListener?.('click', onDocClick);
    document.addEventListener?.('submit', onDocSubmit);
    window.addEventListener?.('hashchange', onHashChange, true);
    window.addEventListener?.('pagehide', onPageHide);
    timer = later(() => finish({ status: 'none' }, { immediate: true }), waitMs);

    state.probingNavigation = true;
    dispatching = true;
    try {
      if (typeof element.click === 'function') element.click();
      else element.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, view: window }));
    } catch { /* 忽略页面点击异常 */ } finally {
      dispatching = false;
      state.probingNavigation = false;
      if (settled && !cleanedUp) scheduleComplete();
    }
  });
}

/** @param {{ script: any, boardId: string, state: import('./bridge-env.d.ts').BridgeState, origReplaceState: any }} ctx */
function createLayerAndShadowHistory({ script, boardId, state, origReplaceState }) {
  const layerSeqKey = '__miyooLayerSeq';
  const scopeId = boardId || script?.dataset?.miyooBoard || 'default';
  const layerStorageKey = `${layerSeqKey}:${scopeId}`;
  const h5TrailStorageKey = `__miyooH5Trail:${scopeId}`;
  const layerHref = () => (typeof location !== 'undefined' && location?.href) || '';
  /** @param {any} hs */
  const canStampState = hs => hs === null || hs === undefined || (typeof hs === 'object' && !Array.isArray(hs));
  /** @param {any} hs */
  const readLayerSeq = hs => (hs && typeof hs === 'object' && !Array.isArray(hs) && typeof hs[layerSeqKey] === 'number' ? hs[layerSeqKey] : null);
  /** @param {any} hs @param {number} seq */
  const stampLayerSeq = (hs, seq) => (canStampState(hs) ? { ...(hs && typeof hs === 'object' ? hs : {}), [layerSeqKey]: seq } : hs);

  let layerBaseSeq = 0, layerCurrentSeq = 0, layerNextSeq = 1, layerAdopted = false;
  /** @type {{ entries: Array<{ seq: number, href: string }>, cursor: number }} */
  const layerMirror = { entries: [{ seq: 0, href: layerHref() }], cursor: 0 };
  const stackHint = script?.dataset?.miyooStack === 'true' && !state.isPc;
  const layerTracking = () => !window.navigation && (state.stackDeclared ? state.stackEnabled : stackHint);

  const persistLayerMirror = () => writeSessionJson(layerStorageKey, {
    baseSeq: layerBaseSeq, currentSeq: layerCurrentSeq, nextSeq: layerNextSeq, cursor: layerMirror.cursor, entries: layerMirror.entries,
  });

  /** @param {number} seq */
  function syncMirrorToSeq(seq) {
    const idx = layerMirror.entries.findIndex(item => item.seq === seq);
    if (idx >= 0) { layerMirror.cursor = idx; layerMirror.entries[idx].href = layerHref(); }
    else { layerMirror.entries.length = layerMirror.cursor + 1; layerMirror.entries.push({ seq, href: layerHref() }); layerMirror.cursor = layerMirror.entries.length - 1; }
    persistLayerMirror();
  }

  function resolveMirrorSeqOnTraverse() {
    const href = layerHref(), { entries, cursor } = layerMirror;
    if (cursor > 0 && entries[cursor - 1]?.href === href) layerMirror.cursor -= 1;
    else if (cursor + 1 < entries.length && entries[cursor + 1]?.href === href) layerMirror.cursor += 1;
    else if (entries[cursor]?.href !== href) {
      for (let i = entries.length - 1; i >= 0; i -= 1) { if (entries[i]?.href === href) { layerMirror.cursor = i; break; } }
    }
    const resolved = entries[layerMirror.cursor]?.seq;
    if (typeof resolved === 'number') { layerCurrentSeq = resolved; persistLayerMirror(); return resolved; }
    return null;
  }

  function adoptLayerHistory() {
    if (layerAdopted) return;
    layerAdopted = true;
    const existingSeq = readLayerSeq(history?.state);
    if (existingSeq !== null) {
      layerBaseSeq = layerCurrentSeq = existingSeq; layerNextSeq = existingSeq + 1;
      layerMirror.entries = [{ seq: existingSeq, href: layerHref() }]; layerMirror.cursor = 0;
      persistLayerMirror();
      return;
    }
    const stored = readSessionJson(layerStorageKey);
    if (stored && Array.isArray(stored.entries) && typeof stored.cursor === 'number' && stored.entries[stored.cursor]?.href === layerHref()) {
      layerBaseSeq = typeof stored.baseSeq === 'number' ? stored.baseSeq : 0;
      layerCurrentSeq = typeof stored.currentSeq === 'number' ? stored.currentSeq : layerBaseSeq;
      layerNextSeq = typeof stored.nextSeq === 'number' ? stored.nextSeq : layerCurrentSeq + 1;
      layerMirror.entries = stored.entries; layerMirror.cursor = stored.cursor;
      return;
    }
    if (origReplaceState && canStampState(history?.state)) {
      try { origReplaceState.call(history, stampLayerSeq(history.state, layerCurrentSeq), '', location.href); } catch { /* 忽略 */ }
    }
    layerMirror.entries = [{ seq: layerCurrentSeq, href: layerHref() }]; layerMirror.cursor = 0;
    persistLayerMirror();
  }
  if (layerTracking()) adoptLayerHistory();

  const current = layerHref();
  const storedTrail = readSessionJson(h5TrailStorageKey);
  /** @type {{ items: string[], cursor: number }} */
  let shadowTrail;
  if (storedTrail && Array.isArray(storedTrail.items) && storedTrail.items.length > 0 && typeof storedTrail.cursor === 'number') {
    shadowTrail = { items: storedTrail.items.map(String), cursor: Math.max(0, Math.min(storedTrail.items.length - 1, storedTrail.cursor)) };
    if (shadowTrail.items[shadowTrail.cursor] !== current) {
      if (shadowTrail.cursor > 0 && shadowTrail.items[shadowTrail.cursor - 1] === current) shadowTrail.cursor -= 1;
      else if (shadowTrail.cursor + 1 < shadowTrail.items.length && shadowTrail.items[shadowTrail.cursor + 1] === current) shadowTrail.cursor += 1;
      else { shadowTrail.items.length = shadowTrail.cursor + 1; shadowTrail.items.push(current); shadowTrail.cursor += 1; }
    }
  } else {
    const extRef = resolveExternalMpaReferrer(state.canvasOrigin);
    shadowTrail = extRef && extRef !== current ? { items: [extRef, current], cursor: 1 } : { items: [current], cursor: 0 };
  }
  const persistShadowTrail = () => writeSessionJson(h5TrailStorageKey, shadowTrail);
  persistShadowTrail();

  /** @param {string} href */
  const shadowPush = href => { shadowTrail.items.length = shadowTrail.cursor + 1; shadowTrail.items.push(href); shadowTrail.cursor += 1; persistShadowTrail(); };
  function shadowSync() {
    const href = layerHref(), { items, cursor } = shadowTrail;
    if (items[cursor] === href) return;
    if (cursor > 0 && items[cursor - 1] === href) { shadowTrail.cursor -= 1; persistShadowTrail(); }
    else if (cursor + 1 < items.length && items[cursor + 1] === href) { shadowTrail.cursor += 1; persistShadowTrail(); }
    else shadowPush(href);
  }

  return {
    layerHref, canStampState, readLayerSeq, stampLayerSeq, layerTracking, adoptLayerHistory,
    shadowTrail, persistShadowTrail, shadowPush, shadowSync,
    onPopState(/** @type {any} */ eventState) {
      shadowSync();
      if (!layerTracking()) return;
      const seq = readLayerSeq(eventState);
      if (seq !== null) { layerCurrentSeq = seq; syncMirrorToSeq(seq); }
      else resolveMirrorSeqOnTraverse();
    },
    onHashChange() {
      shadowSync();
      if (!layerTracking()) return;
      const seq = readLayerSeq(history?.state);
      if (seq !== null) { layerCurrentSeq = seq; syncMirrorToSeq(seq); return; }
      if (layerMirror.entries[layerMirror.cursor]?.href === layerHref()) {
        layerCurrentSeq = layerMirror.entries[layerMirror.cursor].seq;
        return;
      }
      const nextSeq = layerNextSeq++;
      layerCurrentSeq = nextSeq;
      if (origReplaceState && canStampState(history?.state)) {
        try { origReplaceState.call(history, stampLayerSeq(history.state, nextSeq), '', location.href); } catch { /* 忽略 */ }
      }
      layerMirror.entries.length = layerMirror.cursor + 1;
      layerMirror.entries.push({ seq: nextSeq, href: layerHref() });
      layerMirror.cursor = layerMirror.entries.length - 1;
      persistLayerMirror();
    },
    allocateSeqForWrite(/** @type {'pushState' | 'replaceState'} */ name) {
      if (name === 'pushState') { const nextSeq = layerNextSeq++; layerCurrentSeq = nextSeq; return nextSeq; }
      return layerCurrentSeq;
    },
    recordLayerWrite(/** @type {'pushState' | 'replaceState'} */ name, /** @type {number} */ seq) {
      if (name === 'pushState') {
        layerMirror.entries.length = layerMirror.cursor + 1;
        layerMirror.entries.push({ seq, href: layerHref() });
        layerMirror.cursor = layerMirror.entries.length - 1;
      } else if (layerMirror.entries[layerMirror.cursor]) {
        layerMirror.entries[layerMirror.cursor] = { seq, href: layerHref() };
      }
      persistLayerMirror();
    },
    layerBackSteps() {
      const nav = window.navigation;
      if (nav && typeof nav.canGoBack === 'boolean') {
        if (!nav.canGoBack) return !state.stackEnabled && shadowTrail.cursor > 0 ? shadowTrail.cursor : 0;
        const index = nav.currentEntry?.index;
        return typeof index === 'number' && index > 0 ? index : Infinity;
      }
      if ((state.stackEnabled || !state.stackDeclared) && layerTracking()) return Math.max(0, layerCurrentSeq - layerBaseSeq);
      return shadowTrail.cursor;
    },
    canGoForward() {
      const nav = window.navigation;
      if (nav && typeof nav.canGoForward === 'boolean') return nav.canGoForward;
      return layerTracking() ? layerMirror.cursor < layerMirror.entries.length - 1 : shadowTrail.cursor < shadowTrail.items.length - 1;
    },
  };
}

/**
 * @param {import('./bridge-env.d.ts').BridgeEnv} env
 * @param {import('./bridge-env.d.ts').BridgeState} state
 * @param {Record<string, any>} [deps]
 */
export function createNavigationModule(env, state, deps = {}) {
  const { script, boardId, miyooOverlaySelector, later, unlater } = env;
  const { signal, find, selectorOf, presentationOf, updatePage, onScroll } = deps;
  const navigation = { back: () => history.back(), forward: () => history.forward(), reload: () => location.reload() };
  const expandable = createExpandableController({ miyooOverlaySelector, state, selectorOf });
  const origHistoryBack = typeof history?.back === 'function' ? history.back : null;
  const origHistoryGo = typeof history?.go === 'function' ? history.go : null;
  const origReplaceState = typeof history?.replaceState === 'function' ? history.replaceState : null;
  const tracker = createLayerAndShadowHistory({ script, boardId, state, origReplaceState });

  let inHistoryCall = 0;
  /** @type {boolean | null} */ let publishedCanGoBack = null;
  /** @type {boolean | null} */ let publishedCanGoForward = null;

  const canGoBackInLayer = () => tracker.layerBackSteps() > 0;
  const backWithoutLayerHistory = () => {
    if (state.stackEnabled === true && state.hasStackParent) signal(BRIDGE_PAGE_TYPES.POP_PAGE);
    else signal(BRIDGE_PAGE_TYPES.BACK_BOUNDARY);
  };
  /** @param {ArrayLike<any>} [args] */
  function performLayerBack(args = []) {
    if (canGoBackInLayer()) return origHistoryBack ? Reflect.apply(origHistoryBack, history, args) : navigation.back();
    backWithoutLayerHistory();
    return undefined;
  }
  function publishNavigationState() {
    if (!state.binding) return;
    const nextBack = canGoBackInLayer(), nextForward = tracker.canGoForward();
    if (nextBack !== publishedCanGoBack || nextForward !== publishedCanGoForward) {
      publishedCanGoBack = nextBack; publishedCanGoForward = nextForward;
      signal(BRIDGE_PAGE_TYPES.NAVIGATION_STATE, { canGoBack: nextBack, canGoForward: nextForward });
    }
  }

  for (const name of ['scroll', 'resize', 'hashchange', 'popstate', 'toggle', 'close']) {
    window.addEventListener(name, () => {
      if (name === 'hashchange' && state.navProbe) return;
      if (name === 'scroll') onScroll?.();
      updatePage();
    }, { capture: true, passive: true });
  }
  window.addEventListener('pageshow', event => { if (event?.persisted) tracker.shadowSync(); }, { capture: true, passive: true });
  window.addEventListener('popstate', event => tracker.onPopState(event?.state ?? history?.state), { capture: true, passive: true });
  window.addEventListener('hashchange', () => { if (!state.navProbe) tracker.onHashChange(); }, { capture: true, passive: true });

  for (const name of /** @type {const} */ (['pushState', 'replaceState'])) {
    const original = history[name];
    if (typeof original !== 'function') continue;
    history[name] = function (/** @type {any} */ historyState, /** @type {any} */ unused, /** @type {any} */ url) {
      if (state.navProbe) {
        if (arguments.length > 2 && url !== undefined && url !== null) state.navProbe.capture(String(url), `history.${name}`);
        return undefined;
      }
      inHistoryCall += 1;
      try {
        /** @type {ArrayLike<any>} */ let nextArgs = arguments;
        const tracking = tracker.layerTracking();
        const assignedSeq = tracking ? tracker.allocateSeqForWrite(name) : 0;
        if (tracking && tracker.canStampState(historyState)) {
          nextArgs = [tracker.stampLayerSeq(historyState, assignedSeq), unused, ...(arguments.length > 2 ? [url] : [])];
        }
        const result = Reflect.apply(original, this, nextArgs);
        if (name === 'pushState') tracker.shadowPush(tracker.layerHref());
        else { tracker.shadowTrail.items[tracker.shadowTrail.cursor] = tracker.layerHref(); tracker.persistShadowTrail(); }
        if (tracking) tracker.recordLayerWrite(name, assignedSeq);
        updatePage();
        return result;
      } finally { inHistoryCall -= 1; }
    };
  }

  document.addEventListener?.('click', event => {
    if (state.navProbe || !state.binding || !state.stackEnabled || (state.canvasTool !== 'preview' && !state.restoring) || event.defaultPrevented) return;
    if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    const anchor = /** @type {any} */ (event.target)?.closest?.('a[href]');
    if (!anchor) return;
    const classified = expandable.classifyStackNavigation(anchor.getAttribute('href'), anchor.getAttribute('target'), { hasDownload: anchor.hasAttribute('download') });
    if (!classified.intercept) return;
    event.preventDefault();
    if (state.restoring) state.lastRestoredStackPushUrl = classified.url ?? null;
    signal(BRIDGE_PAGE_TYPES.PUSH_PAGE, { url: classified.url, presentation: presentationOf(classified.url) });
  });

  if (typeof window.open === 'function') {
    const origOpen = window.open;
    window.open = function (url, target, ...rest) {
      if (state.navProbe) { state.navProbe.capture(typeof url === 'string' ? url : String(url ?? ''), 'window.open'); return null; }
      if (state.binding && state.stackEnabled) {
        const classified = expandable.classifyStackNavigation(typeof url === 'string' ? url : String(url ?? ''), target);
        if (classified.intercept) { signal(BRIDGE_PAGE_TYPES.PUSH_PAGE, { url: classified.url, presentation: presentationOf(classified.url) }); return null; }
      }
      return Reflect.apply(origOpen, this, [url, target, ...rest]);
    };
  }

  if (origHistoryBack) history.back = function () { return performLayerBack(arguments); };
  if (origHistoryGo) {
    history.go = function (delta) {
      if (typeof delta === 'number' && delta < 0) {
        const steps = tracker.layerBackSteps();
        if (-delta > steps) {
          if (delta === -1) backWithoutLayerHistory();
          else if (steps === 0 && !(state.stackEnabled === true && state.hasStackParent)) signal(BRIDGE_PAGE_TYPES.BACK_BOUNDARY);
          return;
        }
      }
      return Reflect.apply(origHistoryGo, this, arguments);
    };
  }

  window.navigation?.addEventListener?.('navigate', event => {
    if (state.navProbe) {
      if (event.navigationType === 'traverse' || event.navigationType === 'reload') return;
      if (event.cancelable) event.preventDefault();
      state.navProbe.capture(event.destination?.url ?? '', 'navigation', { hasDownload: Boolean(event.downloadRequest) });
      return;
    }
    if (!state.binding || !state.stackEnabled || inHistoryCall > 0) return;
    if (!event.canIntercept || event.hashChange || event.formData || event.downloadRequest) return;
    if (event.navigationType === 'traverse' || event.navigationType === 'reload') return;
    const classified = expandable.classifyStackNavigation(event.destination?.url, '');
    if (!classified.intercept) return;
    event.preventDefault();
    signal(BRIDGE_PAGE_TYPES.PUSH_PAGE, { url: classified.url, presentation: presentationOf(classified.url) });
  });
  window.navigation?.addEventListener?.('currententrychange', () => updatePage());

  /** @param {any} data */
  const applyNavigationSafeAreaUpdate = data => {
    if (typeof data.stackEnabled === 'boolean') {
      state.stackEnabled = data.stackEnabled && !state.isPc;
      state.stackDeclared = true;
      if (tracker.layerTracking()) tracker.adoptLayerHistory();
    }
    if (typeof data.hasStackParent === 'boolean') state.hasStackParent = data.hasStackParent;
    if (typeof data.themeParam === 'string') state.themeParam = data.themeParam;
  };

  return {
    navigation, ...expandable,
    probeElementNavigation: (/** @type {any} */ payload) => runProbeElementNavigation(
      { state, find, validateSafeSameOriginTarget: expandable.validateSafeSameOriginTarget, origReplaceState, later, unlater }, payload,
    ),
    performLayerBack, publishNavigationState, applyNavigationSafeAreaUpdate,
  };
}
