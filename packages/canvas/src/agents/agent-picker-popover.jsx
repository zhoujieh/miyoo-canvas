import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { createPortal } from 'react-dom';
import { Button, IconButton, Text, Theme, Tooltip, neutralTheme } from '../ui/controls';
import { themeStore } from '../workspace/theme.mjs';
import { Segmented } from '../ui';
import { Presence } from '../ui/motion';
import { AgentBrandGlyph, Glyph } from '../ui/icons';
import { formatAgentSessionLabels } from './agent-target.mjs';
import {
  computeAnchoredPopoverStyle,
  formatEffortLabel,
  loadAgentLaunchPreference,
  normalizeLaunchGroupTarget,
  resolveInstalledAgentVisual,
  resolveSelectedLaunchAgent,
  resolveSelectedLaunchEffort,
  resolveSelectedLaunchModel,
} from './agent-launch-model.mjs';
import { generateClientLaunchId } from './use-agent-launch';
import { AgentTargetIcon, triggerAgentTitlesRefresh } from './agent-status-pill';
import {
  AgentGroupBindMenu,
  AgentLinkSessionsPanel,
  connectionModeLabel,
  formatAgentGroupTag,
} from './agent-session-manager';

/**
 * 统一轻量悬浮面板核心内容（支持 SSR 单测直接渲染，不依赖居中模态 Dialog）：
 * - view='create'：极简深色两栏（左竖向本机 Agent 图标栏 + 右极简模型列表 + 底部按需思考深度滑块 + 可选底部扩展槽）；
 * - view='sessions'：已连接会话列表（内置「新建连接会话」与按需「关联已有会话…」）。
 */
