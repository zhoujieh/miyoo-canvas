// @ts-check
import { useCallback, useEffect, useLayoutEffect, useRef } from 'react';
import { handleModelListKeyDown, useSlidingHighlightPill } from '../ui/use-sliding-highlight.mjs';
import { handleSessionListKeyDown, resolveListPointerHover } from './agent-launch-model.mjs';
import { computeAgentPickerNavModel } from './agent-picker-reducer.mjs';

/** @param {any} navPtrRef @param {any} dispatchUi */
function useAgentPickerPointerHandlers(navPtrRef, dispatchUi) {
  const resetModelPointer = useCallback(() => {
    navPtrRef.current.modelKbNav = false;
    navPtrRef.current.modelLastPtr = { x: null, y: null };
  }, [navPtrRef]);
  const handleSessionHover = useCallback((/** @type {number} */ idx, /** @type {any} */ event) => {
    const step = resolveListPointerHover(navPtrRef.current.sessionLastPtr, { x: event?.clientX ?? null, y: event?.clientY ?? null }, navPtrRef.current.sessionKbNav);
    navPtrRef.current.sessionLastPtr = step.nextPtr;
    if (step.ignore) return;
    if (step.clearKbNav) navPtrRef.current.sessionKbNav = false;
    dispatchUi({ type: 'SET_HOVERED_SESSION', index: idx });
  }, [navPtrRef, dispatchUi]);
  const handleSessionsMouseLeave = useCallback(() => {
    navPtrRef.current.sessionLastPtr = { x: null, y: null };
    if (!navPtrRef.current.sessionKbNav) dispatchUi({ type: 'SET_HOVERED_SESSION', index: null });
  }, [navPtrRef, dispatchUi]);
  const handleModelHover = useCallback((/** @type {number} */ idx, /** @type {any} */ event) => {
    const step = resolveListPointerHover(navPtrRef.current.modelLastPtr, { x: event?.clientX ?? null, y: event?.clientY ?? null }, navPtrRef.current.modelKbNav);
    navPtrRef.current.modelLastPtr = step.nextPtr;
    if (step.ignore) return;
    if (step.clearKbNav) navPtrRef.current.modelKbNav = false;
    dispatchUi({ type: 'SET_HOVERED_MODEL', index: idx });
  }, [navPtrRef, dispatchUi]);
  const handleModelsMouseLeave = useCallback(() => {
    navPtrRef.current.modelLastPtr = { x: null, y: null };
    if (!navPtrRef.current.modelKbNav) dispatchUi({ type: 'SET_HOVERED_MODEL', index: null });
  }, [navPtrRef, dispatchUi]);
  return { resetModelPointer, handleSessionHover, handleSessionsMouseLeave, handleModelHover, handleModelsMouseLeave };
}

/**
 * 管理 AgentPickerPanel 的列表滑动高亮、键盘上下导航、防抖悬停与视口尺寸自适应测量。
 * @param {any} params
 */
