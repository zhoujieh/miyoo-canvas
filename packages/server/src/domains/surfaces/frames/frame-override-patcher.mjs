// @ts-check
/**
 * HTML Frame 样式覆写与叶子文本原子补丁引擎：
 * - 强校验 nodeId、CSS 属性白名单与防注入值规则（违规抛 422）
 * - 维护 `<style id="miyoo-frame-overrides" data-miyoo-json="...">` 确定性 CSS 规则
 * - 支持纯文本叶子节点安全替换（强制 HTML 转义，拒绝含子标签的非叶子节点）
 * - per-frame 串行队列锁 + .tmp/rename 原子落盘，避免并发丢写
 */

import { readFile } from 'node:fs/promises';
import {
  atomicWriteFile,
  computeFrameEtag,
  createFrameStoreError,
  escapeHtml,
  matchesFrameEtag,
  resolveFrameHtmlPath,
  unescapeHtmlAttr,
} from './frame-html-store.mjs';

export const NODE_ID_RE = /^(?:root|n-[a-zA-Z0-9_-]{1,80})$/;

const MAX_OPS_PER_PATCH = 200;
const MAX_CSS_VALUE_LENGTH = 512;
const MAX_TEXT_LENGTH = 10000;

/** 与 StyleInspector 保持一致的安全 CSS 属性白名单（kebab-case）。 */
export const ALLOWED_CSS_PROPERTIES = Object.freeze(new Set([
  'left', 'top', 'right', 'bottom',
  'width', 'height', 'min-width', 'max-width', 'min-height', 'max-height',
  'margin', 'margin-top', 'margin-right', 'margin-bottom', 'margin-left',
  'padding', 'padding-top', 'padding-right', 'padding-bottom', 'padding-left',
  'gap', 'row-gap', 'column-gap',
  'display', 'flex-direction', 'justify-content', 'align-items', 'align-self',
  'flex-wrap', 'flex', 'flex-grow', 'flex-shrink',
  'position', 'overflow', 'z-index', 'box-sizing',
  'opacity', 'visibility', 'transform', 'box-shadow',
  'border-radius', 'border-top-left-radius', 'border-top-right-radius',
  'border-bottom-right-radius', 'border-bottom-left-radius',
  'font-family', 'font-size', 'font-weight', 'font-style',
  'line-height', 'letter-spacing', 'text-align', 'text-decoration',
  'text-transform', 'white-space', 'word-break',
  'color', 'background', 'background-color', 'fill', 'stroke',
  'border', 'border-color', 'border-width', 'border-style',
  'border-top', 'border-right', 'border-bottom', 'border-left',
  'outline', 'outline-offset',
]));

