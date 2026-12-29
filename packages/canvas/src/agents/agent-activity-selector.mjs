// @ts-check
import { agentDisplayColor, assignAgentColors } from './agent-palette.mjs';
import { formatAgentSessionLabels, resolveAgentBrand } from './agent-target.mjs';

export const noAgents = /** @type {readonly any[]} */ (Object.freeze([]));

export const AGENT_ACTION_TEXT = /** @type {Record<string, any>} */ (Object.freeze({
  thinking: '思考中',
  generating: '构建中',
  editing: '修改中',
  reviewing: '评审中',
  queued: '排队中',
  done: '已完成',
  idle: '暂歇',
}));

export const EMPTY_WORKSPACE_AGENT_ACTIVITY = Object.freeze({
  effectiveAgents: /** @type {readonly any[]} */ (Object.freeze([])),
  effectiveChangeBatches: /** @type {readonly any[]} */ (Object.freeze([])),
  sceneActivityById: Object.freeze({}),
  categoryActivityById: Object.freeze({}),
  emptySceneAgentsById: Object.freeze({}),
  activeGlowBoardIds: /** @type {readonly any[]} */ (Object.freeze([])),
  activeSceneIds: /** @type {readonly any[]} */ (Object.freeze([])),
  activeCategoryIds: /** @type {readonly any[]} */ (Object.freeze([])),
  settledSceneIds: /** @type {readonly any[]} */ (Object.freeze([])),
});

export function isWorkingAction(/** @type {any} */ action) {
  return Boolean(action && action !== 'idle' && action !== 'done');
}

export function deriveCursorTargetKey(/** @type {any} */ entry = {}) {
  if (typeof entry.targetKey === 'string' && entry.targetKey.trim()) return entry.targetKey.trim();
  if (entry.itemId) return `item:${entry.itemId}`;
  if (entry.boardId && entry.selector) return `selector:${entry.boardId}:${entry.selector}`;
  if (entry.boardId) return `board:${entry.boardId}`;
  if (entry.sceneId) return `scene:${entry.sceneId}`;
  if (Number.isFinite(entry.x) && Number.isFinite(entry.y)) return `point:${Math.round(entry.x)}:${Math.round(entry.y)}`;
  return 'default';
}

function resolveChangeAnchor(/** @type {any} */ item) {
  const candidate = item?.point && typeof item.point === 'object' ? item.point : item?.anchor;
  if (!candidate || !Number.isFinite(candidate.x) || !Number.isFinite(candidate.y)) return undefined;
  return {
    x: Math.max(0, Math.min(1, candidate.x)),
    y: Math.max(0, Math.min(1, candidate.y)),
  };
}

function resolveChangeSelector(/** @type {any} */ item) {
  if (typeof item?.selector === 'string' && item.selector.trim()) return item.selector.trim();
  if (typeof item?.anchor?.selector === 'string' && item.anchor.selector.trim()) return item.anchor.selector.trim();
  if (typeof item?.anchor?.target === 'string' && item.anchor.target.trim()) return item.anchor.target.trim();
  if (typeof item?.anchor?.target?.css === 'string' && item.anchor.target.css.trim()) return item.anchor.target.css.trim();
  return undefined;
}

function isUnfinishedChangeItem(/** @type {any} */ item) {
  return Boolean(
    item
    && item.status !== 'done'
    && item.status !== 'verified'
    && item.status !== 'replied'
    && !item.legacyResolved,
  );
}

function isActiveTaskChangeItem(/** @type {any} */ item) {
  if (!item || item.removedFromSource || item.legacyResolved) return false;
  return item.status === 'notified'
    || item.status === 'acked'
    || item.status === 'queued'
    || item.status === 'processing'
    || (item.status === 'pending' && Boolean(item.activeBatchId));
}

function stripConnectedLocatorFields(/** @type {any} */ conn) {
  if (!conn || typeof conn !== 'object') return {};
  const {
    boardId: _boardId,
    sceneId: _sceneId,
    currentSceneId: _currentSceneId,
    targets: _targets,
    itemId: _itemId,
    batchId: _batchId,
    selector: _selector,
    anchor: _anchor,
    route: _route,
    x: _x,
    y: _y,
    ...rest
  } = conn;
  return rest;
}

