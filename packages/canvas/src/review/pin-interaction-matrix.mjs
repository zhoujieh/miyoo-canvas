// @ts-check
import { BRIDGE_COMMANDS } from '@miyoo/schema/bridge-messages';
import { normalizeAnchorRouteKey } from '@miyoo/schema/element-anchor';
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
export const PIN_HOVER_ARM_DELAY_MS = 130;
export const PIN_HOVER_PREVIEW_MAX_WIDTH = 272;

const SESSION_MATRIX_STATES = new Set([
  PIN_MATRIX_STATES.WORKING,
  PIN_MATRIX_STATES.NEEDS_YOU,
  PIN_MATRIX_STATES.AWAITING_VERIFY,
  PIN_MATRIX_STATES.ERROR,
]);

export function isSessionPinMatrixState(/** @type {any} */ matrixState) {
  return SESSION_MATRIX_STATES.has(matrixState);
}

const EMPTY = /** @type {readonly any[]} */ (Object.freeze([]));
const ERROR_TURN_STATUSES = new Set(['error', 'failed', 'returned', 'rejected', 'delivery_failed', 'cancelled', 'timeout']);

function truncateLine(/** @type {any} */ raw, maxChars = 48) {
  const cleaned = String(raw ?? '').replace(/\s+/g, ' ').trim();
  if (!cleaned) return '';
  return cleaned.length > maxChars ? `${cleaned.slice(0, maxChars - 1)}…` : cleaned;
}

