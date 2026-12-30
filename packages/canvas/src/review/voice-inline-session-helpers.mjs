// @ts-check
import { createStore } from '../lib/create-store.mjs';
import { isVoiceRecordingSupported } from './voice-audio.mjs';
import {
  createPausePolishController,
  deterministicPausePolishClient,
  insertTextAtOffset,
  replaceFinalizedSegmentInText,
  splitTextForInlineRender,
  startLocalStreamPcmCapture,
} from './voice-companion-model.mjs';
import { createVoiceLocalStreamClient } from './voice-local-stream-client.mjs';
import {
  handleBrowserDictationError,
  shouldAutoFinalizeDictationOnEnd,
  startBrowserDictation,
} from './voice-speech-recognition.mjs';
import { preferencesStore } from '../workspace/preferences.mjs';

export const SEND_LLM_PREEMPT_MS = 350;
export const UNDO_BADGE_AUTO_FADE_MS = 8000;

export const INITIAL_LIVE_VOICE = Object.freeze({
  captureId: /** @type {string | null} */ (null),
  inlineStatus: /** @type {'idle' | 'recording' | 'finalizing_asr' | 'polishing' | 'ready'} */ ('idle'),
  finalText: '',
  activeClause: '',
  lockedSegments: /** @type {readonly any[]} */ (Object.freeze([])),
  insertOffset: /** @type {number | null} */ (null),
  backend: 'idle',
  isFinalizingAsr: false,
  isPolishing: false,
  undoSnapshot: /** @type {{ captureId: string | null, rawText: string, polishedText: string, createdAt: number } | null} */ (null),
  redoSnapshot: /** @type {{ captureId: string | null, rawText: string, polishedText: string } | null} */ (null),
  canRetry: false,
  target: /** @type {string | null} */ (null),
});

/** @param {any} live */
export function computeLiveVoiceView(live) {
  const split = splitTextForInlineRender(live.finalText, live.activeClause, live.insertOffset);
  return {
    ...live,
    combinedText: split.combinedText,
    hasDraft: split.hasDraft,
    hasContent: Boolean(split.combinedText.trim()),
    canUndoPolish: Boolean(live.undoSnapshot?.rawText && live.finalText === live.undoSnapshot.polishedText),
    canRedoPolish: Boolean(live.redoSnapshot?.polishedText && live.finalText === live.redoSnapshot.rawText),
  };
}

export const INITIAL_LIVE_VOICE_VIEW = Object.freeze(computeLiveVoiceView(INITIAL_LIVE_VOICE));

/** @param {readonly number[]} idleLevels */
export function createVoiceTelemetryStore(idleLevels) {
  return createStore({
    levels: idleLevels,
    elapsedMs: 0,
    live: INITIAL_LIVE_VOICE_VIEW,
  });
}

