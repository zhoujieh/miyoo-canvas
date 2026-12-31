// @ts-check
import React, { useCallback, useEffect, useMemo, useReducer, useRef, useState, useSyncExternalStore } from 'react';
import { createPortal } from 'react-dom';
import { MiYooProvider, canvasTheme } from '../ui/controls';
import { themeStore } from '../workspace/theme.mjs';
import { AnimatePresence, MOTION_DURATION, MOTION_EASE, Presence, motion, useReducedMotion } from '../ui/motion';
import { formatAgentSessionLabels } from './agent-target.mjs';
import {
  filterLaunchableAgents,
  loadAgentLaunchPreference,
  normalizeLaunchGroupTarget,
  resolveBotScopeKey,
  resolveCommittedLaunchSelection,
  resolveEffectivePickerView,
  resolveSelectedLaunchAgent,
  saveAgentLaunchPreference,
} from './agent-launch-model.mjs';
import { generateClientLaunchId } from './use-agent-launch';
import { AgentLinkSessionsPanel } from './agent-session-manager';
import { AgentPickerCreateView, AgentPickerSessionsView } from './agent-picker-views';
import { createAgentPickerUiState, reduceAgentPickerUi } from './agent-picker-reducer.mjs';
import { useAgentPickerBots } from './use-agent-picker-bots';
import { useAgentPickerNavigation } from './use-agent-picker-navigation';
import { useAgentPickerPopover } from './use-agent-picker-popover';

const NOOP_SUBSCRIBE = () => () => {};

