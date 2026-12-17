import { selectChangeSheetTarget } from '../agents/agent-target.mjs';
import { sameStyleRoute, selectDeliverableItems } from '../inspector/change-sheet-model.mjs';

/**
 * 画板工作区「Agent 选择与派单」领域的纯逻辑函数（零读写副作用）。
 */

/**
 * 过滤仍在唤醒列表中的已选目标 Agent ID；若已掉线或不可唤醒则返回 null。
 */
export function resolveActiveTargetAgentId(selectedTargetAgentId, wakeableAgents = []) {
  if (selectedTargetAgentId && wakeableAgents.some(agent => agent.agentId === selectedTargetAgentId)) {
    return selectedTargetAgentId;
  }
  return null;
}

/**
 * 筛选修改单中未移除、非历史兼容且尚未验证的活跃条目。
 */
export function selectActiveChangeItems(items = []) {
  return (items ?? []).filter(
    item => !item.removedFromSource && !item.legacyResolved && item.status !== 'verified',
  );
}

/**
 * 结合当前选中目标、Agent 在场与绑定摘要，计算派单动作决策。
 */
export function resolveDispatchDecision({
  sourceItems = [],
  itemIds = null,
  mergedAgents = [],
  wakeableAgents = [],
  bindingSummary = null,
  boardOwners = null,
  requestedAgentId = null,
  serviceId = null,
  groupOf = null,
} = {}) {
  const scopedItems = itemIds?.length
    ? sourceItems.filter(item => itemIds.includes(item.id))
    : selectActiveChangeItems(sourceItems);

  const resolution = selectChangeSheetTarget({
    agents: mergedAgents,
    items: scopedItems,
    bindingSummary,
    boardOwners,
    groupOf,
  });

  const resolvedTargetId = resolveActiveTargetAgentId(requestedAgentId, wakeableAgents);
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
 */
export function selectElementDeliverableItemIds({ items = [], sceneId, selector, route } = {}) {
  if (!sceneId || !selector) return [];
  return selectDeliverableItems({ items })
    .filter(item =>
      item.kind === 'style'
      && item.sceneId === sceneId
      && item.selector === selector
      && sameStyleRoute(item, route),
    )
    .map(item => item.id);
}

/**
 * 为修改单面板展示补充每个 Agent 当前与最近处理画板、场景的中文标题。
 */
export function enrichChangeSheetAgents(mergedAgents = [], { entries = [], model = null } = {}) {
  return mergedAgents.map(agent => {
    const activeScene = entries.find(item => item.id === (model?.groupOf(agent.boardId) ?? agent.sceneId));
    const lastScene = agent.lastBoardId
      ? entries.find(item => item.id === model?.groupOf(agent.lastBoardId))
      : (agent.lastSceneId ? model?.scenes?.find(item => item.id === agent.lastSceneId) : null);
    return {
      ...agent,
      boardTitle: agent.boardId ? model?.boards?.get(agent.boardId)?.title : null,
      sceneTitle: (activeScene ?? lastScene)?.title,
      lastBoardTitle: agent.lastBoardId ? model?.boards?.get(agent.lastBoardId)?.title : null,
      lastSceneTitle: lastScene?.title ?? null,
    };
  });
}
