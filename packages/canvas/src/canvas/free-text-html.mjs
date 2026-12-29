// @ts-check
// 自由文本剪贴板富文本判定、安全 URL 校验与 HTML/DOM → Markdown 序列化纯模块（零外部依赖）。

const ALLOWED_PROTOCOLS = new Set(['http:', 'https:', 'mailto:']);
const STRIP_TAGS = new Set([
  'script', 'style', 'iframe', 'object', 'embed', 'meta', 'link', 'title',
  'head', 'noscript', 'svg', 'template', 'math',
]);
const BLOCK_TAGS = new Set([
  'address', 'article', 'aside', 'blockquote', 'dd', 'details', 'dialog',
  'div', 'dl', 'dt', 'fieldset', 'figcaption', 'figure', 'footer', 'form',
  'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'header', 'hgroup', 'hr', 'li', 'main',
  'nav', 'ol', 'p', 'pre', 'section', 'table', 'tbody', 'td', 'tfoot', 'th',
  'thead', 'tr', 'ul',
]);
const VOID_TAGS = new Set([
  'area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta',
  'param', 'source', 'track', 'wbr',
]);
const RICH_SEMANTIC_TAGS = /<\s*(h[1-6]|strong|b|em|i|s|del|strike|ul|ol|li|blockquote|code|table|thead|tbody|tr|th|td|hr|a)\b/i;
const STRONG_SEMANTIC_TAGS = /<\s*(h[1-6]|strong|b|em|i|s|del|strike|ul|ol|li|blockquote|table|thead|tbody|tr|th|td|hr|a)\b/i;
const INLINE_STYLE_RICH = /font-weight\s*:\s*(?:bold|bolder|[6-9]00)|font-style\s*:\s*italic|text-decoration[^;"']*line-through/i;

/** @type {Record<string, string>} */
const HTML_ENTITIES = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ',
  copy: '©', reg: '®', trade: '™', mdash: '—', ndash: '–', hellip: '…',
};
function decodeEntities(/** @type {any} */ value) {
  return String(value ?? '').replace(/&(#x[0-9a-f]+|#[0-9]+|[a-z]+);/gi, (/** @type {any} */ match, /** @type {any} */ code) => {
    if (code[0] === '#') {
      const cp = code[1]?.toLowerCase() === 'x'
        ? Number.parseInt(code.slice(2), 16)
        : Number.parseInt(code.slice(1), 10);
      return Number.isFinite(cp) && cp >= 0 && cp <= 0x10FFFF ? String.fromCodePoint(cp) : match;
    }
    return HTML_ENTITIES[code.toLowerCase()] ?? match;
  });
}

/**
 * 严格校验链接 URL：仅放行 http/https/mailto 与相对路径，拦截 javascript/data/vbscript 等危险协议。
 */
export function sanitizeSafeUrl(/** @type {any} */ rawUrl) {
  const trimmed = String(rawUrl ?? '').trim();
  if (!trimmed) return null;
  // 去掉 ASCII 控制字符与空白后再探测协议头，防止 `java\tscript:` 绕过。
  const compact = trimmed.replace(/[\u0000-\u0020\u007f]+/g, '');
  if (!compact) return null;
  if (compact.startsWith('#') || compact.startsWith('?') || compact.startsWith('./') || compact.startsWith('../')) {
    return trimmed;
  }
  if (compact.startsWith('/') && !compact.startsWith('//')) return trimmed;
  const schemeMatch = /^([a-z][a-z0-9+.-]*):/i.exec(compact);
  if (!schemeMatch) {
    return compact.startsWith('//') ? null : trimmed;
  }
  const protocol = `${schemeMatch[1].toLowerCase()}:`;
  return ALLOWED_PROTOCOLS.has(protocol) ? trimmed : null;
}

/**
 * 快速判断纯文本是否包含明显的 GFM Markdown 语法。
 */
