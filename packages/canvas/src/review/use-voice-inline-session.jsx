// @ts-check
import { useCallback, useMemo, useRef, useState } from 'react';
import { VOICE_WAVE_BARS, isVoiceRecordingSupported } from './voice-audio.mjs';
import {
  createPausePolishController,
  createVoiceRuntimeCoordinator,
  extractLockedSegmentOnManualEdit,
  extractUnconsumedTranscriptDelta,
  insertTextAtOffset,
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
  finalText: '',
  activeClause: '',
  lockedSegments: /** @type {readonly any[]} */ (Object.freeze([])),
  insertOffset: null,
  backend: 'idle',
  isPolishing: false,
  target: null,
});

/**
 * 随行语音「音字同框」流式会话控制器：
 * - 统一管理 Wave 1 本地流式 ASR 客户端、0.9s 停顿顺句防抖、热词上下文与 `lockedSegments` 手改保护；
 * - 运行时未安装/下载中时后台静默触发 `prepare` 并平滑降级为浏览器实时听写（共享同一套音字同框与顺句状态）。
 */
export function useVoiceInlineSession(/** @type {any} */ {
  serverMode = 'local',
  currentSceneTabId = null,
  browserDictationSupported = false,
  stateRef,
  dispatch,
  setLevels,
  idleLevels,
  onCommitRef,
  onFallbackRef,
  statusRef,
  onStopRequested,
}) {
  const [live, setLive] = useState(/** @type {any} */ (INITIAL_LIVE_VOICE));
  const liveRef = useRef(live);
  liveRef.current = live;

  const pcmCaptureRef = useRef(/** @type {any} */ (null));
  const streamClientRef = useRef(/** @type {any} */ (null));
  const dictationRef = useRef(/** @type {any} */ (null));
  const waveTimerRef = useRef(/** @type {any} */ (null));
  const hotwordsProviderRef = useRef(/** @type {any} */ (null));
  const consumedRawRef = useRef('');
  const latestRawRef = useRef('');
  const runtimeRef = useRef(/** @type {any} */ (null));
  if (!runtimeRef.current) {
    runtimeRef.current = createVoiceRuntimeCoordinator({ isPublicReview: serverMode === 'public-review' });
  }

  const setHotwordsContextProvider = useCallback((/** @type {any} */ fn) => {
    hotwordsProviderRef.current = typeof fn === 'function' ? fn : null;
  }, []);

  const getCurrentHotwords = useCallback(() => {
    try {
      const ctx = hotwordsProviderRef.current?.() || {};
      return extractVoiceHotwords({ sceneTitle: currentSceneTabId || '', ...ctx });
    } catch {
      return extractVoiceHotwords({});
    }
  }, [currentSceneTabId]);

  const pausePolishRef = useRef(/** @type {any} */ (null));
  if (!pausePolishRef.current) {
    pausePolishRef.current = createPausePolishController({
      polishFn: (/** @type {any} */ params) => {
        if (preferencesStore?.getSnapshot()?.voiceAutoPolish === false) {
          return Promise.resolve({
            ok: true,
            text: params.text,
            source: 'bypass',
            degraded: false,
            runtimeState: 'disabled',
          });
        }
        return runtimeRef.current.requestPolish(params);
      },
      getContext: () => ({ hotwords: getCurrentHotwords(), lockedSegments: liveRef.current.lockedSegments }),
      onPolishingChange: (/** @type {any} */ isPolishing) => setLive((/** @type {any} */ prev) => (prev.isPolishing === isPolishing ? prev : { ...prev, isPolishing })),
      onFinalize: (/** @type {any} */ finalizedClause, /** @type {any} */ meta) => {
        if (meta?.rawSnapshot) consumedRawRef.current = meta.rawSnapshot;
        setLive((/** @type {any} */ prev) => {
          if (!finalizedClause) return prev.activeClause ? { ...prev, activeClause: '' } : prev;
          const inserted = insertTextAtOffset(prev.finalText, finalizedClause, prev.insertOffset);
          return { ...prev, finalText: inserted.text, activeClause: '', insertOffset: inserted.nextOffset };
        });
      },
    });
  }

  const stopWaveTimer = useCallback(() => {
    if (waveTimerRef.current) {
      clearInterval(waveTimerRef.current);
      waveTimerRef.current = null;
    }
  }, []);

  const startWaveTimer = useCallback(() => {
    stopWaveTimer();
    let step = 0;
    waveTimerRef.current = setInterval(() => {
      step += 1;
      setLevels(Array.from({ length: VOICE_WAVE_BARS }, (_, i) => (
        0.22 + 0.16 * (0.5 + 0.5 * Math.sin(step * 0.45 + i * 0.7))
      )));
    }, 160);
  }, [setLevels, stopWaveTimer]);

  const cancelInlineCapture = useCallback(() => {
    stopWaveTimer();
    pausePolishRef.current?.invalidate();
    consumedRawRef.current = '';
    latestRawRef.current = '';
    const pcm = pcmCaptureRef.current; pcmCaptureRef.current = null;
    if (pcm) pcm.cancel();
    const streamClient = streamClientRef.current; streamClientRef.current = null;
    if (streamClient) void streamClient.cancel();
    const dict = dictationRef.current; dictationRef.current = null;
    if (dict) dict.cancel();
  }, [stopWaveTimer]);

  const resetLiveDraft = useCallback(() => {
    pausePolishRef.current?.invalidate();
    consumedRawRef.current = '';
    latestRawRef.current = '';
    setLive(INITIAL_LIVE_VOICE);
  }, []);

  const updatePartial = useCallback((/** @type {any} */ cumulativeText) => {
    const raw = typeof cumulativeText === 'string' ? cumulativeText.trim() : '';
    latestRawRef.current = raw;
    const delta = extractUnconsumedTranscriptDelta(raw, consumedRawRef.current);
    setLive((/** @type {any} */ prev) => (prev.activeClause === delta ? prev : { ...prev, activeClause: delta }));
    pausePolishRef.current?.schedule(delta, raw);
  }, []);

  const startInlinePromptCapture = useCallback(async (/** @type {any} */ { id, targetKind, replyNoteId, sceneTabId, anchor, draftText, insertOffset }) => {
    consumedRawRef.current = '';
    latestRawRef.current = '';
    const seedText = typeof draftText === 'string' ? draftText : liveRef.current.finalText;
    const seedOffset = Number.isInteger(insertOffset) ? insertOffset : seedText.length;
    const target = String(id || '').includes(':followup:') ? 'followup' : 'composer';
    setLive((/** @type {any} */ prev) => ({ ...prev, finalText: seedText, activeClause: '', insertOffset: seedOffset, target, isPolishing: false }));
    const localVoiceEnabled = preferencesStore?.getSnapshot()?.localVoiceEnabled !== false;
    const streamStatus = localVoiceEnabled ? await runtimeRef.current.checkAndPrepareStream() : { state: 'disabled' };
    if (localVoiceEnabled) void runtimeRef.current.checkAndPreparePolish();

    if (localVoiceEnabled && streamStatus?.state === 'ready' && isVoiceRecordingSupported()) {
      try {
        const client = createVoiceLocalStreamClient({
          onPartial: (/** @type {any} */ partial) => { if (streamClientRef.current === client) updatePartial(partial); },
          onError: () => { if (streamClientRef.current === client) cancelInlineCapture(); },
        });
        await client.start();
        const pcm = await startLocalStreamPcmCapture({
          onChunk: (/** @type {any} */ chunk) => { if (streamClientRef.current === client) void client.pushAudioChunk(chunk).catch((/** @type {unknown} */ err) => { console.debug?.("[voice-inline] push", err); }); },
          onLevels: (/** @type {any} */ nextLevels) => setLevels(nextLevels),
          onTrackEnded: () => { if (streamClientRef.current === client && stateRef.current.phase === 'recording') onStopRequested?.(); },
        });
        streamClientRef.current = client;
        pcmCaptureRef.current = pcm;
        setLive((/** @type {any} */ prev) => ({ ...prev, backend: 'local-stream' }));
        dispatch({ type: 'START', id, targetKind, replyNoteId, sceneTabId, anchor, draftText: seedText, startedAt: Date.now() });
        return { ok: true, backend: 'local-stream' };
      } catch {
        cancelInlineCapture();
      }
    }

    if (browserDictationSupported) {
      try {
        const dict = startBrowserDictation({
          onTranscript: (/** @type {any} */ { text: t }) => { if (dictationRef.current === dict) updatePartial(t); },
          onError: (/** @type {any} */ { message }) => {
            if (dictationRef.current !== dict) return;
            handleBrowserDictationError({
              snapshot: stateRef.current, message,
              cleanupCapture: () => { cancelInlineCapture(); setLevels(idleLevels); },
              onDismiss: () => dispatch({ type: 'DISMISS' }),
              onFallbackToText: (/** @type {any} */ snap) => onFallbackRef.current?.(snap),
              onStatus: (/** @type {any} */ msg) => statusRef.current?.(msg),
            });
          },
          onEnd: () => {
            if (dictationRef.current === dict && shouldAutoFinalizeDictationOnEnd(stateRef.current)) onStopRequested?.();
          },
        });
        dictationRef.current = dict;
        startWaveTimer();
        setLive((/** @type {any} */ prev) => ({ ...prev, backend: 'browser-dictation' }));
        dispatch({ type: 'START', id, targetKind, replyNoteId, sceneTabId, anchor, draftText: seedText, startedAt: Date.now() });
        return { ok: true, backend: 'browser-dictation' };
      } catch {
        cancelInlineCapture();
      }
    }
    return null;
  }, [browserDictationSupported, cancelInlineCapture, dispatch, idleLevels, onFallbackRef, onStopRequested, setLevels, startWaveTimer, stateRef, statusRef, updatePartial]);

  const stopInlineCaptureAndCommit = useCallback(async (/** @type {any} */ currentSnapshot) => {
    if (!pcmCaptureRef.current && !streamClientRef.current && !(dictationRef.current && currentSnapshot.targetKind === 'prompt')) {
      return false;
    }
    stopWaveTimer();
    pausePolishRef.current?.consumePending();
    const pcm = pcmCaptureRef.current; pcmCaptureRef.current = null;
    if (pcm) pcm.stop();
    const streamClient = streamClientRef.current; streamClientRef.current = null;
    const dict = dictationRef.current; dictationRef.current = null;
    let rawFull = '';
    if (streamClient) {
      const fin = await streamClient.finish().catch((/** @type {unknown} */ err) => { console.debug?.("[voice-inline] finish", err); return { text: '' }; });
      rawFull = String(fin?.text || latestRawRef.current || '').trim();
    } else if (dict) {
      const fin = await dict.stop().catch((/** @type {unknown} */ err) => { console.debug?.("[voice-inline] finish", err); return { text: '' }; });
      rawFull = String(fin?.text || latestRawRef.current || '').trim();
    }
    const tailDelta = extractUnconsumedTranscriptDelta(rawFull, consumedRawRef.current);
    const merged = tailDelta ? insertTextAtOffset(liveRef.current.finalText, tailDelta, liveRef.current.insertOffset).text : liveRef.current.finalText;
    const trimmed = String(merged || '').trim();
    setLevels(idleLevels);
    if (trimmed && currentSnapshot.targetKind === 'prompt') {
      const shouldStructure = preferencesStore?.getSnapshot()?.voiceAutoStructure !== false;
      const polished = shouldStructure
        ? await runtimeRef.current.requestPolish({
          mode: 'submit', text: trimmed, hotwords: getCurrentHotwords(), lockedSegments: liveRef.current.lockedSegments,
        })
        : { text: trimmed };
      await onCommitRef.current?.({ snapshot: currentSnapshot, summary: polished.text || trimmed, transcript: trimmed, attachment: null });
      streamClient?.confirmSent?.();
      resetLiveDraft();
      dispatch({ type: 'COMMIT_SUCCESS' });
      return true;
    }
    resetLiveDraft();
    dispatch({ type: 'DISMISS' });
    return true;
  }, [dispatch, getCurrentHotwords, idleLevels, onCommitRef, resetLiveDraft, setLevels, stopWaveTimer]);

  const pauseForManualEdit = useCallback((/** @type {any} */ nextText = null, /** @type {any} */ caretOffset = null) => {
    const curLive = liveRef.current;
    const prevCombined = splitTextForInlineRender(curLive.finalText, curLive.activeClause, curLive.insertOffset).combinedText;
    const resolvedText = typeof nextText === 'string' ? nextText : prevCombined;
    if (stateRef.current.phase === 'recording') {
      cancelInlineCapture();
      setLevels(idleLevels);
      dispatch({ type: 'DISMISS' });
    }
    const nextLocked = nextText !== null
      ? extractLockedSegmentOnManualEdit(prevCombined, resolvedText, curLive.lockedSegments)
      : curLive.lockedSegments;
    const nextOffset = Number.isInteger(caretOffset) ? caretOffset : resolvedText.length;
    setLive((/** @type {any} */ prev) => ({
      ...prev, finalText: resolvedText, activeClause: '', lockedSegments: nextLocked,
      insertOffset: nextOffset, backend: 'idle', isPolishing: false,
    }));
    return { text: resolvedText, lockedSegments: nextLocked, insertOffset: nextOffset };
  }, [cancelInlineCapture, dispatch, idleLevels, setLevels, stateRef]);

  const setInsertOffset = useCallback((/** @type {any} */ offset) => {
    if (!Number.isInteger(offset)) return;
    setLive((/** @type {any} */ prev) => (prev.insertOffset === offset ? prev : { ...prev, insertOffset: offset }));
  }, []);

  const finalizeForSend = useCallback(async (/** @type {any} */ currentText, /** @type {any} */ cleanupLegacy) => {
    pausePolishRef.current?.invalidate();
    stopWaveTimer();
    const curLive = liveRef.current;
    let baseText = typeof currentText === 'string'
      ? currentText
      : splitTextForInlineRender(curLive.finalText, curLive.activeClause, curLive.insertOffset).combinedText;
    const activeStream = streamClientRef.current; streamClientRef.current = null;
    const activeDict = dictationRef.current; dictationRef.current = null;
    const activePcm = pcmCaptureRef.current; pcmCaptureRef.current = null;
    if (activePcm) activePcm.stop();
    if (activeStream) {
      const fin = await activeStream.finish().catch((/** @type {unknown} */ err) => { console.debug?.("[voice-inline] finish", err); return { text: '' }; });
      const rawFull = String(fin?.text || latestRawRef.current || '').trim();
      const tailDelta = extractUnconsumedTranscriptDelta(rawFull, consumedRawRef.current);
      const extra = extractUnconsumedTranscriptDelta(tailDelta, curLive.activeClause);
      if (extra) baseText = insertTextAtOffset(baseText, extra, baseText.length).text;
    } else if (activeDict) {
      const fin = await activeDict.stop().catch((/** @type {unknown} */ err) => { console.debug?.("[voice-inline] finish", err); return { text: '' }; });
      const rawFull = String(fin?.text || latestRawRef.current || '').trim();
      const tailDelta = extractUnconsumedTranscriptDelta(rawFull, consumedRawRef.current);
      const extra = extractUnconsumedTranscriptDelta(tailDelta, curLive.activeClause);
      if (extra) baseText = insertTextAtOffset(baseText, extra, baseText.length).text;
    } else {
      cleanupLegacy?.();
    }
    const trimmed = String(baseText || '').trim();
    let finalText = trimmed;
    const shouldStructure = preferencesStore?.getSnapshot()?.voiceAutoStructure !== false;
    if (shouldStructure && trimmed && serverMode !== 'public-review' && (curLive.backend !== 'idle' || curLive.lockedSegments.length > 0 || stateRef.current.phase === 'recording')) {
      const res = await runtimeRef.current.requestPolish({
        mode: 'submit', text: trimmed, hotwords: getCurrentHotwords(), lockedSegments: curLive.lockedSegments,
      });
      if (res?.text) finalText = res.text;
    }
    activeStream?.confirmSent?.();
    resetLiveDraft();
    setLevels(idleLevels);
    if (stateRef.current.phase !== 'idle') dispatch({ type: 'COMMIT_SUCCESS' });
    return { text: finalText };
  }, [dispatch, getCurrentHotwords, idleLevels, resetLiveDraft, serverMode, setLevels, stateRef, stopWaveTimer]);

  const liveView = useMemo(() => {
    const split = splitTextForInlineRender(live.finalText, live.activeClause, live.insertOffset);
    return {
      ...live,
      combinedText: split.combinedText,
      hasDraft: split.hasDraft,
      hasContent: Boolean(split.combinedText.trim() || live.lockedSegments.length > 0),
    };
  }, [live]);

  const hasActiveInlineCapture = useCallback(() => Boolean(pcmCaptureRef.current || streamClientRef.current || dictationRef.current), []);
  return useMemo(() => ({
    liveView, hasActiveInlineCapture, startInlinePromptCapture, stopInlineCaptureAndCommit, cancelInlineCapture,
    pauseForManualEdit, setInsertOffset, finalizeForSend, resetLiveDraft, setHotwordsContextProvider,
  }), [liveView, hasActiveInlineCapture, startInlinePromptCapture, stopInlineCaptureAndCommit, cancelInlineCapture, pauseForManualEdit, setInsertOffset, finalizeForSend, resetLiveDraft, setHotwordsContextProvider]);
}