/**
 * 结合实时 Presence、已连接 Agent 身份与修改单批次状态，推导画布上应展示的协作光标列表。
 * 对活跃的 orca-direct 直发批次（已收到宿主回执且尚未结算），自动补齐对应工作态光标定位。
 */
export function deriveAgentCursors(/** @type {any} */ {
  presenceAgents = noAgents,
  connectedAgents = noAgents,
  changeItems = noAgents,
  changeBatches = noAgents,
} = {}) {
  const connectedById = new Map((connectedAgents ?? []).filter((/** @type {any} */ a) => a?.agentId).map((/** @type {any} */ a) => [a.agentId, a]));
  const itemsById = new Map((changeItems ?? []).filter((/** @type {any} */ item) => item?.id).map((/** @type {any} */ item) => [item.id, item]));
  const seenAgentIds = new Set();
  const list = [];

  for (const raw of presenceAgents ?? []) {
    if (!raw?.agentId) continue;
    seenAgentIds.add(raw.agentId);
    const conn = connectedById.get(raw.agentId);
    const linkedItem = raw.itemId ? itemsById.get(raw.itemId) : null;
    const anchor = raw.anchor ?? resolveChangeAnchor(linkedItem);
    const selector = raw.selector ?? resolveChangeSelector(linkedItem);
    const enrichedTargets = Array.isArray(raw.targets) && raw.targets.length > 0
      ? raw.targets.filter(Boolean).map((/** @type {any} */ target) => {
          const item = target.itemId ? itemsById.get(target.itemId) : null;
          const tAnchor = target.anchor ?? resolveChangeAnchor(item);
          const tSelector = target.selector ?? resolveChangeSelector(item);
          const tRoute = target.route ?? item?.route;
          return {
            ...target,
            ...(tSelector ? { selector: tSelector } : {}),
            ...(tAnchor ? { anchor: tAnchor } : {}),
            ...(tRoute ? { route: tRoute } : {}),
            targetKey: deriveCursorTargetKey(target),
          };
        })
      : undefined;
    const connMeta = stripConnectedLocatorFields(conn);
    const hasRawTarget = Boolean(raw.boardId || raw.sceneId || raw.currentSceneId || (Array.isArray(raw.targets) && raw.targets.length > 0));
    const entry = {
      ...connMeta,
      ...raw,
      ...(!hasRawTarget && conn?.currentSceneId ? { currentSceneId: conn.currentSceneId } : {}),
      agentType: raw.agentType ?? conn?.agentType ?? null,
      clientInfo: raw.clientInfo ?? conn?.clientInfo ?? null,
      name: raw.name || conn?.name || raw.agentId,
      color: raw.color ?? conn?.color,
      ...(selector ? { selector } : {}),
      ...(anchor ? { anchor } : {}),
      ...(raw.route || linkedItem?.route ? { route: raw.route ?? linkedItem?.route } : {}),
      ...(enrichedTargets ? { targets: enrichedTargets } : {}),
      fromChangeSheet: Boolean(raw.itemId || raw.batchId),
    };
    list.push(entry);
  }

  const activeDirectByAgent = new Map();
  for (const batch of changeBatches ?? []) {
    if (
      !batch
      || batch.dispatchOptions?.dispatchMode !== 'orca-direct'
      || !['notified', 'acked'].includes(batch.status)
      || !batch.hasHostReceipt
    ) {
      continue;
    }
    const agentId = batch.agentId || `orca-direct:${batch.batchId}`;
    if (seenAgentIds.has(agentId)) continue;
    const existing = activeDirectByAgent.get(agentId);
    if (!existing || (existing.status !== 'acked' && batch.status === 'acked')) {
      activeDirectByAgent.set(agentId, batch);
    }
  }

  for (const [agentId, batch] of activeDirectByAgent) {
    const conn = connectedById.get(agentId);
    const connMeta = stripConnectedLocatorFields(conn);
    const frozenItems = Array.isArray(batch.frozenItems) ? batch.frozenItems : [];
    const hydratedBatchItems = frozenItems.map((/** @type {any} */ fi) => (fi?.id ? (itemsById.get(fi.id) ?? fi) : fi)).filter(Boolean);
    const unfinishedItems = hydratedBatchItems.filter(isUnfinishedChangeItem);
    const targetItem = unfinishedItems[0] ?? hydratedBatchItems[0] ?? null;
    const targetIsSceneOnly = Boolean(targetItem?.targetType === 'scene' && !targetItem?.boardId);
    const boardId = targetIsSceneOnly
      ? undefined
      : (targetItem?.boardId ?? targetItem?.sceneId ?? (Array.isArray(batch.sceneIds) ? batch.sceneIds[0] : undefined));
    const sceneId = targetItem?.sceneId ?? (!boardId && Array.isArray(batch.sceneIds) ? batch.sceneIds[0] : undefined);
    if (!boardId && !sceneId) continue;
    const action = batch.status === 'acked' ? 'editing' : 'thinking';
    const anchor = resolveChangeAnchor(targetItem);
    const selector = resolveChangeSelector(targetItem);
    const targets = unfinishedItems.length > 0
      ? unfinishedItems.slice(0, 20).map((/** @type {any} */ item) => {
          const itemIsSceneOnly = Boolean(item.targetType === 'scene' && !item.boardId);
          const tBoardId = itemIsSceneOnly ? undefined : (item.boardId ?? item.sceneId ?? boardId);
          const tSceneId = item.sceneId ?? (!tBoardId ? sceneId : undefined);
          const tAnchor = resolveChangeAnchor(item);
          const tSelector = resolveChangeSelector(item);
          const t = {
            ...(tBoardId ? { boardId: tBoardId } : {}),
            ...(tSceneId ? { sceneId: tSceneId } : {}),
            ...(item.id ? { itemId: item.id } : {}),
            ...(tSelector ? { selector: tSelector } : {}),
            ...(tAnchor ? { anchor: tAnchor } : {}),
            ...(item.route ? { route: item.route } : {}),
            action,
          };
          return { ...t, targetKey: deriveCursorTargetKey(t) };
        })
      : undefined;
    list.push({
      ...connMeta,
      agentId,
      agentType: conn?.agentType ?? null,
      clientInfo: conn?.clientInfo ?? null,
      name: conn?.name || batch.agentLabel || agentId,
      color: conn?.color,
      ...(boardId ? { boardId } : {}),
      ...(sceneId ? { sceneId } : {}),
      ...(targetItem?.id ? { itemId: targetItem.id } : {}),
      batchId: batch.batchId,
      ...(selector ? { selector } : {}),
      ...(anchor ? { anchor } : {}),
      ...(targetItem?.route ? { route: targetItem.route } : {}),
      ...(targets ? { targets } : {}),
      action,
      fromChangeSheet: true,
      connectionMode: 'orca-direct',
    });
  }

  for (const conn of connectedAgents ?? []) {
    if (!conn?.agentId) continue;
    if (seenAgentIds.has(conn.agentId)) continue;
    if (activeDirectByAgent.has(conn.agentId)) continue;
    if (conn.orcaState !== 'working') continue;
    const explicitSceneId = typeof conn.currentSceneId === 'string' && conn.currentSceneId.trim()
      ? conn.currentSceneId.trim()
      : null;
    if (!explicitSceneId && !conn.lastBoardId) continue;
    const connMeta = stripConnectedLocatorFields(conn);
    const matchedBoardId = explicitSceneId
      ? (conn.lastBoardId && conn.lastSceneId === explicitSceneId ? conn.lastBoardId : null)
      : conn.lastBoardId;
    const resolvedSceneId = explicitSceneId ?? conn.lastSceneId ?? null;
    seenAgentIds.add(conn.agentId);
    list.push({
      ...connMeta,
      agentId: conn.agentId,
      agentType: conn.agentType ?? null,
      clientInfo: conn.clientInfo ?? null,
      name: conn.name || conn.sessionTitle || conn.agentId,
      color: conn.color,
      ...(matchedBoardId ? { boardId: matchedBoardId } : {}),
      ...(resolvedSceneId ? { sceneId: resolvedSceneId } : {}),
      ...(explicitSceneId ? { currentSceneId: explicitSceneId } : {}),
      action: 'editing',
      fromChangeSheet: false,
      connectionMode: conn.connectionMode ?? null,
    });
  }

  const labeled = formatAgentSessionLabels(list);
  return assignAgentColors(labeled, []);
}

