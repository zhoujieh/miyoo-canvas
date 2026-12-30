// @ts-check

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

/**
 * @param {string} name
 * @param {string} [activeThemeParam]
 */
export function isPrivateParamName(name, activeThemeParam = '') {
  if (typeof name !== 'string' || !name) return false;
  if (/^__miyoo/i.test(name) || (activeThemeParam && name === activeThemeParam)) return true;
  const tokenized = name
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1_$2')
    .toLowerCase()
    .split(/[_-]+/)
    .filter(Boolean);
  return tokenized.some(part => PRIVATE_PARAM_TOKENS.has(part));
}

/** @param {unknown} rawHref */
export function hasUnsafeOrNonHttpScheme(rawHref) {
  if (typeof rawHref !== 'string' || /[\u0000-\u001F\u007F]/.test(rawHref)) return true;
  const trimmed = rawHref.trim();
  if (!trimmed) return false;
  const schemeMatch = /^([a-zA-Z][a-zA-Z0-9+.-]*):/.exec(trimmed);
  return Boolean(schemeMatch && schemeMatch[1].toLowerCase() !== 'http' && schemeMatch[1].toLowerCase() !== 'https');
}

/**
 * @param {Element} node
 * @param {{ viewportWidth?: number, viewportHeight?: number }} [options]
 */
function isOversizedExpandableContainer(node, options) {
  const rect = node.getBoundingClientRect?.();
  const winW = options?.viewportWidth ?? (typeof window !== 'undefined' ? (window.innerWidth || 0) : 0);
  const winH = options?.viewportHeight ?? (typeof window !== 'undefined' ? (window.innerHeight || 0) : 0);
  const viewportArea = Math.max(1, winW * winH);
  return Boolean(rect && rect.width > 0 && rect.height > 0 && rect.width * rect.height >= viewportArea * 0.85);
}

/**
 * @param {URL} urlObj
 * @param {string} [activeThemeParam]
 */
function stripInternalQueryParams(urlObj, activeThemeParam = '') {
  const clean = new URL(urlObj.href);
  for (const key of [...clean.searchParams.keys()]) {
    if (/^__miyoo/i.test(key) || (activeThemeParam && key === activeThemeParam)) clean.searchParams.delete(key);
  }
  return clean;
}

/**
 * @param {unknown} rawHref
 * @param {unknown} [targetAttr]
 * @param {{ currentHref?: string, origin?: string, themeParam?: string, hasDownload?: boolean }} [options]
 */
