// @ts-check
/**
 * 面向用户的直发退回文案归一化、内部 ID 剥离与气泡原话提取纯函数（零 DOM 依赖）。
 */

export const SYSTEM_RETURN_PREFIX_RE = /^(?:当前会话拒绝了本次请求|当前会话已重置|暂未确认会话是否收到消息|发送超时未响应|发送未完成|Agent\s*拒绝了本次直发消息|目标\s*Orca\s*会话上下文已被重置|无法确认该会话是否处理了本次消息|直发等待未成功完成|排队直发发送失败|通知未能发出，原修改单已保留)/;

export const SYSTEM_NOTICE_ERROR_RE = /(?:已退回|未能发出|发送失败|发送未完成|发送超时未响应|直发等待未成功|拒绝了本次直发|拒绝了本次请求|无法确认该会话|暂未确认会话是否收到|上下文已被重置|当前会话已重置)/;

const INTERNAL_ITEM_ID_RE = /^(?:prompt|comment|style|item|note):[a-zA-Z0-9_-]{4,}$/;
const LEADING_SCENE_TAG_RE = /^\[([a-zA-Z0-9._-]+)\]\s+/;
const TECH_SCENE_SLUG_RE = /^(?:page|board|scene)-[a-z0-9._-]+$|^[a-z0-9]+(?:-[a-z0-9]+)+$/i;

/**
 * 将存量已持久化的状态机黑话或新退回文案统一归一化为简洁大白话（原因 + 动作）。
 */
export function normalizeDirectErrorCopy(/** @type {any} */ raw, fallback = '发送超时未响应，已退回待发送，请换个会话重试') {
  const cleaned = String(raw ?? '').replace(/\s+/g, ' ').trim();
  if (!cleaned) return fallback;
  if (/^Agent\s*拒绝了本次直发消息/.test(cleaned)) {
    return '当前会话拒绝了本次请求，已退回待发送，请换个会话重试';
  }
  if (/^目标\s*Orca\s*会话上下文已被重置/.test(cleaned)) {
    return '当前会话已重置，已退回待发送，请重新选择会话重试';
  }
  if (/^无法确认该会话是否处理了本次消息/.test(cleaned)) {
    return '暂未确认会话是否收到消息，已退回待发送，请换个会话重试';
  }
  const waitWithReason = /^直发等待未成功完成（([^）]+)）/.exec(cleaned);
  if (waitWithReason?.[1]) {
    return `发送未完成（${waitWithReason[1].trim()}），已退回待发送，请换个会话重试`;
  }
  if (/^直发等待未成功完成/.test(cleaned)) {
    return '发送超时未响应，已退回待发送，请换个会话重试';
  }
  if (/^通知未能发出，原修改单已保留/.test(cleaned)) {
    return '发送未完成，已退回待发送，请换个会话重试';
  }
  return cleaned;
}

/**
 * 提取用户可见的条目原话，严禁回退露出 `prompt:<id>` 等内部 ID。
 */
export function resolveVisiblePromptText(/** @type {any} */ item, fallback = '（无文字内容）') {
  if (!item || typeof item !== 'object') return fallback;
  const candidates = [item.text, item.title, item.summary, item.note, item.elementText];
  for (const candidate of candidates) {
    const trimmed = typeof candidate === 'string' ? candidate.trim() : '';
    if (trimmed && !INTERNAL_ITEM_ID_RE.test(trimmed)) return trimmed;
  }
  return fallback;
}

/**
 * 展示层剥离历史持久化用户消息行首的内部画板 slug（如 `[page-index] `、`[board-xxx] `）。
 */
export function formatUserBubbleText(/** @type {any} */ raw, /** @type {any} */ { currentSceneId = null, sceneTitleById = null } = {}) {
  const text = typeof raw === 'string' ? raw : '';
  if (!text) return '';
  return text
    .split('\n')
    .map(line => {
      const match = LEADING_SCENE_TAG_RE.exec(line);
      if (!match) return line;
      const tag = match[1];
      const rest = line.slice(match[0].length);
      if (!rest) return line;
      if (currentSceneId && tag === currentSceneId) {
        return rest;
      }
      const mappedTitle = sceneTitleById instanceof Map
        ? sceneTitleById.get(tag)
        : (sceneTitleById && typeof sceneTitleById === 'object' ? sceneTitleById[tag] : null);
      if (typeof mappedTitle === 'string' && mappedTitle.trim() && mappedTitle.trim() !== tag && !TECH_SCENE_SLUG_RE.test(mappedTitle.trim())) {
        return `[${mappedTitle.trim()}] ${rest}`;
      }
      if (TECH_SCENE_SLUG_RE.test(tag)) {
        return rest;
      }
      return line;
    })
    .join('\n');
}
