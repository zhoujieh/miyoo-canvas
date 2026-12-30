// @ts-check
import { BRIDGE_PAGE_TYPES } from '@miyoo/schema/bridge-messages';
import {
  extractCssUrls,
  isSafeImageDataUrl,
  isSnapshotDirtyReason,
  replaceCssUrls,
  snapshotToken,
  TRANSPARENT_PIXEL,
} from '@miyoo/schema/snapshot-css';
import { settleBrowserPromise } from './browser-errors.js';
import {
  createSnapshotAssetFetcher,
  DIRECT_FETCH_TIMEOUT_MS,
  imageTargetSize,
  isRectInViewport,
  resolveSnapshotScale,
  shouldProxyExternalUrl,
} from './snapshot-assets.js';
import { inlineSnapshotStyles } from './snapshot-styles.js';

export { extractCssUrls, isSafeImageDataUrl, replaceCssUrls, shouldProxyExternalUrl, TRANSPARENT_PIXEL };

const HIGH_PRIORITY_REASONS = new Set(['route', 'auth', 'image', 'storage', 'load', 'safe-area']);
const MAX_EXTERNAL_URLS = 32;
const SAME_ORIGIN_IMAGE_TIMEOUT_MS = 1200;
const DIRTY_THROTTLE_MS = 160;
const PSEUDO_ELEMENTS = ['::before', '::after'];
const SKIP_BG_TAGS = new Set(['SCRIPT', 'STYLE', 'LINK', 'META', 'HEAD', 'TITLE', 'NOSCRIPT', 'TEMPLATE', 'IFRAME']);
const SNAPSHOT_FREEZE_CSS = '*,*::before,*::after{animation-delay:-9999s !important;animation-duration:0.0001s !important;animation-iteration-count:1 !important;animation-play-state:paused !important;transition:none !important}';

function randomNonce() {
  if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') {
    const bytes = new Uint8Array(8);
    crypto.getRandomValues(bytes);
    return Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('');
  }
  return Math.random().toString(16).slice(2, 10) + Math.random().toString(16).slice(2, 10);
}

/** @param {any} node */
function isMiyooNode(node) {
  if (!node || node.nodeType !== 1) return false;
  if (node.hasAttribute?.('data-miyoo-overlay') || node.hasAttribute?.('data-miyoo-vscroll')) return true;
  const id = node.id || '';
  if (id.startsWith('miyoo-')) return true;
  return Boolean(node.closest?.('[data-miyoo-overlay],[data-miyoo-vscroll]'));
}

/** @param {Element} el */
function safeRectOf(el) {
  try { return el.getBoundingClientRect(); } catch { return null; }
}

/**
 * Returns true when a MutationRecord originates purely from Miyoo's own overlays/attributes
 * @param {any} mutation
 */
export function isMiyooMutation(mutation) {
  if (!mutation) return true;
  if (mutation.type === 'attributes') {
    if (typeof mutation.attributeName === 'string' && mutation.attributeName.startsWith('data-miyoo-')) return true;
    return isMiyooNode(mutation.target);
  }
  if (mutation.type === 'characterData') {
    return isMiyooNode(mutation.target?.parentElement);
  }
  if (mutation.type === 'childList') {
    if (isMiyooNode(mutation.target)) return true;
    const added = Array.from(mutation.addedNodes ?? []);
    const removed = Array.from(mutation.removedNodes ?? []);
    if (!added.length && !removed.length) return true;
    /** @param {any} node */
    const nonMiyoo = node => {
      if (!node) return false;
      if (node.nodeType === 1) return !isMiyooNode(node);
      if (node.nodeType === 3) return !isMiyooNode(node.parentElement);
      return false;
    };
    return !added.some(nonMiyoo) && !removed.some(nonMiyoo);
  }
  return false;
}

/**
 * @param {HTMLImageElement} img
 * @param {number} [displayW]
 * @param {number} [displayH]
 */
function toCanvasDataUrl(img, displayW = 0, displayH = 0) {
  const size = imageTargetSize(img.naturalWidth || img.width, img.naturalHeight || img.height, displayW, displayH);
  if (!size) return null;
  const c = document.createElement('canvas');
  c.width = size.width;
  c.height = size.height;
  c.getContext('2d')?.drawImage(img, 0, 0, c.width, c.height);
  return c.toDataURL('image/webp', 0.85);
}

