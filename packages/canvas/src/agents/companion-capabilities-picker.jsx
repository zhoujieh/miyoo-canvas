import React, { useMemo, useRef, useState } from 'react';
import { IconButton, Popover, Text } from '../ui/controls';
import { Glyph } from '../ui/icons';
import { AgentPickerPanel } from './agent-picker-popover';
import { useCompanionStreamStore } from './companion-stream-store.mjs';

const EMPTY = Object.freeze([]);

/**
 * 随行极简输入框（阶段 ②）左侧唯一 `+` 聚合菜单：
 * 将 Agent/模型、推理等级（EffortElasticSlider）、本场景热会话切换/新建、
 * 本机已装 Skill、已配 MCP、以及「仅保存为待办评论 / 查看会话」统一收进这 1 个 `+` 号浮层，
 * 彻底告别输入框下方零散药丸工具条。
 */
export function CompanionPlusMenu({
  canCollaborateAgent = true,
  agents = EMPTY,
  targetAgent = null,
  launchState = null,
  currentGroupId = null,
  currentGroupTitle = null,
  storage = null,
  selectedSkills = EMPTY,
  selectedMcps = EMPTY,
  isCommentDraft = false,
  canSaveCommentOnly = false,
  onSaveCommentOnly = null,
  onExpandSession = null,
  onToggleSkill = null,
  onToggleMcp = null,
  onSelectSession = null,
  onConfirmLaunch = null,
  onSubmenuOpenChange = null,
}) {
  const [open, setOpen] = useState(false);
  const openAtPointerDownRef = useRef(false);
  const [tab, setTab] = useState('agent'); // 'agent' | 'skill' | 'mcp'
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

  const handleOpenChange = nextOpen => {
    setOpen(nextOpen);
    onSubmenuOpenChange?.(nextOpen);
  };

  const badgeCount = selectedSkills.length + selectedMcps.length;

  const menuContent = (
    <div
      className="companion-plus-menu"
      data-testid="companion-plus-menu"
      onPointerDown={event => event.stopPropagation()}
      onClick={event => event.stopPropagation()}
    >
        <div className="companion-plus-tabs" role="tablist" aria-label="AI 能力配置">
          <button
            type="button"
            role="tab"
            className="companion-plus-tab"
            aria-selected={tab === 'agent'}
            data-testid="companion-plus-tab-agent"
            onClick={() => setTab('agent')}
          >
            <Glyph name="Cpu" size={13} />
            <span>模型/会话</span>
          </button>
          <button
            type="button"
            role="tab"
            className="companion-plus-tab"
            aria-selected={tab === 'skill'}
            data-testid="companion-plus-tab-skill"
            onClick={() => setTab('skill')}
          >
            <Glyph name="Zap" size={13} />
            <span>Skill{selectedSkills.length ? ` (${selectedSkills.length})` : ''}</span>
          </button>
          <button
            type="button"
            role="tab"
            className="companion-plus-tab"
            aria-selected={tab === 'mcp'}
            data-testid="companion-plus-tab-mcp"
            onClick={() => setTab('mcp')}
          >
            <Glyph name="Package" size={13} />
            <span>MCP{selectedMcps.length ? ` (${selectedMcps.length})` : ''}</span>
          </button>
        </div>

        <div className="companion-plus-panel">
          {tab === 'agent' && (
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
                handleOpenChange(false);
              }}
              onConfirmLaunch={onConfirmLaunch ? async cfg => {
                const res = await onConfirmLaunch(cfg);
                if (res?.ok) handleOpenChange(false);
                return res;
              } : null}
              onClose={() => handleOpenChange(false)}
            />
          )}

          {tab === 'skill' && (
            <div className="companion-cap-list" data-testid="companion-skill-menu">
              {skills.length > 0 ? skills.map(skill => {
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
              }) : (
                <Text type="caption" color="secondary" className="companion-cap-empty">未检测到本机已装 Skill</Text>
              )}
            </div>
          )}

          {tab === 'mcp' && (
            <div className="companion-cap-list" data-testid="companion-mcp-menu">
              {mcps.length > 0 ? mcps.map(mcp => {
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
              }) : (
                <Text type="caption" color="secondary" className="companion-cap-empty">未检测到已配 MCP 服务</Text>
              )}
            </div>
          )}
        </div>

        <div className="companion-plus-footer">
          {isCommentDraft && onSaveCommentOnly && (
            <button
              type="button"
              className="companion-plus-action"
              data-testid="companion-save-comment-only"
              disabled={!canSaveCommentOnly}
              onClick={() => {
                handleOpenChange(false);
                onSaveCommentOnly();
              }}
            >
              <Glyph name="MessageSquarePlus" size={14} />
              <span>仅保存为待办评论</span>
            </button>
          )}
          {onExpandSession && (
            <button
              type="button"
              className="companion-plus-action"
              data-testid="companion-expand-session"
              onClick={() => {
                handleOpenChange(false);
                onExpandSession();
              }}
            >
              <Glyph name="MessagesSquare" size={14} />
              <span>展开本场景完整会话</span>
            </button>
          )}
        </div>
      </div>
  );

  return (
    <Popover
      isOpen={open}
      onOpenChange={handleOpenChange}
      placement="above"
      alignment="start"
      width={304}
      padding={0}
      className="companion-plus-popover"
      hasLightDismiss
      hasEscapeDismiss
      label="模型、Skill、MCP 与会话选项"
      content={menuContent}
    >
      {triggerProps => (
        <span className="companion-plus-trigger-wrap">
          <IconButton
            {...triggerProps}
            size="sm"
            variant="ghost"
            className="companion-plus-btn"
            label="模型、Skill、MCP 与会话选项"
            data-testid="companion-plus-trigger"
            aria-expanded={open}
            icon={<Glyph name="Plus" size={16} />}
            onPointerDown={event => {
              event.stopPropagation();
              openAtPointerDownRef.current = open;
            }}
            onClick={event => {
              event.stopPropagation();
              const wasOpenOnPress = openAtPointerDownRef.current;
              openAtPointerDownRef.current = false;
              if (!wasOpenOnPress && !open) {
                handleOpenChange(true);
              }
              triggerProps.onClick?.(event);
            }}
          />
          {badgeCount > 0 && <span className="companion-plus-dot" aria-hidden="true" />}
        </span>
      )}
    </Popover>
  );
}

export const CompanionCapabilitiesPicker = CompanionPlusMenu;
