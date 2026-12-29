// @ts-check
import React, { useCallback, useEffect, useLayoutEffect, useMemo, useReducer, useRef, useState, useSyncExternalStore } from 'react';
import { createPortal } from 'react-dom';
import { MiYooProvider, canvasTheme } from '../ui/controls';
import { themeStore } from '../workspace/theme.mjs';
import { AnimatePresence, MOTION_DURATION, MOTION_EASE, Presence, motion, useReducedMotion } from '../ui/motion';
import { handleModelListKeyDown, useSlidingHighlightPill } from '../ui/use-sliding-highlight.mjs';
import { formatAgentSessionLabels } from './agent-target.mjs';
import {
  bindAgentPickerDismissListeners,
  buildSelectBotPayload,
  computeAnchoredPopoverStyle,
  filterLaunchableAgents,
  filterOnlineBots,
  handleSessionListKeyDown,
  loadAgentLaunchPreference,
  loadSelectedBotPreference,
  normalizeBotDescriptors,
  normalizeFetchBotsResult,
  normalizeLaunchGroupTarget,
  resolveBotScopeKey,
  resolveCommittedLaunchSelection,
  resolveEffectivePickerView,
  resolveListPointerHover,
  resolveSelectedBotId,
  resolveSelectedLaunchAgent,
  resolveServerBotId,
  saveAgentLaunchPreference,
  saveSelectedBotPreference,
} from './agent-launch-model.mjs';
import { generateClientLaunchId } from './use-agent-launch';
import { triggerAgentTitlesRefresh } from './agent-status-pill';
import { AgentLinkSessionsPanel } from './agent-session-manager';
import { AgentPickerCreateView, AgentPickerSessionsView } from './agent-picker-views';
import {
  computeAgentPickerNavModel,
  createAgentPickerUiState,
  reduceAgentPickerUi,
} from './agent-picker-reducer.mjs';

/**
 * 统一轻量悬浮面板核心内容（支持 SSR 单测直接渲染，不依赖居中模态 Dialog）。
 * @param {any} props
 */
