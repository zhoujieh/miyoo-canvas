import React from 'react';
import { Button, IconButton, StatusDot, Text, Tooltip } from '../ui/controls';
import { motion } from '../ui/motion';
import { AgentBrandGlyph, Glyph } from '../ui/icons';
import { resolveInstalledAgentVisual } from './agent-launch-model.mjs';
import { EffortElasticSlider } from './effort-elastic-slider';
import { AgentTargetIcon } from './agent-status-pill';
import { connectionModeLabel } from './agent-session-manager';

/**
 * 已连接会话列表视图：展示会话行（带滑动高亮背景与已选 ✓）以及底部「新建会话 / 关联已有会话」入口。
 */
export function AgentPickerSessionsView({
  sessionListRef,
  sessionPill,
  labeledSessions,
  selectedAgentId,
  safeSessionIdx,
  isSessionPillOnSelected,
  showSessionMeta,
  sessionItemTestId,
  createTriggerTestId,
  canCreate,
  hasActions,
  onSessionHover,
  onMouseLeave,
  onSelectSession,
  onOpenCreate,
  onOpenLink,
}) {
  return (
    <div className="agent-picker-sessions" data-testid="agent-session-list" onMouseLeave={onMouseLeave}>
      <div ref={sessionListRef} className="agent-picker-session-rows" role="menu" aria-label="已连接会话">
        {labeledSessions.length > 0 && (
          <motion.div
            className="agent-picker-active-pill"
            data-testid="agent-picker-active-pill"
            data-selected={isSessionPillOnSelected ? 'true' : undefined}
            aria-hidden="true"
            style={sessionPill}
          />
        )}
        {labeledSessions.map((agent, rowIdx) => {
          const title = agent.sessionTitle || agent.displayName || agent.brandLabel;
          const working = Boolean(agent.working || agent.launching);
          const mode = agent.connectionMode || 'mcp';
          const statusText = connectionModeLabel(agent);
          const isSelected = Boolean(selectedAgentId && selectedAgentId === agent.agentId);
          const isActive = rowIdx === safeSessionIdx;
          return (
            <div
              key={agent.agentId}
              className="agent-picker-session-entry"
              data-agent-session-entry={agent.agentId}
              data-active={isActive ? 'true' : undefined}
              onMouseMove={e => onSessionHover(rowIdx, e)}
            >
              <div className="agent-picker-session-row-wrap" data-target-selected={isSelected ? 'true' : undefined}>
                <button
                  type="button"
                  role="menuitem"
                  aria-checked={isSelected ? 'true' : undefined}
                  className="agent-picker-session-row"
                  data-testid={sessionItemTestId}
                  data-agent-pick={agent.agentId}
                  data-agent-brand={agent.brand || 'fallback'}
                  data-connection-mode={mode}
                  data-working={working ? 'true' : 'false'}
                  data-target-selected={isSelected ? 'true' : undefined}
                  onClick={event => {
                    event.stopPropagation();
                    onSelectSession?.(agent);
                  }}
                >
                  <AgentTargetIcon agent={agent} size={15} />
                  <span className="agent-picker-session-main">
                    <span className="agent-picker-session-head" data-meta={showSessionMeta && statusText ? 'true' : undefined}>
                      <span className="agent-picker-session-title">{title}</span>
                      {statusText && (
                        <span className="agent-picker-session-status" data-working="true">
                          {statusText}
                        </span>
                      )}
                    </span>
                  </span>
                  {isSelected && (
                    <span className="agent-picker-session-check" aria-hidden="true">
                      <Glyph name="Check" size={14} />
                    </span>
                  )}
                </button>
              </div>
            </div>
          );
        })}
        {!labeledSessions.length && (
          <div className="agent-picker-empty">暂无已连接会话</div>
        )}
      </div>

      {(canCreate || hasActions) && (
        <div className="agent-picker-sessions-footer">
          {canCreate && (
            <button
              type="button"
              role="menuitem"
              className="agent-picker-footer-action"
              data-testid={createTriggerTestId}
              data-active={safeSessionIdx === labeledSessions.length ? 'true' : undefined}
              onMouseMove={e => onSessionHover(labeledSessions.length, e)}
              onClick={event => {
                event.stopPropagation();
                onOpenCreate();
              }}
            >
              <span className="agent-picker-footer-action-icon" aria-hidden="true">
                <Glyph name="Plus" size={14} />
              </span>
              <span className="agent-picker-footer-action-label">新建会话</span>
            </button>
          )}
          {hasActions && (
            <button
              type="button"
              role="menuitem"
              className="agent-picker-footer-action"
              data-testid="agent-link-existing-trigger"
              data-active={safeSessionIdx === labeledSessions.length + (canCreate ? 1 : 0) ? 'true' : undefined}
              onMouseMove={e => onSessionHover(labeledSessions.length + (canCreate ? 1 : 0), e)}
              onClick={event => {
                event.stopPropagation();
                onOpenLink();
              }}
            >
              <span className="agent-picker-footer-action-icon" aria-hidden="true">
                <Glyph name="Link2" size={14} />
              </span>
              <span className="agent-picker-footer-action-label">关联已有会话</span>
            </button>
          )}
        </div>
      )}
    </div>
  );
}

