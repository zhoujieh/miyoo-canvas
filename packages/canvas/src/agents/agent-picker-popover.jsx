import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { createPortal } from 'react-dom';
import { AnimatePresence, motion } from 'motion/react';
import { Button, IconButton, Text, Theme, Tooltip, neutralTheme } from '../ui/controls';
import { themeStore } from '../workspace/theme.mjs';
import { Presence } from '../ui/motion';
import { AgentBrandGlyph, Glyph } from '../ui/icons';
import { formatAgentSessionLabels } from './agent-target.mjs';
import {
  computeAnchoredPopoverStyle,
  filterLaunchableAgents,
  formatEffortLabel,
  loadAgentLaunchPreference,
  normalizeLaunchGroupTarget,
  resolveInstalledAgentVisual,
  resolveSelectedLaunchAgent,
  resolveSelectedLaunchEffort,
  resolveSelectedLaunchModel,
} from './agent-launch-model.mjs';
import { EffortElasticSlider } from './effort-elastic-slider';
import { generateClientLaunchId } from './use-agent-launch';
import { AgentTargetIcon, triggerAgentTitlesRefresh } from './agent-status-pill';
import {
  AgentLinkSessionsPanel,
  connectionModeLabel,
  formatAgentGroupTag,
} from './agent-session-manager';

