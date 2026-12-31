// @ts-check
import { useCallback, useEffect, useMemo, useReducer, useRef } from 'react';
import { COMPANION_STATES, isCompanionDirtyLocked } from './companion-entry-model.mjs';
import { createCompanionSurfaceUiState, reduceCompanionSurfaceUi } from './companion-entry-reducer.mjs';
import { matchesVoiceCapture, useInlineVoiceField } from './companion-entry-views';
import { SLASH_ITEM_KINDS } from './slash-command-model.mjs';

/** @param {any} params */
function deriveVoiceCaptureFlags({ voice, isCommentDraft, activeDraftId }) {
  const composerCaptureIdPrefix = isCommentDraft && activeDraftId ? `comment:new:${activeDraftId}:` : 'companion:composer:';
  const activeVoiceCaptureId = voice?.live?.captureId ?? voice?.state?.captureId ?? voice?.state?.id ?? null;
  const isMyCommentDraftVoice = Boolean(
    isCommentDraft && activeDraftId && voice?.state?.targetKind === 'new' && matchesVoiceCapture(activeVoiceCaptureId, composerCaptureIdPrefix),
  );
  const isPromptVoice = voice?.state?.targetKind === 'prompt';
  const promptVoicePhase = (isPromptVoice || isMyCommentDraftVoice) ? (voice?.state?.phase ?? 'idle') : 'idle';
  const isVoiceRecording = Boolean(voice?.state?.phase === 'recording' && (isPromptVoice || isMyCommentDraftVoice));
  const voiceReady = Boolean(voice?.commentDefaultInput === 'voice' && voice?.availability?.visible);
  return { composerCaptureIdPrefix, promptVoicePhase, isVoiceRecording, voiceReady };
}

/** @param {any} params */
function syncDraftRefs({ draftMetaRef, activeDraftId, resolvedInitialDraftText, latestFreeDraftTextRef, dispatchUi, isParkedPinDraft, state }) {
  if (draftMetaRef.current.prevDraftId !== activeDraftId) {
    draftMetaRef.current.prevDraftId = activeDraftId;
    latestFreeDraftTextRef.current = resolvedInitialDraftText;
    dispatchUi({ type: 'SYNC_DRAFT_ID', initialDraftText: resolvedInitialDraftText });
  }
  if (
    isParkedPinDraft
    && draftMetaRef.current.prevDraftId === activeDraftId
    && state.phase === COMPANION_STATES.SESSION_CARD
    && latestFreeDraftTextRef.current === ''
    && state.anchor?.draftText
  ) {
    latestFreeDraftTextRef.current = String(state.anchor.draftText);
  }
}

/**
 * 管理随行 AI 浮层的本地草稿状态、语音转写合并、隐藏重置及脏态锁同步。
 * @param {any} params
 */
