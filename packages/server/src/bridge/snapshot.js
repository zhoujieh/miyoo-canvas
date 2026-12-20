import { BRIDGE_PAGE_TYPES } from '@miyoo/schema/bridge-messages';

export const TRANSPARENT_PIXEL =
  'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7';

export const SNAPSHOT_DIRTY_REASONS = Object.freeze([
  'dom', 'image', 'route', 'storage', 'font', 'load', 'auth', 'safe-area',
]);

const REASON_SET = new Set(SNAPSHOT_DIRTY_REASONS);
const HIGH_PRIORITY_REASONS = new Set(['route', 'auth', 'image', 'storage', 'load', 'safe-area']);
const SAFE_DATA_IMAGE_RE = /^data:image\/(?:png|jpeg|jpg|gif|webp|avif|bmp|x-icon|vnd\.microsoft\.icon|svg\+xml)[;,]/i;
const MAX_EXTERNAL_URLS = 32;
const MAX_IMAGE_DIM = 1200;
const SAME_ORIGIN_IMAGE_TIMEOUT_MS = 1200;
const DIRTY_THROTTLE_MS = 160;
const SKIP_BG_TAGS = new Set(['SCRIPT', 'STYLE', 'LINK', 'META', 'HEAD', 'TITLE', 'NOSCRIPT', 'TEMPLATE', 'IFRAME']);
const LOCAL_HOSTNAMES = new Set(['localhost', 'localhost.localdomain', '127.0.0.1', '0.0.0.0', '::1', '[::1]']);
const NON_IMAGE_BLOCK_AT_RULE_RE = /^@(?:font-face|font-palette-values|font-feature-values)\b/i;
const NON_IMAGE_STMT_AT_RULE_RE = /^@(?:import|namespace|charset)\b/i;
const FONT_EXT_RE = /\.(?:woff2?|ttf|otf|eot)(?:[?#]|$)/i;

function randomNonce() {
  if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') {
    const bytes = new Uint8Array(8);
    crypto.getRandomValues(bytes);
    return Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('');
  }
  return Math.random().toString(16).slice(2, 10) + Math.random().toString(16).slice(2, 10);
}

function isMiyooNode(node) {
  if (!node || node.nodeType !== 1) return false;
  if (node.hasAttribute?.('data-miyoo-overlay') || node.hasAttribute?.('data-miyoo-vscroll')) return true;
  const id = node.id || '';
  if (id.startsWith('miyoo-')) return true;
  return Boolean(node.closest?.('[data-miyoo-overlay],[data-miyoo-vscroll]'));
}

/**
 * Returns true when a MutationRecord originates purely from Miyoo's own overlays/attributes.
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

function scanCssQuoted(css, start) {
  const quote = css[start];
  let i = start + 1;
  while (i < css.length) {
    if (css[i] === '\\') i += 2;
    else if (css[i] === quote) return i + 1;
    else i += 1;
  }
  return css.length;
}

function unescapeCssString(raw) {
  return raw.replace(/\\(.)/g, '$1').trim();
}

function skipCssBlockAtRule(css, start) {
  let i = start;
  while (i < css.length) {
    const ch = css[i];
    if (ch === '/' && css[i + 1] === '*') {
      const end = css.indexOf('*/', i + 2);
      i = end < 0 ? css.length : end + 2;
    } else if (ch === '"' || ch === "'") {
      i = scanCssQuoted(css, i);
    } else if (ch === ';') {
      return i + 1;
    } else if (ch === '{') {
      let depth = 1;
      i += 1;
      while (i < css.length && depth > 0) {
        const c = css[i];
        if (c === '/' && css[i + 1] === '*') {
          const end = css.indexOf('*/', i + 2);
          i = end < 0 ? css.length : end + 2;
        } else if (c === '"' || c === "'") {
          i = scanCssQuoted(css, i);
        } else if (c === '{') {
          depth += 1;
          i += 1;
        } else if (c === '}') {
          depth -= 1;
          i += 1;
        } else {
          i += 1;
        }
      }
      return i;
    } else {
      i += 1;
    }
  }
  return css.length;
}