/**
 * 新建/选型视图：左侧本机 Agent 图标栏 + 右侧模型列表（悬停背景胶囊与已选 ✓ 严格解耦）+ 底部思考深度滑块与按需提交槽。
 */
export function AgentPickerCreateView({
  launchAvailable,
  hasBots = false,
  isBotActive = false,
  normalizedBots = [],
  activeBotId = null,
  failedAvatars = null,
  showSecondarySwitch,
  hasActions,
  busy,
  installedAgents,
  pickedAgentId,
  modelListRef,
  modelPill,
  isModelPillOnSelected,
  currentModels,
  loadingModels,
  modelsError,
  activeModelId,
  highlightedModelIdx,
  submitError,
  hasFooterSlot,
  hasEffortSlider,
  effortOptions,
  resolvedEffort,
  renderedSlot,
  retryOpId,
  showSubmitButton,
  confirmLabel,
  canConfirm,
  onBackToSessions,
  onSelectBotRail = null,
  onSelectBot = null,
  onAvatarError = null,
  onSelectProvider,
  onRetryModels,
  onModelHover,
  onModelsMouseLeave,
  onSelectModel,
  onOpenLink,
  onEffortChange,
  onConfirm,
}) {
  return (
    <div className="agent-picker-create" data-testid="agent-picker-create">
      {(launchAvailable || hasBots) ? (
        <div className="agent-picker-split">
          <div className="agent-picker-rail-column">
            {hasBots ? (
              <div className="agent-picker-rail-top" data-testid="agent-picker-bot-rail-top">
                <Tooltip content="Bot" placement="start" focusTrigger="always">
                  <button
                    type="button"
                    role="tab"
                    aria-selected={isBotActive}
                    aria-label="Bot"
                    className="agent-picker-bot-tab"
                    data-testid="agent-picker-bot-tab"
                    data-selected={isBotActive ? 'true' : undefined}
                    disabled={busy}
                    onClick={() => onSelectBotRail?.()}
                  >
                    <Glyph name="Sparkles" size={16} />
                  </button>
                </Tooltip>
                <span className="agent-picker-rail-divider" aria-hidden="true" />
              </div>
            ) : showSecondarySwitch ? (
              <div className="agent-picker-rail-top">
                <Tooltip content="返回会话列表" placement="start" focusTrigger="always">
                  <button
                    type="button"
                    className="agent-picker-rail-back"
                    data-testid="agent-picker-switch-sessions"
                    aria-label="返回会话列表"
                    disabled={busy}
                    onClick={event => {
                      event.stopPropagation();
                      onBackToSessions();
                    }}
                  >
                    <Glyph name="ArrowLeft" size={15} />
                  </button>
                </Tooltip>
                <span className="agent-picker-rail-divider" aria-hidden="true" />
              </div>
            ) : null}
            <div className="agent-picker-rail" role="tablist" aria-label={hasBots ? '切换会话或 Agent' : '选择 Agent'} aria-orientation="vertical">
              {hasBots && showSecondarySwitch && (
                <Tooltip content="返回会话列表" placement="start" focusTrigger="always">
                  <button
                    type="button"
                    className="agent-picker-rail-back"
                    data-testid="agent-picker-switch-sessions"
                    aria-label="返回会话列表"
                    disabled={busy}
                    onClick={event => {
                      event.stopPropagation();
                      onBackToSessions();
                    }}
                  >
                    <Glyph name="ArrowLeft" size={15} />
                  </button>
                </Tooltip>
              )}
              {installedAgents.map(agent => {
                const visual = resolveInstalledAgentVisual(agent);
                const selected = !isBotActive && agent.id === pickedAgentId;
                return (
                  <Tooltip key={agent.id} content={visual.displayName} placement="start" focusTrigger="always">
                    <button
                      type="button"
                      role="tab"
                      aria-selected={selected}
                      aria-label={visual.displayName}
                      className="agent-picker-provider-btn"
                      data-testid="agent-launch-provider"
                      data-provider-id={agent.id}
                      data-agent-brand={visual.brand || 'fallback'}
                      data-selected={selected ? 'true' : undefined}
                      disabled={busy}
                      onClick={() => onSelectProvider(agent.id)}
                    >
                      {visual.brand ? (
                        <AgentBrandGlyph brand={visual.brand} size={18} />
                      ) : (
                        <span className="agent-picker-provider-initial" aria-hidden="true">{visual.initial}</span>
                      )}
                    </button>
                  </Tooltip>
                );
              })}
            </div>
          </div>

          <div className="agent-picker-models-pane">
            {isBotActive ? (
              <div className="agent-picker-bots-list" role="listbox" aria-label="选择 Bot" data-testid="agent-bot-list">
                {normalizedBots.map(bot => {
                  const selected = bot.id === activeBotId;
                  const avatarKey = `${bot.id}\0${bot.avatarUrl ?? ''}`;
                  const showAvatarImg = Boolean(bot.avatarUrl && !failedAvatars?.has?.(avatarKey));
                  return (
                    <button
                      key={bot.id}
                      type="button"
                      role="option"
                      aria-selected={selected}
                      className="agent-picker-bot-item"
                      data-testid="agent-bot-item"
                      data-bot-id={bot.id}
                      data-bot-host={bot.host || undefined}
                      data-bot-status={bot.status}
                      data-selected={selected ? 'true' : undefined}
                      disabled={busy}
                      onClick={() => onSelectBot?.(bot)}
                    >
                      <span className="agent-picker-bot-avatar" aria-hidden={showAvatarImg ? undefined : 'true'}>
                        {showAvatarImg ? (
                          <img
                            src={bot.avatarUrl}
                            alt=""
                            className="agent-picker-bot-avatar-img"
                            loading="lazy"
                            decoding="async"
                            referrerPolicy="no-referrer"
                            onError={() => onAvatarError?.(avatarKey)}
                          />
                        ) : (
                          <span className="agent-picker-bot-avatar-initial">{bot.initial}</span>
                        )}
                      </span>
                      <span className="agent-picker-bot-main">
                        <span className="agent-picker-bot-head">
                          <span className="agent-picker-bot-name">{bot.name}</span>
                          <span className="agent-picker-bot-status">
                            <StatusDot variant={bot.statusMeta.variant} label={bot.statusMeta.label} />
                          </span>
                        </span>
                        {bot.description && <span className="agent-picker-bot-desc">{bot.description}</span>}
                      </span>
                      <span className="agent-picker-check" aria-hidden="true">
                        {selected ? <Glyph name="Check" size={13} /> : null}
                      </span>
                    </button>
                  );
                })}
              </div>
            ) : (
              <div
                ref={modelListRef}
                className="agent-picker-models-list"
                role="listbox"
                aria-label="选择模型"
                data-testid="agent-launch-models"
                onMouseLeave={onModelsMouseLeave}
              >
                {currentModels.length > 0 && (
                  <motion.div
                    className="agent-picker-model-pill"
                    data-testid="agent-picker-model-pill"
                    data-selected={isModelPillOnSelected ? 'true' : undefined}
                    aria-hidden="true"
                    style={modelPill}
                  />
                )}
                {loadingModels && currentModels.length === 0 ? (
                  <div className="agent-picker-models-state" data-testid="agent-launch-models-loading">
                    <Text type="caption" color="tertiary">加载模型…</Text>
                  </div>
                ) : modelsError && currentModels.length === 0 ? (
                  <div className="agent-picker-models-state" data-testid="agent-launch-models-error">
                    <Text type="caption" color="secondary">{modelsError}</Text>
                    <Button size="sm" variant="ghost" label="重试" onClick={onRetryModels} />
                  </div>
                ) : currentModels.length === 0 ? (
                  <div className="agent-picker-models-state">
                    <Text type="caption" color="tertiary">默认模型</Text>
                  </div>
                ) : (
                  currentModels.map((model, modelIdx) => {
                    const selected = model.id === activeModelId;
                    const isHighlighted = modelIdx === highlightedModelIdx;
                    return (
                      <button
                        key={model.id}
                        type="button"
                        role="option"
                        aria-selected={selected}
                        className="agent-picker-model-item"
                        data-testid="agent-launch-model"
                        data-model-id={model.id}
                        data-selected={selected ? 'true' : undefined}
                        data-model-active={isHighlighted ? 'true' : undefined}
                        onMouseMove={e => onModelHover(modelIdx, e)}
                        disabled={busy}
                        onClick={() => onSelectModel(model)}
                      >
                        <span className="agent-picker-model-label">{model.label}</span>
                        <span className="agent-picker-check" aria-hidden="true">
                          {selected ? <Glyph name="Check" size={13} /> : null}
                        </span>
                      </button>
                    );
                  })
                )}
              </div>
            )}
          </div>
        </div>
      ) : (
        <div className="agent-picker-unavailable" data-testid="agent-picker-unavailable">
          {showSecondarySwitch && (
            <div className="agent-picker-unavailable-header">
              <Tooltip content="返回会话列表" placement="start" focusTrigger="always">
                <button
                  type="button"
                  className="agent-picker-rail-back"
                  data-testid="agent-picker-switch-sessions"
                  aria-label="返回会话列表"
                  disabled={busy}
                  onClick={event => {
                    event.stopPropagation();
                    onBackToSessions();
                  }}
                >
                  <Glyph name="ArrowLeft" size={15} />
                </button>
              </Tooltip>
            </div>
          )}
          <Text type="caption" color="secondary">未检测到可用本机 Agent</Text>
          {hasActions && (
            <button
              type="button"
              className="agent-picker-footer-action"
              data-testid="agent-link-existing-trigger"
              onClick={event => {
                event.stopPropagation();
                onOpenLink();
              }}
            >
              <span className="agent-picker-footer-action-icon" aria-hidden="true">
                <Glyph name="Link2" size={14} />
              </span>
              <span className="agent-picker-footer-action-label">关联已有会话</span>
            </button>
          )}
        </div>
      )}

      {submitError && (
        <div className="agent-picker-error" role="alert" data-testid="agent-launch-error">
          <Text type="caption" color="secondary">{submitError}</Text>
        </div>
      )}

      {(hasFooterSlot || hasEffortSlider) && (
        <div className="agent-picker-footer" data-testid="agent-picker-footer">
          <div className="agent-picker-footer-effort">
            {hasEffortSlider ? (
              <div className="agent-picker-effort" data-testid="agent-launch-effort">
                <EffortElasticSlider
                  label="思考深度"
                  options={effortOptions}
                  value={resolvedEffort}
                  isDisabled={busy}
                  onChange={onEffortChange}
                />
              </div>
            ) : null}
          </div>
          {hasFooterSlot && (
            <div className="agent-picker-footer-slot" data-testid="agent-picker-footer-slot">
              {renderedSlot ?? (
                retryOpId ? (
                  <Button
                    size="sm"
                    variant="primary"
                    data-testid="agent-launch-retry"
                    label="幂等重试"
                    isLoading={busy}
                    isDisabled={busy}
                    onClick={() => void onConfirm({ useRetryOp: true })}
                  />
                ) : showSubmitButton ? (
                  <IconButton
                    size="sm"
                    variant="primary"
                    className="agent-picker-submit-btn"
                    data-testid="agent-launch-submit"
                    label={confirmLabel}
                    tooltip={confirmLabel}
                    icon={<Glyph name="ArrowUp" size={14} />}
                    isLoading={busy}
                    isDisabled={!canConfirm}
                    onClick={() => void onConfirm({ useRetryOp: false })}
                  />
                ) : null
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
