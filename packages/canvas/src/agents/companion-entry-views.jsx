// @ts-check
import React, { Suspense, lazy, useCallback, useEffect, useSyncExternalStore } from 'react';
import { Glyph } from '../ui/icons';
import { MOTION_EASE, motion } from '../ui/motion';
import { isImeComposingKeyEvent } from '../review/annotation-input';
import { PIN_LIFECYCLES } from '../review/unified-avatar-pin-model.mjs';
import { matchesVoiceCapture, resolveInlineVoiceFieldState, shouldFinalizeCompanionVoice, toggleCompanionPromptVoice, useInlineVoiceField } from '../review/use-inline-voice-field.mjs';
export { matchesVoiceCapture, useInlineVoiceField };
import { AgentTargetIcon } from './agent-status-pill';
import { isSameLaunchConfig, resolveInitialPickerView } from './agent-launch-model.mjs';
import { CompanionCapsule } from './companion-capsule';
import { buildSelectedBotDisplayAgent, launchPendingConfigIfNeeded, resolveSubmitOutcome, runCompanionFollowUpSubmit } from './companion-inline-error';
import { SLASH_ITEM_KINDS } from './slash-command-model.mjs';
import { CompanionPillButton } from './use-companion-pill-interaction';
import { COMPANION_STATES, isCompanionDirtyLocked, isCompanionPointerInside, shouldPromptAgentPickOnSubmit } from './companion-entry-model.mjs';
/** @type {import('react').ComponentType<any> | null} */ let resolvedSessionCard = null;
/** @type {Promise<{ default: import('react').ComponentType<any> }> | null} */ let sessionCardPreloadPromise = null;
export const isCompanionSessionCardLoaded = () => Boolean(resolvedSessionCard);
export const preloadCompanionSessionCard = () => {
  if (resolvedSessionCard) return Promise.resolve({ default: resolvedSessionCard });
  if (!sessionCardPreloadPromise) {
    sessionCardPreloadPromise = import('./companion-session-card')
      .then((m) => {
        resolvedSessionCard = m.CompanionSessionCard;
        return { default: m.CompanionSessionCard };
      })
      .catch((err) => {
        sessionCardPreloadPromise = null;
        throw err;
      });
  }
  return sessionCardPreloadPromise;
};
const LazyCompanionSessionCard = /** @type {import('react').ComponentType<any>} */ (lazy(preloadCompanionSessionCard));
const EMPTY = /** @type {readonly any[]} */ (Object.freeze([]));
const NOOP_SUB = () => () => {};
const ICON_MORPH_SPRING = { type: /** @type {const} */ ('spring'), stiffness: 460, damping: 28, mass: 0.65 };

/** @param {any} props */
function LiveCompanionPillButton({ voiceTelemetryStore = null, isVoiceRecording = false, voiceLevels = null, ...rest }) {
  const liveLevels = useSyncExternalStore(
    isVoiceRecording && voiceTelemetryStore ? voiceTelemetryStore.subscribe : NOOP_SUB,
    () => (isVoiceRecording && voiceTelemetryStore ? voiceTelemetryStore.getState().levels : voiceLevels),
    () => voiceLevels,
  );
  return <CompanionPillButton {...rest} isVoiceRecording={isVoiceRecording} voiceLevels={liveLevels} />;
}

/** 监听全局点击外侧与 Esc 键以收起随行入口。@param {any} params */
export function useCompanionOutsideDismiss(/** @type {any} */ {
  isCommentDraft,
  isComposer,
  isPinPopover,
  isVisible,
  isPill,
  portalRef,
  submenuOpenRef,
  slashOpenRef,
  dismissRef,
}) {
  useEffect(() => {
    const listenComment = isCommentDraft && isComposer;
    const listenPin = isPinPopover && isVisible;
    const listenExpanded = Boolean(isVisible && !isPill);
    if ((!listenComment && !listenPin && !listenExpanded) || typeof window === 'undefined') return undefined;
    const onOutsidePointerDown = (/** @type {PointerEvent} */ event) => {
      if (submenuOpenRef.current || slashOpenRef.current) return;
      const target = /** @type {HTMLElement | null} */ (event?.target);
      if (!target || typeof target.closest !== 'function') return;
      if (isCompanionPointerInside(target, portalRef.current)) return;
      if (listenPin && target.closest('[data-testid="unified-avatar-pin"], .unified-avatar-pin, [data-testid="free-canvas-parked-pin"], [data-testid="inline-parked-pin"]')) return;
      if (listenComment && (
        target.closest('[data-draft-pin], [data-testid="inline-parked-pin"], [data-testid="free-canvas-parked-pin"]')
        || (target.closest('.canvas-plane[data-mode="comment"]') && !target.closest('[data-canvas-controls]'))
      )) return;
      dismissRef.current?.({ hideCompletely: true, forceHideAll: true, fromOutside: true });
    };
    const onKeyDown = (/** @type {KeyboardEvent} */ event) => {
      if (event.defaultPrevented || !(listenPin || listenExpanded) || submenuOpenRef.current || slashOpenRef.current || isImeComposingKeyEvent(event)) return;
      if (typeof document !== 'undefined' && document.querySelector('dialog[open], [data-anchored-panel-layer], [data-agent-picker-popover]:not([data-motion-exit])')) return;
      if (event.key === 'Escape' && !event.shiftKey && !event.metaKey && !event.ctrlKey) { event.preventDefault(); event.stopPropagation(); dismissRef.current?.({ hideCompletely: false }); }
    };
    window.addEventListener('pointerdown', onOutsidePointerDown, { capture: true });
    window.addEventListener('keydown', onKeyDown, { capture: true });
    return () => {
      window.removeEventListener('pointerdown', onOutsidePointerDown, { capture: true });
      window.removeEventListener('keydown', onKeyDown, { capture: true });
    };
  }, [isCommentDraft, isComposer, isPinPopover, isVisible, isPill, portalRef, submenuOpenRef, slashOpenRef, dismissRef]);
}

