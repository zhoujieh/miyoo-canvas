// @ts-check
import { computeCanonicalAnchorId, deriveBoardPointFromAnchor, normalizeAnchorRouteKey } from '@miyoo/schema/element-anchor';
import { stylePropertyLabel } from '../inspector/style-handoff-model.mjs';
import { resolveCropRefUrl } from './anchor-crop-uploader.mjs';

/**
 * 统一「头像钉」派生、聚合与 4 步交互时序纯函数模型（单一事实源）：
 * - 将 `comment`（按 C 评论）、`style`（按 V 调样式）、`prompt`（随行 AI 指令）统一派生为同款头像钉；
 * - 元素级按 `anchorId`（ElementAnchorV2 规范化键）聚合成 1 枚头像钉，角标示未验条数；
 * - 画板级落画板外壳右上角标题旁（不遮 iframe）；分组级落 Section 标题胶囊右侧；
 * - 生命周期：`draft` → `working`（排队/干活中带呼吸光环）→ `awaiting_verify`（改完待验常驻提醒）→ `verified`（消失，历史留在场景会话）；
 * - 严格区分 Hover vs Click：Hover 绝不触发页面跳路由或弹窗回放；仅显式点击触发 `RESTORE_ANCHOR_V2`。
 */

export const PIN_LIFECYCLES = Object.freeze({
  DRAFT: 'draft',
  WORKING: 'working',
  AWAITING_VERIFY: 'awaiting_verify',
  ERROR: 'error',
  VERIFIED: 'verified',
});

export const PIN_PLACEMENTS = Object.freeze({
  ELEMENT: 'element',
  BOARD: 'board',
  SECTION: 'section',
  CANVAS: 'canvas',
});

/**
 * 推导画布统一气泡的视觉呈现形态（原样用户头像 vs 仅必要场景切 IP 图标）：
 * - 等你拍板（`needs-you`）或无画板承接的场景级画布气泡正在干活时：显示带真实 `status` 的 `MiyooAvatar`；
 * - AI 干完活重新显现（`awaiting_verify`）及常态/草稿气泡：按原样显示圆形用户头像（`mode: 'avatar'`），不额外切 IP 图标。
 */
export function derivePinVisualState(/** @type {any} */ pin, /** @type {any} */ { hasPendingAsk = false } = {}) {
  if (!pin) return { mode: 'avatar', status: null };
  if (hasPendingAsk || pin.hasPendingAsk) {
    return { mode: 'avatar-ip', status: 'needs-you' };
  }
  if (pin.lifecycle === PIN_LIFECYCLES.ERROR || pin.hasDeliveryError) {
    return { mode: 'avatar', status: 'error' };
  }
  if (pin.lifecycle === PIN_LIFECYCLES.WORKING) {
    return {
      mode: pin.placement === PIN_PLACEMENTS.CANVAS ? 'avatar-ip' : 'avatar',
      status: 'working',
    };
  }
  return { mode: 'avatar', status: null };
}

const ACTIVE_AGENT_ACTIONS = new Set(['thinking', 'editing', 'generating', 'queued']);
const IN_FLIGHT_ITEM_STATUSES = new Set(['notified', 'acked', 'queued', 'processing']);
const DONE_ITEM_STATUSES = new Set(['done', 'replied']);
const ERROR_ITEM_STATUSES = new Set(['error', 'failed', 'returned', 'rejected', 'delivery_failed']);
const ORPHAN_ANCHOR_STATES = new Set(['scene_missing', 'orphaned', 'removed', 'missing']);
const HIDDEN_ITEM_STATUSES = new Set([
  'verified', 'resolved', 'deleted', 'removed', 'archived', 'dismissed', 'cancelled', 'superseded',
]);

function isVisiblePinItem(/** @type {any} */ item) {
  if (!item || typeof item !== 'object') return false;
  if (item.removedFromSource || item.legacyResolved) return false;
  if (item.anchorState && ORPHAN_ANCHOR_STATES.has(item.anchorState)) return false;
  if (item.status && HIDDEN_ITEM_STATUSES.has(item.status)) return false;
  return item.kind === 'comment' || item.kind === 'style' || item.kind === 'prompt';
}

function hasReadablePinContent(/** @type {any} */ item) {
  if (!item || typeof item !== 'object') return false;
  if (typeof item.text === 'string' && item.text.trim().length > 0) return true;
  if (typeof item.summary === 'string' && item.summary.trim().length > 0) return true;
  if (typeof item.message === 'string' && item.message.trim().length > 0) return true;
  if (item.kind === 'style') {
    return Boolean(item.prop || item.after || item.before || item.value);
  }
  return false;
}

