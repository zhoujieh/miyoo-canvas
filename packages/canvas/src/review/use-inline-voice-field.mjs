// @ts-check
import { useCallback, useEffect, useMemo, useRef } from 'react';
import { shouldAutoPauseOnKeyDown } from './voice-companion-model.mjs';

/**
 * 判断语音会话 captureId 是否归属于指定输入框前缀。
 * @param {unknown} captureId
 * @param {string} prefix
 */
export function matchesVoiceCapture(captureId, prefix) {
  if (!prefix) return Boolean(captureId);
  if (typeof captureId !== 'string' || !captureId) return false;
  return captureId.startsWith(prefix);
}

/**
 * 计算单个输入框的内联语音归属与双色展示视图（严格按 captureId 隔离多框并发挂载）。
 * @param {{ voice?: any, captureIdPrefix?: string, text?: string, legacyVoicePhase?: string }} params
 */
export function resolveInlineVoiceFieldState({
  voice = null,
  captureIdPrefix = '',
  text = '',
  legacyVoicePhase = 'idle',
} = {}) {
  const isInlineVoice = Boolean(voice?.inlineVoiceEnabled);
  const statePhase = voice?.state?.phase ?? 'idle';
  const rawLiveCaptureId = voice?.live?.captureId ?? null;
  const rawStateCaptureId = voice?.state?.captureId ?? voice?.state?.id ?? null;
  const activeCaptureId = rawLiveCaptureId || rawStateCaptureId || null;
  const hasExplicitId = Boolean(activeCaptureId);
  const isStrictOwner = Boolean(
    captureIdPrefix
      ? (hasExplicitId && matchesVoiceCapture(activeCaptureId, captureIdPrefix))
      : true,
  );
  // 兼容旧单测 Mock（未填 captureId 但显式传了 promptVoicePhase='recording'）
  const isLegacyMockOwner = Boolean(
    !hasExplicitId
      && (legacyVoicePhase === 'recording' || (!captureIdPrefix && voice?.live?.isListening)),
  );
  const isMyVoiceSession = Boolean(isStrictOwner || isLegacyMockOwner);
  const liveBackend = voice?.live?.backend;
  const isInlineStreaming = liveBackend !== 'idle';
  const inlineStatus = isStrictOwner ? (voice?.live?.inlineStatus ?? (voice?.live?.isListening ? 'recording' : 'idle')) : 'idle';
  const isMyLiveListening = Boolean(
    isInlineVoice
      && isMyVoiceSession
      && (voice?.live?.isListening || inlineStatus === 'recording' || (statePhase === 'recording' && isInlineStreaming)),
  );
  const isFinalizingAsr = Boolean(isInlineVoice && isStrictOwner && (inlineStatus === 'finalizing_asr' || voice?.live?.isFinalizingAsr));
  const isPolishing = Boolean(isInlineVoice && isStrictOwner && (inlineStatus === 'polishing' || voice?.live?.isPolishing));
  const isReady = Boolean(isInlineVoice && isStrictOwner && inlineStatus === 'ready');
  const isLegacyRecording = Boolean(isMyVoiceSession && statePhase === 'recording' && !isMyLiveListening);
  const hasDraft = Boolean(isMyLiveListening && voice?.live?.hasDraft);
  const hasContent = Boolean(
    isMyVoiceSession && (isMyLiveListening ? voice?.live?.hasContent : Boolean(String(text ?? '').trim())),
  );
  const displayText = hasDraft && typeof voice?.live?.combinedText === 'string'
    ? voice.live.combinedText
    : text;
  const voicePhase = isMyVoiceSession ? (statePhase !== 'idle' ? statePhase : legacyVoicePhase) : 'idle';
  const undoSnapshot = isStrictOwner ? (voice?.live?.undoSnapshot ?? null) : null;
  const redoSnapshot = isStrictOwner ? (voice?.live?.redoSnapshot ?? null) : null;
  const canUndoPolish = Boolean(
    isInlineVoice && isStrictOwner && undoSnapshot?.rawText && String(text) === String(undoSnapshot.polishedText),
  );
  const canRedoPolish = Boolean(
    isInlineVoice && isStrictOwner && redoSnapshot?.polishedText && String(text) === String(redoSnapshot.rawText),
  );
  const canRetry = Boolean(isInlineVoice && isStrictOwner && voice?.live?.canRetry);

  return {
    isInlineVoice,
    isStrictOwner,
    isMyVoiceSession,
    inlineStatus,
    isListening: isMyLiveListening,
    isFinalizingAsr,
    isPolishing,
    isReady,
    isLegacyRecording,
    hasDraft,
    hasContent,
    voicePhase,
    finalText: isMyLiveListening ? (voice?.live?.finalText ?? text) : text,
    activeClause: isMyLiveListening ? (voice?.live?.activeClause ?? '') : '',
    insertOffset: isMyVoiceSession ? (voice?.live?.insertOffset ?? null) : null,
    displayText,
    undoSnapshot,
    canUndoPolish,
    canRedoPolish,
    canRetry,
  };
}

