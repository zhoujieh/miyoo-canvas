import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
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

/**
 * 统一轻量悬浮面板核心内容（支持 SSR 单测直接渲染，不依赖居中模态 Dialog）：
 * - view='create'：两栏（左按需顶部固定 Bot + 本机 Agent 图标栏 + 右 Bot/模型列表 + 底部按需思考深度滑块 + 可选扩展槽）；
 *   严格正交分离「已选态（pickedModelId + ✓）」与「悬停预览态（hoveredModelIdx + 滑动背景胶囊）」，
 *   鼠标悬停绝不改选中模型或触发 onSelectionChange，仅点击/键盘导航/滑杆主动提交配置；
 * - view='sessions'：已连接会话列表（内置「新建会话」与按需「关联已有会话」）。
 */
export function AgentPickerPanel({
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
  isOpenRef = null,
  bots = undefined,
  selectedBotId = null,
  onSelectBot = null,
  adapter = null,
  catalog = null,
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

  const [pickedAgentId, setPickedAgentId] = useState(() => {
    if (selectedLaunchConfig?.agent && installedAgents.some(item => item.id === selectedLaunchConfig.agent)) {
      return selectedLaunchConfig.agent;
    }
    return resolveSelectedLaunchAgent(installedAgents, loadAgentLaunchPreference(storage), defaultAgentId)?.id ?? null;
  });
  const [pickedModelId, setPickedModelId] = useState(() => selectedLaunchConfig?.model ?? null);
  const [pickedEffort, setPickedEffort] = useState(() => selectedLaunchConfig?.effort ?? null);
  const [hoveredModelIdx, setHoveredModelIdx] = useState(null);
  const [hoveredSessionIdx, setHoveredSessionIdx] = useState(null);
  const [submitError, setSubmitError] = useState('');
  const [retryOpId, setRetryOpId] = useState(null);
  const [submitting, setSubmitting] = useState(false);
  const [linkOpen, setLinkOpen] = useState(false);
  const [viewportSize, setViewportSize] = useState(null);

  const reduced = Boolean(useReducedMotion());
  const activeViewRef = useRef(null);
  const sessionListRef = useRef(null);
  const modelListRef = useRef(null);
  const launchKeyRef = useRef(generateClientLaunchId());
  const sessionKbNavRef = useRef(false);
  const sessionLastPtrRef = useRef({ x: null, y: null });
  const modelKbNavRef = useRef(false);
  const modelLastPtrRef = useRef({ x: null, y: null });
  const pendingProviderCommitRef = useRef(null);
  const onSelectionChangeRef = useRef(onSelectionChange);
  onSelectionChangeRef.current = onSelectionChange;

  const isInteractiveOpen = useCallback(
    () => Boolean(open && (!isOpenRef || isOpenRef.current)),
    [open, isOpenRef],
  );

  useEffect(() => {
    if (view !== 'sessions' && linkOpen) setLinkOpen(false);
  }, [view, linkOpen]);

  useEffect(() => {
    if (!installedAgents.length) return;
    if (pickedAgentId && installedAgents.some(item => item.id === pickedAgentId)) return;
    const resolved = resolveSelectedLaunchAgent(installedAgents, loadAgentLaunchPreference(storage), defaultAgentId);
    setPickedAgentId(resolved?.id ?? null);
  }, [installedAgents, pickedAgentId, defaultAgentId, storage]);

  const hasActions = Boolean(sessionActions);
  const activeView = resolveEffectivePickerView({
    view,
    linkOpen,
    hasActions,
    sessionCount: labeledSessions.length,
    canCreate,
  });

  useEffect(() => {
    if (!open || activeView !== 'create' || !pickedAgentId) return;
    void launchState?.ensureModels?.(pickedAgentId, { force: false });
  }, [open, activeView, pickedAgentId, launchState?.ensureModels]);

  // 每次打开、切视图或外部选中会话变化时重置临时悬停光标，避免陈旧状态残留
  useEffect(() => {
    setHoveredSessionIdx(null);
    setHoveredModelIdx(null);
    sessionKbNavRef.current = false;
    sessionLastPtrRef.current = { x: null, y: null };
    modelKbNavRef.current = false;
    modelLastPtrRef.current = { x: null, y: null };
    if (!open) pendingProviderCommitRef.current = null;
  }, [open, activeView, selectedAgentId]);

  const currentModels = useMemo(
    () => (pickedAgentId ? (launchState?.modelsByAgent?.[pickedAgentId] ?? []) : []),
    [pickedAgentId, launchState?.modelsByAgent],
  );
  const loadingModels = Boolean(pickedAgentId && launchState?.modelsLoadingByAgent?.[pickedAgentId]);
  const modelsError = pickedAgentId ? (launchState?.modelsErrorByAgent?.[pickedAgentId] ?? '') : '';

  const committedSelection = useMemo(
    () => resolveCommittedLaunchSelection({
      agentId: pickedAgentId,
      modelId: pickedModelId,
      effort: pickedEffort,
      models: currentModels,
      preference: loadAgentLaunchPreference(storage),
    }),
    [pickedAgentId, pickedModelId, pickedEffort, currentModels, storage],
  );
  const activeModelId = committedSelection.model;
  const resolvedEffort = committedSelection.effort;
  const effortOptions = committedSelection.effortOptions;

  const emitCommittedSelection = useCallback(({ agentId, modelId = null, effort = null, models = null }) => {
    if (!agentId) return null;
    const modelList = Array.isArray(models)
      ? models
      : (launchState?.modelsByAgent?.[agentId] ?? []);
    const next = resolveCommittedLaunchSelection({
      agentId,
      modelId,
      effort,
      models: modelList,
      preference: loadAgentLaunchPreference(storage),
    });
    if (next.agent) {
      saveAgentLaunchPreference(storage, {
        agentId: next.agent,
        modelId: next.model,
        effort: next.effort,
      });
      onSelectionChangeRef.current?.({
        agent: next.agent,
        model: next.model,
        effort: next.effort,
      });
    }
    return next;
  }, [launchState?.modelsByAgent, storage]);

  // 用户显式切到尚未水合模型的 Provider 后，模型到达时补同步一次解析结果
  useEffect(() => {
    if (!open || activeView !== 'create') return;
    if (!pickedAgentId || pendingProviderCommitRef.current !== pickedAgentId) return;
    if (!currentModels.length) return;
    pendingProviderCommitRef.current = null;
    emitCommittedSelection({
      agentId: pickedAgentId,
      modelId: pickedModelId,
      effort: pickedEffort,
      models: currentModels,
    });
  }, [open, activeView, pickedAgentId, pickedModelId, pickedEffort, currentModels, emitCommittedSelection]);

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

  const handleSelectBotRail = useCallback(() => {
    if (busy) return;
    userPickedRailRef.current = true;
    setRailSection('bot');
    setSubmitError('');
  }, [busy]);

  const handleSelectProvider = useCallback(agentId => {
    if (!agentId || busy) return;
    userPickedRailRef.current = true;
    setRailSection('agent');
    modelKbNavRef.current = false;
    modelLastPtrRef.current = { x: null, y: null };
    setPickedAgentId(agentId);
    setPickedModelId(null);
    setPickedEffort(null);
    setHoveredModelIdx(null);
    setSubmitError('');
    setRetryOpId(null);
    if (modelListRef.current) modelListRef.current.scrollTop = 0;
    const nextModels = launchState?.modelsByAgent?.[agentId] ?? [];
    pendingProviderCommitRef.current = nextModels.length > 0 ? null : agentId;
    emitCommittedSelection({ agentId, models: nextModels });
  }, [busy, launchState?.modelsByAgent, emitCommittedSelection]);

  const handleSelectModel = useCallback(model => {
    if (!model?.id || busy) return;
    modelKbNavRef.current = false;
    setHoveredModelIdx(null);
    setPickedModelId(model.id);
    setSubmitError('');
    pendingProviderCommitRef.current = null;
    const next = emitCommittedSelection({
      agentId: pickedAgentId,
      modelId: model.id,
      effort: pickedEffort,
      models: currentModels,
    });
    setPickedEffort(next?.effort ?? null);
  }, [busy, pickedAgentId, pickedEffort, currentModels, emitCommittedSelection]);

  const handleEffortSelect = useCallback(nextEffort => {
    if (busy) return;
    setPickedEffort(nextEffort);
    setSubmitError('');
    pendingProviderCommitRef.current = null;
    emitCommittedSelection({
      agentId: pickedAgentId,
      modelId: activeModelId,
      effort: nextEffort,
      models: currentModels,
    });
  }, [busy, pickedAgentId, activeModelId, currentModels, emitCommittedSelection]);

  const linkedAgentIds = useMemo(
    () => (agents ?? []).map(item => item?.agentId).filter(Boolean),
    [agents],
  );
  const prevActiveViewRef = useRef(activeView);
  const viewChanged = prevActiveViewRef.current !== activeView;
  if (viewChanged) prevActiveViewRef.current = activeView;

  const navCount = labeledSessions.length + (canCreate ? 1 : 0) + (hasActions ? 1 : 0);
  const selectedSessionIdx = useMemo(
    () => labeledSessions.findIndex(a => selectedAgentId && a.agentId === selectedAgentId),
    [labeledSessions, selectedAgentId],
  );
  const defaultSessionIdx = selectedSessionIdx >= 0 ? selectedSessionIdx : 0;
  const safeSessionIdx = navCount > 0
    ? Math.max(0, Math.min(hoveredSessionIdx ?? defaultSessionIdx, navCount - 1))
    : 0;
  const isSessionPillOnSelected = safeSessionIdx === selectedSessionIdx;

  const selectedModelIdx = currentModels.length > 0
    ? Math.max(0, currentModels.findIndex(m => m.id === activeModelId))
    : 0;
  const highlightedModelIdx = hoveredModelIdx !== null && hoveredModelIdx < currentModels.length
    ? hoveredModelIdx
    : selectedModelIdx;
  const isModelPillOnSelected = highlightedModelIdx === selectedModelIdx;

  const sessionPill = useSlidingHighlightPill({
    listRef: sessionListRef,
    activeIndex: safeSessionIdx,
    itemCount: labeledSessions.length,
    selector: '[data-active="true"]',
    reduced,
    resetKey: `${open ? '1' : '0'}:${activeView}:${selectedAgentId ?? ''}`,
    visible: open && activeView === 'sessions' && labeledSessions.length > 0 && safeSessionIdx < labeledSessions.length,
    autoScroll: hoveredSessionIdx === null || sessionKbNavRef.current,
  });
  const modelPill = useSlidingHighlightPill({
    listRef: modelListRef,
    activeIndex: highlightedModelIdx,
    itemCount: currentModels.length,
    selector: '[data-model-active="true"]',
    reduced,
    resetKey: `${open ? '1' : '0'}:${pickedAgentId ?? ''}:${isBotActive ? 'bot' : 'agent'}`,
    visible: open && activeView === 'create' && !isBotActive && currentModels.length > 0,
    autoScroll: hoveredModelIdx === null || modelKbNavRef.current,
  });

  useEffect(() => {
    if (!open || activeView !== 'sessions' || navCount <= 0 || typeof document === 'undefined') return undefined;
    const onKeyDown = event => {
      if (!isInteractiveOpen()) return;
      handleSessionListKeyDown(event, {
        activeIndex: safeSessionIdx,
        sessions: labeledSessions,
        canCreate,
        hasActions,
        onMove: idx => {
          sessionKbNavRef.current = true;
          setHoveredSessionIdx(idx);
        },
        onSelectSession,
        onCreate: () => {
          setLinkOpen(false);
          onViewChange?.('create');
        },
        onOpenLink: () => {
          setLinkOpen(true);
          void sessionActions.fetchCandidates();
        },
      });
    };
    document.addEventListener('keydown', onKeyDown, true);
    return () => document.removeEventListener('keydown', onKeyDown, true);
  }, [open, activeView, navCount, safeSessionIdx, labeledSessions, canCreate, hasActions, isInteractiveOpen, onSelectSession, onViewChange, sessionActions]);

  useEffect(() => {
    if (!open || activeView !== 'create' || isBotActive || typeof document === 'undefined') return undefined;
    const onKeyDown = event => {
      if (!isInteractiveOpen()) return;
      handleModelListKeyDown(event, {
        models: currentModels, activeIndex: highlightedModelIdx, busy, effortOptions, effortValue: resolvedEffort,
        showSubmitButton, hasPendingSubmit, canConfirm,
        onMove: idx => {
          const nextModel = currentModels[idx];
          if (!nextModel?.id) return;
          modelKbNavRef.current = true;
          setHoveredModelIdx(null);
          setPickedModelId(nextModel.id);
          setSubmitError('');
          pendingProviderCommitRef.current = null;
          const committed = emitCommittedSelection({ agentId: pickedAgentId, modelId: nextModel.id, effort: pickedEffort, models: currentModels });
          setPickedEffort(committed?.effort ?? null);
        },
        onEffortChange: handleEffortSelect,
        onConfirm: () => void handleConfirm({ useRetryOp: Boolean(retryOpId) }),
        onConfirmClose: () => {
          pendingProviderCommitRef.current = null;
          emitCommittedSelection({ agentId: pickedAgentId, modelId: activeModelId, effort: resolvedEffort, models: currentModels });
          onClose?.('confirmed');
        },
      });
    };
    document.addEventListener('keydown', onKeyDown, true);
    return () => document.removeEventListener('keydown', onKeyDown, true);
  }, [open, activeView, isBotActive, currentModels, highlightedModelIdx, busy, effortOptions, resolvedEffort, showSubmitButton, hasPendingSubmit, canConfirm, pickedAgentId, pickedEffort, activeModelId, retryOpId, isInteractiveOpen, emitCommittedSelection, handleEffortSelect, handleConfirm, onClose]);

  const handleSessionHover = (idx, event) => {
    const step = resolveListPointerHover(sessionLastPtrRef.current, { x: event?.clientX ?? null, y: event?.clientY ?? null }, sessionKbNavRef.current);
    sessionLastPtrRef.current = step.nextPtr;
    if (step.ignore) return;
    if (step.clearKbNav) sessionKbNavRef.current = false;
    setHoveredSessionIdx(idx);
  };
  const handleSessionsMouseLeave = () => {
    sessionLastPtrRef.current = { x: null, y: null };
    if (!sessionKbNavRef.current) setHoveredSessionIdx(null);
  };
  const handleModelHover = (idx, event) => {
    const step = resolveListPointerHover(modelLastPtrRef.current, { x: event?.clientX ?? null, y: event?.clientY ?? null }, modelKbNavRef.current);
    modelLastPtrRef.current = step.nextPtr;
    if (step.ignore) return;
    if (step.clearKbNav) modelKbNavRef.current = false;
    setHoveredModelIdx(idx);
  };
  const handleModelsMouseLeave = () => {
    modelLastPtrRef.current = { x: null, y: null };
    setHoveredModelIdx(null);
  };

  const showSecondarySwitch = allowSessionSwitch && labeledSessions.length > 0 && Boolean(onViewChange);
  const renderedSlot = typeof footerSlot === 'function'
    ? footerSlot({ agent: pickedAgentId, model: activeModelId, effort: effortOptions.length > 0 ? resolvedEffort : null, canConfirm, busy, retryOpId, confirm: () => handleConfirm({ useRetryOp: Boolean(retryOpId) }) })
    : footerSlot;
  const hasFooterSlot = Boolean(renderedSlot || (confirmLabel && onConfirmLaunch && launchAvailable && !isBotActive && (showSubmitButton || retryOpId)));
  const hasEffortSlider = launchAvailable && !isBotActive && effortOptions.length > 0;
  const viewTransition = useMemo(() => ({ duration: reduced ? MOTION_DURATION.reduced : MOTION_DURATION.base, ease: MOTION_EASE.out }), [reduced]);
  const exitTransition = useMemo(() => ({ duration: reduced ? MOTION_DURATION.reduced : MOTION_DURATION.exit, ease: MOTION_EASE.in }), [reduced]);
  const sizeTransition = useMemo(() => ({ duration: reduced || !viewChanged ? 0 : 0.22, ease: MOTION_EASE.inOut }), [reduced, viewChanged]);

  useLayoutEffect(() => {
    if (!open || reduced) { setViewportSize(null); return undefined; }
    const el = activeViewRef.current;
    if (!el) return undefined;
    const sync = () => {
      const width = Math.ceil(el.offsetWidth), height = Math.ceil(el.offsetHeight);
      if (!width || !height) return;
      setViewportSize(prev => (prev && prev.width === width && prev.height === height ? prev : { width, height }));
    };
    sync();
    if (typeof ResizeObserver === 'undefined') return undefined;
    const observer = new ResizeObserver(sync);
    observer.observe(el);
    return () => observer.disconnect();
  }, [open, activeView, reduced, isBotActive, normalizedBots.length, currentModels.length, loadingModels, modelsError, effortOptions.length]);

  const openLinkView = () => { setLinkOpen(true); void sessionActions.fetchCandidates(); };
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
            key="sessions" ref={activeViewRef} className="agent-picker-view"
            initial={reduced ? { opacity: 0 } : { opacity: 0, x: -12 }}
            animate={{ opacity: 1, x: 0, transition: viewTransition }}
            exit={reduced ? { opacity: 0, transition: exitTransition } : { opacity: 0, x: -12, transition: exitTransition }}
          >
            <AgentPickerSessionsView
              sessionListRef={sessionListRef} sessionPill={sessionPill} labeledSessions={labeledSessions}
              selectedAgentId={selectedAgentId} safeSessionIdx={safeSessionIdx} isSessionPillOnSelected={isSessionPillOnSelected}
              showSessionMeta={showSessionMeta} sessionItemTestId={sessionItemTestId} createTriggerTestId={createTriggerTestId}
              canCreate={canCreate} hasActions={hasActions}
              onSessionHover={handleSessionHover} onMouseLeave={handleSessionsMouseLeave} onSelectSession={onSelectSession}
              onOpenCreate={() => { setLinkOpen(false); onViewChange?.('create'); }} onOpenLink={openLinkView}
            />
          </motion.div>
        ) : activeView === 'link' ? (
          <motion.div
            key="link" ref={activeViewRef} className="agent-picker-view"
            initial={reduced ? { opacity: 0 } : { opacity: 0, x: 14 }}
            animate={{ opacity: 1, x: 0, transition: viewTransition }}
            exit={reduced ? { opacity: 0, transition: exitTransition } : { opacity: 0, x: 14, transition: exitTransition }}
          >
            <AgentLinkSessionsPanel
              candidates={sessionActions?.candidates ?? []} linkedAgentIds={linkedAgentIds}
              loading={Boolean(sessionActions?.loadingCandidates)} error={sessionActions?.candidatesError ?? ''}
              busy={Boolean(sessionActions?.busy)} currentGroupId={currentGroupId} currentGroupTitle={currentGroupTitle}
              onLink={sessionActions?.linkSessions}
              onClose={() => { setLinkOpen(false); if (view === 'link') onViewChange?.('sessions'); }}
            />
          </motion.div>
        ) : (
          <motion.div
            key="create" ref={activeViewRef} className="agent-picker-view"
            initial={reduced ? { opacity: 0 } : { opacity: 0, x: 14 }}
            animate={{ opacity: 1, x: 0, transition: viewTransition }}
            exit={reduced ? { opacity: 0, transition: exitTransition } : { opacity: 0, x: 14, transition: exitTransition }}
          >
            <AgentPickerCreateView
              launchAvailable={launchAvailable} hasBots={hasBots} isBotActive={isBotActive}
              normalizedBots={normalizedBots} activeBotId={activeBotId} failedAvatars={failedAvatars}
              showSecondarySwitch={showSecondarySwitch} hasActions={hasActions} busy={busy}
              installedAgents={installedAgents} pickedAgentId={pickedAgentId} modelListRef={modelListRef}
              modelPill={modelPill} isModelPillOnSelected={isModelPillOnSelected} currentModels={currentModels}
              loadingModels={loadingModels} modelsError={modelsError} activeModelId={activeModelId}
              highlightedModelIdx={highlightedModelIdx} submitError={submitError} hasFooterSlot={hasFooterSlot}
              hasEffortSlider={hasEffortSlider} effortOptions={effortOptions} resolvedEffort={resolvedEffort}
              renderedSlot={renderedSlot} retryOpId={retryOpId} showSubmitButton={showSubmitButton}
              confirmLabel={confirmLabel} canConfirm={canConfirm}
              onBackToSessions={() => { pendingProviderCommitRef.current = null; onViewChange?.('sessions'); }}
              onSelectBotRail={handleSelectBotRail} onSelectBot={handlePickBot} onAvatarError={markAvatarFailed}
              onSelectProvider={handleSelectProvider}
              onRetryModels={() => { if (pickedAgentId) void launchState?.ensureModels?.(pickedAgentId, { force: true }); }}
              onModelHover={handleModelHover} onModelsMouseLeave={handleModelsMouseLeave}
              onSelectModel={handleSelectModel} onOpenLink={openLinkView}
              onEffortChange={handleEffortSelect} onConfirm={handleConfirm}
            />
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
  const openRef = useRef(open);
  openRef.current = open;
  const [positioned, setPositioned] = useState(null);
  const themeSnapshot = useSyncExternalStore(
    themeStore ? themeStore.subscribe : () => () => {},
    themeStore ? themeStore.getSnapshot : () => ({ mode: 'light' }),
    () => ({ mode: 'light' }),
  );
  const themeMode = themeSnapshot?.mode === 'dark' ? 'dark' : 'light';

  const effectiveView = resolveEffectivePickerView({
    view: panelProps.view,
    sessionCount: panelProps.agents?.length ?? 0,
    canCreate: panelProps.canCreate !== false,
  });
  const updatePosition = useCallback(() => {
    if (!anchorRef?.current || typeof window === 'undefined') return;
    const anchorRect = anchorRef.current.getBoundingClientRect();
    const estimatedWidth = effectiveView === 'create' || effectiveView === 'link' ? 360 : 280;
    const estimatedHeight = effectiveView === 'create' || effectiveView === 'link' ? 316 : 240;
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
        '[data-testid="agent-bot-item"][data-selected="true"], [data-testid="agent-launch-submit"]:not(:disabled, [aria-disabled="true"]), [data-testid="agent-launch-model"][data-selected="true"], [data-testid="agent-send-option"], [data-testid="agent-launch-provider"][data-selected="true"]',
      );
      target?.focus?.({ preventScroll: true });
    });
    return () => cancelAnimationFrame(raf);
  }, [open, focusNonce, effectiveView]);

  useEffect(() => {
    if (!open) return undefined;
    return bindAgentPickerDismissListeners({
      anchorRef,
      triggerRef,
      triggerSelector,
      popoverRef,
      matchAnchorWidth,
      trapOutsideClick,
      onClose,
      onEscapeClose,
      onOutsideClose,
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
          <AgentPickerPanel
            {...panelProps}
            open={open}
            isOpenRef={openRef}
            matchAnchorWidth={matchAnchorWidth}
            onClose={onClose}
          />
        </div>
      </Presence>
    </MiYooProvider>,
    document.body,
  );
}
