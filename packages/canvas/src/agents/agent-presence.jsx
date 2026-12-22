import React, { useCallback, useState } from 'react';
import { agentDisplayColor, assignAgentColors } from './agent-palette.mjs';
import { formatAgentSessionLabels, resolveAgentBrand } from './agent-target.mjs';

export const noAgents = [];
const actionText = {
  thinking: '思考中',
  generating: '构建中',
  editing: '修改中',
  reviewing: '评审中',
  queued: '排队中',
  done: '已完成',
  idle: '暂歇',
};

export const agentAction = agent => agent.label || actionText[agent.action] || actionText.editing;

export function useAgentPresence() {
  const [agents, setAgents] = useState(noAgents);
  const [connectedAgents, setConnectedAgents] = useState(noAgents);
  const receivePresence = useCallback(event => setAgents(previous => assignAgentColors(readPresence(event.data), previous)), []);
  const receiveAgents = useCallback(event => setConnectedAgents(previous => assignAgentColors(readPresence(event.data), previous)), []);
  const resetPresence = useCallback(() => {
    setAgents(noAgents);
    setConnectedAgents(noAgents);
  }, []);
  return { agents, connectedAgents, receivePresence, receiveAgents, resetPresence };
}

export function readPresence(data) {
  try {
    const { agents } = JSON.parse(data);
    return Array.isArray(agents) ? agents : noAgents;
  } catch {
    return noAgents;
  }
}

export function cursorWorldPoint(agent, scene, board) {
  if (!agentInScene(agent, scene)) return;
  if (agent.boardId) {
    if (!board) return;
    return [board.x + (agent.x ?? 0.5) * board.w, board.y + (agent.y ?? 0.5) * board.h];
  }
  if (Number.isFinite(agent.x) && Number.isFinite(agent.y)) return [agent.x, agent.y];
}

export function deriveCursorTargetKey(entry = {}) {
  if (typeof entry.targetKey === 'string' && entry.targetKey.trim()) return entry.targetKey.trim();
  if (entry.itemId) return `item:${entry.itemId}`;
  if (entry.boardId && entry.selector) return `selector:${entry.boardId}:${entry.selector}`;
  if (entry.boardId) return `board:${entry.boardId}`;
  if (entry.sceneId) return `scene:${entry.sceneId}`;
  if (Number.isFinite(entry.x) && Number.isFinite(entry.y)) return `point:${Math.round(entry.x)}:${Math.round(entry.y)}`;
  return 'default';
}

function stripTargetLocatorFields(agent) {
  if (!agent || typeof agent !== 'object') return {};
  const {
    boardId: _boardId,
    sceneId: _sceneId,
    itemId: _itemId,
    selector: _selector,
    anchor: _anchor,
    x: _x,
    y: _y,
    route: _route,
    targets: _targets,
    ...sessionFields
  } = agent;
  return sessionFields;
}

export function agentInScene(agent, scene) {
  if (!scene) return false;
  if (Array.isArray(agent.targets) && agent.targets.length > 0) {
    const base = stripTargetLocatorFields(agent);
    return agent.targets.some(target => target && agentInScene({ ...base, ...target }, scene));
  }
  if (agent.boardId && Array.isArray(scene.boards)) {
    return scene.boards.some(board => board.id === agent.boardId);
  }
  if (!agent.sceneId || agent.sceneId === scene.id) return true;
  return Array.isArray(scene.boards) && scene.boards.some(board => board.id === agent.sceneId);
}

/**
 * 将会话级 Agent 列表展开为 (agentId, targetKey) 光标项；
 * 单会话无 targets[] 时按顶层字段生成 1 项，向后兼容旧协议。
 */
export function expandAgentCursorTargets(agents = noAgents) {
  const list = Array.isArray(agents) ? agents : noAgents;
  const expanded = [];
  for (const agent of list) {
    if (!agent?.agentId) continue;
    const rawTargets = Array.isArray(agent.targets) && agent.targets.length > 0 ? agent.targets : null;
    if (!rawTargets) {
      const targetKey = deriveCursorTargetKey(agent);
      expanded.push({
        ...agent,
        targetKey,
        cursorKey: `${agent.agentId}::${targetKey}`,
      });
      continue;
    }
    const base = stripTargetLocatorFields(agent);
    const seenKeys = new Set();
    for (const target of rawTargets) {
      if (!target) continue;
      const targetKey = deriveCursorTargetKey(target);
      const cursorKey = `${agent.agentId}::${targetKey}`;
      if (seenKeys.has(cursorKey)) continue;
      seenKeys.add(cursorKey);
      expanded.push({
        ...base,
        ...target,
        agentId: agent.agentId,
        name: agent.name,
        displayName: agent.displayName,
        brand: agent.brand,
        brandLabel: agent.brandLabel,
        color: agent.color,
        displayColor: agent.displayColor,
        agentType: agent.agentType,
        clientInfo: agent.clientInfo,
        batchId: agent.batchId,
        fromChangeSheet: agent.fromChangeSheet,
        connectionMode: agent.connectionMode,
        action: target.action ?? agent.action,
        label: target.label !== undefined ? target.label : agent.label,
        targetKey,
        cursorKey,
        targets: undefined,
      });
    }
  }
  return expanded;
}