export function AgentPickerPanel(/** @type {any} */ {
  view = 'create',
  onViewChange = null,
  launchState = null,
  agents = [],
  selectedAgentId = null,
  selectedLaunchConfig = null,
  currentGroupId = null,
  currentGroupTitle = null,
  projectId = null,
  storage = null,
  confirmLabel = null,
  footerSlot = null,
  secondarySessionsLabel: _secondarySessionsLabel = '或发给已有会话',
  backToSessionsLabel: _backToSessionsLabel = '返回已连接会话',
  fromSessions: _fromSessions = false,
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
  isOpenRef = null,
  bots = undefined,
  selectedBotId = null,
  onSelectBot = null,
  adapter = null,
  catalog = null,
}) {
  const installedAgents = useMemo(() => filterLaunchableAgents(launchState?.agents ?? []), [launchState?.agents]);
  const rawDefaultAgentId = launchState?.defaultAgentId ?? null;
  const defaultAgentId = useMemo(
    () => (rawDefaultAgentId && installedAgents.some((/** @type {any} */ item) => item.id === rawDefaultAgentId)
      ? rawDefaultAgentId
      : ((installedAgents.find((/** @type {any} */ item) => item.isDefault) ?? installedAgents[0])?.id ?? null)),
    [rawDefaultAgentId, installedAgents],
  );
  const launchAvailable = Boolean(launchState?.available) && installedAgents.length > 0;
  const launching = Boolean(launchState?.launching);
  const labeledSessions = useMemo(() => formatAgentSessionLabels(agents), [agents]);
  const targetGroup = useMemo(() => normalizeLaunchGroupTarget(currentGroupId, currentGroupTitle), [currentGroupId, currentGroupTitle]);
  const botScopeKey = useMemo(() => resolveBotScopeKey(projectId, currentGroupId), [projectId, currentGroupId]);

  const [ui, dispatchUi] = useReducer(
    reduceAgentPickerUi,
    { selectedLaunchConfig, installedAgents, defaultAgentId, storage, botScopeKey },
    createAgentPickerUiState,
  );

  const externalBots = Array.isArray(bots) ? bots : (Array.isArray(catalog?.bots) ? catalog.bots : (Array.isArray(launchState?.bots) ? launchState.bots : null));
  const fetchBotsFn = adapter?.fetchBots ?? launchState?.fetchBots ?? null;
  const selectBotFn = adapter?.selectBot ?? launchState?.selectBot ?? null;
  useEffect(() => {
    if (externalBots !== null || typeof fetchBotsFn !== 'function') return undefined;
    let cancelled = false;
    Promise.resolve().then(() => fetchBotsFn())
      .then(result => { if (!cancelled) dispatchUi({ type: 'SET_FETCHED_BOTS', payload: normalizeFetchBotsResult(result) }); })
      .catch(err => {
        if (!cancelled) dispatchUi({ type: 'SET_FETCHED_BOTS', payload: { bots: [], selectedBot: null, sceneBots: null } });
        return err;
      });
    return () => { cancelled = true; };
  }, [externalBots, fetchBotsFn]);

  const onlineBots = useMemo(
    () => filterOnlineBots(normalizeBotDescriptors(externalBots ?? ui.fetchedBotState.bots)),
    [externalBots, ui.fetchedBotState.bots],
  );
  const hasBots = onlineBots.length > 0;
  useEffect(() => { dispatchUi({ type: 'SET_PICKED_BOT', botId: loadSelectedBotPreference(storage, botScopeKey) }); }, [storage, botScopeKey]);
  const serverBotId = useMemo(() => resolveServerBotId({
    sceneBots: catalog?.sceneBots ?? launchState?.sceneBots ?? ui.fetchedBotState.sceneBots,
    selectedBot: catalog?.selectedBot ?? launchState?.selectedBot ?? ui.fetchedBotState.selectedBot,
    groupId: targetGroup.groupId,
  }), [catalog?.sceneBots, catalog?.selectedBot, launchState?.sceneBots, launchState?.selectedBot, ui.fetchedBotState.sceneBots, ui.fetchedBotState.selectedBot, targetGroup.groupId]);
  const activeBotId = useMemo(() => {
    if (!hasBots || (selectedAgentId && !selectedBotId)) return null;
    return resolveSelectedBotId(onlineBots, selectedBotId, ui.pickedBotId, serverBotId);
  }, [hasBots, onlineBots, selectedAgentId, selectedBotId, ui.pickedBotId, serverBotId]);

  const handlePickBot = useCallback((/** @type {any} */ bot) => {
    saveSelectedBotPreference(storage, botScopeKey, bot.id);
    dispatchUi({ type: 'SET_PICKED_BOT', botId: bot.id });
    if (typeof selectBotFn === 'function') {
      Promise.resolve().then(() => selectBotFn(buildSelectBotPayload(bot, targetGroup.groupId))).catch(err => console.debug?.('[agent-picker] 切换 Bot 失败', err));
    }
    onSelectBot?.(bot.raw ?? bot);
    onClose?.('confirmed');
  }, [storage, botScopeKey, selectBotFn, targetGroup.groupId, onSelectBot, onClose]);
  const markAvatarFailed = useCallback((/** @type {string} */ key) => dispatchUi({ type: 'MARK_AVATAR_FAILED', key }), []);

  const reduced = Boolean(useReducedMotion());
  const activeViewRef = useRef(/** @type {HTMLDivElement | null} */ (null));
  const sessionListRef = useRef(/** @type {HTMLDivElement | null} */ (null));
  const modelListRef = useRef(/** @type {HTMLDivElement | null} */ (null));
  const launchKeyRef = useRef(generateClientLaunchId());
  const sessionKbNavRef = useRef(false);
  const sessionLastPtrRef = useRef({ x: /** @type {number | null} */ (null), y: /** @type {number | null} */ (null) });
  const modelKbNavRef = useRef(false);
  const modelLastPtrRef = useRef({ x: /** @type {number | null} */ (null), y: /** @type {number | null} */ (null) });
  const pendingProviderCommitRef = useRef(/** @type {string | null} */ (null));
  const onSelectionChangeRef = useRef(onSelectionChange);
  onSelectionChangeRef.current = onSelectionChange;

  const isInteractiveOpen = useCallback(() => Boolean(open && (!isOpenRef || isOpenRef.current)), [open, isOpenRef]);
  useEffect(() => { if (view !== 'sessions' && ui.linkOpen) dispatchUi({ type: 'SET_LINK_OPEN', open: false }); }, [view, ui.linkOpen]);
  useEffect(() => {
    if (!installedAgents.length) return;
    if (ui.pickedAgentId && installedAgents.some((/** @type {any} */ item) => item.id === ui.pickedAgentId)) return;
    const resolved = resolveSelectedLaunchAgent(installedAgents, loadAgentLaunchPreference(storage), defaultAgentId);
    dispatchUi({ type: 'SET_PICKED_AGENT', agentId: resolved?.id ?? null });
  }, [installedAgents, ui.pickedAgentId, defaultAgentId, storage]);

  const hasActions = Boolean(sessionActions);
  const activeView = resolveEffectivePickerView({
    view, linkOpen: ui.linkOpen, hasActions, sessionCount: labeledSessions.length, botCount: onlineBots.length, canCreate,
  });
  const ensureModelsFn = launchState?.ensureModels ?? null;
  useEffect(() => {
    if (!open || activeView !== 'create' || !ui.pickedAgentId) return;
    void ensureModelsFn?.(ui.pickedAgentId, { force: false });
  }, [open, activeView, ui.pickedAgentId, ensureModelsFn]);

  useEffect(() => {
    dispatchUi({ type: 'RESET_HOVERS' });
    sessionKbNavRef.current = false;
    sessionLastPtrRef.current = { x: null, y: null };
    modelKbNavRef.current = false;
    modelLastPtrRef.current = { x: null, y: null };
    if (!open) pendingProviderCommitRef.current = null;
  }, [open, activeView, selectedAgentId, activeBotId]);

  const currentModels = useMemo(() => (ui.pickedAgentId ? (launchState?.modelsByAgent?.[ui.pickedAgentId] ?? []) : []), [ui.pickedAgentId, launchState?.modelsByAgent]);
  const loadingModels = Boolean(ui.pickedAgentId && launchState?.modelsLoadingByAgent?.[ui.pickedAgentId]);
  const modelsError = ui.pickedAgentId ? (launchState?.modelsErrorByAgent?.[ui.pickedAgentId] ?? '') : '';
  const committedSelection = useMemo(() => resolveCommittedLaunchSelection({
    agentId: ui.pickedAgentId, modelId: ui.pickedModelId, effort: ui.pickedEffort, models: currentModels, preference: loadAgentLaunchPreference(storage),
  }), [ui.pickedAgentId, ui.pickedModelId, ui.pickedEffort, currentModels, storage]);
  const { model: activeModelId, effort: resolvedEffort, effortOptions } = committedSelection;

  const emitCommittedSelection = useCallback((/** @type {any} */ { agentId, modelId = null, effort = null, models = null }) => {
    if (!agentId) return null;
    const modelList = Array.isArray(models) ? models : (launchState?.modelsByAgent?.[agentId] ?? []);
    const next = resolveCommittedLaunchSelection({ agentId, modelId, effort, models: modelList, preference: loadAgentLaunchPreference(storage) });
    if (next.agent) {
      saveAgentLaunchPreference(storage, { agentId: next.agent, modelId: next.model, effort: next.effort });
      onSelectionChangeRef.current?.({ agent: next.agent, model: next.model, effort: next.effort });
    }
    return next;
  }, [launchState?.modelsByAgent, storage]);

  useEffect(() => {
    if (!open || activeView !== 'create' || !ui.pickedAgentId || pendingProviderCommitRef.current !== ui.pickedAgentId || !currentModels.length) return;
    pendingProviderCommitRef.current = null;
    emitCommittedSelection({ agentId: ui.pickedAgentId, modelId: ui.pickedModelId, effort: ui.pickedEffort, models: currentModels });
  }, [open, activeView, ui.pickedAgentId, ui.pickedModelId, ui.pickedEffort, currentModels, emitCommittedSelection]);

  const busy = launching || ui.submitting;
  const canConfirm = Boolean(launchAvailable && ui.pickedAgentId && !busy && (!loadingModels || currentModels.length > 0));

  const handleConfirm = useCallback(async (/** @type {any} */ { useRetryOp = false } = {}) => {
    if (!canConfirm || !onConfirmLaunch) return;
    dispatchUi({ type: 'SUBMIT_START' });
    try {
      const result = await onConfirmLaunch({
        agent: ui.pickedAgentId, model: activeModelId, effort: effortOptions.length > 0 ? resolvedEffort : null,
        groupId: targetGroup.groupId, groupTitle: targetGroup.groupTitle,
        retryLaunch: useRetryOp ? ui.retryOpId : null, clientLaunchId: useRetryOp ? generateClientLaunchId() : launchKeyRef.current,
      });
      if (result?.ok) {
        dispatchUi({ type: 'SUBMIT_SUCCEEDED' });
        launchKeyRef.current = generateClientLaunchId();
        onClose?.('confirmed');
        return;
      }
      dispatchUi({ type: 'SUBMIT_FAILED', busy: Boolean(result?.busy), message: result?.message || '新建会话失败', retryOpId: result?.retryable ? result.operationId : null });
    } catch (err) {
      const e = /** @type {any} */ (err);
      dispatchUi({ type: 'SUBMIT_FAILED', busy: false, message: e?.message || '新建会话失败', retryOpId: null });
    }
  }, [canConfirm, onConfirmLaunch, ui.pickedAgentId, activeModelId, effortOptions.length, resolvedEffort, targetGroup.groupId, targetGroup.groupTitle, ui.retryOpId, onClose]);

  const handleSelectProvider = useCallback((/** @type {string} */ agentId) => {
    if (!agentId || busy) return;
    modelKbNavRef.current = false; modelLastPtrRef.current = { x: null, y: null };
    dispatchUi({ type: 'SELECT_PROVIDER', agentId });
    if (modelListRef.current) modelListRef.current.scrollTop = 0;
    const nextModels = launchState?.modelsByAgent?.[agentId] ?? [];
    pendingProviderCommitRef.current = nextModels.length > 0 ? null : agentId;
    emitCommittedSelection({ agentId, models: nextModels });
  }, [busy, launchState?.modelsByAgent, emitCommittedSelection]);

  const handleSelectModel = useCallback((/** @type {any} */ model) => {
    if (!model?.id || busy) return;
    modelKbNavRef.current = false;
    pendingProviderCommitRef.current = null;
    const next = emitCommittedSelection({ agentId: ui.pickedAgentId, modelId: model.id, effort: ui.pickedEffort, models: currentModels });
    dispatchUi({ type: 'SELECT_MODEL', modelId: model.id, effort: next?.effort ?? null });
  }, [busy, ui.pickedAgentId, ui.pickedEffort, currentModels, emitCommittedSelection]);

  const handleEffortSelect = useCallback((/** @type {string} */ nextEffort) => {
    if (busy) return;
    dispatchUi({ type: 'SELECT_EFFORT', effort: nextEffort });
    pendingProviderCommitRef.current = null;
    emitCommittedSelection({ agentId: ui.pickedAgentId, modelId: activeModelId, effort: nextEffort, models: currentModels });
  }, [busy, ui.pickedAgentId, activeModelId, currentModels, emitCommittedSelection]);

  const linkedAgentIds = useMemo(() => (agents ?? []).map((/** @type {any} */ item) => item?.agentId).filter(Boolean), [agents]);
  const nav = computeAgentPickerNavModel({
    onlineBots, labeledSessions, activeBotId, selectedAgentId, hoveredSessionIdx: ui.hoveredSessionIdx,
    currentModels, activeModelId, hoveredModelIdx: ui.hoveredModelIdx, canCreate, hasActions,
  });

  const sessionPill = useSlidingHighlightPill({
    listRef: sessionListRef, activeIndex: nav.highlightedSessionIdx ?? 0, itemCount: nav.totalTargets,
    selector: '[data-active="true"]', reduced, resetKey: `${open ? '1' : '0'}:${activeView}:${activeBotId ?? ''}:${selectedAgentId ?? ''}`,
    visible: open && activeView === 'sessions' && nav.totalTargets > 0 && nav.highlightedSessionIdx !== null && nav.highlightedSessionIdx < nav.totalTargets && nav.highlightedSessionIdx !== nav.selectedTargetIdx,
    autoScroll: sessionKbNavRef.current,
  });
  const modelPill = useSlidingHighlightPill({
    listRef: modelListRef, activeIndex: nav.highlightedModelIdx ?? 0, itemCount: currentModels.length,
    selector: '[data-model-active="true"]', reduced, resetKey: `${open ? '1' : '0'}:${ui.pickedAgentId ?? ''}`,
    visible: open && activeView === 'create' && currentModels.length > 0 && nav.highlightedModelIdx !== null && nav.highlightedModelIdx !== nav.selectedModelIdx,
    autoScroll: modelKbNavRef.current,
  });

  useEffect(() => {
    if (!open || activeView !== 'sessions' || nav.navCount <= 0 || typeof document === 'undefined') return undefined;
    const onKeyDown = (/** @type {KeyboardEvent} */ event) => {
      if (!isInteractiveOpen()) return;
      handleSessionListKeyDown(event, {
        activeIndex: nav.sessionKeyNavIndex, bots: onlineBots, sessions: labeledSessions, canCreate, hasActions,
        onMove: (/** @type {number} */ idx) => { sessionKbNavRef.current = true; dispatchUi({ type: 'SET_HOVERED_SESSION', index: idx }); },
        onSelectBot: handlePickBot, onSelectSession,
        onCreate: () => { dispatchUi({ type: 'SET_LINK_OPEN', open: false }); onViewChange?.('create'); },
        onOpenLink: () => { dispatchUi({ type: 'SET_LINK_OPEN', open: true }); void sessionActions.fetchCandidates(); },
      });
    };
    document.addEventListener('keydown', onKeyDown, true);
    return () => document.removeEventListener('keydown', onKeyDown, true);
  }, [open, activeView, nav.navCount, nav.sessionKeyNavIndex, onlineBots, labeledSessions, canCreate, hasActions, isInteractiveOpen, handlePickBot, onSelectSession, onViewChange, sessionActions]);

  useEffect(() => {
    if (!open || activeView !== 'create' || typeof document === 'undefined') return undefined;
    const onKeyDown = (/** @type {KeyboardEvent} */ event) => {
      if (!isInteractiveOpen()) return;
      handleModelListKeyDown(event, {
        models: currentModels, activeIndex: nav.modelKeyNavIndex, hoveredIndex: nav.highlightedModelIdx, selectedIndex: nav.selectedModelIdx,
        busy, effortOptions, effortValue: resolvedEffort, showSubmitButton, hasPendingSubmit, canConfirm,
        onMove: (/** @type {number} */ idx) => { modelKbNavRef.current = true; dispatchUi({ type: 'SET_HOVERED_MODEL', index: idx }); },
        onSelectModel: handleSelectModel, onEffortChange: handleEffortSelect,
        onConfirm: () => { void handleConfirm({ useRetryOp: Boolean(ui.retryOpId) }); },
        onConfirmClose: () => { pendingProviderCommitRef.current = null; emitCommittedSelection({ agentId: ui.pickedAgentId, modelId: activeModelId, effort: resolvedEffort, models: currentModels }); onClose?.('confirmed'); },
      });
    };
    document.addEventListener('keydown', onKeyDown, true);
    return () => document.removeEventListener('keydown', onKeyDown, true);
  }, [open, activeView, currentModels, nav.modelKeyNavIndex, nav.highlightedModelIdx, nav.selectedModelIdx, busy, effortOptions, resolvedEffort, showSubmitButton, hasPendingSubmit, canConfirm, ui.pickedAgentId, activeModelId, ui.retryOpId, isInteractiveOpen, handleSelectModel, emitCommittedSelection, handleEffortSelect, handleConfirm, onClose]);

  const handleSessionHover = (/** @type {number} */ idx, /** @type {any} */ event) => {
    const step = resolveListPointerHover(sessionLastPtrRef.current, { x: event?.clientX ?? null, y: event?.clientY ?? null }, sessionKbNavRef.current);
    sessionLastPtrRef.current = step.nextPtr; if (step.ignore) return; if (step.clearKbNav) sessionKbNavRef.current = false;
    dispatchUi({ type: 'SET_HOVERED_SESSION', index: idx });
  };
  const handleSessionsMouseLeave = () => { sessionLastPtrRef.current = { x: null, y: null }; if (!sessionKbNavRef.current) dispatchUi({ type: 'SET_HOVERED_SESSION', index: null }); };
  const handleModelHover = (/** @type {number} */ idx, /** @type {any} */ event) => {
    const step = resolveListPointerHover(modelLastPtrRef.current, { x: event?.clientX ?? null, y: event?.clientY ?? null }, modelKbNavRef.current);
    modelLastPtrRef.current = step.nextPtr; if (step.ignore) return; if (step.clearKbNav) modelKbNavRef.current = false;
    dispatchUi({ type: 'SET_HOVERED_MODEL', index: idx });
  };
  const handleModelsMouseLeave = () => { modelLastPtrRef.current = { x: null, y: null }; if (!modelKbNavRef.current) dispatchUi({ type: 'SET_HOVERED_MODEL', index: null }); };

  const showSecondarySwitch = allowSessionSwitch && (hasBots || labeledSessions.length > 0) && Boolean(onViewChange);
  const renderedSlot = typeof footerSlot === 'function'
    ? footerSlot({ agent: ui.pickedAgentId, model: activeModelId, effort: effortOptions.length > 0 ? resolvedEffort : null, canConfirm, busy, retryOpId: ui.retryOpId, confirm: () => handleConfirm({ useRetryOp: Boolean(ui.retryOpId) }) })
    : footerSlot;
  const hasFooterSlot = Boolean(renderedSlot || (confirmLabel && onConfirmLaunch && (showSubmitButton || ui.retryOpId)));
  const hasEffortSlider = launchAvailable && effortOptions.length > 0;
  const viewTransition = useMemo(() => ({ duration: reduced ? MOTION_DURATION.reduced : MOTION_DURATION.base, ease: MOTION_EASE.out }), [reduced]);
  const exitTransition = useMemo(() => ({ duration: reduced ? MOTION_DURATION.reduced : MOTION_DURATION.exit, ease: MOTION_EASE.in }), [reduced]);
  const sizeTransition = useMemo(() => ({ duration: reduced || !ui.viewportSize?.animate ? 0 : 0.2, ease: MOTION_EASE.inOut }), [reduced, ui.viewportSize?.animate]);

  useLayoutEffect(() => {
    if (!open || reduced) { dispatchUi({ type: 'SET_VIEWPORT_SIZE', size: null }); return undefined; }
    const el = activeViewRef.current;
    if (!el) return undefined;
    const sync = () => {
      const width = Math.ceil(el.offsetWidth), height = Math.ceil(el.offsetHeight);
      if (width && height) dispatchUi({ type: 'SET_VIEWPORT_SIZE', size: { width, height } });
    };
    sync();
    if (typeof ResizeObserver === 'undefined') return undefined;
    const observer = new ResizeObserver(sync); observer.observe(el);
    return () => observer.disconnect();
  }, [open, activeView, reduced, ui.pickedAgentId, onlineBots.length, labeledSessions.length, currentModels.length, loadingModels, modelsError, effortOptions.length, hasFooterSlot, hasEffortSlider]);

  const openLinkView = () => { dispatchUi({ type: 'SET_LINK_OPEN', open: true }); void sessionActions.fetchCandidates(); };
  return (
    <motion.div
      className="agent-picker-viewport" data-agent-picker-active-view={activeView} initial={false}
      animate={!reduced && ui.viewportSize ? (matchAnchorWidth ? { height: ui.viewportSize.height } : { width: ui.viewportSize.width, height: ui.viewportSize.height }) : undefined}
      transition={sizeTransition}
    >
      <AnimatePresence mode="popLayout" initial={false}>
        {activeView === 'sessions' ? (
          <motion.div key="sessions" ref={activeViewRef} className="agent-picker-view" initial={reduced ? { opacity: 0 } : { opacity: 0, x: -12 }} animate={{ opacity: 1, x: 0, transition: viewTransition }} exit={reduced ? { opacity: 0, transition: exitTransition } : { opacity: 0, x: -12, transition: exitTransition }}>
            <AgentPickerSessionsView
              sessionListRef={sessionListRef} sessionPill={sessionPill} onlineBots={onlineBots} activeBotId={activeBotId} failedAvatars={ui.failedAvatars}
              labeledSessions={labeledSessions} selectedAgentId={selectedAgentId} highlightedSessionIdx={nav.highlightedSessionIdx}
              showSessionMeta={showSessionMeta} sessionItemTestId={sessionItemTestId} createTriggerTestId={createTriggerTestId}
              canCreate={canCreate} hasActions={hasActions} onSessionHover={handleSessionHover} onMouseLeave={handleSessionsMouseLeave}
              onSelectBot={handlePickBot} onAvatarError={markAvatarFailed} onSelectSession={onSelectSession}
              onOpenCreate={() => { dispatchUi({ type: 'SET_LINK_OPEN', open: false }); onViewChange?.('create'); }} onOpenLink={openLinkView}
            />
          </motion.div>
        ) : activeView === 'link' ? (
          <motion.div key="link" ref={activeViewRef} className="agent-picker-view" initial={reduced ? { opacity: 0 } : { opacity: 0, x: 14 }} animate={{ opacity: 1, x: 0, transition: viewTransition }} exit={reduced ? { opacity: 0, transition: exitTransition } : { opacity: 0, x: 14, transition: exitTransition }}>
            <AgentLinkSessionsPanel
              candidates={sessionActions?.candidates ?? []} linkedAgentIds={linkedAgentIds}
              loading={Boolean(sessionActions?.loadingCandidates)} error={sessionActions?.candidatesError ?? ''}
              busy={Boolean(sessionActions?.busy)} currentGroupId={currentGroupId} currentGroupTitle={currentGroupTitle}
              onLink={sessionActions?.linkSessions} onClose={() => { dispatchUi({ type: 'SET_LINK_OPEN', open: false }); if (view === 'link') onViewChange?.('sessions'); }}
            />
          </motion.div>
        ) : (
          <motion.div key="create" ref={activeViewRef} className="agent-picker-view" initial={reduced ? { opacity: 0 } : { opacity: 0, x: 14 }} animate={{ opacity: 1, x: 0, transition: viewTransition }} exit={reduced ? { opacity: 0, transition: exitTransition } : { opacity: 0, x: 14, transition: exitTransition }}>
            <AgentPickerCreateView
              reduced={reduced} launchAvailable={launchAvailable} showSecondarySwitch={showSecondarySwitch} hasActions={hasActions} busy={busy}
              installedAgents={installedAgents} pickedAgentId={ui.pickedAgentId} modelListRef={modelListRef} modelPill={modelPill}
              currentModels={currentModels} loadingModels={loadingModels} modelsError={modelsError} activeModelId={activeModelId}
              highlightedModelIdx={nav.highlightedModelIdx} submitError={ui.submitError} hasFooterSlot={hasFooterSlot}
              hasEffortSlider={hasEffortSlider} effortOptions={effortOptions} resolvedEffort={resolvedEffort}
              renderedSlot={renderedSlot} retryOpId={ui.retryOpId} showSubmitButton={showSubmitButton} confirmLabel={confirmLabel} canConfirm={canConfirm}
              onBackToSessions={() => { pendingProviderCommitRef.current = null; onViewChange?.('sessions'); }}
              onSelectProvider={handleSelectProvider} onRetryModels={() => { if (ui.pickedAgentId) void launchState?.ensureModels?.(ui.pickedAgentId, { force: true }); }}
              onModelHover={handleModelHover} onModelsMouseLeave={handleModelsMouseLeave} onSelectModel={handleSelectModel}
              onOpenLink={openLinkView} onEffortChange={handleEffortSelect} onConfirm={handleConfirm}
            />
          </motion.div>
        )}
      </AnimatePresence>
    </motion.div>
  );
}

