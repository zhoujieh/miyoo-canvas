import { MotionList, Presence } from '../ui/motion';
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Button, IconButton, Tooltip } from '../ui/controls';
import { AgentBrandGlyph, Glyph } from '../ui/icons';
import { projectUrl } from '../canvas/project-path.mjs';
import { agentAction } from './agent-presence';
import { agentDisplayColor } from './agent-palette.mjs';
import { agentAvatarInitial, formatAgentSessionLabels, resolveAgentBrand } from './agent-target.mjs';
import {
  AgentGroupBindMenu,
  AgentLinkSessionsPanel,
  connectionModeLabel,
  formatAgentGroupTag,
} from './agent-session-manager';
import '../ui/agent-presence.css';

export const MAX_VISIBLE_AVATARS = 3;

export function agentTooltipText(agent) {
  const displayName = agent.displayName || agent.brandLabel;
  const base = agent.sessionTitle ? `${displayName} · ${agent.sessionTitle}` : displayName;
  if (!agent.working) {
    return base;
  }
  const detail = [agent.sceneTitle ?? agent.activeTarget, agentAction(agent)].filter(Boolean).join(' · ');
  return detail ? `${base} · ${detail}` : base;
}

export function formatAgentsSummary(agents = []) {
  const labeled = formatAgentSessionLabels(agents);
  return labeled.map(agent => {
    const name = agent.displayName || agent.brandLabel;
    return agent.sessionTitle ? `${name}（${agent.sessionTitle}）` : name;
  }).filter(Boolean).join('、');
}

function AgentAvatarFace({ agent, iconSize = 13 }) {
  if (agent.brand) {
    return <span className="agent-avatar-brand" aria-hidden="true">
      <AgentBrandGlyph brand={agent.brand} size={iconSize} />
    </span>;
  }
  return <span className="agent-avatar-initial" aria-hidden="true">{agentAvatarInitial(agent)}</span>;
}

/**
 * 派单/发送入口按钮内的接单 Agent 图标；未知目标时回退到默认通用图标。
 */
export function AgentTargetIcon({ agent = null, size = 14, fallback = null }) {
  if (!agent) return fallback;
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
    style={{ '--agent-color': agentDisplayColor(agent) }} aria-hidden="true" />;
}