/**
 * 渲染随行容器内部主体（球 / 胶囊 / 会话卡三态切换）。
 * @param {any} params
 */
export function renderCompanionSurfaceBody(/** @type {any} */ {
  isPill,
  isComposer,
  isCard,
  showCollapsePlusGhost,
  isReverseMorphToPill,
  ui,
  dispatchUi,
  effectiveTargetAgent,
  pendingAskCount,
  connected,
  voiceReady,
  isVoiceRecording,
  voice,
  pillAvatarStatus,
  pillInteraction,
  contentFadeTransition,
  reduced,
  state,
  dispatch,
  activeSide,
  handleTogglePromptVoice,
  composerPlaceholder,
  canSubmitComposer,
  pinContext,
  handleExpandToCard,
  isExpandIntent,
  handleDismiss,
  handleUndoStyles,
  handleDeleteDraft,
  selectedSlashIds,
  skills,
  mcps,
  slashCandidates,
  agents,
  sceneSessions,
  activeSelectedBot,
  launchState,
  sceneId,
  sceneTitle,
  sceneBoardIds,
  storage, promptVoicePhase, composerCaptureIdPrefix = 'companion:composer:', composerVoice = null, activeDraftId,
  isHoverPreviewDraft,
  isUnlockedPinHover,
  isPinPopover,
  iconMorph,
  handleAgentPickerViewChange,
  handleAgentPickerOpenChange,
  handleLaunchSelectionChange,
  handleSlashOpenChange,
  handleChangeComposerText,
  handleCapsuleInputFocusChange,
  handleCapsuleSelectBot,
  handleCapsuleSelectSession,
  handleCapsuleConfirmLaunch,
  handleToggleSkill,
  handleToggleMcp,
  handleAddCapabilityItem,
  handleSubmit,
  lastFailedSubmitRef,
  focusItems,
  changeItems,
  isParkedPinDraft,
  handleChangeCardFollowUpText,
  targetAgent,
  canCollaborateAgent,
  promptVoiceResult,
  onConfirmLaunch,
  onSendFollowUp,
  isPinAnchor,
  hasPendingStylesToSend,
  latestFreeDraftTextRef,
  onRestoreAnchor,
  restoreNotice,
  onVerifyItem, onDismissItem = null,
  handleCardDirtyChange,
  store,
}) {
  const SessionCard = resolvedSessionCard ?? LazyCompanionSessionCard;
  return (
    <>
      {isPill && (
        <div className="companion-pill-morph-wrap">
          {showCollapsePlusGhost && (
            <motion.span
              key={`plus-ghost-${ui.stageTransition.seq}`}
              className="companion-morph-ghost-icon"
              data-testid="companion-morph-ghost-plus"
              aria-hidden="true"
              initial={{ opacity: 1, scale: 1, rotate: 0 }}
              animate={{ opacity: 0, scale: 0.32, rotate: 90 }}
              transition={{ duration: 0.2, ease: MOTION_EASE.out }}
              onAnimationComplete={() => dispatchUi({ type: 'DISMISS_GHOST', seq: ui.stageTransition.seq })}
            >
              {effectiveTargetAgent ? <AgentTargetIcon agent={effectiveTargetAgent} size={16} fallback={<Glyph name="Plus" size={16} />} /> : <Glyph name="Plus" size={16} />}
            </motion.span>
          )}
          <motion.div
            key={isReverseMorphToPill ? `pill-return-${ui.stageTransition.seq}` : 'pill-steady'}
            initial={isReverseMorphToPill ? { opacity: 0, scale: 0.38, rotate: -90 } : false}
            animate={{ opacity: 1, scale: 1, rotate: 0 }}
            transition={reduced ? { duration: 0 } : ICON_MORPH_SPRING}
          >
            <LiveCompanionPillButton
              pendingAskCount={pendingAskCount}
              connected={connected}
              voiceReady={voiceReady}
              isVoiceRecording={isVoiceRecording}
              voiceTelemetryStore={voice?.telemetryStore ?? null}
              voiceLevels={voice?.levels ?? null}
              pillAvatarStatus={pillAvatarStatus}
              lookOffset={pillInteraction.lookOffset}
              dragTilt={pillInteraction.dragTilt}
              settleBlinkNonce={pillInteraction.settleBlinkNonce}
              contentFadeTransition={contentFadeTransition}
              onPointerEnter={() => {
                if (!pillInteraction.isDragging) {
                  dispatchUi({ type: 'SET_FIELD', key: 'pillHovered', value: true });
                  dispatch({ type: 'POINTER_ENTER_PILL' });
                }
              }}
              onPointerMove={() => {
                if (!pillInteraction.isDragging && state.phase === COMPANION_STATES.PILL) {
                  dispatch({ type: 'POINTER_ENTER_PILL' });
                }
              }}
              onPointerLeave={() => dispatchUi({ type: 'SET_FIELD', key: 'pillHovered', value: false })}
              onClick={() => {
                if (pillInteraction.consumeSuppressedClick()) return;
                if (pendingAskCount > 0) { dispatch({ type: 'OPEN_SESSION_CARD', side: activeSide }); return; }
                dispatch({ type: 'OPEN_COMPOSER', side: activeSide });
                if (voiceReady) handleTogglePromptVoice('composer', { forceStart: true });
              }}
            />
          </motion.div>
        </div>
      )}

      {isComposer && (
        <CompanionCapsule
          text={ui.text}
          onChangeText={handleChangeComposerText}
          placeholder={composerPlaceholder}
          submitting={ui.submitting}
          canSubmit={canSubmitComposer}
          pinContext={pinContext}
          onExpandSession={handleExpandToCard}
          styleSummary={state.styleSummary}
          styleDiffs={state.styleDiffs}
          expandContext={isExpandIntent ? { id: state.anchor.expandIntentId, label: state.anchor.expandIntentLabel, onCancel: () => handleDismiss({ hideCompletely: true }) } : null}
          onUndoPendingStyles={handleUndoStyles}
          onDeleteDraft={handleDeleteDraft}
          selectedSkills={ui.selectedSkills}
          selectedMcps={ui.selectedMcps}
          selectedSlashIds={selectedSlashIds}
          skills={skills}
          mcps={mcps}
          slashCandidates={slashCandidates}
          agents={agents}
          sceneSessions={sceneSessions}
          targetAgent={effectiveTargetAgent}
          selectedBotId={ui.pendingLaunchConfig?.agent ? null : (activeSelectedBot?.botId ?? null)}
          launchState={launchState}
          sceneId={sceneId}
          sceneTitle={sceneTitle}
          storage={storage}
          voice={voice}
          captureIdPrefix={composerCaptureIdPrefix}
          promptVoicePhase={promptVoicePhase}
          activeDraftId={activeDraftId}
          autoFocus={!isHoverPreviewDraft && !isUnlockedPinHover}
          reduced={reduced}
          morphFromPill={!isPinPopover && iconMorph.direction === 'pill-to-plus'}
          morphSeq={ui.stageTransition.seq}
          agentPickerOpen={ui.agentPickerOpen}
          agentPickerView={ui.agentPickerView}
          hasPendingSubmit={ui.hasPendingSubmit}
          selectedLaunchConfig={ui.pendingLaunchConfig}
          onAgentPickerViewChange={handleAgentPickerViewChange}
          onAgentPickerOpenChange={handleAgentPickerOpenChange}
          onSelectionChange={handleLaunchSelectionChange}
          onSlashOpenChange={handleSlashOpenChange}
          onMultilineChange={(/** @type {boolean} */ next) => dispatchUi({ type: 'SET_FIELD', key: 'capsuleMultiline', value: next })}
          onComposingChange={(/** @type {boolean} */ next) => dispatchUi({ type: 'SET_FIELD', key: 'composing', value: next })}
          onInputFocusChange={handleCapsuleInputFocusChange}
          onSelectBot={handleCapsuleSelectBot}
          onSelectSession={handleCapsuleSelectSession}
          onConfirmLaunch={handleCapsuleConfirmLaunch}
          onToggleSkill={handleToggleSkill}
          onToggleMcp={handleToggleMcp}
          onSelectSlashItem={handleAddCapabilityItem}
          onToggleVoice={() => handleTogglePromptVoice('composer')}
          onSubmit={(/** @type {string} */ val) => { void handleSubmit(val); }}
          onDismiss={handleDismiss}
          submitError={ui.submitError?.message || ''}
          submitErrorCode={ui.submitError?.code ?? null}
          onRetrySubmit={() => {
            const last = lastFailedSubmitRef.current;
            void handleSubmit(last?.kind === 'composer' ? last.value : ui.text, last?.kind === 'composer' ? last.options : null);
          }}
          onClearSubmitError={() => {
            lastFailedSubmitRef.current = null;
            dispatchUi({ type: 'SET_FIELD', key: 'submitError', value: null });
          }}
        />
      )}

      {isCard && (
        <div className="companion-card-content"><Suspense fallback={null}><SessionCard
            sceneId={sceneId}
            sceneTitle={sceneTitle}
            sceneBoardIds={sceneBoardIds}
            focusTurnId={state.focusTurnId}
            focusItems={focusItems}
            changeItems={changeItems}
            styleSummary={state.styleSummary}
            styleDiffs={state.styleDiffs}
            pendingStyleItemIds={state.pendingStyleItemIds}
            onUndoPendingStyles={handleUndoStyles}
            onDeleteDraft={handleDeleteDraft}
            initialFollowUpText={isParkedPinDraft ? (state.anchor.draftText ?? '') : (composerVoice?.isMyVoiceSession && composerVoice?.hasDraft ? composerVoice.displayText : ui.text)}
            initialFollowUpKey={isParkedPinDraft ? (state.anchor.draftId ?? state.focusPinId ?? '') : ''}
            onChangeFollowUpText={(/** @type {string} */ nextVal) => {
              dispatchUi({ type: 'SET_FIELD', key: 'text', value: nextVal });
              handleChangeCardFollowUpText(nextVal);
            }}
            agents={agents}
            activeSession={activeSelectedBot ?? targetAgent}
            selectedBot={activeSelectedBot}
            launchState={launchState}
            storage={storage}
            canCollaborateAgent={canCollaborateAgent}
            voice={voice}
            captureIdPrefix="companion:followup:"
            voiceVisible={Boolean(voice?.availability?.visible)}
            voicePhase={promptVoicePhase}
            voiceElapsedMs={voice?.state?.elapsedMs ?? 0}
            promptVoiceResult={promptVoiceResult}
            onToggleVoice={voice ? () => handleTogglePromptVoice('followup') : null}
            onSelectBot={handleCapsuleSelectBot}
            onSelectSession={handleCapsuleSelectSession}
            onCreateSession={onConfirmLaunch}
            submitError={ui.submitError?.message || ''}
            submitErrorCode={ui.submitError?.code ?? null}
            onRetrySubmit={() => {
              const last = lastFailedSubmitRef.current;
              if (last?.kind === 'followup' && onSendFollowUp) {
                void runCompanionFollowUpSubmit({
                  followText: last.value,
                  onSendFollowUp,
                  selectedSkills: ui.selectedSkills,
                  selectedMcps: ui.selectedMcps,
                  state,
                  isPinAnchor,
                  isParkedPinDraft,
                  pendingAskCount,
                  lastFailedSubmitRef,
                  setSubmitError: (/** @type {any} */ err) => dispatchUi({ type: 'SET_FIELD', key: 'submitError', value: err }),
                  latestFreeDraftTextRef,
                  dispatch,
                  emptyList: EMPTY,
                });
              }
            }}
            onClearSubmitError={() => {
              lastFailedSubmitRef.current = null;
              dispatchUi({ type: 'SET_FIELD', key: 'submitError', value: null });
            }}
            onAskUserAnswered={(/** @type {string} */ askId, /** @type {any} */ _res, /** @type {any[]} */ visibleAsks) => {
              if (!visibleAsks?.some?.(a => a?.askId && a.askId !== askId && a.status === 'pending')) {
                dispatch({ type: 'SUBMIT_SUCCESS' });
              }
            }}
            onSendFollowUp={onSendFollowUp ? async (/** @type {string} */ followText, /** @type {any} */ extra) => {
              let sendText = String(followText ?? '').trim();
              if (shouldFinalizeCompanionVoice(voice, 'companion:followup:', isVoiceRecording)) sendText = String((await voice.finalizeForSend?.(sendText))?.text ?? sendText).trim();
              if (!sendText && !hasPendingStylesToSend) return false;
              const ok = await runCompanionFollowUpSubmit({
                followText: sendText,
                targetAgentId: extra?.targetAgentId ?? null,
                onSendFollowUp,
                selectedSkills: ui.selectedSkills,
                selectedMcps: ui.selectedMcps,
                state,
                isPinAnchor,
                isParkedPinDraft,
                pendingAskCount,
                lastFailedSubmitRef,
                setSubmitError: (/** @type {any} */ err) => dispatchUi({ type: 'SET_FIELD', key: 'submitError', value: err }),
                latestFreeDraftTextRef,
                dispatch,
                emptyList: EMPTY,
              });
              if (ok !== false) dispatchUi({ type: 'SET_FIELD', key: 'text', value: '' });
              return ok;
            } : null}
            onRestoreAnchor={onRestoreAnchor}
            restoreNotice={restoreNotice}
            onVerifyItem={onVerifyItem} onDismissItem={onDismissItem}
            onCollapseToComposer={() => {
              const fv = resolveInlineVoiceFieldState({ voice, captureIdPrefix: 'companion:followup:', text: latestFreeDraftTextRef.current, legacyVoicePhase: promptVoicePhase });
              let carry = fv.isMyVoiceSession && fv.hasDraft ? fv.displayText : latestFreeDraftTextRef.current;
              if (fv.isListening) carry = voice?.pauseForManualEdit?.(carry)?.text ?? carry;
              dispatchUi({ type: 'SET_FIELD', key: 'text', value: carry });
              dispatch({ type: 'OPEN_COMPOSER', anchor: isParkedPinDraft ? { ...state.anchor, draftText: carry } : state.anchor, side: activeSide, locked: true });
            }}
            onClose={handleDismiss}
            onDirtyChange={handleCardDirtyChange}
            selectedSkills={ui.selectedSkills}
            selectedMcps={ui.selectedMcps}
            selectedSlashIds={selectedSlashIds}
            skills={skills}
            mcps={mcps}
            slashCandidates={slashCandidates}
            onRemoveSkill={handleToggleSkill}
            onRemoveMcp={handleToggleMcp}
            onSelectSlashItem={handleAddCapabilityItem}
            onSlashOpenChange={handleSlashOpenChange}
            store={store}
          /></Suspense></div>
      )}
    </>
  );
}