function latestItemExcerpt(/** @type {any} */ pin) {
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

function findMatchingTurn(/** @type {any} */ pin, /** @type {any} */ turnsByScene, /** @type {any} */ sceneId) {
  if (!turnsByScene || typeof turnsByScene !== 'object') return null;
  const candidateLists = [];
  if (sceneId && Array.isArray(turnsByScene[sceneId])) candidateLists.push(turnsByScene[sceneId]);
  if (pin?.sceneId && pin.sceneId !== sceneId && Array.isArray(turnsByScene[pin.sceneId])) {
    candidateLists.push(turnsByScene[pin.sceneId]);
  }
  for (const list of Object.values(turnsByScene)) {
    if (Array.isArray(list) && !candidateLists.includes(list)) candidateLists.push(list);
  }
  const itemIds = new Set((pin?.items ?? EMPTY).map((/** @type {any} */ item) => item?.id).filter(Boolean));
  for (const turns of candidateLists) {
    if (pin?.turnId) {
      const byTurn = turns.find((/** @type {any} */ t) => t?.turnId === pin.turnId);
      if (byTurn) return byTurn;
    }
    for (let i = turns.length - 1; i >= 0; i -= 1) {
      const turn = turns[i];
      if (Array.isArray(turn?.itemIds) && turn.itemIds.some((/** @type {any} */ id) => itemIds.has(id))) {
        return turn;
      }
    }
  }
  return null;
}

function findMatchingPendingAsk(/** @type {any} */ pin, /** @type {any} */ askUserQueue) {
  if (!Array.isArray(askUserQueue) || !askUserQueue.length) return null;
  const itemIds = new Set((pin?.items ?? EMPTY).map((/** @type {any} */ item) => item?.id).filter(Boolean));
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

function resolveWorkingProgress(/** @type {any} */ pin, activeAgents = EMPTY) {
  const itemIds = new Set((pin?.items ?? EMPTY).map((/** @type {any} */ item) => item?.id).filter(Boolean));
  const activeHit = (activeAgents ?? EMPTY).find(a => (
    a && (
      (pin?.agentId && a.agentId === pin.agentId)
      || (a.itemId && itemIds.has(a.itemId))
      || (pin?.anchorId && a.anchorId === pin.anchorId)
      || (pin?.sceneId && a.boardId === pin.sceneId)
    )
  )) ?? null;
  return truncateLine(activeHit?.message || activeHit?.summary || activeHit?.statusText || '');
}

/**
 * 将任意气泡对象（含自由草稿停泊与 6 类统一修改单气泡）确定性映射到 7 态矩阵枚举。
 */
export function classifyPinMatrixState(/** @type {any} */ pin) {
  if (!pin || typeof pin !== 'object') return null;
  if (pin.kind === 'free-canvas-parked' || pin.targetKind === 'free-canvas' || pin.isFreeCanvasParked) {
    return PIN_MATRIX_STATES.FREE_CANVAS_PARKED;
  }
  if (pin.hasPendingAsk) return PIN_MATRIX_STATES.NEEDS_YOU;
  if (pin.lifecycle === PIN_LIFECYCLES.ERROR || pin.hasDeliveryError) return PIN_MATRIX_STATES.ERROR;
  if (pin.lifecycle === PIN_LIFECYCLES.WORKING) return PIN_MATRIX_STATES.WORKING;
  if (pin.lifecycle === PIN_LIFECYCLES.AWAITING_VERIFY) return PIN_MATRIX_STATES.AWAITING_VERIFY;
  const hasPendingStyle = Array.isArray(pin.items) && pin.items.some((/** @type {any} */ i) => i?.kind === 'style' && i.status === 'pending');
  if (pin.lifecycle === PIN_LIFECYCLES.DRAFT && hasPendingStyle) {
    return PIN_MATRIX_STATES.DRAFT_STYLE;
  }
  return PIN_MATRIX_STATES.DRAFT_COMMENT;
}

function buildUnifiedHoverModel(/** @type {any} */ { state, tone, badge, headline, subtext = '' }) {
  return {
    state,
    tone,
    badge,
    headline,
    subtext,
    hint: '',
    diffs: EMPTY,
    extraDiffCount: 0,
    showUndoStyle: false,
    pendingStyleItemIds: EMPTY,
  };
}

/**
 * 生成 Hover 紧凑轻预览条（<= 280px）的展示数据模型：
 * - 全 7 态 100% 同构（顶行仅左侧语义状态标签，无右上角提示废话、无 Hover 撤销钮、无 diff 特化分支）；
 * - 正文永远优先展示用户原改动/评论简要摘要，必要时以次级轻文案 `subtext` 补充进度、待确认问题或退回说明。
 */
export function buildPinHoverPreviewModel(/** @type {any} */ pin, /** @type {any} */ {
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
      return buildUnifiedHoverModel({
        state: matrixState,
        tone: 'neutral',
        badge: '草稿',
        headline: draftExcerpt || '未发送的画布草稿',
      });
    }

    case PIN_MATRIX_STATES.DRAFT_STYLE: {
      return buildUnifiedHoverModel({
        state: matrixState,
        tone: 'accent',
        badge: '待发送',
        headline: buildStylePinSummary(pin) || latestItemExcerpt(pin) || '待发送的样式修改',
      });
    }

    case PIN_MATRIX_STATES.DRAFT_COMMENT: {
      return buildUnifiedHoverModel({
        state: matrixState,
        tone: 'neutral',
        badge: '待发送',
        headline: latestItemExcerpt(pin) || '待发送的修改说明',
      });
    }

    case PIN_MATRIX_STATES.WORKING: {
      const agentProgress = resolveWorkingProgress(pin, activeAgents);
      const streamProgress = truncateLine(pin.turnId ? streamingByTurn?.[pin.turnId]?.progress : '');
      const progressLine = streamProgress || agentProgress || '';
      const userExcerpt = latestItemExcerpt(pin);
      const headline = userExcerpt || progressLine || '正在处理修改…';
      const subtext = userExcerpt && progressLine && progressLine !== userExcerpt ? progressLine : '';
      return buildUnifiedHoverModel({
        state: matrixState,
        tone: 'working',
        badge: '处理中',
        headline,
        subtext,
      });
    }

    case PIN_MATRIX_STATES.NEEDS_YOU: {
      const ask = findMatchingPendingAsk(pin, askUserQueue);
      const askQuestion = truncateLine(ask?.question);
      const userExcerpt = latestItemExcerpt(pin);
      const headline = userExcerpt || askQuestion || '需要你的确认才能继续';
      const subtext = userExcerpt && askQuestion && askQuestion !== userExcerpt ? askQuestion : '';
      return buildUnifiedHoverModel({
        state: matrixState,
        tone: 'warning',
        badge: '等你确认',
        headline,
        subtext,
      });
    }

    case PIN_MATRIX_STATES.AWAITING_VERIFY: {
      const matchedTurn = findMatchingTurn(pin, turnsByScene, sceneId);
      const replyText = matchedTurn && !ERROR_TURN_STATUSES.has(matchedTurn.status)
        ? truncateLine(matchedTurn.replyExcerpt || matchedTurn.systemNotice)
        : '';
      const userExcerpt = latestItemExcerpt(pin);
      return buildUnifiedHoverModel({
        state: matrixState,
        tone: 'success',
        badge: '待验证',
        headline: userExcerpt || replyText || '已完成修改，待核验',
      });
    }

    case PIN_MATRIX_STATES.ERROR: {
      const matchedTurn = findMatchingTurn(pin, turnsByScene, sceneId);
      const rawReason = pin.errorMessage
        || (matchedTurn && ERROR_TURN_STATUSES.has(matchedTurn.status) ? matchedTurn.replyExcerpt : '')
        || '';
      const normalizedReason = normalizeDirectErrorCopy(rawReason, '发送超时未响应，已退回待发送，请换个会话重试');
      return buildUnifiedHoverModel({
        state: matrixState,
        tone: 'danger',
        badge: '已退回',
        headline: latestItemExcerpt(pin) || '待重新发送的修改',
        subtext: normalizedReason,
      });
    }

    default:
      return null;
  }
}

/**
 * 生成 Hover 展开胶囊顶部会话态上下文摘要条模型：
 * - 仅对会话态（处理中 / 等你确认 / 待验证 / 已退回）输出紧凑摘要与大白话退回说明；
 * - 草稿态（自由草稿 / 样式草稿 / 评论草稿）直接回填输入框或样式摘要栏，不叠冗余标题。
 */
export function buildPinCapsuleContextModel(/** @type {any} */ pin, /** @type {any} */ context = {}) {
  const model = buildPinHoverPreviewModel(pin, context);
  if (!model || !isSessionPinMatrixState(model.state)) return null;
  return model;
}

/**
 * 7 态气泡交互矩阵决策器：
 * - `hover`：全 7 态统一由头像圆形容器本体原地形变展开为极简胶囊输入框（`composer`），绝不触发路由跳转或弹窗重放；
 * - `click`：全 7 态统一进入锁定展开的完整态会话卡（`session-card`）；仅元素不可见时安全回放。
 */
export function resolvePinMatrixInteraction(/** @type {any} */ {
  eventType = 'hover',
  pin,
  isPublicReview = false,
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
      isUnsentDraft: false,
      styleSummary: null,
      styleDiffs: [],
      pendingStyleItemIds: [],
      draftId: null,
      draftText: '',
      commentItemId: null,
      commentAnnotationId: null,
      scrollToTurnId: null,
      highlightAsk: false,
      clearStyleItems: [],
      shouldRestoreAnchor: false,
      fallbackHint: null,
    };
  }

  const pendingStyleItems = (pin.items ?? EMPTY).filter((/** @type {any} */ item) => item?.kind === 'style' && item.status === 'pending');
  const isDraftStyle = matrixState === PIN_MATRIX_STATES.DRAFT_STYLE;
  const isDraftComment = matrixState === PIN_MATRIX_STATES.DRAFT_COMMENT;
  const isFreeCanvasParked = matrixState === PIN_MATRIX_STATES.FREE_CANVAS_PARKED;
  const draftCommentItem = isDraftComment
    ? [...(pin.items ?? EMPTY)].reverse().find(item => (
        item?.kind === 'comment'
        && item.status === 'pending'
        && !(item.deliveredRevision > 0)
        && !item.activeBatchId
      )) ?? null
    : null;
  const isUnsentDraft = Boolean(
    isFreeCanvasParked
    || isDraftStyle
    || (isDraftComment && pin.lifecycle === PIN_LIFECYCLES.DRAFT && !pin.hasDeliveryError),
  );
  const styleSummary = isDraftStyle ? buildStylePinSummary(pin) : null;
  const styleDiffs = isDraftStyle ? buildStylePinDiffs(pin) : [];
  const pendingStyleItemIds = isDraftStyle ? pendingStyleItems.map((/** @type {any} */ item) => item.id).filter(Boolean) : [];
  const freeDraftId = isFreeCanvasParked ? (pin.id ?? null) : null;
  const freeDraftText = isFreeCanvasParked ? String(pin.text ?? pin.draftText ?? '') : '';
  const commentDraftText = draftCommentItem ? String(resolveVisiblePromptText(draftCommentItem, '') || '') : '';
  const commentItemId = draftCommentItem?.id ?? null;
  const commentAnnotationId = draftCommentItem?.annotationId ?? null;

  if (eventType !== 'click') {
    const isAlreadyModified = matrixState === PIN_MATRIX_STATES.AWAITING_VERIFY
      || (pin.items ?? EMPTY).some((/** @type {any} */ item) => item?.status === 'done');
    const directSessionCard = Boolean(!isPublicReview && isAlreadyModified);
    return {
      matrixState,
      openHoverPreview: false,
      openSessionCard: directSessionCard,
      openComposer: !isPublicReview && !directSessionCard,
      openFreeDraft: false,
      locked: false,
      targetPhase: isPublicReview ? null : (directSessionCard ? 'session-card' : 'composer'),
      isUnsentDraft,
      styleSummary,
      styleDiffs,
      pendingStyleItemIds,
      draftId: directSessionCard ? null : (isFreeCanvasParked ? freeDraftId : (commentAnnotationId ?? commentItemId)),
      draftText: directSessionCard ? '' : (isFreeCanvasParked ? freeDraftText : commentDraftText),
      commentItemId,
      commentAnnotationId,
      scrollToTurnId: pin.turnId ?? null,
      highlightAsk: false,
      clearStyleItems: [],
      shouldRestoreAnchor: false,
      fallbackHint: null,
    };
  }

  if (isFreeCanvasParked) {
    return {
      matrixState,
      openHoverPreview: false,
      openSessionCard: true,
      openComposer: false,
      openFreeDraft: false,
      locked: true,
      targetPhase: 'session-card',
      isUnsentDraft: true,
      styleSummary: null,
      styleDiffs: [],
      pendingStyleItemIds: [],
      draftId: freeDraftId,
      draftText: freeDraftText,
      commentItemId: null,
      commentAnnotationId: null,
      scrollToTurnId: null,
      highlightAsk: false,
      clearStyleItems: [],
      shouldRestoreAnchor: false,
      fallbackHint: null,
    };
  }

  const clearStyleItems = Array.isArray(pin.doneStyleItems) ? pin.doneStyleItems : [];
  const normPinRoute = normalizeAnchorRouteKey(pin.route ?? pin.anchor?.topology?.route ?? pin.anchor?.route ?? '');
  const normCurrentRoute = normalizeAnchorRouteKey(currentRoute ?? '');
  const routeMismatch = Boolean(normPinRoute && normCurrentRoute && normPinRoute !== normCurrentRoute);
  const needsRestore = pin.placement === PIN_PLACEMENTS.ELEMENT && (!anchorVisible || routeMismatch);
  const trustPublic = isPublicReview || pin.anchor?.['x-trust-domain'] === 'public';
  const hasReplayableTrail = Boolean(pin.anchor?.trail?.some((/** @type {any} */ step) => step?.replayable === true));
  const canAutoRestore = Boolean(!trustPublic && needsRestore && (pin.anchor || pin.selector));

  return {
    matrixState,
    openHoverPreview: false,
    openSessionCard: true,
    openComposer: false,
    openFreeDraft: false,
    locked: true,
    targetPhase: 'session-card',
    isUnsentDraft,
    styleSummary,
    styleDiffs,
    pendingStyleItemIds,
    draftId: null,
    draftText: '',
    commentItemId,
    commentAnnotationId,
    scrollToTurnId: pin.turnId ?? null,
    highlightAsk: matrixState === PIN_MATRIX_STATES.NEEDS_YOU,
    clearStyleItems,
    shouldRestoreAnchor: canAutoRestore,
    fallbackHint: (needsRestore && (trustPublic || (!hasReplayableTrail && !pin.anchor)))
      ? buildAnchorRestoreHint(pin.anchor, pin.route)
      : null,
  };
}