/**
 * 统一构造录音期防覆盖 + IME 保护 + `Cmd/Ctrl+Z` 单步还原原话回调。
 * @param {{ voice: any, field: ReturnType<typeof resolveInlineVoiceFieldState>, onChangeText?: ((next: string) => void) | null, onManualPause?: ((paused: any) => void) | null }} params
 */
export function createInlineVoiceEditorHandlers({ voice, field, onChangeText = null, onManualPause = null }) {
  const pauseFromElement = (/** @type {any} */ el, /** @type {string} */ fallback = field.displayText) => {
    const val = typeof el?.value === 'string' ? el.value : fallback;
    const caret = Number.isInteger(el?.selectionStart) ? el.selectionStart : null;
    const paused = voice?.pauseForManualEdit?.(val, caret);
    onManualPause?.(paused);
    if (typeof paused?.text === 'string' && paused.text !== val) onChangeText?.(paused.text);
    return paused;
  };
  return {
    pauseFromElement,
    onPointerDown: (/** @type {any} */ event) => {
      if (field.isListening && String(field.displayText).trim()) pauseFromElement(event?.currentTarget);
    },
    onPaste: (/** @type {any} */ event) => {
      if (field.isListening) pauseFromElement(event?.currentTarget);
    },
    onCut: (/** @type {any} */ event) => {
      if (field.isListening) pauseFromElement(event?.currentTarget);
    },
    onCompositionStart: (/** @type {any} */ event) => {
      voice?.setImeComposing?.(true);
      if (field.isListening) pauseFromElement(event?.currentTarget);
    },
    onCompositionEnd: () => {
      voice?.setImeComposing?.(false);
    },
    onKeyDown: (/** @type {any} */ event) => {
      if (event && !event.defaultPrevented && (event.metaKey || event.ctrlKey) && !event.altKey) {
        const lower = String(event.key ?? '').toLowerCase();
        if (lower === 'z') {
          if (!event.shiftKey && field.canUndoPolish && typeof voice?.undoPolish === 'function') {
            const res = voice.undoPolish();
            if (res?.changed) {
              event.preventDefault?.();
              onChangeText?.(res.text);
              return;
            }
          } else if (event.shiftKey && field.canRedoPolish && typeof voice?.redoPolish === 'function') {
            const res = voice.redoPolish();
            if (res?.changed) {
              event.preventDefault?.();
              onChangeText?.(res.text);
              return;
            }
          }
        }
      }
      if (field.isListening && shouldAutoPauseOnKeyDown(event)) pauseFromElement(event?.currentTarget);
    },
    onChange: (/** @type {any} */ eventOrVal) => {
      const isEvent = eventOrVal && typeof eventOrVal === 'object' && 'target' in eventOrVal;
      const nextVal = isEvent ? String(eventOrVal.target?.value ?? '') : String(eventOrVal ?? '');
      const nextCaret = isEvent && Number.isInteger(eventOrVal.target?.selectionStart)
        ? eventOrVal.target.selectionStart
        : nextVal.length;
      if (field.isListening) {
        const paused = voice?.pauseForManualEdit?.(nextVal, nextCaret);
        onManualPause?.(paused);
      } else if (field.isStrictOwner && voice?.live?.captureId) {
        if (typeof voice?.syncManualEdit === 'function') voice.syncManualEdit(nextVal, nextCaret);
        else voice?.pauseForManualEdit?.(nextVal, nextCaret);
      } else {
        voice?.setInsertOffset?.(nextCaret);
      }
      onChangeText?.(nextVal);
      return { nextVal, nextCaret };
    },
    onSelect: (/** @type {any} */ event) => {
      if (!field.isListening) voice?.setInsertOffset?.(event?.currentTarget?.selectionStart ?? null);
    },
  };
}

