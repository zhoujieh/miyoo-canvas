// @ts-check
import React, { useId, useRef } from 'react';
import { Button, IconButton, Text, Tooltip } from '../ui/controls';
import { LayoutGroup, MOTION_DURATION, MOTION_EASE, SHARED_LAYOUT_SPRING, motion } from '../ui/motion';
import { AgentBrandGlyph, Glyph } from '../ui/icons';
import { resolveInstalledAgentVisual, resolveNextListIndex } from './agent-launch-model.mjs';
import { EffortElasticSlider } from './effort-elastic-slider';
import { AgentTargetIcon } from './agent-status-pill';
import { connectionModeLabel } from './agent-session-manager';

/**
 * 第一层统一对话目标列表视图：
 * - 上半区：在线可用 Bot 列表（圆形头像 + 名称 + 选中对勾，无副标题与状态点）；
 * - 下半区：已连接会话列表（与 Bot 共用滑动高亮胶囊与键盘导航，选中对勾互斥）；
 * - 底部固定动作行：「+ 新建会话」与按需「关联已有会话」。
 */
export function AgentPickerSessionsView(/** @type {any} */ {
  sessionListRef,
  sessionPill,
  onlineBots = [],
  activeBotId = null,
  failedAvatars = null,
  labeledSessions,
  selectedAgentId,
  highlightedSessionIdx = null,
  showSessionMeta,
  sessionItemTestId,
  createTriggerTestId,
  canCreate,
  hasActions,
  onSessionHover,
  onMouseLeave,
  onSelectBot = null,
  onAvatarError = null,
  onSelectSession,
  onOpenCreate,
  onOpenLink,
}) {
  const botCount = onlineBots.length;
  const totalTargets = botCount + labeledSessions.length;
  const showSectionDivider = botCount > 0 && labeledSessions.length > 0;

  return (
    <div className="agent-picker-sessions" data-testid="agent-session-list" onMouseLeave={onMouseLeave}>
      <div ref={sessionListRef} className="agent-picker-session-rows" role="menu" aria-label="对话目标">
        {totalTargets > 0 && (
          <motion.div
            className="agent-picker-active-pill"
            data-testid="agent-picker-active-pill"
            aria-hidden="true"
            style={sessionPill}
          />
        )}
        {onlineBots.map((/** @type {any} */ bot, /** @type {any} */ botIdx) => {
          const isSelected = Boolean(activeBotId && activeBotId === bot.id);
          const isActive = botIdx === highlightedSessionIdx;
          const avatarKey = `${bot.id}\0${bot.avatarUrl ?? ''}`;
          const showAvatarImg = Boolean(bot.avatarUrl && !failedAvatars?.has?.(avatarKey));
          return (
            <div
              key={bot.id}
              className="agent-picker-bot-entry"
              data-active={isActive ? 'true' : undefined}
              onMouseMove={e => onSessionHover(botIdx, e)}
            >
              <button
                type="button"
                role="menuitem"
                aria-checked={isSelected ? 'true' : undefined}
                className="agent-picker-bot-item"
                data-testid="agent-bot-item"
                data-bot-id={bot.id}
                data-bot-host={bot.host || undefined}
                data-bot-status={bot.status}
                data-selected={isSelected ? 'true' : undefined}
                onClick={event => {
                  event.stopPropagation();
                  onSelectBot?.(bot);
                }}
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
                <span className="agent-picker-bot-name">{bot.name}</span>
                {isSelected && (
                  <span className="agent-picker-session-check" aria-hidden="true">
                    <Glyph name="Check" size={14} />
                  </span>
                )}
              </button>
            </div>
          );
        })}
        {showSectionDivider && (
          <div className="agent-picker-section-divider" data-testid="agent-picker-section-divider" role="separator" />
        )}
        {labeledSessions.map((/** @type {any} */ agent, /** @type {any} */ idx) => {
          const rowIdx = botCount + idx;
          const title = agent.sessionTitle || agent.displayName || agent.brandLabel;
          const working = Boolean(agent.working || agent.launching);
          const mode = agent.connectionMode || 'mcp';
          const statusText = connectionModeLabel(agent);
          const isSelected = !activeBotId && Boolean(selectedAgentId && selectedAgentId === agent.agentId);
          const isActive = rowIdx === highlightedSessionIdx;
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
                  <span className="agent-picker-session-icon" aria-hidden="true">
                    <AgentTargetIcon agent={agent} size={16} />
                  </span>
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
        {totalTargets === 0 && (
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
              data-active={highlightedSessionIdx === totalTargets ? 'true' : undefined}
              onMouseMove={e => onSessionHover(totalTargets, e)}
              onClick={event => {
                event.stopPropagation();
                onOpenCreate();
              }}
            >
              <span className="agent-picker-footer-action-icon" aria-hidden="true">
                <Glyph name="Plus" size={15} />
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
              data-active={highlightedSessionIdx === totalTargets + (canCreate ? 1 : 0) ? 'true' : undefined}
              onMouseMove={e => onSessionHover(totalTargets + (canCreate ? 1 : 0), e)}
              onClick={event => {
                event.stopPropagation();
                onOpenLink();
              }}
            >
              <span className="agent-picker-footer-action-icon" aria-hidden="true">
                <Glyph name="Link2" size={15} />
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
 * 第二层新建会话视图：纯粹的「左侧返回 + 本机编码 Agent 图标栏 + 右侧模型列表 + 底部思考深度滑块与按需提交槽」。
 */
export function AgentPickerCreateView(/** @type {any} */ {
  reduced = false,
  launchAvailable,
  showSecondarySwitch,
  hasActions,
  busy,
  installedAgents,
  pickedAgentId,
  modelListRef,
  modelPill,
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
  onSelectProvider,
  onRetryModels,
  onModelHover,
  onModelsMouseLeave,
  onSelectModel,
  onOpenLink,
  onEffortChange,
  onConfirm,
}) {
  const railGroupId = useId();
  const railIndicatorLayoutId = `agent-picker-rail-indicator-${railGroupId}`;
  const railIndicatorTransition = reduced ? { duration: 0 } : { layout: SHARED_LAYOUT_SPRING };
  const paneContentKey = `agent:${pickedAgentId ?? 'none'}`;
  const lastPaneKeyRef = useRef(paneContentKey);
  const paneSwitched = lastPaneKeyRef.current !== paneContentKey;
  if (paneSwitched) lastPaneKeyRef.current = paneContentKey;
  const paneTransition = reduced
    ? { duration: 0 }
    : { duration: MOTION_DURATION.fast, ease: MOTION_EASE.out };

  const handleRailKeyDown = (/** @type {any} */ event) => {
    if (!event || event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey) return;
    if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
    const buttons = [...(event.currentTarget?.querySelectorAll?.('[data-testid="agent-launch-provider"]:not(:disabled)') ?? [])];
    if (!buttons.length) return;
    const doc = event.currentTarget?.ownerDocument ?? (typeof document !== 'undefined' ? document : null);
    const focusedIdx = doc ? buttons.indexOf(doc.activeElement) : -1;
    const selectedIdx = buttons.findIndex(btn => btn.getAttribute?.('data-selected') === 'true');
    const currentIdx = focusedIdx >= 0 ? focusedIdx : selectedIdx;
    const nextIdx = resolveNextListIndex(currentIdx, event.key, buttons.length);
    event.preventDefault();
    event.stopPropagation();
    buttons[nextIdx]?.focus?.({ preventScroll: true });
  };

  return (
    <div className="agent-picker-create" data-testid="agent-picker-create">
      {launchAvailable ? (
        <div className="agent-picker-split">
          <LayoutGroup id={railGroupId}>
            <div className="agent-picker-rail-column">
              {showSecondarySwitch && (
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
              )}
              <div className="agent-picker-rail" role="tablist" aria-label="选择 Agent" aria-orientation="vertical" onKeyDown={handleRailKeyDown}>
                {installedAgents.map((/** @type {any} */ agent) => {
                  const visual = resolveInstalledAgentVisual(agent);
                  const selected = agent.id === pickedAgentId;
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
                        {selected && (
                          <motion.span
                            className="agent-picker-rail-indicator"
                            data-testid="agent-picker-rail-indicator"
                            layoutId={reduced ? undefined : railIndicatorLayoutId}
                            transition={railIndicatorTransition}
                            aria-hidden="true"
                          />
                        )}
                        <span className="agent-picker-rail-icon" aria-hidden="true">
                          {visual.brand ? (
                            <AgentBrandGlyph brand={visual.brand} size={18} />
                          ) : (
                            <span className="agent-picker-provider-initial">{visual.initial}</span>
                          )}
                        </span>
                      </button>
                    </Tooltip>
                  );
                })}
              </div>
            </div>
          </LayoutGroup>

          <div className="agent-picker-models-pane">
            <motion.div
              key={paneContentKey}
              className="agent-picker-pane-stage"
              initial={reduced || !paneSwitched ? false : { opacity: 0, y: 4 }}
              animate={{ opacity: 1, y: 0 }}
              transition={paneTransition}
            >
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
                  currentModels.map((/** @type {any} */ model, /** @type {any} */ modelIdx) => {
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
            </motion.div>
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
                <Glyph name="Link2" size={15} />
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