function pinRouteKey(/** @type {any} */ pin) {
  return normalizeAnchorRouteKey(pin?.route ?? pin?.anchor?.topology?.route ?? pin?.anchor?.route ?? '');
}

function pinRouteChainKeys(/** @type {any} */ pin, fallbackEntryKey = '') {
  const keys = /** @type {any[]} */ ([]);
  const pushKey = (/** @type {any} */ raw) => {
    const k = normalizeAnchorRouteKey(raw ?? '');
    if (!k) return;
    const exist = keys.indexOf(k);
    if (exist >= 0) keys.length = exist + 1;
    else keys.push(k);
  };
  pushKey(pin?.anchor?.topology?.entryRoute || fallbackEntryKey);
  for (const step of pin?.anchor?.trail ?? EMPTY) {
    if (step?.kind === 'navigate') pushKey(step.route);
  }
  pushKey(pin?.anchor?.topology?.route ?? pin?.anchor?.route ?? pin?.route);
  return keys;
}

function isRouteAncestorOfLive(/** @type {any} */ candidateRoute, /** @type {any} */ liveRoute, /** @type {any} */ boardAllCandidates, fallbackEntryRoute = '') {
  if (!candidateRoute || !liveRoute || candidateRoute === liveRoute) return false;
  for (const item of boardAllCandidates) {
    const chain = pinRouteChainKeys(item?.pin, item?.boardEntryRoute || fallbackEntryRoute);
    const liveIdx = chain.indexOf(liveRoute);
    const candIdx = chain.indexOf(candidateRoute);
    if (candIdx >= 0 && liveIdx > candIdx) return true;
  }
  const candHashIdx = candidateRoute.indexOf('#');
  const liveHashIdx = liveRoute.indexOf('#');
  if (candHashIdx < 0 && liveHashIdx > 0 && liveRoute.slice(0, liveHashIdx) === candidateRoute) {
    return true;
  }
  const candBase = candidateRoute.replace(/\/$/, '');
  if (candBase && candBase !== '' && candHashIdx < 0 && liveHashIdx < 0 && liveRoute.startsWith(`${candBase}/`)) {
    return true;
  }
  return false;
}