function skipCssStmtAtRule(css, start) {
  let i = start;
  let paren = 0;
  while (i < css.length) {
    const ch = css[i];
    if (ch === '/' && css[i + 1] === '*') {
      const end = css.indexOf('*/', i + 2);
      i = end < 0 ? css.length : end + 2;
    } else if (ch === '"' || ch === "'") {
      i = scanCssQuoted(css, i);
    } else if (ch === '(') {
      paren += 1;
      i += 1;
    } else if (ch === ')') {
      paren = Math.max(0, paren - 1);
      i += 1;
    } else if (ch === ';' && paren === 0) {
      return i + 1;
    } else if (ch === '{' && paren === 0) {
      return skipCssBlockAtRule(css, i);
    } else {
      i += 1;
    }
  }
  return css.length;
}

function walkCssUrls(css, onUrl) {
  if (typeof css !== 'string' || !/url\s*\(/i.test(css)) return css;
  let out = '';
  let i = 0;
  while (i < css.length) {
    const ch = css[i];
    if (ch === '/' && css[i + 1] === '*') {
      const end = css.indexOf('*/', i + 2);
      const next = end < 0 ? css.length : end + 2;
      out += css.slice(i, next);
      i = next;
      continue;
    }
    if (ch === '"' || ch === "'") {
      const next = scanCssQuoted(css, i);
      out += css.slice(i, next);
      i = next;
      continue;
    }
    if (ch === '@') {
      const tail = css.slice(i);
      const blockMatch = NON_IMAGE_BLOCK_AT_RULE_RE.exec(tail);
      if (blockMatch) {
        const next = skipCssBlockAtRule(css, i + blockMatch[0].length);
        out += css.slice(i, next);
        i = next;
        continue;
      }
      const stmtMatch = NON_IMAGE_STMT_AT_RULE_RE.exec(tail);
      if (stmtMatch) {
        const next = skipCssStmtAtRule(css, i + stmtMatch[0].length);
        out += css.slice(i, next);
        i = next;
        continue;
      }
    }
    if ((ch === 'u' || ch === 'U') && (i === 0 || !/[\w-]/.test(css[i - 1]))) {
      const match = /^url\s*\(/i.exec(css.slice(i));
      if (match) {
        let j = i + match[0].length;
        while (j < css.length && /\s/.test(css[j])) j += 1;
        let raw = '';
        let close = -1;
        if (css[j] === '"' || css[j] === "'") {
          const quoteEnd = scanCssQuoted(css, j);
          raw = unescapeCssString(css.slice(j + 1, Math.max(j + 1, quoteEnd - 1)));
          let k = quoteEnd;
          while (k < css.length && /\s/.test(css[k])) k += 1;
          if (css[k] === ')') close = k;
        } else {
          let k = j;
          while (k < css.length && css[k] !== ')') {
            if (css[k] === '\\') k += 2;
            else k += 1;
          }
          if (k < css.length) {
            raw = unescapeCssString(css.slice(j, k));
            close = k;
          }
        }
        if (close >= 0) {
          const replacement = onUrl(raw);
          out += replacement === undefined ? css.slice(i, close + 1) : `url("${replacement.replace(/["\\]/g, '\\$&')}")`;
          i = close + 1;
          continue;
        }
      }
    }
    out += ch;
    i += 1;
  }
  return out;
}

/**
 * Extract all raw URL strings inside CSS `url(...)` functions.
 */
export function extractCssUrls(css) {
  const urls = [];
  walkCssUrls(css, raw => {
    if (raw) urls.push(raw);
    return undefined;
  });
  return urls;
}

/**
 * Synchronously replace CSS `url(...)` targets using `replacer(rawUrl)`.
 */
export function replaceCssUrls(css, replacer) {
  return walkCssUrls(css, raw => replacer(raw));
}

export function isSafeImageDataUrl(raw) {
  return typeof raw === 'string' && SAFE_DATA_IMAGE_RE.test(raw);
}

function isSameCustomBaseDomain(host, canvasOrigin) {
  if (!host || typeof canvasOrigin !== 'string' || !canvasOrigin) return false;
  let baseHost;
  try {
    baseHost = new URL(canvasOrigin).hostname.toLowerCase().replace(/\.+$/, '');
  } catch {
    return false;
  }
  if (!baseHost || LOCAL_HOSTNAMES.has(baseHost) || baseHost === 'miyoo.localhost') return false;
  return host === baseHost || host.endsWith('.' + baseHost);
}

/**
 * Return true if a URL is a cross-origin HTTP(S) image worth requesting via the canvas proxy.
 */
export function shouldProxyExternalUrl(raw, pageHref, pageOrigin, canvasOrigin = null) {
  if (typeof raw !== 'string' || !raw || raw.startsWith('data:') || raw.startsWith('blob:') || raw.startsWith('#')) {
    return null;
  }
  let parsed;
  try {
    parsed = new URL(raw, pageHref);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
  if (parsed.username || parsed.password) return null;
  if (pageOrigin && parsed.origin === pageOrigin) return null;
  const host = parsed.hostname.toLowerCase().replace(/\.+$/, '');
  if (!host || LOCAL_HOSTNAMES.has(host)) {
    return null;
  }
  if (isSameCustomBaseDomain(host, canvasOrigin)) {
    return parsed.href;
  }
  if (host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal')) {
    return null;
  }
  return parsed.href;
}

async function runPool(items, limit, worker) {
  let cursor = 0;
  const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (cursor < items.length) {
      const item = items[cursor++];
      await worker(item);
    }
  });
  await Promise.all(runners);
}

function isInViewport(el, width, height) {
  try {
    const rect = el.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0 && rect.bottom > 0 && rect.right > 0 && rect.top < height && rect.left < width;
  } catch {
    return false;
  }
}

export function installSnapshotModule(ctx) {
  let dirtyRevision = 0;
  let dirtyTimer = 0;
  let pendingReason = 'dom';
  let observerStarted = false;

  function flushDirty() {
    dirtyTimer = 0;
    if (!ctx.binding || ctx.sandboxed) return;
    const reason = pendingReason;
    pendingReason = 'dom';
    if (ctx.signal) ctx.signal(BRIDGE_PAGE_TYPES.SNAPSHOT_DIRTY, { revision: dirtyRevision, reason });
  }

  function markSnapshotDirty(reason = 'dom') {
    if (!ctx.binding || ctx.sandboxed) return;
    const normalized = REASON_SET.has(reason) ? reason : 'dom';
    dirtyRevision += 1;
    if (HIGH_PRIORITY_REASONS.has(normalized) || !HIGH_PRIORITY_REASONS.has(pendingReason)) {
      pendingReason = normalized;
    }
    if (!dirtyTimer) {
      dirtyTimer = ctx.later(flushDirty, DIRTY_THROTTLE_MS);
    }
  }

  function notifySnapshotMutations(mutations) {
    if (!ctx.binding || ctx.sandboxed || !Array.isArray(mutations)) return;
    for (const m of mutations) {
      if (!isMiyooMutation(m)) {
        markSnapshotDirty('dom');
        return;
      }
    }
  }

  function startSnapshotObserver() {
    if (observerStarted || ctx.sandboxed) return;
    observerStarted = true;
    const onResource = event => {
      if (event?.target?.tagName === 'IMG') markSnapshotDirty('image');
    };
    document.addEventListener?.('load', onResource, true);
    document.addEventListener?.('error', onResource, true);
    window.addEventListener?.('load', () => markSnapshotDirty('load'));
    window.addEventListener?.('storage', () => markSnapshotDirty('storage'));
    try {
      // 仅感知 Cookie 变更事件，严禁读取或上报任何 Cookie 名称与值。
      window.cookieStore?.addEventListener?.('change', () => markSnapshotDirty('auth'));
    } catch { /* 不支持或受限时忽略。 */ }
    try {
      if (document.fonts?.status === 'loading') {
        document.fonts.ready.then(() => markSnapshotDirty('font')).catch(() => {});
      }
    } catch { /* 忽略字体监听异常。 */ }
  }

  function toCanvasDataUrl(img) {
    const natW = img.naturalWidth || img.width;
    const natH = img.naturalHeight || img.height;
    if (!natW || !natH) return null;
    const imgScale = Math.min(1, MAX_IMAGE_DIM / Math.max(natW, natH));
    const c = document.createElement('canvas');
    c.width = Math.max(1, Math.round(natW * imgScale));
    c.height = Math.max(1, Math.round(natH * imgScale));
    c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
    return c.toDataURL('image/webp', 0.85);
  }

  function loadSameOriginImage(absUrl) {
    return new Promise(resolve => {
      const img = new Image();
      let done = false;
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
        try { finish(toCanvasDataUrl(img)); } catch { finish(null); }
      };
      img.onerror = () => finish(null);
      img.src = absUrl;
    });
  }

  async function captureSnapshot() {
    if (typeof ctx.waitForSafeArea === 'function') {
      await ctx.waitForSafeArea().catch(() => {});
    }
    await Promise.race([document.fonts?.ready, new Promise(resolve => setTimeout(resolve, 100))]).catch(() => {});
    const width = Math.max(1, Math.round(window.innerWidth || document.documentElement.clientWidth || 390));
    const height = Math.max(1, Math.round(window.innerHeight || document.documentElement.clientHeight || 844));
    const scale = Math.min(1, MAX_IMAGE_DIM / Math.max(width, height));
    const outW = Math.max(1, Math.round(width * scale));
    const outH = Math.max(1, Math.round(height * scale));
    const origRoot = document.documentElement;
    const root = origRoot.cloneNode(true);
    const pageHref = location.href;
    const pageOrigin = location.origin;
    const nonce = randomNonce();

    const externalByUrl = new Map();
    const externalImages = [];
    const sameOriginCache = new Map();

    const registerExternal = absUrl => {
      const existing = externalByUrl.get(absUrl);
      if (existing) return existing;
      if (externalImages.length >= MAX_EXTERNAL_URLS) return null;
      const token = `data:miyoo-snapshot-img-${externalImages.length}-${nonce}`;
      externalByUrl.set(absUrl, token);
      externalImages.push({ token, url: absUrl });
      return token;
    };

    const resolveSameOrigin = async absUrl => {
      if (sameOriginCache.has(absUrl)) return sameOriginCache.get(absUrl);
      const dataUrl = await loadSameOriginImage(absUrl);
      sameOriginCache.set(absUrl, dataUrl);
      return dataUrl;
    };

    const classifyUrl = (raw, baseHref) => {
      if (!raw || raw.startsWith('#')) return { kind: 'keep', value: raw };
      if (raw.startsWith('data:')) {
        return isSafeImageDataUrl(raw) ? { kind: 'keep', value: raw } : { kind: 'drop' };
      }
      if (raw.startsWith('blob:')) return { kind: 'same-origin', url: raw };
      let parsed;
      try { parsed = new URL(raw, baseHref); } catch { return { kind: 'drop' }; }
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return { kind: 'drop' };
      if (parsed.origin === pageOrigin) return { kind: 'same-origin', url: parsed.href };
      const external = shouldProxyExternalUrl(parsed.href, pageHref, pageOrigin, ctx.canvasOrigin);
      return external ? { kind: 'external', url: external } : { kind: 'drop' };
    };

    // 1. 在替换任何节点之前扫描 1:1 对应的计算背景图，保证节点索引严格一致。
    const bgTargets = [];
    const allOrig = origRoot.querySelectorAll('*');
    const allClone = root.querySelectorAll('*');
    const allCount = Math.min(allOrig.length, allClone.length);
    const sameOriginNeeded = new Set();
    const pendingExternal = [];

    const collectBgFor = (orig, clone) => {
      if (!orig || !clone || SKIP_BG_TAGS.has(orig.tagName) || isMiyooNode(orig)) return;
      let bg;
      try { bg = getComputedStyle(orig).backgroundImage; } catch { return; }
      if (!bg || bg === 'none' || !bg.includes('url(')) return;
      const urls = extractCssUrls(bg);
      if (!urls.length) return;
      const visible = isInViewport(orig, width, height);
      for (const raw of urls) {
        const info = classifyUrl(raw, pageHref);
        if (info.kind === 'same-origin') sameOriginNeeded.add(info.url);
        else if (info.kind === 'external') pendingExternal.push({ visible, url: info.url });
      }
      bgTargets.push({ clone, bg, priority: orig.style?.getPropertyPriority?.('background-image') || '' });
    };
    collectBgFor(origRoot, root);
    for (let i = 0; i < allCount; i++) collectBgFor(allOrig[i], allClone[i]);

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

    // 2. 处理 <img>：同源/CORS 直接转 WebP，跨域污染登记占位符由宿主受控代理补全。
    const deferredImgs = [];
    syncFields('img', (orig, clone) => {
      clone.removeAttribute('srcset');
      clone.removeAttribute('loading');
      if (!orig.complete || !orig.naturalWidth || !orig.naturalHeight) {
        clone.removeAttribute('src');
        return;
      }
      const src = orig.currentSrc || orig.getAttribute('src') || '';
      if (src.startsWith('data:')) {
        if (!isSafeImageDataUrl(src)) clone.removeAttribute('src');
        return;
      }
      try {
        const dataUrl = toCanvasDataUrl(orig);
        if (dataUrl) clone.setAttribute('src', dataUrl);
        else clone.removeAttribute('src');
      } catch {
        const external = shouldProxyExternalUrl(src, pageHref, pageOrigin, ctx.canvasOrigin);
        if (external) {
          const visible = isInViewport(orig, width, height);
          deferredImgs.push({ clone, url: external, visible });
        } else {
          clone.removeAttribute('src');
        }
      }
    });

    // 3. 优先为视口内图片和背景图分配外链配额。
    const allExternalRequests = [
      ...deferredImgs.map(item => ({ visible: item.visible, url: item.url })),
      ...pendingExternal,
    ].sort((a, b) => Number(b.visible) - Number(a.visible));
    for (const item of allExternalRequests) registerExternal(item.url);

    for (const item of deferredImgs) {
      const token = externalByUrl.get(item.url);
      item.clone.setAttribute('src', token || TRANSPARENT_PIXEL);
    }

    syncFields('canvas', (orig, clone) => {
      try {
        const dataUrl = orig.toDataURL('image/png');
        const img = document.createElement('img');
        img.setAttribute('src', dataUrl);
        if (clone.hasAttribute('class')) img.setAttribute('class', clone.getAttribute('class'));
        if (clone.hasAttribute('style')) img.setAttribute('style', clone.getAttribute('style'));
        img.style.width = (orig.clientWidth || orig.width) + 'px';
        img.style.height = (orig.clientHeight || orig.height) + 'px';
        clone.replaceWith(img);
      } catch { /* 跨域画布不可导出时忽略。 */ }
    });

    // 4. 内联同源样式表并收集样式表内 url(...)。
    const readRules = sheet => {
      let out = '';
      let rules;
      try { rules = sheet.cssRules; } catch { return ''; }
      if (!rules) return '';
      for (const rule of rules) {
        if (rule.type === 3 && rule.styleSheet) out += readRules(rule.styleSheet) + '\n';
        else out += rule.cssText + '\n';
      }
      return out;
    };
    const styleEntries = [];
    syncFields('link[rel~="stylesheet"]', (orig, clone) => {
      const css = orig.sheet ? readRules(orig.sheet) : '';
      if (!css) {
        clone.remove();
        return;
      }
      const style = document.createElement('style');
      style.textContent = css;
      clone.replaceWith(style);
      styleEntries.push({ style, baseHref: orig.sheet?.href || orig.href || pageHref });
    });
    for (const style of root.querySelectorAll('style')) {
      if (!styleEntries.some(item => item.style === style)) {
        styleEntries.push({ style, baseHref: pageHref });
      }
    }
    for (const entry of styleEntries) {
      for (const raw of extractCssUrls(entry.style.textContent || '')) {
        if (FONT_EXT_RE.test(raw)) continue;
        const info = classifyUrl(raw, entry.baseHref);
        if (info.kind === 'same-origin') sameOriginNeeded.add(info.url);
        else if (info.kind === 'external') registerExternal(info.url);
      }
    }

    // 5. 并发内联同源/blob 背景图资源（不经过服务端，保留浏览器自身登录态）。
    if (sameOriginNeeded.size > 0) {
      await runPool([...sameOriginNeeded].slice(0, MAX_EXTERNAL_URLS), 6, resolveSameOrigin);
    }

    const resolveCssTarget = (raw, baseHref) => {
      const info = classifyUrl(raw, baseHref);
      if (info.kind === 'keep') return undefined;
      if (info.kind === 'same-origin') return sameOriginCache.get(info.url) || TRANSPARENT_PIXEL;
      if (info.kind === 'external') return externalByUrl.get(info.url) || TRANSPARENT_PIXEL;
      return TRANSPARENT_PIXEL;
    };
    for (const target of bgTargets) {
      const rewritten = replaceCssUrls(target.bg, raw => resolveCssTarget(raw, pageHref));
      target.clone.style.setProperty('background-image', rewritten, target.priority);
    }
    for (const entry of styleEntries) {
      const text = entry.style.textContent || '';
      if (text.includes('url(')) {
        entry.style.textContent = replaceCssUrls(text, raw => (FONT_EXT_RE.test(raw) ? undefined : resolveCssTarget(raw, entry.baseHref)));
      }
    }

    // 6. 清理脚本、嵌入节点、覆盖层与内联事件处理器。
    for (const node of root.querySelectorAll('script,noscript,iframe,object,embed,video,audio,picture > source,' + ctx.miyooOverlaySelector)) {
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

    const xml = new XMLSerializer().serializeToString(svg);
    const rootBg = getComputedStyle(origRoot).backgroundColor;
    const bodyBg = document.body ? getComputedStyle(document.body).backgroundColor : 'rgba(0, 0, 0, 0)';
    const transparent = color => !color || color === 'transparent' || color === 'rgba(0, 0, 0, 0)';
    const bgColor = transparent(rootBg) && transparent(bodyBg)
      ? (ctx.boardTheme === 'dark' ? '#111111' : '#ffffff')
      : null;

    if (externalImages.length > 0) {
      return { svgXml: xml, outW, outH, bgColor, externalImages };
    }

    const svgUrl = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(xml);
    try {
      const img = new Image();
      img.decoding = 'sync';
      img.src = svgUrl;
      await img.decode();
      const canvas = document.createElement('canvas');
      canvas.width = outW;
      canvas.height = outH;
      const context2d = canvas.getContext('2d');
      if (bgColor) {
        context2d.fillStyle = bgColor;
        context2d.fillRect(0, 0, outW, outH);
      }
      context2d.drawImage(img, 0, 0, outW, outH);
      const blob = await new Promise(resolve => canvas.toBlob(resolve, 'image/webp', 0.84));
      if (!blob) return null;
      return { mime: blob.type || 'image/webp', bytes: new Uint8Array(await blob.arrayBuffer()) };
    } catch {
      return { svgXml: xml, outW, outH, bgColor };
    }
  }

  ctx.markSnapshotDirty = markSnapshotDirty;
  ctx.notifySnapshotMutations = notifySnapshotMutations;
  ctx.startSnapshotObserver = startSnapshotObserver;
  ctx.captureSnapshot = captureSnapshot;
}
