// @ts-check
import { useCallback, useMemo, useRef, useState } from 'react';
import { VOICE_WAVE_BARS, isVoiceRecordingSupported } from './voice-audio.mjs';
import {
  createPausePolishController,
  createVoiceRuntimeCoordinator,
  extractLockedSegmentOnManualEdit,
  extractUnconsumedTranscriptDelta,
  insertTextAtOffset,
  replaceFinalizedSegmentInText,
  splitTextForInlineRender,
  startLocalStreamPcmCapture,
} from './voice-companion-model.mjs';
import { extractVoiceHotwords } from './voice-hotwords.mjs';
import { createVoiceLocalStreamClient } from './voice-local-stream-client.mjs';
import { preferencesStore } from '../workspace/preferences.mjs';
import {
  handleBrowserDictationError,
  shouldAutoFinalizeDictationOnEnd,
  startBrowserDictation,
} from './voice-speech-recognition.mjs';

export const INITIAL_LIVE_VOICE = Object.freeze({
  captureId: /** @type {string | null} */ (null),
  finalText: '',
  activeClause: '',
  lockedSegments: /** @type {readonly any[]} */ (Object.freeze([])),
  insertOffset: null,
  backend: 'idle',
  isPolishing: false,
  target: null,
});

/** @param {any} prev @param {Map<string, any>} segMap @param {string} segId @param {string} refinedText */
function applyRefinedSegment(prev, segMap, segId, refinedText) {
  const seg = segId ? segMap.get(segId) : null;
  if (segId) segMap.delete(segId);
  if (!seg || !refinedText) return prev;
  const replaced = replaceFinalizedSegmentInText(prev.finalText, seg, refinedText, prev.lockedSegments);
  if (!replaced.changed) return prev;
  if (replaced.deltaOffset !== 0) {
    for (const [k, entry] of segMap.entries()) {
      if (entry.start >= replaced.matchEnd) {
        segMap.set(k, { ...entry, start: entry.start + replaced.deltaOffset, end: entry.end + replaced.deltaOffset });
      }
    }
  }
  const nextOffset = Number.isInteger(prev.insertOffset) && prev.insertOffset >= replaced.matchEnd
    ? prev.insertOffset + replaced.deltaOffset
    : prev.insertOffset;
  return { ...prev, finalText: replaced.text, insertOffset: nextOffset };
}

/** @param {{ liveRef: any, trackingRef: any, setLive: any, runtimeRef: any, getCurrentHotwords: any }} params */
function makePausePolishController({ liveRef, trackingRef, setLive, runtimeRef, getCurrentHotwords }) {
  return createPausePolishController({
    polishFn: (/** @type {any} */ params) => (
      preferencesStore?.getSnapshot()?.voiceAutoPolish === false
        ? Promise.resolve({ ok: true, text: '', source: 'bypass', degraded: false, runtimeState: 'disabled' })
        : runtimeRef.current.requestPolish(params)
    ),
    getContext: () => ({ hotwords: getCurrentHotwords(), lockedSegments: liveRef.current.lockedSegments }),
    onPolishingChange: (/** @type {any} */ isPolishing) => setLive((/** @type {any} */ prev) => (prev.isPolishing === isPolishing ? prev : { ...prev, isPolishing })),
    onFinalize: (/** @type {any} */ finalizedClause, /** @type {any} */ meta) => {
      if (meta?.rawSnapshot) trackingRef.current.consumedRaw = meta.rawSnapshot;
      setLive((/** @type {any} */ prev) => {
        if (!finalizedClause) return prev.activeClause ? { ...prev, activeClause: '' } : prev;
        const inserted = insertTextAtOffset(prev.finalText, finalizedClause, prev.insertOffset);
        if (meta?.segmentId) {
          trackingRef.current.segments.set(meta.segmentId, { start: inserted.nextOffset - finalizedClause.length, end: inserted.nextOffset, text: finalizedClause });
        }
        const next = { ...prev, finalText: inserted.text, activeClause: '', insertOffset: inserted.nextOffset };
        liveRef.current = next;
        return next;
      });
    },
    onRefine: (/** @type {any} */ refinedText, /** @type {any} */ meta) => {
      setLive((/** @type {any} */ prev) => {
        const next = applyRefinedSegment(prev, trackingRef.current.segments, meta?.segmentId, refinedText);
        liveRef.current = next;
        return next;
      });
    },
  });
}