/**
 * 锚定在触发入口旁的统一轻量悬浮面板（createPortal + 自动防视口裁切，绝不使用居中模态 Dialog）。
 * @param {any} props
 */
export function AgentPickerPopover(/** @type {any} */ {
  open = false, anchorRef, triggerRef = null, triggerSelector = null, placement = 'above', alignment = 'end',
  matchAnchorWidth = false, testId = 'agent-picker-popover', popoverClassName = '', focusNonce = 0,
  trapOutsideClick = false, onClose = null, onEscapeClose = null, onOutsideClose = null, onMouseEnter = null, onMouseLeave = null, ...panelProps
}) {
  const popoverRef = useRef(/** @type {HTMLDivElement | null} */ (null));
  const openRef = useRef(open); openRef.current = open;
  const [positioned, setPositioned] = useState(/** @type {any} */ (null));
  const themeSnapshot = useSyncExternalStore(themeStore ? themeStore.subscribe : () => () => {}, themeStore ? themeStore.getSnapshot : () => ({ mode: 'light' }), () => ({ mode: 'light' }));
  const themeMode = themeSnapshot?.mode === 'dark' ? 'dark' : 'light';
  const popoverBotCount = useMemo(() => {
    const rawBots = Array.isArray(panelProps.bots) ? panelProps.bots : (Array.isArray(panelProps.catalog?.bots) ? panelProps.catalog.bots : (Array.isArray(panelProps.launchState?.bots) ? panelProps.launchState.bots : []));
    return filterOnlineBots(normalizeBotDescriptors(rawBots)).length;
  }, [panelProps.bots, panelProps.catalog?.bots, panelProps.launchState?.bots]);
  const effectiveView = resolveEffectivePickerView({ view: panelProps.view, sessionCount: panelProps.agents?.length ?? 0, botCount: popoverBotCount, canCreate: panelProps.canCreate !== false });
  const updatePosition = useCallback(() => {
    if (!anchorRef?.current || typeof window === 'undefined') return;
    const anchorRect = anchorRef.current.getBoundingClientRect();
    const result = computeAnchoredPopoverStyle(anchorRect, {
      placement, alignment,
      popoverWidth: effectiveView === 'create' || effectiveView === 'link' ? 360 : 280,
      popoverHeight: effectiveView === 'create' || effectiveView === 'link' ? 316 : 240,
      viewportWidth: window.innerWidth, viewportHeight: window.innerHeight, gap: 8, margin: 8, anchorEdges: true, matchAnchorWidth,
    });
    if (!result) return;
    setPositioned((/** @type {any} */ prev) => (prev && prev.resolvedPlacement === result.resolvedPlacement && prev.style?.left === result.style.left && prev.style?.right === result.style.right && prev.style?.top === result.style.top && prev.style?.bottom === result.style.bottom && prev.style?.width === result.style.width ? prev : result));
  }, [anchorRef, placement, alignment, matchAnchorWidth, effectiveView]);

  useLayoutEffect(() => { if (open) updatePosition(); }, [open, updatePosition]);
  useEffect(() => { if (open && effectiveView === 'sessions' && (panelProps.agents?.length ?? 0) > 0) triggerAgentTitlesRefresh(); }, [open, effectiveView, panelProps.agents?.length]);
  useEffect(() => {
    if (!open || !focusNonce || typeof requestAnimationFrame !== 'function') return;
    const raf = requestAnimationFrame(() => {
      const target = /** @type {HTMLElement | null} */ (popoverRef.current?.querySelector('[data-testid="agent-bot-item"][data-selected="true"], [data-testid="agent-launch-submit"]:not(:disabled, [aria-disabled="true"]), [data-testid="agent-launch-model"][data-selected="true"], [data-testid="agent-send-option"], [data-testid="agent-launch-provider"][data-selected="true"]'));
      target?.focus?.({ preventScroll: true });
    });
    return () => cancelAnimationFrame(raf);
  }, [open, focusNonce, effectiveView]);
  useEffect(() => {
    if (!open) return undefined;
    return bindAgentPickerDismissListeners({ anchorRef, triggerRef, triggerSelector, popoverRef, matchAnchorWidth, trapOutsideClick, onClose, onEscapeClose, onOutsideClose, onViewportChange: updatePosition });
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
        show={open} motion={motionName} className="agent-picker-popover-layer"
        style={positioned?.style ?? { position: 'fixed', left: '-9999px', top: '-9999px', zIndex: 420 }}
        data-testid={testId} data-agent-picker-popover="" data-agent-picker-view={effectiveView} data-placement={positioned?.resolvedPlacement ?? placement}
        onMouseEnter={(/** @type {any} */ event) => { event.stopPropagation(); onMouseEnter?.(event); }}
        onMouseLeave={onMouseLeave}
        onMouseMove={(/** @type {any} */ event) => event.stopPropagation()}
        onPointerMove={(/** @type {any} */ event) => event.stopPropagation()}
        onPointerDown={(/** @type {any} */ event) => event.stopPropagation()}
        onClick={(/** @type {any} */ event) => event.stopPropagation()}
      >
        <div ref={popoverRef} className={['agent-picker-popover', 'ui-glass', popoverClassName].filter(Boolean).join(' ')} data-agent-picker-surface={themeMode} data-match-anchor-width={matchAnchorWidth ? 'true' : undefined}>
          <AgentPickerPanel {...panelProps} open={open} isOpenRef={openRef} matchAnchorWidth={matchAnchorWidth} onClose={onClose} />
        </div>
      </Presence>
    </MiYooProvider>,
    document.body,
  );
}