function hasNormalizedBoardPoint(/** @type {any} */ pt) {
  return Boolean(pt && pt.space !== 'world' && Number.isFinite(pt.x) && Number.isFinite(pt.y));
}

export function hasConcreteElementTarget(/** @type {any} */ item) {
  if (!item || typeof item !== 'object') return false;
  return Boolean(
    (typeof item.selector === 'string' && item.selector.trim())
    || hasNormalizedBoardPoint(item.point)
    || (typeof item.anchor?.element?.selector === 'string' && item.anchor.element.selector.trim())
    || hasNormalizedBoardPoint(item.anchor?.element?.point)
    || (typeof item.anchor?.target?.css === 'string' && item.anchor.target.css.trim())
    || item.anchor?.element?.bbox,
  );
}

function resolveItemOwnerId(/** @type {any} */ item) {
  return item?.sceneId ?? item?.boardId ?? item?.anchor?.topology?.boardId ?? null;
}

export function resolveItemWorldPoint(/** @type {any} */ item) {
  if (!item || typeof item !== 'object') return null;
  const wp = item.worldPoint ?? item.anchor?.worldPoint ?? item.anchor?.element?.worldPoint ?? null;
  if (wp && Number.isFinite(wp.x) && Number.isFinite(wp.y)) {
    return { x: wp.x, y: wp.y };
  }
  if (item.point && item.point.space === 'world' && Number.isFinite(item.point.x) && Number.isFinite(item.point.y)) {
    return { x: item.point.x, y: item.point.y };
  }
  if (item.targetType === 'scene' && item.point && Number.isFinite(item.point.x) && Number.isFinite(item.point.y)) {
    return { x: item.point.x, y: item.point.y };
  }
  return null;
}

export function resolvePinPlacement(/** @type {any} */ item, /** @type {any} */ sectionIds = null, /** @type {any} */ sceneGroupIds = null) {
  if (!item) return PIN_PLACEMENTS.BOARD;
  const ownerId = resolveItemOwnerId(item);
  if (item.targetType === 'section' || (sectionIds && ownerId && sectionIds.has(ownerId))) {
    return PIN_PLACEMENTS.SECTION;
  }
  if (resolveItemWorldPoint(item)) {
    return PIN_PLACEMENTS.CANVAS;
  }
  if (item.targetType === 'scene' || (sceneGroupIds && ownerId && sceneGroupIds.has(ownerId))) {
    return PIN_PLACEMENTS.BOARD;
  }
  if (hasConcreteElementTarget(item)) return PIN_PLACEMENTS.ELEMENT;
  return PIN_PLACEMENTS.BOARD;
}

export function resolvePinAnchorKey(/** @type {any} */ item, /** @type {any} */ placement = null) {
  const effectivePlacement = placement ?? resolvePinPlacement(item);
  const ownerId = resolveItemOwnerId(item) || 'unknown';
  if (effectivePlacement === PIN_PLACEMENTS.SECTION) {
    return `section:${ownerId}`;
  }
  if (effectivePlacement === PIN_PLACEMENTS.CANVAS) {
    if (typeof item?.anchorId === 'string' && item.anchorId.trim()) {
      return `canvas:${item.anchorId.trim()}`;
    }
    const worldPt = resolveItemWorldPoint(item);
    const px = worldPt && Number.isFinite(worldPt.x) ? Math.round(worldPt.x) : 0;
    const py = worldPt && Number.isFinite(worldPt.y) ? Math.round(worldPt.y) : 0;
    return `canvas:${ownerId}:${px},${py}:${item?.id || ''}`;
  }
  if (effectivePlacement === PIN_PLACEMENTS.BOARD) {
    return `board:${ownerId}`;
  }
  if (typeof item?.anchorId === 'string' && item.anchorId.trim()) {
    return item.anchorId.trim();
  }
  if (typeof item?.anchor?.anchorId === 'string' && item.anchor.anchorId.trim()) {
    return item.anchor.anchorId.trim();
  }
  return computeCanonicalAnchorId({
    sceneId: item?.sceneId ?? null,
    route: item?.route ?? item?.anchor?.topology?.route ?? '/',
    selector: item?.selector ?? item?.anchor?.element?.selector ?? null,
    tag: item?.tag ?? item?.anchor?.element?.tag ?? null,
    elementText: item?.elementText ?? item?.anchor?.element?.text ?? null,
    point: item?.point ?? item?.anchor?.element?.point ?? null,
  });
}

