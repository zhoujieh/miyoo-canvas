import React, { useMemo, useRef, useState } from 'react';
import { Tooltip } from '../ui/controls';
import { AgentBrandGlyph } from '../ui/icons';
import { MiyooAvatar } from '../ui/miyoo-avatar';
import { AgentAuroraGlow } from './agent-aurora-glow';
import { agentDisplayColor } from './agent-palette.mjs';
import { AgentPickerPopover } from './agent-picker-popover';
import { agentAvatarInitial, formatAgentSessionLabels } from './agent-target.mjs';
import { selectRecentAgent } from '../inspector/change-sheet-trigger';
import '../ui/agent-presence.css';

/**
 * 右侧工具栏首分组顶部纯「Agent 连接入口」：
 * - 无修改单数字角标、无多头像堆叠；
 * - 有连接时仅展示最近使用或手选的单个 Agent 品牌图标，无连接时展示占位图标；
 * - 任意已连接 Agent 处于工作态（修改中/启动中/直发处理中）时，复用 #132 AgentAuroraGlow（PulsingBorder）光效；
 * - 点击优先展开已连接会话列表浮窗（内置新建连接会话入口），无会话时直接展开统一轻量新建/选择浮窗。
 */
export function AgentToolbarEntry({
  connected = true,
  agents = [],
  recentAgentId = null,
  hasActiveDelivery = false,
  launchState = null,
  groups = [],
  currentGroupId = null,
  currentGroupTitle = null,
  sessionActions = null,
  storage = null,
  onSelectSession = null,
  onLaunched = null,
}) {
  const [open, setOpen] = useState(false);
  const [view, setView] = useState('sessions');
  const [fromSessions, setFromSessions] = useState(false);
  const triggerRef = useRef(null);

  const isConnected = Boolean(connected);
  const labeledAgents = useMemo(() => formatAgentSessionLabels(agents), [agents]);
  const agentCount = labeledAgents.length;
  const recentAgent = useMemo(
    () => selectRecentAgent(labeledAgents, recentAgentId),
    [labeledAgents, recentAgentId],
  );
  const anyWorking = Boolean(
    isConnected
    && (labeledAgents.some(agent => agent && (agent.launching || (agent.working && agent.action !== 'done' && agent.action !== 'idle'))) || hasActiveDelivery),
  );

  const displayName = recentAgent ? (recentAgent.displayName || recentAgent.brandLabel) : '';
  const tooltipText = !isConnected
    ? '服务连接中断'
    : (agentCount > 0 ? (displayName ? `Agent · ${displayName}` : 'Agent 连接') : '连接 Agent');
  const ariaLabel = !isConnected
    ? '服务连接中断'
    : (agentCount > 0 ? `${displayName || 'Agent'} · 管理已连接会话` : '新建或连接 Agent 会话');

  const handleToggle = () => {
    if (open) {
      setOpen(false);
      return;
    }
    if (agentCount > 0) {
      setView('sessions');
      setFromSessions(false);
    } else {
      setView('create');
      setFromSessions(false);
    }
    setOpen(true);
  };

  const handleViewChange = nextView => {
    if (nextView === 'create') {
      setFromSessions(agentCount > 0);
    } else {
      setFromSessions(false);
    }
    setView(nextView);
  };

  const handleConfirmLaunch = async launchConfig => {
    if (!launchState?.launchSession) return { ok: false, message: '当前环境不支持新建会话' };
    const result = await launchState.launchSession({
      ...launchConfig,
      dispatchChanges: false,
    });
    if (result?.ok) {
      onLaunched?.(result);
    }
    return result;
  };

  const button = (
    <button
      ref={triggerRef}
      type="button"
      className="ui-tool-button agent-toolbar-trigger"
      data-testid="agent-toolbar-trigger"
      data-layout="toolbar"
      data-connected={isConnected ? 'true' : 'false'}
      data-agent-count={agentCount}
      data-working={anyWorking ? 'true' : undefined}
      data-agent-brand={recentAgent ? (recentAgent.brand || 'fallback') : undefined}
      aria-label={ariaLabel}
      aria-expanded={open}
      onClick={handleToggle}
    >
      {anyWorking && (
        <span className="agent-toolbar-aurora" data-agent-toolbar-aurora="true" aria-hidden="true">
          <AgentAuroraGlow
            active={anyWorking}
            variant="toolbar"
            width={32}
            height={32}
            borderRadius={16}
            roundness={1}
            thickness={0.14}
            scale={0.72}
          />
        </span>
      )}
      <span className="agent-toolbar-trigger-icon" aria-hidden="true">
        {isConnected && recentAgent ? (
          <span
            className="agent-toolbar-avatar"
            data-agent-avatar={recentAgent.agentId}
            data-agent-brand={recentAgent.brand || 'fallback'}
            data-working={recentAgent.launching || (recentAgent.working && recentAgent.action !== 'done' && recentAgent.action !== 'idle') ? 'true' : undefined}
            style={{ '--agent-color': agentDisplayColor(recentAgent) }}
          >
            {recentAgent.brand ? (
              <AgentBrandGlyph brand={recentAgent.brand} size={18} />
            ) : (
              <span className="agent-avatar-initial">{agentAvatarInitial(recentAgent)}</span>
            )}
          </span>
        ) : (
          <span className="agent-placeholder-circle agent-toolbar-miyoo">
            <MiyooAvatar size={22} breathing={isConnected} />
          </span>
        )}
      </span>
    </button>
  );

  return (
    <>
      {open ? button : (
        <Tooltip placement="start" alignment="center" focusTrigger="always" hasHoverIndication={false} content={tooltipText}>
          {button}
        </Tooltip>
      )}
      <AgentPickerPopover
        open={open}
        anchorRef={triggerRef}
        placement="left"
        alignment="start"
        testId="agent-toolbar-popover"
        view={view}
        onViewChange={handleViewChange}
        fromSessions={fromSessions}
        allowSessionSwitch={agentCount > 0}
        launchState={launchState}
        agents={labeledAgents}
        selectedAgentId={recentAgent?.agentId ?? null}
        currentGroupId={currentGroupId}
        currentGroupTitle={currentGroupTitle}
        storage={storage}
        confirmLabel="新建会话"
        canCreate={Boolean(launchState?.available)}
        groups={groups}
        sessionActions={sessionActions}
        showSessionMeta
        sessionItemTestId="agent-toolbar-session-item"
        createTriggerTestId="agent-create-session-trigger"
        onSelectSession={agent => {
          onSelectSession?.(agent);
          setOpen(false);
        }}
        onConfirmLaunch={handleConfirmLaunch}
        onClose={() => setOpen(false)}
      />
    </>
  );
}
