// @ts-check
import { useCallback, useMemo, useRef, useState } from 'react';
import { VOICE_WAVE_BARS, isVoiceRecordingSupported } from './voice-audio.mjs';
import {
  createVoiceRuntimeCoordinator,
  extractLockedSegmentOnManualEdit,
  insertTextAtOffset,
  splitTextForInlineRender,
  startLocalStreamPcmCapture,
} from './voice-companion-model.mjs';
import { extractVoiceHotwords } from './voice-hotwords.mjs';
import {
  INITIAL_LIVE_VOICE,
  UNDO_BADGE_AUTO_FADE_MS,
  createInlinePauseController,
  executeInlineFinalizeForSend,
  launchGracefulStopFinalize,
  runDetachedBackgroundHandoff,
} from './voice-inline-session-helpers.mjs';
import { createVoiceLocalStreamClient } from './voice-local-stream-client.mjs';
import { preferencesStore } from '../workspace/preferences.mjs';
import {
  handleBrowserDictationError,
  shouldAutoFinalizeDictationOnEnd,
  startBrowserDictation,
} from './voice-speech-recognition.mjs';

export { INITIAL_LIVE_VOICE };

/**
 * 随行语音「音字同框」流式会话控制器（统一 5 态状态机 `idle -> recording -> finalizing_asr -> polishing -> ready`）。
 */