function resolveBareAnchorId(/** @type {any} */ item, /** @type {any} */ placement = null) {
  if (typeof item?.anchorId === 'string' && item.anchorId.trim()) {
    return item.anchorId.trim();
  }
  if (typeof item?.anchor?.anchorId === 'string' && item.anchor.anchorId.trim()) {
    return item.anchor.anchorId.trim();
  }
  const effectivePlacement = placement ?? resolvePinPlacement(item);
  if (effectivePlacement === PIN_PLACEMENTS.ELEMENT) {
    return computeCanonicalAnchorId({
      sceneId: item?.sceneId ?? null,
      route: item?.route ?? item?.anchor?.topology?.route ?? '/',
      selector: item?.selector ?? item?.anchor?.element?.selector ?? null,
      tag: item?.tag ?? item?.anchor?.element?.tag ?? null,
      elementText: item?.elementText ?? item?.anchor?.element?.text ?? null,
      point: item?.point ?? item?.anchor?.element?.point ?? null,
    });
  }
  return null;
}

function findActiveAgentForItems(/** @type {any} */ items, /** @type {any} */ activeAgents = []) {
  if (!Array.isArray(activeAgents) || !activeAgents.length) return null;
  const itemIds = new Set(items.map((/** @type {any} */ i) => i?.id).filter(Boolean));
  const anchorIds = new Set(items.map((/** @type {any} */ i) => i?.anchorId || i?.anchor?.anchorId).filter(Boolean));
  const sceneIds = new Set(items.map((/** @type {any} */ i) => i?.sceneId).filter(Boolean));

  for (const agent of activeAgents) {
    if (!agent || !ACTIVE_AGENT_ACTIONS.has(agent.action)) continue;
    if (agent.itemId && itemIds.has(agent.itemId)) return agent;
    if (agent.anchorId && anchorIds.has(agent.anchorId)) return agent;
    if (Array.isArray(agent.targets)) {
      for (const target of agent.targets) {
        if (!target || !ACTIVE_AGENT_ACTIONS.has(target.action)) continue;
        if ((target.itemId && itemIds.has(target.itemId)) || (target.anchorId && anchorIds.has(target.anchorId))) {
          return agent;
        }
      }
    }
    if (!agent.itemId && agent.boardId && sceneIds.has(agent.boardId)) {
      const hasInFlightOnBoard = items.some((/** @type {any} */ i) => i.sceneId === agent.boardId && IN_FLIGHT_ITEM_STATUSES.has(i.status));
      if (hasInFlightOnBoard) return agent;
    }
  }
  return null;
}

/**
 * 推导聚合头像钉的视觉生命周期状态：
 * - `working`: 排队/干活中（pending+activeBatchId / notified / acked / 活跃 Agent 正在操作）→ 呼吸光环；
 * - `awaiting_verify`: 改完待验（done / replied）→ 停止呼吸、常驻原地提醒「看哪里」；
 * - `draft`: 仅未发送草稿；
 * - `verified`: 全部已验收 → 播放收起微动效后从画布消失。
 */
export function derivePinLifecycle(/** @type {any} */ items = [], /** @type {any} */ activeAgents = [], /** @type {any} */ { failedItemIds = null, inFlightItemIds = null } = {}) {
  const active = (Array.isArray(items) ? items : []).filter(isVisiblePinItem);
  if (!active.length) return PIN_LIFECYCLES.VERIFIED;

  const hasInFlight = active.some(item => (
    IN_FLIGHT_ITEM_STATUSES.has(item.status)
    || item.unifiedState === 'queued'
    || item.unifiedState === 'processing'
    || (item.status === 'pending' && (Boolean(item.activeBatchId) || Boolean(inFlightItemIds && item.id && inFlightItemIds.has(item.id))))
  ));
  if (hasInFlight || Boolean(findActiveAgentForItems(active, activeAgents))) {
    return PIN_LIFECYCLES.WORKING;
  }

  const hasDone = active.some(item => (
    DONE_ITEM_STATUSES.has(item.status)
    || item.unifiedState === 'awaiting_verify'
  ));
  if (hasDone) return PIN_LIFECYCLES.AWAITING_VERIFY;

  const hasError = active.some(item => (
    ERROR_ITEM_STATUSES.has(item.status)
    || item.unifiedState === 'error'
    || item.deliveryState === 'failed_not_sent'
    || Boolean(item.errorMessage || item.errorReason)
    || Boolean(failedItemIds && item.id && failedItemIds.has(item.id))
  ));
  if (hasError) return PIN_LIFECYCLES.ERROR;

  return PIN_LIFECYCLES.DRAFT;
}

