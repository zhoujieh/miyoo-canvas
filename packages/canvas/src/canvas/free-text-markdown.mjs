// @ts-check
// 自由文本 Markdown 渲染、安全净化与 HTML/DOM 双向序列化统一入口（零外部依赖）。
import { sanitizeSafeUrl } from './free-text-html.mjs';

export {
  hasMarkdownSyntax,
  htmlToMarkdown,
  looksLikeRichHtml,
  resolveClipboardText,
  sanitizeSafeUrl,
} from './free-text-html.mjs';

/** @type {Record<string, string>} */
const HTML_ESCAPE_MAP = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
const escapeHtml = (/** @type {any} */ value) => String(value ?? '').replace(/[&<>"']/g, (/** @type {any} */ ch) => HTML_ESCAPE_MAP[ch]);

/**
 * 行首快捷 Markdown 触发匹配（编辑器内按空格触发无感格式转换）。
 */
export function matchMarkdownShortcut(/** @type {any} */ prefix) {
  const text = String(prefix ?? '');
  const heading = /^(#{1,6})$/.exec(text);
  if (heading) return { kind: 'heading', level: heading[1].length };
  if (/^[-*+]$/.test(text)) return { kind: 'bullet' };
  if (/^\d+\.$/.test(text)) return { kind: 'ordered' };
  if (text === '>') return { kind: 'blockquote' };
  const task = /^\[([ xX]?)\]$/.exec(text);
  if (task) return { kind: 'task', checked: task[1].toLowerCase() === 'x' };
  return null;
}

// ---------- Inline Markdown Parser ----------

const isWordChar = (/** @type {any} */ ch) => Boolean(ch && /[a-zA-Z0-9_]/.test(ch));

function findClosingDelimiter(/** @type {any} */ src, /** @type {any} */ start, /** @type {any} */ delim, requireWordBoundary = false) {
  let idx = start;
  while (idx <= src.length - delim.length) {
    if (src[idx] === '\\') { idx += 2; continue; }
    if (src.startsWith(delim, idx)) {
      const prev = src[idx - 1];
      const next = src[idx + delim.length];
      if (prev && !/\s/.test(prev) && (!requireWordBoundary || !isWordChar(next))) return idx;
    }
    idx += 1;
  }
  return -1;
}

function findMatchingPair(/** @type {any} */ src, /** @type {any} */ start, /** @type {any} */ openCh, /** @type {any} */ closeCh) {
  let depth = 0;
  for (let i = start; i < src.length; i += 1) {
    if (src[i] === '\\') { i += 1; continue; }
    if (src[i] === openCh) depth += 1;
    else if (src[i] === closeCh && --depth === 0) return i;
  }
  return -1;
}

/** @returns {any} */
export function parseInline(/** @type {any} */ text) {
  const src = String(text ?? '');
  const tokens = [];
  let buf = '';
  const flush = () => { if (buf) { tokens.push({ type: 'text', text: buf }); buf = ''; } };

  let i = 0;
  while (i < src.length) {
    const ch = src[i];
    if (ch === '\\' && i + 1 < src.length && /[\\`*_{}[\]()#+\-.!~|>]/.test(src[i + 1])) {
      buf += src[i + 1];
      i += 2;
      continue;
    }
    if (ch === '`') {
      const tickMatch = /^`+/.exec(src.slice(i));
      const ticks = tickMatch ? tickMatch[0] : '`';
      const close = src.indexOf(ticks, i + ticks.length);
      if (close !== -1) {
        flush();
        let code = src.slice(i + ticks.length, close);
        if (code.length >= 2 && code.startsWith(' ') && code.endsWith(' ') && code.trim().length > 0) code = code.slice(1, -1);
        tokens.push({ type: 'code', text: code });
        i = close + ticks.length;
        continue;
      }
    }
    if (ch === '[') {
      const closeBracket = findMatchingPair(src, i, '[', ']');
      if (closeBracket !== -1 && src[closeBracket + 1] === '(') {
        const closeParen = findMatchingPair(src, closeBracket + 1, '(', ')');
        if (closeParen !== -1) {
          const safeHref = sanitizeSafeUrl(src.slice(closeBracket + 2, closeParen).trim());
          flush();
          if (safeHref) {
            tokens.push({ type: 'link', href: safeHref, children: parseInline(src.slice(i + 1, closeBracket)) });
          } else {
            tokens.push({ type: 'text', text: src.slice(i, closeParen + 1) });
          }
          i = closeParen + 1;
          continue;
        }
      }
    }
    if (src.startsWith('~~', i) && src[i + 2] && !/\s/.test(src[i + 2])) {
      const close = findClosingDelimiter(src, i + 2, '~~');
      if (close !== -1) { flush(); tokens.push({ type: 'del', children: parseInline(src.slice(i + 2, close)) }); i = close + 2; continue; }
    }
    if ((src.startsWith('***', i) || src.startsWith('___', i)) && src[i + 3] && !/\s/.test(src[i + 3])) {
      const delim = src.slice(i, i + 3);
      const isUnder = delim[0] === '_';
      if (!isUnder || !isWordChar(src[i - 1])) {
        const close = findClosingDelimiter(src, i + 3, delim, isUnder);
        if (close !== -1) {
          flush();
          tokens.push({ type: 'strong', children: [{ type: 'em', children: parseInline(src.slice(i + 3, close)) }] });
          i = close + 3;
          continue;
        }
      }
    }
    if ((src.startsWith('**', i) || src.startsWith('__', i)) && src[i + 2] && !/\s/.test(src[i + 2])) {
      const delim = src.slice(i, i + 2);
      const isUnder = delim[0] === '_';
      if (!isUnder || !isWordChar(src[i - 1])) {
        const close = findClosingDelimiter(src, i + 2, delim, isUnder);
        if (close !== -1) { flush(); tokens.push({ type: 'strong', children: parseInline(src.slice(i + 2, close)) }); i = close + 2; continue; }
      }
    }
    if ((ch === '*' || ch === '_') && src[i + 1] && !/\s/.test(src[i + 1]) && src[i + 1] !== ch) {
      const isUnder = ch === '_';
      if (!isUnder || !isWordChar(src[i - 1])) {
        const close = findClosingDelimiter(src, i + 1, ch, isUnder);
        if (close !== -1) { flush(); tokens.push({ type: 'em', children: parseInline(src.slice(i + 1, close)) }); i = close + 1; continue; }
      }
    }
    buf += ch;
    i += 1;
  }
  flush();
  return tokens;
}

// ---------- Block Markdown Parser ----------

const listLineRe = /^( *)([-*+]|\d+\.)[ \t]+(.*)$/;
const fenceRe = /^ {0,3}(`{3,}|~{3,})[ \t]*([^\s`~]*)[ \t]*$/;
const headingRe = /^ {0,3}(#{1,6})[ \t]+(.*)$/;
const hrRe = /^ {0,3}(?:(\*[ \t]*){3,}|(-[ \t]*){3,}|(_[ \t]*){3,})$/;
const quoteRe = /^ {0,3}> ?(.*)$/;

function splitTableRow(/** @type {any} */ line) {
  let trimmed = line.trim();
  if (trimmed.startsWith('|')) trimmed = trimmed.slice(1);
  if (trimmed.endsWith('|') && !trimmed.endsWith('\\|')) trimmed = trimmed.slice(0, -1);
  const cells = [];
  let current = '';
  for (let i = 0; i < trimmed.length; i += 1) {
    if (trimmed[i] === '\\' && trimmed[i + 1] === '|') { current += '|'; i += 1; }
    else if (trimmed[i] === '|') { cells.push(current.trim()); current = ''; }
    else current += trimmed[i];
  }
  cells.push(current.trim());
  return cells;
}

function parseTableAlign(/** @type {any} */ line) {
  if (!line || (!line.includes('|') && !line.includes('-'))) return null;
  const cells = splitTableRow(line);
  if (!cells.length) return null;
  const aligns = [];
  for (const cell of cells) {
    if (!/^:?-{1,}:?$/.test(cell)) return null;
    aligns.push(cell.startsWith(':') && cell.endsWith(':') ? 'center' : cell.endsWith(':') ? 'right' : cell.startsWith(':') ? 'left' : null);
  }
  return aligns;
}

function isBlockStart(/** @type {any} */ lines, /** @type {any} */ idx) {
  const line = lines[idx];
  return fenceRe.test(line) || headingRe.test(line) || hrRe.test(line) || quoteRe.test(line) ||
    listLineRe.test(line) || (idx + 1 < lines.length && line.includes('|') && Boolean(parseTableAlign(lines[idx + 1])));
}

function parseList(/** @type {any} */ lines, /** @type {any} */ startIdx) {
  const firstMatch = /** @type {RegExpExecArray} */ (listLineRe.exec(lines[startIdx]));
  const baseIndent = firstMatch[1].length;
  const ordered = /\d+\./.test(firstMatch[2]);
  const startNum = ordered ? Number.parseInt(firstMatch[2], 10) : 1;
  /** @type {any[]} */
  const items = [];
  let idx = startIdx;

  while (idx < lines.length) {
    const line = lines[idx];
    if (!line.trim()) {
      const next = lines[idx + 1];
      const nextMatch = next ? listLineRe.exec(next) : null;
      if (nextMatch && nextMatch[1].length >= baseIndent) { idx += 1; continue; }
      break;
    }
    const match = listLineRe.exec(line);
    if (!match) break;
    const indent = match[1].length;
    if (indent < baseIndent) break;
    if (indent > baseIndent) {
      if (!items.length) break;
      const sub = parseList(lines, idx);
      items.at(-1).sublists.push(sub.block);
      idx = sub.nextIdx;
      continue;
    }
    if (/\d+\./.test(match[2]) !== ordered) break;

    let rawContent = match[3];
    let checked = null;
    const taskMatch = /^\[([ xX])\][ \t]+(.*)$/.exec(rawContent);
    if (taskMatch) { checked = taskMatch[1].toLowerCase() === 'x'; rawContent = taskMatch[2]; }
    items.push({ checked, children: parseInline(rawContent), sublists: [] });
    idx += 1;
  }

  return {
    block: { type: 'list', ordered, ...(ordered && startNum !== 1 ? { start: startNum } : {}), items },
    nextIdx: idx,
  };
}

/**
 * 将标准 GFM Markdown 解析为安全的块级/行内 AST（所有原始 HTML 保持为纯文本，绝不注入）。
 */
/** @returns {any} */
export function parseMarkdownBlocks(/** @type {any} */ markdown) {
  const src = String(markdown ?? '').replace(/\r\n?/g, '\n');
  if (src === '') return [];
  const lines = src.split('\n');
  const blocks = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];
    if (!line.trim()) {
      let blanks = 0;
      while (i < lines.length && !lines[i].trim()) { blanks += 1; i += 1; }
      const count = blocks.length > 0 && i < lines.length ? Math.max(0, blanks - 1) : blanks;
      for (let k = 0; k < count; k += 1) blocks.push({ type: 'paragraph', lines: [[]] });
      continue;
    }
    const fenceMatch = fenceRe.exec(line);
    if (fenceMatch) {
      const marker = fenceMatch[1];
      const closeRe = new RegExp(`^ {0,3}${marker[0]}{${marker.length},}[ \\t]*$`);
      const codeLines = [];
      i += 1;
      while (i < lines.length) {
        if (closeRe.test(lines[i])) { i += 1; break; }
        codeLines.push(lines[i]);
        i += 1;
      }
      blocks.push({ type: 'code', lang: fenceMatch[2] || '', code: codeLines.join('\n') });
      continue;
    }
    const headingMatch = headingRe.exec(line);
    if (headingMatch) {
      blocks.push({ type: 'heading', level: headingMatch[1].length, children: parseInline(headingMatch[2].replace(/[ \t]+#+[ \t]*$/, '')) });
      i += 1;
      continue;
    }
    if (hrRe.test(line)) { blocks.push({ type: 'hr' }); i += 1; continue; }
    if (quoteRe.test(line)) {
      const quoteLines = [];
      while (i < lines.length && quoteRe.test(lines[i])) {
        const qm = quoteRe.exec(lines[i]);
        quoteLines.push(qm ? qm[1] : '');
        i += 1;
      }
      blocks.push({ type: 'blockquote', blocks: parseMarkdownBlocks(quoteLines.join('\n')) });
      continue;
    }
    if (i + 1 < lines.length && line.includes('|')) {
      const align = parseTableAlign(lines[i + 1]);
      if (align) {
        const headerCells = splitTableRow(line);
        const header = align.map((/** @type {any} */ _, /** @type {any} */ col) => parseInline(headerCells[col] ?? ''));
        i += 2;
        const rows = [];
        while (i < lines.length && lines[i].trim() && lines[i].includes('|')) {
          const rawCells = splitTableRow(lines[i]);
          rows.push(align.map((/** @type {any} */ _, /** @type {any} */ col) => parseInline(rawCells[col] ?? '')));
          i += 1;
        }
        blocks.push({ type: 'table', align, header, rows });
        continue;
      }
    }
    if (listLineRe.test(line)) {
      const parsed = parseList(lines, i);
      blocks.push(parsed.block);
      i = parsed.nextIdx;
      continue;
    }
    const paraLines = [];
    while (i < lines.length && lines[i].trim() && (paraLines.length === 0 || !isBlockStart(lines, i))) {
      paraLines.push(parseInline(lines[i].replace(/  $/, '')));
      i += 1;
    }
    blocks.push({ type: 'paragraph', lines: paraLines });
  }
  return blocks;
}

// ---------- Safe HTML / DOM / React Builders ----------

function inlineToSafeHtml(/** @type {any} */ tokens) {
  return tokens.map((/** @type {any} */ token) => {
    if (token.type === 'text') return escapeHtml(token.text);
    if (token.type === 'code') return `<code>${escapeHtml(token.text)}</code>`;
    if (token.type === 'strong' || token.type === 'em' || token.type === 'del') {
      return `<${token.type}>${inlineToSafeHtml(token.children)}</${token.type}>`;
    }
    if (token.type === 'link') {
      const href = sanitizeSafeUrl(token.href);
      const inner = inlineToSafeHtml(token.children);
      return href ? `<a href="${escapeHtml(href)}" rel="noopener noreferrer" target="_blank">${inner}</a>` : inner;
    }
    return '';
  }).join('');
}

function blocksToSafeHtml(/** @type {any} */ blocks) {
  return blocks.map((/** @type {any} */ block) => {
    if (block.type === 'heading') return `<h${block.level}>${inlineToSafeHtml(block.children)}</h${block.level}>`;
    if (block.type === 'paragraph') {
      if (block.lines.length === 1 && block.lines[0].length === 0) return '<p><br></p>';
      return `<p>${block.lines.map((/** @type {any} */ line) => (line.length ? inlineToSafeHtml(line) : '')).join('<br>')}</p>`;
    }
    if (block.type === 'hr') return '<hr>';
    if (block.type === 'code') {
      const langAttr = block.lang ? ` class="language-${escapeHtml(block.lang)}" data-lang="${escapeHtml(block.lang)}"` : '';
      return `<pre${block.lang ? ` data-lang="${escapeHtml(block.lang)}"` : ''}><code${langAttr}>${escapeHtml(block.code)}</code></pre>`;
    }
    if (block.type === 'blockquote') return `<blockquote>${blocksToSafeHtml(block.blocks)}</blockquote>`;
    if (block.type === 'list') {
      const tag = block.ordered ? 'ol' : 'ul';
      const startAttr = block.ordered && block.start > 1 ? ` start="${block.start}"` : '';
      const body = block.items.map((/** @type {any} */ item) => {
        const isTask = typeof item.checked === 'boolean';
        const liAttr = isTask ? ` data-task="true" data-checked="${item.checked ? 'true' : 'false'}"` : '';
        const box = isTask ? `<input type="checkbox" class="canvas-md-checkbox"${item.checked ? ' checked' : ''}>` : '';
        return `<li${liAttr}>${box}${inlineToSafeHtml(item.children)}${item.sublists.length ? blocksToSafeHtml(item.sublists) : ''}</li>`;
      }).join('');
      return `<${tag}${startAttr}>${body}</${tag}>`;
    }
    if (block.type === 'table') {
      const cellHtml = (/** @type {any} */ tag, /** @type {any} */ cell, /** @type {any} */ idx) => `<${tag}${block.align[idx] ? ` style="text-align:${block.align[idx]}"` : ''}>${inlineToSafeHtml(cell)}</${tag}>`;
      const ths = block.header.map((/** @type {any} */ c, /** @type {any} */ i) => cellHtml('th', c, i)).join('');
      const trs = block.rows.map((/** @type {any} */ row) => `<tr>${row.map((/** @type {any} */ c, /** @type {any} */ i) => cellHtml('td', c, i)).join('')}</tr>`).join('');
      return `<table><thead><tr>${ths}</tr></thead><tbody>${trs}</tbody></table>`;
    }
    return '';
  }).join('');
}

/**
 * 将 Markdown 安全转换为转义后的 HTML 字符串（零未转义标签注入）。
 */
export function markdownToSafeHtml(/** @type {any} */ markdown) {
  return blocksToSafeHtml(parseMarkdownBlocks(markdown));
}

function appendInlineDom(/** @type {any} */ parent, /** @type {any} */ tokens, /** @type {any} */ doc) {
  for (const token of tokens) {
    if (token.type === 'text') parent.appendChild(doc.createTextNode(token.text));
    else if (token.type === 'code') {
      const el = doc.createElement('code');
      el.appendChild(doc.createTextNode(token.text));
      parent.appendChild(el);
    } else if (token.type === 'strong' || token.type === 'em' || token.type === 'del') {
      const el = doc.createElement(token.type);
      appendInlineDom(el, token.children, doc);
      parent.appendChild(el);
    } else if (token.type === 'link') {
      const href = sanitizeSafeUrl(token.href);
      if (href) {
        const a = doc.createElement('a');
        a.setAttribute('href', href);
        a.setAttribute('rel', 'noopener noreferrer');
        a.setAttribute('target', '_blank');
        appendInlineDom(a, token.children, doc);
        parent.appendChild(a);
      } else {
        appendInlineDom(parent, token.children, doc);
      }
    }
  }
}

/**
 * 通过 createElement / createTextNode 安全地向 DOM 容器填充 Markdown 排版节点（零 innerHTML）。
 */
export function populateEditorDom(/** @type {any} */ container, /** @type {any} */ markdown, /** @type {any} */ doc = typeof document !== 'undefined' ? document : null) {
  if (!container || !doc) return;
  while (container.firstChild) container.removeChild(container.firstChild);
  const frag = createMarkdownFragment(markdown, doc);
  if (frag) container.appendChild(frag);
}

/**
 * 构建包含安全 Markdown 排版节点的 DocumentFragment（用于编辑态初始化与富文本粘贴插入）。
 */
export function createMarkdownFragment(/** @type {any} */ markdown, /** @type {any} */ doc = typeof document !== 'undefined' ? document : null) {
  if (!doc) return null;
  const frag = doc.createDocumentFragment();
  const appendBlocks = (/** @type {any} */ parent, /** @type {any} */ blocks) => {
    for (const block of blocks) {
      if (block.type === 'heading') {
        const el = doc.createElement(`h${block.level}`);
        appendInlineDom(el, block.children, doc);
        parent.appendChild(el);
      } else if (block.type === 'paragraph') {
        const p = doc.createElement('p');
        if (block.lines.length === 1 && block.lines[0].length === 0) p.appendChild(doc.createElement('br'));
        else block.lines.forEach((/** @type {any} */ line, /** @type {any} */ idx) => { if (idx > 0) p.appendChild(doc.createElement('br')); appendInlineDom(p, line, doc); });
        parent.appendChild(p);
      } else if (block.type === 'hr') {
        parent.appendChild(doc.createElement('hr'));
      } else if (block.type === 'code') {
        const pre = doc.createElement('pre');
        const code = doc.createElement('code');
        if (block.lang) { pre.setAttribute('data-lang', block.lang); code.setAttribute('data-lang', block.lang); code.className = `language-${block.lang}`; }
        code.appendChild(doc.createTextNode(block.code));
        pre.appendChild(code);
        parent.appendChild(pre);
      } else if (block.type === 'blockquote') {
        const bq = doc.createElement('blockquote');
        appendBlocks(bq, block.blocks);
        parent.appendChild(bq);
      } else if (block.type === 'list') {
        const list = doc.createElement(block.ordered ? 'ol' : 'ul');
        if (block.ordered && block.start > 1) list.setAttribute('start', String(block.start));
        for (const item of block.items) {
          const li = doc.createElement('li');
          if (typeof item.checked === 'boolean') {
            li.setAttribute('data-task', 'true');
            li.setAttribute('data-checked', item.checked ? 'true' : 'false');
            const input = doc.createElement('input');
            input.setAttribute('type', 'checkbox');
            input.className = 'canvas-md-checkbox';
            input.checked = item.checked;
            if (item.checked) input.setAttribute('checked', '');
            li.appendChild(input);
          }
          appendInlineDom(li, item.children, doc);
          if (item.sublists.length) appendBlocks(li, item.sublists);
          list.appendChild(li);
        }
        parent.appendChild(list);
      } else if (block.type === 'table') {
        const table = doc.createElement('table');
        const thead = doc.createElement('thead');
        const hrow = doc.createElement('tr');
        block.header.forEach((/** @type {any} */ cell, /** @type {any} */ idx) => {
          const th = doc.createElement('th');
          if (block.align[idx]) th.style.textAlign = block.align[idx];
          appendInlineDom(th, cell, doc);
          hrow.appendChild(th);
        });
        thead.appendChild(hrow);
        table.appendChild(thead);
        const tbody = doc.createElement('tbody');
        for (const row of block.rows) {
          const tr = doc.createElement('tr');
          row.forEach((/** @type {any} */ cell, /** @type {any} */ idx) => {
            const td = doc.createElement('td');
            if (block.align[idx]) td.style.textAlign = block.align[idx];
            appendInlineDom(td, cell, doc);
            tr.appendChild(td);
          });
          tbody.appendChild(tr);
        }
        table.appendChild(tbody);
        parent.appendChild(table);
      }
    }
  };
  appendBlocks(frag, parseMarkdownBlocks(markdown));
  return frag;
}

/**
 * 构建零 dangerouslySetInnerHTML 的 React 元素树（与编辑态 DOM 结构 100% 同构）。
 */
export function renderMarkdownReact(/** @type {any} */ markdown, /** @type {any} */ ReactLib) {
  const h = ReactLib.createElement;
  const renderInline = (/** @type {any} */ tokens, /** @type {any} */ prefix) => tokens.map((/** @type {any} */ token, /** @type {any} */ idx) => {
    const key = `${prefix}-${idx}`;
    if (token.type === 'text') return token.text;
    if (token.type === 'code') return h('code', { key }, token.text);
    if (token.type === 'strong' || token.type === 'em' || token.type === 'del') return h(token.type, { key }, renderInline(token.children, key));
    if (token.type === 'link') {
      const href = sanitizeSafeUrl(token.href);
      if (!href) return h(ReactLib.Fragment, { key }, renderInline(token.children, key));
      return h('a', { key, href, rel: 'noopener noreferrer', target: '_blank' }, renderInline(token.children, key));
    }
    return null;
  });

  const renderBlocks = (/** @type {any} */ blocks, /** @type {any} */ prefix) => blocks.map((/** @type {any} */ block, /** @type {any} */ idx) => {
    const key = `${prefix}-${idx}`;
    if (block.type === 'heading') return h(`h${block.level}`, { key }, renderInline(block.children, key));
    if (block.type === 'paragraph') {
      if (block.lines.length === 1 && block.lines[0].length === 0) return h('p', { key }, h('br'));
      /** @type {any[]} */
      const children = [];
      block.lines.forEach((/** @type {any} */ line, /** @type {any} */ lineIdx) => { if (lineIdx > 0) children.push(h('br', { key: `${key}-br-${lineIdx}` })); children.push(...renderInline(line, `${key}-l-${lineIdx}`)); });
      return h('p', { key }, children);
    }
    if (block.type === 'hr') return h('hr', { key });
    if (block.type === 'code') {
      return h('pre', { key, ...(block.lang ? { 'data-lang': block.lang } : {}) }, h('code', block.lang ? { className: `language-${block.lang}`, 'data-lang': block.lang } : null, block.code));
    }
    if (block.type === 'blockquote') return h('blockquote', { key }, renderBlocks(block.blocks, key));
    if (block.type === 'list') {
      const tag = block.ordered ? 'ol' : 'ul';
      const props = { key, ...(block.ordered && block.start > 1 ? { start: block.start } : {}) };
      return h(tag, props, block.items.map((/** @type {any} */ item, /** @type {any} */ itemIdx) => {
        const itemKey = `${key}-i-${itemIdx}`;
        const isTask = typeof item.checked === 'boolean';
        return h('li', { key: itemKey, ...(isTask ? { 'data-task': 'true', 'data-checked': String(item.checked) } : {}) }, [
          ...(isTask ? [h('input', { key: `${itemKey}-cb`, type: 'checkbox', className: 'canvas-md-checkbox', checked: item.checked, readOnly: true, tabIndex: -1 })] : []),
          ...renderInline(item.children, itemKey),
          ...(item.sublists.length ? renderBlocks(item.sublists, `${itemKey}-sub`) : []),
        ]);
      }));
    }
    if (block.type === 'table') {
      return h('table', { key }, [
        h('thead', { key: `${key}-thead` }, h('tr', null, block.header.map((/** @type {any} */ cell, /** @type {any} */ col) =>
          h('th', { key: `${key}-th-${col}`, ...(block.align[col] ? { style: { textAlign: block.align[col] } } : {}) }, renderInline(cell, `${key}-th-${col}`))))),
        h('tbody', { key: `${key}-tbody` }, block.rows.map((/** @type {any} */ row, /** @type {any} */ rIdx) =>
          h('tr', { key: `${key}-tr-${rIdx}` }, row.map((/** @type {any} */ cell, /** @type {any} */ col) =>
            h('td', { key: `${key}-td-${rIdx}-${col}`, ...(block.align[col] ? { style: { textAlign: block.align[col] } } : {}) }, renderInline(cell, `${key}-td-${rIdx}-${col}`)))))),
      ]);
    }
    return null;
  });

  return renderBlocks(parseMarkdownBlocks(markdown), 'md');
}