export function AgentAvatarStack({
  agents = [],
  maxVisible = MAX_VISIBLE_AVATARS,
  interactive = false,
  selectedAgentId = null,
  onSelectAgent = null,
}) {
  const [overflowOpen, setOverflowOpen] = useState(false);
  const rootRef = useRef(null);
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
    const onPointerDown = event => {
      if (rootRef.current && !rootRef.current.contains(event.target)) {
        setOverflowOpen(false);
      }
    };
    const onKeyDown = event => {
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
      {visible.map(agent => {
        const color = agentDisplayColor(agent);
        return <span key={agent.agentId} className="agent-avatar-button agent-avatar-static"
          data-agent-avatar={agent.agentId}
          data-agent-brand={agent.brand || 'fallback'}
          data-action={agent.working ? (agent.action || 'editing') : 'idle'}
          data-working={agent.working ? 'true' : undefined}
          style={{ '--agent-color': color }}>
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
      <MotionList as="span" items={visible} motion="fade" animateInitial={false} itemKey={agent => agent.agentId} renderItem={agent => {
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
            style={{ '--agent-color': color }}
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
            style={{ '--agent-color': color }}>
            <AgentAvatarFace agent={agent} iconSize={12} />
            {agent.working && <span className="agent-avatar-activity" aria-hidden="true" />}
          </span>
        );
        return <Tooltip key={agent.agentId} placement="above" focusTrigger="always" content={tip}>
          {avatarNode}
        </Tooltip>;
      }} />
      {overflow.length > 0 && (
        <Tooltip placement="above" focusTrigger="always" content={overflow.map(a => {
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

    <Presence show={popoverOpen && overflow.length > 0} motion="fast" className="agent-avatar-popover agent-avatar-popover--end" role="menu">
      <div className="agent-avatar-popover-list">
        {overflow.map(agent => {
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
            style={{ '--agent-color': color }}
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
      </div>
    </Presence>
  </div>;
}

export function AgentStatusPill({
  agents = [],
  interactive = false,
  selectedAgentId = null,
  onSelectAgent = null,
  onFollow = null,
}) {
  return <AgentAvatarStack
    agents={agents}
    interactive={interactive}
    selectedAgentId={selectedAgentId}
    onSelectAgent={onSelectAgent ?? onFollow}
  />;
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
  void fetch(projectUrl('/api/agents/refresh'), { method: 'POST' }).catch(() => {});
}

export function resetAgentRefreshThrottleForTest() {
  lastAgentRefreshAt = 0;
}

function AgentSessionRowContent({ agent, showCheck = false, checked = false, groupTitleMap = null, showSessionMeta = false }) {
  const title = agent.sessionTitle || agent.displayName || agent.brandLabel;
  const working = Boolean(agent.working || agent.launching);
  const mode = agent.connectionMode || 'mcp';
  const statusLabel = showSessionMeta
    ? connectionModeLabel(agent)
    : (agent.launching
      ? (agent.action === 'thinking' ? '思考中' : '启动中')
      : (mode === 'orca-direct' ? '直发模式' : (working ? '修改中' : '空闲')));
  const groupIds = Array.isArray(agent.groupIds) ? agent.groupIds : [];
  return <>
    <AgentTargetIcon agent={agent} size={14} />
    <span className="agent-hover-popover-main">
      <span className="agent-hover-popover-head">
        <span className="agent-hover-popover-title">{title}</span>
        <span className="agent-hover-popover-status" data-working={working ? 'true' : 'false'} data-connection-mode={mode}>
          {statusLabel}
        </span>
      </span>
      {showSessionMeta && groupIds.length > 0 && (
        <span className="agent-session-tags">
          {groupIds.map(gid => (
            <span key={gid ?? ':ungrouped'} className="agent-session-tag" data-agent-group-tag={gid ?? ':ungrouped'}>
              {formatAgentGroupTag(gid, groupTitleMap)}
            </span>
          ))}
        </span>
      )}
    </span>
    {showCheck && (
      <span className="agent-send-picker-check" aria-hidden="true">
        {checked ? <Glyph name="Check" size={12} /> : null}
      </span>
    )}
  </>;
}

/**
 * 右侧工具栏 Agent 状态与会话治理浮层（150ms 移出宽限，展示场景标签、连接模式、改绑/断开及「关联已有会话…」入口）。
 */
export function AgentHoverTrigger({
  agents = [],
  disabled = false,
  sheetOpen = false,
  placement = 'above-start',
  createSlot = null,
  onCreateSession = null,
  groups = [],
  currentGroupId = null,
  currentGroupTitle = null,
  sessionActions = null,
  children,
}) {
  const [hoverOpen, setHoverOpen] = useState(false);
  const [linkOpen, setLinkOpen] = useState(false);
  const [bindingAgentId, setBindingAgentId] = useState(null);
  const rootRef = useRef(null);
  const leaveTimerRef = useRef(null);
  const labeledAgents = useMemo(() => formatAgentSessionLabels(agents), [agents]);
  const groupTitleMap = useMemo(
    () => new Map((groups ?? []).filter(g => g?.id).map(g => [g.id, g.title || g.id])),
    [groups],
  );
  const hasActions = Boolean(sessionActions);
  const pinnedOpen = linkOpen || Boolean(bindingAgentId);
  const canShow = !disabled && !sheetOpen && (labeledAgents.length > 0 || hasActions);

  const clearLeaveTimer = () => {
    if (leaveTimerRef.current) {
      clearTimeout(leaveTimerRef.current);
      leaveTimerRef.current = null;
    }
  };

  useEffect(() => {
    if (!canShow && hoverOpen) {
      clearLeaveTimer();
      setHoverOpen(false);
      setLinkOpen(false);
      setBindingAgentId(null);
    }
  }, [canShow, hoverOpen]);

  useEffect(() => () => clearLeaveTimer(), []);

  useEffect(() => {
    if (!hoverOpen) return;
    const onPointerDown = event => {
      if (rootRef.current && !rootRef.current.contains(event.target)) {
        setHoverOpen(false);
        setLinkOpen(false);
        setBindingAgentId(null);
      }
    };
    const onKeyDown = event => {
      if (event.key === 'Escape') {
        setHoverOpen(false);
        setLinkOpen(false);
        setBindingAgentId(null);
      }
    };
    document.addEventListener('pointerdown', onPointerDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [hoverOpen]);

  const handleMouseEnter = () => {
    if (!canShow) return;
    clearLeaveTimer();
    setHoverOpen(true);
    if (labeledAgents.length > 0) triggerAgentTitlesRefresh();
  };

  const handleMouseLeave = () => {
    clearLeaveTimer();
    if (pinnedOpen) return;
    leaveTimerRef.current = setTimeout(() => {
      leaveTimerRef.current = null;
      setHoverOpen(false);
    }, 150);
  };

  return (
    <div ref={rootRef} className="agent-hover-trigger"
      onMouseEnter={handleMouseEnter}
      onMouseLeave={handleMouseLeave}
      onClickCapture={event => {
        if (event.target?.closest?.('.agent-hover-popover')) return;
        clearLeaveTimer();
        setHoverOpen(false);
        setLinkOpen(false);
        setBindingAgentId(null);
      }}>
      {children}
      <Presence show={canShow && hoverOpen} motion={placement === 'start' ? 'menu-start' : 'menu-above-start'}
        className={`agent-avatar-popover agent-hover-popover${placement === 'start' ? ' agent-hover-popover--start' : ''}`}
        role="region" aria-label="已连接 Agent 会话" data-testid="agent-hover-list">
        <div className="agent-avatar-popover-list agent-hover-popover-list">
          {labeledAgents.map(agent => {
            const isBinding = bindingAgentId === agent.agentId;
            return (
              <div key={agent.agentId} className="agent-hover-popover-entry">
                <div className="agent-hover-popover-row"
                  data-testid="agent-hover-item"
                  data-agent-hover-item={agent.agentId}
                  data-agent-brand={agent.brand || 'fallback'}
                  data-connection-mode={agent.connectionMode || 'mcp'}
                  data-working={agent.working ? 'true' : 'false'}>
                  <AgentSessionRowContent agent={agent} groupTitleMap={groupTitleMap} showSessionMeta={hasActions || agent.connectionMode === 'orca-direct' || Boolean(agent.groupIds?.length)} />
                  {hasActions && (
                    <span className="agent-session-row-actions">
                      <IconButton size="sm" variant="ghost" label="改绑场景" tooltip="改绑场景"
                        data-testid="agent-rebind-btn" data-agent-rebind={agent.agentId}
                        icon={<Glyph name="Link2" size={12} />}
                        onClick={event => {
                          event.stopPropagation();
                          setLinkOpen(false);
                          setBindingAgentId(prev => (prev === agent.agentId ? null : agent.agentId));
                        }} />
                      <IconButton size="sm" variant="ghost" label="从画布断开" tooltip="从画布断开（不删 Orca 聊天）"
                        data-testid="agent-unlink-btn" data-agent-unlink={agent.agentId}
                        icon={<Glyph name="X" size={12} />}
                        onClick={event => {
                          event.stopPropagation();
                          setBindingAgentId(null);
                          void sessionActions.unlinkSession(agent.agentId);
                        }} />
                    </span>
                  )}
                </div>
                {isBinding && hasActions && (
                  <AgentGroupBindMenu
                    agent={agent}
                    groups={groups}
                    busy={sessionActions.busy}
                    onBindGroup={sessionActions.bindGroup}
                    onClose={() => setBindingAgentId(null)}
                  />
                )}
              </div>
            );
          })}
          {!labeledAgents.length && hasActions && (
            <div className="agent-hover-popover-empty">暂无已关联会话</div>
          )}
        </div>
        {linkOpen && hasActions ? (
          <AgentLinkSessionsPanel
            candidates={sessionActions.candidates}
            loading={sessionActions.loadingCandidates}
            error={sessionActions.candidatesError}
            busy={sessionActions.busy}
            currentGroupId={currentGroupId}
            currentGroupTitle={currentGroupTitle}
            onLink={sessionActions.linkSessions}
            onClose={() => setLinkOpen(false)}
          />
        ) : null}
        {(createSlot || onCreateSession || hasActions) ? (
          <div className="agent-hover-popover-footer" data-agent-create-slot="">
            {createSlot}
            {onCreateSession && !linkOpen && (
              <Button size="sm" variant="ghost"
                data-testid="agent-create-session-trigger"
                label="新建会话"
                icon={<Glyph name="Plus" size={12} />}
                onClick={event => {
                  event.stopPropagation();
                  clearLeaveTimer();
                  setHoverOpen(false);
                  setLinkOpen(false);
                  setBindingAgentId(null);
                  onCreateSession();
                }} />
            )}
            {hasActions && !linkOpen && (
              <Button size="sm" variant="ghost"
                data-testid="agent-link-existing-trigger"
                label="关联已有会话…"
                icon={<Glyph name="Link" size={12} />}
                onClick={event => {
                  event.stopPropagation();
                  setBindingAgentId(null);
                  setLinkOpen(true);
                  void sessionActions.fetchCandidates();
                }} />
            )}
          </div>
        ) : null}
      </Presence>
    </div>
  );
}

/**
 * 发送按钮悬停（250ms）/ 右击（contextmenu）目标 Agent 快捷切换器。
 */
export function AgentSendPicker({
  agents = [],
  targetAgent = null,
  canSend = false,
  placement = 'above',
  alignment = 'end',
  open: controlledOpen,
  onOpenChange = null,
  focusNonce = 0,
  preventAnchorCloseOnClick = false,
  onEscapeClose = null,
  onSelectAgent = null,
  onSendToAgent = null,
  onCreateSession = null,
  children,
}) {
  const [internalOpen, setInternalOpen] = useState(false);
  const isControlled = controlledOpen !== undefined;
  const open = isControlled ? Boolean(controlledOpen) : internalOpen;
  const setOpen = useCallback(next => {
    if (!isControlled) setInternalOpen(next);
    onOpenChange?.(next);
  }, [isControlled, onOpenChange]);
  const [coords, setCoords] = useState(null);
  const rootRef = useRef(null);
  const popoverRef = useRef(null);
  const hoverTimerRef = useRef(null);
  const leaveTimerRef = useRef(null);
  const openedByHoverRef = useRef(false);
  const wakeableAgents = useMemo(
    () => formatAgentSessionLabels(agents).filter(agent => agent.canWake),
    [agents],
  );
  const hasOptions = wakeableAgents.length > 0;

  const clearTimers = () => {
    if (hoverTimerRef.current) {
      clearTimeout(hoverTimerRef.current);
      hoverTimerRef.current = null;
    }
    if (leaveTimerRef.current) {
      clearTimeout(leaveTimerRef.current);
      leaveTimerRef.current = null;
    }
  };

  const updateCoords = () => {
    if (!rootRef.current || typeof window === 'undefined') return;
    const rect = rootRef.current.getBoundingClientRect();
    const next = { position: 'fixed', zIndex: 400 };
    if (alignment === 'end') {
      next.left = 'auto';
      next.right = Math.max(8, Math.min(window.innerWidth - 228, window.innerWidth - rect.right));
    } else {
      next.right = 'auto';
      next.left = Math.max(8, Math.min(window.innerWidth - 228, rect.left));
    }
    if (placement === 'below') {
      next.bottom = 'auto';
      next.top = Math.max(8, Math.min(window.innerHeight - 40, rect.bottom + 6));
    } else {
      next.top = 'auto';
      next.bottom = Math.max(8, Math.min(window.innerHeight - 40, window.innerHeight - rect.top + 6));
    }
    setCoords(next);
  };

  const openPicker = ({ byHover = false } = {}) => {
    openedByHoverRef.current = byHover;
    updateCoords();
    setOpen(true);
    triggerAgentTitlesRefresh();
  };

  useEffect(() => {
    if (!hasOptions && open) {
      clearTimers();
      setOpen(false);
    }
  }, [hasOptions, open, setOpen]);

  useEffect(() => () => clearTimers(), []);

  useEffect(() => {
    if (!open || !focusNonce || typeof requestAnimationFrame !== 'function') return;
    const raf = requestAnimationFrame(() => {
      popoverRef.current?.querySelector('[data-testid="agent-send-option"]')?.focus();
    });
    return () => cancelAnimationFrame(raf);
  }, [open, focusNonce]);

  useEffect(() => {
    if (!open) return;
    updateCoords();
    const onPointerDown = event => {
      if (rootRef.current?.contains(event.target) || popoverRef.current?.contains(event.target)) return;
      setOpen(false);
    };
    const onKeyDown = event => {
      if (event.key === 'Escape') {
        event.stopPropagation();
        setOpen(false);
        onEscapeClose?.();
      }
    };
    const onViewportChange = () => updateCoords();
    document.addEventListener('pointerdown', onPointerDown);
    document.addEventListener('keydown', onKeyDown, true);
    window.addEventListener('resize', onViewportChange);
    window.addEventListener('scroll', onViewportChange, true);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown, true);
      window.removeEventListener('resize', onViewportChange);
      window.removeEventListener('scroll', onViewportChange, true);
    };
  }, [open, placement, alignment, setOpen, onEscapeClose]);

  if (!hasOptions) {
    return children;
  }

  const handleMouseEnter = () => {
    clearTimers();
    if (open) return;
    hoverTimerRef.current = setTimeout(() => {
      hoverTimerRef.current = null;
      openPicker({ byHover: true });
    }, 150);
  };

  const handlePopoverMouseEnter = () => {
    clearTimers();
  };

  const handleMouseLeave = () => {
    clearTimers();
    if (!open || !openedByHoverRef.current) return;
    leaveTimerRef.current = setTimeout(() => {
      leaveTimerRef.current = null;
      setOpen(false);
    }, 150);
  };

  const handleContextMenu = event => {
    event.preventDefault();
    event.stopPropagation();
    clearTimers();
    openPicker({ byHover: false });
  };

  const handleMenuKeyDown = event => {
    const items = [...(popoverRef.current?.querySelectorAll('[role="menuitem"]') ?? [])];
    if (!items.length) return;
    const currentIndex = items.indexOf(document.activeElement);
    let nextIndex = -1;
    if (event.key === 'ArrowDown') {
      nextIndex = currentIndex < 0 ? 0 : (currentIndex + 1) % items.length;
    } else if (event.key === 'ArrowUp') {
      nextIndex = currentIndex < 0 ? items.length - 1 : (currentIndex - 1 + items.length) % items.length;
    } else if (event.key === 'Home') {
      nextIndex = 0;
    } else if (event.key === 'End') {
      nextIndex = items.length - 1;
    }
    if (nextIndex >= 0) {
      event.preventDefault();
      event.stopPropagation();
      items[nextIndex]?.focus();
    }
  };

  const popoverNode = typeof document !== 'undefined' ? createPortal(
    <Presence show={open} motion={placement === 'below' ? 'menu-below' : 'menu-above'}
      className="agent-avatar-popover agent-hover-popover agent-send-picker-popover"
      style={coords ?? undefined}
      role="menu" aria-label="选择目标 Agent" data-testid="agent-send-picker"
      onMouseEnter={handlePopoverMouseEnter}
      onMouseLeave={handleMouseLeave}
      onKeyDown={handleMenuKeyDown}
      onClick={event => event.stopPropagation()}>
      <div ref={popoverRef} className="agent-avatar-popover-list agent-hover-popover-list">
        {wakeableAgents.map(agent => {
          const isSelected = targetAgent?.agentId === agent.agentId;
          return (
            <button key={agent.agentId} type="button" role="menuitem"
              className="agent-avatar-popover-item agent-hover-popover-row agent-send-picker-item"
              data-testid="agent-send-option"
              data-agent-pick={agent.agentId}
              data-agent-brand={agent.brand || 'fallback'}
              data-target-selected={isSelected ? 'true' : undefined}
              onClick={event => {
                event.stopPropagation();
                clearTimers();
                setOpen(false);
                if (canSend && onSendToAgent) onSendToAgent(agent);
                else onSelectAgent?.(agent);
              }}>
              <AgentSessionRowContent agent={agent} showCheck checked={isSelected} />
            </button>
          );
        })}
        {onCreateSession && (
          <>
            <div className="agent-send-picker-divider" role="separator" />
            <button type="button" role="menuitem"
              className="agent-avatar-popover-item agent-hover-popover-row agent-send-picker-item agent-send-picker-create"
              data-testid="agent-send-create-session"
              onClick={event => {
                event.stopPropagation();
                clearTimers();
                setOpen(false);
                onCreateSession();
              }}>
              <span className="agent-send-picker-create-icon" aria-hidden="true">
                <Glyph name="Plus" size={14} />
              </span>
              <span className="agent-hover-popover-main">
                <span className="agent-hover-popover-title">新建会话…</span>
              </span>
            </button>
          </>
        )}
      </div>
    </Presence>,
    document.body,
  ) : null;

  return (
    <span ref={rootRef} className="agent-send-picker-anchor"
      onMouseEnter={handleMouseEnter}
      onMouseLeave={handleMouseLeave}
      onContextMenu={handleContextMenu}
      onClick={() => {
        clearTimers();
        if (!preventAnchorCloseOnClick) setOpen(false);
      }}>
      {children}
      {popoverNode}
    </span>
  );
}
