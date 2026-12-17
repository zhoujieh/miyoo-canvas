import React, { useCallback, useState } from 'react';
import { Button, IconButton, Text } from '../ui/controls';
import { Glyph } from '../ui/icons';
import { projectUrl } from '../canvas/project-path.mjs';

function writeAuthHeaders(extra = {}) {
  const token = typeof document === 'undefined'
    ? ''
    : (document.querySelector('meta[name="miyoo-page-token"]')?.getAttribute('content') ?? '');
  return token ? { ...extra, 'X-Miyoo-Page-Token': token } : extra;
}

const UNGROUPED_LABEL = '项目默认';

export function formatAgentGroupTag(groupId, groupTitleMap = null) {
  if (groupId === null || groupId === undefined || groupId === '' || groupId === ':ungrouped') {
    return UNGROUPED_LABEL;
  }
  return groupTitleMap?.get?.(groupId) || groupId;
}

export function connectionModeLabel(agent) {
  if (agent?.launching) return agent.action === 'thinking' ? '思考中' : '启动中';
  if (agent?.connectionMode === 'orca-direct') return '未连 MCP · 直发模式';
  if (agent?.working) return '修改中';
  return 'MCP 在线';
}

/**
 * 画布会话管理动作 hook：
 * - `fetchCandidates`: 仅在用户主动点击「关联已有会话…」时调一次 `/api/agents/orca-candidates`；
 * - `linkSessions`: 绑定勾选的 Orca 会话到当前场景（或项目默认）；
 * - `bindGroup`: 改绑指定场景（或项目默认）到已有会话；
 * - `unlinkSession`: 从画布断开/移除（仅解绑，不删 Orca 聊天）。
 */
export function useAgentSessionActions({ onNotify = null } = {}) {
  const [candidates, setCandidates] = useState([]);
  const [loadingCandidates, setLoadingCandidates] = useState(false);
  const [candidatesError, setCandidatesError] = useState('');
  const [busy, setBusy] = useState(false);

  const fetchCandidates = useCallback(async () => {
    setLoadingCandidates(true);
    setCandidatesError('');
    try {
      const response = await fetch(projectUrl('/api/agents/orca-candidates'));
      const data = await response.json().catch(() => ({}));
      if (!response.ok || data.ok === false) {
        setCandidates([]);
        setCandidatesError(data.message || '无法读取本机 Orca 会话列表');
        return [];
      }
      const list = Array.isArray(data.candidates) ? data.candidates : [];
      setCandidates(list);
      return list;
    } catch {
      setCandidates([]);
      setCandidatesError('读取 Orca 会话列表失败');
      return [];
    } finally {
      setLoadingCandidates(false);
    }
  }, []);

  const linkSessions = useCallback(async ({ agentIds = [], groupId = null } = {}) => {
    if (!agentIds.length) return false;
    setBusy(true);
    try {
      const response = await fetch(projectUrl('/api/agents/sessions/link'), {
        method: 'POST',
        headers: writeAuthHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ agentIds, groupId }),
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok || data.ok === false) {
        onNotify?.(data.message || '关联会话失败');
        return false;
      }
      onNotify?.('已关联会话到画布');
      return true;
    } catch {
      onNotify?.('关联会话失败');
      return false;
    } finally {
      setBusy(false);
    }
  }, [onNotify]);

  const bindGroup = useCallback(async ({ agentId = null, groupId = null } = {}) => {
    setBusy(true);
    try {
      const response = await fetch(projectUrl('/api/agents/sessions/bind'), {
        method: 'POST',
        headers: writeAuthHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ agentId, groupId }),
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok || data.ok === false) {
        onNotify?.(data.message || '改绑场景失败');
        return false;
      }
      onNotify?.(agentId ? '已更新场景绑定' : '已解除场景绑定');
      return true;
    } catch {
      onNotify?.('改绑场景失败');
      return false;
    } finally {
      setBusy(false);
    }
  }, [onNotify]);

  const unlinkSession = useCallback(async agentId => {
    if (!agentId) return false;
    setBusy(true);
    try {
      const response = await fetch(projectUrl('/api/agents/sessions/unlink'), {
        method: 'POST',
        headers: writeAuthHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ agentId }),
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok || data.ok === false) {
        onNotify?.(data.message || '断开会话失败');
        return false;
      }
      onNotify?.('已从画布断开（未删除 Orca 聊天）');
      return true;
    } catch {
      onNotify?.('断开会话失败');
      return false;
    } finally {
      setBusy(false);
    }
  }, [onNotify]);

  return {
    candidates,
    loadingCandidates,
    candidatesError,
    busy,
    fetchCandidates,
    linkSessions,
    bindGroup,
    unlinkSession,
  };
}

/**
 * 场景改绑行内选择器：展示可选场景及「项目默认」，点击直接改绑该会话到对应场景。
 */
