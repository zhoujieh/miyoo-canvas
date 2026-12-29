// @ts-check
import { formatAgentSessionLabels, resolveDispatchTargetAgent, selectChangeSheetTarget } from '../agents/agent-target.mjs';
import { sameStyleRoute, selectDeliverableItems } from '../inspector/change-sheet-model.mjs';

/**
 * 画板工作区「Agent 选择与派单」领域的纯逻辑函数（零读写副作用）。
 */

/**
 * 过滤仍在唤醒列表中的已选目标 Agent ID；若已掉线或不可唤醒则返回 null。
 * @param {string | null | undefined} selectedTargetAgentId
 * @param {any[]} [wakeableAgents]
 */
export function resolveActiveTargetAgentId(selectedTargetAgentId, wakeableAgents = []) {
  if (selectedTargetAgentId && wakeableAgents.some(agent => agent.agentId === selectedTargetAgentId)) {
    return selectedTargetAgentId;
  }
  return null;
}

/**
 * 解析指定场景分组所绑定的活跃会话 Agent ID；未绑定或不在唤醒列表时返回 null。
 * @param {string | null | undefined} groupId
 * @param {any[]} [wakeableAgents]
 */
export function resolveGroupBoundAgentId(groupId, wakeableAgents = []) {
  if (groupId === ':overview') return null;
  const normalizedGroup = !groupId || groupId === ':ungrouped' ? null : groupId;
  const hit = (wakeableAgents ?? []).find(
    agent => agent && agent.canWake !== false && Array.isArray(agent.groupIds) && agent.groupIds.includes(normalizedGroup),
  );
  return hit?.agentId ?? null;
}

/**
 * 解析指定画板的当前目标会话 ID：
 * 1) 优先该画板的显式手动覆盖（selectedTargetByBoard[boardId]）；
 * 2) 其次该画板所属场景分组已绑定的活跃会话（绝不被旧场景残留的全局 selectedTargetAgentId 覆盖）；
 * 3) 最后回退全局 activeSelectedTargetAgentId。
 * @param {{
 *   boardId?: string | null,
 *   selectedTargetByBoard?: Record<string, string> | null,
 *   activeSelectedTargetAgentId?: string | null,
 *   wakeableAgents?: any[],
 *   groupOf?: ((boardId: string) => string | null) | null,
 * }} [options]
 */
export function resolveBoardTargetAgentIdForSelection({
  boardId = null,
  selectedTargetByBoard = null,
  activeSelectedTargetAgentId = null,
  wakeableAgents = [],
  groupOf = null,
} = {}) {
  const explicitBoardAgentId = resolveActiveTargetAgentId(
    boardId ? selectedTargetByBoard?.[boardId] : null,
    wakeableAgents,
  );
  if (explicitBoardAgentId) return explicitBoardAgentId;
  if (boardId && typeof groupOf === 'function') {
    const boundAgentId = resolveGroupBoundAgentId(groupOf(boardId), wakeableAgents);
    if (boundAgentId) return boundAgentId;
  }
  return activeSelectedTargetAgentId ?? null;
}

/**
 * 判断指定画板/场景是否已关联绑定了明确的可用会话（用于决定 Enter / 点击发送是否秒发，还是自动展开轻量悬浮面板）：
 * - 显式手选（该画板或当前场景内手动指定）、传统显式绑定、场景分组绑定、正在该画板工作、或持久化/历史归属均视为已关联；
 * - 若当前场景尚未关联任何会话（即使其他场景已有唯一在线会话），绝不盲发，返回 associated: false。
 * @param {{
 *   boardId?: string | null,
 *   selectedTargetByBoard?: Record<string, string> | null,
 *   activeSelectedTargetAgentId?: string | null,
 *   agents?: any[],
 *   bindingSummary?: any,
 *   boardOwners?: any,
 *   groupOf?: ((boardId: string) => string | null) | null,
 * }} [options]
 */