function resolveChangeAnchor(item) {
  const candidate = item?.point && typeof item.point === 'object' ? item.point : item?.anchor;
  if (!candidate || !Number.isFinite(candidate.x) || !Number.isFinite(candidate.y)) return undefined;
  return {
    x: Math.max(0, Math.min(1, candidate.x)),
    y: Math.max(0, Math.min(1, candidate.y)),
  };
}

function resolveChangeSelector(item) {
  if (typeof item?.selector === 'string' && item.selector.trim()) return item.selector.trim();
  if (typeof item?.anchor?.selector === 'string' && item.anchor.selector.trim()) return item.anchor.selector.trim();
  if (typeof item?.anchor?.target === 'string' && item.anchor.target.trim()) return item.anchor.target.trim();
  if (typeof item?.anchor?.target?.css === 'string' && item.anchor.target.css.trim()) return item.anchor.target.css.trim();
  return undefined;
}

const WORKING_CURSOR_ACTIONS = new Set(['thinking', 'editing', 'generating', 'queued']);

function isUnfinishedChangeItem(item) {
  return Boolean(
    item
    && item.status !== 'done'
    && item.status !== 'verified'
    && item.status !== 'replied'
    && !item.legacyResolved,
  );
}

/**
 * 结合实时 Presence、已连接 Agent 身份与修改单批次状态，推导画布上应展示的协作光标列表。
 * 对活跃的 orca-direct 直发批次（已收到宿主回执且尚未结算），自动补齐对应工作态光标定位。
 */