/**
 * 封装随行入口的提交、草稿删除、样式撤销、展开会话卡与能力/目标切换动作。
 * @param {any} params
 */
export function useCompanionSurfaceActions(/** @type {any} */ {
  ui, dispatchUi, state, dispatch, sceneId, sceneTitle, agents, launchState, onlineBotCount,
  activeSelectedBot, targetAgent, voice, isVoiceRecording, pendingAskCount, composerCaptureIdPrefix = 'companion:composer:', activeDraftId = null,
  isCommentDraft, isPinAnchor, isParkedPinDraft, isExpandIntent, isPinPopover, isCard, isSceneEntryAnchor,
  focusPin, activeSide, allowEmptySubmit, hasPendingStylesToSend, isHoverPreviewDraft,
  dirtyLockedRef, submenuOpenRef, slashOpenRef, pendingSubmitRef, lastFailedSubmitRef, latestFreeDraftTextRef,
  onSubmitPrompt, onConfirmLaunch, onSelectBot, onSelectSession, onChangeDraftText, onChangeFreeDraftText,
  onLockFreeDraft, onDismissCommentDraft, onDeleteDraftPin, onDismissSceneEntry, onDismissExpandIntent,
  onOutsideDismiss, onUndoPendingStyles, onExpandPinToSessionCard, setText, setSubmitError,
}) {
  const handleToggleSkill = useCallback((/** @type {string} */ id) => dispatchUi({ type: 'TOGGLE_SKILL', id }), [dispatchUi]);
  const handleToggleMcp = useCallback((/** @type {string} */ id) => dispatchUi({ type: 'TOGGLE_MCP', id }), [dispatchUi]);
  const handleAddCapabilityItem = useCallback((/** @type {any} */ item) => {
    if (!item) return;
    dispatchUi({ type: 'ADD_CAPABILITY', kind: item.kind === SLASH_ITEM_KINDS.MCP ? 'mcp' : 'skill', id: item.id });
  }, [dispatchUi]);
  const handleSlashOpenChange = useCallback((/** @type {boolean} */ nextOpen) => { slashOpenRef.current = Boolean(nextOpen); }, [slashOpenRef]);
  const handleAgentPickerOpenChange = useCallback((/** @type {boolean} */ nextOpen, /** @type {any} */ opts = null) => {
    const isOpen = Boolean(nextOpen);
    if (!isOpen) pendingSubmitRef.current = null;
    const view = isOpen ? (opts?.view || resolveInitialPickerView({ agents, launchAvailable: Boolean(launchState?.available), pendingLaunchConfig: ui.pendingLaunchConfig, hasBots: onlineBotCount > 0 })) : undefined;
    submenuOpenRef.current = isOpen;
    dispatchUi({ type: 'SET_AGENT_PICKER', open: isOpen, view });
    if (isOpen && !dirtyLockedRef.current) { dirtyLockedRef.current = true; dispatch({ type: 'SET_DIRTY', patch: { hasOpenSubmenu: true } }); }
  }, [dispatch, dispatchUi, agents, launchState?.available, onlineBotCount, ui.pendingLaunchConfig, pendingSubmitRef, submenuOpenRef, dirtyLockedRef]);
  const handleAgentPickerViewChange = useCallback((/** @type {string} */ nextView) => dispatchUi({ type: 'SET_AGENT_PICKER_VIEW', view: nextView }), [dispatchUi]);
  const handleLaunchSelectionChange = useCallback((/** @type {any} */ cfg) => {
    if (!cfg?.agent) return;
    if (!isSameLaunchConfig(ui.pendingLaunchConfig, cfg)) dispatchUi({ type: 'SET_LAUNCH_SELECTION', config: cfg });
  }, [ui.pendingLaunchConfig, dispatchUi]);
  const handleCardDirtyChange = useCallback((/** @type {any} */ patch) => {
    if (patch && Object.prototype.hasOwnProperty.call(patch, 'hasOpenSubmenu')) submenuOpenRef.current = Boolean(patch.hasOpenSubmenu);
    const fullPatch = { hasInputFocus: false, isRecording: false, ...patch };
    const nextLocked = isCompanionDirtyLocked(fullPatch);
    if (nextLocked === dirtyLockedRef.current) return;
    dirtyLockedRef.current = nextLocked; dispatch({ type: 'SET_DIRTY', patch: fullPatch });
  }, [dispatch, submenuOpenRef, dirtyLockedRef]);
  const handleTogglePromptVoice = useCallback((/** @type {string} */ target, /** @type {any} */ opts = null) => {
    const isCommentToggle = target === 'composer' && isCommentDraft && activeDraftId;
    toggleCompanionPromptVoice({
      voice, target, sceneId, opts, captureIdPrefix: isCommentToggle ? composerCaptureIdPrefix : `companion:${target}:`,
      targetKind: isCommentToggle ? 'new' : 'prompt', id: isCommentToggle ? activeDraftId : null, anchor: isCommentToggle ? state.anchor : null,
      currentText: target === 'composer' ? ui.text : (latestFreeDraftTextRef.current || ui.text || ''),
      onApplyText: (/** @type {string} */ next) => { setText(next); latestFreeDraftTextRef.current = next; if (isCommentToggle) onChangeDraftText?.(next); if (isParkedPinDraft && state.anchor?.draftId) onChangeFreeDraftText?.(state.anchor.draftId, next); },
    });
  }, [voice, sceneId, ui.text, isCommentDraft, activeDraftId, composerCaptureIdPrefix, state.anchor, latestFreeDraftTextRef, setText, onChangeDraftText, isParkedPinDraft, onChangeFreeDraftText]);
  const handleSubmit = async (submittedValue = ui.text, options = /** @type {any} */ (null)) => {
    let resolvedText = String(submittedValue ?? ui.text ?? '').trim();
    const shouldFinalizeVoice = shouldFinalizeCompanionVoice(voice, composerCaptureIdPrefix, isVoiceRecording);
    if (/** @type {any} */ (pendingSubmitRef).locked || ui.submitting || (!allowEmptySubmit && !resolvedText && !hasPendingStylesToSend && !shouldFinalizeVoice) || !onSubmitPrompt) return;
    /** @type {any} */ (pendingSubmitRef).locked = true;
    let overrideAgentId = options?.targetAgentId ?? null;
    const effectiveTarget = overrideAgentId ? { agentId: overrideAgentId } : (activeSelectedBot ?? targetAgent);
    try {
      if (!overrideAgentId && shouldPromptAgentPickOnSubmit({ targetAgent: effectiveTarget, agents, launchState }) && !(ui.pendingLaunchConfig?.agent && onConfirmLaunch)) {
        if (shouldFinalizeVoice) { const pausedText = voice.pauseForManualEdit?.(resolvedText)?.text?.trim(); if (pausedText) { resolvedText = pausedText; setText(resolvedText); } }
        pendingSubmitRef.current = resolvedText;
        dispatchUi({ type: 'SET_FIELD', key: 'hasPendingSubmit', value: true });
        handleAgentPickerOpenChange(true, { view: Array.isArray(agents) && agents.some((/** @type {any} */ a) => Boolean(a?.canWake)) ? 'sessions' : 'create' });
        return;
      }
      dispatchUi({ type: 'SUBMIT_START' });
      if (!overrideAgentId && ui.pendingLaunchConfig?.agent && onConfirmLaunch) {
        const launched = await launchPendingConfigIfNeeded({ pendingLaunchConfig: ui.pendingLaunchConfig, onConfirmLaunch, groupId: sceneId, groupTitle: sceneTitle });
        if (!launched.ok) { lastFailedSubmitRef.current = { kind: 'composer', value: resolvedText, options }; dispatchUi({ type: 'SUBMIT_FAILED', error: { message: launched.message, code: launched.code } }); return; }
        overrideAgentId = launched.agentId; dispatchUi({ type: 'SET_FIELD', key: 'pendingLaunchConfig', value: null }); handleAgentPickerOpenChange(false);
      }
      let capturedError = /** @type {any} */ (null);
      if (shouldFinalizeVoice) resolvedText = String((await voice.finalizeForSend?.(resolvedText))?.text ?? resolvedText).trim();
      if (!allowEmptySubmit && !resolvedText && !hasPendingStylesToSend) { dispatchUi({ type: 'SET_FIELD', key: 'submitting', value: false }); return; }
      const result = await onSubmitPrompt({ text: resolvedText, skills: ui.selectedSkills, preferredMcps: ui.selectedMcps, targetAgentId: overrideAgentId ?? effectiveTarget?.agentId ?? null, anchor: state.anchor, pendingStyleItemIds: state.pendingStyleItemIds ?? EMPTY, onError: (/** @type {any} */ err) => { capturedError = err; } });
      const outcome = resolveSubmitOutcome(result, capturedError);
      if (outcome.ok) {
        lastFailedSubmitRef.current = null; latestFreeDraftTextRef.current = ''; dispatchUi({ type: 'SUBMIT_SUCCEEDED' });
        if (pendingAskCount === 0) dispatch({ type: 'SUBMIT_SUCCESS', ...(isExpandIntent ? { hideAfterSubmit: true } : null) });
      } else { lastFailedSubmitRef.current = { kind: 'composer', value: resolvedText, options }; dispatchUi({ type: 'SUBMIT_FAILED', error: { message: outcome.message, code: outcome.code } }); }
    } catch (err) {
      const e = /** @type {any} */ (err);
      lastFailedSubmitRef.current = { kind: 'composer', value: resolvedText, options };
      dispatchUi({ type: 'SUBMIT_FAILED', error: { message: e?.message || '发送失败，请稍后重试', code: e?.code ?? null } });
    } finally { /** @type {any} */ (pendingSubmitRef).locked = false; }
  };

  const handleCapsuleSelectBot = (/** @type {any} */ bot) => {
    const normalizedBot = buildSelectedBotDisplayAgent(bot);
    dispatchUi({ type: 'SELECT_BOT_TARGET', bot: normalizedBot }); onSelectBot?.(bot);
    const pendingText = pendingSubmitRef.current; pendingSubmitRef.current = null;
    if (pendingText !== null && normalizedBot?.agentId) void handleSubmit(pendingText, { targetAgentId: normalizedBot.agentId });
  };
  const handleCapsuleSelectSession = (/** @type {any} */ agent) => {
    dispatchUi({ type: 'SELECT_SESSION_TARGET' }); onSelectSession?.(agent);
    const pendingText = pendingSubmitRef.current; pendingSubmitRef.current = null;
    if (pendingText !== null) void handleSubmit(pendingText, { targetAgentId: agent?.agentId ?? null });
  };
  const handleCapsuleConfirmLaunch = onConfirmLaunch ? async (/** @type {any} */ cfg) => {
    const pendingText = pendingSubmitRef.current;
    const res = await onConfirmLaunch(cfg);
    if (res?.ok) dispatchUi({ type: 'CONFIRM_LAUNCH_SUCCEEDED', clearPendingSubmit: pendingText !== null });
    if (res?.ok && pendingText !== null) { pendingSubmitRef.current = null; void handleSubmit(pendingText, { targetAgentId: res.agentId ?? res.agent?.agentId ?? res.session?.agentId ?? null }); }
    return res;
  } : null;

  const handleChangeComposerText = useCallback((/** @type {string} */ nextValue) => {
    setText(nextValue); latestFreeDraftTextRef.current = nextValue;
    if (ui.submitError) setSubmitError(null);
    if (isHoverPreviewDraft) onLockFreeDraft?.();
    if (isCommentDraft) onChangeDraftText?.(nextValue);
    if (isParkedPinDraft && state.anchor?.draftId) onChangeFreeDraftText?.(state.anchor.draftId, nextValue);
  }, [isCommentDraft, isHoverPreviewDraft, isParkedPinDraft, state.anchor?.draftId, ui.submitError, onChangeDraftText, onChangeFreeDraftText, onLockFreeDraft, setText, setSubmitError, latestFreeDraftTextRef]);

  const handleChangeCardFollowUpText = useCallback((/** @type {string} */ nextValue) => {
    latestFreeDraftTextRef.current = nextValue;
    if (ui.submitError) setSubmitError(null);
    if (isParkedPinDraft && state.anchor?.draftId) onChangeFreeDraftText?.(state.anchor.draftId, nextValue);
  }, [isParkedPinDraft, state.anchor?.draftId, ui.submitError, onChangeFreeDraftText, setSubmitError, latestFreeDraftTextRef]);

  const handleDismiss = useCallback((opts = /** @type {any} */ (null)) => {
    let pausedText = null;
    if (isVoiceRecording) pausedText = voice?.pauseForManualEdit?.()?.text ?? null;
    else if (voice?.hasActiveInlineCapture?.()) { voice.cancelInlineCapture?.(); voice.resetLiveDraft?.(); }
    const latestText = typeof pausedText === 'string' && pausedText ? (latestFreeDraftTextRef.current = pausedText) : ui.text;
    if (isCommentDraft) onDismissCommentDraft?.(latestText);
    if (isParkedPinDraft && state.anchor?.draftId && !String(isCard ? latestFreeDraftTextRef.current : latestText).trim() && !hasPendingStylesToSend) void onDeleteDraftPin?.({ anchor: state.anchor, pinId: state.focusPinId, autoReclaimEmpty: true });
    const hideSceneEntry = Boolean(isSceneEntryAnchor && state.anchor?.preferSceneNavDock);
    if (hideSceneEntry) onDismissSceneEntry?.();
    if (isExpandIntent) onDismissExpandIntent?.();
    if (opts?.fromOutside && !isCommentDraft) onOutsideDismiss?.();
    submenuOpenRef.current = false; slashOpenRef.current = false;
    dispatchUi({ type: 'RESET_ON_DISMISS' });
    dispatch({ type: 'DISMISS', hideCompletely: Boolean(opts?.hideCompletely || isCommentDraft || hideSceneEntry || isExpandIntent), forceHideAll: Boolean(opts?.forceHideAll) });
  }, [isVoiceRecording, voice, isCommentDraft, isExpandIntent, isParkedPinDraft, isCard, state.anchor, state.focusPinId, hasPendingStylesToSend, isSceneEntryAnchor, onDismissCommentDraft, onDeleteDraftPin, onDismissSceneEntry, onDismissExpandIntent, onOutsideDismiss, ui.text, dispatch, dispatchUi, submenuOpenRef, slashOpenRef, latestFreeDraftTextRef]);

  const hasParkedDraftContent = Boolean(String(isCard ? (latestFreeDraftTextRef.current || state.anchor?.draftText || '') : ui.text).trim());
  const canDeleteCurrentDraft = Boolean(onDeleteDraftPin && isPinAnchor && (isParkedPinDraft ? hasParkedDraftContent : (state.anchor?.isUnsentDraft || (focusPin?.lifecycle === PIN_LIFECYCLES.DRAFT && !focusPin?.hasDeliveryError))));
  const runPinResetAction = (/** @type {() => Promise<any>} */ runner, { clearText = false } = {}) => async () => {
    if (ui.submitting) return false;
    dispatchUi({ type: 'SET_FIELD', key: 'submitting', value: true });
    try {
      const ok = await runner();
      if (ok !== false) { if (clearText) latestFreeDraftTextRef.current = ''; submenuOpenRef.current = false; dispatchUi({ type: 'RESET_ON_DISMISS' }); dispatch({ type: 'DISMISS', hideCompletely: !isPinPopover }); }
      return ok;
    } finally { dispatchUi({ type: 'SET_FIELD', key: 'submitting', value: false }); }
  };
  const handleDeleteDraft = canDeleteCurrentDraft ? runPinResetAction(() => onDeleteDraftPin({ anchor: state.anchor, pinId: state.focusPinId ?? null }), { clearText: true }) : null;
  const handleUndoStyles = onUndoPendingStyles && (hasPendingStylesToSend || state.styleSummary || state.styleDiffs?.length) ? runPinResetAction(() => onUndoPendingStyles({ itemIds: state.pendingStyleItemIds ?? EMPTY, pinId: state.focusPinId ?? null, anchor: state.anchor })) : null;
  const handleExpandToCard = isPinPopover ? () => {
    if (onExpandPinToSessionCard) { onExpandPinToSessionCard({ currentDraftText: ui.text, side: activeSide }); return; }
    dispatch({ type: 'OPEN_SESSION_CARD', anchor: isParkedPinDraft ? { ...state.anchor, draftText: ui.text } : state.anchor, pinId: state.focusPinId, turnId: state.focusTurnId, locked: true, side: activeSide });
  } : null;

  return {
    handleToggleSkill, handleToggleMcp, handleAddCapabilityItem, handleSlashOpenChange, handleAgentPickerOpenChange,
    handleAgentPickerViewChange, handleLaunchSelectionChange, handleCardDirtyChange, handleTogglePromptVoice, handleSubmit,
    handleCapsuleSelectBot, handleCapsuleSelectSession, handleCapsuleConfirmLaunch, handleChangeComposerText,
    handleChangeCardFollowUpText, handleDismiss, handleDeleteDraft, handleUndoStyles, handleExpandToCard,
  };
}