function isAncestorLayerCandidate(/** @type {any} */ cand, /** @type {any} */ visibleOnBoard, /** @type {any} */ allOnBoard) {
  const pin = cand?.pin;
  const candRoute = pinRouteKey(pin);
  const liveRoute = normalizeAnchorRouteKey(
    cand?.liveRoute
    ?? visibleOnBoard.find((/** @type {any} */ v) => pinRouteKey(v?.pin))?.pin?.route
    ?? '',
  );
  if (candRoute && liveRoute && candRoute !== liveRoute) {
    return isRouteAncestorOfLive(candRoute, liveRoute, allOnBoard, cand?.boardEntryRoute ?? '');
  }
  // 同路由弹窗打开时：底层无 overlay 的父层元素被弹窗遮挡，不当作更深层下钻入口
  const hasVisibleOverlayPin = visibleOnBoard.some((/** @type {any} */ v) => Boolean(v?.pin?.anchor?.overlay));
  if (hasVisibleOverlayPin && !pin?.anchor?.overlay) {
    const hasReplay = Boolean(pin?.anchor?.trail?.some((/** @type {any} */ step) => step?.replayable === true));
    if (!hasReplay) return true;
  }
  return false;
}

function pinDrillDepth(/** @type {any} */ pin) {
  const trailLen = Array.isArray(pin?.anchor?.trail) ? pin.anchor.trail.length : 0;
  return trailLen + (pin?.anchor?.topology?.frames?.length ?? 0);
}

