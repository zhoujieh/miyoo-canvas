import {
  PIN_LIFECYCLES,
  PIN_PLACEMENTS,
  buildAnchorRestoreHint,
  buildStylePinDiffs,
  buildStylePinSummary,
} from './unified-avatar-pin-model.mjs';
import { normalizeDirectErrorCopy, resolveVisiblePromptText } from '../agents/direct-error-copy.mjs';

/**
 * 统一头像气泡「7 态交互矩阵」纯函数模型（单一事实源，零 DOM 依赖）：
 * - 严格拆分 Hover 轻预览（紧凑 <= 280px、8px 紧贴、绝不弹 420px Chat、绝不跳路由/重放弹窗）
 *   与 Click 锁定展开（保持打开不因滑出自动关，仅点 × / 外部 / Esc 收起）。
 */

export const PIN_MATRIX_STATES = Object.freeze({
  FREE_CANVAS_PARKED: 'free-canvas-parked',
  DRAFT_STYLE: 'draft-style',
  DRAFT_COMMENT: 'draft-comment',
  WORKING: 'working',
  NEEDS_YOU: 'needs-you',
  AWAITING_VERIFY: 'awaiting-verify',
  ERROR: 'error',
});

export const HOVER_PREVIEW_LEAVE_DELAY_MS = 120;
export const PIN_HOVER_PREVIEW_MAX_WIDTH = 272;

const EMPTY = Object.freeze([]);
const ERROR_TURN_STATUSES = new Set(['error', 'failed', 'returned', 'rejected', 'delivery_failed', 'cancelled', 'timeout']);

function truncateLine(raw, maxChars = 48) {
  const cleaned = String(raw ?? '').replace(/\s+/g, ' ').trim();
  if (!cleaned) return '';
  return cleaned.length > maxChars ? `${cleaned.slice(0, maxChars - 1)}…` : cleaned;
}

function latestItemExcerpt(pin) {
  const items = Array.isArray(pin?.items) ? pin.items : EMPTY;
  for (let i = items.length - 1; i >= 0; i -= 1) {
    const item = items[i];
    if (!item) continue;
    if (item.kind === 'style') {
      const label = item.label || item.prop || '样式';
      return truncateLine(`${label}: ${item.before ?? '—'} → ${item.after ?? '—'}`);
    }
    const text = truncateLine(resolveVisiblePromptText(item, '') || item.selector || '');
    if (text) return text;
  }
  return '';
}

function findMatchingTurn(pin, turnsByScene, sceneId) {
  if (!turnsByScene || typeof turnsByScene !== 'object') return null;
  const candidateLists = [];
  if (sceneId && Array.isArray(turnsByScene[sceneId])) candidateLists.push(turnsByScene[sceneId]);
  if (pin?.sceneId && pin.sceneId !== sceneId && Array.isArray(turnsByScene[pin.sceneId])) {
    candidateLists.push(turnsByScene[pin.sceneId]);
  }
  for (const list of Object.values(turnsByScene)) {
    if (Array.isArray(list) && !candidateLists.includes(list)) candidateLists.push(list);
  }
  const itemIds = new Set((pin?.items ?? EMPTY).map(item => item?.id).filter(Boolean));
  for (const turns of candidateLists) {
    if (pin?.turnId) {
      const byTurn = turns.find(t => t?.turnId === pin.turnId);
      if (byTurn) return byTurn;
    }
    for (let i = turns.length - 1; i >= 0; i -= 1) {
      const turn = turns[i];
      if (Array.isArray(turn?.itemIds) && turn.itemIds.some(id => itemIds.has(id))) {
        return turn;
      }
    }
  }
  return null;
}

function findMatchingPendingAsk(pin, askUserQueue) {
  if (!Array.isArray(askUserQueue) || !askUserQueue.length) return null;
  const itemIds = new Set((pin?.items ?? EMPTY).map(item => item?.id).filter(Boolean));
  return askUserQueue.find(ask => {
    if (!ask || ask.status !== 'pending') return false;
    if (pin?.turnId && ask.turnId === pin.turnId) return true;
    if (pin?.anchorId && ask.anchorId === pin.anchorId) return true;
    if (ask.itemId && itemIds.has(ask.itemId)) return true;
    if (pin?.sceneId && (ask.boardId === pin.sceneId || ask.sceneId === pin.sceneId)) return true;
    if (pin?.agentId && ask.agentId === pin.agentId) return true;
    return false;
  }) ?? null;
}

