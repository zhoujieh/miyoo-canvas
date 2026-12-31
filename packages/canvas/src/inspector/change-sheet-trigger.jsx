// @ts-check
import React, { useMemo, useSyncExternalStore } from 'react';
import { AgentPlaceholderGlyph, Glyph } from '../ui/icons';
import { Button, Tooltip } from '../ui/workspace-controls';
import { Pill } from '../ui/workspace-ui';
import { AgentAvatarStack, formatAgentsSummary } from '../agents/agent-status-pill';
import { formatAgentSessionLabels } from '../agents/agent-target.mjs';
import { preferencesStore } from '../workspace/preferences.mjs';

const defaultToolbarPos = Object.freeze({ toolbarPosition: 'right' });
const subscribePrefs = (/** @type {() => void} */ listener) => (preferencesStore ? preferencesStore.subscribe(listener) : () => {});
const getPrefsSnapshot = () => (preferencesStore ? preferencesStore.getSnapshot() : defaultToolbarPos);
const getServerPrefsSnapshot = () => defaultToolbarPos;

function agentRecencyScore(/** @type {any} */ agent) {
  for (const field of ['lastActiveAt', 'lastSeenAt', 'updatedAt', 'connectedAt']) {
    const ts = agent?.[field] ? Date.parse(agent[field]) : NaN;
    if (Number.isFinite(ts)) return ts;
  }
  return 0;
}

/** 从已标注会话的 Agent 列表中选出最近使用（优先当前目标，其次正在工作或最近活跃）的单个 Agent。 */
export function selectRecentAgent(/** @type {any} */ agents = [], /** @type {any} */ preferredAgentId = null) {
  if (!agents.length) return null;
  if (preferredAgentId) {
    const preferred = agents.find((/** @type {any} */ agent) => agent?.agentId === preferredAgentId);
    if (preferred) return preferred;
  }
  let best = agents[0];
  let bestWorking = Boolean(best?.working);
  let bestScore = agentRecencyScore(best);
  for (let i = 1; i < agents.length; i += 1) {
    const candidate = agents[i];
    const working = Boolean(candidate?.working);
    const score = agentRecencyScore(candidate);
    if ((working && !bestWorking) || (working === bestWorking && score > bestScore)) {
      best = candidate;
      bestWorking = working;
      bestScore = score;
    }
  }
  return best;
}

/**
 * 右侧工具栏首分组内按需显示的独立「修改单」入口按钮（位于 Agent 入口正下方）。
 * count === 0 时由调用方不渲染（完全隐藏），存在未发送/失败回退条目时展示图标与数量角标。
 */
export function ChangeSheetToolbarButton(/** @type {any} */ {
  count = 0,
  open = false,
  hasError = false,
  placement: placementProp = undefined,
  onToggle,
}) {
  const prefs = useSyncExternalStore(subscribePrefs, getPrefsSnapshot, getServerPrefsSnapshot);
  const placement = placementProp ?? (prefs?.toolbarPosition === 'bottom' ? 'above' : 'start');
  if (count <= 0) return null;
  const ariaLabel = hasError ? `修改单 · ${count} 项待重试或未发送` : `修改单 · ${count} 项待发送`;
  const button = (
    <Button
      size="sm"
      variant="ghost"
      type="button"
      className="change-sheet-trigger change-sheet-toolbar-entry"
      label={ariaLabel}
      data-testid="change-sheet-trigger"
      data-layout="toolbar"
      data-count={count}
      data-has-count="true"
      data-has-error={hasError ? 'true' : undefined}
      data-mode={hasError ? 'error' : 'changes'}
      aria-label={ariaLabel}
      aria-expanded={open}
      aria-controls="unified-change-sheet-popover"
      onClick={onToggle}
    >
      <span className="change-sheet-trigger-content">
        <Glyph name="ListTodo" size={20} />
      </span>
    </Button>
  );

  return (
    <Tooltip placement={placement} alignment="center" focusTrigger="always" hasHoverIndication={false} content="修改单">
      {button}
    </Tooltip>
  );
}

