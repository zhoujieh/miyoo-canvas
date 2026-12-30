// @ts-check
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { VOICE_WAVE_BARS } from './voice-audio.mjs';
import {
  createVoiceRuntimeCoordinator,
  extractLockedSegmentOnManualEdit,
  insertTextAtOffset,
  splitTextForInlineRender,
} from './voice-companion-model.mjs';
import { extractVoiceHotwords } from './voice-hotwords.mjs';
import {
  INITIAL_LIVE_VOICE,
  UNDO_BADGE_AUTO_FADE_MS,
  computeLiveVoiceView,
  createInlinePauseController,
  createVoiceTelemetryStore,
  executeInlineFinalizeForSend,
  executeInlinePromptCaptureStart,
  launchGracefulStopFinalize,
} from './voice-inline-session-helpers.mjs';

export { INITIAL_LIVE_VOICE };

/**
 * 随行语音「音字同框」流式会话控制器（统一 5 态状态机 `idle -> recording -> finalizing_asr -> polishing -> ready`）
 */
export function useVoiceInlineSession(/** @type {any} */ {
  serverMode = 'local', currentSceneTabId = null, browserDictationSupported = false, stateRef, dispatch,
  setLevels, idleLevels, onFallbackRef, statusRef, telemetryStore: externalTelemetryStore = null,
}) {
  const [telemetryStore] = useState(() => externalTelemetryStore ?? createVoiceTelemetryStore(idleLevels));
  const liveRef = useRef(/** @type {any} */ (INITIAL_LIVE_VOICE));
  const setLive = useCallback((/** @type {any} */ updater) => {
    const prev = liveRef.current;
    const next = typeof updater === 'function' ? updater(prev) : updater;
    if (!next || Object.is(next, prev)) return prev;
    liveRef.current = next;
    telemetryStore.setState({ live: computeLiveVoiceView(next) });
    return next;
  }, [telemetryStore]);

  const ioRef = useRef(/** @type {any} */ ({ pcm: null, stream: null, dict: null, waveTimer: null, hotwords: null, lastClient: null, undoTimer: null }));
  const trackingRef = useRef(/** @type {any} */ ({
    segments: new Map(), manualVersion: 0, imeComposing: false, pendingApply: null,
    finalize: null, sinks: new Map(), captureEpoch: 0, starting: false, handoffAborts: new Set(),
  }));
  const runtimeRef = useRef(/** @type {any} */ (null));
  if (!runtimeRef.current) runtimeRef.current = createVoiceRuntimeCoordinator({ isPublicReview: serverMode === 'public-review' });

  const clearUndoFadeTimer = useCallback(() => { if (ioRef.current.undoTimer !== null) { clearTimeout(ioRef.current.undoTimer); ioRef.current.undoTimer = null; } }, []);
  const scheduleUndoAutoFade = useCallback((/** @type {string | null} */ captureId) => {
    clearUndoFadeTimer();
    ioRef.current.undoTimer = setTimeout(() => {
      ioRef.current.undoTimer = null;
      setLive((/** @type {any} */ prev) => (!prev.undoSnapshot || (captureId && prev.undoSnapshot.captureId !== captureId) ? prev : { ...prev, undoSnapshot: null }));
    }, UNDO_BADGE_AUTO_FADE_MS);
  }, [clearUndoFadeTimer, setLive]);
  const registerFieldSink = useCallback((/** @type {string} */ prefix, /** @type {(text: string, captureId: string) => void} */ cb) => {
    if (!prefix || typeof cb !== 'function') return () => {};
    trackingRef.current.sinks.set(prefix, cb);
    return () => { if (trackingRef.current.sinks.get(prefix) === cb) trackingRef.current.sinks.delete(prefix); };
  }, []);
  const notifyFieldSink = useCallback((/** @type {string | null} */ captureId, /** @type {string} */ text) => {
    if (!captureId) return;
    for (const [prefix, cb] of trackingRef.current.sinks.entries()) { if (captureId.startsWith(prefix)) { cb(text, captureId); return; } }
  }, []);
  const setHotwordsContextProvider = useCallback((/** @type {any} */ fn) => { ioRef.current.hotwords = typeof fn === 'function' ? fn : null; }, []);
  const getCurrentHotwords = useCallback(() => {
    try { return extractVoiceHotwords({ sceneTitle: currentSceneTabId || '', ...(ioRef.current.hotwords?.() || {}) }); }
    catch { return extractVoiceHotwords({}); }
  }, [currentSceneTabId]);
  const applyGuardedUpdate = useCallback((/** @type {() => void} */ updater) => {
    if (trackingRef.current.imeComposing) { trackingRef.current.pendingApply = updater; return; }
    updater();
  }, []);
  const setImeComposing = useCallback((/** @type {boolean} */ composing) => {
    trackingRef.current.imeComposing = Boolean(composing);
    if (!composing && trackingRef.current.pendingApply) { const fn = trackingRef.current.pendingApply; trackingRef.current.pendingApply = null; fn(); }
  }, []);

  const pausePolishRef = useRef(/** @type {any} */ (null));
  if (!pausePolishRef.current) {
    pausePolishRef.current = createInlinePauseController({ ioRef, liveRef, trackingRef, setLive, runtimeRef, getCurrentHotwords, applyGuardedUpdate });
  }

  const stopWaveTimer = useCallback(() => {
    if (ioRef.current.waveTimer) { clearInterval(ioRef.current.waveTimer); ioRef.current.waveTimer = null; }
  }, []);
  const startWaveTimer = useCallback(() => {
    stopWaveTimer();
    let step = 0;
    ioRef.current.waveTimer = setInterval(() => {
      step += 1;
      setLevels(Array.from({ length: VOICE_WAVE_BARS }, (_, i) => 0.22 + 0.16 * (0.5 + 0.5 * Math.sin(step * 0.45 + i * 0.7))));
    }, 160);
  }, [setLevels, stopWaveTimer]);

  const resetTracking = () => { trackingRef.current.segments.clear(); trackingRef.current.manualVersion += 1; trackingRef.current.pendingApply = null; };
  const invalidateEpoch = () => { trackingRef.current.captureEpoch += 1; trackingRef.current.starting = false; };

  const cancelInlineCapture = useCallback(() => {
    invalidateEpoch(); stopWaveTimer(); pausePolishRef.current?.invalidate(); resetTracking(); clearUndoFadeTimer();
    trackingRef.current.finalize?.abortPolish?.(); trackingRef.current.finalize = null;
    const { pcm, stream, dict } = ioRef.current;
    ioRef.current.pcm = null; ioRef.current.stream = null; ioRef.current.dict = null;
    if (pcm) pcm.cancel();
    if (stream) { if (ioRef.current.lastClient === stream) ioRef.current.lastClient = null; void stream.dispose?.(); }
    if (dict) dict.cancel();
    setLive((/** @type {any} */ prev) => (prev.inlineStatus === 'recording' ? { ...prev, inlineStatus: 'idle', backend: 'idle', activeClause: '', isFinalizingAsr: false, isPolishing: false } : prev));
  }, [clearUndoFadeTimer, setLive, stopWaveTimer]);

  const resetLiveDraft = useCallback(() => {
    invalidateEpoch(); pausePolishRef.current?.invalidate(); resetTracking(); clearUndoFadeTimer();
    trackingRef.current.finalize?.abortPolish?.(); trackingRef.current.finalize = null;
    setLive(INITIAL_LIVE_VOICE);
  }, [clearUndoFadeTimer, setLive]);

  const updatePartial = useCallback((/** @type {any} */ segmentPartialText) => {
    const delta = typeof segmentPartialText === 'string' ? segmentPartialText.trim() : '';
    setLive((/** @type {any} */ prev) => (prev.inlineStatus !== 'recording' || prev.activeClause === delta ? prev : { ...prev, activeClause: delta }));
    pausePolishRef.current?.schedule(delta);
  }, [setLive]);

  const pauseForManualEdit = useCallback((/** @type {any} */ nextText = null, /** @type {any} */ caretOffset = null, /** @type {any} */ cleanupLegacy = null, /** @type {{ statusNotice?: string }} */ opts = /** @type {any} */ (null)) => {
    invalidateEpoch();
    const curLive = liveRef.current;
    const split = splitTextForInlineRender(curLive.finalText, curLive.activeClause, curLive.insertOffset);
    const prevCombined = split.combinedText;
    const isManualEdit = typeof nextText === 'string' && nextText !== prevCombined;
    const resolvedText = typeof nextText === 'string' ? nextText : prevCombined;
    const isCleared = !resolvedText.trim();

    pausePolishRef.current?.invalidate();
    trackingRef.current.segments.clear();
    if (isManualEdit || isCleared) { trackingRef.current.manualVersion += 1; clearUndoFadeTimer(); }

    const { pcm, stream, dict } = ioRef.current;
    const hadActiveCapture = Boolean(pcm || stream || dict);
    if (hadActiveCapture) { stopWaveTimer(); ioRef.current.pcm = null; ioRef.current.stream = null; ioRef.current.dict = null; }
    if (stateRef.current.phase === 'recording') { cleanupLegacy?.(); setLevels(idleLevels); dispatch({ type: 'DISMISS' }); }
    if (opts?.statusNotice) statusRef.current?.(opts.statusNotice);

    const nextLocked = isCleared ? [] : (isManualEdit ? extractLockedSegmentOnManualEdit(prevCombined, resolvedText, curLive.lockedSegments) : curLive.lockedSegments);
    const nextOffset = isCleared ? 0 : (Number.isInteger(caretOffset) ? caretOffset : resolvedText.length);
    const nextStatus = hadActiveCapture && !isCleared ? 'finalizing_asr' : (isCleared ? 'idle' : 'ready');
    const nextLive = {
      ...curLive, inlineStatus: nextStatus, finalText: isCleared ? '' : resolvedText, activeClause: '',
      lockedSegments: nextLocked, insertOffset: nextOffset, backend: 'idle',
      isFinalizingAsr: nextStatus === 'finalizing_asr', isPolishing: false,
      undoSnapshot: (isManualEdit || isCleared) ? null : curLive.undoSnapshot,
      redoSnapshot: (isManualEdit || isCleared) ? null : curLive.redoSnapshot,
    };
    setLive(nextLive);

    if (hadActiveCapture) {
      if (isCleared) {
        if (pcm) pcm.cancel();
        if (stream) { if (ioRef.current.lastClient === stream) ioRef.current.lastClient = null; void stream.dispose?.(); }
        if (dict) dict.cancel();
      } else {
        const optimisticSpan = !isManualEdit && split.hasDraft ? { start: split.beforeText.length, end: split.beforeText.length + split.draftText.length, text: split.draftText } : null;
        const finalizeBox = { get current() { return trackingRef.current.finalize; }, set current(v) { trackingRef.current.finalize = v; } };
        launchGracefulStopFinalize(
          { liveRef, trackingRef, finalizeRef: finalizeBox, runtimeRef, serverMode, setLive, applyGuardedUpdate, scheduleUndoAutoFade },
          { pcm, stream, dict, captureId: curLive.captureId, startVersion: trackingRef.current.manualVersion, resolvedText, optimisticSpan, insertOffset: curLive.insertOffset, hotwords: getCurrentHotwords() },
        );
      }
    }
    return { text: nextLive.finalText, lockedSegments: nextLocked, insertOffset: nextOffset };
  }, [applyGuardedUpdate, clearUndoFadeTimer, dispatch, getCurrentHotwords, idleLevels, scheduleUndoAutoFade, serverMode, setLevels, setLive, stateRef, statusRef, stopWaveTimer]);

  const startInlinePromptCapture = useCallback((/** @type {any} */ req) => executeInlinePromptCaptureStart({
    ioRef, liveRef, trackingRef, runtimeRef, pausePolishRef, stateRef, serverMode, browserDictationSupported,
    getCurrentHotwords, notifyFieldSink, clearUndoFadeTimer, resetTracking, stopWaveTimer, startWaveTimer,
    setLive, setLevels, updatePartial, pauseForManualEdit, cancelInlineCapture, dispatch, onFallbackRef, statusRef,
  }, req), [browserDictationSupported, cancelInlineCapture, clearUndoFadeTimer, dispatch, getCurrentHotwords, notifyFieldSink, onFallbackRef, pauseForManualEdit, serverMode, setLevels, setLive, startWaveTimer, stateRef, statusRef, stopWaveTimer, updatePartial]);

  const stopInlineCaptureAndCommit = useCallback(async (/** @type {any} */ _s, /** @type {{ reason?: string }} */ opts = /** @type {any} */ (null)) => {
    if (!ioRef.current.pcm && !ioRef.current.stream && !ioRef.current.dict) return false;
    pauseForManualEdit(null, null, null, { statusNotice: opts?.reason === 'max-duration' ? '已达 5 分钟录音上限，已保留当前文稿' : undefined });
    return true;
  }, [pauseForManualEdit]);

  const syncManualEdit = useCallback((/** @type {any} */ nextText, /** @type {any} */ caretOffset = null) => {
    const curLive = liveRef.current;
    const resolvedText = typeof nextText === 'string' ? nextText : '';
    trackingRef.current.manualVersion += 1; clearUndoFadeTimer();
    if (!resolvedText.trim()) {
      resetTracking();
      setLive({ ...curLive, inlineStatus: 'idle', finalText: '', activeClause: '', lockedSegments: [], insertOffset: 0, isFinalizingAsr: false, isPolishing: false, undoSnapshot: null, redoSnapshot: null });
      return { text: '', lockedSegments: [], insertOffset: 0 };
    }
    const prevCombined = splitTextForInlineRender(curLive.finalText, curLive.activeClause, curLive.insertOffset).combinedText;
    const nextLocked = resolvedText !== prevCombined ? extractLockedSegmentOnManualEdit(prevCombined, resolvedText, curLive.lockedSegments) : curLive.lockedSegments;
    const nextOffset = Number.isInteger(caretOffset) ? caretOffset : resolvedText.length;
    for (const [segId, seg] of trackingRef.current.segments.entries()) {
      if (nextOffset >= seg.start && nextOffset <= seg.end + 1) trackingRef.current.segments.delete(segId);
    }
    setLive({ ...curLive, finalText: resolvedText, activeClause: '', lockedSegments: nextLocked, insertOffset: nextOffset, undoSnapshot: null, redoSnapshot: null });
    return { text: resolvedText, lockedSegments: nextLocked, insertOffset: nextOffset };
  }, [clearUndoFadeTimer, setLive]);

  const undoPolish = useCallback(() => {
    const cur = liveRef.current;
    const snap = cur.undoSnapshot;
    if (!snap?.rawText) return { changed: false, text: cur.finalText };
    clearUndoFadeTimer(); trackingRef.current.manualVersion += 1;
    setLive({ ...cur, finalText: snap.rawText, insertOffset: snap.rawText.length, undoSnapshot: null, redoSnapshot: { captureId: snap.captureId, rawText: snap.rawText, polishedText: snap.polishedText } });
    return { changed: true, text: snap.rawText };
  }, [clearUndoFadeTimer, setLive]);

  const redoPolish = useCallback(() => {
    const cur = liveRef.current;
    const snap = cur.redoSnapshot;
    if (!snap?.polishedText) return { changed: false, text: cur.finalText };
    trackingRef.current.manualVersion += 1;
    setLive({ ...cur, finalText: snap.polishedText, insertOffset: snap.polishedText.length, undoSnapshot: { captureId: snap.captureId, rawText: snap.rawText, polishedText: snap.polishedText, createdAt: Date.now() }, redoSnapshot: null });
    scheduleUndoAutoFade(snap.captureId);
    return { changed: true, text: snap.polishedText };
  }, [scheduleUndoAutoFade, setLive]);

  const retryLastCapture = useCallback(async () => {
    const client = ioRef.current.lastClient;
    if (!client?.hasRetryableAudio?.()) return { ok: false, text: liveRef.current.finalText };
    setLive((/** @type {any} */ prev) => ({ ...prev, inlineStatus: 'finalizing_asr', isFinalizingAsr: true, canRetry: false }));
    try {
      const text = String((await client.retryLast())?.text || '').trim();
      setLive((/** @type {any} */ prev) => {
        const merged = text ? insertTextAtOffset(prev.finalText, text, prev.insertOffset).text : prev.finalText;
        return { ...prev, finalText: merged, insertOffset: merged.length, inlineStatus: 'ready', isFinalizingAsr: false, canRetry: false };
      });
      return { ok: true, text: liveRef.current.finalText };
    } catch {
      setLive((/** @type {any} */ prev) => ({ ...prev, inlineStatus: 'ready', isFinalizingAsr: false, canRetry: Boolean(client.hasRetryableAudio()) }));
      return { ok: false, text: liveRef.current.finalText };
    }
  }, [setLive]);

  const setInsertOffset = useCallback((/** @type {any} */ offset) => {
    if (Number.isInteger(offset)) setLive((/** @type {any} */ prev) => (prev.insertOffset === offset ? prev : { ...prev, insertOffset: offset }));
  }, [setLive]);

  const finalizeProxy = useMemo(() => ({ get current() { return trackingRef.current.finalize; }, set current(v) { trackingRef.current.finalize = v; } }), []);
  const lastClientProxy = useMemo(() => ({ get current() { return ioRef.current.lastClient; }, set current(v) { ioRef.current.lastClient = v; } }), []);

  const finalizeForSend = useCallback(
    (/** @type {any} */ currentText, /** @type {any} */ cleanupLegacy) => executeInlineFinalizeForSend({
      liveRef, ioRef, finalizeRef: finalizeProxy, lastClientRef: lastClientProxy,
      pausePolishRef, trackingRef, runtimeRef, stateRef, serverMode, stopWaveTimer, getCurrentHotwords, resetLiveDraft, setLevels, idleLevels, dispatch,
    }, currentText, cleanupLegacy),
    [dispatch, finalizeProxy, getCurrentHotwords, idleLevels, lastClientProxy, resetLiveDraft, serverMode, setLevels, stateRef, stopWaveTimer],
  );

  useEffect(() => () => {
    invalidateEpoch();
    for (const ctrl of trackingRef.current.handoffAborts) ctrl.abort();
    trackingRef.current.handoffAborts.clear();
    trackingRef.current.finalize?.abortPolish?.();
    trackingRef.current.finalize = null;
    stopWaveTimer(); pausePolishRef.current?.invalidate(); clearUndoFadeTimer();
    const { pcm, stream, dict, lastClient } = ioRef.current;
    ioRef.current.pcm = null; ioRef.current.stream = null; ioRef.current.dict = null; ioRef.current.lastClient = null;
    if (pcm) pcm.cancel();
    if (dict) dict.cancel();
    if (stream) void stream.dispose?.();
    if (lastClient && lastClient !== stream) void lastClient.dispose?.();
  }, [clearUndoFadeTimer, stopWaveTimer]);

  const hasActiveInlineCapture = useCallback(() => Boolean(trackingRef.current.starting || ioRef.current.pcm || ioRef.current.stream || ioRef.current.dict), []);
  const isStartingInlineCapture = useCallback(() => Boolean(trackingRef.current.starting), []);
  return useMemo(() => ({
    telemetryStore, get liveView() { return telemetryStore.getState().live; },
    hasActiveInlineCapture, isStartingInlineCapture, startInlinePromptCapture, stopInlineCaptureAndCommit, cancelInlineCapture,
    pauseForManualEdit, syncManualEdit, setInsertOffset, setImeComposing, undoPolish, redoPolish, retryLastCapture,
    registerFieldSink, finalizeForSend, resetLiveDraft, setHotwordsContextProvider,
  }), [
    telemetryStore, hasActiveInlineCapture, isStartingInlineCapture, startInlinePromptCapture, stopInlineCaptureAndCommit, cancelInlineCapture,
    pauseForManualEdit, syncManualEdit, setInsertOffset, setImeComposing, undoPolish, redoPolish, retryLastCapture,
    registerFieldSink, finalizeForSend, resetLiveDraft, setHotwordsContextProvider,
  ]);
}
