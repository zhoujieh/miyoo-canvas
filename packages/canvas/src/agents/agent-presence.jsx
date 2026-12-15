import React, { useCallback, useState } from 'react';
import { agentDisplayColor, assignAgentColors } from './agent-palette.mjs';
import { formatAgentSessionLabels } from './agent-target.mjs';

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
  if (typeof item?.anchor?.target === 'string' && item.anchor.target.trim()) return item.anchor.target.trim();
  return undefined;
}

/**
 * 结合实时 Presence、已连接 Agent 身份与修改单批次状态，推导画布上应展示的协作光标列表。
 */
export function deriveAgentCursors({
  presenceAgents = noAgents,
  connectedAgents = noAgents,
  changeItems = noAgents,
  changeBatches = noAgents,
} = {}) {
  const connectedById = new Map((connectedAgents ?? []).filter(a => a?.agentId).map(a => [a.agentId, a]));
  const itemsById = new Map((changeItems ?? []).filter(item => item?.id).map(item => [item.id, item]));
  const presenceById = new Map();
  const list = [];

  for (const raw of presenceAgents ?? []) {
    if (!raw?.agentId) continue;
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
    presenceById.set(raw.agentId, entry);
    list.push(entry);
  }

  // 若服务端尚未推送 presence（或本地测试直接传入修改单状态），对已接单（acked）的批次/条目自动推导光标。
  const derivedIds = new Set();
  for (const batch of changeBatches ?? []) {
    if (!batch?.agentId || batch.status !== 'acked' || presenceById.has(batch.agentId) || derivedIds.has(batch.agentId)) continue;
    const batchItems = (batch.frozenItems ?? []).map(fi => {
      const live = itemsById.get(fi.id);
      return live ? { ...fi, ...live } : fi;
    });
    const activeItem = batchItems.find(item => item.status !== 'done' && item.status !== 'verified' && !item.legacyResolved);
    if (!activeItem) continue;
    const conn = connectedById.get(batch.agentId);
    const anchor = resolveChangeAnchor(activeItem);
    const selector = resolveChangeSelector(activeItem);
    derivedIds.add(batch.agentId);
    list.push({
      ...conn,
      agentId: batch.agentId,
      agentType: conn?.agentType ?? null,
      clientInfo: conn?.clientInfo ?? null,
      name: conn?.name || batch.agentLabel || batch.agentId,
      color: conn?.color,
      boardId: activeItem.boardId ?? activeItem.sceneId,
      sceneId: activeItem.sceneId,
      itemId: activeItem.id,
      batchId: batch.batchId,
      ...(selector ? { selector } : {}),
      ...(anchor ? { anchor, x: anchor.x, y: anchor.y } : {}),
      ...(activeItem.route ? { route: activeItem.route } : {}),
      action: 'editing',
      fromChangeSheet: true,
    });
  }

  for (const item of changeItems ?? []) {
    if (item?.status !== 'acked' || item.legacyResolved) continue;
    const agentId = item.handledBy;
    if (!agentId || presenceById.has(agentId) || derivedIds.has(agentId)) continue;
    const conn = connectedById.get(agentId);
    const anchor = resolveChangeAnchor(item);
    const selector = resolveChangeSelector(item);
    derivedIds.add(agentId);
    list.push({
      ...conn,
      agentId,
      agentType: conn?.agentType ?? null,
      clientInfo: conn?.clientInfo ?? null,
      name: conn?.name || agentId,
      color: conn?.color,
      boardId: item.boardId ?? item.sceneId,
      sceneId: item.sceneId,
      itemId: item.id,
      batchId: item.activeBatchId ?? undefined,
      ...(selector ? { selector } : {}),
      ...(anchor ? { anchor, x: anchor.x, y: anchor.y } : {}),
      ...(item.route ? { route: item.route } : {}),
      action: 'editing',
      fromChangeSheet: true,
    });
  }

  const labeled = formatAgentSessionLabels(list);
  return assignAgentColors(labeled, []);
}

export function resolveElementWorldBox({ rect, viewport, board, plane = null, contentNode = null } = {}) {
  if (!rect || !viewport || !(viewport.w > 0) || !(viewport.h > 0)) return null;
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
      return {
        x: (left - planeRect.left - camX) / zoom,
        y: (top - planeRect.top - camY) / zoom,
        w: width / zoom,
        h: height / zoom,
      };
    }
  }
  if (!board) return null;
  return {
    x: board.x + (rect.x / viewport.w) * board.w,
    y: board.y + (rect.y / viewport.h) * board.h,
    w: (rect.w / viewport.w) * board.w,
    h: (rect.h / viewport.h) * board.h,
  };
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
      return [board.x + Math.min(28, board.w * 0.12), board.y + Math.min(28, board.h * 0.12)];
    }
    return cursorWorldPoint(agent, scene, board);
  }
  return cursorWorldPoint(agent, scene, board);
}

export function boardWork(board, agents) {
  const active = agents.filter(agent => agent.boardId === board.id && agent.action !== 'idle');
  const agent = active.at(-1);
  if (agent) return { color: agentDisplayColor(agent), text: agent.name + ' · ' + actionText[agent.action], title: active.map(item => item.name).join('、') };
  if (board['x-agent-status'] === 'building') return { text: '构建中' };
}

export function AgentBoardSkeleton() {
  return <section className="agent-board-skeleton" role="status">
    <span className="agent-skeleton-preview" aria-hidden="true" />
    <span className="agent-skeleton-lines" aria-hidden="true" />
    <span>正在生成…</span>
  </section>;
}