/** @param {any} prev @param {Map<string, any>} segMap @param {string} segId @param {string} refinedText */
export function applyRefinedSegment(prev, segMap, segId, refinedText) {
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

/** 将停录/发送时乐观落位的一段未定稿灰字原地替换为 Pass-2 权威定稿文本（绝不重复拼接）。 */
export function reconcileTailSegment(/** @type {string} */ baseText, /** @type {{ start: number, end: number, text: string } | null} */ optimisticSpan, /** @type {string} */ pass2Tail, /** @type {number | null} */ insertOffset) {
  const tail = String(pass2Tail || '').trim();
  if (optimisticSpan && optimisticSpan.text && baseText.slice(optimisticSpan.start, optimisticSpan.end) === optimisticSpan.text) {
    if (!tail) return baseText;
    const prefix = baseText.slice(0, optimisticSpan.start);
    const suffix = baseText.slice(optimisticSpan.end);
    const inserted = insertTextAtOffset(`${prefix}${suffix}`, tail, prefix.length);
    return inserted.text;
  }
  if (!tail) return baseText;
  return insertTextAtOffset(baseText, tail, insertOffset).text;
}

/** 构建内联 750ms 停顿 Pass-2 切段 + 分层纠偏控制器。 @param {Record<string, any>} deps */
export function createInlinePauseController({ ioRef, liveRef, trackingRef, setLive, runtimeRef, getCurrentHotwords, applyGuardedUpdate }) {
  return createPausePolishController({
    finalizeSegmentFn: (/** @type {any} */ { segmentId }) => {
      const stream = ioRef.current.stream;
      if (!stream || typeof stream.finalizeSegment !== 'function') return null;
      return stream.finalizeSegment({ segmentId });
    },
    polishFn: (/** @type {any} */ params) => (
      preferencesStore?.getSnapshot()?.voiceAutoPolish === false
        ? Promise.resolve({ ok: true, text: '', source: 'bypass', degraded: false, runtimeState: 'disabled' })
        : runtimeRef.current.requestPolish(params)
    ),
    getContext: () => ({ hotwords: getCurrentHotwords(), lockedSegments: liveRef.current.lockedSegments }),
    onPolishingChange: (/** @type {boolean} */ isPolishing) => {
      setLive((/** @type {any} */ prev) => {
        if (prev.inlineStatus !== 'recording' && prev.inlineStatus !== 'polishing') return prev;
        if (prev.isPolishing === isPolishing) return prev;
        const next = { ...prev, isPolishing };
        liveRef.current = next;
        return next;
      });
    },
    onFinalize: (/** @type {string} */ finalizedClause, /** @type {any} */ meta) => {
      applyGuardedUpdate(() => {
        setLive((/** @type {any} */ prev) => {
          if (!finalizedClause) return prev.activeClause ? { ...prev, activeClause: '' } : prev;
          const inserted = insertTextAtOffset(prev.finalText, finalizedClause, prev.insertOffset);
          if (meta?.segmentId) {
            trackingRef.current.segments.set(meta.segmentId, {
              start: inserted.nextOffset - finalizedClause.length,
              end: inserted.nextOffset,
              text: finalizedClause,
            });
          }
          const next = { ...prev, finalText: inserted.text, activeClause: '', insertOffset: inserted.nextOffset };
          liveRef.current = next;
          return next;
        });
      });
    },
    onRefine: (/** @type {string} */ refinedText, /** @type {any} */ meta) => {
      applyGuardedUpdate(() => {
        setLive((/** @type {any} */ prev) => {
          const next = applyRefinedSegment(prev, trackingRef.current.segments, meta?.segmentId, refinedText);
          if (next !== prev) liveRef.current = next;
          return next;
        });
      });
    },
  });
}

/** 跨框切换后台独立闭包封口并写回旧框 @param {Record<string, any>} params */
export function runDetachedBackgroundHandoff({
  pcm, stream, dict, oldLive, hotwords, serverMode, runtime, notifyFieldSink, signal = undefined, onSettled = undefined,
}) {
  const oldCaptureId = oldLive.captureId;
  const split = splitTextForInlineRender(oldLive.finalText, oldLive.activeClause, oldLive.insertOffset);
  const optimisticSpan = split.hasDraft
    ? { start: split.beforeText.length, end: split.beforeText.length + split.draftText.length, text: split.draftText }
    : null;
  const baseText = split.combinedText;
  if (oldCaptureId && baseText && !signal?.aborted) notifyFieldSink(oldCaptureId, baseText);

  void (async () => {
    try {
      if (signal?.aborted) return;
      if (pcm) await (pcm.stopAsync ? pcm.stopAsync() : Promise.resolve(pcm.stop()));
      if (signal?.aborted) return;
      let tailText = '';
      if (stream) {
        const fin = await stream.finish({ signal }).catch(() => ({ text: '' }));
        tailText = String(fin?.text || '').trim();
      } else if (dict) {
        const fin = await dict.stop().catch(() => ({ text: '' }));
        tailText = String(fin?.text || '').trim();
      }
      if (signal?.aborted) return;
      const merged = reconcileTailSegment(baseText, optimisticSpan, tailText, oldLive.insertOffset).trim();
      let finalText = merged;
      if (merged && serverMode !== 'public-review' && preferencesStore?.getSnapshot()?.voiceAutoPolish !== false) {
        const res = await runtime.requestPolish({
          mode: 'stop',
          text: merged,
          hotwords,
          lockedSegments: oldLive.lockedSegments,
          voiceAutoStructure: preferencesStore?.getSnapshot()?.voiceAutoStructure !== false,
          signal,
        });
        if (res?.text) finalText = res.text;
      }
      if (!signal?.aborted && oldCaptureId && finalText) notifyFieldSink(oldCaptureId, finalText);
    } catch (err) {
      if (!signal?.aborted) console.debug?.('[voice-inline] background handoff failed', err);
    } finally {
      if (signal?.aborted) void stream?.dispose?.();
      else stream?.confirmSent?.();
      onSettled?.();
    }
  })();
}

/** 启动停录异步封口：冲刷 AudioWorklet -> Pass-2 末段定稿 -> 分层纠偏 -> 生成单步还原快照。 @param {Record<string, any>} deps @param {Record<string, any>} ctx */
export function launchGracefulStopFinalize(deps, ctx) {
  const { liveRef, trackingRef, finalizeRef, runtimeRef, serverMode, setLive, applyGuardedUpdate, scheduleUndoAutoFade } = deps;
  const { pcm, stream, dict, captureId, startVersion, resolvedText, optimisticSpan, insertOffset, hotwords } = ctx;
  const polishAbort = new AbortController();
  const entry = {
    captureId,
    readyPass2Text: resolvedText,
    abortPolish: () => polishAbort.abort(),
    promise: /** @type {Promise<{ text: string, rawText: string }>} */ (Promise.resolve({ text: resolvedText, rawText: resolvedText })),
  };
  entry.promise = (async () => {
    try {
      if (pcm) await (pcm.stopAsync ? pcm.stopAsync() : Promise.resolve(pcm.stop()));
      let tailText = '';
      let failedStream = false;
      if (stream) {
        try { tailText = String((await stream.finish())?.text || '').trim(); }
        catch { failedStream = true; }
      } else if (dict) {
        tailText = String((await dict.stop().catch(() => ({ text: '' })))?.text || '').trim();
      }
      if (failedStream) {
        setLive((/** @type {any} */ prev) => {
          if (prev.captureId !== captureId) return prev;
          const next = { ...prev, inlineStatus: 'ready', isFinalizingAsr: false, isPolishing: false, canRetry: Boolean(stream?.hasRetryableAudio?.()) };
          liveRef.current = next;
          return next;
        });
        return { text: liveRef.current.finalText || resolvedText, rawText: resolvedText };
      }
      let rawAsrText = liveRef.current.finalText || resolvedText;
      if (trackingRef.current.manualVersion === startVersion && liveRef.current.captureId === captureId) {
        rawAsrText = reconcileTailSegment(resolvedText, optimisticSpan, tailText, insertOffset).trim() || resolvedText;
        entry.readyPass2Text = rawAsrText;
        applyGuardedUpdate(() => {
          setLive((/** @type {any} */ prev) => {
            if (prev.captureId !== captureId || trackingRef.current.manualVersion !== startVersion) return prev;
            const next = { ...prev, finalText: rawAsrText, insertOffset: rawAsrText.length, inlineStatus: 'polishing', isFinalizingAsr: false, isPolishing: true, canRetry: false };
            liveRef.current = next;
            return next;
          });
        });
      } else { entry.readyPass2Text = rawAsrText; }

      let finalText = rawAsrText;
      const autoPolish = preferencesStore?.getSnapshot()?.voiceAutoPolish !== false;
      const autoStructure = preferencesStore?.getSnapshot()?.voiceAutoStructure !== false;
      if (autoPolish && rawAsrText && serverMode !== 'public-review' && trackingRef.current.manualVersion === startVersion && liveRef.current.captureId === captureId) {
        const res = await runtimeRef.current.requestPolish({ mode: 'stop', text: rawAsrText, hotwords, lockedSegments: liveRef.current.lockedSegments, voiceAutoStructure: autoStructure, signal: polishAbort.signal });
        if (res?.ok && res.text && trackingRef.current.manualVersion === startVersion && liveRef.current.captureId === captureId) finalText = res.text;
      }
      if (liveRef.current.captureId === captureId) {
        const changedByPolish = finalText !== rawAsrText && trackingRef.current.manualVersion === startVersion;
        const nextUndo = changedByPolish ? { captureId, rawText: rawAsrText, polishedText: finalText, createdAt: Date.now() } : null;
        applyGuardedUpdate(() => {
          setLive((/** @type {any} */ prev) => {
            if (prev.captureId !== captureId) return prev;
            const appliedText = trackingRef.current.manualVersion === startVersion ? finalText : prev.finalText;
            const next = { ...prev, finalText: appliedText, insertOffset: appliedText.length, inlineStatus: 'ready', isFinalizingAsr: false, isPolishing: false, undoSnapshot: nextUndo, redoSnapshot: null };
            liveRef.current = next;
            return next;
          });
          if (nextUndo) scheduleUndoAutoFade(captureId);
        });
      }
      return { text: finalText, rawText: rawAsrText };
    } finally {
      if (finalizeRef.current === entry) finalizeRef.current = null;
    }
  })();
  finalizeRef.current = entry;
}

/** 统一发送出口（ready 0ms 原样发出 / 封口中 350ms 抢占 / 录音中极速冲刷 Pass-2 + Tier-1）。 @param {Record<string, any>} deps @param {any} currentText @param {any} cleanupLegacy */
export async function executeInlineFinalizeForSend(deps, currentText, cleanupLegacy) {
  const { liveRef, ioRef, finalizeRef, lastClientRef, pausePolishRef, trackingRef, runtimeRef, stateRef, serverMode, stopWaveTimer, getCurrentHotwords, resetLiveDraft, setLevels, idleLevels, dispatch } = deps;
  const curLive = liveRef.current;
  const { pcm, stream, dict } = ioRef.current;
  const hasActiveIo = Boolean(pcm || stream || dict);

  if (!hasActiveIo && !finalizeRef.current) {
    cleanupLegacy?.();
    const verbatim = String(typeof currentText === 'string' ? currentText : curLive.finalText || '').trim();
    lastClientRef.current?.confirmSent?.();
    resetLiveDraft();
    setLevels(idleLevels);
    if (stateRef.current.phase !== 'idle') dispatch({ type: 'COMMIT_SUCCESS' });
    return { text: verbatim };
  }

  if (!hasActiveIo && finalizeRef.current) {
    const inflight = finalizeRef.current;
    let resolved = String(typeof currentText === 'string' ? currentText : curLive.finalText || '').trim();
    const preemptTimer = setTimeout(() => { inflight.abortPolish?.(); }, SEND_LLM_PREEMPT_MS);
    try {
      const fin = await inflight.promise;
      if (typeof fin?.text === 'string' && fin.text.trim()) resolved = fin.text.trim();
      else if (inflight.readyPass2Text) resolved = inflight.readyPass2Text.trim();
    } catch { if (inflight.readyPass2Text) resolved = inflight.readyPass2Text.trim(); }
    finally { clearTimeout(preemptTimer); }
    lastClientRef.current?.confirmSent?.();
    resetLiveDraft();
    setLevels(idleLevels);
    if (stateRef.current.phase !== 'idle') dispatch({ type: 'COMMIT_SUCCESS' });
    return { text: resolved };
  }

  pausePolishRef.current?.invalidate();
  trackingRef.current.captureEpoch = (trackingRef.current.captureEpoch ?? 0) + 1;
  trackingRef.current.starting = false;
  trackingRef.current.segments.clear();
  stopWaveTimer();
  ioRef.current.pcm = null;
  ioRef.current.stream = null;
  ioRef.current.dict = null;

  const split = splitTextForInlineRender(curLive.finalText, curLive.activeClause, curLive.insertOffset);
  const optimisticSpan = split.hasDraft ? { start: split.beforeText.length, end: split.beforeText.length + split.draftText.length, text: split.draftText } : null;
  const baseText = typeof currentText === 'string' ? (curLive.activeClause && currentText === curLive.finalText ? split.combinedText : currentText) : split.combinedText;

  if (pcm) await (pcm.stopAsync ? pcm.stopAsync() : Promise.resolve(pcm.stop()));
  let tailText = '';
  if (stream) tailText = String((await stream.finish().catch(() => ({ text: '' })))?.text || '').trim();
  else if (dict) tailText = String((await dict.stop().catch(() => ({ text: '' })))?.text || '').trim();
  const merged = reconcileTailSegment(baseText, optimisticSpan, tailText, curLive.insertOffset).trim();
  let finalText = merged;
  if (merged && serverMode !== 'public-review' && preferencesStore?.getSnapshot()?.voiceAutoPolish !== false) {
    const abortCtrl = new AbortController();
    const timer = setTimeout(() => abortCtrl.abort(), SEND_LLM_PREEMPT_MS);
    try {
      const res = await runtimeRef.current.requestPolish({ mode: 'pause', text: merged, hotwords: getCurrentHotwords(), lockedSegments: curLive.lockedSegments, voiceAutoStructure: false, signal: abortCtrl.signal });
      finalText = (res?.ok && res.text) ? res.text : (deterministicPausePolishClient(merged) || merged);
    } catch { finalText = deterministicPausePolishClient(merged) || merged; }
    finally { clearTimeout(timer); }
  }
  stream?.confirmSent?.();
  resetLiveDraft();
  setLevels(idleLevels);
  if (stateRef.current.phase !== 'idle') dispatch({ type: 'COMMIT_SUCCESS' });
  return { text: finalText };
}

/** 执行内联流式启动并按 captureEpoch 在每段 await 后拦截迟到复活 @param {Record<string, any>} deps @param {Record<string, any>} req */
export async function executeInlinePromptCaptureStart(deps, req) {
  const {
    ioRef, liveRef, trackingRef, runtimeRef, pausePolishRef, stateRef, serverMode, browserDictationSupported,
    getCurrentHotwords, notifyFieldSink, clearUndoFadeTimer, resetTracking, stopWaveTimer, startWaveTimer,
    setLive, setLevels, updatePartial, pauseForManualEdit, cancelInlineCapture, dispatch, onFallbackRef, statusRef,
  } = deps;
  const { id, captureId = null, targetKind, replyNoteId, sceneTabId, anchor, draftText, insertOffset } = req;
  if (trackingRef.current.starting) return { ok: false, busy: true };
  if (ioRef.current.pcm || ioRef.current.stream || ioRef.current.dict) {
    const { pcm, stream, dict } = ioRef.current;
    stopWaveTimer(); pausePolishRef.current?.invalidate();
    ioRef.current.pcm = null; ioRef.current.stream = null; ioRef.current.dict = null;
    const handoffAbort = new AbortController();
    trackingRef.current.handoffAborts.add(handoffAbort);
    runDetachedBackgroundHandoff({
      pcm, stream, dict, oldLive: liveRef.current, hotwords: getCurrentHotwords(), serverMode,
      runtime: runtimeRef.current, notifyFieldSink, signal: handoffAbort.signal,
      onSettled: () => trackingRef.current.handoffAborts.delete(handoffAbort),
    });
    if (stateRef.current.phase === 'recording') dispatch({ type: 'DISMISS' });
  }
  resetTracking(); clearUndoFadeTimer();
  trackingRef.current.finalize?.abortPolish?.(); trackingRef.current.finalize = null;
  const myEpoch = ++trackingRef.current.captureEpoch;
  trackingRef.current.starting = true;

  try {
    const resolvedCaptureId = captureId ?? id ?? null;
    const seedText = typeof draftText === 'string' ? draftText : liveRef.current.finalText;
    const seedOffset = Number.isInteger(insertOffset) ? insertOffset : seedText.length;
    const target = targetKind === 'reply' ? 'reply' : targetKind === 'new' ? 'new' : (String(resolvedCaptureId || '').includes(':followup:') || String(resolvedCaptureId || '').includes(':card:') ? 'followup' : 'composer');
    setLive({ ...INITIAL_LIVE_VOICE, captureId: resolvedCaptureId, inlineStatus: 'recording', finalText: seedText, lockedSegments: liveRef.current.captureId === resolvedCaptureId ? liveRef.current.lockedSegments : [], insertOffset: seedOffset, target });

    const localVoiceEnabled = preferencesStore?.getSnapshot()?.localVoiceEnabled !== false;
    const streamStatus = localVoiceEnabled ? await runtimeRef.current.checkAndPrepareStream() : { state: 'disabled' };
    if (myEpoch !== trackingRef.current.captureEpoch) return { ok: false, cancelled: true };
    if (localVoiceEnabled) void runtimeRef.current.checkAndPreparePolish();

    if (localVoiceEnabled && streamStatus?.state === 'ready' && isVoiceRecordingSupported()) {
      /** @type {any} */ let client = null;
      /** @type {any} */ let pcm = null;
      try {
        client = createVoiceLocalStreamClient({
          chunkFormat: 'pcm_s16le',
          onPartial: (/** @type {any} */ partial) => { if (ioRef.current.stream === client) updatePartial(partial); },
          onError: (/** @type {any} */ _err, /** @type {any} */ info) => { if (ioRef.current.stream === client && !info?.transient) setLive((/** @type {any} */ prev) => ({ ...prev, canRetry: Boolean(info?.canRetry) })); },
        });
        await client.start();
        if (myEpoch !== trackingRef.current.captureEpoch) {
          await client.dispose().catch((/** @type {unknown} */ err) => { console.debug?.('[voice-inline] dispose cancelled client', err); });
          return { ok: false, cancelled: true };
        }
        pcm = await startLocalStreamPcmCapture({
          onChunk: (/** @type {any} */ samples) => { if (ioRef.current.stream === client) void client.pushAudioChunk(samples).catch((/** @type {unknown} */ err) => { console.debug?.('[voice-inline] pushChunk', err); }); },
          onLevels: (/** @type {any} */ nextLevels) => setLevels(nextLevels),
          onTrackEnded: () => { if (ioRef.current.pcm === pcm) pauseForManualEdit(null, null, null, { statusNotice: '麦克风已断开，已保留当前文稿' }); },
        });
        if (myEpoch !== trackingRef.current.captureEpoch) {
          pcm?.cancel?.();
          await client.dispose().catch((/** @type {unknown} */ err) => { console.debug?.('[voice-inline] dispose cancelled client', err); });
          return { ok: false, cancelled: true };
        }
        if (ioRef.current.lastClient && ioRef.current.lastClient !== client) void ioRef.current.lastClient.dispose?.();
        ioRef.current.stream = client; ioRef.current.pcm = pcm; ioRef.current.lastClient = client;
        trackingRef.current.starting = false;
        setLive((/** @type {any} */ prev) => ({ ...prev, captureId: resolvedCaptureId, backend: 'local-stream', inlineStatus: 'recording' }));
        dispatch({ type: 'START', id, captureId: resolvedCaptureId, targetKind, replyNoteId, sceneTabId, anchor, draftText: seedText, startedAt: Date.now() });
        return { ok: true, backend: 'local-stream' };
      } catch {
        pcm?.cancel?.();
        if (client) void client.dispose?.();
        if (myEpoch !== trackingRef.current.captureEpoch) return { ok: false, cancelled: true };
        cancelInlineCapture();
      }
    }

    if (myEpoch !== trackingRef.current.captureEpoch) return { ok: false, cancelled: true };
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
        ioRef.current.dict = dict; trackingRef.current.starting = false; startWaveTimer();
        setLive((/** @type {any} */ prev) => ({ ...prev, captureId: resolvedCaptureId, backend: 'browser-dictation', inlineStatus: 'recording' }));
        dispatch({ type: 'START', id, captureId: resolvedCaptureId, targetKind, replyNoteId, sceneTabId, anchor, draftText: seedText, startedAt: Date.now() });
        return { ok: true, backend: 'browser-dictation' };
      } catch { cancelInlineCapture(); }
    }
    return null;
  } finally {
    if (myEpoch === trackingRef.current.captureEpoch) trackingRef.current.starting = false;
  }
}