function pinDrillPriority(/** @type {any} */ cand) {
  // 可跨页或可展开弹窗/深层级的气泡优先作为左上角下钻目标，避免同页滚出视口或失配元素抢占下钻入口
  if (cand?.isCrossRoute) return 0;
  const pin = cand?.pin;
  const hasDisclosure = Boolean(pin?.anchor?.overlay || pin?.anchor?.trail?.some((/** @type {any} */ step) => step?.replayable === true));
  return hasDisclosure ? 1 : 2;
}

/**
 * 将同一画板上不在当前页/深层级的隐藏气泡聚合为画板左上角唯一入口（绝不散落、不叠角标数字）：
 * 优先选择可跨页/深层下钻的目标，同优先级内按层级最浅优先（trail 步进最少优先）实现一层一层下钻展开；
 * 当前已下钻进入子路由或弹窗层时，自动隐去已被遮挡/经过的父层级气泡，避免左上角残留假入口或点击倒退回父页。
 */
export function aggregateOffscreenBoardEntries(worldCandidates = EMPTY) {
  const visible = [];
  const visibleByBoard = new Map();
  const allByBoard = new Map();
  const offscreenByBoard = new Map();
  for (const cand of worldCandidates ?? EMPTY) {
    if (!cand) continue;
    const boardKey = cand.boardId ?? cand.pin?.sceneId ?? null;
    if (boardKey && cand.pin?.placement === PIN_PLACEMENTS.ELEMENT) {
      const allList = allByBoard.get(boardKey) ?? [];
      allList.push(cand);
      allByBoard.set(boardKey, allList);
    }
    const isOffscreenBoardElement = cand.anchorVisible === false
      && cand.pin?.placement === PIN_PLACEMENTS.ELEMENT
      && Boolean(boardKey);
    if (!isOffscreenBoardElement) {
      visible.push(cand);
      if (boardKey && cand.pin?.placement === PIN_PLACEMENTS.ELEMENT) {
        const visList = visibleByBoard.get(boardKey) ?? [];
        visList.push(cand);
        visibleByBoard.set(boardKey, visList);
      }
      continue;
    }
    const bucket = offscreenByBoard.get(boardKey) ?? [];
    bucket.push(cand);
    offscreenByBoard.set(boardKey, bucket);
  }
  const clustered = [];
  for (const [boardKey, rawBucket] of offscreenByBoard.entries()) {
    const visOnBoard = visibleByBoard.get(boardKey) ?? EMPTY;
    const allOnBoard = allByBoard.get(boardKey) ?? rawBucket;
    const bucket = rawBucket.filter((/** @type {any} */ cand) => !isAncestorLayerCandidate(cand, visOnBoard, allOnBoard));
    if (!bucket.length) continue;
    bucket.sort((/** @type {any} */ a, /** @type {any} */ b) => (pinDrillPriority(a) - pinDrillPriority(b)) || (pinDrillDepth(a.pin) - pinDrillDepth(b.pin)));
    const lead = bucket[0];
    clustered.push({
      id: lead.id,
      pin: lead.pin,
      boardId: lead.boardId ?? lead.pin?.sceneId ?? null,
      space: 'world',
      wx: lead.wx,
      wy: lead.wy,
      ox: lead.baseOx,
      oy: lead.baseOy,
      anchorVisible: false,
      isOffscreenCluster: true,
      offscreenCount: bucket.length,
      offscreenPins: bucket.map((/** @type {any} */ item) => item.pin),
    });
  }
  return { visible, clustered };
}

