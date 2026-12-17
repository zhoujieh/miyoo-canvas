import React, { memo } from 'react';
import { Presence } from '../ui/motion';
import { AgentAuroraGlow } from './agent-aurora-glow';
import '../ui/agent-presence.css';

export const AgentElementGlow = memo(function AgentElementGlow({
  agentId,
  color,
  boardId,
  itemId,
  selector,
  box,
  active,
}) {
  const show = Boolean(active && box && box.w > 0 && box.h > 0);
  const style = box ? {
    '--agent-world-x': `${box.x}px`,
    '--agent-world-y': `${box.y}px`,
    '--agent-glow-w': `${box.w}px`,
    '--agent-glow-h': `${box.h}px`,
    '--agent-glow-radius': `${Number.isFinite(box.borderRadius) ? box.borderRadius : 10}px`,
    '--agent-color': color,
  } : undefined;

  return <Presence show={show} motion="fast" className="agent-element-glow-presence">
    {box && <div
      className="agent-element-glow"
      data-agent-glow={agentId}
      data-agent-item={itemId || undefined}
      data-agent-selector={selector || undefined}
      data-board-id={boardId || undefined}
      style={style}
    >
      <div className="agent-element-aurora-inner" aria-hidden="true">
        <AgentAuroraGlow
          active={show}
          variant="element"
          width={box.w}
          height={box.h}
          borderRadius={box.borderRadius}
          speed={0.95}
        />
      </div>
    </div>}
  </Presence>;
});

export function AgentElementGlowLayer({ targets = [] }) {
  if (!targets.length) return null;
  return <div className="agent-element-glow-layer" data-agent-glow-layer="" aria-hidden="true">
    {targets.map(target => <AgentElementGlow
      key={target.agentId}
      agentId={target.agentId}
      color={target.color}
      boardId={target.boardId}
      itemId={target.itemId}
      selector={target.selector}
      box={target.box}
      active={target.active}
    />)}
  </div>;
}