export function resolveAssociatedBoardAgent({
  boardId = null,
  selectedTargetByBoard = null,
  activeSelectedTargetAgentId = null,
  agents = [],
  bindingSummary = null,
  boardOwners = null,
  groupOf = null,
} = {}) {
  const labeled = formatAgentSessionLabels(agents);
  const wakeable = labeled.filter((/** @type {any} */ agent) => agent && agent.canWake);

  if (bindingSummary?.bound && bindingSummary?.explicit) {
    return {
      associated: true,
      reason: 'legacy_binding',
      agent: resolveDispatchTargetAgent(/** @type {any} */ ({ agents: labeled, bindingSummary })),
    };
  }
  if (bindingSummary?.explicitConflict) {
    return { associated: false, reason: 'conflict', agent: null };
  }
  if (!wakeable.length) {
    if (bindingSummary?.bound) {
      return {
        associated: true,
        reason: 'legacy_binding',
        agent: resolveDispatchTargetAgent(/** @type {any} */ ({ agents: labeled, bindingSummary })),
      };
    }
    return { associated: false, reason: 'no_agent', agent: null };
  }

  const boardPickedId = resolveActiveTargetAgentId(
    boardId ? selectedTargetByBoard?.[boardId] : null,
    wakeable,
  );
  if (boardPickedId) {
    return {
      associated: true,
      reason: 'board_selected',
      agent: wakeable.find((/** @type {any} */ agent) => agent.agentId === boardPickedId) ?? null,
    };
  }

  const rawGroup = boardId && typeof groupOf === 'function' ? groupOf(boardId) : null;
  const normalizedGroup = !rawGroup || rawGroup === ':ungrouped' || rawGroup === ':overview' ? null : rawGroup;
  const groupBound = wakeable.find(
    (/** @type {any} */ agent) => Array.isArray(agent.groupIds) && agent.groupIds.includes(normalizedGroup),
  );
  if (groupBound) {
    return { associated: true, reason: 'group_bound', agent: groupBound };
  }

  const activeId = resolveActiveTargetAgentId(activeSelectedTargetAgentId, wakeable);
  if (activeId) {
    return {
      associated: true,
      reason: 'global_selected',
      agent: wakeable.find((/** @type {any} */ agent) => agent.agentId === activeId) ?? null,
    };
  }

  if (boardId) {
    const workingMatches = wakeable.filter(
      (/** @type {any} */ agent) => agent.working && (agent.boardId === boardId || agent.sceneId === boardId),
    );
    if (workingMatches.length === 1) {
      return { associated: true, reason: 'working', agent: workingMatches[0] };
    }

    if (boardOwners && typeof boardOwners === 'object') {
      const owner = boardOwners[boardId];
      const ownerIds = new Set([
        typeof owner === 'string' ? owner : owner?.agentId,
        typeof owner === 'object' ? owner?.sessionAgentId : null,
      ].filter(Boolean));
      const ownerMatches = wakeable.filter((/** @type {any} */ agent) => ownerIds.has(agent.agentId));
      if (ownerMatches.length === 1) {
        return { associated: true, reason: 'board_owner', agent: ownerMatches[0] };
      }
    }

    const ownedMatches = wakeable.filter((/** @type {any} */ agent) =>
      (Array.isArray(agent.ownedBoardIds) && agent.ownedBoardIds.includes(boardId))
      || (Array.isArray(agent.ownedSceneIds) && agent.ownedSceneIds.includes(boardId)),
    );
    if (ownedMatches.length === 1) {
      return { associated: true, reason: 'owned', agent: ownedMatches[0] };
    }
  }

  // 唯一在线会话兼容：仅当未绑定其他场景且当前画板不处于未绑定具名场景时，允许自动直发
  if (wakeable.length === 1) {
    const only = wakeable[0];
    const hasExplicitGroups = Array.isArray(only.groupIds) && only.groupIds.length > 0;
    const boundToOtherScene = hasExplicitGroups && !only.groupIds.includes(normalizedGroup);
    if (!boundToOtherScene && normalizedGroup === null) {
      return { associated: true, reason: 'single_ungrouped', agent: only };
    }
  }

  return { associated: false, reason: 'unbound_scene', agent: null };
}

/**
 * 筛选修改单中未移除、非历史兼容且尚未验证的活跃条目。
 * @param {any[]} [items]
 */
export function selectActiveChangeItems(items = []) {
  return (items ?? []).filter(
    item => !item.removedFromSource && !item.legacyResolved && item.status !== 'verified',
  );
}

