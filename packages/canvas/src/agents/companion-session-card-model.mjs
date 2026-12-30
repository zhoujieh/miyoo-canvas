// @ts-check
import {
  SYSTEM_NOTICE_ERROR_RE,
  SYSTEM_RETURN_PREFIX_RE,
  normalizeDirectErrorCopy,
} from './direct-error-copy.mjs';
import { isAskVisibleForScene } from './companion-stream-store.mjs';

const EMPTY = /** @type {readonly any[]} */ (Object.freeze([]));
const NOISE_MESSAGE_KINDS = new Set(['tool', 'tool_call', 'tool_use', 'tool_result', 'system', 'thinking', 'reasoning', 'status']);
export const ERROR_TURN_STATUSES = new Set(['error', 'failed', 'returned', 'rejected', 'delivery_failed', 'cancelled', 'timeout']);
export const TERMINAL_TURN_STATUSES = new Set(['replied', 'done', ...ERROR_TURN_STATUSES]);

/**
 * 从 `turn.messages` 倒序取最新一条非噪音 `assistant` 消息的完整多行正文。
 * @param {any} turn
 * @returns {string}
 */
export function extractAssistantMessageText(turn) {
  const messages = Array.isArray(turn?.messages) ? turn.messages : EMPTY;
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const msg = messages[i];
    if (!msg || NOISE_MESSAGE_KINDS.has(msg.kind)) continue;
    if (msg.role && msg.role !== 'assistant') continue;
    if (typeof msg.text === 'string' && msg.text.trim()) return msg.text;
  }
  return '';
}

/**
 * @typedef {object} SessionCardUiState
 * @property {string} followUpText
 * @property {boolean} inputFocused
 * @property {boolean} composing
 * @property {boolean} sending
 * @property {boolean} composerPickerOpen
 * @property {string} composerPickerView
 * @property {any} pendingLaunchConfig
 * @property {any} localSelectedBot
 * @property {boolean} preferSessionTarget
 * @property {Set<string>} verifiedItemIds
 */

/**
 * @param {{ initialFollowUpText?: string }} [options]
 * @returns {SessionCardUiState}
 */
export function createSessionCardUiState(/** @type {any} */ { initialFollowUpText = '' } = {}) {
  return {
    followUpText: String(initialFollowUpText ?? ''),
    inputFocused: false,
    composing: false,
    sending: false,
    composerPickerOpen: false,
    composerPickerView: 'sessions',
    pendingLaunchConfig: null,
    localSelectedBot: null,
    preferSessionTarget: false,
    verifiedItemIds: new Set(),
  };
}

/**
 * @param {SessionCardUiState} state
 * @param {{ type: string, [key: string]: any }} action
 * @returns {SessionCardUiState}
 */
export function reduceSessionCardUi(state, action) {
  switch (action.type) {
    case 'SET_FOLLOW_UP_TEXT': {
      const next = typeof action.updater === 'function' ? action.updater(state.followUpText) : String(action.value ?? '');
      return next === state.followUpText ? state : { ...state, followUpText: next };
    }
    case 'SET_FIELD': {
      const key = /** @type {keyof SessionCardUiState} */ (action.key);
      const nextVal = typeof action.value === 'function' ? action.value(state[key]) : action.value;
      return Object.is(state[key], nextVal) ? state : { ...state, [key]: nextVal };
    }
    case 'MARK_VERIFIED': {
      if (!action.id || state.verifiedItemIds.has(action.id)) return state;
      const next = new Set(state.verifiedItemIds);
      next.add(action.id);
      return { ...state, verifiedItemIds: next };
    }
    case 'SET_PICKER_VIEW':
      return {
        ...state,
        composerPickerView: action.view,
        ...(action.view === 'sessions' ? { pendingLaunchConfig: null } : null),
        ...(action.open !== undefined ? { composerPickerOpen: Boolean(action.open) } : null),
      };
    case 'TOGGLE_PICKER': {
      const nextOpen = !state.composerPickerOpen;
      return {
        ...state,
        composerPickerOpen: nextOpen,
        ...(nextOpen && action.view ? { composerPickerView: action.view } : null),
      };
    }
    case 'SET_LAUNCH_SELECTION':
      return {
        ...state,
        preferSessionTarget: true,
        localSelectedBot: null,
        pendingLaunchConfig: action.config,
      };
    case 'SELECT_BOT':
      return {
        ...state,
        pendingLaunchConfig: null,
        preferSessionTarget: false,
        localSelectedBot: action.bot,
        composerPickerOpen: false,
      };
    case 'SELECT_SESSION':
      return {
        ...state,
        pendingLaunchConfig: null,
        preferSessionTarget: true,
        localSelectedBot: null,
        composerPickerOpen: false,
      };
    case 'LAUNCH_SUCCEEDED':
      return {
        ...state,
        ...(action.clearPending ? { pendingLaunchConfig: null } : null),
        preferSessionTarget: true,
        localSelectedBot: null,
        composerPickerOpen: false,
      };
    default:
      return state;
  }
}