function pickRichestAnchor(/** @type {any} */ items, /** @type {any} */ annotationsById) {
  let best = null;
  for (const item of items) {
    const candidate = item.anchor ?? (item.annotationId ? annotationsById?.get(item.annotationId)?.['x-anchor'] : null) ?? null;
    if (!candidate) continue;
    if (!best) { best = candidate; continue; }
    if ((candidate.version ?? 0) > (best.version ?? 0)) { best = candidate; continue; }
    if (!best.cropRef && candidate.cropRef) { best = candidate; continue; }
    if ((candidate.trail?.length ?? 0) > (best.trail?.length ?? 0)) { best = candidate; }
  }
  return best;
}

/**
 * 从修改单条目 + 评论标注派生统一头像钉列表（公网评审模式返回空数组，保留原有访客评论展示）。
 */
export function deriveUnifiedAvatarPins(/** @type {any} */ {
  changeItems = [],
  changeBatches = [],
  annotations = [],
  sectionIds = null,
  boardIds = null,
  sceneGroupIds = null,
  activeAgents = [],
  suppressedBoardIds = null,
  askUserQueue = [],
  currentSceneId = null,
  isPublicReview = false,
} = {}) {
  if (isPublicReview) return [];

  // 解析每条修改单最近一次派发批次是否处于退回/失败终态（仅作为最新结果生效）
  const latestBatchByItemId = new Map();
  const sortedBatches = [...(Array.isArray(changeBatches) ? changeBatches : [])]
    .filter(Boolean)
    .sort((a, b) => String(a.updatedAt ?? a.frozenAt ?? a.createdAt ?? '').localeCompare(String(b.updatedAt ?? b.frozenAt ?? b.createdAt ?? '')));
  for (const batch of sortedBatches) {
    const ids = new Set([
      ...(Array.isArray(batch.itemIds) ? batch.itemIds : []),
      ...(Array.isArray(batch.frozenItems) ? batch.frozenItems.map((/** @type {any} */ fi) => fi?.id).filter(Boolean) : []),
    ]);
    for (const id of ids) {
      latestBatchByItemId.set(id, batch);
    }
  }
  const IN_FLIGHT_BATCH_STATUSES = new Set(['notified', 'acked', 'queued', 'processing']);
  const inFlightItemIds = new Set();
  const failedItemIds = new Set();
  const failedMessageByItemId = new Map();
  for (const [id, batch] of latestBatchByItemId.entries()) {
    if (batch.status === 'delivery_failed' || batch.deliveryState === 'failed_not_sent') {
      failedItemIds.add(id);
      if (batch.errorMessage) failedMessageByItemId.set(id, batch.errorMessage);
    } else if (IN_FLIGHT_BATCH_STATUSES.has(batch.status)) {
      inFlightItemIds.add(id);
    }
  }

  const suppressedBoards = suppressedBoardIds instanceof Set
    ? suppressedBoardIds
    : (Array.isArray(suppressedBoardIds) ? new Set(suppressedBoardIds) : null);

  const activeCursorItemIds = new Set();
  for (const agent of activeAgents ?? []) {
    if (!agent) continue;
    if (agent.itemId && ACTIVE_AGENT_ACTIONS.has(agent.action)) {
      activeCursorItemIds.add(agent.itemId);
    }
    if (Array.isArray(agent.targets)) {
      for (const target of agent.targets) {
        if (target?.itemId && ACTIVE_AGENT_ACTIONS.has(target.action)) {
          activeCursorItemIds.add(target.itemId);
        }
      }
    }
  }

  const pendingAskTurnIds = new Set();
  const pendingAskItemIds = new Set();
  const pendingAskAnchorIds = new Set();
  const pendingAskBoardIds = new Set();
  const pendingAskSceneIds = new Set();
  const pendingAskAgentIds = new Set();
  for (const ask of askUserQueue ?? []) {
    if (!ask || ask.status !== 'pending') continue;
    if (ask.turnId) pendingAskTurnIds.add(ask.turnId);
    if (ask.itemId) pendingAskItemIds.add(ask.itemId);
    if (ask.anchorId) pendingAskAnchorIds.add(ask.anchorId);
    if (ask.boardId) pendingAskBoardIds.add(ask.boardId);
    if (ask.sceneId) pendingAskSceneIds.add(ask.sceneId);
    if (ask.agentId) pendingAskAgentIds.add(ask.agentId);
  }

  const sectionSet = sectionIds instanceof Set ? sectionIds : (Array.isArray(sectionIds) ? new Set(sectionIds) : null);
  const boardSet = boardIds instanceof Set ? boardIds : (Array.isArray(boardIds) ? new Set(boardIds) : null);
  const sceneGroupSet = sceneGroupIds instanceof Set ? sceneGroupIds : (Array.isArray(sceneGroupIds) ? new Set(sceneGroupIds) : null);
  const hasContainerCatalog = Boolean(boardSet || sceneGroupSet);
  const isMissingContainer = (/** @type {any} */ ownerId) => Boolean(
    hasContainerCatalog
    && ownerId
    && !String(ownerId).startsWith(':')
    && ownerId !== 'overview'
    && !(boardSet && boardSet.has(ownerId))
    && !(sectionSet && sectionSet.has(ownerId))
    && !(sceneGroupSet && sceneGroupSet.has(ownerId)),
  );
  const annotationsById = new Map();
  for (const note of annotations ?? []) {
    if (note?.id) annotationsById.set(note.id, note);
  }

  const groups = new Map();
  const seenAnnotationIds = new Set();
  for (const rawItem of changeItems ?? []) {
    if (rawItem?.annotationId) seenAnnotationIds.add(rawItem.annotationId);
    if (!isVisiblePinItem(rawItem)) continue;
    const note = rawItem.kind === 'comment' && rawItem.annotationId ? annotationsById.get(rawItem.annotationId) : null;
    const enriched = note
      ? {
          ...rawItem,
          sceneId: rawItem.sceneId ?? note.scene ?? null,
          route: rawItem.route ?? note.route ?? note['x-anchor']?.route ?? null,
          point: rawItem.point ?? note.point ?? null,
          anchor: rawItem.anchor ?? note['x-anchor'] ?? null,
          text: rawItem.text ?? note.text ?? '',
          author: rawItem.author ?? note.author ?? null,
          authorAvatar: note['x-author-avatar'] ?? null,
        }
      : rawItem;
    const ownerId = resolveItemOwnerId(enriched);
    const worldPoint = resolveItemWorldPoint(enriched);
    if (!worldPoint && isMissingContainer(ownerId)) continue;
    const hasElementOrWorldTarget = Boolean(worldPoint || hasConcreteElementTarget(enriched));
    const hasValidTarget = Boolean(
      ownerId
      || hasElementOrWorldTarget
      || enriched.anchorId
      || enriched.anchor?.anchorId,
    );
    if (!hasValidTarget) continue;
    const hasTurnOrSession = Boolean(enriched.turnId || enriched.sessionId);
    const isInFlight = Boolean(IN_FLIGHT_ITEM_STATUSES.has(enriched.status) || enriched.activeBatchId || (enriched.id && inFlightItemIds.has(enriched.id)));
    const hasPendingAskRef = Boolean(
      (enriched.id && pendingAskItemIds.has(enriched.id))
      || (enriched.anchorId && pendingAskAnchorIds.has(enriched.anchorId))
      || (ownerId && (pendingAskBoardIds.has(ownerId) || pendingAskSceneIds.has(ownerId)))
      || (enriched.handledBy && pendingAskAgentIds.has(enriched.handledBy))
      || (enriched.agentId && pendingAskAgentIds.has(enriched.agentId)),
    );
    if (!hasReadablePinContent(enriched) && !hasTurnOrSession && !note && !hasElementOrWorldTarget && !isInFlight && !hasPendingAskRef) continue;

    const placement = resolvePinPlacement(enriched, sectionSet, sceneGroupSet);
    const anchorKey = resolvePinAnchorKey(enriched, placement);
    const groupKey = `${placement}:${anchorKey}`;
    const list = groups.get(groupKey) ?? [];
    list.push(enriched);
    groups.set(groupKey, list);
  }

  // 兜底合成尚未同步入修改单的本地 open 评论标注，确保画板内按 C 直发后头像钉零延迟显现
  for (const note of annotations ?? []) {
    if (!note?.id || note.status === 'resolved' || note.status === 'orphaned' || note.status === 'deleted' || note.status === 'removed' || seenAnnotationIds.has(note.id)) continue;
    if (isMissingContainer(note.scene ?? null)) continue;
    const synthetic = {
      id: `comment:${note.id}`,
      kind: 'comment',
      annotationId: note.id,
      sceneId: note.scene ?? null,
      route: note.route ?? note['x-anchor']?.route ?? null,
      point: note.point ?? null,
      anchor: note['x-anchor'] ?? null,
      anchorId: note['x-anchor']?.anchorId ?? null,
      selector: note['x-anchor']?.element?.selector ?? null,
      targetType: (note.point || note['x-anchor']) ? 'element' : 'board',
      text: note.text ?? '',
      author: note.author ?? null,
      authorAvatar: note['x-author-avatar'] ?? null,
      status: 'pending',
      createdAt: note.createdAt ?? null,
      updatedAt: note.updatedAt ?? note.createdAt ?? null,
    };
    const placement = resolvePinPlacement(synthetic, sectionSet, sceneGroupSet);
    const anchorKey = resolvePinAnchorKey(synthetic, placement);
    const groupKey = `${placement}:${anchorKey}`;
    const list = groups.get(groupKey) ?? [];
    list.push(synthetic);
    groups.set(groupKey, list);
  }

  const pins = [];
  for (const [groupKey, items] of groups.entries()) {
    const sorted = [...items].sort((a, b) => String(a.updatedAt ?? a.createdAt ?? '').localeCompare(String(b.updatedAt ?? b.createdAt ?? '')));
    const latest = sorted.at(-1);
    const placement = resolvePinPlacement(latest, sectionSet, sceneGroupSet);
    const anchorId = resolveBareAnchorId(latest, placement);
    const lifecycle = derivePinLifecycle(sorted, activeAgents, { failedItemIds, inFlightItemIds });
    if (lifecycle === PIN_LIFECYCLES.VERIFIED) continue;

    const errorMessage = [...sorted].reverse().map(item => (
      item.errorMessage || (item.id ? failedMessageByItemId.get(item.id) : null) || null
    )).find(Boolean) ?? null;
    const hasDeliveryError = lifecycle === PIN_LIFECYCLES.ERROR;

    const workingAgent = findActiveAgentForItems(sorted, activeAgents);
    const turnId = [...sorted].reverse().find(i => typeof i.turnId === 'string' && i.turnId)?.turnId ?? null;
    const sessionId = [...sorted].reverse().find(i => typeof i.sessionId === 'string' && i.sessionId)?.sessionId ?? null;
    const anchor = pickRichestAnchor(sorted, annotationsById);
    const doneStyleItems = sorted.filter(item => item.kind === 'style' && DONE_ITEM_STATUSES.has(item.status));
    const resolvedSceneId = resolveItemOwnerId(latest) ?? anchor?.topology?.boardId ?? null;
    const isOverviewCanvas = !resolvedSceneId || String(resolvedSceneId).startsWith(':') || resolvedSceneId === 'overview';
    const isKnownGroupTarget = Boolean(sceneGroupSet && resolvedSceneId && sceneGroupSet.has(resolvedSceneId));
    const effectiveTargetType = (placement !== PIN_PLACEMENTS.CANVAS && (latest.targetType === 'scene' || isKnownGroupTarget))
      ? 'scene'
      : (placement === PIN_PLACEMENTS.BOARD && latest.targetType === 'element' ? 'board' : (latest.targetType ?? null));
    const isSceneTarget = Boolean(effectiveTargetType === 'scene' && placement !== PIN_PLACEMENTS.CANVAS);
    if (isSceneTarget || (placement === PIN_PLACEMENTS.CANVAS && !isOverviewCanvas && currentSceneId && !String(currentSceneId).startsWith(':') && resolvedSceneId !== currentSceneId)) continue;
    const resolvedAgentId = workingAgent?.agentId ?? latest.handledBy ?? latest.agentId ?? null;
    const hasPendingAsk = Boolean(
      (turnId && pendingAskTurnIds.has(turnId))
      || (anchorId && pendingAskAnchorIds.has(anchorId))
      || (resolvedSceneId && (pendingAskBoardIds.has(resolvedSceneId) || pendingAskSceneIds.has(resolvedSceneId)))
      || (currentSceneId && pendingAskSceneIds.has(currentSceneId))
      || (resolvedAgentId && pendingAskAgentIds.has(resolvedAgentId))
      || sorted.some(item => (
        (item.turnId && pendingAskTurnIds.has(item.turnId))
        || (item.id && pendingAskItemIds.has(item.id))
        || (item.anchorId && pendingAskAnchorIds.has(item.anchorId))
        || (item.anchor?.anchorId && pendingAskAnchorIds.has(item.anchor.anchorId))
        || (item.sceneId && pendingAskSceneIds.has(item.sceneId))
        || (item.handledBy && pendingAskAgentIds.has(item.handledBy))
        || (item.agentId && pendingAskAgentIds.has(item.agentId))
      )),
    );
    const canvasWorldPoint = placement === PIN_PLACEMENTS.CANVAS ? resolveItemWorldPoint(latest) : null;
    const isBoardScoped = placement !== PIN_PLACEMENTS.CANVAS;
    // 画板在干活/刷新抑制集合中，或板内条目正被活跃 Agent 光标操作（thinking/editing/generating/queued）时隐藏气泡；自由画布气泡常驻可见
    if (!hasPendingAsk && isBoardScoped) {
      if (resolvedSceneId && suppressedBoards?.has(resolvedSceneId)) {
        continue;
      }
      const isTargetedByActiveAgent = sorted.some(item => (
        (item.id && activeCursorItemIds.has(item.id))
        || (item.annotationId && activeCursorItemIds.has(`comment:${item.annotationId}`))
      ));
      if (isTargetedByActiveAgent) {
        continue;
      }
    }

    const anchorBoardPoint = deriveBoardPointFromAnchor(anchor);
    const elRelPt = anchor?.element?.point ?? null;
    const isCorruptedElRelPoint = (/** @type {any} */ pt) => Boolean(
      pt && elRelPt && anchorBoardPoint
      && Math.abs(pt.x - elRelPt.x) < 1e-4 && Math.abs(pt.y - elRelPt.y) < 1e-4
      && (Math.abs(anchorBoardPoint.x - elRelPt.x) > 0.01 || Math.abs(anchorBoardPoint.y - elRelPt.y) > 0.01),
    );
    let resolvedBoardPoint = null;
    for (let idx = sorted.length - 1; idx >= 0; idx -= 1) {
      const candidatePt = sorted[idx]?.point;
      if (!candidatePt || !Number.isFinite(candidatePt.x) || !Number.isFinite(candidatePt.y)) continue;
      if ((sorted[idx]?.kind === 'prompt' || sorted[idx]?.kind === 'style') && isCorruptedElRelPoint(candidatePt)) continue;
      resolvedBoardPoint = candidatePt;
      break;
    }
    resolvedBoardPoint = resolvedBoardPoint ?? anchorBoardPoint ?? latest.point ?? elRelPt ?? null;

    pins.push({
      id: `pin:${groupKey}`,
      anchorId,
      placement,
      targetType: effectiveTargetType,
      sceneId: resolvedSceneId,
      route: latest.route ?? anchor?.topology?.route ?? null,
      selector: latest.selector ?? anchor?.element?.selector ?? null,
      point: resolvedBoardPoint,
      ...(canvasWorldPoint ? { worldPoint: canvasWorldPoint } : {}),
      anchor,
      items: sorted,
      unverifiedCount: sorted.length,
      lifecycle,
      hasDeliveryError,
      ...(errorMessage ? { errorMessage } : {}),
      hasPendingAsk,
      turnId,
      sessionId,
      agentId: workingAgent?.agentId ?? latest.handledBy ?? null,
      agentColor: workingAgent?.color ?? null,
      author: latest.author ?? null,
      authorAvatar: latest.authorAvatar ?? null,
      doneStyleItems,
      hasStyleDone: doneStyleItems.length > 0,
      kinds: [...new Set(sorted.map(i => i.kind))],
      annotationIds: sorted.map(i => i.annotationId).filter(Boolean),
    });
  }

  return pins;
}