const FORBIDDEN_CSS_CHARS_RE = /[\x00-\x1f\x7f;{}\\]|\/\*|\*\/|<!--|-->|<\/style/i;
const FORBIDDEN_CSS_EXPR_RE = /(?:expression\s*\(|url\s*\(|javascript\s*:|vbscript\s*:|@import|@charset|behavior\s*:|-moz-binding)/i;
const OVERRIDE_STYLE_TAG_RE = /<style\b[^>]*\bid=["']miyoo-frame-overrides["'][^>]*>[\s\S]*?<\/style>/i;
const DATA_JSON_ATTR_RE = /\bdata-miyoo-json=(["'])([\s\S]*?)\1/i;

/** @type {Map<string, Promise<unknown>>} */
const frameLocks = new Map();

/**
 * 将 camelCase 或 kebab-case CSS 属性名归一化为小写 kebab-case。
 * @param {unknown} prop
 */
export function normalizeCssPropertyName(prop) {
  if (typeof prop !== 'string' || !prop.trim()) return '';
  const trimmed = prop.trim();
  if (/^[a-z0-9-]+$/.test(trimmed)) return trimmed;
  if (/^[a-zA-Z][a-zA-Z0-9]*$/.test(trimmed)) {
    return trimmed.replace(/[A-Z]/g, ch => `-${ch.toLowerCase()}`);
  }
  return '';
}

/**
 * 校验单条 CSS 属性值安全性；`null` 表示删除该属性覆写。
 * @param {string} prop
 * @param {unknown} value
 * @returns {string | null}
 */
export function validateCssValue(prop, value) {
  if (value === null) return null;
  if (typeof value !== 'string') {
    throw createFrameStoreError(422, 'CSS_VALUE_INVALID', `CSS 属性 ${prop} 的值必须为字符串或 null`);
  }
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > MAX_CSS_VALUE_LENGTH) {
    throw createFrameStoreError(422, 'CSS_VALUE_INVALID', `CSS 属性 ${prop} 的值长度不合法`);
  }
  if (FORBIDDEN_CSS_CHARS_RE.test(trimmed) || FORBIDDEN_CSS_EXPR_RE.test(trimmed)) {
    throw createFrameStoreError(422, 'CSS_INJECTION_BLOCKED', `CSS 属性 ${prop} 包含非法或危险内容`);
  }
  return trimmed;
}

/**
 * 校验并归一化单个 patch 操作。
 * @param {any} rawOp
 * @param {number} index
 */
function normalizePatchOp(rawOp, index) {
  if (!rawOp || typeof rawOp !== 'object' || Array.isArray(rawOp)) {
    throw createFrameStoreError(422, 'PATCH_OP_INVALID', `第 ${index} 项操作必须是对象`);
  }
  const nodeId = rawOp.nodeId;
  if (typeof nodeId !== 'string' || !NODE_ID_RE.test(nodeId)) {
    throw createFrameStoreError(422, 'NODE_ID_INVALID', `第 ${index} 项操作的 nodeId 格式无效`);
  }

  /** @type {Record<string, string | null> | undefined} */
  let styles;
  if (rawOp.styles !== undefined) {
    if (!rawOp.styles || typeof rawOp.styles !== 'object' || Array.isArray(rawOp.styles)) {
      throw createFrameStoreError(422, 'STYLES_INVALID', `节点 ${nodeId} 的 styles 必须是对象`);
    }
    styles = Object.create(null);
    for (const [rawProp, rawValue] of Object.entries(rawOp.styles)) {
      const prop = normalizeCssPropertyName(rawProp);
      if (!prop || !ALLOWED_CSS_PROPERTIES.has(prop)) {
        throw createFrameStoreError(422, 'CSS_PROPERTY_FORBIDDEN', `不支持或禁止修改的 CSS 属性：${rawProp}`);
      }
      /** @type {Record<string, string | null>} */ (styles)[prop] = validateCssValue(prop, rawValue);
    }
  }

  /** @type {string | undefined} */
  let text;
  if (rawOp.text !== undefined) {
    if (typeof rawOp.text !== 'string') {
      throw createFrameStoreError(422, 'TEXT_INVALID', `节点 ${nodeId} 的 text 必须是字符串`);
    }
    if (rawOp.text.length > MAX_TEXT_LENGTH) {
      throw createFrameStoreError(422, 'TEXT_TOO_LONG', `节点 ${nodeId} 的文本超过长度上限`);
    }
    text = rawOp.text;
  }

  if (styles === undefined && text === undefined) {
    throw createFrameStoreError(422, 'PATCH_OP_EMPTY', `节点 ${nodeId} 必须提供 styles 或 text`);
  }

  return { nodeId, styles, text };
}

/**
 * 从现有 HTML 中解析 `<style id="miyoo-frame-overrides" data-miyoo-json="...">` 的映射表。
 * @param {string} html
 * @returns {Record<string, Record<string, string>>}
 */
function parseExistingOverrides(html) {
  const tagMatch = OVERRIDE_STYLE_TAG_RE.exec(html);
  if (!tagMatch) return Object.create(null);
  const attrMatch = DATA_JSON_ATTR_RE.exec(tagMatch[0]);
  if (!attrMatch) return Object.create(null);
  try {
    const parsed = JSON.parse(unescapeHtmlAttr(attrMatch[2]));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return Object.create(null);
    /** @type {Record<string, Record<string, string>>} */
    const clean = Object.create(null);
    for (const [nodeId, rawStyles] of Object.entries(parsed)) {
      if (!NODE_ID_RE.test(nodeId) || !rawStyles || typeof rawStyles !== 'object' || Array.isArray(rawStyles)) continue;
      /** @type {Record<string, string>} */
      const nodeMap = Object.create(null);
      for (const [rawProp, rawVal] of Object.entries(rawStyles)) {
        const prop = normalizeCssPropertyName(rawProp);
        if (!prop || !ALLOWED_CSS_PROPERTIES.has(prop) || typeof rawVal !== 'string') continue;
        try {
          const valid = validateCssValue(prop, rawVal);
          if (valid !== null) nodeMap[prop] = valid;
        } catch { /* 忽略历史脏数据 */ }
      }
      if (Object.keys(nodeMap).length > 0) clean[nodeId] = nodeMap;
    }
    return clean;
  } catch {
    return Object.create(null);
  }
}

/**
 * 确定性序列化覆写样式表标签（按 nodeId 与属性名排序）。
 * @param {Record<string, Record<string, string>>} overrides
 */
function renderOverrideStyleTag(overrides) {
  /** @type {Record<string, Record<string, string>>} */
  const sortedObj = {};
  const cssLines = [];
  const nodeIds = Object.keys(overrides).sort();
  for (const nodeId of nodeIds) {
    const props = Object.keys(overrides[nodeId]).sort();
    if (!props.length) continue;
    /** @type {Record<string, string>} */
    const nodeProps = {};
    const declarations = [];
    for (const prop of props) {
      const val = overrides[nodeId][prop];
      nodeProps[prop] = val;
      declarations.push(`${prop}: ${val} !important;`);
    }
    sortedObj[nodeId] = nodeProps;
    cssLines.push(`[data-miyoo-node="${nodeId}"] { ${declarations.join(' ')} }`);
  }
  const encodedJson = escapeHtml(JSON.stringify(sortedObj));
  const cssBody = cssLines.length ? `\n${cssLines.join('\n')}\n` : '';
  return `<style id="miyoo-frame-overrides" data-miyoo-json="${encodedJson}">${cssBody}</style>`;
}

/** @param {string} value */
function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * 安全替换指定 `data-miyoo-node="<nodeId>"` 叶子元素的纯文本内容：
 * - 仅允许无子 HTML 标签的叶子元素
 * - 替换文本强制 HTML 实体转义防 XSS
 * @param {string} html
 * @param {string} nodeId
 * @param {string} nextText
 */
function replaceLeafNodeText(html, nodeId, nextText) {
  const escapedId = escapeRegExp(nodeId);
  const openTagRe = new RegExp(
    `<([a-zA-Z][a-zA-Z0-9-]*)\\b[^>]*\\bdata-miyoo-node=(["'])${escapedId}\\2[^>]*>`,
    'g',
  );
  const match = openTagRe.exec(html);
  if (!match) {
    throw createFrameStoreError(422, 'NODE_NOT_FOUND', `未找到目标节点：${nodeId}`);
  }
  const tagName = match[1];
  const openTag = match[0];
  if (openTag.endsWith('/>')) {
    throw createFrameStoreError(422, 'NON_LEAF_TEXT_NODE', `自闭合节点不支持文本替换：${nodeId}`);
  }
  const contentStart = match.index + openTag.length;
  const closeRe = new RegExp(`</${escapeRegExp(tagName)}\\s*>`, 'i');
  const tail = html.slice(contentStart);
  const closeMatch = closeRe.exec(tail);
  if (!closeMatch) {
    throw createFrameStoreError(422, 'NODE_MALFORMED', `节点闭合标签缺失：${nodeId}`);
  }
  const innerHtml = tail.slice(0, closeMatch.index);
  if (/<[a-zA-Z!/]/.test(innerHtml)) {
    throw createFrameStoreError(422, 'NON_LEAF_TEXT_NODE', `仅允许替换无子标签的叶子文本节点：${nodeId}`);
  }
  const safeText = escapeHtml(nextText);
  return html.slice(0, contentStart) + safeText + tail.slice(closeMatch.index);
}

/**
 * 将新的覆写 `<style>` 标签写回 HTML（替换已有或插入 `</head>` 前）。
 * @param {string} html
 * @param {string} styleTag
 */
function upsertOverrideStyleTag(html, styleTag) {
  if (OVERRIDE_STYLE_TAG_RE.test(html)) {
    return html.replace(OVERRIDE_STYLE_TAG_RE, () => styleTag);
  }
  if (/<\/head>/i.test(html)) {
    return html.replace(/<\/head>/i, match => `  ${styleTag}\n${match}`);
  }
  return `${styleTag}\n${html}`;
}

/**
 * 对同一 frame 文件路径串行排队执行回调，避免并发读-改-写丢属性。
 * @template T
 * @param {string} lockKey
 * @param {() => Promise<T>} task
 * @returns {Promise<T>}
 */
async function withFrameLock(lockKey, task) {
  const prev = frameLocks.get(lockKey) ?? Promise.resolve();
  /** @type {() => void} */
  let release = () => {};
  const gate = new Promise(resolve => { release = /** @type {() => void} */ (resolve); });
  const tail = prev.then(() => gate, () => gate);
  frameLocks.set(lockKey, tail);
  await prev;
  try {
    return await task();
  } finally {
    release();
    if (frameLocks.get(lockKey) === tail) {
      frameLocks.delete(lockKey);
    }
  }
}

/**
 * 原子覆写指定 Frame HTML 的节点样式与叶子纯文本（可选 If-Match / expectedEtag CAS 保护）。
 * @param {string} descDir
 * @param {string} frameId
 * @param {{ ops: Array<{ nodeId: string, styles?: Record<string, string | null>, text?: string }>, expectedEtag?: string | null }} payload
 * @param {{ expectedEtag?: string | null }} [options]
 * @returns {Promise<{ ok: true, frameId: string, etag: string }>}
 */
export async function patchFrameHtml(descDir, frameId, payload, options = {}) {
  if (!payload || typeof payload !== 'object' || !Array.isArray(payload.ops)) {
    throw createFrameStoreError(422, 'PATCH_OPS_INVALID', '请求体必须包含 ops 数组');
  }
  if (payload.ops.length === 0 || payload.ops.length > MAX_OPS_PER_PATCH) {
    throw createFrameStoreError(422, 'PATCH_OPS_RANGE', `ops 数量必须在 1 到 ${MAX_OPS_PER_PATCH} 之间`);
  }
  const expectedEtag = options?.expectedEtag ?? payload.expectedEtag ?? null;
  const normalizedOps = payload.ops.map((op, index) => normalizePatchOp(op, index));
  const resolved = await resolveFrameHtmlPath(descDir, frameId, { mustExist: true });

  return withFrameLock(resolved.filePath, async () => {
    let html = await readFile(resolved.filePath, 'utf8');
    const currentEtag = computeFrameEtag(html);
    if (typeof expectedEtag === 'string' && expectedEtag.trim() && !matchesFrameEtag(expectedEtag, currentEtag)) {
      throw Object.assign(
        createFrameStoreError(409, 'FRAME_ETAG_CONFLICT', 'Frame HTML 已被外部修改，请刷新后重试'),
        { currentEtag },
      );
    }
    const overrides = parseExistingOverrides(html);
    let stylesTouched = false;

    for (const op of normalizedOps) {
      if (op.styles) {
        stylesTouched = true;
        const current = overrides[op.nodeId] ?? Object.create(null);
        for (const [prop, val] of Object.entries(op.styles)) {
          if (val === null) {
            delete current[prop];
          } else {
            current[prop] = val;
          }
        }
        if (Object.keys(current).length > 0) {
          overrides[op.nodeId] = current;
        } else {
          delete overrides[op.nodeId];
        }
      }
      if (op.text !== undefined) {
        html = replaceLeafNodeText(html, op.nodeId, op.text);
      }
    }

    if (stylesTouched) {
      html = upsertOverrideStyleTag(html, renderOverrideStyleTag(overrides));
    }

    await atomicWriteFile(resolved.filePath, html);
    return {
      ok: true,
      frameId: resolved.frameId,
      etag: computeFrameEtag(html),
    };
  });
}