export function deriveAgentCursors({
  presenceAgents = noAgents,
  connectedAgents = noAgents,
  changeItems = noAgents,
  changeBatches = noAgents,
} = {}) {
  const connectedById = new Map((connectedAgents ?? []).filter(a => a?.agentId).map(a => [a.agentId, a]));
  const itemsById = new Map((changeItems ?? []).filter(item => item?.id).map(item => [item.id, item]));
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
      ? raw.targets.filter(Boolean).map(target => {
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
    const entry = {
      ...conn,
      ...raw,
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
    const frozenItems = Array.isArray(batch.frozenItems) ? batch.frozenItems : [];
    const hydratedBatchItems = frozenItems.map(fi => (fi?.id ? (itemsById.get(fi.id) ?? fi) : fi)).filter(Boolean);
    const unfinishedItems = hydratedBatchItems.filter(isUnfinishedChangeItem);
    const targetItem = unfinishedItems[0] ?? hydratedBatchItems[0] ?? null;
    const boardId = targetItem?.boardId ?? targetItem?.sceneId ?? (Array.isArray(batch.sceneIds) ? batch.sceneIds[0] : undefined);
    if (!boardId) continue;
    const action = batch.status === 'acked' ? 'editing' : 'thinking';
    const anchor = resolveChangeAnchor(targetItem);
    const selector = resolveChangeSelector(targetItem);
    const targets = unfinishedItems.length > 0
      ? unfinishedItems.slice(0, 20).map(item => {
          const tBoardId = item.boardId ?? item.sceneId ?? boardId;
          const tAnchor = resolveChangeAnchor(item);
          const tSelector = resolveChangeSelector(item);
          const t = {
            boardId: tBoardId,
            ...(item.sceneId ? { sceneId: item.sceneId } : {}),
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
      ...conn,
      agentId,
      agentType: conn?.agentType ?? null,
      clientInfo: conn?.clientInfo ?? null,
      name: conn?.name || batch.agentLabel || agentId,
      color: conn?.color,
      boardId,
      ...(targetItem?.sceneId ? { sceneId: targetItem.sceneId } : {}),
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
    if (!conn.lastBoardId) continue;
    seenAgentIds.add(conn.agentId);
    list.push({
      ...conn,
      agentId: conn.agentId,
      agentType: conn.agentType ?? null,
      clientInfo: conn.clientInfo ?? null,
      name: conn.name || conn.sessionTitle || conn.agentId,
      color: conn.color,
      boardId: conn.lastBoardId,
      ...(conn.lastSceneId ? { sceneId: conn.lastSceneId } : {}),
      action: 'editing',
      fromChangeSheet: false,
      connectionMode: conn.connectionMode ?? null,
    });
  }

  const labeled = formatAgentSessionLabels(list);
  return assignAgentColors(labeled, []);
}

export function resolveElementWorldBox({ rect, viewport, board, plane = null, contentNode = null, borderRadius } = {}) {
  if (!rect || !viewport || !(viewport.w > 0) || !(viewport.h > 0)) return null;
  let box = null;
  let radiusScale = board ? board.w / viewport.w : 1;
  if (plane && contentNode) {
    const planeRect = plane.getBoundingClientRect();
    const contentRect = contentNode.getBoundingClientRect();
    const style = getComputedStyle(plane);
    const camX = parseFloat(style.getPropertyValue('--miyoo-camera-x')) || 0;
    const camY = parseFloat(style.getPropertyValue('--miyoo-camera-y')) || 0;
    const zoom = parseFloat(style.getPropertyValue('--miyoo-camera-zoom')) || 1;
    if (contentRect.width > 0 && contentRect.height > 0 && zoom > 0) {
      const left = contentRect.left + (rect.x / viewport.w) * contentRect.width;
      const top = contentRect.top + (rect.y / viewport.h) * contentRect.height;
      const width = (rect.w / viewport.w) * contentRect.width;
      const height = (rect.h / viewport.h) * contentRect.height;
      radiusScale = (contentRect.width / zoom) / viewport.w;
      box = {
        x: (left - planeRect.left - camX) / zoom,
        y: (top - planeRect.top - camY) / zoom,
        w: width / zoom,
        h: height / zoom,
      };
    }
  }
  if (!box) {
    if (!board) return null;
    box = {
      x: board.x + (rect.x / viewport.w) * board.w,
      y: board.y + (rect.y / viewport.h) * board.h,
      w: (rect.w / viewport.w) * board.w,
      h: (rect.h / viewport.h) * board.h,
    };
  }
  const scaledRadius = Number.isFinite(borderRadius)
    ? Math.max(0, Math.min(32, borderRadius * radiusScale))
    : undefined;
  if (!board) return scaledRadius !== undefined ? { ...box, borderRadius: scaledRadius } : box;
  const x1 = Math.max(board.x, box.x);
  const y1 = Math.max(board.y, box.y);
  const x2 = Math.min(board.x + board.w, box.x + box.w);
  const y2 = Math.min(board.y + board.h, box.y + box.h);
  const w = x2 - x1;
  const h = y2 - y1;
  if (!(w > 0 && h > 0)) return null;
  return scaledRadius !== undefined ? { x: x1, y: y1, w, h, borderRadius: scaledRadius } : { x: x1, y: y1, w, h };
}

export function resolveAgentCursorPosition({ agent, scene, board, elementBox = null } = {}) {
  if (!agent || !agentInScene(agent, scene)) return undefined;
  if (elementBox && Number.isFinite(elementBox.x) && Number.isFinite(elementBox.y)) {
    const rawX = elementBox.x + Math.max(0, elementBox.w ?? 0) * 0.82;
    const rawY = elementBox.y + Math.max(0, elementBox.h ?? 0) * 0.82;
    if (board) {
      return [
        Math.max(board.x, Math.min(board.x + board.w, rawX)),
        Math.max(board.y, Math.min(board.y + board.h, rawY)),
      ];
    }
    return [rawX, rawY];
  }
  if (agent.boardId) {
    if (!board) return undefined;
    if (agent.anchor && Number.isFinite(agent.anchor.x) && Number.isFinite(agent.anchor.y)) {
      return [board.x + agent.anchor.x * board.w, board.y + agent.anchor.y * board.h];
    }
    if (Number.isFinite(agent.x) && Number.isFinite(agent.y)) {
      return [board.x + agent.x * board.w, board.y + agent.y * board.h];
    }
    if (agent.fromChangeSheet || agent.action === 'done' || agent.itemId || agent.batchId) {
      if (WORKING_CURSOR_ACTIONS.has(agent.action)) {
        return [board.x + board.w * 0.5, board.y + board.h * 0.46];
      }
      return [board.x + Math.min(28, board.w * 0.12), board.y + Math.min(28, board.h * 0.12)];
    }
    return cursorWorldPoint(agent, scene, board);
  }
  return cursorWorldPoint(agent, scene, board);
}

function activeActionOnBoard(agent, boardId) {
  if (!agent) return null;
  if (Array.isArray(agent.targets) && agent.targets.length > 0) {
    const matched = agent.targets.filter(t => t && t.boardId === boardId && (t.action ?? agent.action) !== 'idle');
    if (matched.length) {
      const working = matched.find(t => (t.action ?? agent.action) !== 'done') ?? matched[0];
      return working.action ?? agent.action;
    }
    return null;
  }
  if (agent.boardId === boardId && agent.action !== 'idle') return agent.action;
  return null;
}

/**
 * 收集当前应点亮整板光效的去重画板 ID 集合（同一画板最多叠加 1 层光效）。
 */
export function collectActiveGlowBoardIds(agents = noAgents, changeBatches = noAgents) {
  const boardIds = new Set();
  for (const agent of Array.isArray(agents) ? agents : noAgents) {
    if (!agent) continue;
    if (Array.isArray(agent.targets) && agent.targets.length > 0) {
      for (const target of agent.targets) {
        const action = target?.action ?? agent.action;
        if (target?.boardId && action !== 'idle' && action !== 'done') {
          boardIds.add(target.boardId);
        }
      }
      continue;
    }
    if (agent.boardId && agent.action !== 'idle' && agent.action !== 'done') {
      boardIds.add(agent.boardId);
    }
  }
  for (const batch of Array.isArray(changeBatches) ? changeBatches : noAgents) {
    if (
      !batch
      || batch.dispatchOptions?.dispatchMode !== 'orca-direct'
      || !['notified', 'acked'].includes(batch.status)
      || !batch.hasHostReceipt
    ) {
      continue;
    }
    for (const id of Array.isArray(batch.sceneIds) ? batch.sceneIds : []) {
      if (id) boardIds.add(id);
    }
    for (const fi of Array.isArray(batch.frozenItems) ? batch.frozenItems : []) {
      if (fi?.sceneId) boardIds.add(fi.sceneId);
    }
  }
  return [...boardIds];
}

export function boardWork(board, agents = noAgents, changeBatches = noAgents) {
  const list = Array.isArray(agents) ? agents : noAgents;
  const activeRaw = list.filter(agent => activeActionOnBoard(agent, board.id) !== null);
  if (activeRaw.length) {
    const formatted = formatAgentSessionLabels(list);
    const active = [];
    const seen = new Set();
    for (const item of formatted) {
      const boardAction = activeActionOnBoard(item, board.id);
      if (boardAction === null) continue;
      if (item.agentId && seen.has(item.agentId)) continue;
      if (item.agentId) seen.add(item.agentId);
      active.push({ ...item, action: boardAction });
    }
    const agent = active.at(-1);
    const name = agent.displayName || resolveAgentBrand(agent).label || agent.name;
    const action = actionText[agent.action] ?? actionText.editing;
    const title = active.map(item => {
      const itemName = item.displayName || resolveAgentBrand(item).label || item.name;
      const itemAction = actionText[item.action] ?? actionText.editing;
      return `${itemName} · ${itemAction}`;
    }).join('、');
    return {
      color: agentDisplayColor(agent),
      text: `${name} · ${action}`,
      title,
      agents: active.map((item, index) => ({
        ...item,
        agentId: item.agentId || `${item.name || item.brandLabel || 'agent'}-${index}`,
        working: true,
        color: agentDisplayColor(item),
      })),
    };
  }
  const directBatches = (Array.isArray(changeBatches) ? changeBatches : noAgents).filter(batch => (
    batch
    && batch.dispatchOptions?.dispatchMode === 'orca-direct'
    && ['notified', 'acked'].includes(batch.status)
    && batch.hasHostReceipt
    && (
      (Array.isArray(batch.sceneIds) && batch.sceneIds.includes(board.id))
      || (Array.isArray(batch.frozenItems) && batch.frozenItems.some(fi => fi?.sceneId === board.id))
    )
  ));
  if (directBatches.length) {
    const latest = directBatches.at(-1);
    const pseudo = { agentId: latest.agentId || 'orca-direct', name: latest.agentLabel || 'Agent' };
    const label = latest.agentLabel || 'Agent';
    return {
      color: agentDisplayColor(pseudo),
      text: `${label} · 处理中`,
      title: `${label} · 处理中（直发模式）`,
      agents: [],
    };
  }
  if (board['x-agent-status'] === 'building') return { text: '构建中' };
}

/**
 * 判断画板是否应渲染整板外圈流光：
 * 当画板处于 building、直发模式，或存在正在该画板工作的活跃 Agent（非 idle/done）时返回 true。
 */
export function shouldShowBoardGlow({ board, work } = {}) {
  if (!work) return false;
  if (board?.['x-agent-status'] === 'building') return true;
  const boardAgents = Array.isArray(work.agents) ? work.agents : noAgents;
  if (!boardAgents.length) return true;
  return boardAgents.some(agent => agent && agent.action !== 'idle' && agent.action !== 'done');
}

export function AgentBoardSkeleton() {
  return <section className="agent-board-skeleton" role="status">
    <span className="agent-skeleton-preview" aria-hidden="true" />
    <span className="agent-skeleton-lines" aria-hidden="true" />
    <span>正在生成…</span>
  </section>;
}