/**
 * @param {string} absUrl
 * @param {number} displayW
 * @param {number} displayH
 * @returns {Promise<string | null>}
 */
function loadSameOriginImage(absUrl, displayW, displayH) {
  return new Promise(resolve => {
    const img = new Image();
    let done = false;
    /** @param {string | null} value */
    const finish = value => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      img.onload = null;
      img.onerror = null;
      resolve(value);
    };
    const timer = setTimeout(() => finish(null), SAME_ORIGIN_IMAGE_TIMEOUT_MS);
    img.onload = () => {
      try { finish(toCanvasDataUrl(img, displayW, displayH)); } catch { finish(null); }
    };
    img.onerror = () => finish(null);
    img.src = absUrl;
  });
}

/**
 * @param {string} raw
 * @param {string} baseHref
 * @param {{ pageHref: string, pageOrigin: string, canvasOrigin: string }} origins
 */
function classifySnapshotUrl(raw, baseHref, { pageHref, pageOrigin, canvasOrigin }) {
  if (!raw || raw.startsWith('#')) return { kind: 'keep', value: raw };
  if (raw.startsWith('data:')) {
    return isSafeImageDataUrl(raw) ? { kind: 'keep', value: raw } : { kind: 'drop' };
  }
  if (raw.startsWith('blob:')) return { kind: 'same-origin', url: raw };
  let parsed;
  try { parsed = new URL(raw, baseHref); } catch { return { kind: 'drop' }; }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return { kind: 'drop' };
  if (parsed.origin === pageOrigin) return { kind: 'same-origin', url: parsed.href };
  const external = shouldProxyExternalUrl(parsed.href, pageHref, pageOrigin, canvasOrigin);
  return external ? { kind: 'external', url: external } : { kind: 'drop' };
}

/** @param {{ origRoot: HTMLElement, root: HTMLElement, width: number, height: number, requestCssImages: (bg: string, rect: DOMRect | null) => void }} ctx */
function collectSnapshotBackgroundTargets({ origRoot, root, width, height, requestCssImages }) {
  /** @type {Array<{ clone: any, bg: string }>} */
  const bgTargets = [];
  /** @type {Array<{ clone: any, pseudo: string, bg: string }>} */
  const pseudoTargets = [];
  const allOrig = origRoot.querySelectorAll('*');
  const allClone = root.querySelectorAll('*');
  const allCount = Math.min(allOrig.length, allClone.length);

  /**
   * @param {any} orig
   * @param {any} clone
   */
  const collectFor = (orig, clone) => {
    if (!orig || !clone || SKIP_BG_TAGS.has(orig.tagName) || isMiyooNode(orig)) return;
    let bg;
    try { bg = getComputedStyle(orig).backgroundImage; } catch { return; }
    const hasBgUrl = Boolean(bg && bg !== 'none' && bg.includes('url('));
    const rect = safeRectOf(orig);
    const visible = isRectInViewport(rect, width, height);
    if (hasBgUrl && !visible) clone.style?.setProperty?.('background-image', 'none', 'important');
    if (!visible) return;
    if (hasBgUrl) {
      bgTargets.push({ clone, bg });
      requestCssImages(bg, rect);
    }
    for (const pseudo of PSEUDO_ELEMENTS) {
      let pseudoBg;
      try { pseudoBg = getComputedStyle(orig, pseudo).backgroundImage; } catch { continue; }
      if (pseudoBg && pseudoBg !== 'none' && pseudoBg.includes('url(')) {
        pseudoTargets.push({ clone, pseudo, bg: pseudoBg });
        requestCssImages(pseudoBg, rect);
      }
    }
  };

  collectFor(origRoot, root);
  for (let i = 0; i < allCount; i++) collectFor(allOrig[i], allClone[i]);
  return { bgTargets, pseudoTargets };
}