/** 兼容旧版胶囊/测试的修改单与 Agent 状态触发按钮。 */
/** @public */
export function ChangeSheetTriggerPill(/** @type {any} */ {
  connected = true,
  agents = [],
  count = 0,
  open = false,
  loadError = false,
  hasHistory = false,
  layout = 'pill',
  recentAgentId = null,
  placement: placementProp = undefined,
  onToggle,
}) {
  const prefs = useSyncExternalStore(subscribePrefs, getPrefsSnapshot, getServerPrefsSnapshot);
  const isConnected = Boolean(connected);
  const isToolbar = layout === 'toolbar';
  const toolbarPlacement = placementProp ?? (prefs?.toolbarPosition === 'bottom' ? 'above' : 'start');
  const hasChanges = count > 0;
  const labeledAgents = useMemo(() => formatAgentSessionLabels(agents), [agents]);
  const agentCount = labeledAgents.length;
  const recentAgent = useMemo(
    () => (isToolbar ? selectRecentAgent(labeledAgents, recentAgentId) : null),
    [isToolbar, labeledAgents, recentAgentId],
  );
  const displayAgents = isToolbar ? (recentAgent ? [recentAgent] : []) : agents;
  const agentSummary = useMemo(() => formatAgentsSummary(agents), [agents]);
  const iconOnly = isConnected && !hasChanges;
  const singleIcon = iconOnly && (isToolbar || agentCount <= 1);
  const mode = !isConnected ? 'disconnected' : hasChanges ? 'changes' : agentCount > 0 ? 'connected'
    : loadError ? 'error' : hasHistory ? 'history' : 'idle';
  const tooltipText = isToolbar ? '修改单'
    : !isConnected ? '服务连接中断'
      : agentCount > 0 ? (hasChanges ? `${agentSummary} · ${count} 项修改` : agentSummary)
        : (hasChanges ? `未连接 Agent · ${count} 项修改` : '未连接 Agent');
  const ariaLabel = !isConnected ? '服务连接中断'
    : agentCount > 0 ? (hasChanges ? `${agentSummary} · ${count} 项修改` : `${agentSummary} · 打开修改单`)
      : (hasChanges ? `未连接 Agent · ${count} 项修改` : '未连接 Agent');
  const placeholder = <span className="agent-placeholder-circle" aria-hidden="true"><AgentPlaceholderGlyph size={22} /></span>;

  const triggerProps = {
    type: 'button',
    'data-testid': 'change-sheet-trigger',
    'data-layout': isToolbar ? 'toolbar' : undefined,
    'data-connected': isConnected ? 'true' : 'false',
    'data-agent-count': agentCount,
    'data-count': count,
    'data-has-count': hasChanges ? 'true' : undefined,
    'data-icon-only': iconOnly ? 'true' : undefined,
    'data-single-icon': singleIcon ? 'true' : undefined,
    'data-mode': mode,
    'aria-label': ariaLabel,
    'aria-expanded': open,
    'aria-controls': 'unified-change-sheet-popover',
    onClick: onToggle,
  };
  const content = !isConnected ? (
    isToolbar ? <span className="change-sheet-trigger-content">{placeholder}</span>
      : <span className="workspace-connection-label">服务连接中断</span>
  ) : (
    <span className="change-sheet-trigger-content">
      {displayAgents.length > 0 ? <AgentAvatarStack agents={displayAgents} interactive={false} /> : placeholder}
      {hasChanges && (
        <span className="change-sheet-trigger-count">
          {isToolbar ? (count > 99 ? '99+' : count) : `${count} 项修改`}
        </span>
      )}
    </span>
  );
  const pill = isToolbar ? (
    <Button size="sm" variant="ghost" className="change-sheet-trigger" label={ariaLabel} {...triggerProps}>
      {content}
    </Button>
  ) : (
    <Pill as="button" className="workspace-pill workspace-connection change-sheet-trigger" {...triggerProps}>
      {content}
    </Pill>
  );

  return (
    <Tooltip placement={isToolbar ? toolbarPlacement : 'above'} alignment={isToolbar ? 'center' : 'start'}
      focusTrigger="always" hasHoverIndication={false} content={tooltipText}>
      {pill}
    </Tooltip>
  );
}