/**
 * 构建非自动重放场景下的清晰路径提示（含路由、操作路径与落点小图）。
 */
export function buildAnchorRestoreHint(/** @type {any} */ anchor, /** @type {any} */ fallbackRoute = null) {
  const route = anchor?.topology?.route ?? anchor?.route ?? fallbackRoute ?? null;
  const trailLabels = (anchor?.trail ?? [])
    .map((/** @type {any} */ step) => step?.target?.text || step?.target?.ariaLabel || step?.overlay?.text || step?.action)
    .filter(Boolean);
  const parts = [];
  if (route) parts.push(`页面 ${route}`);
  if (trailLabels.length) parts.push(`路径：${trailLabels.join(' → ')}`);
  const message = parts.length
    ? `请打开对应现场查看（${parts.join('，')}）`
    : '目标元素当前未在可见画面中，请打开对应页面或弹窗后查看';
  return {
    message,
    route,
    trailLabels,
    cropUrl: resolveCropRefUrl(anchor?.cropRef),
  };
}

function formatStyleDiffValue(/** @type {any} */ raw) {
  if (raw === null || raw === undefined) return '';
  const text = String(raw).trim();
  return text === '—' ? '' : text;
}

/**
 * 从待发样式聚合头像气泡提取结构化前后值明细数组（每条含 `{ label, before, after }`）。
 * 同一属性若存在多次修改只保留最新条目，复用 `stylePropertyLabel` 属性中文映射。
 */