export function useAgentPickerNavigation({
  open,
  activeView,
  reduced,
  onlineBots,
  labeledSessions,
  activeBotId,
  selectedAgentId,
  currentModels,
  activeModelId,
  loadingModels,
  modelsError,
  pickedAgentId,
  hoveredSessionIdx,
  hoveredModelIdx,
  canCreate,
  hasActions,
  busy,
  effortOptions,
  resolvedEffort,
  showSubmitButton,
  hasPendingSubmit,
  canConfirm,
  retryOpId,
  hasFooterSlot,
  hasEffortSlider,
  isInteractiveOpen,
  dispatchUi,
  handlePickBot,
  onSelectSession,
  onViewChange,
  sessionActions,
  handleSelectModel,
  handleEffortSelect,
  handleConfirm,
  emitCommittedSelection,
  onClose,
  pendingProviderCommitRef,
}) {
  const activeViewRef = useRef(/** @type {HTMLDivElement | null} */ (null));
  const sessionListRef = useRef(/** @type {HTMLDivElement | null} */ (null));
  const modelListRef = useRef(/** @type {HTMLDivElement | null} */ (null));
  const navPtrRef = useRef({
    sessionKbNav: false,
    sessionLastPtr: { x: /** @type {number | null} */ (null), y: /** @type {number | null} */ (null) },
    modelKbNav: false,
    modelLastPtr: { x: /** @type {number | null} */ (null), y: /** @type {number | null} */ (null) },
  });

  useEffect(() => {
    dispatchUi({ type: 'RESET_HOVERS' });
    navPtrRef.current.sessionKbNav = false;
    navPtrRef.current.sessionLastPtr = { x: null, y: null };
    navPtrRef.current.modelKbNav = false;
    navPtrRef.current.modelLastPtr = { x: null, y: null };
    if (!open && pendingProviderCommitRef) pendingProviderCommitRef.current = null;
  }, [open, activeView, selectedAgentId, activeBotId, dispatchUi, pendingProviderCommitRef]);

  const nav = computeAgentPickerNavModel({
    onlineBots, labeledSessions, activeBotId, selectedAgentId, hoveredSessionIdx,
    currentModels, activeModelId, hoveredModelIdx, canCreate, hasActions,
  });

  const sessionPill = useSlidingHighlightPill({
    listRef: sessionListRef, activeIndex: nav.highlightedSessionIdx ?? 0, itemCount: nav.totalTargets,
    selector: '[data-active="true"]', reduced, resetKey: `${open ? '1' : '0'}:${activeView}:${activeBotId ?? ''}:${selectedAgentId ?? ''}`,
    visible: open && activeView === 'sessions' && nav.totalTargets > 0 && nav.highlightedSessionIdx !== null && nav.highlightedSessionIdx < nav.totalTargets && nav.highlightedSessionIdx !== nav.selectedTargetIdx,
    autoScroll: navPtrRef.current.sessionKbNav,
  });
  const modelPill = useSlidingHighlightPill({
    listRef: modelListRef, activeIndex: nav.highlightedModelIdx ?? 0, itemCount: currentModels.length,
    selector: '[data-model-active="true"]', reduced, resetKey: `${open ? '1' : '0'}:${pickedAgentId ?? ''}`,
    visible: open && activeView === 'create' && currentModels.length > 0 && nav.highlightedModelIdx !== null && nav.highlightedModelIdx !== nav.selectedModelIdx,
    autoScroll: navPtrRef.current.modelKbNav,
  });

  useEffect(() => {
    if (!open || activeView !== 'sessions' || nav.navCount <= 0 || typeof document === 'undefined') return undefined;
    const onKeyDown = (/** @type {KeyboardEvent} */ event) => {
      if (!isInteractiveOpen()) return;
      handleSessionListKeyDown(event, {
        activeIndex: nav.sessionKeyNavIndex, bots: onlineBots, sessions: labeledSessions, canCreate, hasActions,
        onMove: (/** @type {number} */ idx) => { navPtrRef.current.sessionKbNav = true; dispatchUi({ type: 'SET_HOVERED_SESSION', index: idx }); },
        onSelectBot: handlePickBot, onSelectSession,
        onCreate: () => { dispatchUi({ type: 'SET_LINK_OPEN', open: false }); onViewChange?.('create'); },
        onOpenLink: () => { dispatchUi({ type: 'SET_LINK_OPEN', open: true }); void sessionActions.fetchCandidates(); },
      });
    };
    document.addEventListener('keydown', onKeyDown, true);
    return () => document.removeEventListener('keydown', onKeyDown, true);
  }, [open, activeView, nav.navCount, nav.sessionKeyNavIndex, onlineBots, labeledSessions, canCreate, hasActions, isInteractiveOpen, handlePickBot, onSelectSession, onViewChange, sessionActions, dispatchUi]);

  useEffect(() => {
    if (!open || activeView !== 'create' || typeof document === 'undefined') return undefined;
    const onKeyDown = (/** @type {KeyboardEvent} */ event) => {
      if (!isInteractiveOpen()) return;
      handleModelListKeyDown(event, {
        models: currentModels, activeIndex: nav.modelKeyNavIndex, hoveredIndex: nav.highlightedModelIdx, selectedIndex: nav.selectedModelIdx,
        busy, effortOptions, effortValue: resolvedEffort, showSubmitButton, hasPendingSubmit, canConfirm,
        onMove: (/** @type {number} */ idx) => { navPtrRef.current.modelKbNav = true; dispatchUi({ type: 'SET_HOVERED_MODEL', index: idx }); },
        onSelectModel: handleSelectModel, onEffortChange: handleEffortSelect,
        onConfirm: () => { void handleConfirm({ useRetryOp: Boolean(retryOpId) }); },
        onConfirmClose: () => {
          if (pendingProviderCommitRef) pendingProviderCommitRef.current = null;
          emitCommittedSelection({ agentId: pickedAgentId, modelId: activeModelId, effort: resolvedEffort, models: currentModels });
          onClose?.('confirmed');
        },
      });
    };
    document.addEventListener('keydown', onKeyDown, true);
    return () => document.removeEventListener('keydown', onKeyDown, true);
  }, [open, activeView, currentModels, nav.modelKeyNavIndex, nav.highlightedModelIdx, nav.selectedModelIdx, busy, effortOptions, resolvedEffort, showSubmitButton, hasPendingSubmit, canConfirm, pickedAgentId, activeModelId, retryOpId, isInteractiveOpen, handleSelectModel, emitCommittedSelection, handleEffortSelect, handleConfirm, onClose, dispatchUi, pendingProviderCommitRef]);

  useLayoutEffect(() => {
    if (!open || reduced) { dispatchUi({ type: 'SET_VIEWPORT_SIZE', size: null }); return undefined; }
    const el = activeViewRef.current;
    if (!el) return undefined;
    const sync = () => {
      const width = Math.ceil(el.offsetWidth);
      const height = Math.ceil(el.offsetHeight);
      if (width && height) dispatchUi({ type: 'SET_VIEWPORT_SIZE', size: { width, height } });
    };
    sync();
    if (typeof ResizeObserver === 'undefined') return undefined;
    const observer = new ResizeObserver(sync);
    observer.observe(el);
    return () => observer.disconnect();
  }, [open, activeView, reduced, pickedAgentId, onlineBots.length, labeledSessions.length, currentModels.length, loadingModels, modelsError, effortOptions.length, hasFooterSlot, hasEffortSlider, dispatchUi]);

  const pointerHandlers = useAgentPickerPointerHandlers(navPtrRef, dispatchUi);
  return { activeViewRef, sessionListRef, modelListRef, nav, sessionPill, modelPill, ...pointerHandlers };
}
