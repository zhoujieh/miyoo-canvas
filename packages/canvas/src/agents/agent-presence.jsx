import React, { useCallback, useState } from 'react';
import { agentDisplayColor, assignAgentColors } from './agent-palette.mjs';

export const noAgents = [];
const actionText = {
  thinking: '思考中', generating: '构建中', editing: '编辑中', reviewing: '评审中', idle: '暂歇',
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