function resolveWorkingAgentLabel(pin, agents = EMPTY, activeAgents = EMPTY) {
  const itemIds = new Set((pin?.items ?? EMPTY).map(item => item?.id).filter(Boolean));
  const activeHit = (activeAgents ?? EMPTY).find(a => (
    a && (
      (pin?.agentId && a.agentId === pin.agentId)
      || (a.itemId && itemIds.has(a.itemId))
      || (pin?.anchorId && a.anchorId === pin.anchorId)
      || (pin?.sceneId && a.boardId === pin.sceneId)
    )
  )) ?? null;
  const catalogHit = (agents ?? EMPTY).find(a => a && (a.agentId === (activeHit?.agentId ?? pin?.agentId))) ?? null;
  const name = catalogHit?.displayName || catalogHit?.name || activeHit?.displayName || activeHit?.name || 'AI 助手';
  const progress = truncateLine(activeHit?.message || activeHit?.summary || activeHit?.statusText || '');
  return { name, progress };
}

/**
 * 将任意气泡对象（含自由草稿停泊与 6 类统一修改单气泡）确定性映射到 7 态矩阵枚举。
 */
export function classifyPinMatrixState(pin) {
  if (!pin || typeof pin !== 'object') return null;
  if (pin.kind === 'free-canvas-parked' || pin.targetKind === 'free-canvas' || pin.isFreeCanvasParked) {
    return PIN_MATRIX_STATES.FREE_CANVAS_PARKED;
  }
  if (pin.hasPendingAsk) return PIN_MATRIX_STATES.NEEDS_YOU;
  if (pin.lifecycle === PIN_LIFECYCLES.ERROR || pin.hasDeliveryError) return PIN_MATRIX_STATES.ERROR;
  if (pin.lifecycle === PIN_LIFECYCLES.WORKING) return PIN_MATRIX_STATES.WORKING;
  if (pin.lifecycle === PIN_LIFECYCLES.AWAITING_VERIFY) return PIN_MATRIX_STATES.AWAITING_VERIFY;
  const hasPendingStyle = Array.isArray(pin.items) && pin.items.some(i => i?.kind === 'style' && i.status === 'pending');
  if (pin.lifecycle === PIN_LIFECYCLES.DRAFT && hasPendingStyle) {
    return PIN_MATRIX_STATES.DRAFT_STYLE;
  }
  return PIN_MATRIX_STATES.DRAFT_COMMENT;
}

/**
 * 生成 Hover 紧凑轻预览条（<= 280px）的展示数据模型，完整覆盖全部 7 种气泡状态。
 */