export function buildStylePinDiffs(/** @type {any} */ pin) {
  const styleItems = (pin?.items ?? []).filter((/** @type {any} */ item) => item?.kind === 'style' && item.status === 'pending');
  if (!styleItems.length) return [];
  const byKey = new Map();
  for (const item of styleItems) {
    const label = String(item.label || (item.prop ? stylePropertyLabel(item.prop) : '') || '样式').trim();
    const key = item.prop || label;
    const before = formatStyleDiffValue(item.before);
    const after = formatStyleDiffValue(item.after ?? item.value);
    if (!after && !before) continue;
    byKey.set(key, { label, before: before || null, after: after || '—' });
  }
  return [...byKey.values()];
}

/**
 * 生成待发样式聚合头像气泡的极简摘要（如「已调 圆角、背景色 等 2 项」）。
 */
export function buildStylePinSummary(/** @type {any} */ pin) {
  const styleItems = (pin?.items ?? []).filter((/** @type {any} */ item) => item?.kind === 'style' && item.status === 'pending');
  if (!styleItems.length) return null;
  const labels = [...new Set(styleItems.map((/** @type {any} */ item) => item.label || (item.prop ? stylePropertyLabel(item.prop) : '')).filter(Boolean))];
  if (!labels.length) return `已调 ${styleItems.length} 项样式`;
  if (labels.length === 1) return `已调 ${labels[0]}`;
  if (labels.length === 2) return `已调 ${labels[0]}、${labels[1]}`;
  return `已调 ${labels[0]}、${labels[1]} 等 ${labels.length} 项`;
}