/** @param {any} props */
function renderAgentPickerView(props) {
  const {
    activeView, reduced, viewTransition, exitTransition, navState, ui, dispatchUi,
    onlineBots, activeBotId, labeledSessions, selectedAgentId, showSessionMeta,
    sessionItemTestId, createTriggerTestId, canCreate, hasActions, handlePickBot,
    markAvatarFailed, onSelectSession, onViewChange, openLinkView, sessionActions,
    linkedAgentIds, currentGroupId, currentGroupTitle, view, launchAvailable,
    showSecondarySwitch, busy, installedAgents, currentModels, loadingModels,
    modelsError, activeModelId, hasFooterSlot, hasEffortSlider, effortOptions,
    resolvedEffort, renderedSlot, showSubmitButton, confirmLabel, canConfirm,
    pendingProviderCommitRef, handleSelectProvider, launchState, handleSelectModel,
    handleEffortSelect, handleConfirm,
  } = props;

  if (activeView === 'sessions') {
    return (
      <motion.div key="sessions" ref={navState.activeViewRef} className="agent-picker-view" initial={reduced ? { opacity: 0 } : { opacity: 0, x: -12 }} animate={{ opacity: 1, x: 0, transition: viewTransition }} exit={reduced ? { opacity: 0, transition: exitTransition } : { opacity: 0, x: -12, transition: exitTransition }}>
        <AgentPickerSessionsView
          sessionListRef={navState.sessionListRef} sessionPill={navState.sessionPill} onlineBots={onlineBots} activeBotId={activeBotId} failedAvatars={ui.failedAvatars}
          labeledSessions={labeledSessions} selectedAgentId={selectedAgentId} highlightedSessionIdx={navState.nav.highlightedSessionIdx}
          showSessionMeta={showSessionMeta} sessionItemTestId={sessionItemTestId} createTriggerTestId={createTriggerTestId}
          canCreate={canCreate} hasActions={hasActions} onSessionHover={navState.handleSessionHover} onMouseLeave={navState.handleSessionsMouseLeave}
          onSelectBot={handlePickBot} onAvatarError={markAvatarFailed} onSelectSession={onSelectSession}
          onOpenCreate={() => { dispatchUi({ type: 'SET_LINK_OPEN', open: false }); onViewChange?.('create'); }} onOpenLink={openLinkView}
        />
      </motion.div>
    );
  }
  if (activeView === 'link') {
    return (
      <motion.div key="link" ref={navState.activeViewRef} className="agent-picker-view" initial={reduced ? { opacity: 0 } : { opacity: 0, x: 14 }} animate={{ opacity: 1, x: 0, transition: viewTransition }} exit={reduced ? { opacity: 0, transition: exitTransition } : { opacity: 0, x: 14, transition: exitTransition }}>
        <AgentLinkSessionsPanel
          candidates={sessionActions?.candidates ?? []} linkedAgentIds={linkedAgentIds}
          loading={Boolean(sessionActions?.loadingCandidates)} error={sessionActions?.candidatesError ?? ''}
          busy={Boolean(sessionActions?.busy)} currentGroupId={currentGroupId} currentGroupTitle={currentGroupTitle}
          onLink={sessionActions?.linkSessions} onClose={() => { dispatchUi({ type: 'SET_LINK_OPEN', open: false }); if (view === 'link') onViewChange?.('sessions'); }}
        />
      </motion.div>
    );
  }
  return (
    <motion.div key="create" ref={navState.activeViewRef} className="agent-picker-view" initial={reduced ? { opacity: 0 } : { opacity: 0, x: 14 }} animate={{ opacity: 1, x: 0, transition: viewTransition }} exit={reduced ? { opacity: 0, transition: exitTransition } : { opacity: 0, x: 14, transition: exitTransition }}>
      <AgentPickerCreateView
        reduced={reduced} launchAvailable={launchAvailable} showSecondarySwitch={showSecondarySwitch} hasActions={hasActions} busy={busy}
        installedAgents={installedAgents} pickedAgentId={ui.pickedAgentId} modelListRef={navState.modelListRef} modelPill={navState.modelPill}
        currentModels={currentModels} loadingModels={loadingModels} modelsError={modelsError} activeModelId={activeModelId}
        highlightedModelIdx={navState.nav.highlightedModelIdx} submitError={ui.submitError} hasFooterSlot={hasFooterSlot}
        hasEffortSlider={hasEffortSlider} effortOptions={effortOptions} resolvedEffort={resolvedEffort}
        renderedSlot={renderedSlot} retryOpId={ui.retryOpId} showSubmitButton={showSubmitButton} confirmLabel={confirmLabel} canConfirm={canConfirm}
        onBackToSessions={() => { pendingProviderCommitRef.current = null; onViewChange?.('sessions'); }}
        onSelectProvider={handleSelectProvider} onRetryModels={() => { if (ui.pickedAgentId) void launchState?.ensureModels?.(ui.pickedAgentId, { force: true }); }}
        onModelHover={navState.handleModelHover} onModelsMouseLeave={navState.handleModelsMouseLeave} onSelectModel={handleSelectModel}
        onOpenLink={openLinkView} onEffortChange={handleEffortSelect} onConfirm={handleConfirm}
      />
    </motion.div>
  );
}