/** 生成画板左上角跨页/深层聚合气泡的 Hover 引导提示文案。 */
export function formatOffscreenPinHint(/** @type {any} */ { offscreenCount = 1 } = {}) {
  return offscreenCount > 1
    ? `其他层级还有 ${offscreenCount} 个气泡，点击进入下一层`
    : '气泡在更深层级，点击进入对应页面';
}

/**
 * 跨路由/深层级现场还原与单步逐层下钻闭环：
 * - `stepMode: 'single'`：仅下钻 1 层（跳下一跳路由或展开下一层弹窗）即停，绝不跨多层连跳；
 * - `stepMode: 'full'`（默认）：首次下发返回 `{ navigating: true }` 时等待新路由就绪后自动二次回放。
 */
export async function restoreAnchorWithCrossRouteReplay(/** @type {any} */ {
  bridges,
  boardId,
  anchor,
  route = null,
  trustDomain = 'local',
  stepMode = 'full',
  waitForFrameImpl = null,
}) {
  if (!bridges || !boardId) return { ok: false, located: false };
  const targetRoute = anchor?.topology?.route ?? anchor?.route ?? route ?? undefined;
  let frame = bridges.get?.(boardId);
  if (!frame?.ready && typeof waitForFrameImpl === 'function') frame = await waitForFrameImpl(bridges, boardId);
  if (!frame?.ready) return { ok: false, located: false };

  const previousKey = frame.documentKey;
  const first = await frame.request(BRIDGE_COMMANDS.RESTORE_ANCHOR_V2, {
    anchor,
    request: Date.now(),
    trustDomain,
    stepMode,
  });
  if (first?.located) return { ok: true, located: true, result: first };
  if (first?.navigating && typeof waitForFrameImpl === 'function') {
    const hopRoute = first.targetRoute || targetRoute;
    const normalizedTarget = targetRoute ? normalizeAnchorRouteKey(targetRoute) : '';
    const normalizedHop = hopRoute ? normalizeAnchorRouteKey(hopRoute) : '';
    const reachedTargetRoute = Boolean(!normalizedTarget || !normalizedHop || normalizedHop === normalizedTarget);
    if (stepMode === 'single' && !reachedTargetRoute) {
      return { ok: true, located: false, stepped: true, navigating: true, result: first };
    }
    const nextFrame = await waitForFrameImpl(bridges, boardId, hopRoute, previousKey);
    if (!nextFrame?.ready) {
      return { ok: stepMode === 'single', located: false, stepped: stepMode === 'single', navigating: true };
    }
    const second = await nextFrame.request(BRIDGE_COMMANDS.RESTORE_ANCHOR_V2, {
      anchor,
      request: Date.now(),
      trustDomain,
      stepMode: stepMode === 'single' ? 'locate' : 'full',
    });
    return {
      ok: Boolean(second?.located || (stepMode === 'single' && second?.stepped)),
      located: Boolean(second?.located),
      stepped: stepMode === 'single',
      replayedAfterNavigate: true,
      result: second,
    };
  }
  if (stepMode === 'single' && (first?.stepped || first?.navigating)) {
    return { ok: true, located: false, stepped: true, navigating: Boolean(first?.navigating), result: first };
  }
  return { ok: false, located: false, result: first };
}
