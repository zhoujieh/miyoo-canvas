import React, { useCallback, useState } from 'react';
import { agentDisplayColor, assignAgentColors } from './agent-palette.mjs';

export const noAgents = [];
const actionText = {
  thinking: '思考中', generating: '构建中', editing: '编辑中', reviewing: '评审中', idle: '暂歇',
};

export const agentAction = agent => agent.label || actionText[agent.action] || actionText.editing;

export function useAgentPresence() {
  const [agents, setAgents] = useState(noAgents);
  const receivePresence = useCallback(event => setAgents(previous => assignAgentColors(readPresence(event.data), previous)), []);
  const resetPresence = useCallback(() => setAgents(noAgents), []);
  return { agents, receivePresence, resetPresence };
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
  return !agent.sceneId || agent.sceneId === scene.id;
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

export function animateAgentFocus(adapter, target, frame, done) {
  if (matchMedia('(prefers-reduced-motion: reduce)').matches) {
    adapter.setCamera(target);
    done();
    return;
  }
  const previous = adapter.getCamera();
  const start = performance.now();
  function animate(now) {
    const progress = Math.min(1, (now - start) / 240);
    const eased = 1 - (1 - progress) ** 3;
    adapter.setCamera({
      x: previous.x + (target.x - previous.x) * eased,
      y: previous.y + (target.y - previous.y) * eased,
      s: previous.s + (target.s - previous.s) * eased,
    });
    if (progress < 1) frame.current = requestAnimationFrame(animate);
    else done();
  }
  frame.current = requestAnimationFrame(animate);
}