/**
 * 严格解析目标所属的顶层场景 ID：仅认 model.groupOf(boardId) 或显式命中 navEntries.id（含 0 画板空场景）。
 * 严禁复用 agentInScene 的 `!sceneId => true` 语义，杜绝全局无目标 Agent 点亮全部场景。
 */
export function resolveTargetSceneGroupId(/** @type {any} */ target, /** @type {any} */ model = null, /** @type {any} */ navEntryIdSet = null) {
  if (!target || typeof target !== 'object') return null;
  const isNavAllowed = (/** @type {any} */ id) => Boolean(
    id
    && typeof id === 'string'
    && !id.startsWith(':')
    && (!navEntryIdSet || navEntryIdSet.has(id)),
  );
  if (target.boardId && typeof model?.groupOf === 'function') {
    const groupId = model.groupOf(target.boardId);
    if (isNavAllowed(groupId)) return groupId;
  }
  if (target.sceneId && typeof target.sceneId === 'string') {
    const sceneId = target.sceneId;
    if (navEntryIdSet && navEntryIdSet.has(sceneId)) return sceneId;
    if (typeof model?.groupOf === 'function') {
      const groupFromBoard = model.groupOf(sceneId);
      if (isNavAllowed(groupFromBoard)) return groupFromBoard;
    }
    if (!navEntryIdSet && !sceneId.startsWith(':') && model?.groups?.has?.(sceneId)) {
      return sceneId;
    }
  }
  return null;
}