export function AgentGroupBindMenu({
  agent,
  groups = [],
  busy = false,
  onBindGroup,
  onClose,
}) {
  const boundSet = new Set(Array.isArray(agent?.groupIds) ? agent.groupIds : []);
  const options = [
    ...groups.filter(g => g?.id && !String(g.id).startsWith(':')).map(g => ({ id: g.id, title: g.title || g.id })),
    { id: null, title: UNGROUPED_LABEL },
  ];
  return (
    <div className="agent-bind-picker" data-testid="agent-bind-picker" onClick={e => e.stopPropagation()}>
      <div className="agent-bind-picker-header">
        <Text type="caption" color="secondary">绑定到场景</Text>
        <IconButton size="sm" variant="ghost" label="关闭" icon={<Glyph name="X" size={12} />} onClick={onClose} />
      </div>
      <div className="agent-bind-picker-list">
        {options.map(option => {
          const active = boundSet.has(option.id);
          return (
            <button key={option.id ?? ':ungrouped'} type="button"
              className="agent-bind-picker-option"
              data-bind-group-option={option.id ?? ':ungrouped'}
              data-bound={active ? 'true' : undefined}
              disabled={busy}
              onClick={async () => {
                await onBindGroup?.({ agentId: active ? null : agent.agentId, groupId: option.id });
                onClose?.();
              }}>
              <span className="agent-bind-picker-label">{option.title}</span>
              {active ? <Glyph name="Check" size={12} /> : null}
            </button>
          );
        })}
      </div>
    </div>
  );
}

/**
 * 安静二级入口「关联已有会话…」展开面板：仅点击后拉取本项目及子仓 Orca 会话供手动勾选绑定。
 */
export function AgentLinkSessionsPanel({
  candidates = [],
  loading = false,
  error = '',
  busy = false,
  currentGroupId = null,
  currentGroupTitle = null,
  onLink,
  onClose,
}) {
  const [selectedIds, setSelectedIds] = useState([]);
  const normalizedTargetGroup = currentGroupId && !String(currentGroupId).startsWith(':') ? currentGroupId : null;
  const targetLabel = normalizedTargetGroup ? (currentGroupTitle || normalizedTargetGroup) : UNGROUPED_LABEL;

  const toggleId = agentId => {
    setSelectedIds(prev => (prev.includes(agentId) ? prev.filter(id => id !== agentId) : [...prev, agentId]));
  };

  return (
    <div className="agent-link-panel" data-testid="agent-link-panel" onClick={e => e.stopPropagation()}>
      <div className="agent-link-panel-header">
        <Text type="caption" color="secondary">关联本项目已有 Orca 会话</Text>
        <IconButton size="sm" variant="ghost" label="关闭" icon={<Glyph name="X" size={12} />} onClick={onClose} />
      </div>
      {loading ? (
        <div className="agent-link-panel-empty">
          <Text type="caption" color="tertiary">正在读取本项目 Orca 会话…</Text>
        </div>
      ) : error ? (
        <div className="agent-link-panel-empty">
          <Text type="caption" color="secondary">{error}</Text>
        </div>
      ) : candidates.length === 0 ? (
        <div className="agent-link-panel-empty">
          <Text type="caption" color="tertiary">未找到当前项目及子仓下的 Orca 聊天会话</Text>
        </div>
      ) : (
        <div className="agent-link-panel-list">
          {candidates.map(item => {
            const checked = selectedIds.includes(item.agentId);
            const title = item.title || item.provider || item.agentId;
            return (
              <label key={item.agentId} className="agent-link-candidate" data-testid="agent-link-candidate" data-candidate-id={item.agentId}>
                <input type="checkbox" checked={checked} onChange={() => toggleId(item.agentId)} />
                <span className="agent-link-candidate-info">
                  <span className="agent-link-candidate-title">{title}</span>
                  <span className="agent-link-candidate-sub">
                    {[
                      item.provider,
                      item.relativePath && item.relativePath !== '.' ? item.relativePath : null,
                      item.connectionMode === 'mcp' ? 'MCP 在线' : '直发模式',
                      item.alreadyLinked ? '已关联' : null,
                    ].filter(Boolean).join(' · ')}
                  </span>
                </span>
              </label>
            );
          })}
        </div>
      )}
      {candidates.length > 0 && (
        <div className="agent-link-panel-actions">
          <Button size="sm" variant="primary"
            data-testid="agent-link-confirm-btn"
            label={`关联到「${targetLabel}」`}
            isDisabled={!selectedIds.length || busy}
            isLoading={busy}
            onClick={async () => {
              const ok = await onLink?.({ agentIds: selectedIds, groupId: normalizedTargetGroup });
              if (ok) {
                setSelectedIds([]);
                onClose?.();
              }
            }} />
        </div>
      )}
    </div>
  );
}
