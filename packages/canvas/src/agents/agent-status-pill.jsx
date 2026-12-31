// @ts-check
import { MotionList, Presence } from '../ui/motion';
import React, { useEffect, useRef, useState } from 'react';
import { Tooltip } from '../ui/workspace-controls';
import { AgentBrandGlyph } from '../ui/icons';
import { SlidingHighlightList } from '../ui/sliding-highlight';
import { projectUrl } from '../lib/project-path.mjs';
import { AGENTS_API } from './agents-api.mjs';
import { parseBotAgentId, resolveBotAvatarUrl } from './agent-launch-model.mjs';
import { agentAction } from './agent-presence';
import { agentDisplayColor } from './agent-palette.mjs';
import { agentAvatarInitial, formatAgentSessionLabels, resolveAgentBrand } from './agent-target.mjs';
import '../ui/agent-presence.css';

export const MAX_VISIBLE_AVATARS = 3;

export function agentTooltipText(/** @type {any} */ agent) {
  const displayName = agent.displayName || agent.brandLabel;
  const base = agent.sessionTitle ? `${displayName} · ${agent.sessionTitle}` : displayName;
  if (!agent.working) {
    return base;
  }
  const target = agent.sceneTitle ?? agent.activeTarget;
  const dedupedTarget = target && base.includes(target) ? '' : target;
  const detail = [dedupedTarget, agentAction(agent)].filter(Boolean).join(' · ');
  return detail ? `${base} · ${detail}` : base;
}

export function formatAgentsSummary(/** @type {any} */ agents = []) {
  const labeled = formatAgentSessionLabels(agents);
  return labeled.map((/** @type {any} */ agent) => {
    const name = agent.displayName || agent.brandLabel;
    return agent.sessionTitle ? `${name}（${agent.sessionTitle}）` : name;
  }).filter(Boolean).join('、');
}

function AgentAvatarFace(/** @type {any} */ { agent, iconSize = 13 }) {
  if (agent.brand) {
    return <span className="agent-avatar-brand" aria-hidden="true">
      <AgentBrandGlyph brand={agent.brand} size={iconSize} />
    </span>;
  }
  return <span className="agent-avatar-initial" aria-hidden="true">{agentAvatarInitial(agent)}</span>;
}

/**
 * 派单/发送入口按钮内的接单 Agent / Bot 图标；Bot 优先渲染圆形头像，失败或无图回退首字；未知目标时回退到默认通用图标。
 */
export function AgentTargetIcon(/** @type {any} */ { agent = null, size = 14, fallback = null }) {
  const isBot = Boolean(
    agent && (
      agent.kind === 'bot'
      || agent.connectionMode === 'bot'
      || agent.botId
      || parseBotAgentId(agent.agentId)
    ),
  );
  const avatarUrl = isBot && agent?.avatarUrl !== null
    ? (resolveBotAvatarUrl(agent) || undefined)
    : undefined;
  const [avatarFailed, setAvatarFailed] = useState(false);

  useEffect(() => {
    setAvatarFailed(false);
  }, [avatarUrl]);

  if (!agent) return fallback;
  if (isBot) {
    const botId = agent.botId || agent.agentId || undefined;
    const botSize = Math.max(16, size + 4);
    const showImg = Boolean(avatarUrl && !avatarFailed);
    return (
      <span
        className={`agent-target-icon agent-target-icon--bot${showImg ? '' : ' agent-target-icon--bot-initial'}`}
        data-agent-kind="bot"
        data-bot-id={botId}
        data-agent-target-id={botId}
        style={/** @type {any} */ ({ '--agent-target-size': `${botSize}px` })}
        aria-hidden="true"
      >
        {showImg ? (
          <img
            src={avatarUrl}
            alt=""
            className="agent-target-bot-avatar"
            referrerPolicy="no-referrer"
            onError={() => setAvatarFailed(true)}
          />
        ) : (
          agentAvatarInitial(agent)
        )}
      </span>
    );
  }
  const brand = agent.brand ?? resolveAgentBrand(agent).brand;
  if (brand) {
    return <span className="agent-target-icon" data-agent-brand={brand}
      data-agent-target-id={agent.agentId || undefined} aria-hidden="true">
      <AgentBrandGlyph brand={brand} size={size} />
    </span>;
  }
  return <span className="agent-target-icon agent-target-icon--initial" data-agent-brand="fallback"
    data-agent-target-id={agent.agentId || undefined}
    data-agent-initial={agentAvatarInitial(agent)}
    style={/** @type {any} */ ({ '--agent-color': agentDisplayColor(agent) })} aria-hidden="true" />;
}

