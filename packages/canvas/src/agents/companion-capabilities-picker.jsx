import React, { useMemo, useState } from 'react';
import { Popover, Text } from '../ui/controls';
import { Glyph } from '../ui/icons';
import { AgentPickerPanel } from './agent-picker-popover';
import { AgentTargetIcon } from './agent-status-pill';
import { useCompanionStreamStore } from './companion-stream-store.mjs';

const EMPTY = Object.freeze([]);

/**
 * 随行 AI 输入框（阶段 ②）内嵌能力选择器：
 * - Agent / 模型 / 推理等级与本场景热会话切换（复用 AgentPickerPanel + EffortElasticSlider）；
 * - 本机已装 Skill 多选与已配 MCP 勾选（消费预热缓存 GET /api/agent-capabilities）；
 * - 公网评审模式自动隐藏且不触发任何能力探测请求。
 */
export function CompanionCapabilitiesPicker({
  canCollaborateAgent = true,
  agents = EMPTY,
  targetAgent = null,
  launchState = null,
  currentGroupId = null,
  currentGroupTitle = null,
  storage = null,
  selectedSkills = EMPTY,
  selectedMcps = EMPTY,
  onToggleSkill = null,
  onToggleMcp = null,
  onSelectSession = null,
  onConfirmLaunch = null,
  onSubmenuOpenChange = null,
}) {
  const [openMenu, setOpenMenu] = useState(null); // 'agent' | 'skill' | 'mcp' | null
  const [agentView, setAgentView] = useState('sessions');
  const capabilities = useCompanionStreamStore(state => state.capabilities);

  const skills = capabilities?.skills ?? EMPTY;
  const mcps = capabilities?.mcps ?? EMPTY;

  const sceneSessions = useMemo(() => {
    if (!currentGroupId || String(currentGroupId).startsWith(':')) return agents;
    const bound = agents.filter(item => Array.isArray(item?.groupIds) && item.groupIds.includes(currentGroupId));
    return bound.length ? bound : agents;
  }, [agents, currentGroupId]);

  if (!canCollaborateAgent) return null;

  const setMenu = next => {
    setOpenMenu(next);
    onSubmenuOpenChange?.(Boolean(next));
  };

  const agentLabel = targetAgent?.displayName || targetAgent?.name || targetAgent?.brandLabel || '选择会话';

  return (
    <div className="companion-composer-tools" data-testid="companion-capabilities-picker">
      <Popover
        isOpen={openMenu === 'agent'}
        onOpenChange={open => setMenu(open ? 'agent' : null)}
        placement="top start"
        trigger={
          <button
            type="button"
            className="companion-cap-btn"
            data-testid="companion-agent-picker-trigger"
            data-active={Boolean(targetAgent) || undefined}
            aria-label="选择 Agent、模型与会话"
          >
            <AgentTargetIcon agent={targetAgent} size={13} fallback={<Glyph name="Cpu" size={13} />} />
            <span>{agentLabel}</span>
            <Glyph name="ChevronDown" size={12} />
          </button>
        }
      >
        <AgentPickerPanel
          view={agentView}
          onViewChange={setAgentView}
          launchState={launchState}
          agents={sceneSessions.length ? sceneSessions : agents}
          selectedAgentId={targetAgent?.agentId ?? null}
          currentGroupId={currentGroupId}
          currentGroupTitle={currentGroupTitle}
          storage={storage}
          confirmLabel="新建并设为当前"
          onSelectSession={agent => {
            onSelectSession?.(agent);
            setMenu(null);
          }}
          onConfirmLaunch={onConfirmLaunch ? async cfg => {
            const res = await onConfirmLaunch(cfg);
            if (res?.ok) setMenu(null);
            return res;
          } : null}
          onClose={() => setMenu(null)}
        />
      </Popover>

      {skills.length > 0 && (
        <Popover
          isOpen={openMenu === 'skill'}
          onOpenChange={open => setMenu(open ? 'skill' : null)}
          placement="top start"
          trigger={
            <button
              type="button"
              className="companion-cap-btn"
              data-testid="companion-skill-picker-trigger"
              data-active={selectedSkills.length > 0 || undefined}
              aria-label="选择本机已装 Skill"
            >
              <Glyph name="Zap" size={12} />
              <span>{selectedSkills.length ? `Skill ${selectedSkills.length}` : 'Skill'}</span>
            </button>
          }
        >
          <div className="companion-cap-popover" data-testid="companion-skill-menu">
            {skills.map(skill => {
              const active = selectedSkills.includes(skill.id);
              return (
                <button
                  key={skill.id}
                  type="button"
                  className="companion-cap-item"
                  data-selected={active || undefined}
                  data-skill-id={skill.id}
                  onClick={() => onToggleSkill?.(skill.id)}
                >
                  <Glyph name={active ? 'Check' : 'Zap'} size={13} />
                  <span className="companion-cap-item-meta">
                    <Text size="sm" weight="semibold">{skill.name || skill.id}</Text>
                    {skill.description && <span className="companion-cap-item-desc">{skill.description}</span>}
                  </span>
                </button>
              );
            })}
          </div>
        </Popover>
      )}

      {mcps.length > 0 && (
        <Popover
          isOpen={openMenu === 'mcp'}
          onOpenChange={open => setMenu(open ? 'mcp' : null)}
          placement="top start"
          trigger={
            <button
              type="button"
              className="companion-cap-btn"
              data-testid="companion-mcp-picker-trigger"
              data-active={selectedMcps.length > 0 || undefined}
              aria-label="勾选已配 MCP 服务"
            >
              <Glyph name="Package" size={12} />
              <span>{selectedMcps.length ? `MCP ${selectedMcps.length}` : 'MCP'}</span>
            </button>
          }
        >
          <div className="companion-cap-popover" data-testid="companion-mcp-menu">
            {mcps.map(mcp => {
              const active = selectedMcps.includes(mcp.id);
              return (
                <button
                  key={mcp.id}
                  type="button"
                  className="companion-cap-item"
                  data-selected={active || undefined}
                  data-mcp-id={mcp.id}
                  onClick={() => onToggleMcp?.(mcp.id)}
                >
                  <Glyph name={active ? 'Check' : 'Package'} size={13} />
                  <span className="companion-cap-item-meta">
                    <Text size="sm" weight="semibold">{mcp.id}</Text>
                    <span className="companion-cap-item-desc">
                      {[mcp.scope, mcp.transport].filter(Boolean).join(' · ')}
                    </span>
                  </span>
                </button>
              );
            })}
          </div>
        </Popover>
      )}
    </div>
  );
}