function resolveBoardTitle(/** @type {any} */ boardId, /** @type {any} */ target, /** @type {any} */ model) {
  if (typeof target?.boardTitle === 'string' && target.boardTitle.trim()) return target.boardTitle.trim();
  if (!boardId) return null;
  const board = model?.boards?.get?.(boardId);
  if (typeof board?.title === 'string' && board.title.trim()) return board.title.trim();
  return null;
}

function pickLatestUpdated(/** @type {any} */ entries) {
  let latest = null;
  for (const entry of entries) {
    if (!latest) {
      latest = entry;
      continue;
    }
    const entryTs = Number.isFinite(entry.updatedAt) ? entry.updatedAt : 0;
    const latestTs = Number.isFinite(latest.updatedAt) ? latest.updatedAt : 0;
    if (entryTs > latestTs || (entryTs === latestTs && entry.order >= latest.order)) {
      latest = entry;
    }
  }
  return latest;
}

function formatAgentSummaryLine(/** @type {any} */ agent) {
  const head = `${agent.name} · ${agent.label || agent.actionLabel}`;
  if (agent.boardTitles.length > 0) {
    return `${head}（${agent.boardTitles.join('、')}）`;
  }
  return head;
}

export function formatSceneActivityTooltip(/** @type {any} */ activity) {
  if (!activity?.active) return '';
  const lines = [];
  if (Array.isArray(activity.agents)) {
    for (const agent of activity.agents) {
      lines.push(formatAgentSummaryLine(agent));
    }
  }
  if (activity.hasBuildingBoard && lines.length === 0) {
    const names = Array.isArray(activity.buildingBoardTitles) ? activity.buildingBoardTitles.filter(Boolean) : [];
    lines.push(names.length > 0 ? `构建中（${names.join('、')}）` : '构建中');
  }
  return lines.join('；');
}

function collectNavEntries(/** @type {any} */ model, /** @type {any} */ navGroupsOverride, /** @type {any} */ navEntriesOverride) {
  const groups = Array.isArray(navGroupsOverride)
    ? navGroupsOverride
    : (Array.isArray(model?.navigation) ? model.navigation : []);
  if (Array.isArray(navEntriesOverride)) {
    return { groups, entries: navEntriesOverride };
  }
  const entries = groups.flatMap((/** @type {any} */ group) => (Array.isArray(group?.items) ? group.items : []));
  return { groups, entries };
}