export function useCompanionEntryDraft({
  state,
  dispatch,
  sceneId,
  voice,
  promptVoiceResult,
  activeDraftId,
  resolvedInitialDraftText,
  isCommentDraft,
  isParkedPinDraft,
  isPinPopover,
  isPinDraftComposer,
  isCard,
  pendingAskCount,
  submenuOpenRef,
  slashOpenRef,
  onChangeDraftText,
  onChangeFreeDraftText,
}) {
  const [ui, dispatchUi] = useReducer(
    reduceCompanionSurfaceUi,
    resolvedInitialDraftText,
    draft => createCompanionSurfaceUiState({ initialDraftText: draft }),
  );
  const setText = useCallback(
    (/** @type {any} */ value) => dispatchUi(typeof value === 'function' ? { type: 'SET_TEXT', updater: value } : { type: 'SET_TEXT', value }),
    [],
  );
  const setSubmitError = useCallback((/** @type {any} */ err) => dispatchUi({ type: 'SET_FIELD', key: 'submitError', value: err }), []);
  const setCapsuleInputFocused = useCallback((/** @type {boolean} */ value) => dispatchUi({ type: 'SET_FIELD', key: 'capsuleInputFocused', value }), []);

  const dirtyLockedRef = useRef(isCompanionDirtyLocked(state.dirty));
  dirtyLockedRef.current = isCompanionDirtyLocked(state.dirty);
  const lastFailedSubmitRef = useRef(/** @type {any} */ (null));
  const pendingSubmitRef = useRef(/** @type {string | null} */ (null));
  const latestFreeDraftTextRef = useRef(resolvedInitialDraftText);
  const draftMetaRef = useRef({ prevDraftId: activeDraftId, lastVoiceNonce: 0 });

  syncDraftRefs({ draftMetaRef, activeDraftId, resolvedInitialDraftText, latestFreeDraftTextRef, dispatchUi, isParkedPinDraft, state });
  const { composerCaptureIdPrefix, promptVoicePhase, isVoiceRecording, voiceReady } = deriveVoiceCaptureFlags({ voice, isCommentDraft, activeDraftId });

  const syncComposerVoiceText = useCallback((/** @type {string} */ synced) => {
    setText(synced);
    latestFreeDraftTextRef.current = synced;
    if (isCommentDraft) onChangeDraftText?.(synced);
    if (isParkedPinDraft && state.anchor?.draftId) onChangeFreeDraftText?.(state.anchor.draftId, synced);
  }, [isCommentDraft, isParkedPinDraft, state.anchor?.draftId, onChangeDraftText, onChangeFreeDraftText, setText]);

  const composerVoice = useInlineVoiceField({
    voice,
    captureIdPrefix: composerCaptureIdPrefix,
    targetKind: isCommentDraft ? 'new' : 'prompt',
    anchor: isCommentDraft ? state.anchor : null,
    sceneTabId: sceneId,
    text: ui.text,
    onChangeText: syncComposerVoiceText,
    legacyVoicePhase: promptVoicePhase,
  });

  useEffect(() => {
    if (
      !promptVoiceResult
      || promptVoiceResult.target !== 'composer'
      || !promptVoiceResult.nonce
      || promptVoiceResult.nonce === draftMetaRef.current.lastVoiceNonce
      || (promptVoiceResult.captureId && !matchesVoiceCapture(promptVoiceResult.captureId, composerCaptureIdPrefix))
    ) return;
    draftMetaRef.current.lastVoiceNonce = promptVoiceResult.nonce;
    const incoming = String(promptVoiceResult.text ?? '').trim();
    if (!incoming) return;
    setText((/** @type {string} */ prev) => {
      const merged = prev.trim() ? `${prev.trim()} ${incoming}` : incoming;
      latestFreeDraftTextRef.current = merged;
      if (isCommentDraft) onChangeDraftText?.(merged);
      if (isParkedPinDraft && state.anchor?.draftId) onChangeFreeDraftText?.(state.anchor.draftId, merged);
      return merged;
    });
  }, [promptVoiceResult, composerCaptureIdPrefix, isCommentDraft, isParkedPinDraft, state.anchor?.draftId, onChangeDraftText, onChangeFreeDraftText, setText]);

  useEffect(() => {
    if (state.phase === COMPANION_STATES.PILL || state.phase === COMPANION_STATES.HIDDEN) {
      slashOpenRef.current = false;
      if (submenuOpenRef.current) submenuOpenRef.current = false;
      const shouldReset = state.phase === COMPANION_STATES.HIDDEN && !state.gestureSuppressed;
      dispatchUi({ type: 'RESET_ON_HIDDEN', clearText: shouldReset && !activeDraftId, resetVisuals: shouldReset });
    }
  }, [state.phase, state.gestureSuppressed, activeDraftId, slashOpenRef, submenuOpenRef]);

  const isUnlockedPinHover = Boolean(isPinPopover && !state.pinLocked);
  const anySubmenuOpen = Boolean(ui.submenuOpen || ui.agentPickerOpen);
  const hasUserEditedText = isUnlockedPinHover && isPinDraftComposer ? ui.text !== resolvedInitialDraftText : Boolean(ui.text.trim());
  const hasPendingAskLock = (!isPinPopover || isCard) && pendingAskCount > 0;
  const isVoiceBusy = Boolean(isVoiceRecording || composerVoice.isFinalizingAsr || composerVoice.isPolishing);
  const nextCapsuleDirtyLocked = Boolean(ui.capsuleInputFocused || hasUserEditedText || ui.composing || isVoiceBusy || anySubmenuOpen || hasPendingAskLock);

  useEffect(() => {
    if (
      isCard
      || (nextCapsuleDirtyLocked === dirtyLockedRef.current && state.phase !== COMPANION_STATES.HOVER_LEAVING)
      || (!nextCapsuleDirtyLocked && !dirtyLockedRef.current)
    ) return;
    dirtyLockedRef.current = nextCapsuleDirtyLocked;
    dispatch({
      type: 'SET_DIRTY',
      patch: {
        hasInputFocus: ui.capsuleInputFocused,
        hasText: hasUserEditedText,
        isComposing: ui.composing,
        isRecording: isVoiceBusy,
        hasOpenSubmenu: anySubmenuOpen,
        hasPendingAskUser: hasPendingAskLock,
      },
    });
  }, [isCard, state.phase, nextCapsuleDirtyLocked, ui.capsuleInputFocused, hasUserEditedText, ui.composing, isVoiceBusy, anySubmenuOpen, hasPendingAskLock, dispatch]);

  const selectedSlashIds = useMemo(
    () => new Set([...ui.selectedSkills.map((/** @type {string} */ id) => `${SLASH_ITEM_KINDS.SKILL}:${id}`), ...ui.selectedMcps.map((/** @type {string} */ id) => `${SLASH_ITEM_KINDS.MCP}:${id}`)]),
    [ui.selectedSkills, ui.selectedMcps],
  );

  return {
    ui,
    dispatchUi,
    setText,
    setSubmitError,
    setCapsuleInputFocused,
    dirtyLockedRef,
    lastFailedSubmitRef,
    pendingSubmitRef,
    latestFreeDraftTextRef,
    composerCaptureIdPrefix,
    promptVoicePhase,
    isVoiceRecording,
    voiceReady,
    composerVoice,
    isUnlockedPinHover,
    anySubmenuOpen,
    selectedSlashIds,
  };
}
