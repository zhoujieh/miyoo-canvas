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
