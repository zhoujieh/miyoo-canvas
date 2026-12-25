import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { createPortal } from 'react-dom';
import { Button, IconButton, MiYooProvider, StatusDot, Text, Tooltip, canvasTheme } from '../ui/controls';
import { themeStore } from '../workspace/theme.mjs';
import { AnimatePresence, MOTION_DURATION, MOTION_EASE, Presence, motion, useReducedMotion } from '../ui/motion';
import { AgentBrandGlyph, Glyph } from '../ui/icons';
import { formatAgentSessionLabels } from './agent-target.mjs';
import {
  buildSelectBotPayload, computeAnchoredPopoverStyle, filterLaunchableAgents, formatEffortLabel,
  loadAgentLaunchPreference, loadSelectedBotPreference, normalizeBotDescriptors, normalizeFetchBotsResult,
  normalizeLaunchGroupTarget, resolveBotScopeKey, resolveInstalledAgentVisual, resolveSelectedBotId,
  resolveSelectedLaunchAgent, resolveSelectedLaunchEffort, resolveSelectedLaunchModel,
  resolveServerBotId, saveSelectedBotPreference,
} from './agent-launch-model.mjs';
import { EffortElasticSlider } from './effort-elastic-slider';
import { generateClientLaunchId } from './use-agent-launch';
import { AgentTargetIcon, triggerAgentTitlesRefresh } from './agent-status-pill';
import {
  AgentLinkSessionsPanel,
  connectionModeLabel,
} from './agent-session-manager';