/** @param {any} params */
function useAgentPickerLaunchSubmit({
  open, activeView, ui, dispatchUi, launchState, storage, launchAvailable, launching,
  targetGroup, onConfirmLaunch, onClose, onSelectionChange,
}) {
  const launchKeyRef = useRef(generateClientLaunchId());
  const pendingProviderCommitRef = useRef(/** @type {string | null} */ (null));
  const onSelectionChangeRef = useRef(onSelectionChange);
  onSelectionChangeRef.current = onSelectionChange;

  const ensureModelsFn = launchState?.ensureModels ?? null;
  useEffect(() => {
    if (!open || activeView !== 'create' || !ui.pickedAgentId) return;
    void ensureModelsFn?.(ui.pickedAgentId, { force: false });
  }, [open, activeView, ui.pickedAgentId, ensureModelsFn]);

  const currentModels = useMemo(() => (ui.pickedAgentId ? (launchState?.modelsByAgent?.[ui.pickedAgentId] ?? []) : []), [ui.pickedAgentId, launchState?.modelsByAgent]);
  const loadingModels = Boolean(ui.pickedAgentId && launchState?.modelsLoadingByAgent?.[ui.pickedAgentId]);
  const modelsError = ui.pickedAgentId ? (launchState?.modelsErrorByAgent?.[ui.pickedAgentId] ?? '') : '';
  const { model: activeModelId, effort: resolvedEffort, effortOptions } = useMemo(() => resolveCommittedLaunchSelection({
    agentId: ui.pickedAgentId, modelId: ui.pickedModelId, effort: ui.pickedEffort, models: currentModels, preference: loadAgentLaunchPreference(storage),
  }), [ui.pickedAgentId, ui.pickedModelId, ui.pickedEffort, currentModels, storage]);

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
      dispatchUi({ type: 'SUBMIT_FAILED', busy: false, message: /** @type {any} */ (err)?.message || '新建会话失败', retryOpId: null });
    }
  }, [canConfirm, onConfirmLaunch, ui.pickedAgentId, activeModelId, effortOptions.length, resolvedEffort, targetGroup.groupId, targetGroup.groupTitle, ui.retryOpId, onClose, dispatchUi]);

  const handleSelectModel = useCallback((/** @type {any} */ model) => {
    if (!model?.id || busy) return;
    pendingProviderCommitRef.current = null;
    const next = emitCommittedSelection({ agentId: ui.pickedAgentId, modelId: model.id, effort: ui.pickedEffort, models: currentModels });
    dispatchUi({ type: 'SELECT_MODEL', modelId: model.id, effort: next?.effort ?? null });
  }, [busy, ui.pickedAgentId, ui.pickedEffort, currentModels, emitCommittedSelection, dispatchUi]);

  const handleEffortSelect = useCallback((/** @type {string} */ nextEffort) => {
    if (busy) return;
    dispatchUi({ type: 'SELECT_EFFORT', effort: nextEffort });
    pendingProviderCommitRef.current = null;
    emitCommittedSelection({ agentId: ui.pickedAgentId, modelId: activeModelId, effort: nextEffort, models: currentModels });
  }, [busy, ui.pickedAgentId, activeModelId, currentModels, emitCommittedSelection, dispatchUi]);

  return {
    pendingProviderCommitRef, currentModels, loadingModels, modelsError, activeModelId,
    resolvedEffort, effortOptions, busy, canConfirm, emitCommittedSelection,
    handleConfirm, handleSelectModel, handleEffortSelect,
  };
}

/**
 * 统一轻量悬浮面板核心内容（支持 SSR 单测直接渲染，不依赖居中模态 Dialog）。
 * @param {any} props
 */