export function AgentPickerPanel({
  view = 'create',
  onViewChange = null,
  launchState = null,
  agents = [],
  selectedAgentId = null,
  currentGroupId = null,
  currentGroupTitle = null,
  storage = null,
  confirmLabel = null,
  footerSlot = null,
  secondarySessionsLabel = '或发给已有会话',
  backToSessionsLabel = '返回已连接会话',
  fromSessions = false,
  allowSessionSwitch = true,
  canCreate = true,
  groups = [],
  sessionActions = null,
  showSessionMeta = false,
  sessionItemTestId = 'agent-send-option',
  createTriggerTestId = 'agent-create-session-trigger',
  onSelectSession = null,
  onConfirmLaunch = null,
  onClose = null,
  onSelectionChange = null,
}) {
  const installedAgents = launchState?.agents ?? [];
  const defaultAgentId = launchState?.defaultAgentId ?? null;
  const launchAvailable = Boolean(launchState?.available) && installedAgents.length > 0;
  const launching = Boolean(launchState?.launching);

  const labeledSessions = useMemo(() => formatAgentSessionLabels(agents), [agents]);
  const groupTitleMap = useMemo(
    () => new Map((groups ?? []).filter(g => g?.id).map(g => [g.id, g.title || g.id])),
    [groups],
  );
  const targetGroup = useMemo(
    () => normalizeLaunchGroupTarget(currentGroupId, currentGroupTitle),
    [currentGroupId, currentGroupTitle],
  );

  const initialPref = useMemo(() => loadAgentLaunchPreference(storage), [storage]);
  const [pickedAgentId, setPickedAgentId] = useState(
    () => resolveSelectedLaunchAgent(installedAgents, initialPref, defaultAgentId)?.id ?? null,
  );
  const [pickedModelId, setPickedModelId] = useState(null);
  const [pickedEffort, setPickedEffort] = useState(null);
  const [submitError, setSubmitError] = useState('');
  const [retryOpId, setRetryOpId] = useState(null);
  const [submitting, setSubmitting] = useState(false);
  const [linkOpen, setLinkOpen] = useState(false);
  const [bindingAgentId, setBindingAgentId] = useState(null);
  const launchKeyRef = useRef(generateClientLaunchId());

  useEffect(() => {
    if (!installedAgents.length) return;
    if (pickedAgentId && installedAgents.some(item => item.id === pickedAgentId)) return;
    const pref = loadAgentLaunchPreference(storage);
    const resolved = resolveSelectedLaunchAgent(installedAgents, pref, defaultAgentId);
    setPickedAgentId(resolved?.id ?? null);
  }, [installedAgents, pickedAgentId, defaultAgentId, storage]);

  useEffect(() => {
    if (view !== 'create' || !pickedAgentId) return;
    void launchState?.ensureModels?.(pickedAgentId, { force: false });
  }, [view, pickedAgentId, launchState?.ensureModels]);

  const currentModels = useMemo(
    () => (pickedAgentId ? (launchState?.modelsByAgent?.[pickedAgentId] ?? []) : []),
    [pickedAgentId, launchState?.modelsByAgent],
  );
  const loadingModels = Boolean(pickedAgentId && launchState?.modelsLoadingByAgent?.[pickedAgentId]);
  const modelsError = pickedAgentId ? (launchState?.modelsErrorByAgent?.[pickedAgentId] ?? '') : '';

  const resolvedModel = useMemo(() => {
    const pref = loadAgentLaunchPreference(storage);
    if (pickedModelId) {
      const hit = currentModels.find(model => model.id === pickedModelId);
      if (hit) return hit;
    }
    return resolveSelectedLaunchModel(currentModels, pref, pickedAgentId);
  }, [currentModels, pickedModelId, pickedAgentId, storage]);

  const activeModelId = resolvedModel?.id ?? null;

  const resolvedEffort = useMemo(() => {
    if (!resolvedModel?.efforts?.length) return null;
    if (pickedEffort && resolvedModel.efforts.some(effort => effort.value === pickedEffort)) {
      return pickedEffort;
    }
    const pref = loadAgentLaunchPreference(storage);
    return resolveSelectedLaunchEffort(resolvedModel, pref, pickedAgentId);
  }, [resolvedModel, pickedEffort, pickedAgentId, storage]);

  const effortOptions = useMemo(() => (
    (resolvedModel?.efforts ?? []).map(effort => ({
      value: effort.value,
      label: formatEffortLabel(effort),
    }))
  ), [resolvedModel]);

  useEffect(() => {
    onSelectionChange?.({
      agent: pickedAgentId,
      model: activeModelId,
      effort: effortOptions.length > 0 ? resolvedEffort : null,
    });
  }, [pickedAgentId, activeModelId, effortOptions.length, resolvedEffort, onSelectionChange]);

  const busy = launching || submitting;
  const canConfirm = Boolean(
    launchAvailable
    && pickedAgentId
    && !busy
    && (!loadingModels || currentModels.length > 0),
  );

  const handleConfirm = useCallback(async ({ useRetryOp = false } = {}) => {
    if (!canConfirm || !onConfirmLaunch) return;
    setSubmitError('');
    setSubmitting(true);
    try {
      const result = await onConfirmLaunch({
        agent: pickedAgentId,
        model: activeModelId,
        effort: effortOptions.length > 0 ? resolvedEffort : null,
        groupId: targetGroup.groupId,
        groupTitle: targetGroup.groupTitle,
        retryLaunch: useRetryOp ? retryOpId : null,
        clientLaunchId: useRetryOp ? generateClientLaunchId() : launchKeyRef.current,
      });
      if (result?.ok) {
        setRetryOpId(null);
        launchKeyRef.current = generateClientLaunchId();
        onClose?.('confirmed');
        return;
      }
      if (!result?.busy) {
        setSubmitError(result?.message || '新建会话失败');
        setRetryOpId(result?.retryable ? result.operationId : null);
      }
    } finally {
      setSubmitting(false);
    }
  }, [
    canConfirm,
    onConfirmLaunch,
    pickedAgentId,
    activeModelId,
    effortOptions.length,
    resolvedEffort,
    targetGroup.groupId,
    targetGroup.groupTitle,
    retryOpId,
    onClose,
  ]);

  const handleCreateKeyDown = event => {
    if (event.key !== 'Enter' || event.shiftKey || event.metaKey || event.ctrlKey || event.altKey) return;
    if (!confirmLabel || !onConfirmLaunch || !canConfirm) return;
    const tag = event.target?.tagName;
    if (tag === 'INPUT' || tag === 'TEXTAREA') return;
    if (event.target?.closest?.('[data-testid="agent-picker-switch-sessions"], [data-testid="agent-link-existing-trigger"]')) return;
    event.preventDefault();
    event.stopPropagation();
    void handleConfirm({ useRetryOp: Boolean(retryOpId) });
  };

  if (view === 'sessions') {
    const hasActions = Boolean(sessionActions);
    return (
      <div className="agent-picker-sessions" data-testid="agent-session-list">
        <div className="agent-picker-session-rows" role="menu" aria-label="已连接会话">
          {labeledSessions.map(agent => {
            const title = agent.sessionTitle || agent.displayName || agent.brandLabel;
            const working = Boolean(agent.working || agent.launching);
            const mode = agent.connectionMode || 'mcp';
            const statusText = connectionModeLabel(agent);
            const isSelected = Boolean(selectedAgentId && selectedAgentId === agent.agentId);
            const isBinding = bindingAgentId === agent.agentId;
            const groupIds = Array.isArray(agent.groupIds) ? agent.groupIds : [];
            return (
              <div key={agent.agentId} className="agent-picker-session-entry" data-agent-session-entry={agent.agentId}>
                <div className="agent-picker-session-row-wrap" data-target-selected={isSelected ? 'true' : undefined}>
                  <button
                    type="button"
                    role="menuitem"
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
                    <span className="agent-picker-check" aria-hidden="true">
                      {isSelected ? <Glyph name="Check" size={13} /> : null}
                    </span>
                  </button>
                  {hasActions && (
                    <span className="agent-picker-session-actions">
                      <IconButton size="sm" variant="ghost" label="改绑场景" tooltip="改绑场景"
                        data-testid="agent-rebind-btn" data-agent-rebind={agent.agentId}
                        icon={<Glyph name="Link2" size={12} />}
                        onClick={event => {
                          event.stopPropagation();
                          setLinkOpen(false);
                          setBindingAgentId(prev => (prev === agent.agentId ? null : agent.agentId));
                        }} />
                      <IconButton size="sm" variant="ghost" label="从画布断开" tooltip="从画布断开"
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
          {!labeledSessions.length && (
            <div className="agent-picker-empty">暂无已连接会话</div>
          )}
        </div>

        {linkOpen && hasActions && (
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
        )}

        {(canCreate || hasActions) && !linkOpen && (
          <div className="agent-picker-sessions-footer">
            {canCreate && (
              <button
                type="button"
                role="menuitem"
                className="agent-picker-footer-action"
                data-testid={createTriggerTestId}
                onClick={event => {
                  event.stopPropagation();
                  setBindingAgentId(null);
                  setLinkOpen(false);
                  onViewChange?.('create');
                }}
              >
                <Glyph name="Plus" size={13} />
                <span>新建连接会话</span>
              </button>
            )}
            {hasActions && (
              <button
                type="button"
                className="agent-picker-footer-action agent-picker-footer-action--subtle"
                data-testid="agent-link-existing-trigger"
                onClick={event => {
                  event.stopPropagation();
                  setBindingAgentId(null);
                  setLinkOpen(true);
                  void sessionActions.fetchCandidates();
                }}
              >
                <Glyph name="Link" size={12} />
                <span>关联已有会话…</span>
              </button>
            )}
          </div>
        )}
      </div>
    );
  }

  const showSecondarySwitch = allowSessionSwitch && labeledSessions.length > 0 && Boolean(onViewChange);
  const renderedSlot = typeof footerSlot === 'function'
    ? footerSlot({
        agent: pickedAgentId,
        model: activeModelId,
        effort: effortOptions.length > 0 ? resolvedEffort : null,
        canConfirm,
        busy,
        retryOpId,
        confirm: () => handleConfirm({ useRetryOp: Boolean(retryOpId) }),
      })
    : footerSlot;
  const hasFooterSlot = Boolean(renderedSlot || (confirmLabel && onConfirmLaunch && launchAvailable));

  return (
    <div className="agent-picker-create" data-testid="agent-picker-create" onKeyDown={handleCreateKeyDown}>
      {launchAvailable ? (
        <div className="agent-picker-split">
          <div className="agent-picker-rail" role="tablist" aria-label="选择 Agent" aria-orientation="vertical">
            {installedAgents.map(agent => {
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
                    onClick={() => {
                      setPickedAgentId(agent.id);
                      setPickedModelId(null);
                      setPickedEffort(null);
                      setSubmitError('');
                      setRetryOpId(null);
                    }}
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

          <div className="agent-picker-models-pane">
            <div className="agent-picker-models-list" role="listbox" aria-label="选择模型" data-testid="agent-launch-models">
              {loadingModels && currentModels.length === 0 ? (
                <div className="agent-picker-models-state" data-testid="agent-launch-models-loading">
                  <Text type="caption" color="tertiary">加载模型…</Text>
                </div>
              ) : modelsError && currentModels.length === 0 ? (
                <div className="agent-picker-models-state" data-testid="agent-launch-models-error">
                  <Text type="caption" color="secondary">{modelsError}</Text>
                  <Button
                    size="sm"
                    variant="ghost"
                    label="重试"
                    onClick={() => { if (pickedAgentId) void launchState?.ensureModels?.(pickedAgentId, { force: true }); }}
                  />
                </div>
              ) : currentModels.length === 0 ? (
                <div className="agent-picker-models-state">
                  <Text type="caption" color="tertiary">默认模型</Text>
                </div>
              ) : (
                currentModels.map(model => {
                  const selected = model.id === activeModelId;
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
                      disabled={busy}
                      onClick={() => {
                        setPickedModelId(model.id);
                        setSubmitError('');
                      }}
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
          </div>
        </div>
      ) : (
        <div className="agent-picker-unavailable" data-testid="agent-picker-unavailable">
          <Text type="caption" color="secondary">未检测到可用本机 Agent</Text>
          {sessionActions && !linkOpen && (
            <button
              type="button"
              className="agent-picker-footer-action agent-picker-footer-action--subtle"
              data-testid="agent-link-existing-trigger"
              onClick={event => {
                event.stopPropagation();
                setLinkOpen(true);
                void sessionActions.fetchCandidates();
              }}
            >
              <Glyph name="Link" size={12} />
              <span>关联已有会话…</span>
            </button>
          )}
          {linkOpen && sessionActions && (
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
          )}
        </div>
      )}

      {launchAvailable && effortOptions.length > 0 && (
        <div className="agent-picker-effort" data-testid="agent-launch-effort">
          <Segmented
            label="思考深度"
            options={effortOptions}
            value={resolvedEffort}
            isDisabled={busy}
            layout="fill"
            onChange={setPickedEffort}
          />
        </div>
      )}

      {submitError && (
        <div className="agent-picker-error" role="alert" data-testid="agent-launch-error">
          <Text type="caption" color="secondary">{submitError}</Text>
        </div>
      )}

      {(hasFooterSlot || showSecondarySwitch) && (
        <div className="agent-picker-footer" data-testid="agent-picker-footer">
          {showSecondarySwitch && (
            <button
              type="button"
              className="agent-picker-secondary-link"
              data-testid="agent-picker-switch-sessions"
              disabled={busy}
              onClick={event => {
                event.stopPropagation();
                onViewChange?.('sessions');
              }}
            >
              {fromSessions ? backToSessionsLabel : secondarySessionsLabel}
            </button>
          )}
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
                    onClick={() => void handleConfirm({ useRetryOp: true })}
                  />
                ) : (
                  <Button
                    size="sm"
                    variant="primary"
                    data-testid="agent-launch-submit"
                    label={confirmLabel}
                    isLoading={busy}
                    isDisabled={!canConfirm}
                    onClick={() => void handleConfirm({ useRetryOp: false })}
                  />
                )
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

/**
 * 锚定在触发入口旁的统一轻量悬浮面板（createPortal + 自动防视口裁切，绝不使用居中模态 Dialog）。
 */
export function AgentPickerPopover({
  open = false,
  anchorRef,
  placement = 'above',
  alignment = 'end',
  testId = 'agent-picker-popover',
  focusNonce = 0,
  trapOutsideClick = false,
  onClose = null,
  onEscapeClose = null,
  onOutsideClose = null,
  onMouseEnter = null,
  onMouseLeave = null,
  ...panelProps
}) {
  const popoverRef = useRef(null);
  const [positioned, setPositioned] = useState(null);
  const themeSnapshot = useSyncExternalStore(
    themeStore ? themeStore.subscribe : () => () => {},
    themeStore ? themeStore.getSnapshot : () => ({ mode: 'light' }),
    () => ({ mode: 'light' }),
  );
  const themeMode = themeSnapshot?.mode === 'dark' ? 'dark' : 'light';

  const updatePosition = useCallback(() => {
    if (!anchorRef?.current || typeof window === 'undefined') return;
    const anchorRect = anchorRef.current.getBoundingClientRect();
    const popRect = popoverRef.current?.getBoundingClientRect();
    const estimatedWidth = panelProps.view === 'create' ? 296 : 264;
    const estimatedHeight = panelProps.view === 'create' ? 280 : 220;
    const result = computeAnchoredPopoverStyle(anchorRect, {
      placement,
      alignment,
      popoverWidth: popRect?.width || estimatedWidth,
      popoverHeight: popRect?.height || estimatedHeight,
      viewportWidth: window.innerWidth,
      viewportHeight: window.innerHeight,
      gap: 8,
      margin: 8,
    });
    if (result) setPositioned(result);
  }, [anchorRef, placement, alignment, panelProps.view]);

  useLayoutEffect(() => {
    if (!open) return;
    updatePosition();
    if (typeof requestAnimationFrame === 'function') {
      const raf = requestAnimationFrame(() => updatePosition());
      return () => cancelAnimationFrame(raf);
    }
    return undefined;
  }, [open, updatePosition, panelProps.view, panelProps.agents?.length]);

  useEffect(() => {
    if (!open) return;
    if (panelProps.view === 'sessions' && (panelProps.agents?.length ?? 0) > 0) {
      triggerAgentTitlesRefresh();
    }
  }, [open, panelProps.view, panelProps.agents?.length]);

  useEffect(() => {
    if (!open || !focusNonce || typeof requestAnimationFrame !== 'function') return;
    const raf = requestAnimationFrame(() => {
      const target = popoverRef.current?.querySelector(
        '[data-testid="agent-launch-submit"]:not(:disabled), [data-testid="agent-launch-model"][data-selected="true"], [data-testid="agent-send-option"], [data-testid="agent-launch-provider"][data-selected="true"]',
      );
      target?.focus?.({ preventScroll: true });
    });
    return () => cancelAnimationFrame(raf);
  }, [open, focusNonce, panelProps.view]);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = event => {
      const target = event.target;
      if (anchorRef?.current?.contains(target) || popoverRef.current?.contains(target)) return;
      if (target?.closest?.('[role="tooltip"]')) return;
      if (trapOutsideClick) {
        event.preventDefault();
        event.stopPropagation();
      }
      onClose?.('outside');
      onOutsideClose?.();
    };
    const onKeyDown = event => {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        onClose?.('escape');
        onEscapeClose?.();
      }
    };
    const onViewportChange = () => updatePosition();
    document.addEventListener('pointerdown', onPointerDown, true);
    document.addEventListener('keydown', onKeyDown, true);
    window.addEventListener('resize', onViewportChange);
    window.addEventListener('scroll', onViewportChange, true);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown, true);
      document.removeEventListener('keydown', onKeyDown, true);
      window.removeEventListener('resize', onViewportChange);
      window.removeEventListener('scroll', onViewportChange, true);
    };
  }, [open, anchorRef, trapOutsideClick, onClose, onEscapeClose, onOutsideClose, updatePosition]);

  useEffect(() => {
    if (!open || !popoverRef.current || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(() => updatePosition());
    observer.observe(popoverRef.current);
    return () => observer.disconnect();
  }, [open, updatePosition]);

  if (typeof document === 'undefined') return null;

  const motionName = positioned?.resolvedPlacement === 'below'
    ? 'menu-below'
    : positioned?.resolvedPlacement === 'left'
      ? 'menu-start'
      : 'menu-above';

  return createPortal(
    <Theme theme={neutralTheme} mode={themeMode}>
      <Presence
        show={open}
        motion={motionName}
        className="agent-picker-popover-layer"
        style={positioned?.style ?? { position: 'fixed', left: '-9999px', top: '-9999px', zIndex: 420 }}
        data-testid={testId}
        data-agent-picker-popover=""
        data-agent-picker-view={panelProps.view}
        data-placement={positioned?.resolvedPlacement ?? placement}
        onMouseEnter={onMouseEnter}
        onMouseLeave={onMouseLeave}
        onPointerDown={event => event.stopPropagation()}
        onClick={event => event.stopPropagation()}
      >
        <div ref={popoverRef} className="agent-picker-popover" data-agent-picker-surface={themeMode}>
          <AgentPickerPanel {...panelProps} onClose={onClose} />
        </div>
      </Presence>
    </Theme>,
    document.body,
  );
}