function collectAuthoritativeAgentTargets(/** @type {any} */ {
  agent,
  changeItems = noAgents,
  changeBatches = noAgents,
  itemsById = null,
  model = null,
  navEntryIdSet = null,
}) {
  const sceneIds = new Set();
  const targets = /** @type {any[]} */ ([]);
  const seenKeys = new Set();
  const pushTarget = (/** @type {any} */ { boardId = null, sceneId = null, itemId = null, boardTitle = null }) => {
    const groupId = resolveTargetSceneGroupId({ boardId, sceneId }, model, navEntryIdSet);
    if (!groupId) return;
    sceneIds.add(groupId);
    const key = `${groupId}:${boardId ?? ''}:${itemId ?? ''}`;
    if (seenKeys.has(key)) return;
    seenKeys.add(key);
    targets.push({
      boardId: boardId ?? null,
      sceneId: groupId,
      itemId: itemId ?? null,
      boardTitle: boardTitle ?? null,
      action: agent.action,
      label: agent.label,
      updatedAt: Number.isFinite(agent.updatedAt) ? agent.updatedAt : 0,
    });
  };

  for (const batch of changeBatches ?? noAgents) {
    if (!batch || !['notified', 'acked'].includes(batch.status)) continue;
    const matchesBatch = batch.agentId === agent.agentId || (agent.batchId && batch.batchId === agent.batchId);
    if (!matchesBatch) continue;
    const frozen = Array.isArray(batch.frozenItems) ? batch.frozenItems : [];
    const hydrated = frozen.map((/** @type {any} */ fi) => (fi?.id ? (itemsById?.get(fi.id) ?? fi) : fi)).filter(Boolean);
    const activeItems = hydrated.filter(isUnfinishedChangeItem);
    if (activeItems.length > 0) {
      for (const item of activeItems) {
        const isSceneOnly = item.targetType === 'scene' && !item.boardId;
        pushTarget({
          boardId: isSceneOnly ? null : (item.boardId ?? item.sceneId ?? null),
          sceneId: item.sceneId ?? null,
          itemId: item.id ?? null,
        });
      }
      continue;
    }
    for (const rawId of batch.sceneIds ?? []) {
      if (!rawId) continue;
      const isBoard = Boolean(model?.boards?.has?.(rawId));
      pushTarget({ boardId: isBoard ? rawId : null, sceneId: rawId });
    }
  }

  for (const item of changeItems ?? noAgents) {
    if (!isActiveTaskChangeItem(item)) continue;
    const matchesItem = item.handledBy === agent.agentId
      || item.agentId === agent.agentId
      || (agent.itemId && item.id === agent.itemId);
    if (!matchesItem) continue;
    const isSceneOnly = item.targetType === 'scene' && !item.boardId;
    pushTarget({
      boardId: isSceneOnly ? null : (item.boardId ?? item.sceneId ?? null),
      sceneId: item.sceneId ?? null,
      itemId: item.id ?? null,
    });
  }

  return { sceneIds, targets };
}