export function AgentPickerPanel(/** @type {any} */ {
  view = 'create', onViewChange = null, launchState = null, agents = [], selectedAgentId = null,
  selectedLaunchConfig = null, currentGroupId = null, currentGroupTitle = null, projectId = null, storage = null,
  confirmLabel = null, footerSlot = null, secondarySessionsLabel: _secondarySessionsLabel = '或发给已有会话',
  backToSessionsLabel: _backToSessionsLabel = '返回已连接会话', fromSessions: _fromSessions = false,
  allowSessionSwitch = true, canCreate = true, groups: _groups = [], sessionActions = null,
  showSessionMeta = false, showSubmitButton = true, hasPendingSubmit = false,
  sessionItemTestId = 'agent-send-option', createTriggerTestId = 'agent-create-session-trigger',
  onSelectSession = null, onConfirmLaunch = null, onClose = null, onSelectionChange = null,
  matchAnchorWidth = false, open = true, isOpenRef = null, bots = undefined, selectedBotId = null,
  onSelectBot = null, adapter = null, catalog = null,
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
  const { onlineBots, hasBots, activeBotId, handlePickBot } = useAgentPickerBots({
    bots, catalog, launchState, adapter, storage, botScopeKey, targetGroupId: targetGroup.groupId,
    selectedAgentId, selectedBotId, fetchedBotState: ui.fetchedBotState, pickedBotId: ui.pickedBotId,
    dispatchUi, onSelectBot, onClose,
  });

  const markAvatarFailed = useCallback((/** @type {string} */ key) => dispatchUi({ type: 'MARK_AVATAR_FAILED', key }), []);
  const reduced = Boolean(useReducedMotion());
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
  const launch = useAgentPickerLaunchSubmit({
    open, activeView, ui, dispatchUi, launchState, storage, launchAvailable, launching,
    targetGroup, onConfirmLaunch, onClose, onSelectionChange,
  });
  const {
    pendingProviderCommitRef, currentModels, loadingModels, modelsError, activeModelId,
    resolvedEffort, effortOptions, busy, canConfirm, emitCommittedSelection,
    handleConfirm, handleSelectModel, handleEffortSelect,
  } = launch;

  const showSecondarySwitch = allowSessionSwitch && (hasBots || labeledSessions.length > 0) && Boolean(onViewChange);
  const renderedSlot = typeof footerSlot === 'function'
    ? footerSlot({ agent: ui.pickedAgentId, model: activeModelId, effort: effortOptions.length > 0 ? resolvedEffort : null, canConfirm, busy, retryOpId: ui.retryOpId, confirm: () => handleConfirm({ useRetryOp: Boolean(ui.retryOpId) }) })
    : footerSlot;
  const hasFooterSlot = Boolean(renderedSlot || (confirmLabel && onConfirmLaunch && (showSubmitButton || ui.retryOpId)));
  const hasEffortSlider = launchAvailable && effortOptions.length > 0;

  const navState = useAgentPickerNavigation({
    open, activeView, reduced, onlineBots, labeledSessions, activeBotId, selectedAgentId, currentModels,
    activeModelId, loadingModels, modelsError, pickedAgentId: ui.pickedAgentId, hoveredSessionIdx: ui.hoveredSessionIdx,
    hoveredModelIdx: ui.hoveredModelIdx, canCreate, hasActions, busy, effortOptions, resolvedEffort, showSubmitButton,
    hasPendingSubmit, canConfirm, retryOpId: ui.retryOpId, hasFooterSlot, hasEffortSlider, isInteractiveOpen,
    dispatchUi, handlePickBot, onSelectSession, onViewChange, sessionActions, handleSelectModel, handleEffortSelect,
    handleConfirm, emitCommittedSelection, onClose, pendingProviderCommitRef,
  });
  const handleSelectModelClick = useCallback((/** @type {any} */ model) => {
    navState.resetModelPointer();
    handleSelectModel(model);
  }, [navState, handleSelectModel]);
  const handleSelectProvider = useCallback((/** @type {string} */ agentId) => {
    if (!agentId || busy) return;
    navState.resetModelPointer();
    dispatchUi({ type: 'SELECT_PROVIDER', agentId });
    if (navState.modelListRef.current) navState.modelListRef.current.scrollTop = 0;
    const nextModels = launchState?.modelsByAgent?.[agentId] ?? [];
    pendingProviderCommitRef.current = nextModels.length > 0 ? null : agentId;
    emitCommittedSelection({ agentId, models: nextModels });
  }, [busy, launchState?.modelsByAgent, emitCommittedSelection, navState, pendingProviderCommitRef]);

  const linkedAgentIds = useMemo(() => (agents ?? []).map((/** @type {any} */ item) => item?.agentId).filter(Boolean), [agents]);
  const viewTransition = useMemo(() => ({ duration: reduced ? MOTION_DURATION.reduced : MOTION_DURATION.base, ease: MOTION_EASE.out }), [reduced]);
  const exitTransition = useMemo(() => ({ duration: reduced ? MOTION_DURATION.reduced : MOTION_DURATION.exit, ease: MOTION_EASE.in }), [reduced]);
  const sizeTransition = useMemo(() => ({ duration: reduced || !ui.viewportSize?.animate ? 0 : 0.2, ease: MOTION_EASE.inOut }), [reduced, ui.viewportSize?.animate]);
  const openLinkView = () => { dispatchUi({ type: 'SET_LINK_OPEN', open: true }); void sessionActions.fetchCandidates(); };

  return (
    <motion.div
      className="agent-picker-viewport" data-agent-picker-active-view={activeView} initial={false}
      animate={!reduced && ui.viewportSize ? (matchAnchorWidth ? { height: ui.viewportSize.height } : { width: ui.viewportSize.width, height: ui.viewportSize.height }) : undefined}
      transition={sizeTransition}
    >
      <AnimatePresence mode="popLayout" initial={false}>
        {renderAgentPickerView({
          activeView, reduced, viewTransition, exitTransition, navState, ui, dispatchUi, onlineBots, activeBotId,
          labeledSessions, selectedAgentId, showSessionMeta, sessionItemTestId, createTriggerTestId, canCreate,
          hasActions, handlePickBot, markAvatarFailed, onSelectSession, onViewChange, openLinkView, sessionActions,
          linkedAgentIds, currentGroupId, currentGroupTitle, view, launchAvailable, showSecondarySwitch, busy,
          installedAgents, currentModels, loadingModels, modelsError, activeModelId, hasFooterSlot, hasEffortSlider,
          effortOptions, resolvedEffort, renderedSlot, showSubmitButton, confirmLabel, canConfirm,
          pendingProviderCommitRef, handleSelectProvider, launchState, handleSelectModel: handleSelectModelClick, handleEffortSelect, handleConfirm,
        })}
      </AnimatePresence>
    </motion.div>
  );
}

/** @param {any} props */
function AgentPickerPopoverActive({
  open = false, anchorRef, triggerRef = null, triggerSelector = null, placement = 'above', alignment = 'end',
  matchAnchorWidth = false, testId = 'agent-picker-popover', popoverClassName = '', focusNonce = 0,
  trapOutsideClick = false, onClose = null, onEscapeClose = null, onOutsideClose = null,
  onMouseEnter = null, onMouseLeave = null, onExited = null, ...panelProps
}) {
  const themeSnapshot = useSyncExternalStore(
    themeStore ? themeStore.subscribe : NOOP_SUBSCRIBE,
    themeStore ? themeStore.getSnapshot : () => ({ mode: 'light' }),
    () => ({ mode: 'light' }),
  );
  const themeMode = themeSnapshot?.mode === 'dark' ? 'dark' : 'light';
  const { popoverRef, openRef, positioned, effectiveView, handlePresenceRef } = useAgentPickerPopover({
    open, anchorRef, triggerRef, triggerSelector, placement, alignment, matchAnchorWidth,
    focusNonce, trapOutsideClick, onClose, onEscapeClose, onOutsideClose, onExited, panelProps,
  });

  const isStartAligned = alignment === 'start';
  const motionName = positioned?.resolvedPlacement === 'below'
    ? (isStartAligned ? 'menu-below-start' : 'menu-below')
    : positioned?.resolvedPlacement === 'left'
      ? 'menu-start'
      : (isStartAligned ? 'menu-above-start' : 'menu-above');

  return createPortal(
    <MiYooProvider theme={canvasTheme} mode={themeMode}>
      <Presence
        ref={handlePresenceRef}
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

/**
 * 锚定在触发入口旁的统一轻量悬浮面板（未点开且无退场动画时不挂载内部重型 Hook，0 空跑 effect）。
 * @param {any} props
 */
export function AgentPickerPopover(/** @type {any} */ props) {
  const { open = false } = props;
  const [mounted, setMounted] = useState(open);
  if (open && !mounted) setMounted(true);
  const handleExited = useCallback(() => setMounted(false), []);
  if (typeof document === 'undefined' || (!open && !mounted)) return null;
  return <AgentPickerPopoverActive {...props} onExited={handleExited} />;
}