/** 统一轻量悬浮面板核心内容：view='create' 两栏（按需顶部固定 Bot + 本机 Agent + 右侧列表）/ view='sessions' 已连接会话。 */
export function AgentPickerPanel({
  view = 'create', onViewChange = null, launchState = null, agents = [], selectedAgentId = null,
  currentGroupId = null, currentGroupTitle = null, projectId = null, storage = null, confirmLabel = null,
  footerSlot = null, secondarySessionsLabel = '或发给已有会话', backToSessionsLabel = '返回已连接会话',
  fromSessions = false, allowSessionSwitch = true, canCreate = true, groups: _groups = [],
  sessionActions = null, showSessionMeta = false, sessionItemTestId = 'agent-send-option',
  createTriggerTestId = 'agent-create-session-trigger', onSelectSession = null, onConfirmLaunch = null,
  onClose = null, onSelectionChange = null, matchAnchorWidth = false,
  bots = undefined, selectedBotId = null, onSelectBot = null, adapter = null, catalog = null,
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
  const targetGroup = useMemo(() => normalizeLaunchGroupTarget(currentGroupId, currentGroupTitle), [currentGroupId, currentGroupTitle]);
  const [fetchedBotState, setFetchedBotState] = useState({ bots: [], selectedBot: null, sceneBots: null });
  const [failedAvatars, setFailedAvatars] = useState(() => new Set());
  const externalBots = Array.isArray(bots) ? bots : (Array.isArray(catalog?.bots) ? catalog.bots : (Array.isArray(launchState?.bots) ? launchState.bots : null));
  const fetchBotsFn = adapter?.fetchBots ?? launchState?.fetchBots ?? null;
  const selectBotFn = adapter?.selectBot ?? launchState?.selectBot ?? null;
  useEffect(() => {
    if (externalBots !== null || typeof fetchBotsFn !== 'function') return undefined;
    let cancelled = false;
    Promise.resolve().then(() => fetchBotsFn())
      .then(result => { if (!cancelled) setFetchedBotState(normalizeFetchBotsResult(result)); })
      .catch(() => { if (!cancelled) setFetchedBotState({ bots: [], selectedBot: null, sceneBots: null }); });
    return () => { cancelled = true; };
  }, [externalBots, fetchBotsFn]);
  const normalizedBots = useMemo(() => normalizeBotDescriptors(externalBots ?? fetchedBotState.bots), [externalBots, fetchedBotState.bots]);
  const hasBots = normalizedBots.length > 0;
  const botScopeKey = useMemo(() => resolveBotScopeKey(projectId, currentGroupId), [projectId, currentGroupId]);
  const [pickedBotId, setPickedBotId] = useState(() => loadSelectedBotPreference(storage, botScopeKey));
  useEffect(() => { setPickedBotId(loadSelectedBotPreference(storage, botScopeKey)); }, [storage, botScopeKey]);
  const serverBotId = useMemo(() => resolveServerBotId({
    sceneBots: catalog?.sceneBots ?? launchState?.sceneBots ?? fetchedBotState.sceneBots,
    selectedBot: catalog?.selectedBot ?? launchState?.selectedBot ?? fetchedBotState.selectedBot,
    groupId: targetGroup.groupId,
  }), [catalog?.sceneBots, catalog?.selectedBot, launchState?.sceneBots, launchState?.selectedBot, fetchedBotState.sceneBots, fetchedBotState.selectedBot, targetGroup.groupId]);
  const activeBotId = useMemo(() => resolveSelectedBotId(normalizedBots, selectedBotId, pickedBotId, serverBotId), [normalizedBots, selectedBotId, pickedBotId, serverBotId]);
  const userPickedRailRef = useRef(false);
  const [railSection, setRailSection] = useState(() => (hasBots && !fromSessions ? 'bot' : 'agent'));
  useEffect(() => {
    if (!hasBots) setRailSection('agent');
    else if (!userPickedRailRef.current && !fromSessions) setRailSection('bot');
  }, [hasBots, fromSessions]);
  const isBotActive = hasBots && railSection === 'bot';
  const handlePickBot = useCallback(bot => {
    saveSelectedBotPreference(storage, botScopeKey, bot.id);
    setPickedBotId(bot.id);
    if (typeof selectBotFn === 'function') {
      Promise.resolve().then(() => selectBotFn(buildSelectBotPayload(bot, targetGroup.groupId))).catch(() => {});
    }
    onSelectBot?.(bot.raw ?? bot);
  }, [storage, botScopeKey, selectBotFn, targetGroup.groupId, onSelectBot]);
  const markAvatarFailed = useCallback(key => { setFailedAvatars(prev => (prev.has(key) ? prev : new Set([...prev, key]))); }, []);
  const initialPref = useMemo(() => loadAgentLaunchPreference(storage), [storage]);
  const [pickedAgentId, setPickedAgentId] = useState(() => resolveSelectedLaunchAgent(installedAgents, initialPref, defaultAgentId)?.id ?? null);
  const [pickedModelId, setPickedModelId] = useState(null);
  const [pickedEffort, setPickedEffort] = useState(null);
  const [submitError, setSubmitError] = useState('');
  const [retryOpId, setRetryOpId] = useState(null);
  const [submitting, setSubmitting] = useState(false);
  const [linkOpen, setLinkOpen] = useState(false);
  const reduced = Boolean(useReducedMotion());
  const [viewportSize, setViewportSize] = useState(null);
  const activeViewRef = useRef(null);
  const launchKeyRef = useRef(generateClientLaunchId());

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
        agent: pickedAgentId, model: activeModelId, effort: effortOptions.length > 0 ? resolvedEffort : null,
        groupId: targetGroup.groupId, groupTitle: targetGroup.groupTitle,
        retryLaunch: useRetryOp ? retryOpId : null, clientLaunchId: useRetryOp ? generateClientLaunchId() : launchKeyRef.current,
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
  }, [canConfirm, onConfirmLaunch, pickedAgentId, activeModelId, effortOptions.length, resolvedEffort, targetGroup.groupId, targetGroup.groupTitle, retryOpId, onClose]);

  const handleCreateKeyDown = event => {
    if (isBotActive) return;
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
  const hasFooterSlot = Boolean(renderedSlot || (confirmLabel && onConfirmLaunch && launchAvailable && !isBotActive));
  const hasEffortSlider = launchAvailable && !isBotActive && effortOptions.length > 0;
  const viewTransition = useMemo(() => ({ duration: reduced ? MOTION_DURATION.reduced : MOTION_DURATION.base, ease: MOTION_EASE.out }), [reduced]);
  const exitTransition = useMemo(() => ({ duration: reduced ? MOTION_DURATION.reduced : MOTION_DURATION.exit, ease: MOTION_EASE.in }), [reduced]);
  const sizeTransition = useMemo(() => ({ duration: reduced ? 0 : 0.22, ease: MOTION_EASE.inOut }), [reduced]);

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
              <div className="agent-picker-session-rows" role="menu" aria-label="已连接会话">
                {labeledSessions.map(agent => {
                  const title = agent.sessionTitle || agent.displayName || agent.brandLabel;
                  const working = Boolean(agent.working || agent.launching);
                  const mode = agent.connectionMode || 'mcp';
                  const statusText = connectionModeLabel(agent);
                  const isSelected = Boolean(selectedAgentId && selectedAgentId === agent.agentId);
                  return (
                    <div key={agent.agentId} className="agent-picker-session-entry" data-agent-session-entry={agent.agentId}>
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
                    <button type="button" role="menuitem" className="agent-picker-footer-action" data-testid={createTriggerTestId}
                      onClick={event => { event.stopPropagation(); setLinkOpen(false); onViewChange?.('create'); }}>
                      <span className="agent-picker-footer-action-icon" aria-hidden="true"><Glyph name="Plus" size={14} /></span>
                      <span className="agent-picker-footer-action-label">新建会话</span>
                    </button>
                  )}
                  {hasActions && (
                    <button type="button" role="menuitem" className="agent-picker-footer-action" data-testid="agent-link-existing-trigger"
                      onClick={event => { event.stopPropagation(); setLinkOpen(true); void sessionActions.fetchCandidates(); }}>
                      <span className="agent-picker-footer-action-icon" aria-hidden="true"><Glyph name="Link2" size={14} /></span>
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
              {(launchAvailable || hasBots) ? (
                <div className="agent-picker-split">
                  <div className="agent-picker-rail-column">
                    {hasBots ? (
                      <div className="agent-picker-rail-top" data-testid="agent-picker-bot-rail-top">
                        <Tooltip content="Bot" placement="start" focusTrigger="always">
                          <button type="button" role="tab" aria-selected={isBotActive} aria-label="Bot"
                            className="agent-picker-bot-tab" data-testid="agent-picker-bot-tab"
                            data-selected={isBotActive ? 'true' : undefined} disabled={busy}
                            onClick={() => { userPickedRailRef.current = true; setRailSection('bot'); setSubmitError(''); }}>
                            <Glyph name="Sparkles" size={16} />
                          </button>
                        </Tooltip>
                        <span className="agent-picker-rail-divider" aria-hidden="true" />
                      </div>
                    ) : showSecondarySwitch ? (
                      <div className="agent-picker-rail-top">
                        <Tooltip content="返回会话列表" placement="start" focusTrigger="always">
                          <button type="button" className="agent-picker-rail-back" data-testid="agent-picker-switch-sessions"
                            aria-label="返回会话列表" disabled={busy} onClick={event => { event.stopPropagation(); onViewChange?.('sessions'); }}>
                            <Glyph name="ArrowLeft" size={15} />
                          </button>
                        </Tooltip>
                        <span className="agent-picker-rail-divider" aria-hidden="true" />
                      </div>
                    ) : null}
                    <div className="agent-picker-rail" role="tablist" aria-label={hasBots ? '切换会话或 Agent' : '选择 Agent'} aria-orientation="vertical">
                      {hasBots && showSecondarySwitch && (
                        <Tooltip content="返回会话列表" placement="start" focusTrigger="always">
                          <button type="button" className="agent-picker-rail-back" data-testid="agent-picker-switch-sessions"
                            aria-label="返回会话列表" disabled={busy} onClick={event => { event.stopPropagation(); onViewChange?.('sessions'); }}>
                            <Glyph name="ArrowLeft" size={15} />
                          </button>
                        </Tooltip>
                      )}
                      {installedAgents.map(agent => {
                        const visual = resolveInstalledAgentVisual(agent);
                        const selected = !isBotActive && agent.id === pickedAgentId;
                        return (
                          <Tooltip key={agent.id} content={visual.displayName} placement="start" focusTrigger="always">
                            <button type="button" role="tab" aria-selected={selected} aria-label={visual.displayName}
                              className="agent-picker-provider-btn" data-testid="agent-launch-provider"
                              data-provider-id={agent.id} data-agent-brand={visual.brand || 'fallback'}
                              data-selected={selected ? 'true' : undefined} disabled={busy}
                              onClick={() => {
                                userPickedRailRef.current = true;
                                setRailSection('agent');
                                setPickedAgentId(agent.id);
                                setPickedModelId(null);
                                setPickedEffort(null);
                                setSubmitError('');
                                setRetryOpId(null);
                              }}>
                              {visual.brand ? <AgentBrandGlyph brand={visual.brand} size={18} />
                                : <span className="agent-picker-provider-initial" aria-hidden="true">{visual.initial}</span>}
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
                          const showAvatarImg = Boolean(bot.avatarUrl && !failedAvatars.has(avatarKey));
                          return (
                            <button key={bot.id} type="button" role="option" aria-selected={selected}
                              className="agent-picker-bot-item" data-testid="agent-bot-item"
                              data-bot-id={bot.id} data-bot-host={bot.host || undefined} data-bot-status={bot.status}
                              data-selected={selected ? 'true' : undefined} disabled={busy}
                              onClick={() => handlePickBot(bot)}>
                              <span className="agent-picker-bot-avatar" aria-hidden={showAvatarImg ? undefined : 'true'}>
                                {showAvatarImg ? (
                                  <img src={bot.avatarUrl} alt="" className="agent-picker-bot-avatar-img"
                                    loading="lazy" decoding="async" referrerPolicy="no-referrer"
                                    onError={() => markAvatarFailed(avatarKey)} />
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
                      <div className="agent-picker-models-list" role="listbox" aria-label="选择模型" data-testid="agent-launch-models">
                        {loadingModels && currentModels.length === 0 ? (
                          <div className="agent-picker-models-state" data-testid="agent-launch-models-loading">
                            <Text type="caption" color="tertiary">加载模型…</Text>
                          </div>
                        ) : modelsError && currentModels.length === 0 ? (
                          <div className="agent-picker-models-state" data-testid="agent-launch-models-error">
                            <Text type="caption" color="secondary">{modelsError}</Text>
                            <Button size="sm" variant="ghost" label="重试"
                              onClick={() => { if (pickedAgentId) void launchState?.ensureModels?.(pickedAgentId, { force: true }); }} />
                          </div>
                        ) : currentModels.length === 0 ? (
                          <div className="agent-picker-models-state"><Text type="caption" color="tertiary">默认模型</Text></div>
                        ) : currentModels.map(model => {
                          const selected = model.id === activeModelId;
                          return (
                            <button key={model.id} type="button" role="option" aria-selected={selected}
                              className="agent-picker-model-item" data-testid="agent-launch-model"
                              data-model-id={model.id} data-selected={selected ? 'true' : undefined} disabled={busy}
                              onClick={() => { setPickedModelId(model.id); setSubmitError(''); }}>
                              <span className="agent-picker-model-label">{model.label}</span>
                              <span className="agent-picker-check" aria-hidden="true">
                                {selected ? <Glyph name="Check" size={13} /> : null}
                              </span>
                            </button>
                          );
                        })}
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

  const updatePosition = useCallback(() => {
    if (!anchorRef?.current || typeof window === 'undefined') return;
    const anchorRect = anchorRef.current.getBoundingClientRect();
    const estimatedWidth = panelProps.view === 'create' || panelProps.view === 'link' ? 360 : 280;
    const estimatedHeight = panelProps.view === 'create' || panelProps.view === 'link' ? 316 : 240;
    const result = computeAnchoredPopoverStyle(anchorRect, {
      placement,
      alignment,
      popoverWidth: estimatedWidth,
      popoverHeight: estimatedHeight,
      viewportWidth: window.innerWidth,
      viewportHeight: window.innerHeight,
      gap: 8,
      margin: 8,
      anchorEdges: true,
      matchAnchorWidth,
    });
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
  }, [anchorRef, placement, alignment, matchAnchorWidth, panelProps.view]);

  useLayoutEffect(() => {
    if (!open) return;
    updatePosition();
  }, [open, updatePosition]);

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
        '[data-testid="agent-bot-item"][data-selected="true"], [data-testid="agent-launch-submit"]:not(:disabled, [aria-disabled="true"]), [data-testid="agent-launch-model"][data-selected="true"], [data-testid="agent-send-option"], [data-testid="agent-launch-provider"][data-selected="true"]',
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
    let anchorObserver = null;
    if (matchAnchorWidth && anchorRef?.current && typeof ResizeObserver === 'function') {
      anchorObserver = new ResizeObserver(onViewportChange);
      anchorObserver.observe(anchorRef.current);
    }
    document.addEventListener('pointerdown', onPointerDown, true);
    document.addEventListener('keydown', onKeyDown, true);
    window.addEventListener('resize', onViewportChange);
    window.addEventListener('scroll', onViewportChange, true);
    return () => {
      anchorObserver?.disconnect();
      document.removeEventListener('pointerdown', onPointerDown, true);
      document.removeEventListener('keydown', onKeyDown, true);
      window.removeEventListener('resize', onViewportChange);
      window.removeEventListener('scroll', onViewportChange, true);
    };
  }, [open, anchorRef, matchAnchorWidth, trapOutsideClick, onClose, onEscapeClose, onOutsideClose, updatePosition]);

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
        <div
          ref={popoverRef}
          className={['agent-picker-popover', 'ui-glass', popoverClassName].filter(Boolean).join(' ')}
          data-agent-picker-surface={themeMode}
          data-match-anchor-width={matchAnchorWidth ? 'true' : undefined}
        >
          <AgentPickerPanel {...panelProps} matchAnchorWidth={matchAnchorWidth} onClose={onClose} />
        </div>
      </Presence>
    </MiYooProvider>,
    document.body,
  );
}