function expandTargetEntries(/** @type {any} */ agent, /** @type {any} */ {
  changeItems = noAgents,
  changeBatches = noAgents,
  itemsById = null,
  model = null,
  navEntryIdSet = null,
} = {}) {
  const updatedAt = Number.isFinite(agent.updatedAt) ? agent.updatedAt : 0;
  const rawTargets = (Array.isArray(agent.targets) && agent.targets.length > 0)
    ? agent.targets.filter(Boolean).map((/** @type {any} */ target) => ({
        boardId: target.boardId ?? null,
        sceneId: target.currentSceneId ?? target.sceneId ?? null,
        itemId: target.itemId ?? null,
        boardTitle: target.boardTitle ?? null,
        action: target.action ?? agent.action,
        label: target.label !== undefined ? target.label : agent.label,
        updatedAt: Number.isFinite(target.updatedAt) ? target.updatedAt : updatedAt,
      }))
    : [{
        boardId: agent.boardId ?? null,
        sceneId: agent.boardId ? (agent.sceneId ?? null) : (agent.currentSceneId ?? agent.sceneId ?? null),
        itemId: agent.itemId ?? null,
        boardTitle: agent.boardTitle ?? null,
        action: agent.action,
        label: agent.label,
        updatedAt,
      }];

  const authoritative = collectAuthoritativeAgentTargets({
    agent,
    changeItems,
    changeBatches,
    itemsById,
    model,
    navEntryIdSet,
  });
  const explicitCurrentSceneId = (typeof agent.currentSceneId === 'string' && agent.currentSceneId.trim())
    ? resolveTargetSceneGroupId({ sceneId: agent.currentSceneId.trim() }, model, navEntryIdSet)
    : null;

  // 零 MCP 推断（orca-inferred）严禁将历史关联的 agent.groupIds 全量广播到其他空场景/新场景
  if (agent.source === 'orca-inferred') {
    if (authoritative.sceneIds.size > 0) {
      const matched = rawTargets.filter((/** @type {any} */ target) => {
        const gid = resolveTargetSceneGroupId(target, model, navEntryIdSet);
        return Boolean(gid && authoritative.sceneIds.has(gid));
      });
      return matched.length > 0 ? matched : authoritative.targets;
    }
    if (explicitCurrentSceneId) {
      const matched = rawTargets.filter((/** @type {any} */ target) => resolveTargetSceneGroupId(target, model, navEntryIdSet) === explicitCurrentSceneId);
      return matched.length > 0 ? matched : [{
        boardId: null,
        sceneId: explicitCurrentSceneId,
        itemId: null,
        boardTitle: null,
        action: agent.action,
        label: agent.label,
        updatedAt,
      }];
    }
    const concreteBoardTargets = rawTargets.filter((/** @type {any} */ target) => Boolean(
      target.boardId && resolveTargetSceneGroupId({ boardId: target.boardId }, model, navEntryIdSet),
    ));
    if (concreteBoardTargets.length > 0) {
      return concreteBoardTargets;
    }
    const distinctSceneIds = new Set(
      rawTargets.map((/** @type {any} */ target) => resolveTargetSceneGroupId(target, model, navEntryIdSet)).filter(Boolean),
    );
    if (distinctSceneIds.size > 1) {
      return [];
    }
    return rawTargets;
  }

  if (rawTargets.length === 1 && !rawTargets[0].boardId && !rawTargets[0].sceneId && authoritative.targets.length > 0) {
    return authoritative.targets;
  }

  if (rawTargets.length > 1) {
    if (authoritative.sceneIds.size > 0) {
      const filtered = rawTargets.filter((/** @type {any} */ target) => {
        if (target.boardId || target.itemId) return true;
        const gid = resolveTargetSceneGroupId(target, model, navEntryIdSet);
        return Boolean(gid && authoritative.sceneIds.has(gid));
      });
      if (filtered.length > 0) return filtered;
    } else if (explicitCurrentSceneId) {
      const filtered = rawTargets.filter((/** @type {any} */ target) => {
        if (target.boardId || target.itemId) return true;
        return resolveTargetSceneGroupId(target, model, navEntryIdSet) === explicitCurrentSceneId;
      });
      if (filtered.length > 0) return filtered;
    }
  }

  return rawTargets;
}

function isEmptySceneGroup(/** @type {any} */ model, /** @type {any} */ groupId) {
  if (!model || typeof model.scene !== 'function') return false;
  const resolved = model.scene(groupId);
  return Array.isArray(resolved?.boards) && resolved.boards.length === 0;
}

/**
 * 工作区唯一 AI 实时工作态派生选择器：
 * 一次性产出光标列表、画板流光集合、左侧场景 loading 环、折叠分类态与 0 画板空场景准备胶囊数据。
 * 公网评审模式（canCollaborateAgent === false）物理短路返回冻结空常量。
 */