/** @param {any} ctx */
function syncSnapshotFormAndMediaFields(ctx) {
  const { origRoot, root, width, height, pageHref, pageOrigin, canvasOrigin, quality, requestImage } = ctx;
  /**
   * @param {string} origSelector
   * @param {(orig: any, clone: any) => void} apply
   */
  const syncFields = (origSelector, apply) => {
    const origNodes = origRoot.querySelectorAll(origSelector);
    const cloneNodes = root.querySelectorAll(origSelector);
    const count = Math.min(origNodes.length, cloneNodes.length);
    for (let i = 0; i < count; i++) apply(origNodes[i], cloneNodes[i]);
  };

  syncFields('input', (orig, clone) => {
    if (orig.type === 'checkbox' || orig.type === 'radio') {
      if (orig.checked) clone.setAttribute('checked', '');
      else clone.removeAttribute('checked');
    } else if (orig.type !== 'file' && orig.type !== 'password') {
      clone.setAttribute('value', orig.value);
    } else if (orig.type === 'password') {
      clone.removeAttribute('value');
    }
  });
  syncFields('textarea', (orig, clone) => { clone.textContent = orig.value; });
  syncFields('select', (orig, clone) => {
    const origOpts = orig.querySelectorAll('option');
    const cloneOpts = clone.querySelectorAll('option');
    const count = Math.min(origOpts.length, cloneOpts.length);
    for (let i = 0; i < count; i++) {
      if (origOpts[i].selected) cloneOpts[i].setAttribute('selected', '');
      else cloneOpts[i].removeAttribute('selected');
    }
  });

  /** @type {Array<{ clone: any, url: string }>} */
  const imgTargets = [];
  syncFields('img', (orig, clone) => {
    clone.removeAttribute('srcset');
    clone.removeAttribute('loading');
    const rect = safeRectOf(orig);
    if (!rect || !isRectInViewport(rect, width, height)) {
      clone.removeAttribute('src');
      return;
    }
    const src = orig.currentSrc || orig.getAttribute('src') || '';
    if (!orig.complete) {
      if (src) {
        quality.droppedImages += 1;
        quality.pendingImages = (quality.pendingImages || 0) + 1;
      }
      clone.removeAttribute('src');
      return;
    }
    if (!orig.naturalWidth || !orig.naturalHeight || !src) {
      clone.removeAttribute('src');
      return;
    }
    if (src.startsWith('data:')) {
      if (!isSafeImageDataUrl(src)) clone.removeAttribute('src');
      return;
    }
    try {
      const dataUrl = toCanvasDataUrl(orig, rect.width, rect.height);
      if (dataUrl) clone.setAttribute('src', dataUrl);
      else clone.removeAttribute('src');
    } catch {
      const external = shouldProxyExternalUrl(src, pageHref, pageOrigin, canvasOrigin);
      if (external) {
        imgTargets.push({ clone, url: external });
        requestImage({ kind: 'external', url: external }, rect);
      } else {
        clone.removeAttribute('src');
      }
    }
  });

  syncFields('canvas', (orig, clone) => {
    if (!isRectInViewport(safeRectOf(orig), width, height)) return;
    try {
      const dataUrl = orig.toDataURL('image/png');
      const img = document.createElement('img');
      img.setAttribute('src', dataUrl);
      if (clone.hasAttribute('class')) img.setAttribute('class', clone.getAttribute('class'));
      if (clone.hasAttribute('style')) img.setAttribute('style', clone.getAttribute('style'));
      img.style.width = (orig.clientWidth || orig.width) + 'px';
      img.style.height = (orig.clientHeight || orig.height) + 'px';
      clone.replaceWith(img);
    } catch { /* 跨域画布不可导出时忽略 */ }
  });

  return imgTargets;
}