/**
 * 全站 6 个语音入口共用的内联实时听写绑定 Hook：
 * - 严格按 `captureIdPrefix` 隔离多输入框并发挂载，并注册跨框后台接力写回槽；
 * - 在 `isStrictOwner && (isListening || isFinalizingAsr || isPolishing || isReady)` 全周期持续把 `live.finalText` 回写受控 `onChangeText`，彻底消除停录丢回包；
 * - 提供统一的 `toggleVoice`、`finalizeBeforeSubmit`、`undoPolish`、`retryLastCapture` 与 `editorHandlers`。
 * @param {any} opts
 */
export function useInlineVoiceField({
  voice = null,
  captureIdPrefix = '',
  targetKind = 'prompt',
  replyNoteId = null,
  anchor = null,
  sceneTabId = null,
  text = '',
  onChangeText = null,
  legacyVoicePhase = 'idle',
} = {}) {
  const field = useMemo(
    () => resolveInlineVoiceFieldState({ voice, captureIdPrefix, text, legacyVoicePhase }),
    [voice, captureIdPrefix, text, legacyVoicePhase],
  );
  const textRef = useRef(text);
  textRef.current = text;
  const onChangeRef = useRef(onChangeText);
  onChangeRef.current = onChangeText;
  const lastLiveFinalRef = useRef(/** @type {string | null} */ (null));

  // 注册跨框切换后台封口写回槽（框 A 录音时切到框 B，A 的 Pass-2 结果仍可无缝写回 A）
  useEffect(() => {
    if (!captureIdPrefix || typeof voice?.registerFieldSink !== 'function') return undefined;
    return voice.registerFieldSink(captureIdPrefix, (/** @type {string} */ nextText) => {
      if (typeof nextText !== 'string' || nextText === textRef.current) return;
      lastLiveFinalRef.current = nextText;
      onChangeRef.current?.(nextText);
    });
  }, [voice, captureIdPrefix]);

  const liveFinalText = voice?.live?.finalText;
  const liveHasDraft = Boolean(voice?.live?.hasDraft);
  const shouldSyncFinalText = Boolean(
    field.isInlineVoice
      && field.isStrictOwner
      && !liveHasDraft
      && (field.isListening || field.isFinalizingAsr || field.isPolishing || field.isReady),
  );
  useEffect(() => {
    if (!shouldSyncFinalText) return;
    if (typeof liveFinalText !== 'string') return;
    if (liveFinalText === textRef.current || liveFinalText === lastLiveFinalRef.current) return;
    lastLiveFinalRef.current = liveFinalText;
    onChangeRef.current?.(liveFinalText);
  }, [shouldSyncFinalText, liveFinalText]);

  const toggleVoice = useCallback((/** @type {any} */ opts = null) => {
    if (!voice) return;
    if ((field.isListening || field.isLegacyRecording) && !opts?.forceStart) {
      if (field.isListening && field.isInlineVoice) {
        const paused = voice.pauseForManualEdit?.();
        if (typeof paused?.text === 'string') {
          lastLiveFinalRef.current = paused.text;
          if (paused.text !== textRef.current) onChangeRef.current?.(paused.text);
        }
      } else {
        void voice.stopAndSummarize?.();
      }
      return;
    }
    if (field.isListening || field.isLegacyRecording) return;
    const seedText = typeof textRef.current === 'string' ? textRef.current : '';
    const seedOffset = field.isMyVoiceSession && Number.isInteger(voice?.live?.insertOffset)
      ? voice.live.insertOffset
      : seedText.length;
    lastLiveFinalRef.current = seedText;
    const captureId = `${captureIdPrefix}${Date.now()}`;
    void voice.startCaptureSession?.({
      id: opts?.id ?? captureId,
      captureId,
      targetKind,
      replyNoteId,
      anchor,
      sceneTabId,
      draftText: seedText,
      insertOffset: seedOffset,
      inlineMode: field.isInlineVoice,
    });
  }, [voice, field.isListening, field.isLegacyRecording, field.isInlineVoice, field.isMyVoiceSession, captureIdPrefix, targetKind, replyNoteId, anchor, sceneTabId]);

  const finalizeBeforeSubmit = useCallback(async (/** @type {any} */ rawText = undefined) => {
    const fallback = typeof rawText === 'string' ? rawText : field.displayText;
    let resolved = String(fallback ?? '').trim();
    const needsFinalize = Boolean(
      field.isInlineVoice && (
        field.isListening
        || field.isFinalizingAsr
        || field.isPolishing
        || (field.isStrictOwner && voice?.live?.hasContent)
      ),
    );
    if (needsFinalize) {
      const fin = await voice?.finalizeForSend?.(fallback);
      if (typeof fin?.text === 'string') resolved = fin.text.trim();
    }
    return resolved;
  }, [voice, field.isInlineVoice, field.isListening, field.isFinalizingAsr, field.isPolishing, field.isStrictOwner, field.displayText]);

  const undoPolish = useCallback(() => {
    const res = voice?.undoPolish?.();
    if (res?.changed && typeof res.text === 'string') {
      lastLiveFinalRef.current = res.text;
      onChangeRef.current?.(res.text);
    }
    return res;
  }, [voice]);

  const retryLastCapture = useCallback(() => voice?.retryLastCapture?.(), [voice]);

  const editorHandlers = useMemo(() => createInlineVoiceEditorHandlers({
    voice,
    field,
    onChangeText: (/** @type {string} */ next) => {
      lastLiveFinalRef.current = next;
      onChangeRef.current?.(next);
    },
    onManualPause: (/** @type {any} */ paused) => {
      if (typeof paused?.text === 'string') lastLiveFinalRef.current = paused.text;
    },
  }), [voice, field]);

  return {
    ...field,
    toggleVoice,
    finalizeBeforeSubmit,
    undoPolish,
    retryLastCapture,
    editorHandlers,
  };
}