export function buildPinHoverPreviewModel(pin, {
  agents = EMPTY,
  activeAgents = EMPTY,
  askUserQueue = EMPTY,
  turnsByScene = null,
  sceneId = null,
  streamingByTurn = null,
} = {}) {
  const matrixState = classifyPinMatrixState(pin);
  if (!matrixState) return null;

  switch (matrixState) {
    case PIN_MATRIX_STATES.FREE_CANVAS_PARKED: {
      const draftExcerpt = truncateLine(pin.text || pin.draftText || '');
      return {
        state: matrixState,
        tone: 'neutral',
        badge: '草稿',
        headline: draftExcerpt || '未发送的画布草稿',
        hint: '点击继续编辑',
        diffs: EMPTY,
        extraDiffCount: 0,
        showUndoStyle: false,
        pendingStyleItemIds: EMPTY,
      };
    }

    case PIN_MATRIX_STATES.DRAFT_STYLE: {
      const diffs = buildStylePinDiffs(pin);
      const pendingStyleItems = (pin.items ?? EMPTY).filter(item => item?.kind === 'style' && item.status === 'pending');
      const pendingStyleItemIds = pendingStyleItems.map(item => item.id).filter(Boolean);
      const count = diffs.length || pendingStyleItems.length || pin.unverifiedCount || 1;
      return {
        state: matrixState,
        tone: 'accent',
        badge: `已调 ${count} 项样式`,
        headline: buildStylePinSummary(pin) || `已调 ${count} 项样式`,
        hint: '点击展开并直发',
        diffs: diffs.slice(0, 2),
        extraDiffCount: Math.max(0, diffs.length - 2),
        showUndoStyle: pendingStyleItemIds.length > 0,
        pendingStyleItemIds,
      };
    }

    case PIN_MATRIX_STATES.DRAFT_COMMENT: {
      return {
        state: matrixState,
        tone: 'neutral',
        badge: '待发送',
        headline: latestItemExcerpt(pin) || '待发送评论与修改说明',
        hint: '点击展开对话',
        diffs: EMPTY,
        extraDiffCount: 0,
        showUndoStyle: false,
        pendingStyleItemIds: EMPTY,
      };
    }

    case PIN_MATRIX_STATES.WORKING: {
      const { name, progress: agentProgress } = resolveWorkingAgentLabel(pin, agents, activeAgents);
      const streamProgress = truncateLine(pin.turnId ? streamingByTurn?.[pin.turnId]?.progress : '');
      const headline = streamProgress || agentProgress || latestItemExcerpt(pin) || '正在处理你的修改…';
      return {
        state: matrixState,
        tone: 'working',
        badge: name,
        headline,
        hint: '点击查看实时进度',
        diffs: EMPTY,
        extraDiffCount: 0,
        showUndoStyle: false,
        pendingStyleItemIds: EMPTY,
      };
    }

    case PIN_MATRIX_STATES.NEEDS_YOU: {
      const ask = findMatchingPendingAsk(pin, askUserQueue);
      const headline = truncateLine(ask?.question) || '需要你的确认才能继续';
      return {
        state: matrixState,
        tone: 'warning',
        badge: '等你确认',
        headline,
        hint: '点击拍板确认',
        diffs: EMPTY,
        extraDiffCount: 0,
        showUndoStyle: false,
        pendingStyleItemIds: EMPTY,
      };
    }

    case PIN_MATRIX_STATES.AWAITING_VERIFY: {
      const matchedTurn = findMatchingTurn(pin, turnsByScene, sceneId);
      const replyText = matchedTurn && !ERROR_TURN_STATUSES.has(matchedTurn.status)
        ? truncateLine(matchedTurn.replyExcerpt || matchedTurn.systemNotice)
        : '';
      const headline = replyText || latestItemExcerpt(pin) || 'AI 已完成修改，点击核验效果';
      return {
        state: matrixState,
        tone: 'success',
        badge: '待验证',
        headline,
        hint: '点击对比并验证',
        diffs: EMPTY,
        extraDiffCount: 0,
        showUndoStyle: false,
        pendingStyleItemIds: EMPTY,
      };
    }

    case PIN_MATRIX_STATES.ERROR: {
      const matchedTurn = findMatchingTurn(pin, turnsByScene, sceneId);
      const rawReason = pin.errorMessage
        || (matchedTurn && ERROR_TURN_STATUSES.has(matchedTurn.status) ? matchedTurn.replyExcerpt : '')
        || '';
      const normalizedReason = normalizeDirectErrorCopy(rawReason, '发送超时未响应，已退回待发送，请换个会话重试');
      return {
        state: matrixState,
        tone: 'danger',
        badge: '已退回',
        headline: truncateLine(normalizedReason, 120),
        hint: '点击重试',
        diffs: EMPTY,
        extraDiffCount: 0,
        showUndoStyle: false,
        pendingStyleItemIds: EMPTY,
      };
    }

    default:
      return null;
  }
}

/**
 * 7 态气泡交互矩阵决策器：
 * - `hover`：7 种状态统一只出紧凑轻预览条，绝不打开 420px Chat、绝不触发路由跳转或弹窗重放；
 * - `click`：按 7 态进入锁定展开（自由草稿 / 待发样式 → 368px 胶囊；其余 5 态 → 420px Chat 面板；仅元素不可见时安全回放）。
 */