/** @param {{ origRoot: HTMLElement, root: HTMLElement, width: number, height: number, miyooOverlaySelector: string, boardTheme: 'light' | 'dark' }} opts */
function sanitizeAndSerializeSnapshotSvg({ origRoot, root, width, height, miyooOverlaySelector, boardTheme }) {
  for (const node of root.querySelectorAll('script,noscript,iframe,object,embed,video,audio,picture > source,' + miyooOverlaySelector)) {
    node.remove();
  }
  root.removeAttribute('data-miyoo-comment-pointer');
  root.removeAttribute('data-miyoo-canvas-pick');
  for (const node of root.querySelectorAll('*')) {
    if (node.hasAttribute('data-miyoo-canvas-hover')) node.removeAttribute('data-miyoo-canvas-hover');
    if (node.hasAttribute('data-miyoo-canvas-selected')) node.removeAttribute('data-miyoo-canvas-selected');
    for (const attr of Array.from(node.attributes ?? [])) {
      if (/^on/i.test(attr.name)) node.removeAttribute(attr.name);
    }
    if (node.localName === 'image' || node.localName === 'use') {
      for (const attrName of ['href', 'xlink:href']) {
        const val = node.getAttribute(attrName);
        if (val && !val.startsWith('#') && !isSafeImageDataUrl(val)) node.removeAttribute(attrName);
      }
    }
  }
  root.setAttribute('xmlns', 'http://www.w3.org/1999/xhtml');
  root.style.width = width + 'px';
  root.style.height = height + 'px';
  root.style.overflow = 'hidden';
  if (window.scrollX || window.scrollY) {
    const cloneBody = root.querySelector('body');
    if (cloneBody && document.body) {
      const cs = getComputedStyle(document.body);
      cloneBody.style.marginTop = (parseFloat(cs.marginTop || '0') - window.scrollY) + 'px';
      cloneBody.style.marginLeft = (parseFloat(cs.marginLeft || '0') - window.scrollX) + 'px';
    }
  }

  const freezeStyle = document.createElement('style');
  freezeStyle.setAttribute('data-miyoo-snapshot-freeze', '');
  freezeStyle.textContent = SNAPSHOT_FREEZE_CSS;
  (root.querySelector('head') || root).appendChild(freezeStyle);

  const svgNS = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(svgNS, 'svg');
  svg.setAttribute('width', String(width));
  svg.setAttribute('height', String(height));
  svg.setAttribute('viewBox', `0 0 ${width} ${height}`);
  const foreign = document.createElementNS(svgNS, 'foreignObject');
  foreign.setAttribute('x', '0');
  foreign.setAttribute('y', '0');
  foreign.setAttribute('width', String(width));
  foreign.setAttribute('height', String(height));
  foreign.appendChild(root);
  svg.appendChild(foreign);

  const svgXml = new XMLSerializer().serializeToString(svg);
  const rootBg = getComputedStyle(origRoot).backgroundColor;
  const bodyBg = document.body ? getComputedStyle(document.body).backgroundColor : 'rgba(0, 0, 0, 0)';
  /** @param {string} color */
  const transparent = color => !color || color === 'transparent' || color === 'rgba(0, 0, 0, 0)';
  const bgColor = transparent(rootBg) && transparent(bodyBg)
    ? (boardTheme === 'dark' ? '#111111' : '#ffffff')
    : null;
  return { svgXml, bgColor };
}

/**
 * @param {{
 *   assets: ReturnType<typeof createSnapshotAssetFetcher>,
 *   state: Pick<import('./bridge-env.d.ts').BridgeState, 'canvasOrigin' | 'boardTheme'>,
 *   miyooOverlaySelector: string,
 *   waitForSafeArea?: () => Promise<void>,
 * }} ctx
 * @param {{ scale?: number, fetchBudgetMs?: number }} [payload]
 */