/**
 * 解析单轮回复的语义形态与投递状态标记。
 * @param {any} turn
 * @param {any} [stream]
 */
export function resolveTurnPresentation(turn, /** @type {any} */ stream = null) {
  const isTurnTerminal = TERMINAL_TURN_STATUSES.has(turn?.status);
  const isStreaming = !isTurnTerminal && stream?.status === 'streaming';
  const assistantMsgText = extractAssistantMessageText(turn);
  const rawAssistantText = (isTurnTerminal
    ? (assistantMsgText || turn?.replyExcerpt || stream?.text)
    : (stream?.text || assistantMsgText || turn?.replyExcerpt)) || turn?.systemNotice || '';
  const hasErrorStatus = ERROR_TURN_STATUSES.has(turn?.status) || ERROR_TURN_STATUSES.has(stream?.status);
  const hasExplicitError = Boolean(turn?.errorMessage || turn?.errorReason);
  const hasSystemNoticeError = Boolean(turn?.systemNotice && SYSTEM_NOTICE_ERROR_RE.test(turn.systemNotice));
  const trimmedAssistant = rawAssistantText.trim();
  const hasReturnTemplatePrefix = Boolean(trimmedAssistant && SYSTEM_RETURN_PREFIX_RE.test(trimmedAssistant));
  const isError = !isStreaming && (hasErrorStatus || hasExplicitError || hasSystemNoticeError || hasReturnTemplatePrefix);
  const isSystemNotice = !isStreaming && !isError && Boolean(turn?.systemNotice && !stream?.text && !assistantMsgText && !turn?.replyExcerpt);
  const tone = isError ? 'error' : isSystemNotice ? 'system' : 'assistant';
  const status = isStreaming ? 'sending' : (isError || isSystemNotice ? undefined : (!isTurnTerminal && (turn?.status === 'running' || stream?.status === 'running') ? 'sending' : 'delivered'));
  const assistantText = isError
    ? normalizeDirectErrorCopy(rawAssistantText || turn?.errorMessage || '')
    : rawAssistantText;
  return { assistantText, isStreaming, isError, isSystemNotice, tone, status, errorBadge: null };
}

/**
 * @param {any} turn
 * @param {any} stream
 */
export function extractToolCalls(turn, stream) {
  const calls = [];
  const rawMessages = Array.isArray(turn?.messages) ? turn.messages : EMPTY;
  for (let i = 0; i < rawMessages.length; i += 1) {
    const msg = rawMessages[i];
    if (!msg || !['tool', 'tool_call', 'tool_use'].includes(msg.kind)) continue;
    calls.push({
      key: msg.id || `tool-${i}`,
      name: msg.name || msg.toolName || '执行工具',
      status: msg.status === 'error' ? 'error' : (msg.status === 'running' ? 'running' : 'complete'),
      target: msg.text ? msg.text.slice(0, 60) : undefined,
    });
  }
  if (stream?.progress && stream.status === 'streaming') {
    calls.push({
      key: `stream-progress-${turn?.turnId ?? 'live'}`,
      name: stream.progress,
      status: 'running',
    });
  }
  const isTerminal = TERMINAL_TURN_STATUSES.has(turn?.status);
  const isWaitingForFirstChunk = !isTerminal
    && (turn?.status === 'running' || stream?.status === 'running' || stream?.status === 'streaming')
    && calls.length === 0
    && !(stream?.text || extractAssistantMessageText(turn) || turn?.replyExcerpt || turn?.systemNotice);
  if (isWaitingForFirstChunk) {
    calls.push({
      key: `pending-reply-${turn?.turnId ?? 'live'}`,
      name: stream?.progress || '正在等待回复…',
      status: 'running',
    });
  }
  return calls;
}

/**
 * @param {any[]} changeItems
 * @param {Set<string>} verifiedItemIds
 */
export function groupItemsByTurnId(changeItems, verifiedItemIds) {
  const map = new Map();
  for (const item of changeItems ?? EMPTY) {
    if (!item?.turnId) continue;
    if (item.status === 'verified' || verifiedItemIds.has(item.id)) continue;
    const list = map.get(item.turnId) ?? [];
    list.push(item);
    map.set(item.turnId, list);
  }
  return map;
}

/**
 * @param {any[]} focusItems
 * @param {string | null} focusTurnId
 * @param {any[]} turns
 * @param {Set<string>} verifiedItemIds
 */
export function resolveFallbackFocusItems(focusItems, focusTurnId, turns, verifiedItemIds) {
  if (focusTurnId && turns.some(t => t.turnId === focusTurnId)) return EMPTY;
  return Array.isArray(focusItems)
    ? focusItems.filter(item => item && item.status !== 'verified' && !verifiedItemIds.has(item.id))
    : EMPTY;
}

/**
 * @param {{ askQueue: any[], focusTurnId: string | null, sceneId: string, sceneBoardIds: readonly string[], agentId: string | null, sceneTurnIds: Set<string> }} params
 */
