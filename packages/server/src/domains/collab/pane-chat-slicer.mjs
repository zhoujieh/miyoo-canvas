// @ts-check
import { computeMessageCursor, extractSessionMessages, sliceIncrementalMessages } from '../storage/thread-store.mjs';

/**
 * 结合本次发送的 `promptText` / `displayText` 锚定 `user` 消息在会话流中的真实落盘位置，
 * 严格只切片该锚点之后的助手回复，防止 Bot Home Chat 忙于旧任务时旧输出串台。
 * 返回 `null` 表示当前窗口尚未找到本次用户消息锚点（区别于「找到了锚点但暂无回复」的 `[]`）。
 * @param {any[]} allMessages
 * @param {{ promptText?: string | null, displayText?: string | null, threadKey?: string | null, cursorBefore?: any }} opts
 * @returns {any[] | null}
 */
export function findSliceAfterUserPrompt(allMessages, { promptText = null, displayText = null, threadKey = null, cursorBefore = null } = {}) {
  if (!Array.isArray(allMessages) || !allMessages.length) return null;
  const isUserLike = (/** @type {any} */ msg) => {
    const role = String(msg?.role ?? '').toLowerCase();
    return role === 'user' || !role;
  };
  const fullNeedle = typeof promptText === 'string' ? promptText.trim() : '';
  if (fullNeedle) {
    for (let i = allMessages.length - 1; i >= 0; i -= 1) {
      const msg = allMessages[i];
      const text = String(msg?.text ?? '').trim();
      if (isUserLike(msg) && text && (text === fullNeedle || text.includes(fullNeedle))) {
        return allMessages.slice(i + 1);
      }
    }
  }
  const displayNeedle = typeof displayText === 'string' ? displayText.trim() : '';
  const headerMarker = typeof threadKey === 'string' && threadKey.trim()
    ? `[MiYoo 面板直连会话 · ${threadKey.trim()}]`
    : '';
  if (headerMarker && displayNeedle) {
    for (let i = allMessages.length - 1; i >= 0; i -= 1) {
      const msg = allMessages[i];
      const text = String(msg?.text ?? '').trim();
      if (isUserLike(msg) && text && text.includes(headerMarker) && text.includes(displayNeedle)) {
        return allMessages.slice(i + 1);
      }
    }
  }
  if (displayNeedle && cursorBefore) {
    const afterCursor = sliceIncrementalMessages(allMessages, cursorBefore);
    for (let i = afterCursor.length - 1; i >= 0; i -= 1) {
      const msg = afterCursor[i];
      const text = String(msg?.text ?? '').trim();
      if (isUserLike(msg) && text && (text === displayNeedle || text.includes(displayNeedle))) {
        return afterCursor.slice(i + 1);
      }
    }
  }
  return null;
}

/** @param {Record<string, any>} ctx @param {{ isFinal?: boolean }} [opts] */
export async function readPaneSessionDelta(ctx, { isFinal = false } = {}) {
  if (!ctx.sessionId || typeof ctx.adapter.readSession !== 'function') return null;
  const readRes = await ctx.adapter.readSession({ sessionId: ctx.sessionId, limit: 40 });
  if (!readRes?.ok) return null;
  const allMessages = extractSessionMessages(readRes.raw ?? readRes);
  const anchoredSlice = findSliceAfterUserPrompt(allMessages, {
    promptText: ctx.promptText ?? null,
    displayText: ctx.userMessage?.text ?? null,
    threadKey: ctx.threadKey ?? null,
    cursorBefore: ctx.cursorBefore ?? null,
  });
  if (anchoredSlice !== null) {
    ctx.promptAnchored = true;
    const cursorAfter = anchoredSlice.length ? computeMessageCursor(anchoredSlice) : null;
    const deltaMessages = ctx.anchoredCursor
      ? sliceIncrementalMessages(anchoredSlice, ctx.anchoredCursor)
      : anchoredSlice;
    return { turnMessages: anchoredSlice, deltaMessages, cursorAfter, anchored: true };
  }
  // 尚未看到本次 user 消息落盘时，流式观测阶段严禁回退切 cursorBefore（防旧任务输出串台）；
  // 仅在最终 waitForRequest 完成且会话确无用户消息锚点时才优雅降级。
  if (!isFinal) {
    return { turnMessages: null, deltaMessages: [], cursorAfter: null, anchored: false };
  }
  const fallbackMessages = ctx.cursorBefore ? sliceIncrementalMessages(allMessages, ctx.cursorBefore) : [];
  const cursorAfter = fallbackMessages.length ? computeMessageCursor(fallbackMessages) : null;
  return { turnMessages: fallbackMessages, deltaMessages: fallbackMessages, cursorAfter, anchored: false };
}
