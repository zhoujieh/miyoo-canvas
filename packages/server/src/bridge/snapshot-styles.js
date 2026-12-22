import {
  absolutizeCssUrls,
  blankNonFontCssUrls,
  buildFontSrc,
  cssPlaceholderMarker,
  inlineCssImports,
  isSafeFontDataUrl,
  listFontFaces,
  normalizeFontFamily,
  pickFontSource,
  rewriteFontFaces,
  snapshotToken,
} from '@miyoo/schema/snapshot-css';
import { currentPageOrigin, shouldProxyExternalUrl } from './snapshot-assets.js';

export { pickFontSource };
export const MAX_EXTERNAL_STYLES = 16;
export const MAX_EXTERNAL_FONTS = 8;
const MAX_USED_FAMILIES = 64;

function documentBase() {
  try {
    return document.baseURI || location.href;
  } catch {
    return '';
  }
}

function escapeCssString(value) {
  return String(value).replace(/["\\]/g, '\\$&');
}

/**
 * 读取样式表规则文本并把 url() 相对样式表自身地址解析为绝对地址；cssRules 不可读时返回 null。
 * 不可读的嵌套 @import 保留为绝对地址的 @import，交给后续直连补全。
 */
export function readSheetText(sheet, depth = 0) {
  let rules;
  try { rules = sheet.cssRules; } catch { return null; }
  if (!rules) return null;
  const base = sheet.href || documentBase();
  let out = '';
  for (const rule of rules) {
    if (rule.type === 3) {
      const nested = rule.styleSheet && depth < 4 ? readSheetText(rule.styleSheet, depth + 1) : null;
      if (nested !== null) {
        out += nested + '\n';
        continue;
      }
      let href = rule.styleSheet?.href || '';
      if (!href) {
        try { href = new URL(rule.href, base).href; } catch { href = ''; }
      }
      const media = rule.media?.mediaText ? ' ' + rule.media.mediaText : '';
      if (href) out += `@import url("${escapeCssString(href)}")${media};\n`;
      continue;
    }
    out += rule.cssText + '\n';
  }
  return absolutizeCssUrls(out, base);
}

function collectUsedFontFamilies(quality) {
  const used = new Set();
  try {
    for (const face of document.fonts ?? []) {
      if (face?.status === 'loading') {
        if (quality) quality.unresolvedFonts += 1;
        continue;
      }
      if (face?.status === 'loaded') {
        const family = normalizeFontFamily(face.family);
        if (family && family.length <= 128) used.add(family);
      }
      if (used.size >= MAX_USED_FAMILIES) break;
    }
  } catch { /* 不支持 FontFaceSet 时视为无已用字体。 */ }
  return used;
}

function isSameOrigin(url) {
  try {
    return new URL(url).origin === location.origin;
  } catch {
    return false;
  }
}

function isHttpUrl(url) {
  return /^https?:\/\//i.test(url || '');
}

/**
 * 在克隆稿中内联全部样式表（保持原顺序，含 adoptedStyleSheets）：
 * - 跨域读不到的样式表先 CORS 直连，失败放占位 `<style data-miyoo-ext-css>`；
 * - 仅保留页面已加载且被使用的 @font-face，字体转 data URL，失败登记字体占位；
 * - 非字体 url() 统一替换为透明像素（元素实际背景已由计算样式内联）。
 */
export async function inlineSnapshotStyles({ origRoot, root, assets, budgetMs, nonce, quality, canvasOrigin = null }) {
  const selector = 'link[rel~="stylesheet"],style';
  const origNodes = Array.from(origRoot.querySelectorAll(selector));
  const cloneNodes = Array.from(root.querySelectorAll(selector));
  const count = Math.min(origNodes.length, cloneNodes.length);
  const base = documentBase();
  const pageOrigin = currentPageOrigin();
  const resolveExternalUrl = url => shouldProxyExternalUrl(url, base, pageOrigin, canvasOrigin);
  const fetchCssEntry = typeof assets.fetchCssEntry === 'function'
    ? url => assets.fetchCssEntry(url, budgetMs)
    : async url => {
        const css = await assets.fetchCss(url, budgetMs);
        return typeof css === 'string' ? { text: css, baseHref: url } : null;
      };
  const fetchCss = async url => {
    const entry = await fetchCssEntry(url);
    return typeof entry?.text === 'string' ? absolutizeCssUrls(entry.text, entry.baseHref || url) : null;
  };

  const loadEntry = async (orig, clone) => {
    let text = null;
    let href = '';
    let importBase = base;
    if (orig.localName === 'style') {
      if (orig.disabled || orig.sheet?.disabled) return { clone, remove: true };
      text = orig.sheet ? readSheetText(orig.sheet) : null;
      if (text === null) text = absolutizeCssUrls(orig.textContent || '', base);
    } else {
      if (!orig.sheet || orig.sheet.disabled) return { clone, remove: true };
      text = readSheetText(orig.sheet);
      href = orig.sheet.href || orig.href || '';
      importBase = href || base;
      if (text === null) {
        const fetched = isHttpUrl(href) ? await fetchCssEntry(href) : null;
        if (!fetched || typeof fetched.text !== 'string') {
          const proxyHref = resolveExternalUrl(href);
          return {
            clone,
            href: proxyHref || href,
            external: Boolean(proxyHref),
            media: orig.getAttribute?.('media') || '',
          };
        }
        importBase = fetched.baseHref || href || base;
        text = absolutizeCssUrls(fetched.text, importBase);
      }
    }
    if (/@import/i.test(text)) {
      const inlined = await inlineCssImports({ css: text, baseHref: importBase, fetchCss });
      text = inlined.css;
      quality.unresolvedStyles += inlined.unresolved;
    }
    return { clone, text, media: orig.getAttribute?.('media') || '' };
  };

  const entries = await Promise.all(Array.from({ length: count }, (_, i) => loadEntry(origNodes[i], cloneNodes[i])));
  try {
    for (const sheet of document.adoptedStyleSheets ?? []) {
      if (sheet?.disabled) continue;
      const text = readSheetText(sheet);
      if (text) entries.push({ clone: null, text, media: '' });
    }
  } catch { /* adoptedStyleSheets 不可读时忽略。 */ }

  const used = collectUsedFontFamilies(quality);
  const fontResults = new Map();
  const fontJobs = [];
  for (const entry of entries) {
    if (typeof entry.text !== 'string' || !/@font-face/i.test(entry.text)) continue;
    for (const face of listFontFaces(entry.text)) {
      if (!used.has(face.family)) continue;
      const source = pickFontSource(face.sources);
      if (!source || fontResults.has(source.url)) continue;
      if (isSafeFontDataUrl(source.url)) {
        fontResults.set(source.url, { value: source.url.trim() });
        continue;
      }
      fontResults.set(source.url, null);
      const sameOrigin = isSameOrigin(source.url);
      fontJobs.push(assets.fetchFont(source.url, { sameOrigin, budgetMs }).then(result => ({ url: source.url, sameOrigin, result })));
    }
  }
  const externalFonts = [];
  for (const { url, sameOrigin, result } of await Promise.all(fontJobs)) {
    const proxyUrl = !sameOrigin ? resolveExternalUrl(url) : null;
    if (result?.dataUrl) fontResults.set(url, { value: result.dataUrl });
    else if (result?.tooBig) fontResults.set(url, null);
    else if (proxyUrl && externalFonts.length < MAX_EXTERNAL_FONTS) {
      const token = snapshotToken('font', externalFonts.length, nonce);
      externalFonts.push({ token, url: proxyUrl });
      fontResults.set(url, { value: token });
    } else {
      quality.unresolvedFonts += 1;
    }
  }

  const externalStyles = [];
  const headNode = root.querySelector('head') || root;
  for (const entry of entries) {
    let style = entry.clone;
    if (entry.remove) {
      entry.clone.remove();
      continue;
    }
    if (!style || style.localName !== 'style') {
      const replacement = document.createElement('style');
      if (entry.media) replacement.setAttribute('media', entry.media);
      if (style) style.replaceWith(replacement);
      else headNode.appendChild(replacement);
      style = replacement;
    }
    if (typeof entry.text !== 'string') {
      if (entry.external && externalStyles.length < MAX_EXTERNAL_STYLES) {
        const token = snapshotToken('css', externalStyles.length, nonce);
        externalStyles.push({ token, href: entry.href });
        style.setAttribute('data-miyoo-ext-css', token);
        style.textContent = cssPlaceholderMarker(token);
      } else {
        quality.unresolvedStyles += 1;
        style.remove();
      }
      continue;
    }
    let text = entry.text;
    if (/@font-face/i.test(text)) {
      text = rewriteFontFaces(text, face => {
        if (!used.has(face.family)) return null;
        const source = pickFontSource(face.sources);
        if (!source) return undefined;
        const locals = face.sources.filter(item => item.local).map(item => item.text);
        const resolved = fontResults.get(source.url);
        const srcList = resolved ? [...locals, buildFontSrc(resolved.value, source.format)] : locals;
        return srcList.length ? srcList.join(', ') : null;
      });
    }
    style.textContent = blankNonFontCssUrls(text);
  }
  return { externalStyles, externalFonts, usedFontFamilies: [...used] };
}