async function captureSnapshotDom(ctx, payload = {}) {
  const { assets, state, miyooOverlaySelector, waitForSafeArea } = ctx;
  if (typeof waitForSafeArea === 'function') {
    await settleBrowserPromise(waitForSafeArea(), undefined);
  }
  await settleBrowserPromise(Promise.race([document.fonts?.ready, new Promise(resolve => setTimeout(resolve, 100))]), undefined);
  const width = Math.max(1, Math.round(window.innerWidth || document.documentElement.clientWidth || 390));
  const height = Math.max(1, Math.round(window.innerHeight || document.documentElement.clientHeight || 844));
  const scale = resolveSnapshotScale(width, height, Number(payload?.scale));
  const outW = Math.max(1, Math.round(width * scale));
  const outH = Math.max(1, Math.round(height * scale));
  const budgetMs = typeof payload?.fetchBudgetMs === 'number' && Number.isFinite(payload.fetchBudgetMs)
    ? Math.max(100, Math.min(DIRECT_FETCH_TIMEOUT_MS, payload.fetchBudgetMs))
    : DIRECT_FETCH_TIMEOUT_MS;
  const origRoot = document.documentElement;
  const root = /** @type {HTMLElement} */ (origRoot.cloneNode(true));
  const pageHref = location.href;
  const pageOrigin = location.origin;
  const nonce = randomNonce();
  /** @type {{ unresolvedStyles: number, unresolvedFonts: number, droppedImages: number, pendingImages?: number }} */
  const quality = { unresolvedStyles: 0, unresolvedFonts: 0, droppedImages: 0 };

  /**
   * @param {string} raw
   * @param {string} baseHref
   */
  const classifyUrl = (raw, baseHref) =>
    classifySnapshotUrl(raw, baseHref, { pageHref, pageOrigin, canvasOrigin: state.canvasOrigin });

  /** @type {Map<string, Promise<{ value: string | null, external: boolean }>>} */
  const imageJobs = new Map();
  /**
   * @param {{ kind: string, url?: string }} info
   * @param {DOMRect | null} rect
   */
  const requestImage = (info, rect) => {
    if (!info.url || imageJobs.has(info.url)) return;
    const displayW = rect?.width || 0;
    const displayH = rect?.height || 0;
    imageJobs.set(info.url, info.kind === 'same-origin'
      ? loadSameOriginImage(info.url, displayW, displayH).then(value => ({ value, external: false }))
      : assets.fetchImage(info.url, { displayW, displayH, budgetMs }).then(value => ({ value, external: true })));
  };
  /**
   * @param {string} bg
   * @param {DOMRect | null} rect
   */
  const requestCssImages = (bg, rect) => {
    for (const raw of extractCssUrls(bg)) {
      const info = classifyUrl(raw, pageHref);
      if (info.kind === 'same-origin' || info.kind === 'external') requestImage(info, rect);
    }
  };

  const { bgTargets, pseudoTargets } = collectSnapshotBackgroundTargets({
    origRoot, root, width, height, requestCssImages,
  });
  const imgTargets = syncSnapshotFormAndMediaFields({
    origRoot, root, width, height, pageHref, pageOrigin, canvasOrigin: state.canvasOrigin, quality, requestImage,
  });

  const imageEntries = [...imageJobs.entries()];
  const [styleResult, imageResults] = await Promise.all([
    inlineSnapshotStyles({ origRoot, root, assets, budgetMs, nonce, quality, canvasOrigin: state.canvasOrigin }),
    Promise.all(imageEntries.map(([, job]) => settleBrowserPromise(job, null))),
  ]);

  /** @type {Array<{ token: string, url: string }>} */
  const externalImages = [];
  /** @type {Map<string, string>} */
  const resolvedImages = new Map();
  imageEntries.forEach(([url], index) => {
    const result = imageResults[index];
    if (result?.value && isSafeImageDataUrl(result.value)) {
      resolvedImages.set(url, result.value);
    } else if (result?.external && externalImages.length < MAX_EXTERNAL_URLS) {
      const token = snapshotToken('img', externalImages.length, nonce);
      externalImages.push({ token, url });
      resolvedImages.set(url, token);
    } else {
      quality.droppedImages += 1;
    }
  });

  /** @param {string} raw */
  const resolveCssTarget = raw => {
    const info = classifyUrl(raw, pageHref);
    if (info.kind === 'keep') return undefined;
    if (info.kind === 'drop') return TRANSPARENT_PIXEL;
    return (info.url ? resolvedImages.get(info.url) : null) || TRANSPARENT_PIXEL;
  };
  for (const target of bgTargets) {
    target.clone.style.setProperty('background-image', replaceCssUrls(target.bg, resolveCssTarget), 'important');
  }
  for (const item of imgTargets) {
    item.clone.setAttribute('src', resolvedImages.get(item.url) || TRANSPARENT_PIXEL);
  }
  if (pseudoTargets.length) {
    const ids = new Map();
    let rules = '';
    for (const target of pseudoTargets) {
      if (!ids.has(target.clone)) {
        ids.set(target.clone, ids.size);
        target.clone.setAttribute('data-miyoo-snap-pe', String(ids.get(target.clone)));
      }
      const rewritten = replaceCssUrls(target.bg, resolveCssTarget);
      rules += `[data-miyoo-snap-pe="${ids.get(target.clone)}"]${target.pseudo}{background-image:${rewritten} !important}\n`;
    }
    const style = document.createElement('style');
    style.textContent = rules;
    (root.querySelector('head') || root).appendChild(style);
  }

  const { svgXml, bgColor } = sanitizeAndSerializeSnapshotSvg({
    origRoot, root, width, height, miyooOverlaySelector, boardTheme: state.boardTheme,
  });

  return {
    svgXml, outW, outH, bgColor, nonce, externalImages,
    externalStyles: styleResult.externalStyles,
    externalFonts: styleResult.externalFonts,
    usedFontFamilies: styleResult.usedFontFamilies,
    quality,
  };
}