export function deriveWorkspaceAgentActivity(/** @type {any} */ {
  canCollaborateAgent = true,
  presenceAgents = noAgents,
  connectedAgents = noAgents,
  changeItems = noAgents,
  changeBatches = noAgents,
  model = null,
  navGroups = null,
  navEntries = null,
} = {}) {
  if (canCollaborateAgent === false) {
    return EMPTY_WORKSPACE_AGENT_ACTIVITY;
  }

  const effectiveChangeBatches = Array.isArray(changeBatches) ? changeBatches : noAgents;
  const effectiveAgents = deriveAgentCursors({
    presenceAgents,
    connectedAgents,
    changeItems,
    changeBatches: effectiveChangeBatches,
  });

  const { groups, entries } = collectNavEntries(model, navGroups, navEntries);
  const navEntryIdSet = entries.length > 0 ? new Set(entries.map((/** @type {any} */ item) => item?.id).filter(Boolean)) : null;
  const entryTitleById = new Map(entries.filter((/** @type {any} */ item) => item?.id).map((/** @type {any} */ item) => [item.id, item.title || item.id]));

  const glowBoardIds = new Set();
  const workingByScene = new Map();
  const doneScenes = new Set();
  const buildingBoardsByScene = new Map();
  const itemsById = new Map((changeItems ?? noAgents).filter((/** @type {any} */ item) => item?.id).map((/** @type {any} */ item) => [item.id, item]));
  let orderSeq = 0;

  for (const agent of effectiveAgents) {
    if (!agent?.agentId) continue;
    const color = agentDisplayColor(agent);
    const brand = agent.brand ?? resolveAgentBrand(agent).brand;
    const brandLabel = agent.brandLabel ?? resolveAgentBrand(agent).label;
    const displayName = agent.displayName || brandLabel || agent.name || agent.agentId;

    for (const target of expandTargetEntries(agent, {
      changeItems,
      changeBatches: effectiveChangeBatches,
      itemsById,
      model,
      navEntryIdSet,
    })) {
      const action = target.action;
      const groupId = resolveTargetSceneGroupId(target, model, navEntryIdSet);

      if (action === 'done') {
        if (groupId) doneScenes.add(groupId);
        continue;
      }
      if (!isWorkingAction(action)) continue;

      if (target.boardId && (!model?.boards || model.boards.has(target.boardId))) glowBoardIds.add(target.boardId);
      if (!groupId) continue;

      const boardTitle = resolveBoardTitle(target.boardId, target, model);
      const actionLabel = AGENT_ACTION_TEXT[action] || AGENT_ACTION_TEXT.editing;
      const label = (typeof target.label === 'string' && target.label.trim()) ? target.label.trim() : actionLabel;
      const record = {
        agentId: agent.agentId,
        name: displayName,
        brand,
        brandLabel,
        color,
        action,
        actionLabel,
        label,
        boardId: target.boardId || null,
        boardTitle,
        sceneId: groupId,
        updatedAt: target.updatedAt,
        order: orderSeq++,
      };
      const list = workingByScene.get(groupId) ?? [];
      list.push(record);
      workingByScene.set(groupId, list);
    }
  }

  // 仅当存在活跃工作态认领该画板时才标记 building 元数据；无主孤儿 building 画板严禁点亮左侧场景环或外圈流光。
  if (model?.boards && typeof model.boards.values === 'function') {
    for (const board of model.boards.values()) {
      if (!board || board['x-agent-status'] !== 'building' || !board.id) continue;
      if (!glowBoardIds.has(board.id)) continue;
      const groupId = resolveTargetSceneGroupId({ boardId: board.id }, model, navEntryIdSet);
      if (!groupId) continue;
      const list = buildingBoardsByScene.get(groupId) ?? [];
      list.push({ id: board.id, title: board.title || null });
      buildingBoardsByScene.set(groupId, list);
    }
  }

  const allActiveSceneIds = new Set(workingByScene.keys());
  const sceneActivityById = /** @type {Record<string, any>} */ ({});
  const emptySceneAgentsById = /** @type {Record<string, any>} */ ({});

  for (const sceneId of allActiveSceneIds) {
    const rawEntries = workingByScene.get(sceneId) ?? [];
    const buildingBoards = buildingBoardsByScene.get(sceneId) ?? [];
    const hasBuildingBoard = buildingBoards.length > 0;
    const latest = pickLatestUpdated(rawEntries);
    const agentMap = new Map();

    for (const item of rawEntries) {
      let existing = agentMap.get(item.agentId);
      if (!existing) {
        existing = {
          agentId: item.agentId,
          name: item.name,
          brand: item.brand,
          brandLabel: item.brandLabel,
          color: item.color,
          action: item.action,
          actionLabel: item.actionLabel,
          label: item.label,
          boardIds: [],
          boardTitles: [],
          updatedAt: item.updatedAt,
          order: item.order,
        };
        agentMap.set(item.agentId, existing);
      } else if (item.updatedAt > existing.updatedAt || (item.updatedAt === existing.updatedAt && item.order >= existing.order)) {
        existing.action = item.action;
        existing.actionLabel = item.actionLabel;
        existing.label = item.label;
        existing.updatedAt = item.updatedAt;
        existing.order = item.order;
      }
      if (item.boardId && !existing.boardIds.includes(item.boardId)) {
        existing.boardIds.push(item.boardId);
      }
      if (item.boardTitle && !existing.boardTitles.includes(item.boardTitle)) {
        existing.boardTitles.push(item.boardTitle);
      }
    }

    const agentsList = [...agentMap.values()];
    const activity = {
      active: true,
      sceneId,
      primaryColor: latest?.color ?? null,
      agentCount: agentsList.length,
      agents: agentsList,
      hasBuildingBoard,
      buildingBoardTitles: buildingBoards.map((/** @type {any} */ board) => board.title).filter(Boolean),
      latestUpdatedAt: latest?.updatedAt ?? 0,
      tooltipText: '',
    };
    activity.tooltipText = formatSceneActivityTooltip(activity);
    sceneActivityById[sceneId] = activity;

    if (agentsList.length > 0 && isEmptySceneGroup(model, sceneId)) {
      emptySceneAgentsById[sceneId] = agentsList;
    }
  }

  const settledSceneIds = [...doneScenes].filter(sceneId => !allActiveSceneIds.has(sceneId));

  const categoryActivityById = /** @type {Record<string, any>} */ ({});
  for (const group of groups) {
    if (!group?.id || !Array.isArray(group.items)) continue;
    const activeChildren = [];
    const childEntries = [];
    const uniqueAgentIds = new Set();
    let latestColor = null;
    let latestTs = -1;
    let latestOrder = -1;
    let orderIdx = 0;

    for (const item of group.items) {
      const sceneAct = item?.id ? sceneActivityById[item.id] : null;
      if (!sceneAct?.active) continue;
      activeChildren.push({ id: item.id, title: item.title || entryTitleById.get(item.id) || item.id, activity: sceneAct });
      const raw = workingByScene.get(item.id) ?? [];
      for (const entry of raw) {
        uniqueAgentIds.add(entry.agentId);
        if (entry.updatedAt > latestTs || (entry.updatedAt === latestTs && entry.order >= latestOrder)) {
          latestTs = entry.updatedAt;
          latestOrder = entry.order;
          latestColor = entry.color;
        }
      }
      childEntries.push(`${item.title || item.id}（${sceneAct.tooltipText}）`);
      orderIdx += 1;
    }

    if (orderIdx === 0) continue;
    categoryActivityById[group.id] = {
      active: true,
      categoryId: group.id,
      primaryColor: latestColor,
      activeSceneIds: activeChildren.map(child => child.id),
      activeSceneTitles: activeChildren.map(child => child.title),
      agentCount: uniqueAgentIds.size,
      tooltipText: childEntries.join('；'),
    };
  }

  return {
    effectiveAgents,
    effectiveChangeBatches,
    sceneActivityById,
    categoryActivityById,
    emptySceneAgentsById,
    activeGlowBoardIds: [...glowBoardIds],
    activeSceneIds: [...allActiveSceneIds],
    activeCategoryIds: Object.keys(categoryActivityById),
    settledSceneIds,
  };
}