function readReducedMotion() {
  return typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches;
}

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
  const installedAgents = useMemo(
    () => filterLaunchableAgents(launchState?.agents ?? []),
    [launchState?.agents],
  );
  const rawDefaultAgentId = launchState?.defaultAgentId ?? null;
  const defaultAgentId = useMemo(
    () => (rawDefaultAgentId && installedAgents.some(item => item.id === rawDefaultAgentId)
      ? rawDefaultAgentId
      : ((installedAgents.find(item => item.isDefault) ?? installedAgents[0])?.id ?? null)),
    [rawDefaultAgentId, installedAgents],
  );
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
  const [reduced, setReduced] = useState(readReducedMotion);
  const [viewportSize, setViewportSize] = useState(null);
  const activeViewRef = useRef(null);
  const launchKeyRef = useRef(generateClientLaunchId());

  useEffect(() => {
    if (typeof matchMedia !== 'function') return undefined;
    const media = matchMedia('(prefers-reduced-motion: reduce)');
    const sync = () => setReduced(media.matches);
    sync();
    media.addEventListener('change', sync);
    return () => media.removeEventListener('change', sync);
  }, []);

  useEffect(() => {
    if (view !== 'sessions' && linkOpen) setLinkOpen(false);
  }, [view, linkOpen]);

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

  const linkedAgentIds = useMemo(
    () => (agents ?? []).map(item => item?.agentId).filter(Boolean),
    [agents],
  );
  const hasActions = Boolean(sessionActions);
  const activeView = view === 'link' || (linkOpen && hasActions) ? 'link' : view;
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
  const hasEffortSlider = launchAvailable && effortOptions.length > 0;
  const viewTransition = {
    duration: reduced ? 0.06 : 0.18,
    ease: [0.2, 0.8, 0.2, 1],
  };
  const exitTransition = {
    duration: reduced ? 0.06 : 0.12,
    ease: [0.4, 0, 1, 1],
  };
  const sizeTransition = {
    duration: reduced ? 0 : 0.22,
    ease: [0.4, 0, 0.2, 1],
  };

  useLayoutEffect(() => {
    if (reduced) {
      setViewportSize(null);
      return undefined;
    }
    const el = activeViewRef.current;
    if (!el) return undefined;
    const sync = () => {
      const width = Math.ceil(el.offsetWidth);
      const height = Math.ceil(el.offsetHeight);
      if (!width || !height) return;
      setViewportSize(prev => (prev && prev.width === width && prev.height === height ? prev : { width, height }));
    };
    sync();
    if (typeof ResizeObserver === 'undefined') return undefined;
    const observer = new ResizeObserver(sync);
    observer.observe(el);
    return () => observer.disconnect();
  }, [activeView, reduced]);

  return (
    <motion.div
      className="agent-picker-viewport"
      data-agent-picker-active-view={activeView}
      initial={false}
      animate={!reduced && viewportSize ? { width: viewportSize.width, height: viewportSize.height } : undefined}
      transition={sizeTransition}
    >
      <AnimatePresence mode="popLayout" initial={false}>
        {activeView === 'sessions' ? (
          <motion.div
            key="sessions"
            ref={activeViewRef}
            className="agent-picker-view"
            initial={reduced ? { opacity: 0 } : { opacity: 0, x: -12 }}
            animate={{ opacity: 1, x: 0, transition: viewTransition }}
            exit={reduced ? { opacity: 0, transition: exitTransition } : { opacity: 0, x: -12, transition: exitTransition }}
          >
            <div className="agent-picker-sessions" data-testid="agent-session-list">
              <div className="agent-picker-session-rows" role="menu" aria-label="已连接会话">
                {labeledSessions.map(agent => {
                  const title = agent.sessionTitle || agent.displayName || agent.brandLabel;
                  const working = Boolean(agent.working || agent.launching);
                  const mode = agent.connectionMode || 'mcp';
                  const statusText = connectionModeLabel(agent);
                  const isSelected = Boolean(selectedAgentId && selectedAgentId === agent.agentId);
                  const visibleGroupTags = (Array.isArray(agent.groupIds) ? agent.groupIds : [])
                    .map(gid => ({ gid, label: formatAgentGroupTag(gid, groupTitleMap) }))
                    .filter(({ label }) => !title || !label || !title.includes(label));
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
                            {showSessionMeta && visibleGroupTags.length > 0 && (
                              <span className="agent-session-tags">
                                {visibleGroupTags.map(({ gid, label }) => (
                                  <span key={gid ?? ':ungrouped'} className="agent-session-tag" data-agent-group-tag={gid ?? ':ungrouped'}>
                                    {label}
                                  </span>
                                ))}
                              </span>
                            )}
                          </span>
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
                      onClick={event => {
                        event.stopPropagation();
                        setLinkOpen(false);
                        onViewChange?.('create');
                      }}
                    >
                      <span className="agent-picker-footer-action-icon" aria-hidden="true">
                        <Glyph name="Plus" size={14} />
                      </span>
                      <span className="agent-picker-footer-action-label">新建连接会话</span>
                    </button>
                  )}
                  {hasActions && (
                    <button
                      type="button"
                      role="menuitem"
                      className="agent-picker-footer-action"
                      data-testid="agent-link-existing-trigger"
                      onClick={event => {
                        event.stopPropagation();
                        setLinkOpen(true);
                        void sessionActions.fetchCandidates();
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
          </motion.div>
        ) : activeView === 'link' ? (
          <motion.div
            key="link"
            ref={activeViewRef}
            className="agent-picker-view"
            initial={reduced ? { opacity: 0 } : { opacity: 0, x: 14 }}
            animate={{ opacity: 1, x: 0, transition: viewTransition }}
            exit={reduced ? { opacity: 0, transition: exitTransition } : { opacity: 0, x: 14, transition: exitTransition }}
          >
            <AgentLinkSessionsPanel
              candidates={sessionActions?.candidates ?? []}
              linkedAgentIds={linkedAgentIds}
              loading={Boolean(sessionActions?.loadingCandidates)}
              error={sessionActions?.candidatesError ?? ''}
              busy={Boolean(sessionActions?.busy)}
              currentGroupId={currentGroupId}
              currentGroupTitle={currentGroupTitle}
              onLink={sessionActions?.linkSessions}
              onClose={() => {
                setLinkOpen(false);
                if (view === 'link') onViewChange?.('sessions');
              }}
            />
          </motion.div>
        ) : (
          <motion.div
            key="create"
            ref={activeViewRef}
            className="agent-picker-view"
            initial={reduced ? { opacity: 0 } : { opacity: 0, x: 14 }}
            animate={{ opacity: 1, x: 0, transition: viewTransition }}
            exit={reduced ? { opacity: 0, transition: exitTransition } : { opacity: 0, x: 14, transition: exitTransition }}
          >
            <div className="agent-picker-create" data-testid="agent-picker-create" onKeyDown={handleCreateKeyDown}>
              {launchAvailable ? (
                <div className="agent-picker-split">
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
                              onViewChange?.('sessions');
                            }}
                          >
                            <Glyph name="ArrowLeft" size={15} />
                          </button>
                        </Tooltip>
                        <span className="agent-picker-rail-divider" aria-hidden="true" />
                      </div>
                    )}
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
                            onViewChange?.('sessions');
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
                        setLinkOpen(true);
                        void sessionActions.fetchCandidates();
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
                          onChange={setPickedEffort}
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
          </motion.div>
        )}
      </AnimatePresence>
    </motion.div>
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
    const estimatedWidth = panelProps.view === 'create' || panelProps.view === 'link' ? 360 : 280;
    const estimatedHeight = panelProps.view === 'create' || panelProps.view === 'link' ? 316 : 240;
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
        onMouseEnter={event => {
          event.stopPropagation();
          onMouseEnter?.(event);
        }}
        onMouseLeave={onMouseLeave}
        onMouseMove={event => event.stopPropagation()}
        onPointerMove={event => event.stopPropagation()}
        onPointerDown={event => event.stopPropagation()}
        onClick={event => event.stopPropagation()}
      >
        <div ref={popoverRef} className="agent-picker-popover ui-glass" data-agent-picker-surface={themeMode}>
          <AgentPickerPanel {...panelProps} onClose={onClose} />
        </div>
      </Presence>
    </Theme>,
    document.body,
  );
}