/**
 * 结合当前选中目标、Agent 在场与绑定摘要，计算派单动作决策。
 * @param {{
 *   sourceItems?: any[],
 *   itemIds?: string[] | null,
 *   mergedAgents?: any[],
 *   wakeableAgents?: any[],
 *   bindingSummary?: any,
 *   boardOwners?: any,
 *   requestedAgentId?: string | null,
 *   explicitTargetAgentId?: string | null,
 *   serviceId?: string | null,
 *   groupOf?: ((boardId: string) => string | null) | null,
 * }} [options]
 */
export function resolveDispatchDecision({
  sourceItems = [],
  itemIds = null,
  mergedAgents = [],
  wakeableAgents = [],
  bindingSummary = null,
  boardOwners = null,
  requestedAgentId = null,
  explicitTargetAgentId = null,
  serviceId = null,
  groupOf = null,
} = {}) {
  const scopedItems = itemIds?.length
    ? sourceItems.filter(item => itemIds.includes(item.id))
    : selectActiveChangeItems(sourceItems);

  const resolution = selectChangeSheetTarget(/** @type {any} */ ({
    agents: mergedAgents,
    items: scopedItems,
    bindingSummary,
    boardOwners,
    groupOf,
  }));

  const directTargetId = typeof explicitTargetAgentId === 'string' && explicitTargetAgentId.trim()
    ? explicitTargetAgentId.trim()
    : null;
  const resolvedTargetId = resolveActiveTargetAgentId(requestedAgentId, wakeableAgents) ?? directTargetId;
  if (resolvedTargetId && resolution.mode !== 'legacy_binding') {
    return { kind: 'notify', targetAgentId: resolvedTargetId, resolution };
  }
  if (resolution.mode === 'split') {
    return { kind: 'notify', targetAgentId: null, resolution };
  }
  if (resolution.mode === 'auto' && resolution.agentId) {
    return { kind: 'notify', targetAgentId: resolution.agentId, resolution };
  }
  if (resolution.mode === 'legacy_binding') {
    return { kind: 'notify_legacy', targetAgentId: null, resolution };
  }
  if (resolution.mode === 'pick') {
    return {
      kind: 'pick',
      targetAgentId: null,
      pendingPick: { itemIds: itemIds?.length ? itemIds : null, serviceId },
      resolution,
    };
  }
  return { kind: 'no_agent', targetAgentId: null, resolution };
}

/**
 * 筛选当前选中元素上所有可立即派发的样式修改条目 ID。
 * @param {{ items?: any[], sceneId?: string | null, selector?: string | null, route?: string | null }} [options]
 */
export function selectElementDeliverableItemIds({ items = [], sceneId, selector, route } = {}) {
  if (!sceneId || !selector) return [];
  return selectDeliverableItems({ items })
    .filter((/** @type {any} */ item) =>
      item.kind === 'style'
      && item.sceneId === sceneId
      && item.selector === selector
      && sameStyleRoute(item, route),
    )
    .map((/** @type {any} */ item) => item.id);
}

/**
 * 为修改单面板展示补充每个 Agent 当前与最近处理画板、场景的中文标题。
 * @param {any[]} [mergedAgents]
 * @param {{ entries?: any[], model?: any }} [options]
 */
export function enrichChangeSheetAgents(mergedAgents = [], { entries = [], model = null } = {}) {
  const groupTitleMap = new Map((entries ?? []).filter(item => item?.id).map(item => [item.id, item.title || item.id]));
  return mergedAgents.map(agent => {
    const activeScene = entries.find(item => item.id === (model?.groupOf(agent.boardId) ?? agent.sceneId));
    const lastScene = agent.lastBoardId
      ? entries.find(item => item.id === model?.groupOf(agent.lastBoardId))
      : (agent.lastSceneId ? model?.scenes?.find((/** @type {any} */ item) => item.id === agent.lastSceneId) : null);
    const boundSceneTitles = Array.isArray(agent.groupIds)
      ? agent.groupIds
        .map((/** @type {any} */ gid) => (gid ? (groupTitleMap.get(gid) || gid) : '未分组'))
        .filter(Boolean)
      : [];
    return {
      ...agent,
      boardTitle: agent.boardId ? model?.boards?.get(agent.boardId)?.title : null,
      sceneTitle: (activeScene ?? lastScene)?.title,
      lastBoardTitle: agent.lastBoardId ? model?.boards?.get(agent.lastBoardId)?.title : null,
      lastSceneTitle: lastScene?.title ?? null,
      boundSceneTitles,
    };
  });
}
