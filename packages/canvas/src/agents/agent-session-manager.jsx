// @ts-check
import React, { useCallback, useMemo, useState } from 'react';
import { Button, IconButton, Text, Tooltip } from '../ui/workspace-controls';
import { Glyph } from '../ui/icons';
import { SlidingHighlightList } from '../ui/sliding-highlight';
import { projectUrl, withPageTokenHeaders } from '../lib/project-path.mjs';
import { AGENTS_API } from './agents-api.mjs';

const UNGROUPED_LABEL = '项目默认';

export function connectionModeLabel(/** @type {any} */ agent) {
  if (agent?.launching) return agent.action === 'thinking' ? '思考中' : '启动中';
  if (agent?.working && agent.action !== 'done' && agent.action !== 'idle') return '修改中';
  return '';
}

/**
 * 画布会话管理动作 hook：
 * - `fetchCandidates`: 仅在用户主动点击「关联已有会话…」时调一次 `/api/agents/orca-candidates`；
 * - `linkSessions`: 绑定勾选的 Orca 会话到当前场景（或项目默认）；
 * - `bindGroup`: 改绑指定场景（或项目默认）到已有会话；
 * - `unlinkSession`: 从画布断开/移除（仅解绑，不删 Orca 聊天）。
 */
export function useAgentSessionActions(/** @type {any} */ { onNotify = null } = {}) {
  const [candidates, setCandidates] = useState(/** @type {any[]} */ ([]));
  const [loadingCandidates, setLoadingCandidates] = useState(false);
  const [candidatesError, setCandidatesError] = useState('');
  const [busy, setBusy] = useState(false);

  const fetchCandidates = useCallback(async () => {
    setLoadingCandidates(true);
    setCandidatesError('');
    try {
      const response = await fetch(projectUrl(AGENTS_API.orcaCandidates));
      const data = await response.json().catch((/** @type {unknown} */ err) => { console.debug?.('[agent-session] 解析 JSON 失败', err); return {}; });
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

  const linkSessions = useCallback(async (/** @type {any} */ { agentIds = [], groupId = null } = {}) => {
    if (!agentIds.length) return false;
    setBusy(true);
    try {
      const response = await fetch(projectUrl(AGENTS_API.sessionsLink), {
        method: 'POST',
        headers: withPageTokenHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ agentIds, groupId }),
      });
      const data = await response.json().catch((/** @type {unknown} */ err) => { console.debug?.('[agent-session] 解析 JSON 失败', err); return {}; });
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

  const bindGroup = useCallback(async (/** @type {any} */ { agentId = null, groupId = null } = {}) => {
    setBusy(true);
    try {
      const response = await fetch(projectUrl(AGENTS_API.sessionsBind), {
        method: 'POST',
        headers: withPageTokenHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ agentId, groupId }),
      });
      const data = await response.json().catch((/** @type {unknown} */ err) => { console.debug?.('[agent-session] 解析 JSON 失败', err); return {}; });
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

  const unlinkSession = useCallback(async (/** @type {any} */ agentId) => {
    if (!agentId) return false;
    setBusy(true);
    try {
      const response = await fetch(projectUrl(AGENTS_API.sessionsUnlink), {
        method: 'POST',
        headers: withPageTokenHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ agentId }),
      });
      const data = await response.json().catch((/** @type {unknown} */ err) => { console.debug?.('[agent-session] 解析 JSON 失败', err); return {}; });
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
/** @public */
export function AgentGroupBindMenu(/** @type {any} */ {
  agent,
  groups = [],
  busy = false,
  onBindGroup,
  onClose,
}) {
  const boundSet = new Set(Array.isArray(agent?.groupIds) ? agent.groupIds : []);
  const options = [
    ...groups.filter((/** @type {any} */ g) => g?.id && !String(g.id).startsWith(':')).map((/** @type {any} */ g) => ({ id: g.id, title: g.title || g.id })),
    { id: null, title: UNGROUPED_LABEL },
  ];
  return (
    <div className="agent-bind-picker" data-testid="agent-bind-picker" onClick={e => e.stopPropagation()}>
      <div className="agent-bind-picker-header">
        <Text type="caption" color="secondary">绑定到场景</Text>
        <IconButton size="sm" variant="ghost" label="关闭" icon={<Glyph name="X" size={12} />} onClick={onClose} />
      </div>
      <SlidingHighlightList className="agent-bind-picker-list" itemSelector=".agent-bind-picker-option">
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
      </SlidingHighlightList>
    </div>
  );
}

/**
 * 过滤掉已关联（alreadyLinked === true）或已存在于当前画布已连接列表中的候选会话。
 */
export function filterLinkableCandidates(/** @type {any} */ candidates = [], /** @type {any} */ linkedAgentIds = []) {
  const linkedSet = new Set((linkedAgentIds ?? []).filter(Boolean));
  return (candidates ?? []).filter(
    (/** @type {any} */ item) => item?.agentId && item.alreadyLinked !== true && !linkedSet.has(item.agentId),
  );
}

/**
 * 二级视图「关联已有会话」面板：与「选择模型」保持一致的二级交互，
 * 严格过滤已关联会话、去掉底层模式文案、单选确认绑定到当前场景。
 */
export function AgentLinkSessionsPanel(/** @type {any} */ {
  candidates = [],
  linkedAgentIds = [],
  loading = false,
  error = '',
  busy = false,
  currentGroupId = null,
  currentGroupTitle = null,
  onLink,
  onClose,
}) {
  const [selectedId, setSelectedId] = useState(/** @type {any} */ (null));
  const normalizedTargetGroup = currentGroupId && !String(currentGroupId).startsWith(':') ? currentGroupId : null;
  const targetLabel = normalizedTargetGroup ? (currentGroupTitle || normalizedTargetGroup) : UNGROUPED_LABEL;

  const availableCandidates = useMemo(
    () => filterLinkableCandidates(candidates, linkedAgentIds),
    [candidates, linkedAgentIds],
  );
  const effectiveSelectedId = selectedId && availableCandidates.some((/** @type {any} */ item) => item.agentId === selectedId)
    ? selectedId
    : null;

  return (
    <div className="agent-link-panel" data-testid="agent-link-panel" onClick={e => e.stopPropagation()}>
      <div className="agent-link-panel-header">
        <Tooltip content="返回会话列表" placement="start" focusTrigger="always">
          <button
            type="button"
            className="agent-picker-rail-back"
            data-testid="agent-link-back"
            aria-label="返回会话列表"
            disabled={busy}
            onClick={e => {
              e.stopPropagation();
              onClose?.();
            }}
          >
            <Glyph name="ArrowLeft" size={15} />
          </button>
        </Tooltip>
        <span className="agent-link-panel-title">关联已有会话</span>
      </div>
      <div className="agent-link-panel-body">
        {loading ? (
          <div className="agent-link-panel-empty">
            <Text type="caption" color="tertiary">正在读取本项目 Orca 会话…</Text>
          </div>
        ) : error ? (
          <div className="agent-link-panel-empty">
            <Text type="caption" color="secondary">{error}</Text>
          </div>
        ) : availableCandidates.length === 0 ? (
          <div className="agent-link-panel-empty" data-testid="agent-link-empty">
            <Text type="caption" color="tertiary">暂无未关联的 Orca 会话</Text>
          </div>
        ) : (
          <SlidingHighlightList className="agent-link-panel-list" pillClassName="ui-sliding-hover-pill--popover" itemSelector=".agent-link-candidate" role="radiogroup" aria-label="可关联的 Orca 会话">
            {availableCandidates.map((/** @type {any} */ item) => {
              const selected = effectiveSelectedId === item.agentId;
              const title = item.title || item.provider || item.agentId;
              const subtitle = [
                item.provider,
                item.relativePath && item.relativePath !== '.' ? item.relativePath : null,
              ].filter(Boolean).join(' · ');
              return (
                <button
                  key={item.agentId}
                  type="button"
                  role="radio"
                  aria-checked={selected}
                  className="agent-link-candidate"
                  data-testid="agent-link-candidate"
                  data-candidate-id={item.agentId}
                  data-selected={selected ? 'true' : undefined}
                  disabled={busy}
                  onClick={() => setSelectedId(item.agentId)}
                >
                  <span className="agent-link-candidate-info">
                    <span className="agent-link-candidate-title">{title}</span>
                    {subtitle ? <span className="agent-link-candidate-sub">{subtitle}</span> : null}
                  </span>
                  <span className="agent-picker-check" aria-hidden="true">
                    {selected ? <Glyph name="Check" size={13} /> : null}
                  </span>
                </button>
              );
            })}
          </SlidingHighlightList>
        )}
      </div>
      <div className="agent-link-panel-actions">
        <Button
          size="sm"
          variant="primary"
          data-testid="agent-link-confirm-btn"
          label={`关联到「${targetLabel}」`}
          isDisabled={!effectiveSelectedId || busy}
          isLoading={busy}
          onClick={async () => {
            if (!effectiveSelectedId) return;
            const ok = await onLink?.({ agentIds: [effectiveSelectedId], groupId: normalizedTargetGroup });
            if (ok) {
              setSelectedId(null);
              onClose?.();
            }
          }}
        />
      </div>
    </div>
  );
}
