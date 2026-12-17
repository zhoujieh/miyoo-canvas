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

export function agentInScene(agent, scene) {
  if (!scene) return false;
  if (agent.boardId && Array.isArray(scene.boards)) {
    return scene.boards.some(board => board.id === agent.boardId);
  }
  if (!agent.sceneId || agent.sceneId === scene.id) return true;
  return Array.isArray(scene.boards) && scene.boards.some(board => board.id === agent.sceneId);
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
    const targetItem = hydratedBatchItems.find(isUnfinishedChangeItem) ?? hydratedBatchItems[0] ?? null;
    const boardId = targetItem?.boardId ?? targetItem?.sceneId ?? (Array.isArray(batch.sceneIds) ? batch.sceneIds[0] : undefined);
    if (!boardId) continue;
    const anchor = resolveChangeAnchor(targetItem);
    const selector = resolveChangeSelector(targetItem);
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
      action: batch.status === 'acked' ? 'editing' : 'thinking',
      fromChangeSheet: true,
      connectionMode: 'orca-direct',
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

export function boardWork(board, agents = noAgents, changeBatches = noAgents) {
  const list = Array.isArray(agents) ? agents : noAgents;
  const activeRaw = list.filter(agent => agent.boardId === board.id && agent.action !== 'idle');
  if (activeRaw.length) {
    const formatted = formatAgentSessionLabels(list);
    const active = formatted.filter(agent => agent.boardId === board.id && agent.action !== 'idle');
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
