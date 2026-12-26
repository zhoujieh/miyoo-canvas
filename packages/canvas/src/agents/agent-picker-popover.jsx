import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { createPortal } from 'react-dom';
import { Button, IconButton, MiYooProvider, Text, Tooltip, canvasTheme } from '../ui/controls';
import { themeStore } from '../workspace/theme.mjs';
import { AnimatePresence, MOTION_DURATION, MOTION_EASE, Presence, motion, useReducedMotion } from '../ui/motion';
import { handleModelListKeyDown, useSlidingHighlightPill } from '../ui/use-sliding-highlight.mjs';
import { AgentBrandGlyph, Glyph } from '../ui/icons';
import { formatAgentSessionLabels } from './agent-target.mjs';
import {
  bindAgentPickerDismissListeners,
  computeAnchoredPopoverStyle,
  filterLaunchableAgents,
  formatEffortLabel,
  handleSessionListKeyDown,
  loadAgentLaunchPreference,
  normalizeLaunchGroupTarget,
  resolveEffectivePickerView,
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
  groups: _groups = [],
  sessionActions = null,
  showSessionMeta = false,
  showSubmitButton = true,
  hasPendingSubmit = false,
  sessionItemTestId = 'agent-send-option',
  createTriggerTestId = 'agent-create-session-trigger',
  onSelectSession = null,
  onConfirmLaunch = null,
  onClose = null,
  onSelectionChange = null,
  matchAnchorWidth = false,
  open = true,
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
  const reduced = Boolean(useReducedMotion());
  const [viewportSize, setViewportSize] = useState(null);
  const activeViewRef = useRef(null), sessionListRef = useRef(null), modelListRef = useRef(null), launchKeyRef = useRef(generateClientLaunchId());
  const sessionKbNavRef = useRef(false), sessionLastPtrRef = useRef({ x: null, y: null });
  const modelKbNavRef = useRef(false), modelLastPtrRef = useRef({ x: null, y: null });
  const [activeSessionIdx, setActiveSessionIdx] = useState(() => { const i = labeledSessions.findIndex(a => selectedAgentId && a.agentId === selectedAgentId); return i >= 0 ? i : 0; });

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

  const hasActions = Boolean(sessionActions);
  const activeView = resolveEffectivePickerView({ view, linkOpen, hasActions, sessionCount: labeledSessions.length, canCreate });
  useEffect(() => {
    if (activeView !== 'create' || !pickedAgentId) return;
    void launchState?.ensureModels?.(pickedAgentId, { force: false });
  }, [activeView, pickedAgentId, launchState?.ensureModels]);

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
  const prevActiveViewRef = useRef(activeView), viewChanged = prevActiveViewRef.current !== activeView;
  if (viewChanged) prevActiveViewRef.current = activeView;
  const navCount = labeledSessions.length + (canCreate ? 1 : 0) + (hasActions ? 1 : 0);
  const safeSessionIdx = navCount > 0 ? Math.max(0, Math.min(activeSessionIdx, navCount - 1)) : 0;
  const activeModelIdx = Math.max(0, currentModels.findIndex(m => m.id === activeModelId));
  const sessionPill = useSlidingHighlightPill({ listRef: sessionListRef, activeIndex: safeSessionIdx, itemCount: navCount, selector: '[data-active="true"]', reduced, visible: open && activeView === 'sessions' });
  const modelPill = useSlidingHighlightPill({ listRef: modelListRef, activeIndex: activeModelIdx, itemCount: currentModels.length, selector: '[data-model-active="true"]', reduced, resetKey: `${open ? '1' : '0'}:${pickedAgentId ?? ''}`, visible: open && activeView === 'create' && currentModels.length > 0 });
  useEffect(() => {
    if (activeView !== 'sessions' || navCount <= 0 || typeof document === 'undefined') return undefined;
    const onKeyDown = event => handleSessionListKeyDown(event, { activeIndex: safeSessionIdx, sessions: labeledSessions, canCreate, hasActions, onMove: idx => { sessionKbNavRef.current = true; setActiveSessionIdx(idx); }, onSelectSession, onCreate: () => { setLinkOpen(false); onViewChange?.('create'); }, onOpenLink: () => { setLinkOpen(true); void sessionActions.fetchCandidates(); } });
    document.addEventListener('keydown', onKeyDown, true); return () => document.removeEventListener('keydown', onKeyDown, true);
  }, [activeView, navCount, safeSessionIdx, labeledSessions, canCreate, hasActions, onSelectSession, onViewChange, sessionActions]);
  useEffect(() => {
    if (activeView !== 'create' || typeof document === 'undefined') return undefined;
    const onKeyDown = event => handleModelListKeyDown(event, {
      models: currentModels, activeIndex: activeModelIdx, busy, effortOptions, effortValue: resolvedEffort,
      showSubmitButton, hasPendingSubmit, canConfirm,
      onMove: idx => { modelKbNavRef.current = true; setPickedModelId(currentModels[idx]?.id ?? null); setSubmitError(''); },
      onEffortChange: val => { setPickedEffort(val); setSubmitError(''); },
      onConfirm: () => void handleConfirm({ useRetryOp: Boolean(retryOpId) }),
      onConfirmClose: () => onClose?.('confirmed'),
    });
    document.addEventListener('keydown', onKeyDown, true); return () => document.removeEventListener('keydown', onKeyDown, true);
  }, [activeView, currentModels, activeModelIdx, busy, effortOptions, resolvedEffort, showSubmitButton, hasPendingSubmit, canConfirm, handleConfirm, retryOpId, onClose]);
  const handleSessionHover = (idx, e) => { const x = e?.clientX, y = e?.clientY, p = sessionLastPtrRef.current; if (p.x === x && p.y === y) return; const hadPrev = p.x !== null && p.y !== null; sessionLastPtrRef.current = { x, y }; if (sessionKbNavRef.current && !hadPrev) return; sessionKbNavRef.current = false; setActiveSessionIdx(idx); };
  const handleModelHover = (idx, e) => { const x = e?.clientX, y = e?.clientY, p = modelLastPtrRef.current; if (p.x === x && p.y === y) return; const hadPrev = p.x !== null && p.y !== null; modelLastPtrRef.current = { x, y }; if (modelKbNavRef.current && !hadPrev) return; modelKbNavRef.current = false; const next = currentModels[idx]; if (next?.id && next.id !== activeModelId) { setPickedModelId(next.id); setSubmitError(''); } };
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
  const hasFooterSlot = Boolean(renderedSlot || (confirmLabel && onConfirmLaunch && launchAvailable && (showSubmitButton || retryOpId)));
  const hasEffortSlider = launchAvailable && effortOptions.length > 0;
  const viewTransition = useMemo(() => ({
    duration: reduced ? MOTION_DURATION.reduced : MOTION_DURATION.base,
    ease: MOTION_EASE.out,
  }), [reduced]);
  const exitTransition = useMemo(() => ({
    duration: reduced ? MOTION_DURATION.reduced : MOTION_DURATION.exit,
    ease: MOTION_EASE.in,
  }), [reduced]);
  const sizeTransition = useMemo(() => ({
    duration: reduced || !viewChanged ? 0 : 0.22,
    ease: MOTION_EASE.inOut,
  }), [reduced, viewChanged]);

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
  }, [activeView, reduced, currentModels.length, loadingModels, modelsError, effortOptions.length]);

  return (
    <motion.div
      className="agent-picker-viewport"
      data-agent-picker-active-view={activeView}
      initial={false}
      animate={!reduced && viewportSize
        ? (matchAnchorWidth ? { height: viewportSize.height } : { width: viewportSize.width, height: viewportSize.height })
        : undefined}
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
              <div ref={sessionListRef} className="agent-picker-session-rows" role="menu" aria-label="已连接会话">
                {labeledSessions.length > 0 && <motion.div className="agent-picker-active-pill" data-testid="agent-picker-active-pill" aria-hidden="true" style={sessionPill} />}
                {labeledSessions.map((agent, rowIdx) => {
                  const title = agent.sessionTitle || agent.displayName || agent.brandLabel;
                  const working = Boolean(agent.working || agent.launching);
                  const mode = agent.connectionMode || 'mcp';
                  const statusText = connectionModeLabel(agent);
                  const isSelected = Boolean(selectedAgentId && selectedAgentId === agent.agentId);
                  const isActive = rowIdx === safeSessionIdx;
                  return (
                    <div key={agent.agentId} className="agent-picker-session-entry" data-agent-session-entry={agent.agentId}
                      data-active={isActive ? 'true' : undefined} onMouseMove={e => handleSessionHover(rowIdx, e)}>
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
                      onMouseMove={e => handleSessionHover(labeledSessions.length, e)}
                      onClick={event => {
                        event.stopPropagation();
                        setLinkOpen(false);
                        onViewChange?.('create');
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
                      onMouseMove={e => handleSessionHover(labeledSessions.length + (canCreate ? 1 : 0), e)}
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
                    <div ref={modelListRef} className="agent-picker-models-list" role="listbox" aria-label="选择模型" data-testid="agent-launch-models">
                      {currentModels.length > 0 && <motion.div className="agent-picker-model-pill" data-testid="agent-picker-model-pill" aria-hidden="true" style={modelPill}><span className="agent-picker-check"><Glyph name="Check" size={13} /></span></motion.div>}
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
                        currentModels.map((model, modelIdx) => {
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
                              data-model-active={selected ? 'true' : undefined}
                              onMouseMove={e => handleModelHover(modelIdx, e)}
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
                            onClick={() => void handleConfirm({ useRetryOp: false })}
                          />
                        ) : null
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
  triggerRef = null,
  triggerSelector = null,
  placement = 'above',
  alignment = 'end',
  matchAnchorWidth = false,
  testId = 'agent-picker-popover',
  popoverClassName = '',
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

  const effectiveView = resolveEffectivePickerView({ view: panelProps.view, sessionCount: panelProps.agents?.length ?? 0, canCreate: panelProps.canCreate !== false });
  const updatePosition = useCallback(() => {
    if (!anchorRef?.current || typeof window === 'undefined') return;
    const anchorRect = anchorRef.current.getBoundingClientRect();
    const estimatedWidth = effectiveView === 'create' || effectiveView === 'link' ? 360 : 280;
    const estimatedHeight = effectiveView === 'create' || effectiveView === 'link' ? 316 : 240;
    const result = computeAnchoredPopoverStyle(anchorRect, { placement, alignment, popoverWidth: estimatedWidth, popoverHeight: estimatedHeight, viewportWidth: window.innerWidth, viewportHeight: window.innerHeight, gap: 8, margin: 8, anchorEdges: true, matchAnchorWidth });
    if (!result) return;
    setPositioned(prev => (
      prev
      && prev.resolvedPlacement === result.resolvedPlacement
      && prev.style?.left === result.style.left
      && prev.style?.right === result.style.right
      && prev.style?.top === result.style.top
      && prev.style?.bottom === result.style.bottom
      && prev.style?.width === result.style.width
        ? prev
        : result
    ));
  }, [anchorRef, placement, alignment, matchAnchorWidth, effectiveView]);

  useLayoutEffect(() => {
    if (!open) return;
    updatePosition();
  }, [open, updatePosition]);

  useEffect(() => {
    if (!open) return;
    if (effectiveView === 'sessions' && (panelProps.agents?.length ?? 0) > 0) {
      triggerAgentTitlesRefresh();
    }
  }, [open, effectiveView, panelProps.agents?.length]);

  useEffect(() => {
    if (!open || !focusNonce || typeof requestAnimationFrame !== 'function') return;
    const raf = requestAnimationFrame(() => {
      const target = popoverRef.current?.querySelector(
        '[data-testid="agent-launch-submit"]:not(:disabled, [aria-disabled="true"]), [data-testid="agent-launch-model"][data-selected="true"], [data-testid="agent-send-option"], [data-testid="agent-launch-provider"][data-selected="true"]',
      );
      target?.focus?.({ preventScroll: true });
    });
    return () => cancelAnimationFrame(raf);
  }, [open, focusNonce, effectiveView]);

  useEffect(() => {
    if (!open) return undefined;
    return bindAgentPickerDismissListeners({
      anchorRef, triggerRef, triggerSelector, popoverRef,
      matchAnchorWidth, trapOutsideClick, onClose, onEscapeClose, onOutsideClose,
      onViewportChange: updatePosition,
    });
  }, [open, anchorRef, triggerRef, triggerSelector, matchAnchorWidth, trapOutsideClick, onClose, onEscapeClose, onOutsideClose, updatePosition]);

  if (typeof document === 'undefined') return null;

  const isStartAligned = alignment === 'start';
  const motionName = positioned?.resolvedPlacement === 'below'
    ? (isStartAligned ? 'menu-below-start' : 'menu-below')
    : positioned?.resolvedPlacement === 'left'
      ? 'menu-start'
      : (isStartAligned ? 'menu-above-start' : 'menu-above');

  return createPortal(
    <MiYooProvider theme={canvasTheme} mode={themeMode}>
      <Presence
        show={open}
        motion={motionName}
        className="agent-picker-popover-layer"
        style={positioned?.style ?? { position: 'fixed', left: '-9999px', top: '-9999px', zIndex: 420 }}
        data-testid={testId}
        data-agent-picker-popover=""
        data-agent-picker-view={effectiveView}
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
        <div
          ref={popoverRef}
          className={['agent-picker-popover', 'ui-glass', popoverClassName].filter(Boolean).join(' ')}
          data-agent-picker-surface={themeMode}
          data-match-anchor-width={matchAnchorWidth ? 'true' : undefined}
        >
          <AgentPickerPanel {...panelProps} open={open} matchAnchorWidth={matchAnchorWidth} onClose={onClose} />
        </div>
      </Presence>
    </MiYooProvider>,
    document.body,
  );
}
