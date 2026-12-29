/**
 * 快照流水线共用的 CSS / 占位符纯函数（零 Node / DOM 依赖）。
 * 桥脚本（业务页 iframe 内冻结）与画布宿主（冲印补全）共用同一份实现。
 */

import { formatErrorMessage } from './errors.mjs';

export const TRANSPARENT_PIXEL =
  'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7';

export const SNAPSHOT_DIRTY_REASONS = Object.freeze([
  'dom', 'image', 'route', 'storage', 'font', 'load', 'auth', 'safe-area',
]);

/** @type {Set<string>} */
const DIRTY_REASON_SET = new Set(SNAPSHOT_DIRTY_REASONS);

/** @param {unknown} reason */
export function isSnapshotDirtyReason(reason) {
  return typeof reason === 'string' && DIRTY_REASON_SET.has(reason);
}

export const MAX_SNAPSHOT_FONT_BYTES = 500 * 1024;
export const FONT_URL_RE = /\.(?:woff2?|ttf|otf|eot)(?:[?#]|$)/i;

const SAFE_DATA_IMAGE_RE = /^data:image\/(?:png|jpeg|jpg|gif|webp|avif|bmp|x-icon|vnd\.microsoft\.icon|svg\+xml)[;,]/i;
const SAFE_DATA_FONT_RE = /^data:(?:font\/(?:woff2?|ttf|otf|sfnt)|application\/(?:font-woff2?|x-font-(?:woff2?|ttf|truetype|opentype)|font-sfnt|vnd\.ms-opentype|octet-stream))(?:;charset=[a-z0-9-]+)?;base64,[a-z0-9+/=\s]+$/i;
const SKIPPED_FONT_FORMATS = new Set(['embedded-opentype', 'svg']);
/** @type {Readonly<Record<string, string>>} */
const FONT_MIME_BY_EXT = Object.freeze({
  woff2: 'font/woff2',
  woff: 'font/woff',
  ttf: 'font/ttf',
  otf: 'font/otf',
});
/** @type {Readonly<Record<string, string>>} */
const FONT_MIME_ALIASES = Object.freeze({
  'font/woff2': 'font/woff2',
  'application/font-woff2': 'font/woff2',
  'application/x-font-woff2': 'font/woff2',
  'font/woff': 'font/woff',
  'application/font-woff': 'font/woff',
  'application/x-font-woff': 'font/woff',
  'font/ttf': 'font/ttf',
  'font/sfnt': 'font/ttf',
  'application/font-sfnt': 'font/ttf',
  'application/x-font-ttf': 'font/ttf',
  'application/x-font-truetype': 'font/ttf',
  'font/otf': 'font/otf',
  'application/x-font-opentype': 'font/otf',
  'application/vnd.ms-opentype': 'font/otf',
});
const NON_IMAGE_BLOCK_AT_RULE_RE = /^@(?:font-face|font-palette-values|font-feature-values)\b/i;
const NON_IMAGE_STMT_AT_RULE_RE = /^@(?:import|namespace|charset)\b/i;
const FONT_FACE_RE = /^@font-face\b/i;
const IMPORT_RE = /^@import\b/i;
const NONCE_RE = /^[a-f0-9]{16}$/;
const XML_INVALID_RE = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFE\uFFFF]/g;

/** 快照占位符：图片 / 字体是 url() 目标，样式表是 `<style>` 内的注释标记。 @type {Readonly<Record<string, RegExp>>} */
export const SNAPSHOT_TOKEN_PATTERNS = Object.freeze({
  img: /^data:miyoo-snapshot-img-\d+-[a-f0-9]{16}$/,
  font: /^data:miyoo-snapshot-font-\d+-[a-f0-9]{16}$/,
  css: /^miyoo-snapshot-css-\d+-[a-f0-9]{16}$/,
});

/**
 * @param {string} kind
 * @param {number} index
 * @param {string} nonce
 */
export function snapshotToken(kind, index, nonce) {
  if (!Object.hasOwn(SNAPSHOT_TOKEN_PATTERNS, kind)) throw new TypeError('未知的快照占位类型');
  if (!Number.isSafeInteger(index) || index < 0 || typeof nonce !== 'string' || !NONCE_RE.test(nonce)) {
    throw new TypeError('快照占位参数无效');
  }
  return kind === 'css' ? `miyoo-snapshot-css-${index}-${nonce}` : `data:miyoo-snapshot-${kind}-${index}-${nonce}`;
}

/**
 * @param {string} kind
 * @param {unknown} token
 */
export function isSnapshotToken(kind, token) {
  return typeof token === 'string' && Boolean(SNAPSHOT_TOKEN_PATTERNS[kind]?.test(token));
}

/**
 * 样式表占位在 `<style>` 文本中的标记，宿主补全时整体替换。
 * @param {string} token
 */
export function cssPlaceholderMarker(token) {
  return `/*${token}*/`;
}

/** @param {unknown} raw */
export function isSafeImageDataUrl(raw) {
  return typeof raw === 'string' && SAFE_DATA_IMAGE_RE.test(raw);
}

/** @param {unknown} raw */
export function isSafeFontDataUrl(raw) {
  return typeof raw === 'string' && SAFE_DATA_FONT_RE.test(raw.trim());
}

/**
 * @param {string} url
 * @param {string} [contentType]
 */
export function fontMimeFor(url, contentType = '') {
  const type = String(contentType || '').split(';')[0].trim().toLowerCase();
  if (Object.hasOwn(FONT_MIME_ALIASES, type)) return FONT_MIME_ALIASES[type];
  const ext = /\.(woff2|woff|ttf|otf)(?:[?#]|$)/i.exec(url || '')?.[1]?.toLowerCase();
  return ext ? FONT_MIME_BY_EXT[ext] : null;
}

/**
 * 为一条 @font-face 选取要保留或内联的 src 项（优先已有安全内联字体，跳过 local()、EOT 与 SVG 字体）。
 * @param {any[] | null | undefined} sources
 */
export function pickFontSource(sources) {
  const list = sources ?? [];
  const inlined = list.find(item => !item.local && isSafeFontDataUrl(item.url));
  if (inlined) return inlined;
  return list.find(item => !item.local && item.url && !item.url.startsWith('data:miyoo-')
    && !SKIPPED_FONT_FORMATS.has(item.format) && !/\.(?:eot|svg)(?:[?#]|$)/i.test(item.url)) ?? null;
}

/**
 * 将已 XML 转义的样式文本填入 `<style data-miyoo-ext-css="TOKEN">` 占位。
 * @param {string} svgXml
 * @param {string} token
 * @param {string} escapedCss
 */
export function fillCssPlaceholder(svgXml, token, escapedCss) {
  if (typeof svgXml !== 'string' || !isSnapshotToken('css', token)) return svgXml;
  const safeReplacement = String(escapedCss ?? '');
  const marker = cssPlaceholderMarker(token);
  if (svgXml.includes(marker)) {
    return svgXml.replaceAll(marker, safeReplacement);
  }
  const escapedToken = token.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const pairRe = new RegExp(`(<style\\b[^>]*\\bdata-miyoo-ext-css=["']${escapedToken}["'][^>]*>)\\s*(<\\/style>)`, 'g');
  const selfClosingRe = new RegExp(`(<style\\b[^>]*\\bdata-miyoo-ext-css=["']${escapedToken}["'][^>]*)\\/>`, 'g');
  return svgXml
    .replace(pairRe, (_m, open, close) => `${open}${safeReplacement}${close}`)
    .replace(selfClosingRe, (_m, open) => `${open}>${safeReplacement}</style>`);
}

/**
 * 转义为可直接嵌入序列化 XML 文本节点的字符串，并剔除 XML 1.0 非法字符。
 * @param {unknown} text
 */
export function escapeXmlText(text) {
  return String(text ?? '')
    .replace(XML_INVALID_RE, '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

/**
 * @param {string} css
 * @param {number} start
 */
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

/**
 * @param {string} css
 * @param {number} i
 */
function skipComment(css, i) {
  const end = css.indexOf('*/', i + 2);
  return end < 0 ? css.length : end + 2;
}

/** @param {string} raw */
function unescapeCssString(raw) {
  return raw.replace(/\\(.)/g, '$1').trim();
}

/**
 * @param {string} css
 * @param {number} start
 */
function skipCssBlockAtRule(css, start) {
  let i = start;
  while (i < css.length) {
    const ch = css[i];
    if (ch === '/' && css[i + 1] === '*') {
      i = skipComment(css, i);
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
          i = skipComment(css, i);
        } else if (c === '"' || c === "'") {
          i = scanCssQuoted(css, i);
        } else {
          if (c === '{') depth += 1;
          else if (c === '}') depth -= 1;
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

/**
 * @param {string} css
 * @param {number} start
 */
function skipCssStmtAtRule(css, start) {
  let i = start;
  let paren = 0;
  while (i < css.length) {
    const ch = css[i];
    if (ch === '/' && css[i + 1] === '*') {
      i = skipComment(css, i);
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

/**
 * @param {string} css
 * @param {(raw: string) => string | undefined} onUrl
 * @param {boolean} [includeAtRules]
 */
function walkCssUrls(css, onUrl, includeAtRules = false) {
  if (typeof css !== 'string' || !/url\s*\(/i.test(css)) return css;
  let out = '';
  let i = 0;
  while (i < css.length) {
    const ch = css[i];
    if (ch === '/' && css[i + 1] === '*') {
      const next = skipComment(css, i);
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
    if (ch === '@' && !includeAtRules) {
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
      const match = /^url\s*\(/i.exec(css.slice(i, i + 64));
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
 * Extract all raw URL strings inside CSS `url(...)` functions（跳过 font-face / import 等非图片 at-rule）。
 * @param {string} css
 */
export function extractCssUrls(css) {
  /** @type {string[]} */
  const urls = [];
  walkCssUrls(css, raw => {
    if (raw) urls.push(raw);
    return undefined;
  });
  return urls;
}

/**
 * Synchronously replace CSS `url(...)` targets using `replacer(rawUrl)`；返回 undefined 表示保留原样。
 * `includeAtRules` 为真时连同 font-face / import 内的 url() 一并处理。
 * @param {string} css
 * @param {(rawUrl: string) => string | undefined} replacer
 * @param {{ includeAtRules?: boolean }} [options]
 */
export function replaceCssUrls(css, replacer, { includeAtRules = false } = {}) {
  return walkCssUrls(css, raw => replacer(raw), includeAtRules);
}

/**
 * 样式表内非字体的 url()（图片等）统一替换为透明像素；字体、片段引用与安全图片 data URL 保留。
 * @param {string} css
 */
export function blankNonFontCssUrls(css) {
  return replaceCssUrls(css, raw => {
    if (!raw || raw.startsWith('#') || isSafeImageDataUrl(raw) || FONT_URL_RE.test(raw)) return undefined;
    return TRANSPARENT_PIXEL;
  });
}

/**
 * 把全部 url()（含 font-face / import）相对 baseHref 解析为绝对地址。
 * @param {string} css
 * @param {string} baseHref
 */
export function absolutizeCssUrls(css, baseHref) {
  if (typeof baseHref !== 'string' || !baseHref) return css;
  return replaceCssUrls(css, raw => {
    if (!raw || raw.startsWith('#') || raw.startsWith('data:') || raw.startsWith('blob:')) return undefined;
    try {
      return new URL(raw, baseHref).href;
    } catch {
      return undefined;
    }
  }, { includeAtRules: true });
}

/**
 * @param {string} css
 * @param {RegExp} matcher
 * @param {{ topLevelOnly?: boolean }} [options]
 */
function scanAtRules(css, matcher, { topLevelOnly = false } = {}) {
  /** @type {Array<{ start: number, end: number }>} */
  const found = [];
  if (typeof css !== 'string' || !css.includes('@')) return found;
  let i = 0;
  let depth = 0;
  while (i < css.length) {
    const ch = css[i];
    if (ch === '/' && css[i + 1] === '*') i = skipComment(css, i);
    else if (ch === '"' || ch === "'") i = scanCssQuoted(css, i);
    else if (ch === '{') { depth += 1; i += 1; }
    else if (ch === '}') { depth = Math.max(0, depth - 1); i += 1; }
    else if (ch === '@' && (!topLevelOnly || depth === 0) && matcher.test(css.slice(i, i + 16))) {
      const kwLen = /** @type {RegExpExecArray} */ (/^@[\w-]+/.exec(css.slice(i, i + 32)))[0].length;
      const end = matcher === IMPORT_RE ? skipCssStmtAtRule(css, i + kwLen) : skipCssBlockAtRule(css, i + kwLen);
      found.push({ start: i, end });
      i = end;
    } else {
      i += 1;
    }
  }
  return found;
}

/**
 * @param {string} text
 * @param {string} separator
 */
function splitTopLevel(text, separator) {
  const parts = [];
  let depth = 0;
  let last = 0;
  let i = 0;
  while (i < text.length) {
    const ch = text[i];
    if (ch === '/' && text[i + 1] === '*') { i = skipComment(text, i); continue; }
    if (ch === '"' || ch === "'") { i = scanCssQuoted(text, i); continue; }
    if (ch === '(') depth += 1;
    else if (ch === ')') depth = Math.max(0, depth - 1);
    else if (ch === separator && depth === 0) {
      parts.push(text.slice(last, i));
      last = i + 1;
    }
    i += 1;
  }
  parts.push(text.slice(last));
  return parts;
}

/**
 * 列出顶层 CSS import：返回位置、引用地址与条件（媒体查询等）。
 * @param {string} css
 */
export function listCssImports(css) {
  return scanAtRules(css, IMPORT_RE, { topLevelOnly: true }).map(({ start, end }) => {
    const body = css.slice(start, end).replace(IMPORT_RE, '').replace(/;\s*$/, '').trim();
    let url = '';
    let rest = '';
    if (body[0] === '"' || body[0] === "'") {
      const close = scanCssQuoted(body, 0);
      url = unescapeCssString(body.slice(1, Math.max(1, close - 1)));
      rest = body.slice(close);
    } else {
      const match = /^url\s*\(\s*(?:"([^"]*)"|'([^']*)'|([^)]*?))\s*\)/i.exec(body);
      if (match) {
        url = (match[1] ?? match[2] ?? match[3] ?? '').trim();
        rest = body.slice(match[0].length);
      }
    }
    return { start, end, url, condition: rest.trim() };
  });
}

/**
 * 递归内联 CSS import（≤ maxDepth 层），并把 url() 相对各自样式表地址解析为绝对地址。
 * fetchCss(absUrl) 返回样式文本或 null；读不到的 import 删除并计入 unresolved。
 * @param {{ css: string, baseHref: string, fetchCss?: (absUrl: string) => Promise<string | null> | string | null, maxDepth?: number, depth?: number }} options
 * @returns {Promise<{ css: string, unresolved: number }>}
 */
export async function inlineCssImports({ css, baseHref, fetchCss, maxDepth = 2, depth = 0 }) {
  let unresolved = 0;
  if (typeof css !== 'string') return { css: '', unresolved };
  const imports = listCssImports(css);
  let out = '';
  let cursor = 0;
  for (const item of imports) {
    out += css.slice(cursor, item.start);
    cursor = item.end;
    let abs = '';
    try { abs = new URL(item.url, baseHref).href; } catch { abs = ''; }
    const text = abs && depth < maxDepth && typeof fetchCss === 'function'
      ? await Promise.resolve(fetchCss(abs)).catch((err) => {
        console.debug?.('[snapshot-css] fetchCss failed', formatErrorMessage(err));
        return null;
      })
      : null;
    if (typeof text !== 'string') {
      unresolved += 1;
      continue;
    }
    const inner = await inlineCssImports({ css: text, baseHref: abs, fetchCss, maxDepth, depth: depth + 1 });
    unresolved += inner.unresolved;
    const wrap = item.condition && !/^(?:layer|supports)\b/i.test(item.condition);
    out += wrap ? `@media ${item.condition}{${inner.css}}` : inner.css;
  }
  out += css.slice(cursor);
  return { css: absolutizeCssUrls(out, baseHref), unresolved };
}

/** @param {unknown} name */
export function normalizeFontFamily(name) {
  if (typeof name !== 'string') return '';
  return name.trim().replace(/^["']|["']$/g, '').trim().toLowerCase();
}

/** @param {string} ruleText */
function parseFontFace(ruleText) {
  const open = ruleText.indexOf('{');
  const close = ruleText.lastIndexOf('}');
  const body = open >= 0 ? ruleText.slice(open + 1, close > open ? close : ruleText.length) : '';
  let family = '';
  let srcDecl = null;
  let offset = open + 1;
  for (const decl of splitTopLevel(body, ';')) {
    const colon = decl.indexOf(':');
    if (colon > 0) {
      const name = decl.slice(0, colon).trim().toLowerCase();
      const value = decl.slice(colon + 1);
      if (name === 'font-family') family = normalizeFontFamily(value.replace(/!important/i, ''));
      else if (name === 'src') srcDecl = { valueStart: offset + colon + 1, valueEnd: offset + decl.length, value };
    }
    offset += decl.length + 1;
  }
  const sources = [];
  if (srcDecl) {
    for (const entry of splitTopLevel(srcDecl.value, ',')) {
      const url = extractCssUrls(entry)[0];
      const format = /format\(\s*["']?([^"')]+)["']?\s*\)/i.exec(entry)?.[1]?.trim().toLowerCase() ?? '';
      if (url) sources.push({ url, format, local: false, text: entry.trim() });
      else if (/local\(/i.test(entry)) sources.push({ url: '', format, local: true, text: entry.trim() });
    }
  }
  return { family, sources, srcDecl };
}

/**
 * 列出全部 `@font-face`（含 @media 等嵌套内）：family 已归一化，sources 为 src 描述符中的 url()/local() 项。
 * @param {string} css
 */
export function listFontFaces(css) {
  return scanAtRules(css, FONT_FACE_RE).map(({ start, end }) => {
    const { family, sources } = parseFontFace(css.slice(start, end));
    return { start, end, family, sources };
  });
}

/**
 * 按 rewriter(face) 改写每个 `@font-face`：返回 undefined 保留、null 删除整条规则、字符串则替换 src 描述符的值。
 * @param {string} css
 * @param {(face: { family: string, sources: Array<{ url: string, format: string, local: boolean, text: string }> }) => string | null | undefined} rewriter
 */
export function rewriteFontFaces(css, rewriter) {
  const faces = scanAtRules(css, FONT_FACE_RE);
  if (!faces.length) return css;
  let out = '';
  let cursor = 0;
  for (const { start, end } of faces) {
    out += css.slice(cursor, start);
    cursor = end;
    const ruleText = css.slice(start, end);
    const parsed = parseFontFace(ruleText);
    const next = rewriter({ family: parsed.family, sources: parsed.sources });
    if (next === null) continue;
    if (typeof next !== 'string' || !parsed.srcDecl) {
      out += ruleText;
      continue;
    }
    out += ruleText.slice(0, parsed.srcDecl.valueStart) + next + ruleText.slice(parsed.srcDecl.valueEnd);
  }
  return out + css.slice(cursor);
}

/**
 * 生成单条 `src` 项：`url("…") format("…")`。
 * @param {string} url
 * @param {string} [format]
 */
export function buildFontSrc(url, format = '') {
  const safeUrl = String(url).replace(/["\\]/g, '\\$&');
  const safeFormat = String(format || '').replace(/[^a-z0-9-]/gi, '');
  return `url("${safeUrl}")${safeFormat ? ` format("${safeFormat}")` : ''}`;
}