/**
 * 随行语音「音字同框」流式会话控制器：
 * - 统一管理 Wave 1 本地流式 ASR 客户端、0.9s 停顿立即转正 + 异步顺句精修、热词上下文与 `lockedSegments` 手改保护；
 * - 运行时未安装/下载中时后台静默触发 `prepare` 并平滑降级为浏览器实时听写（共享同一套音字同框与顺句状态）。
 */
export function useVoiceInlineSession(/** @type {any} */ {
  serverMode = 'local', currentSceneTabId = null, browserDictationSupported = false, stateRef, dispatch,
  setLevels, idleLevels, onCommitRef, onFallbackRef, statusRef, onStopRequested,
}) {
  const [live, setLive] = useState(/** @type {any} */ (INITIAL_LIVE_VOICE));
  const liveRef = useRef(live); liveRef.current = live;
  const ioRef = useRef(/** @type {any} */ ({ pcm: null, stream: null, dict: null, waveTimer: null, hotwords: null }));
  const trackingRef = useRef(/** @type {any} */ ({ consumedRaw: '', latestRaw: '', segments: new Map() }));
  const runtimeRef = useRef(/** @type {any} */ (null));
  if (!runtimeRef.current) runtimeRef.current = createVoiceRuntimeCoordinator({ isPublicReview: serverMode === 'public-review' });

  const setHotwordsContextProvider = useCallback((/** @type {any} */ fn) => { ioRef.current.hotwords = typeof fn === 'function' ? fn : null; }, []);
  const getCurrentHotwords = useCallback(() => {
    try { return extractVoiceHotwords({ sceneTitle: currentSceneTabId || '', ...(ioRef.current.hotwords?.() || {}) }); }
    catch { return extractVoiceHotwords({}); }
  }, [currentSceneTabId]);

  const pausePolishRef = useRef(/** @type {any} */ (null));
  if (!pausePolishRef.current) pausePolishRef.current = makePausePolishController({ liveRef, trackingRef, setLive, runtimeRef, getCurrentHotwords });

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

  const resetTracking = () => { trackingRef.current.segments.clear(); trackingRef.current.consumedRaw = ''; trackingRef.current.latestRaw = ''; };
  const cancelInlineCapture = useCallback(() => {
    stopWaveTimer(); pausePolishRef.current?.invalidate(); resetTracking();
    const { pcm, stream, dict } = ioRef.current;
    ioRef.current.pcm = null; ioRef.current.stream = null; ioRef.current.dict = null;
    if (pcm) pcm.cancel();
    if (stream) void stream.cancel();
    if (dict) dict.cancel();
  }, [stopWaveTimer]);
  const resetLiveDraft = useCallback(() => {
    pausePolishRef.current?.invalidate(); resetTracking();
    liveRef.current = INITIAL_LIVE_VOICE; setLive(INITIAL_LIVE_VOICE);
  }, []);
  const updatePartial = useCallback((/** @type {any} */ cumulativeText) => {
    const raw = typeof cumulativeText === 'string' ? cumulativeText.trim() : '';
    trackingRef.current.latestRaw = raw;
    const delta = extractUnconsumedTranscriptDelta(raw, trackingRef.current.consumedRaw);
    setLive((/** @type {any} */ prev) => (prev.activeClause === delta ? prev : { ...prev, activeClause: delta }));
    pausePolishRef.current?.schedule(delta, raw);
  }, []);

  const startInlinePromptCapture = useCallback(async (/** @type {any} */ { id, captureId = null, targetKind, replyNoteId, sceneTabId, anchor, draftText, insertOffset }) => {
    resetTracking();
    const resolvedCaptureId = captureId ?? id ?? null;
    const seedText = typeof draftText === 'string' ? draftText : liveRef.current.finalText;
    const seedOffset = Number.isInteger(insertOffset) ? insertOffset : seedText.length;
    const target = targetKind === 'reply' ? 'reply' : targetKind === 'new' ? 'new' : (String(resolvedCaptureId || '').includes(':followup:') || String(resolvedCaptureId || '').includes(':card:') ? 'followup' : 'composer');
    const seedLive = { ...liveRef.current, captureId: resolvedCaptureId, finalText: seedText, activeClause: '', insertOffset: seedOffset, target, isPolishing: false };
    liveRef.current = seedLive; setLive(seedLive);
    const localVoiceEnabled = preferencesStore?.getSnapshot()?.localVoiceEnabled !== false;
    const streamStatus = localVoiceEnabled ? await runtimeRef.current.checkAndPrepareStream() : { state: 'disabled' };
    if (localVoiceEnabled) void runtimeRef.current.checkAndPreparePolish();

    if (localVoiceEnabled && streamStatus?.state === 'ready' && isVoiceRecordingSupported()) {
      try {
        const client = createVoiceLocalStreamClient({
          onPartial: (/** @type {any} */ partial) => { if (ioRef.current.stream === client) updatePartial(partial); },
          onError: () => { if (ioRef.current.stream === client) cancelInlineCapture(); },
        });
        await client.start();
        const pcm = await startLocalStreamPcmCapture({
          onChunk: (/** @type {any} */ chunk) => { if (ioRef.current.stream === client) void client.pushAudioChunk(chunk).catch((/** @type {unknown} */ err) => { console.debug?.('[voice-inline] push', err); }); },
          onLevels: (/** @type {any} */ nextLevels) => setLevels(nextLevels),
          onTrackEnded: () => { if (ioRef.current.stream === client && stateRef.current.phase === 'recording') onStopRequested?.(); },
        });
        ioRef.current.stream = client; ioRef.current.pcm = pcm;
        setLive((/** @type {any} */ prev) => ({ ...prev, captureId: resolvedCaptureId, backend: 'local-stream' }));
        dispatch({ type: 'START', id, captureId: resolvedCaptureId, targetKind, replyNoteId, sceneTabId, anchor, draftText: seedText, startedAt: Date.now() });
        return { ok: true, backend: 'local-stream' };
      } catch { cancelInlineCapture(); }
    }
    if (browserDictationSupported) {
      try {
        const dict = startBrowserDictation({
          onTranscript: (/** @type {any} */ { text: t }) => { if (ioRef.current.dict === dict) updatePartial(t); },
          onError: (/** @type {any} */ { message }) => {
            if (ioRef.current.dict !== dict) return;
            handleBrowserDictationError({
              snapshot: stateRef.current, message,
              cleanupCapture: () => { cancelInlineCapture(); setLevels(idleLevels); },
              onDismiss: () => dispatch({ type: 'DISMISS' }),
              onFallbackToText: (/** @type {any} */ snap) => onFallbackRef.current?.(snap),
              onStatus: (/** @type {any} */ msg) => statusRef.current?.(msg),
            });
          },
          onEnd: () => { if (ioRef.current.dict === dict && shouldAutoFinalizeDictationOnEnd(stateRef.current)) onStopRequested?.(); },
        });
        ioRef.current.dict = dict; startWaveTimer();
        setLive((/** @type {any} */ prev) => ({ ...prev, captureId: resolvedCaptureId, backend: 'browser-dictation' }));
        dispatch({ type: 'START', id, captureId: resolvedCaptureId, targetKind, replyNoteId, sceneTabId, anchor, draftText: seedText, startedAt: Date.now() });
        return { ok: true, backend: 'browser-dictation' };
      } catch { cancelInlineCapture(); }
    }
    return null;
  }, [browserDictationSupported, cancelInlineCapture, dispatch, idleLevels, onFallbackRef, onStopRequested, setLevels, startWaveTimer, stateRef, statusRef, updatePartial]);

  const stopInlineCaptureAndCommit = useCallback(async (/** @type {any} */ currentSnapshot) => {
    const { pcm, stream, dict } = ioRef.current;
    if (!pcm && !stream && !dict) return false;
    stopWaveTimer(); pausePolishRef.current?.consumePending(); trackingRef.current.segments.clear();
    ioRef.current.pcm = null; ioRef.current.stream = null; ioRef.current.dict = null;
    if (pcm) pcm.stop();
    let rawFull = '';
    if (stream) rawFull = String((await stream.finish().catch((/** @type {unknown} */ err) => { console.debug?.('[voice-inline] finish', err); return { text: '' }; }))?.text || trackingRef.current.latestRaw || '').trim();
    else if (dict) rawFull = String((await dict.stop().catch((/** @type {unknown} */ err) => { console.debug?.('[voice-inline] finish', err); return { text: '' }; }))?.text || trackingRef.current.latestRaw || '').trim();
    const tailDelta = extractUnconsumedTranscriptDelta(rawFull, trackingRef.current.consumedRaw);
    const merged = tailDelta ? insertTextAtOffset(liveRef.current.finalText, tailDelta, liveRef.current.insertOffset).text : liveRef.current.finalText;
    const trimmed = String(merged || '').trim();
    setLevels(idleLevels);
    if (trimmed) {
      const shouldStructure = preferencesStore?.getSnapshot()?.voiceAutoStructure !== false;
      const polished = shouldStructure ? await runtimeRef.current.requestPolish({ mode: 'submit', text: trimmed, hotwords: getCurrentHotwords(), lockedSegments: liveRef.current.lockedSegments }) : { text: trimmed };
      await onCommitRef.current?.({ snapshot: currentSnapshot, summary: polished.text || trimmed, transcript: trimmed, attachment: null });
      stream?.confirmSent?.(); resetLiveDraft(); dispatch({ type: 'COMMIT_SUCCESS' }); return true;
    }
    resetLiveDraft(); dispatch({ type: 'DISMISS' }); return true;
  }, [dispatch, getCurrentHotwords, idleLevels, onCommitRef, resetLiveDraft, setLevels, stopWaveTimer]);

  const pauseForManualEdit = useCallback((/** @type {any} */ nextText = null, /** @type {any} */ caretOffset = null, /** @type {any} */ cleanupLegacy = null) => {
    const curLive = liveRef.current;
    const prevCombined = splitTextForInlineRender(curLive.finalText, curLive.activeClause, curLive.insertOffset).combinedText;
    const resolvedText = typeof nextText === 'string' ? nextText : prevCombined;
    trackingRef.current.segments.clear();
    if (stateRef.current.phase === 'recording') { cancelInlineCapture(); cleanupLegacy?.(); setLevels(idleLevels); dispatch({ type: 'DISMISS' }); }
    const isCleared = !resolvedText.trim();
    if (isCleared) resetTracking();
    const nextLocked = isCleared
      ? []
      : (typeof nextText === 'string' && nextText !== prevCombined ? extractLockedSegmentOnManualEdit(prevCombined, resolvedText, curLive.lockedSegments) : curLive.lockedSegments);
    const nextOffset = isCleared ? 0 : (Number.isInteger(caretOffset) ? caretOffset : resolvedText.length);
    const nextLive = { ...curLive, finalText: isCleared ? '' : resolvedText, activeClause: '', lockedSegments: nextLocked, insertOffset: nextOffset, backend: 'idle', isPolishing: false };
    liveRef.current = nextLive; setLive(nextLive);
    return { text: nextLive.finalText, lockedSegments: nextLocked, insertOffset: nextOffset };
  }, [cancelInlineCapture, dispatch, idleLevels, setLevels, stateRef]);

  const syncManualEdit = useCallback((/** @type {any} */ nextText, /** @type {any} */ caretOffset = null) => {
    const curLive = liveRef.current;
    const resolvedText = typeof nextText === 'string' ? nextText : '';
    if (!resolvedText.trim()) {
      resetTracking();
      const cleared = { ...curLive, finalText: '', activeClause: '', lockedSegments: [], insertOffset: 0, isPolishing: false };
      liveRef.current = cleared; setLive(cleared);
      return { text: '', lockedSegments: [], insertOffset: 0 };
    }
    const prevCombined = splitTextForInlineRender(curLive.finalText, curLive.activeClause, curLive.insertOffset).combinedText;
    const nextLocked = resolvedText !== prevCombined
      ? extractLockedSegmentOnManualEdit(prevCombined, resolvedText, curLive.lockedSegments)
      : curLive.lockedSegments;
    const nextOffset = Number.isInteger(caretOffset) ? caretOffset : resolvedText.length;
    const nextLive = { ...curLive, finalText: resolvedText, activeClause: '', lockedSegments: nextLocked, insertOffset: nextOffset };
    liveRef.current = nextLive; setLive(nextLive);
    return { text: resolvedText, lockedSegments: nextLocked, insertOffset: nextOffset };
  }, []);

  const setInsertOffset = useCallback((/** @type {any} */ offset) => {
    if (Number.isInteger(offset)) setLive((/** @type {any} */ prev) => (prev.insertOffset === offset ? prev : { ...prev, insertOffset: offset }));
  }, []);

  const finalizeForSend = useCallback(async (/** @type {any} */ currentText, /** @type {any} */ cleanupLegacy) => {
    pausePolishRef.current?.invalidate(); trackingRef.current.segments.clear(); stopWaveTimer();
    const curLive = liveRef.current;
    const combinedLive = splitTextForInlineRender(curLive.finalText, curLive.activeClause, curLive.insertOffset).combinedText;
    let baseText = typeof currentText === 'string' ? (curLive.activeClause && currentText === curLive.finalText ? combinedLive : currentText) : combinedLive;
    const { pcm, stream, dict } = ioRef.current;
    ioRef.current.pcm = null; ioRef.current.stream = null; ioRef.current.dict = null;
    if (pcm) pcm.stop();
    if (stream || dict) {
      const fin = await (stream ? stream.finish() : dict.stop()).catch((/** @type {unknown} */ err) => { console.debug?.('[voice-inline] finish', err); return { text: '' }; });
      const rawFull = String(fin?.text || trackingRef.current.latestRaw || '').trim();
      const extra = extractUnconsumedTranscriptDelta(extractUnconsumedTranscriptDelta(rawFull, trackingRef.current.consumedRaw), curLive.activeClause);
      if (extra) baseText = insertTextAtOffset(baseText, extra, baseText.length).text;
    } else cleanupLegacy?.();
    const trimmed = String(baseText || '').trim();
    let finalText = trimmed;
    const shouldStructure = preferencesStore?.getSnapshot()?.voiceAutoStructure !== false;
    if (shouldStructure && trimmed && serverMode !== 'public-review' && (curLive.backend !== 'idle' || curLive.lockedSegments.length > 0 || stateRef.current.phase === 'recording')) {
      const res = await runtimeRef.current.requestPolish({ mode: 'submit', text: trimmed, hotwords: getCurrentHotwords(), lockedSegments: curLive.lockedSegments });
      if (res?.text) finalText = res.text;
    }
    stream?.confirmSent?.(); resetLiveDraft(); setLevels(idleLevels);
    if (stateRef.current.phase !== 'idle') dispatch({ type: 'COMMIT_SUCCESS' });
    return { text: finalText };
  }, [dispatch, getCurrentHotwords, idleLevels, resetLiveDraft, serverMode, setLevels, stateRef, stopWaveTimer]);

  const liveView = useMemo(() => {
    const split = splitTextForInlineRender(live.finalText, live.activeClause, live.insertOffset);
    return { ...live, combinedText: split.combinedText, hasDraft: split.hasDraft, hasContent: Boolean(split.combinedText.trim()) };
  }, [live]);
  const hasActiveInlineCapture = useCallback(() => Boolean(ioRef.current.pcm || ioRef.current.stream || ioRef.current.dict), []);
  return useMemo(() => ({
    liveView, hasActiveInlineCapture, startInlinePromptCapture, stopInlineCaptureAndCommit, cancelInlineCapture,
    pauseForManualEdit, syncManualEdit, setInsertOffset, finalizeForSend, resetLiveDraft, setHotwordsContextProvider,
  }), [liveView, hasActiveInlineCapture, startInlinePromptCapture, stopInlineCaptureAndCommit, cancelInlineCapture, pauseForManualEdit, syncManualEdit, setInsertOffset, finalizeForSend, resetLiveDraft, setHotwordsContextProvider]);
}
