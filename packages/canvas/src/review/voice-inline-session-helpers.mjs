// @ts-check
import {
  createPausePolishController,
  deterministicPausePolishClient,
  insertTextAtOffset,
  replaceFinalizedSegmentInText,
  splitTextForInlineRender,
} from './voice-companion-model.mjs';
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

/** 跨框切换后台独立闭包封口并写回旧框。 @param {Record<string, any>} params */
export function runDetachedBackgroundHandoff({
  pcm, stream, dict, oldLive, hotwords, serverMode, runtime, notifyFieldSink,
}) {
  const oldCaptureId = oldLive.captureId;
  const split = splitTextForInlineRender(oldLive.finalText, oldLive.activeClause, oldLive.insertOffset);
  const optimisticSpan = split.hasDraft
    ? { start: split.beforeText.length, end: split.beforeText.length + split.draftText.length, text: split.draftText }
    : null;
  const baseText = split.combinedText;
  if (oldCaptureId && baseText) notifyFieldSink(oldCaptureId, baseText);

  void (async () => {
    try {
      if (pcm) await (pcm.stopAsync ? pcm.stopAsync() : Promise.resolve(pcm.stop()));
      let tailText = '';
      if (stream) {
        const fin = await stream.finish().catch(() => ({ text: '' }));
        tailText = String(fin?.text || '').trim();
      } else if (dict) {
        const fin = await dict.stop().catch(() => ({ text: '' }));
        tailText = String(fin?.text || '').trim();
      }
      const merged = reconcileTailSegment(baseText, optimisticSpan, tailText, oldLive.insertOffset).trim();
      let finalText = merged;
      if (merged && serverMode !== 'public-review' && preferencesStore?.getSnapshot()?.voiceAutoPolish !== false) {
        const res = await runtime.requestPolish({
          mode: 'stop',
          text: merged,
          hotwords,
          lockedSegments: oldLive.lockedSegments,
          voiceAutoStructure: preferencesStore?.getSnapshot()?.voiceAutoStructure !== false,
        });
        if (res?.text) finalText = res.text;
      }
      if (oldCaptureId && finalText) notifyFieldSink(oldCaptureId, finalText);
    } catch (err) {
      console.debug?.('[voice-inline] background handoff failed', err);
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

