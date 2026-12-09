import React from 'react';
import { Button } from '@astryxdesign/core/Button';
import { Tooltip } from '@astryxdesign/core/Tooltip';
import { agentAction } from './agent-presence';
import './agent-presence.css';

export function AgentStatusPill({ agents, onFollow }) {
  if (!agents.length) return null;
  return <aside data-agent-status-pill="" aria-label="活跃 Agent">
    <span className="agent-status-count">{agents.length} 位 Agent</span>
    <div className="agent-status-list">
      {agents.map(agent => {
        const detail = [agent.sceneTitle, agentAction(agent)].filter(Boolean).join(' · ');
        return <Tooltip key={agent.agentId} focusTrigger="always" content={detail}>
          <Button type="button" size="sm" variant="ghost" className="agent-status-button"
            data-agent-follow={agent.agentId} data-action={agent.action}
            label={agent.name + ' · ' + detail} onClick={() => onFollow(agent)}>
            <span className="agent-status-dot" style={{ '--agent-color': agent.color }} />
            <span className="agent-status-name">{agent.name}</span>
          </Button>
        </Tooltip>;
      })}
    </div>
  </aside>;
}