export function resolveCardVisibleAsks(/** @type {any} */ { askQueue, focusTurnId, sceneId, sceneBoardIds, agentId, sceneTurnIds }) {
  return askQueue.filter((/** @type {any} */ ask) => {
    if (!ask) return false;
    if (ask.status !== 'pending' && ask.status !== 'answered') return false;
    if (focusTurnId && ask.turnId && ask.turnId !== focusTurnId) return false;
    return isAskVisibleForScene(ask, {
      sceneId,
      sceneBoardIds,
      agentId,
      focusTurnId,
      sceneTurnIds,
    });
  });
}

/**
 * @param {{ styleDiffs?: any[], styleSummary?: any }} params
 */
export function resolveCardStyleContext(/** @type {any} */ { styleDiffs, styleSummary }) {
  const normalizedStyleDiffs = Array.isArray(styleDiffs) ? styleDiffs.filter(Boolean) : EMPTY;
  const hasStyleDiffs = normalizedStyleDiffs.length > 0;
  const hasStyleSummaryOnly = !hasStyleDiffs && Boolean(styleSummary);
  return { normalizedStyleDiffs, hasStyleContext: hasStyleDiffs || hasStyleSummaryOnly };
}

const SCROLL_KIND_RANK = Object.freeze({
  bottom: 0,
  turn: 1,
  'change-row': 2,
  'verify-row': 3,
});

export function getFocusScrollKindRank(/** @type {string | null | undefined} */ kind) {
  return (kind && Object.hasOwn(SCROLL_KIND_RANK, kind)) ? SCROLL_KIND_RANK[/** @type {keyof typeof SCROLL_KIND_RANK} */ (kind)] : -1;
}

function escapeSelectorAttr(/** @type {any} */ value) {
  const str = String(value ?? '');
  if (typeof CSS !== 'undefined' && typeof CSS.escape === 'function') {
    return CSS.escape(str);
  }
  return str.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

/**
 * 按严格优先级查找气泡展开后的滚动定位目标：
 * 1. 对应气泡的待验收操作条（done/replied），若无则退回 focusTurnId 下的待验收操作条
 * 2. 对应气泡的任意改动操作条
 * 3. focusTurnId 对应的整轮对话块
 * @param {{ querySelector?: (selector: string) => any } | null | undefined} container
 * @param {{ focusTurnId?: string | null, focusItemIds?: readonly string[] }} [options]
 * @returns {{ element: any, kind: 'verify-row' | 'change-row' | 'turn' } | null}
 */
export function resolveCompanionFocusScrollTarget(container, { focusTurnId = null, focusItemIds = EMPTY } = {}) {
  if (!container || typeof container.querySelector !== 'function') return null;
  const ids = Array.isArray(focusItemIds) ? focusItemIds.filter(Boolean) : EMPTY;

  // 优先 1：具体待验收操作条
  for (const id of ids) {
    const escId = escapeSelectorAttr(id);
    const el = container.querySelector(`[data-change-item-id="${escId}"][data-status="done"], [data-change-item-id="${escId}"][data-status="replied"]`);
    if (el) return { element: el, kind: 'verify-row' };
  }
  if (focusTurnId) {
    const escTurn = escapeSelectorAttr(focusTurnId);
    const el = container.querySelector(`#turn-${escTurn} .csc-change-row[data-status="done"], #turn-${escTurn} .csc-change-row[data-status="replied"]`);
    if (el) return { element: el, kind: 'verify-row' };
  }

  // 优先 2：对应气泡的任意改动操作条
  for (const id of ids) {
    const escId = escapeSelectorAttr(id);
    const el = container.querySelector(`[data-change-item-id="${escId}"]`);
    if (el) return { element: el, kind: 'change-row' };
  }

  // 优先 3：整轮对话块
  if (focusTurnId) {
    const escTurn = escapeSelectorAttr(focusTurnId);
    const el = container.querySelector(`#turn-${escTurn}`);
    if (el) return { element: el, kind: 'turn' };
  }

  return null;
}

/**
 * 基于 getBoundingClientRect() 差值计算目标元素在滚动容器内的最佳 scrollTop，
 * 确保目标完整落在底部追问框之上的可视区域内（不被顶部淡出遮罩或底部输入框遮挡）
 * @param {any} container
 * @param {any} target
 * @returns {number}
 */
export function computeScrollTopForTarget(container, target) {
  if (!container || !target) return 0;
  const containerRect = container.getBoundingClientRect?.();
  const targetRect = target.getBoundingClientRect?.();
  if (!containerRect || !targetRect) return 0;

  const footer = container.querySelector?.('.csc-footer');
  const footerHeight = footer?.getBoundingClientRect?.()?.height ?? 0;
  const targetTopInContent = container.scrollTop + (targetRect.top - containerRect.top);
  const maxScrollTop = Math.max(0, (container.scrollHeight ?? 0) - (container.clientHeight ?? 0));
  const visibleHeight = Math.max(targetRect.height ?? 0, (container.clientHeight ?? 0) - footerHeight);
  const idealOffset = Math.max(12, (visibleHeight - (targetRect.height ?? 0)) / 2);
  const desired = targetTopInContent - idealOffset;
  return Math.max(0, Math.min(maxScrollTop, Math.round(desired)));
}
