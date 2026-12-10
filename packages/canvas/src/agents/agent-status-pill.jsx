import { MotionList, Presence } from '../ui/motion';
import React from 'react';
import { Button, Tooltip } from '../ui/controls';
import { agentAction } from './agent-presence';
import { agentDisplayColor } from './agent-palette.mjs';
import '../ui/agent-presence.css';
import { Pill } from '../ui';

export function AgentStatusPill({ agents, onFollow }) {
  return <Presence show={Boolean(agents.length)} motion="fade" className="ui-agent-presence"><Pill as="aside" data-agent-status-pill="" aria-label="活跃 Agent">
    <span className="agent-status-count">{agents.length} 位 Agent</span>
    <div className="agent-status-list">
      <MotionList items={agents} motion="fade" animateInitial={false} itemKey={agent => agent.agentId} renderItem={agent => {
        const detail = [agent.sceneTitle, agentAction(agent)].filter(Boolean).join(' · ');
        return <Tooltip key={agent.agentId} focusTrigger="always" content={detail}>
          <Button type="button" size="sm" variant="ghost" className="agent-status-button"
            data-agent-follow={agent.agentId} data-action={agent.action}
            label={agent.name + ' · ' + detail} onClick={() => onFollow(agent)}>
            <span className="agent-status-dot" aria-hidden="true" style={{ '--agent-color': agentDisplayColor(agent) }} />
            <span className="agent-status-name">{agent.name}</span>
          </Button>
        </Tooltip>;
      }} />
    </div>
  </Pill></Presence>;
}