export function classifyStackNavigation(rawHref, targetAttr = '', options = {}) {
  const currentHref = options.currentHref ?? (typeof location !== 'undefined' ? location.href : '');
  const activeOrigin = options.origin ?? (typeof window !== 'undefined' ? window.origin : '');
  const activeThemeParam = options.themeParam ?? '';
  if (!rawHref || typeof rawHref !== 'string' || options.hasDownload) return { intercept: false };
  const normalizedTarget = typeof targetAttr === 'string' ? targetAttr.trim().toLowerCase() : '';
  if (normalizedTarget && normalizedTarget !== '_self' && normalizedTarget !== '_blank') return { intercept: false };
  if (/^[a-z][a-z0-9+.-]*:\/\/[^/?#]*@/i.test(rawHref)) return { intercept: false };
  let parsed;
  let current;
  try {
    parsed = new URL(rawHref, currentHref);
    current = new URL(currentHref);
  } catch {
    return { intercept: false };
  }
  if ((parsed.protocol !== 'http:' && parsed.protocol !== 'https:') || parsed.username || parsed.password) {
    return { intercept: false };
  }
  if (!activeOrigin || activeOrigin === 'null' || parsed.origin !== activeOrigin) return { intercept: false };
  if (parsed.pathname === current.pathname && parsed.search === current.search) return { intercept: false };
  for (const [param] of parsed.searchParams) {
    if (isPrivateParamName(param, activeThemeParam)) return { intercept: false };
  }
  return { intercept: true, url: parsed.href };
}

/**
 * @param {unknown} rawUrl
 * @param {{ currentHref?: string, origin?: string, themeParam?: string, hasDownload?: boolean }} [options]
 */
export function validateSafeSameOriginTarget(rawUrl, options = {}) {
  const currentHref = options.currentHref ?? (typeof location !== 'undefined' ? location.href : '');
  const activeOrigin = options.origin ?? (typeof window !== 'undefined' ? window.origin : '');
  const activeThemeParam = options.themeParam ?? '';
  if (options.hasDownload) return { ok: false, reason: 'download' };
  if (typeof rawUrl !== 'string') return { ok: false, reason: 'invalid' };
  if (/[\u0000-\u001F\u007F]/.test(rawUrl)) return { ok: false, reason: 'unsafe-protocol' };
  const trimmed = rawUrl.trim();
  if (!trimmed || /^\\/.test(trimmed)) return { ok: false, reason: 'invalid' };
  if (trimmed === '#') return { ok: false, reason: 'same-page' };
  const schemeMatch = /^([a-zA-Z][a-zA-Z0-9+.-]*):/.exec(trimmed);
  if (schemeMatch && schemeMatch[1].toLowerCase() !== 'http' && schemeMatch[1].toLowerCase() !== 'https') {
    return { ok: false, reason: 'unsafe-protocol' };
  }
  if (/^(?:[a-zA-Z][a-zA-Z0-9+.-]*:)?\/\/[^/?#]*@/.test(trimmed)) return { ok: false, reason: 'credentials' };
  let parsed;
  let current;
  try {
    parsed = new URL(trimmed, currentHref);
    current = new URL(currentHref);
  } catch {
    return { ok: false, reason: 'invalid' };
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return { ok: false, reason: 'unsafe-protocol' };
  if (parsed.username || parsed.password) return { ok: false, reason: 'credentials' };
  if (!activeOrigin || activeOrigin === 'null' || parsed.origin !== activeOrigin || parsed.origin !== current.origin) {
    return { ok: false, reason: 'cross-origin' };
  }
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

/**
 * @param {any} element
 * @param {CSSStyleDeclaration} [computed]
 * @param {{ viewportWidth?: number, viewportHeight?: number, computeStyle?: (el: any) => any }} [options]
 */
export function isExpandableElement(element, computed, options = {}) {
  if (!element || element.nodeType !== 1 || !element.isConnected) return false;
  const tag = (element.localName || '').toLowerCase();
  if (!tag || NON_EXPANDABLE_TAGS.has(tag)) return false;
  if (element.hasAttribute?.('disabled') || element.getAttribute?.('aria-disabled') === 'true') return false;
  const readStyle = options.computeStyle ?? (typeof getComputedStyle === 'function' ? getComputedStyle : null);
  const style = computed ?? (readStyle ? readStyle(element) : null);
  if (style?.pointerEvents === 'none') return false;
  if (tag === 'input') {
    return EXPANDABLE_INPUT_TYPES.has((element.getAttribute?.('type') || element.type || 'text').toLowerCase());
  }
  if (tag === 'a' || tag === 'area') {
    return Boolean(
      element.hasAttribute?.('href')
      && !element.hasAttribute?.('download')
      && !hasUnsafeOrNonHttpScheme(element.getAttribute('href') ?? ''),
    );
  }
  if (tag === 'button' || tag === 'summary') return true;
  const role = (element.getAttribute?.('role') || '').trim().toLowerCase();
  if (role && EXPANDABLE_ROLES.has(role)) return true;
  if (
    element.hasAttribute?.('onclick')
    || typeof element.onclick === 'function'
    || element.hasAttribute?.('data-href')
    || element.hasAttribute?.('data-to')
    || element.hasAttribute?.('data-url')
    || element.hasAttribute?.('data-route')
  ) {
    return true;
  }
  const root = typeof document !== 'undefined' ? document?.documentElement : null;
  const bypass = Boolean(
    readStyle
    && root
    && (root.dataset?.miyooCanvasTool === 'edit' || root.hasAttribute?.('data-miyoo-canvas-pick')),
  );
  let nativeCursor = style?.cursor ?? '';
  let parentCursor = '';
  if (bypass && root && readStyle) {
    root.setAttribute('data-miyoo-measuring-cursor', '');
    try {
      nativeCursor = readStyle(element)?.cursor ?? '';
      parentCursor = element.parentElement ? (readStyle(element.parentElement)?.cursor ?? '') : '';
    } finally {
      root.removeAttribute('data-miyoo-measuring-cursor');
    }
  } else if (element.parentElement && readStyle) {
    parentCursor = readStyle(element.parentElement)?.cursor ?? '';
  }
  return nativeCursor === 'pointer' && parentCursor !== 'pointer' && !isOversizedExpandableContainer(element, options);
}

/**
 * @param {any} rawTarget
 * @param {{
 *   selector?: string,
 *   computed?: CSSStyleDeclaration,
 *   miyooOverlaySelector?: string,
 *   selectorOf?: (el: Element) => string,
 * }} [options]
 */
export function resolveExpandableTarget(rawTarget, options = {}) {
  const {
    selector: initialSelector = '',
    computed: initialComputed,
    miyooOverlaySelector = '',
    selectorOf,
  } = options;
  if (!rawTarget || rawTarget.nodeType !== 1 || !rawTarget.isConnected) return null;
  if (miyooOverlaySelector && rawTarget.closest?.(miyooOverlaySelector)) return null;
  const rawTag = (rawTarget.localName || '').toLowerCase();
  if (!rawTag || STOP_EXPANDABLE_ANCESTOR_TAGS.has(rawTag) || NON_BUBBLING_EXPANDABLE_TAGS.has(rawTag)) return null;
  if (rawTag === 'input' && !EXPANDABLE_INPUT_TYPES.has((rawTarget.getAttribute?.('type') || rawTarget.type || 'text').toLowerCase())) {
    return null;
  }
  for (
    let node = rawTarget, depth = 0;
    node && node.nodeType === 1 && depth <= MAX_EXPANDABLE_ANCESTOR_DEPTH;
    node = node.parentElement, depth += 1
  ) {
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

/**
 * @param {any} node
 * @param {string} selector
 * @param {CSSStyleDeclaration} [computed]
 */
export function buildExpandableElementInfo(node, selector, computed) {
  const rect = node.getBoundingClientRect?.();
  const style = computed ?? (typeof getComputedStyle === 'function' ? getComputedStyle(node) : null);
  const text = node.getClientRects?.().length && style?.visibility === 'visible'
    ? (node.innerText ?? node.textContent ?? '').trim().replace(/\s+/g, ' ').slice(0, 80)
    : '';
  return {
    selector,
    tag: (node.localName || '').toLowerCase(),
    text,
    expandable: true,
    ...(rect && Number.isFinite(rect.x) && Number.isFinite(rect.y) && Number.isFinite(rect.width) && Number.isFinite(rect.height)
      ? { rect: { x: rect.x, y: rect.y, w: rect.width, h: rect.height } }
      : {}),
  };
}

/** @param {{ miyooOverlaySelector: string, state: import('./bridge-env.d.ts').BridgeState, selectorOf?: (el: Element) => string }} ctx */
export function createExpandableController({ miyooOverlaySelector, state, selectorOf }) {
  return {
    classifyStackNavigation: (/** @type {unknown} */ rawHref, /** @type {unknown} */ targetAttr, /** @type {any} */ options = {}) =>
      classifyStackNavigation(rawHref, targetAttr, { themeParam: state.themeParam, ...options }),
    isExpandableElement,
    resolveExpandableTarget: (/** @type {any} */ rawTarget, /** @type {any} */ options = {}) =>
      resolveExpandableTarget(rawTarget, { miyooOverlaySelector, selectorOf, ...options }),
    buildExpandableElementInfo,
    validateSafeSameOriginTarget: (/** @type {unknown} */ rawUrl, /** @type {any} */ options = {}) =>
      validateSafeSameOriginTarget(rawUrl, { themeParam: state.themeParam, ...options }),
  };
}