/**
 * 随行入口（composer/followup/comment-draft）统一切换语音并回写保稿文本。
 * @param {any} params
 */
export function toggleCompanionPromptVoice({
  voice,
  target = 'composer',
  captureIdPrefix = '',
  targetKind = 'prompt',
  id = null,
  anchor = null,
  sceneId,
  currentText,
  opts = null,
  onApplyText = null,
}) {
  if (!voice) return;
  const prefix = captureIdPrefix || `companion:${target}:`;
  const activeCaptureId = voice.live?.captureId ?? voice.state?.captureId ?? voice.state?.id ?? null;
  const isMyRecording = voice.state?.phase === 'recording'
    && voice.state?.targetKind === targetKind
    && (activeCaptureId ? matchesVoiceCapture(activeCaptureId, prefix) : true);
  const isInlineActive = Boolean(voice.inlineVoiceEnabled && voice.live?.backend !== 'idle');
  if (isMyRecording && !opts?.forceStart) {
    if (isInlineActive) {
      const paused = voice.pauseForManualEdit?.();
      if (typeof paused?.text === 'string') onApplyText?.(paused.text);
    } else void voice.stopAndSummarize?.();
    return;
  }
  if (isMyRecording) return;
  const seedText = String(currentText ?? '');
  const seedOffset = activeCaptureId && matchesVoiceCapture(activeCaptureId, prefix) && Number.isInteger(voice.live?.insertOffset)
    ? voice.live.insertOffset
    : seedText.length;
  const nextCaptureId = `${prefix}${Date.now()}`;
  void voice.startCaptureSession?.({
    id: id ?? nextCaptureId,
    captureId: nextCaptureId,
    targetKind,
    anchor,
    sceneTabId: sceneId,
    draftText: seedText,
    insertOffset: seedOffset,
    inlineMode: Boolean(voice.inlineVoiceEnabled),
  });
}

/**
 * 判断随行入口（composer/followup/comment-draft）提交前是否应冲刷语音尾句。
 * @param {any} voice
 * @param {string} prefix
 * @param {boolean} isVoiceRecording
 */
export function shouldFinalizeCompanionVoice(voice, prefix, isVoiceRecording) {
  if (!voice?.inlineVoiceEnabled) return false;
  const activeCaptureId = voice.live?.captureId ?? voice.state?.captureId ?? voice.state?.id ?? null;
  const matchesPrefix = matchesVoiceCapture(activeCaptureId, prefix);
  const isOwner = matchesPrefix || (!activeCaptureId && isVoiceRecording);
  const inlineBusy = Boolean(
    voice.live?.inlineStatus === 'recording'
    || voice.live?.inlineStatus === 'finalizing_asr'
    || voice.live?.inlineStatus === 'polishing',
  );
  return Boolean(isOwner && ((isVoiceRecording && voice.live?.backend !== 'idle') || (matchesPrefix && (inlineBusy || voice.live?.hasContent))));
}