export function useVoiceInlineSession(/** @type {any} */ {
  serverMode = 'local', currentSceneTabId = null, browserDictationSupported = false, stateRef, dispatch,
  setLevels, idleLevels, onFallbackRef, statusRef,
}) {
  const [live, setLive] = useState(/** @type {any} */ (INITIAL_LIVE_VOICE));
  const liveRef = useRef(live);
  liveRef.current = live;

  const ioRef = useRef(/** @type {any} */ ({ pcm: null, stream: null, dict: null, waveTimer: null, hotwords: null, lastClient: null, undoTimer: null }));
  const trackingRef = useRef(/** @type {any} */ ({ segments: new Map(), manualVersion: 0, imeComposing: false, pendingApply: null, finalize: null, sinks: new Map() }));
  const runtimeRef = useRef(/** @type {any} */ (null));
  if (!runtimeRef.current) runtimeRef.current = createVoiceRuntimeCoordinator({ isPublicReview: serverMode === 'public-review' });

  const clearUndoFadeTimer = useCallback(() => { if (ioRef.current.undoTimer !== null) { clearTimeout(ioRef.current.undoTimer); ioRef.current.undoTimer = null; } }, []);
  const scheduleUndoAutoFade = useCallback((/** @type {string | null} */ captureId) => {
    clearUndoFadeTimer();
    ioRef.current.undoTimer = setTimeout(() => {
      ioRef.current.undoTimer = null;
      setLive((/** @type {any} */ prev) => (!prev.undoSnapshot || (captureId && prev.undoSnapshot.captureId !== captureId) ? prev : (liveRef.current = { ...prev, undoSnapshot: null })));
    }, UNDO_BADGE_AUTO_FADE_MS);
  }, [clearUndoFadeTimer]);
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
  const cancelInlineCapture = useCallback(() => {
    stopWaveTimer(); pausePolishRef.current?.invalidate(); resetTracking(); clearUndoFadeTimer();
    trackingRef.current.finalize?.abortPolish?.(); trackingRef.current.finalize = null;
    const { pcm, stream, dict } = ioRef.current;
    ioRef.current.pcm = null; ioRef.current.stream = null; ioRef.current.dict = null;
    if (pcm) pcm.cancel();
    if (stream) void stream.cancel();
    if (dict) dict.cancel();
  }, [clearUndoFadeTimer, stopWaveTimer]);

  const resetLiveDraft = useCallback(() => {
    pausePolishRef.current?.invalidate(); resetTracking(); clearUndoFadeTimer();
    trackingRef.current.finalize?.abortPolish?.(); trackingRef.current.finalize = null;
    liveRef.current = INITIAL_LIVE_VOICE; setLive(INITIAL_LIVE_VOICE);
  }, [clearUndoFadeTimer]);

  const updatePartial = useCallback((/** @type {any} */ segmentPartialText) => {
    const delta = typeof segmentPartialText === 'string' ? segmentPartialText.trim() : '';
    setLive((/** @type {any} */ prev) => {
      if (prev.inlineStatus !== 'recording' || prev.activeClause === delta) return prev;
      const next = { ...prev, activeClause: delta };
      liveRef.current = next;
      return next;
    });
    pausePolishRef.current?.schedule(delta);
  }, []);

  const pauseForManualEdit = useCallback((/** @type {any} */ nextText = null, /** @type {any} */ caretOffset = null, /** @type {any} */ cleanupLegacy = null, /** @type {{ statusNotice?: string }} */ opts = /** @type {any} */ (null)) => {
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
    liveRef.current = nextLive;
    setLive(nextLive);

    if (hadActiveCapture) {
      if (isCleared) { if (pcm) pcm.cancel(); if (stream) void stream.cancel(); if (dict) dict.cancel(); }
      else {
        const optimisticSpan = !isManualEdit && split.hasDraft ? { start: split.beforeText.length, end: split.beforeText.length + split.draftText.length, text: split.draftText } : null;
        const finalizeBox = { get current() { return trackingRef.current.finalize; }, set current(v) { trackingRef.current.finalize = v; } };
        launchGracefulStopFinalize(
          { liveRef, trackingRef, finalizeRef: finalizeBox, runtimeRef, serverMode, setLive, applyGuardedUpdate, scheduleUndoAutoFade },
          { pcm, stream, dict, captureId: curLive.captureId, startVersion: trackingRef.current.manualVersion, resolvedText, optimisticSpan, insertOffset: curLive.insertOffset, hotwords: getCurrentHotwords() },
        );
      }
    }
    return { text: nextLive.finalText, lockedSegments: nextLocked, insertOffset: nextOffset };
  }, [applyGuardedUpdate, clearUndoFadeTimer, dispatch, getCurrentHotwords, idleLevels, scheduleUndoAutoFade, serverMode, setLevels, stateRef, statusRef, stopWaveTimer]);

  const startInlinePromptCapture = useCallback(async (/** @type {any} */ { id, captureId = null, targetKind, replyNoteId, sceneTabId, anchor, draftText, insertOffset }) => {
    if (ioRef.current.pcm || ioRef.current.stream || ioRef.current.dict) {
      const { pcm, stream, dict } = ioRef.current;
      stopWaveTimer(); pausePolishRef.current?.invalidate();
      ioRef.current.pcm = null; ioRef.current.stream = null; ioRef.current.dict = null;
      runDetachedBackgroundHandoff({ pcm, stream, dict, oldLive: liveRef.current, hotwords: getCurrentHotwords(), serverMode, runtime: runtimeRef.current, notifyFieldSink });
      if (stateRef.current.phase === 'recording') dispatch({ type: 'DISMISS' });
    }
    resetTracking(); clearUndoFadeTimer();
    trackingRef.current.finalize?.abortPolish?.(); trackingRef.current.finalize = null;

    const resolvedCaptureId = captureId ?? id ?? null;
    const seedText = typeof draftText === 'string' ? draftText : liveRef.current.finalText;
    const seedOffset = Number.isInteger(insertOffset) ? insertOffset : seedText.length;
    const target = targetKind === 'reply' ? 'reply' : targetKind === 'new' ? 'new' : (String(resolvedCaptureId || '').includes(':followup:') || String(resolvedCaptureId || '').includes(':card:') ? 'followup' : 'composer');
    const seedLive = { ...INITIAL_LIVE_VOICE, captureId: resolvedCaptureId, inlineStatus: 'recording', finalText: seedText, lockedSegments: liveRef.current.captureId === resolvedCaptureId ? liveRef.current.lockedSegments : [], insertOffset: seedOffset, target };
    liveRef.current = seedLive; setLive(seedLive);

    const localVoiceEnabled = preferencesStore?.getSnapshot()?.localVoiceEnabled !== false;
    const streamStatus = localVoiceEnabled ? await runtimeRef.current.checkAndPrepareStream() : { state: 'disabled' };
    if (localVoiceEnabled) void runtimeRef.current.checkAndPreparePolish();

    if (localVoiceEnabled && streamStatus?.state === 'ready' && isVoiceRecordingSupported()) {
      try {
        const client = createVoiceLocalStreamClient({
          chunkFormat: 'pcm_s16le',
          onPartial: (/** @type {any} */ partial) => { if (ioRef.current.stream === client) updatePartial(partial); },
          onError: (/** @type {any} */ _err, /** @type {any} */ info) => { if (ioRef.current.stream === client && !info?.transient) setLive((/** @type {any} */ prev) => ({ ...prev, canRetry: Boolean(info?.canRetry) })); },
        });
        await client.start();
        const pcm = await startLocalStreamPcmCapture({
          onChunk: (/** @type {any} */ samples) => { if (ioRef.current.stream === client) void client.pushAudioChunk(samples).catch((/** @type {unknown} */ err) => { console.debug?.('[voice-inline] pushChunk', err); }); },
          onLevels: (/** @type {any} */ nextLevels) => setLevels(nextLevels),
          onTrackEnded: () => { if (ioRef.current.pcm === pcm) pauseForManualEdit(null, null, null, { statusNotice: '麦克风已断开，已保留当前文稿' }); },
        });
        ioRef.current.stream = client; ioRef.current.pcm = pcm; ioRef.current.lastClient = client;
        setLive((/** @type {any} */ prev) => { const next = { ...prev, captureId: resolvedCaptureId, backend: 'local-stream', inlineStatus: 'recording' }; liveRef.current = next; return next; });
        dispatch({ type: 'START', id, captureId: resolvedCaptureId, targetKind, replyNoteId, sceneTabId, anchor, draftText: seedText, startedAt: Date.now() });
        return { ok: true, backend: 'local-stream' };
      } catch { cancelInlineCapture(); }
    }

    if (browserDictationSupported) {
      try {
        const dict = startBrowserDictation({
          onInterim: (/** @type {any} */ interim) => { if (ioRef.current.dict === dict) updatePartial(interim); },
          onError: (/** @type {any} */ { message }) => {
            if (ioRef.current.dict !== dict) return;
            handleBrowserDictationError({ snapshot: stateRef.current, message, cleanupCapture: cancelInlineCapture, onDismiss: () => dispatch({ type: 'DISMISS' }), onFallbackToText: (/** @type {any} */ snap) => onFallbackRef.current?.(snap), onStatus: (/** @type {any} */ msg) => statusRef.current?.(msg) });
          },
          onEnd: () => { if (ioRef.current.dict === dict && shouldAutoFinalizeDictationOnEnd(stateRef.current)) pauseForManualEdit(); },
        });
        ioRef.current.dict = dict; startWaveTimer();
        setLive((/** @type {any} */ prev) => { const next = { ...prev, captureId: resolvedCaptureId, backend: 'browser-dictation', inlineStatus: 'recording' }; liveRef.current = next; return next; });
        dispatch({ type: 'START', id, captureId: resolvedCaptureId, targetKind, replyNoteId, sceneTabId, anchor, draftText: seedText, startedAt: Date.now() });
        return { ok: true, backend: 'browser-dictation' };
      } catch { cancelInlineCapture(); }
    }
    return null;
  }, [browserDictationSupported, cancelInlineCapture, clearUndoFadeTimer, dispatch, getCurrentHotwords, notifyFieldSink, onFallbackRef, pauseForManualEdit, serverMode, setLevels, startWaveTimer, stateRef, statusRef, stopWaveTimer, updatePartial]);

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
      const cleared = { ...curLive, inlineStatus: 'idle', finalText: '', activeClause: '', lockedSegments: [], insertOffset: 0, isFinalizingAsr: false, isPolishing: false, undoSnapshot: null, redoSnapshot: null };
      liveRef.current = cleared; setLive(cleared);
      return { text: '', lockedSegments: [], insertOffset: 0 };
    }
    const prevCombined = splitTextForInlineRender(curLive.finalText, curLive.activeClause, curLive.insertOffset).combinedText;
    const nextLocked = resolvedText !== prevCombined ? extractLockedSegmentOnManualEdit(prevCombined, resolvedText, curLive.lockedSegments) : curLive.lockedSegments;
    const nextOffset = Number.isInteger(caretOffset) ? caretOffset : resolvedText.length;
    for (const [segId, seg] of trackingRef.current.segments.entries()) {
      if (nextOffset >= seg.start && nextOffset <= seg.end + 1) trackingRef.current.segments.delete(segId);
    }
    const nextLive = { ...curLive, finalText: resolvedText, activeClause: '', lockedSegments: nextLocked, insertOffset: nextOffset, undoSnapshot: null, redoSnapshot: null };
    liveRef.current = nextLive; setLive(nextLive);
    return { text: resolvedText, lockedSegments: nextLocked, insertOffset: nextOffset };
  }, [clearUndoFadeTimer]);

  const undoPolish = useCallback(() => {
    const cur = liveRef.current;
    const snap = cur.undoSnapshot;
    if (!snap?.rawText) return { changed: false, text: cur.finalText };
    clearUndoFadeTimer(); trackingRef.current.manualVersion += 1;
    const next = { ...cur, finalText: snap.rawText, insertOffset: snap.rawText.length, undoSnapshot: null, redoSnapshot: { captureId: snap.captureId, rawText: snap.rawText, polishedText: snap.polishedText } };
    liveRef.current = next; setLive(next);
    return { changed: true, text: snap.rawText };
  }, [clearUndoFadeTimer]);

  const redoPolish = useCallback(() => {
    const cur = liveRef.current;
    const snap = cur.redoSnapshot;
    if (!snap?.polishedText) return { changed: false, text: cur.finalText };
    trackingRef.current.manualVersion += 1;
    const next = { ...cur, finalText: snap.polishedText, insertOffset: snap.polishedText.length, undoSnapshot: { captureId: snap.captureId, rawText: snap.rawText, polishedText: snap.polishedText, createdAt: Date.now() }, redoSnapshot: null };
    liveRef.current = next; setLive(next); scheduleUndoAutoFade(snap.captureId);
    return { changed: true, text: snap.polishedText };
  }, [scheduleUndoAutoFade]);

  const retryLastCapture = useCallback(async () => {
    const client = ioRef.current.lastClient;
    if (!client?.hasRetryableAudio?.()) return { ok: false, text: liveRef.current.finalText };
    setLive((/** @type {any} */ prev) => ({ ...prev, inlineStatus: 'finalizing_asr', isFinalizingAsr: true, canRetry: false }));
    try {
      const text = String((await client.retryLast())?.text || '').trim();
      setLive((/** @type {any} */ prev) => {
        const merged = text ? insertTextAtOffset(prev.finalText, text, prev.insertOffset).text : prev.finalText;
        const next = { ...prev, finalText: merged, insertOffset: merged.length, inlineStatus: 'ready', isFinalizingAsr: false, canRetry: false };
        liveRef.current = next; return next;
      });
      return { ok: true, text: liveRef.current.finalText };
    } catch {
      setLive((/** @type {any} */ prev) => ({ ...prev, inlineStatus: 'ready', isFinalizingAsr: false, canRetry: Boolean(client.hasRetryableAudio()) }));
      return { ok: false, text: liveRef.current.finalText };
    }
  }, []);

  const setInsertOffset = useCallback((/** @type {any} */ offset) => {
    if (Number.isInteger(offset)) setLive((/** @type {any} */ prev) => (prev.insertOffset === offset ? prev : { ...prev, insertOffset: offset }));
  }, []);

  const finalizeForSend = useCallback(
    (/** @type {any} */ currentText, /** @type {any} */ cleanupLegacy) => executeInlineFinalizeForSend({
      liveRef, ioRef, finalizeRef: { current: trackingRef.current.finalize }, lastClientRef: { current: ioRef.current.lastClient },
      pausePolishRef, trackingRef, runtimeRef, stateRef, serverMode, stopWaveTimer, getCurrentHotwords, resetLiveDraft, setLevels, idleLevels, dispatch,
    }, currentText, cleanupLegacy),
    [dispatch, getCurrentHotwords, idleLevels, resetLiveDraft, serverMode, setLevels, stateRef, stopWaveTimer],
  );

  const liveView = useMemo(() => {
    const split = splitTextForInlineRender(live.finalText, live.activeClause, live.insertOffset);
    return {
      ...live, combinedText: split.combinedText, hasDraft: split.hasDraft, hasContent: Boolean(split.combinedText.trim()),
      canUndoPolish: Boolean(live.undoSnapshot?.rawText && live.finalText === live.undoSnapshot.polishedText),
      canRedoPolish: Boolean(live.redoSnapshot?.polishedText && live.finalText === live.redoSnapshot.rawText),
    };
  }, [live]);

  const hasActiveInlineCapture = useCallback(() => Boolean(ioRef.current.pcm || ioRef.current.stream || ioRef.current.dict), []);
  return useMemo(() => ({
    liveView, hasActiveInlineCapture, startInlinePromptCapture, stopInlineCaptureAndCommit, cancelInlineCapture,
    pauseForManualEdit, syncManualEdit, setInsertOffset, setImeComposing, undoPolish, redoPolish, retryLastCapture,
    registerFieldSink, finalizeForSend, resetLiveDraft, setHotwordsContextProvider,
  }), [
    liveView, hasActiveInlineCapture, startInlinePromptCapture, stopInlineCaptureAndCommit, cancelInlineCapture,
    pauseForManualEdit, syncManualEdit, setInsertOffset, setImeComposing, undoPolish, redoPolish, retryLastCapture,
    registerFieldSink, finalizeForSend, resetLiveDraft, setHotwordsContextProvider,
  ]);
}