/**
 * 计算点击 / Hover 头像钉的 7 态精确交互计划：
 * - `hover`：全 7 态统一由头像圆形容器原地形变为极简胶囊输入框（`targetPhase: 'composer'`），绝不触发路由跳页或弹窗重放；
 * - `click`：锁定展开完整 Chat 会话卡（`targetPhase: 'session-card'`）；仅显式点击且元素未命中时触发安全回放 `RESTORE_ANCHOR_V2`。
 */
export function resolvePinInteractionPlan(/** @type {any} */ {
  eventType = 'hover',
  pin,
  isPublicReview = false,
  canCollaborateAgent = !isPublicReview,
  currentRoute = null,
  anchorVisible = true,
} = {}) {
  if (!pin) {
    return {
      openHoverPreview: false,
      openComposer: false,
      openSessionCard: false,
      locked: false,
      targetPhase: null,
      styleSummary: null,
      styleDiffs: [],
      pendingStyleItemIds: [],
      scrollToTurnId: null,
      clearStyleItems: [],
      shouldRestoreAnchor: false,
      fallbackHint: null,
    };
  }

  const pendingStyleItems = (pin.items ?? []).filter((/** @type {any} */ item) => item?.kind === 'style' && item.status === 'pending');
  const isDraftStylePin = pin.lifecycle === PIN_LIFECYCLES.DRAFT && pendingStyleItems.length > 0;
  const styleSummary = isDraftStylePin ? buildStylePinSummary(pin) : null;
  const styleDiffs = isDraftStylePin ? buildStylePinDiffs(pin) : [];
  const pendingStyleItemIds = isDraftStylePin ? pendingStyleItems.map((/** @type {any} */ item) => item.id).filter(Boolean) : [];

  const isExplicitClick = eventType === 'click';
  if (!isExplicitClick) {
    return {
      openHoverPreview: false,
      openComposer: Boolean(canCollaborateAgent),
      openSessionCard: false,
      locked: false,
      targetPhase: canCollaborateAgent ? 'composer' : null,
      styleSummary,
      styleDiffs,
      pendingStyleItemIds,
      scrollToTurnId: pin.turnId ?? null,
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
    openHoverPreview: false,
    openComposer: false,
    openSessionCard: true,
    locked: true,
    targetPhase: 'session-card',
    styleSummary,
    styleDiffs,
    pendingStyleItemIds,
    scrollToTurnId: pin.turnId ?? null,
    clearStyleItems,
    shouldRestoreAnchor: canAutoRestore,
    fallbackHint: (needsRestore && (trustPublic || (!hasReplayableTrail && !pin.anchor)))
      ? buildAnchorRestoreHint(pin.anchor, pin.route)
      : null,
  };
}
