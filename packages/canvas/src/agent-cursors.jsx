import React, { memo, useLayoutEffect, useMemo, useRef } from 'react';
import { PerfectCursor } from 'perfect-cursors';
import { agentAction, cursorWorldPoint } from './agent-presence';
import './agent-presence.css';

const AgentCursor = memo(function AgentCursor({ id, name, color, action, label, x, y }) {
  const element = useRef(null);
  const smoothing = useRef(null);

  useLayoutEffect(() => {
    const node = element.current;
    const media = matchMedia('(prefers-reduced-motion: reduce)');
    const paint = ([x, y]) => {
      if (element.current !== node || !Number.isFinite(x) || !Number.isFinite(y)) return;
      node.style.setProperty('--agent-world-x', x + 'px');
      node.style.setProperty('--agent-world-y', y + 'px');
    };
    let cursor;
    let point;
    function reset() {
      cursor?.dispose();
      const next = new PerfectCursor(value => {
        if (cursor === next && !media.matches) paint(value);
      });
      cursor = next;
      if (point) {
        if (media.matches) paint(point);
        else cursor.addPoint(point);
      }
    }
    reset();
    smoothing.current = next => {
      point = next;
      if (media.matches) paint(next);
      else cursor.addPoint(next);
    };
    media.addEventListener('change', reset);
    return () => {
      media.removeEventListener('change', reset);
      cursor.dispose();
      cursor = undefined;
    };
  }, []);

  useLayoutEffect(() => { smoothing.current([x, y]); }, [x, y]);

  return <div ref={element} className="agent-cursor" data-agent-cursor={id} data-action={action} style={{ '--agent-color': color }}>
    <svg className="agent-pointer" width="22" height="24" viewBox="0 0 22 24" fill="none">
      <path d="M2 2.5 19.3 11l-8 1.8-3.6 7.5L2 2.5Z" strokeLinejoin="round" />
    </svg>
    <span className="agent-cursor-title"><strong>{name}</strong><span>{agentAction({ action, label })}</span></span>
  </div>;
});

export function AgentCursorsLayer({ agents, scene }) {
  const boards = useMemo(() => new Map(scene.boards.map(board => [board.id, board])), [scene.boards]);
  if (!agents.length) return null;
  return <div className="agent-cursors-layer" aria-hidden="true">
    {agents.map(agent => {
      const point = cursorWorldPoint(agent, scene, boards.get(agent.boardId));
      return point && <AgentCursor key={agent.agentId} id={agent.agentId} name={agent.name} color={agent.color}
        action={agent.action} label={agent.label} x={point[0]} y={point[1]} />;
    })}
  </div>;
}
