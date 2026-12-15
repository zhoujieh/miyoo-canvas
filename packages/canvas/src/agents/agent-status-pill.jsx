import { MotionList, Presence } from '../ui/motion';
import React, { useEffect, useRef, useState } from 'react';
import { Tooltip } from '../ui/controls';
import { AgentBrandGlyph } from '../ui/icons';
import { agentAction } from './agent-presence';
import { agentDisplayColor } from './agent-palette.mjs';
import { agentAvatarInitial, formatAgentSessionLabels } from './agent-target.mjs';
import '../ui/agent-presence.css';

export const MAX_VISIBLE_AVATARS = 3;

function agentTooltipText(agent) {
  const displayName = agent.displayName || agent.brandLabel;
  if (!agent.working) {
    return displayName;
  }
  const detail = [agent.sceneTitle ?? agent.activeTarget, agentAction(agent)].filter(Boolean).join(' · ');
  return detail ? `${displayName} · ${detail}` : displayName;
}

function AgentAvatarFace({ agent, iconSize = 13 }) {
  if (agent.brand) {
    return <span className="agent-avatar-brand" aria-hidden="true">
      <AgentBrandGlyph brand={agent.brand} size={iconSize} />
    </span>;
  }
  return <span className="agent-avatar-initial" aria-hidden="true">{agentAvatarInitial(agent)}</span>;
}

export function AgentStatusPill({
  agents = [],
  onFollow,
  pickingTarget = false,
  onPickTarget,
  onCancelPick,
}) {
  const [overflowOpen, setOverflowOpen] = useState(false);
  const rootRef = useRef(null);
  const labeledAgents = formatAgentSessionLabels(agents);
  const visible = labeledAgents.slice(0, MAX_VISIBLE_AVATARS);
  const overflow = labeledAgents.slice(MAX_VISIBLE_AVATARS);
  const popoverOpen = pickingTarget || (overflowOpen && overflow.length > 0);
  const popoverAgents = pickingTarget ? labeledAgents.filter(agent => agent.canWake) : labeledAgents;

  useEffect(() => {
    if (!overflow.length && overflowOpen) setOverflowOpen(false);
  }, [overflow.length, overflowOpen]);

  useEffect(() => {
    if (!popoverOpen) return;
    const onPointerDown = event => {
      if (rootRef.current && !rootRef.current.contains(event.target)) {
        setOverflowOpen(false);
        if (pickingTarget) onCancelPick?.();
      }
    };
    const onKeyDown = event => {
      if (event.key === 'Escape') {
        setOverflowOpen(false);
        if (pickingTarget) onCancelPick?.();
      }
    };
    document.addEventListener('pointerdown', onPointerDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [popoverOpen, pickingTarget, onCancelPick]);

  function handleAgentClick(agent) {
    setOverflowOpen(false);
    if (pickingTarget) {
      if (agent.canWake) onPickTarget?.(agent);
      return;
    }
    onFollow?.(agent);
  }

  return <Presence show={Boolean(agents.length)} as="div" motion="fade" className="ui-agent-presence">
    <aside ref={rootRef} className="agent-avatar-stack-wrap" data-agent-status-pill="" data-agent-avatar-stack=""
      data-picking={pickingTarget || undefined} aria-label="已连接 Agent">
      <span className="agent-avatar-divider" aria-hidden="true" />
      <div className="agent-avatar-stack">
        <MotionList as="span" items={visible} motion="fade" animateInitial={false} itemKey={agent => agent.agentId} renderItem={agent => {
          const tip = agentTooltipText(agent);
          const color = agentDisplayColor(agent);
          return <Tooltip key={agent.agentId} focusTrigger="always" content={tip}>
            <button type="button" className="agent-avatar-button"
              data-agent-follow={agent.agentId}
              data-agent-brand={agent.brand || 'fallback'}
              data-action={agent.working ? (agent.action || 'editing') : 'idle'}
              data-working={agent.working ? 'true' : undefined}
              aria-label={tip}
              style={{ '--agent-color': color }}
              onClick={() => handleAgentClick(agent)}>
              <AgentAvatarFace agent={agent} iconSize={13} />
              {agent.working && <span className="agent-avatar-activity" aria-hidden="true" />}
            </button>
          </Tooltip>;
        }} />
        {overflow.length > 0 && (
          <Tooltip focusTrigger="always" content={overflow.map(a => a.displayName || a.brandLabel).join('、')}>
            <button type="button" className="agent-avatar-button agent-avatar-overflow"
              data-agent-overflow=""
              aria-expanded={popoverOpen}
              aria-label={`其余 ${overflow.length} 位 Agent`}
              onClick={() => setOverflowOpen(prev => !prev)}>
              <span>+{overflow.length}</span>
            </button>
          </Tooltip>
        )}
      </div>

      <Presence show={popoverOpen && popoverAgents.length > 0} motion="fast" className="agent-avatar-popover" role="menu">
        <div className="agent-avatar-popover-list">
          {popoverAgents.map(agent => {
            const color = agentDisplayColor(agent);
            const displayName = agent.displayName || agent.brandLabel;
            const detail = agent.working
              ? [agent.activeTarget ?? agent.sceneTitle, agentAction(agent)].filter(Boolean).join(' · ')
              : null;
            return <button key={agent.agentId} type="button" role="menuitem" className="agent-avatar-popover-item"
              data-agent-pick={agent.agentId}
              data-agent-brand={agent.brand || 'fallback'}
              style={{ '--agent-color': color }}
              onClick={() => handleAgentClick(agent)}>
              <span className="agent-avatar-button agent-avatar-button--sm" data-working={agent.working ? 'true' : undefined} aria-hidden="true">
                <AgentAvatarFace agent={agent} iconSize={12} />
                {agent.working && <span className="agent-avatar-activity" />}
              </span>
              <span className="agent-avatar-popover-meta">
                <span className="agent-avatar-popover-name">{displayName}</span>
                {detail && <span className="agent-avatar-popover-detail">{detail}</span>}
              </span>
            </button>;
          })}
        </div>
      </Presence>
    </aside>
  </Presence>;
}