/**
 * @param {Pick<import('./bridge-env.d.ts').BridgeEnv, 'sandboxed' | 'later' | 'miyooOverlaySelector'>} env
 * @param {Pick<import('./bridge-env.d.ts').BridgeState, 'binding' | 'canvasOrigin' | 'boardTheme'>} state
 * @param {{ signal?: (type: string, detail?: Record<string, unknown>) => void, waitForSafeArea?: () => Promise<void> }} [deps]
 */
export function createSnapshotModule(env, state, deps = {}) {
  const { sandboxed, later, miyooOverlaySelector } = env;
  const { signal, waitForSafeArea } = deps;
  const assets = createSnapshotAssetFetcher();
  let dirtyRevision = 0;
  /** @type {any} */
  let dirtyTimer = 0;
  let pendingReason = 'dom';
  let observerStarted = false;

  function flushDirty() {
    dirtyTimer = 0;
    if (!state.binding || sandboxed) return;
    const reason = pendingReason;
    pendingReason = 'dom';
    if (signal) signal(BRIDGE_PAGE_TYPES.SNAPSHOT_DIRTY, { revision: dirtyRevision, reason });
  }

  /** @param {string} [reason] */
  function markSnapshotDirty(reason = 'dom') {
    if (!state.binding || sandboxed) return;
    const normalized = isSnapshotDirtyReason(reason) ? reason : 'dom';
    dirtyRevision += 1;
    if (HIGH_PRIORITY_REASONS.has(normalized) || !HIGH_PRIORITY_REASONS.has(pendingReason)) {
      pendingReason = normalized;
    }
    if (!dirtyTimer) {
      dirtyTimer = later(flushDirty, DIRTY_THROTTLE_MS);
    }
  }

  /** @param {MutationRecord[]} mutations */
  function notifySnapshotMutations(mutations) {
    if (!state.binding || sandboxed || !Array.isArray(mutations)) return;
    for (const m of mutations) {
      if (!isMiyooMutation(m)) {
        markSnapshotDirty('dom');
        return;
      }
    }
  }

  function startSnapshotObserver() {
    if (observerStarted || sandboxed) return;
    observerStarted = true;
    /** @param {any} event */
    const onResource = event => {
      if (event?.target?.tagName === 'IMG') markSnapshotDirty('image');
    };
    document.addEventListener?.('load', onResource, true);
    document.addEventListener?.('error', onResource, true);
    window.addEventListener?.('load', () => markSnapshotDirty('load'));
    window.addEventListener?.('storage', () => markSnapshotDirty('storage'));
    try {
      window.cookieStore?.addEventListener?.('change', () => markSnapshotDirty('auth'));
    } catch { /* 不支持或受限时忽略 */ }
    try {
      if (document.fonts?.status === 'loading') {
        void settleBrowserPromise(document.fonts.ready.then(() => markSnapshotDirty('font')), undefined);
      }
    } catch { /* 忽略字体监听异常 */ }
  }

  /** @param {{ scale?: number, fetchBudgetMs?: number }} [payload] */
  const captureSnapshot = (payload = {}) =>
    captureSnapshotDom({ assets, state, miyooOverlaySelector, waitForSafeArea }, payload);

  return {
    markSnapshotDirty,
    notifySnapshotMutations,
    startSnapshotObserver,
    captureSnapshot,
  };
}