export function hasMarkdownSyntax(/** @type {any} */ text) {
  const src = String(text ?? '').replace(/\r\n?/g, '\n');
  if (!src.trim()) return false;
  if (/^(?:#{1,6}[ \t]+\S| {0,3}(?:[-*_][ \t]*){3,}$|>[ \t]?\S|`{3}|~{3})/m.test(src)) return true;
  if (/^[ \t]*(?:[-*+][ \t]+(?:\[[ xX]\][ \t]+)?|\d+\.[ \t]+)\S/m.test(src)) return true;
  if (/^\|.+\|\n\|[ \t:|-]+\|/m.test(src)) return true;
  if (/(?:\*\*[^*\s][^*]*\*\*|__[^_\s][^_]*__|~~[^~\s][^~]*~~|`[^`\n]+`|\[[^\]\n]+\]\([^)\s]+\))/.test(src)) return true;
  if (/(?:^|[^\w*])\*[^*\s](?:[^*\n]*[^*\s])?\*(?:$|[^\w*])/.test(src)) return true;
  return false;
}

/**
 * 判断剪贴板 HTML 是否为真正有语义的富文本（避开代码编辑器仅用 colored span 包装的 Markdown 源码）。
 */
export function looksLikeRichHtml(/** @type {any} */ html, plainText = '') {
  const raw = String(html ?? '');
  if (!raw.trim()) return false;
  const cleaned = raw
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<(script|style|head|title|meta|link)\b[\s\S]*?(?:<\/\1>|\/?>)/gi, '');
  if (hasMarkdownSyntax(plainText)) {
    return STRONG_SEMANTIC_TAGS.test(cleaned);
  }
  return RICH_SEMANTIC_TAGS.test(cleaned) || INLINE_STYLE_RICH.test(cleaned);
}

/**
 * 从剪贴板 text/html 与 text/plain 中选择最保真的文本结果（优先保留编辑器复制的 Markdown 源码）。
 */
export function resolveClipboardText(/** @type {any} */ clipboardData) {
  if (!clipboardData) return null;
  const html = typeof clipboardData.getData === 'function' ? (clipboardData.getData('text/html') ?? '') : '';
  const plain = typeof clipboardData.getData === 'function' ? (clipboardData.getData('text/plain') ?? '') : '';
  if (html && looksLikeRichHtml(html, plain)) {
    const converted = htmlToMarkdown(html);
    if (converted.trim().length > 0) return { text: converted, source: 'html' };
  }
  if (plain.length > 0) return { text: plain, source: 'plain' };
  if (html) {
    const converted = htmlToMarkdown(html);
    if (converted.trim().length > 0) return { text: converted, source: 'html' };
  }
  return null;
}

function parseHtmlToSimpleDom(/** @type {any} */ html) {
  const root = { nodeType: 1, tagName: 'BODY', attrs: {}, childNodes: [] };
  const stack = [root];
  const tokenRe = /<!--[\s\S]*?-->|<\/([a-zA-Z0-9-]+)\s*>|<([a-zA-Z0-9-]+)((?:\s+[^>"']*(?:"[^"]*"|'[^']*')?)*?)\s*(\/?)>|([^<]+)/g;
  let match;
  while ((match = tokenRe.exec(html))) {
    if (match[0].startsWith('<!--')) continue;
    if (match[1]) {
      const closeTag = match[1].toLowerCase();
      for (let idx = stack.length - 1; idx > 0; idx -= 1) {
        if (stack[idx].tagName.toLowerCase() === closeTag) {
          stack.length = idx;
          break;
        }
      }
      continue;
    }
    if (match[2]) {
      const tag = match[2].toLowerCase();
      const rawAttrs = match[3] || '';
      const selfClose = Boolean(match[4]) || VOID_TAGS.has(tag);
      const attrs = /** @type {Record<string, any>} */ ({});
      const attrRe = /([a-zA-Z0-9_:-]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
      let am;
      while ((am = attrRe.exec(rawAttrs))) {
        attrs[am[1].toLowerCase()] = decodeEntities(am[2] ?? am[3] ?? am[4] ?? '');
      }
      /** @type {any} */
      const node = {
        nodeType: 1,
        tagName: tag.toUpperCase(),
        attrs,
        childNodes: [],
        getAttribute(/** @type {any} */ name) { return Object.hasOwn(this.attrs, name) ? this.attrs[name] : null; },
      };
      if (tag === 'input' && Object.hasOwn(attrs, 'checked')) node.checked = true;
      /** @type {any} */ (stack.at(-1)).childNodes.push(node);
      if (!selfClose) {
        if (STRIP_TAGS.has(tag)) {
          const endRe = new RegExp(`</${tag}\\s*>`, 'gi');
          endRe.lastIndex = tokenRe.lastIndex;
          const endMatch = endRe.exec(html);
          if (endMatch) tokenRe.lastIndex = endMatch.index + endMatch[0].length;
        } else {
          stack.push(node);
        }
      }
      continue;
    }
    if (match[5]) {
      /** @type {any} */ (stack.at(-1)).childNodes.push({ nodeType: 3, nodeValue: decodeEntities(match[5]) });
    }
  }
  return root;
}

const getAttr = (/** @type {any} */ node, /** @type {any} */ name) => (!node || node.nodeType !== 1 ? '' : (typeof node.getAttribute === 'function' ? node.getAttribute(name) ?? '' : node.attrs?.[name] ?? ''));
const getTag = (/** @type {any} */ node) => (node?.nodeType === 1 ? String(node.tagName || '').toLowerCase() : '');

function wrapInlineMarker(/** @type {any} */ text, /** @type {any} */ marker) {
  if (!text) return '';
  const lead = text.match(/^\s*/)[0];
  const trail = text.match(/\s*$/)[0];
  const core = text.slice(lead.length, text.length - trail.length);
  return core ? `${lead}${marker}${core}${marker}${trail}` : text;
}

function wrapInlineCode(/** @type {any} */ text) {
  if (!text) return '';
  const maxRun = (text.match(/`+/g) ?? []).reduce((/** @type {any} */ max, /** @type {any} */ run) => Math.max(max, run.length), 0);
  const fence = '`'.repeat(maxRun + 1);
  const needsPad = text.startsWith('`') || text.endsWith('`') || (text.startsWith(' ') && text.endsWith(' '));
  return `${fence}${needsPad ? ' ' : ''}${text}${needsPad ? ' ' : ''}${fence}`;
}

function applyInlineStyleFormatting(/** @type {any} */ content, /** @type {any} */ style) {
  let out = content;
  if (!style || !out) return out;
  if (/font-weight\s*:\s*(?:bold|bolder|[6-9]00)/i.test(style)) out = wrapInlineMarker(out, '**');
  if (/font-style\s*:\s*italic/i.test(style)) out = wrapInlineMarker(out, '*');
  if (/text-decoration[^;"']*line-through/i.test(style)) out = wrapInlineMarker(out, '~~');
  return out;
}

/** @returns {any} */
function textContentOf(/** @type {any} */ node) {
  if (!node) return '';
  if (node.nodeType === 3) return String(node.nodeValue ?? '').replace(/\u00a0/g, ' ');
  if (node.nodeType !== 1) return '';
  const tag = getTag(node);
  if (STRIP_TAGS.has(tag)) return '';
  if (tag === 'br') return '\n';
  return [...(node.childNodes ?? [])].map(textContentOf).join('');
}

/** @returns {any} */
function serializeInline(/** @type {any} */ node) {
  if (!node) return '';
  if (node.nodeType === 3) return String(node.nodeValue ?? '').replace(/\u00a0/g, ' ');
  if (node.nodeType !== 1) return '';
  const tag = getTag(node);
  if (STRIP_TAGS.has(tag) || tag === 'input') return '';
  if (tag === 'br') return '\n';
  if (tag === 'code') return wrapInlineCode(textContentOf(node));
  /** @type {any} */
  const inner = [...(node.childNodes ?? [])].map(serializeInline).join('');
  if (tag === 'strong' || tag === 'b') return wrapInlineMarker(inner, '**');
  if (tag === 'em' || tag === 'i') return wrapInlineMarker(inner, '*');
  if (tag === 'del' || tag === 's' || tag === 'strike') return wrapInlineMarker(inner, '~~');
  if (tag === 'a') {
    const href = sanitizeSafeUrl(getAttr(node, 'href'));
    const label = inner.trim();
    return href ? `[${label || href}](${href})` : inner;
  }
  if (tag === 'span' || tag === 'font' || tag === 'mark') {
    return applyInlineStyleFormatting(inner, getAttr(node, 'style'));
  }
  return inner;
}

function isEmptyBreakOnly(/** @type {any} */ node) {
  const kids = [...(node.childNodes ?? [])].filter((/** @type {any} */ kid) => !(kid.nodeType === 3 && !kid.nodeValue?.trim()));
  return kids.length === 0 || (kids.length === 1 && getTag(kids[0]) === 'br');
}

/** @returns {any} */
function serializeList(/** @type {any} */ listNode, depth = 0) {
  const ordered = getTag(listNode) === 'ol';
  const startRaw = Number.parseInt(getAttr(listNode, 'start'), 10);
  let counter = Number.isFinite(startRaw) && startRaw > 0 ? startRaw : 1;
  const indent = '  '.repeat(depth);
  const lines = [];

  for (const child of listNode.childNodes ?? []) {
    if (getTag(child) !== 'li') continue;
    let taskChecked = null;
    const dataTask = getAttr(child, 'data-task');
    const firstEl = [...(child.childNodes ?? [])].find((/** @type {any} */ n) => n.nodeType === 1);
    if (firstEl && getTag(firstEl) === 'input' && (getAttr(firstEl, 'type') || '').toLowerCase() === 'checkbox') {
      if (typeof firstEl.checked === 'boolean' && !firstEl.attrs) {
        taskChecked = firstEl.checked;
      } else {
        taskChecked = Boolean(
          firstEl.checked ||
          (firstEl.attrs && Object.hasOwn(firstEl.attrs, 'checked')) ||
          getAttr(child, 'data-checked') === 'true',
        );
      }
    } else if (dataTask === 'true') {
      taskChecked = getAttr(child, 'data-checked') === 'true';
    }

    const prefix = ordered
      ? `${counter++}. `
      : (taskChecked !== null ? `- [${taskChecked ? 'x' : ' '}] ` : '- ');

    const inlineParts = [];
    const subLines = [];
    for (const part of child.childNodes ?? []) {
      const pTag = getTag(part);
      if (pTag === 'ul' || pTag === 'ol') {
        subLines.push(serializeList(part, depth + 1));
      } else if (pTag === 'p' || pTag === 'div') {
        const text = [...(part.childNodes ?? [])].map(serializeInline).join('').replace(/\n+$/g, '');
        if (text) inlineParts.push(text);
      } else {
        inlineParts.push(serializeInline(part));
      }
    }
    const lineText = inlineParts.join('').replace(/\n{2,}/g, '\n').trim();
    lines.push(`${indent}${prefix}${lineText}`);
    lines.push(...subLines.filter(Boolean));
  }
  return lines.join('\n');
}

function serializeTable(/** @type {any} */ tableNode) {
  /** @type {any[]} */
  const rows = [];
  /** @type {any[]} */
  const aligns = [];
  const collectRows = (/** @type {any} */ container) => {
    for (const child of container.childNodes ?? []) {
      const tag = getTag(child);
      if (tag === 'tr') rows.push(child);
      else if (tag === 'thead' || tag === 'tbody' || tag === 'tfoot') collectRows(child);
    }
  };
  collectRows(tableNode);
  if (!rows.length) return '';

  const matrix = rows.map((/** @type {any} */ tr, /** @type {any} */ rIdx) => {
    const cells = [...(tr.childNodes ?? [])].filter((/** @type {any} */ n) => getTag(n) === 'th' || getTag(n) === 'td');
    if (rIdx === 0) {
      cells.forEach((/** @type {any} */ cell, /** @type {any} */ col) => {
        const m = /text-align\s*:\s*(left|center|right)/i.exec(getAttr(cell, 'style'));
        aligns[col] = (m?.[1] || getAttr(cell, 'align') || '').toLowerCase() || null;
      });
    }
    return cells.map((/** @type {any} */ cell) => [...(cell.childNodes ?? [])].map(serializeInline).join('').replace(/\n+/g, ' ').replace(/\|/g, '\\|').trim());
  });
  const colCount = Math.max(...matrix.map((/** @type {any} */ r) => r.length), 1);
  const padRow = (/** @type {any} */ r) => `| ${Array.from({ length: colCount }, (/** @type {any} */ _, /** @type {any} */ c) => r[c] ?? '').join(' | ')} |`;
  const sep = `| ${Array.from({ length: colCount }, (/** @type {any} */ _, /** @type {any} */ c) => (
    aligns[c] === 'center' ? ':---:' : aligns[c] === 'right' ? '---:' : aligns[c] === 'left' ? ':---' : '---'
  )).join(' | ')} |`;
  return [padRow(matrix[0]), sep, ...matrix.slice(1).map(padRow)].join('\n');
}

/** @returns {any} */
function serializeContainer(/** @type {any} */ container) {
  const blocks = [];
  /** @type {any[]} */
  let inlineBuf = [];
  const flushInline = () => {
    if (!inlineBuf.length) return;
    const raw = inlineBuf.join('').replace(/\r\n?/g, '\n');
    inlineBuf = [];
    const cleaned = raw.replace(/^\n+|\n+$/g, '');
    if (cleaned.length > 0) blocks.push({ text: cleaned, kind: 'inline' });
  };

  for (const child of container.childNodes ?? []) {
    if (child.nodeType === 3) {
      inlineBuf.push(String(child.nodeValue ?? '').replace(/\u00a0/g, ' '));
      continue;
    }
    if (child.nodeType !== 1) continue;
    const tag = getTag(child);
    if (STRIP_TAGS.has(tag)) continue;

    if (!BLOCK_TAGS.has(tag)) {
      inlineBuf.push(serializeInline(child));
      continue;
    }

    flushInline();
    if (/^h[1-6]$/.test(tag)) {
      const level = Number.parseInt(tag[1], 10);
      const text = [...(child.childNodes ?? [])].map(serializeInline).join('').replace(/\n+/g, ' ').trim();
      if (text) blocks.push({ text: `${'#'.repeat(level)} ${text}`, kind: 'heading' });
    } else if (tag === 'hr') {
      blocks.push({ text: '---', kind: 'hr' });
    } else if (tag === 'pre') {
      const codeEl = [...(child.childNodes ?? [])].find((/** @type {any} */ n) => getTag(n) === 'code') ?? child;
      const lang = getAttr(codeEl, 'data-lang')
        || getAttr(child, 'data-lang')
        || (/language-([a-z0-9_+-]+)/i.exec(getAttr(codeEl, 'class'))?.[1] ?? '');
      const code = textContentOf(codeEl).replace(/\n$/, '');
      const fence = code.includes('```') ? '````' : '```';
      blocks.push({ text: `${fence}${lang}\n${code}\n${fence}`, kind: 'code' });
    } else if (tag === 'blockquote') {
      /** @type {any} */
      const inner = serializeContainer(child);
      blocks.push({ text: inner.split('\n').map((/** @type {any} */ line) => (line ? `> ${line}` : '>')).join('\n'), kind: 'quote' });
    } else if (tag === 'ul' || tag === 'ol') {
      const listMd = serializeList(child, 0);
      if (listMd) blocks.push({ text: listMd, kind: 'list' });
    } else if (tag === 'table') {
      const tableMd = serializeTable(child);
      if (tableMd) blocks.push({ text: tableMd, kind: 'table' });
    } else {
      const hasBlockKids = [...(child.childNodes ?? [])].some((/** @type {any} */ kid) => BLOCK_TAGS.has(getTag(kid)));
      if (hasBlockKids) {
        /** @type {any} */
        const nested = serializeContainer(child);
        if (nested) blocks.push({ text: nested, kind: tag });
      } else if (isEmptyBreakOnly(child)) {
        blocks.push({ text: '', kind: 'blank' });
      } else {
        const text = [...(child.childNodes ?? [])].map(serializeInline).join('');
        blocks.push({ text: text.replace(/\n$/, ''), kind: tag });
      }
    }
  }
  flushInline();

  if (!blocks.length) return '';
  /** @type {any} */
  let out = blocks[0].text;
  for (let idx = 1; idx < blocks.length; idx += 1) {
    const prev = blocks[idx - 1];
    const curr = blocks[idx];
    if (curr.kind === 'blank') out += prev.kind === 'blank' ? '\n' : '\n\n';
    else if (prev.kind === 'blank') out += `\n${curr.text}`;
    else if ((prev.kind === 'div' || prev.kind === 'inline') && curr.kind === 'div') out += `\n${curr.text}`;
    else out += `\n\n${curr.text}`;
  }
  return out.replace(/\r\n?/g, '\n');
}

/**
 * 将 HTML 字符串（经 DOMParser 或纯 JS 解析兜底）或 DOM 元素安全序列化为干净标准 Markdown。
 */
export function htmlToMarkdown(/** @type {any} */ input) {
  if (!input) return '';
  if (typeof input === 'string') {
    const body = typeof DOMParser !== 'undefined'
      ? new DOMParser().parseFromString(input, 'text/html').body
      : parseHtmlToSimpleDom(input);
    return serializeContainer(body);
  }
  return serializeContainer(input);
}