export function AgentAvatarStack(/** @type {any} */ {
  agents = [],
  maxVisible = MAX_VISIBLE_AVATARS,
  interactive = false,
  selectedAgentId = null,
  onSelectAgent = null,
}) {
  const [overflowOpen, setOverflowOpen] = useState(false);
  const rootRef = useRef(/** @type {any} */ (null));
  const labeledAgents = formatAgentSessionLabels(agents);
  const visible = labeledAgents.slice(0, maxVisible);
  const overflow = labeledAgents.slice(maxVisible);
  const canPick = interactive && labeledAgents.length > 1;
  const popoverOpen = interactive && overflowOpen && overflow.length > 0;

  useEffect(() => {
    if (!overflow.length && overflowOpen) setOverflowOpen(false);
  }, [overflow.length, overflowOpen]);

  useEffect(() => {
    if (!popoverOpen) return;
    const onPointerDown = (/** @type {any} */ event) => {
      if (rootRef.current && !rootRef.current.contains(event.target)) {
        setOverflowOpen(false);
      }
    };
    const onKeyDown = (/** @type {any} */ event) => {
      if (event.key === 'Escape') {
        setOverflowOpen(false);
      }
    };
    document.addEventListener('pointerdown', onPointerDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [popoverOpen]);

  if (!labeledAgents.length) return null;

  if (!interactive) {
    return <span className="agent-avatar-stack" data-agent-avatar-stack="" aria-hidden="true">
      {visible.map((/** @type {any} */ agent) => {
        const color = agentDisplayColor(agent);
        return <span key={agent.agentId} className="agent-avatar-button agent-avatar-static"
          data-agent-avatar={agent.agentId}
          data-agent-brand={agent.brand || 'fallback'}
          data-action={agent.working ? (agent.action || 'editing') : 'idle'}
          data-working={agent.working ? 'true' : undefined}
          style={/** @type {any} */ ({ '--agent-color': color })}>
          <AgentAvatarFace agent={agent} iconSize={12} />
          {agent.working && <span className="agent-avatar-activity" />}
        </span>;
      })}
      {overflow.length > 0 && (
        <span className="agent-avatar-button agent-avatar-static agent-avatar-overflow" data-agent-overflow="">
          <span>+{overflow.length}</span>
        </span>
      )}
    </span>;
  }

  return <div ref={rootRef} className="agent-avatar-stack-wrap" data-agent-status-pill="" data-agent-avatar-stack=""
    data-interactive={canPick || undefined}>
    <div className="agent-avatar-stack">
      <MotionList as="span" items={visible} motion="fade" animateInitial={false} itemKey={(/** @type {any} */ agent) => agent.agentId} renderItem={(/** @type {any} */ agent) => {
        const tip = agentTooltipText(agent);
        const color = agentDisplayColor(agent);
        const selectable = canPick && Boolean(agent.canWake);
        const selected = selectable && selectedAgentId === agent.agentId;
        const avatarNode = selectable ? (
          <button type="button" className="agent-avatar-button"
            data-agent-target={agent.agentId}
            data-agent-follow={agent.agentId}
            data-agent-brand={agent.brand || 'fallback'}
            data-action={agent.working ? (agent.action || 'editing') : 'idle'}
            data-working={agent.working ? 'true' : undefined}
            data-target-selected={selected ? 'true' : undefined}
            aria-pressed={selected}
            aria-label={tip}
            style={/** @type {any} */ ({ '--agent-color': color })}
            onClick={() => {
              setOverflowOpen(false);
              onSelectAgent?.(agent);
            }}>
            <AgentAvatarFace agent={agent} iconSize={12} />
            {agent.working && <span className="agent-avatar-activity" aria-hidden="true" />}
          </button>
        ) : (
          <span className="agent-avatar-button agent-avatar-static"
            data-agent-target={agent.agentId}
            data-agent-follow={agent.agentId}
            data-agent-brand={agent.brand || 'fallback'}
            data-action={agent.working ? (agent.action || 'editing') : 'idle'}
            data-working={agent.working ? 'true' : undefined}
            aria-label={tip}
            style={/** @type {any} */ ({ '--agent-color': color })}>
            <AgentAvatarFace agent={agent} iconSize={12} />
            {agent.working && <span className="agent-avatar-activity" aria-hidden="true" />}
          </span>
        );
        return <Tooltip key={agent.agentId} placement="above" focusTrigger="always" content={tip}>
          {avatarNode}
        </Tooltip>;
      }} />
      {overflow.length > 0 && (
        <Tooltip placement="above" focusTrigger="always" content={overflow.map((/** @type {any} */ a) => {
          const name = a.displayName || a.brandLabel;
          return a.sessionTitle ? `${name}（${a.sessionTitle}）` : name;
        }).join('、')}>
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

    <Presence show={popoverOpen && overflow.length > 0} motion="fast" className="agent-avatar-popover agent-avatar-popover--end ui-glass" role="menu">
      <SlidingHighlightList className="agent-avatar-popover-list" itemSelector=".agent-avatar-popover-item">
        {overflow.map((/** @type {any} */ agent) => {
          const color = agentDisplayColor(agent);
          const displayName = agent.displayName || agent.brandLabel;
          const detailParts = [
            agent.sessionTitle,
            agent.working ? [agent.activeTarget ?? agent.sceneTitle, agentAction(agent)].filter(Boolean).join(' · ') : null,
          ].filter(Boolean);
          const detail = detailParts.length ? detailParts.join(' · ') : null;
          const selectable = canPick && Boolean(agent.canWake);
          const selected = selectable && selectedAgentId === agent.agentId;
          return <button key={agent.agentId} type="button" role="menuitem" className="agent-avatar-popover-item"
            data-agent-pick={agent.agentId}
            data-agent-brand={agent.brand || 'fallback'}
            data-target-selected={selected ? 'true' : undefined}
            style={/** @type {any} */ ({ '--agent-color': color })}
            onClick={() => {
              setOverflowOpen(false);
              if (selectable) onSelectAgent?.(agent);
            }}>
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
      </SlidingHighlightList>
    </Presence>
  </div>;
}

const AGENT_REFRESH_THROTTLE_MS = 3000;
let lastAgentRefreshAt = 0;

/**
 * 节流触发一次 `/api/agents/refresh`，在悬停胶囊或展开切换列表时同步最新 Orca 会话标题。
 */
export function triggerAgentTitlesRefresh(minIntervalMs = AGENT_REFRESH_THROTTLE_MS) {
  if (typeof fetch !== 'function' || typeof window === 'undefined') return;
  const now = Date.now();
  if (now - lastAgentRefreshAt < minIntervalMs) return;
  lastAgentRefreshAt = now;
  void fetch(projectUrl(AGENTS_API.refresh), { method: 'POST' }).catch((/** @type {unknown} */ err) => {
    console.debug?.('[agent-status-pill] 刷新会话标题失败', err);
  });
}