export function resolvePinMatrixInteraction({
  eventType = 'hover',
  pin,
  isPublicReview = false,
  canCollaborateAgent = !isPublicReview,
  currentRoute = null,
  anchorVisible = true,
} = {}) {
  const matrixState = classifyPinMatrixState(pin);
  if (!pin || !matrixState) {
    return {
      matrixState: null,
      openHoverPreview: false,
      openSessionCard: false,
      openComposer: false,
      openFreeDraft: false,
      locked: false,
      targetPhase: null,
      styleSummary: null,
      styleDiffs: [],
      pendingStyleItemIds: [],
      scrollToTurnId: null,
      highlightAsk: false,
      clearStyleItems: [],
      shouldRestoreAnchor: false,
      fallbackHint: null,
    };
  }

  const pendingStyleItems = (pin.items ?? EMPTY).filter(item => item?.kind === 'style' && item.status === 'pending');
  const isDraftStyle = matrixState === PIN_MATRIX_STATES.DRAFT_STYLE;
  const styleSummary = isDraftStyle ? buildStylePinSummary(pin) : null;
  const styleDiffs = isDraftStyle ? buildStylePinDiffs(pin) : [];
  const pendingStyleItemIds = isDraftStyle ? pendingStyleItems.map(item => item.id).filter(Boolean) : [];

  if (eventType !== 'click') {
    return {
      matrixState,
      openHoverPreview: true,
      openSessionCard: false,
      openComposer: false,
      openFreeDraft: false,
      locked: false,
      targetPhase: 'preview',
      styleSummary,
      styleDiffs,
      pendingStyleItemIds,
      scrollToTurnId: pin.turnId ?? null,
      highlightAsk: false,
      clearStyleItems: [],
      shouldRestoreAnchor: false,
      fallbackHint: null,
    };
  }

  if (matrixState === PIN_MATRIX_STATES.FREE_CANVAS_PARKED) {
    return {
      matrixState,
      openHoverPreview: false,
      openSessionCard: false,
      openComposer: canCollaborateAgent,
      openFreeDraft: canCollaborateAgent,
      locked: true,
      targetPhase: canCollaborateAgent ? 'composer' : 'summary',
      styleSummary: null,
      styleDiffs: [],
      pendingStyleItemIds: [],
      scrollToTurnId: null,
      highlightAsk: false,
      clearStyleItems: [],
      shouldRestoreAnchor: false,
      fallbackHint: null,
    };
  }

  if (isDraftStyle) {
    return {
      matrixState,
      openHoverPreview: false,
      openSessionCard: false,
      openComposer: canCollaborateAgent,
      openFreeDraft: false,
      locked: true,
      targetPhase: canCollaborateAgent ? 'composer' : 'summary',
      styleSummary,
      styleDiffs,
      pendingStyleItemIds,
      scrollToTurnId: pin.turnId ?? null,
      highlightAsk: false,
      clearStyleItems: [],
      shouldRestoreAnchor: false,
      fallbackHint: null,
    };
  }

  const clearStyleItems = Array.isArray(pin.doneStyleItems) ? pin.doneStyleItems : [];
  const routeMismatch = Boolean(pin.route && currentRoute && pin.route !== currentRoute);
  const needsRestore = pin.placement === PIN_PLACEMENTS.ELEMENT && (!anchorVisible || routeMismatch);
  const trustPublic = isPublicReview || pin.anchor?.['x-trust-domain'] === 'public';
  const hasReplayableTrail = Boolean(pin.anchor?.trail?.some(step => step?.replayable === true));
  const canAutoRestore = Boolean(!trustPublic && needsRestore && (pin.anchor || pin.selector));

  return {
    matrixState,
    openHoverPreview: false,
    openSessionCard: true,
    openComposer: false,
    openFreeDraft: false,
    locked: true,
    targetPhase: 'session-card',
    styleSummary: null,
    styleDiffs: [],
    pendingStyleItemIds: [],
    scrollToTurnId: pin.turnId ?? null,
    highlightAsk: matrixState === PIN_MATRIX_STATES.NEEDS_YOU,
    clearStyleItems,
    shouldRestoreAnchor: canAutoRestore,
    fallbackHint: (needsRestore && (trustPublic || (!hasReplayableTrail && !pin.anchor)))
      ? buildAnchorRestoreHint(pin.anchor, pin.route)
      : null,
  };
}
