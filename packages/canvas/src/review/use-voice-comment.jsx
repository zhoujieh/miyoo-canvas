// @ts-check
import { useCallback, useEffect, useMemo, useReducer, useRef, useState, useSyncExternalStore } from 'react';
import { projectUrl, withPageTokenHeaders } from '../lib/project-path.mjs';
import { VOICE_API, buildAnnotationMediaPath } from './voice-api.mjs';
import { safeRandomUUID } from '@miyoo/schema/uuid';
import { useStoreSelector } from '../lib/create-store.mjs';
import { preferencesStore } from '../workspace/preferences.mjs';
import { useOutsidePointerDown } from '../ui/use-overlay-dismiss';
import {
  VOICE_MAX_BYTES, VOICE_MAX_DURATION_MS, VOICE_MIN_DURATION_MS, VOICE_WARN_DURATION_MS, VOICE_WAVE_BARS,
  audioExtForMime, isVoiceRecordingSupported, normalizeBaseAudioMime, startVoiceCapture, transcodeAudioBlobToWav,
} from './voice-audio.mjs';
import { INITIAL_BROWSER_STT_STATUS, browserSttClient, browserSttStore } from './voice-browser-stt.mjs';
import {
  INITIAL_VOICE_COMMENT_STATE, VOICE_MODEL_DOWNLOAD_FAILED_MESSAGE, VOICE_MODEL_DOWNLOADING_MESSAGE,
  executeVoiceSummarizeFlow, reduceVoiceComment, resolveVoiceAvailability, resolveWaitingForModelTransition,
  shouldShowVoiceBeacon, startCompanionDictationSafely, stopCompanionDictationSafely,
} from './voice-comment-model.mjs';
import { useVoiceInlineSession } from './use-voice-inline-session';
import { createVoiceTelemetryStore } from './voice-inline-session-helpers.mjs';
import { finalizeBrowserDictation, handleBrowserDictationError, isBrowserDictationSupported, shouldAutoFinalizeDictationOnEnd, startBrowserDictation } from './voice-speech-recognition.mjs';

const DEFAULT_PREFS = Object.freeze({
  commentDefaultInput: 'text',
  voiceApiConfig: { apiBaseUrl: '', apiKey: '', model: '' },
});
const subscribePrefs = (/** @type {any} */ listener) => (preferencesStore ? preferencesStore.subscribe(listener) : () => {});
const getPrefsSnapshot = () => (preferencesStore ? preferencesStore.getSnapshot() : DEFAULT_PREFS);
const getServerPrefsSnapshot = () => DEFAULT_PREFS;
const subscribeBrowserStt = (/** @type {any} */ listener) => browserSttStore.subscribe(listener);
const getBrowserSttSnapshot = () => browserSttStore.getSnapshot();
const getServerBrowserSttSnapshot = () => INITIAL_BROWSER_STT_STATUS;
const IDLE_LEVELS = Object.freeze(new Array(VOICE_WAVE_BARS).fill(0.18));

export function useVoiceComment(/** @type {any} */ {
  serverMode = 'local',
  voiceSummarizeEnabled = false,
  voiceSummarizeProtocol = null,
  voiceSttSource = 'none',
  browserStt = null,
  currentSceneTabId = null,
  mode = 'preview',
  onCommitVoice,
  onFallbackToText,
  onJumpToVoice,
  showTransientStatus,
}) {
  const prefs = useSyncExternalStore(subscribePrefs, getPrefsSnapshot, getServerPrefsSnapshot);
  const browserSttStatus = useSyncExternalStore(subscribeBrowserStt, getBrowserSttSnapshot, getServerBrowserSttSnapshot);
  useEffect(() => {
    if (serverMode === 'public-review') {
      browserSttStore.hydrate({ enabled: false });
      return;
    }
    if (browserStt && typeof browserStt === 'object') {
      browserSttStore.hydrate(browserStt);
    }
  }, [serverMode, browserStt]);
  const [state, dispatch] = useReducer(reduceVoiceComment, INITIAL_VOICE_COMMENT_STATE);
  const [telemetryStore] = useState(() => createVoiceTelemetryStore(IDLE_LEVELS));
  const setLevels = useCallback((/** @type {any} */ nextLevels) => telemetryStore.setState({ levels: nextLevels }), [telemetryStore]);
  const inlineBackend = useStoreSelector(telemetryStore, (/** @type {any} */ s) => s.live.backend, Object.is);
  const stateRef = useRef(state);
  stateRef.current = state;

  const captureRef = useRef(/** @type {any} */ (null));
  const dictationRef = useRef(/** @type {any} */ (null));
  const companionDictationRef = useRef(/** @type {any} */ (null));
  const dictationWaveTimerRef = useRef(/** @type {any} */ (null));
  const stoppingRef = useRef(false);
  const summarizeAbortRef = useRef(/** @type {any} */ (null));
  const audioUnsupportedChannelRef = useRef('');
  const autoResumeKeyRef = useRef('');
  const onCommitRef = useRef(onCommitVoice);
  onCommitRef.current = onCommitVoice;
  const onFallbackRef = useRef(onFallbackToText);
  onFallbackRef.current = onFallbackToText;
  const statusRef = useRef(showTransientStatus);
  statusRef.current = showTransientStatus;

  const recordingSupported = useMemo(() => isVoiceRecordingSupported(), []);
  const browserDictationSupported = useMemo(() => isBrowserDictationSupported(), []);
  const effectiveBrowserSttState = serverMode === 'public-review' ? 'not_installed' : browserSttStatus.state;
  const availability = useMemo(() => resolveVoiceAvailability({
    serverMode, voiceSummarizeEnabled, voiceApiConfig: prefs?.voiceApiConfig,
    recordingSupported, browserDictationSupported, browserSttState: effectiveBrowserSttState,
  }), [serverMode, voiceSummarizeEnabled, prefs?.voiceApiConfig, recordingSupported, browserDictationSupported, effectiveBrowserSttState]);
  const commentDefaultInput = availability.visible && prefs?.commentDefaultInput === 'voice' ? 'voice' : 'text';
  const stopDictationWave = useCallback(() => {
    if (dictationWaveTimerRef.current) { clearInterval(dictationWaveTimerRef.current); dictationWaveTimerRef.current = null; }
  }, []);

  const stopAndSummarizeRef = useRef(/** @type {any} */ (null));
  const {
    hasActiveInlineCapture, isStartingInlineCapture, startInlinePromptCapture, stopInlineCaptureAndCommit, cancelInlineCapture,
    pauseForManualEdit: pauseInlineForManualEdit, syncManualEdit, setInsertOffset, setImeComposing,
    undoPolish, redoPolish, retryLastCapture, registerFieldSink,
    finalizeForSend: finalizeInlineForSend, resetLiveDraft, setHotwordsContextProvider,
  } = useVoiceInlineSession({
    serverMode, currentSceneTabId, browserDictationSupported, stateRef, dispatch,
    setLevels, idleLevels: IDLE_LEVELS, onFallbackRef, statusRef, telemetryStore,
  });

  const cleanupLegacyCapture = useCallback(() => {
    /** @type {any} */ (captureRef).epoch = ((/** @type {any} */ (captureRef)).epoch ?? 0) + 1;
    /** @type {any} */ (captureRef).starting = false;
    stopDictationWave();
    const cap = captureRef.current; captureRef.current = null; if (cap) cap.cancel();
    const dict = dictationRef.current; dictationRef.current = null; if (dict) dict.cancel();
    const companion = companionDictationRef.current; companionDictationRef.current = null; if (companion) companion.cancel();
  }, [stopDictationWave]);

  const cleanupCapture = useCallback(() => {
    cancelInlineCapture(); cleanupLegacyCapture(); telemetryStore.setState({ levels: IDLE_LEVELS, elapsedMs: 0 });
  }, [cancelInlineCapture, cleanupLegacyCapture, telemetryStore]);

  const runSummarize = useCallback(async (/** @type {any} */ snapshot) => {
    if (!snapshot?.audioBlob) return;
    summarizeAbortRef.current?.abort();
    const controller = new AbortController();
    summarizeAbortRef.current = controller;

    try {
      const baseMime = normalizeBaseAudioMime(snapshot.audioMime) || 'audio/webm';
      /** @type {any} */ let outcome;
      if (!availability.configured && /** @type {string} */ (effectiveBrowserSttState) === 'ready') {
        const transcript = await browserSttClient.transcribe(snapshot.audioBlob, {
          assetBaseUrl: projectUrl(VOICE_API.sttBrowserAssetBase),
          signal: controller.signal,
        });
        const cleaned = String(transcript || '').trim();
        outcome = cleaned
          ? { kind: 'ok', summary: cleaned, transcript: cleaned }
          : { kind: 'empty' };
      } else {
        const channelKey = JSON.stringify([
          voiceSummarizeProtocol || '',
          voiceSttSource || 'none',
          prefs?.voiceApiConfig?.apiBaseUrl || '',
          prefs?.voiceApiConfig?.model || '',
        ]);
        const hasServerStt = voiceSttSource && voiceSttSource !== 'none';
        const preferBrowserStt = serverMode !== 'public-review'
          && !hasServerStt
          && /** @type {string} */ (effectiveBrowserSttState) === ''
          && audioUnsupportedChannelRef.current === channelKey;
        outcome = await executeVoiceSummarizeFlow({
          snapshot,
          baseMime,
          serverMode,
          voiceApiConfig: prefs?.voiceApiConfig,
          voiceSummarizeProtocol,
          url: projectUrl(VOICE_API.summarize),
          transcodeToWav: transcodeAudioBlobToWav,
          browserSttState: effectiveBrowserSttState,
          preferBrowserStt,
          transcribeInBrowser: (/** @type {any} */ blob, /** @type {any} */ opts) => browserSttClient.transcribe(blob, {
            assetBaseUrl: projectUrl(VOICE_API.sttBrowserAssetBase),
            signal: opts?.signal,
          }),
          onAudioUnsupportedDetected: () => {
            audioUnsupportedChannelRef.current = channelKey;
          },
          onTriggerBrowserSttDownload: async () => {
            try {
              const next = await browserSttStore.download();
              return next.state === 'downloading' || next.state === 'ready';
            } catch {
              return false;
            }
          },
          onStatus: (/** @type {any} */ msg) => statusRef.current?.(msg),
          signal: controller.signal,
        });
      }
      if (controller.signal.aborted) return;

      if (outcome.kind === 'empty') {
        dispatch({ type: 'SUMMARIZE_EMPTY' });
        statusRef.current?.('未检测到有效修改意见');
        return;
      }
      if (outcome.kind === 'waiting_model') {
        dispatch({
          type: 'WAITING_FOR_MODEL',
          message: outcome.message || VOICE_MODEL_DOWNLOADING_MESSAGE,
        });
        return;
      }
      if (outcome.kind === 'error') {
        dispatch({ type: 'SUMMARIZE_ERROR', error: outcome.message });
        return;
      }

      // 随行 AI 语音指令（targetKind === 'prompt'）直接回填输入框文本，不落盘为评论标注也不上传评论附件
      if (snapshot.targetKind === 'prompt') {
        const committed = await onCommitRef.current?.({
          snapshot,
          summary: outcome.summary,
          transcript: outcome.transcript,
          attachment: null,
        });
        if (committed === false) {
          throw new Error('语音回填失败，请重试');
        }
        dispatch({ type: 'COMMIT_SUCCESS' });
        return;
      }

      // 提炼成功后依次上传原声并原子落盘为正式评论
      const audioId = safeRandomUUID();
      const uploadRes = await fetch(projectUrl(buildAnnotationMediaPath(audioId)), {
        method: 'POST',
        headers: withPageTokenHeaders({ 'Content-Type': baseMime }),
        body: snapshot.audioBlob,
        signal: controller.signal,
      });
      if (!uploadRes.ok) {
        const text = await uploadRes.text().catch((/** @type {unknown} */ err) => { console.debug?.("[voice-comment] text", err); return ''; });
        throw new Error(text || '语音附件上传失败');
      }
      if (controller.signal.aborted) return;

      const attachment = {
        id: audioId,
        kind: 'audio',
        name: `语音.${audioExtForMime(baseMime)}`,
        mime: baseMime,
        durationMs: Math.max(1000, Math.round(snapshot.durationMs || 1000)),
      };

      const committed = await onCommitRef.current?.({
        snapshot,
        summary: outcome.summary,
        transcript: outcome.transcript,
        attachment,
      });
      if (committed === false) {
        throw new Error('保存评论失败，请重试');
      }
      dispatch({ type: 'COMMIT_SUCCESS' });
    } catch (error) {
      if (controller.signal.aborted) return;
      dispatch({
        type: 'SUMMARIZE_ERROR',
        error: /** @type {any} */ (error)?.message || '语音提炼失败，请重试',
      });
    } finally {
      if (summarizeAbortRef.current === controller) {
        summarizeAbortRef.current = null;
      }
    }
  }, [availability.configured, effectiveBrowserSttState, prefs?.voiceApiConfig, serverMode, voiceSttSource, voiceSummarizeProtocol]);

  const stopAndSummarize = useCallback(async (/** @type {{ reason?: string } | null} */ opts = null) => {
    if (stoppingRef.current || stateRef.current.phase !== 'recording') return;
    stoppingRef.current = true;
    stopDictationWave();
    const dict = dictationRef.current;
    dictationRef.current = null;
    const companion = companionDictationRef.current;
    companionDictationRef.current = null;
    const cap = captureRef.current;
    captureRef.current = null;
    const currentSnapshot = stateRef.current;
    const durationMs = Math.max(0, Date.now() - currentSnapshot.startedAt);
    telemetryStore.setState({ levels: IDLE_LEVELS, elapsedMs: 0 });

    try {
      if (await stopInlineCaptureAndCommit(currentSnapshot, opts ?? undefined)) return;
      if (dict) {
        await finalizeBrowserDictation({
          dictation: dict,
          snapshot: currentSnapshot,
          durationMs,
          onCommitVoice: (/** @type {any} */ payload) => onCommitRef.current?.(payload),
          onStatus: (/** @type {any} */ msg) => statusRef.current?.(msg),
          onDismiss: () => dispatch({ type: 'DISMISS' }),
          onCommitSuccess: () => dispatch({ type: 'COMMIT_SUCCESS' }),
        });
        return;
      }
      if (!cap) {
        if (companion) companion.cancel();
        dispatch({ type: 'DISMISS' });
        return;
      }
      const [{ blob, mime }, companionTranscript] = await Promise.all([
        cap.stop(),
        stopCompanionDictationSafely(companion),
      ]);
      if (durationMs < VOICE_MIN_DURATION_MS || !blob || !blob.size) {
        dispatch({ type: 'STOP_CAPTURED', blob: null, mime, durationMs });
        return;
      }
      const createdAt = new Date().toISOString();
      dispatch({ type: 'STOP_CAPTURED', blob, mime, companionTranscript, durationMs, createdAt });
      void runSummarize({
        ...currentSnapshot,
        phase: 'summarizing',
        audioBlob: blob,
        audioMime: mime,
        companionTranscript,
        durationMs,
        createdAt,
      });
    } finally {
      stoppingRef.current = false;
    }
  }, [runSummarize, stopDictationWave, stopInlineCaptureAndCommit, telemetryStore]);

  stopAndSummarizeRef.current = stopAndSummarize;

  // 等待离线语音模型下载完成后自动续跑提炼；下载失败或取消时回落常规 error 态
  useEffect(() => {
    if (!state.waitingForModel) {
      autoResumeKeyRef.current = '';
      return;
    }
    const action = resolveWaitingForModelTransition(stateRef.current, effectiveBrowserSttState);
    if (action === 'resume') {
      const cur = stateRef.current;
      const resumeKey = `${cur.id || 'voice'}:${cur.createdAt || ''}`;
      if (autoResumeKeyRef.current === resumeKey) return;
      autoResumeKeyRef.current = resumeKey;
      dispatch({ type: 'RETRY_SUMMARIZE' });
      void runSummarize({
        ...cur,
        phase: 'summarizing',
        waitingForModel: false,
        error: '',
      });
      return;
    }
    if (action === 'fail') {
      const message = /** @type {string} */ (effectiveBrowserSttState) === ''
        ? VOICE_MODEL_DOWNLOAD_FAILED_MESSAGE
        : '已取消离线语音模型下载';
      dispatch({ type: 'MODEL_WAIT_FAILED', error: message });
    }
  }, [state.waitingForModel, state.phase, state.id, effectiveBrowserSttState, runSummarize]);

  // 录音计时与 5 分钟自动停录（高频 elapsedMs 仅写入外部 telemetryStore，顶层仅在 4:30 提醒阈值触发一次）
  useEffect(() => {
    if (state.phase !== 'recording') {
      telemetryStore.setState({ elapsedMs: 0 });
      return undefined;
    }
    telemetryStore.setState({ elapsedMs: 0 });
    const timer = setInterval(() => {
      const elapsed = Math.max(0, Date.now() - stateRef.current.startedAt);
      telemetryStore.setState({ elapsedMs: elapsed });
      if (!stateRef.current.warned && elapsed >= VOICE_WARN_DURATION_MS) {
        dispatch({ type: 'TICK', elapsedMs: elapsed });
      }
      if (elapsed >= VOICE_MAX_DURATION_MS) {
        void stopAndSummarizeRef.current({ reason: 'max-duration' });
      }
    }, 200);
    return () => clearInterval(timer);
  }, [state.phase, telemetryStore]);

  // 卸载时幂等释放录音流与上游请求（仅在真正 unmount 时通过 ref 执行，绝不随 render 重跑）
  /** @type {any} */ (stopAndSummarizeRef).cleanupCapture = cleanupCapture;
  useEffect(() => () => { summarizeAbortRef.current?.abort(); /** @type {any} */ (stopAndSummarizeRef).cleanupCapture?.(); }, []);

  // 录音期间切工具模式、缩放/平移画布或误点画布其他区域时自然回缩为落点头像，后台持续录音不中断。
  const prevModeRef = useRef(mode);
  useEffect(() => {
    if (prevModeRef.current !== mode) {
      prevModeRef.current = mode;
      if (stateRef.current.phase === 'recording') dispatch({ type: 'COLLAPSE' });
    }
  }, [mode]);

  const voiceExpandedActive = state.phase === 'recording' && state.expanded;
  useOutsidePointerDown({
    active: voiceExpandedActive,
    target: typeof window !== 'undefined' ? window : null,
    capture: true,
    isInside: (/** @type {any} */ event) => {
      const target = event.target;
      if (!target?.closest?.('#workspace-panel-canvas')) return true;
      return Boolean(target.closest('[data-testid="inline-voice-composer"], [data-testid="voice-recording-pin"], [data-testid="voice-pill"], [data-testid="inline-comment-bubble"], [data-testid="companion-entry-portal"]'));
    },
    onOutside: () => dispatch({ type: 'COLLAPSE' }),
  });
  useEffect(() => {
    if (!voiceExpandedActive || state.targetKind === 'prompt' || inlineBackend !== 'idle') return undefined;
    const onWheel = (/** @type {any} */ event) => { if (event.target?.closest?.('#workspace-panel-canvas')) dispatch({ type: 'COLLAPSE' }); };
    window.addEventListener('wheel', onWheel, { passive: true, capture: true });
    return () => { window.removeEventListener('wheel', onWheel, true); };
  }, [voiceExpandedActive, state.targetKind, inlineBackend]);
  const startCaptureSession = useCallback(async (/** @type {any} */ { id, captureId = null, targetKind = 'new', replyNoteId = null, anchor = null, draftText = '', sceneTabId = currentSceneTabId, insertOffset = null, inlineMode = true }) => {
    const resolvedCaptureId = captureId ?? id ?? null;
    if (isStartingInlineCapture() || /** @type {any} */ (captureRef).starting) return { ok: false, busy: true };
    const canInlineHandoff = Boolean(
      serverMode !== 'public-review'
      && inlineMode !== false
      && (targetKind === 'prompt' || targetKind === 'new' || targetKind === 'reply')
      && hasActiveInlineCapture(),
    );
    if (stateRef.current.phase !== 'idle' && !canInlineHandoff) {
      if (stateRef.current.phase === 'recording') dispatch({ type: stateRef.current.expanded ? 'COLLAPSE' : 'EXPAND' });
      statusRef.current?.('已有进行中的语音评论');
      return { ok: false, busy: true };
    }
    if (serverMode !== 'public-review' && inlineMode !== false && (targetKind === 'prompt' || targetKind === 'new' || targetKind === 'reply')) {
      const started = await startInlinePromptCapture({ id, captureId: resolvedCaptureId, targetKind, replyNoteId, sceneTabId, anchor, draftText, insertOffset });
      if (started !== null) return started;
    }
    if (!availability.canRecord) {
      statusRef.current?.(availability.unavailableReason || '当前无法使用语音评论，已切换文本输入');
      return { ok: false, fallbackText: true };
    }
    if (availability.mode === 'browser-dictation') {
      try {
        let waveStep = 0;
        const dict = startBrowserDictation({
          onError: (/** @type {any} */ { message }) => {
            if (dictationRef.current !== dict) return;
            handleBrowserDictationError({
              snapshot: stateRef.current,
              message,
              cleanupCapture,
              onDismiss: () => dispatch({ type: 'DISMISS' }),
              onFallbackToText: (/** @type {any} */ snap) => onFallbackRef.current?.(snap),
              onStatus: (/** @type {any} */ msg) => statusRef.current?.(msg),
            });
          },
          onEnd: () => {
            if (dictationRef.current === dict && shouldAutoFinalizeDictationOnEnd(stateRef.current)) {
              void stopAndSummarizeRef.current();
            }
          },
        });
        dictationRef.current = dict;
        dictationWaveTimerRef.current = setInterval(() => {
          waveStep += 1;
          setLevels(Array.from({ length: VOICE_WAVE_BARS }, (_, i) => (
            0.22 + 0.16 * (0.5 + 0.5 * Math.sin(waveStep * 0.45 + i * 0.7))
          )));
        }, 160);
        dispatch({
          type: 'START', id, captureId: resolvedCaptureId, targetKind, replyNoteId, sceneTabId, anchor, draftText, startedAt: Date.now(),
        });
        return { ok: true };
      } catch {
        cleanupCapture();
        statusRef.current?.('无法启动浏览器语音听写，已切换文本输入');
        return { ok: false, fallbackText: true };
      }
    }
    const myLegacyEpoch = ((/** @type {any} */ (captureRef)).epoch ?? 0) + 1;
    /** @type {any} */ (captureRef).epoch = myLegacyEpoch;
    /** @type {any} */ (captureRef).starting = true;
    try {
      const cap = await startVoiceCapture({
        onLevels: (/** @type {any} */ nextLevels) => setLevels(nextLevels),
        onBytesRecorded: (/** @type {any} */ totalBytes) => {
          if (totalBytes >= VOICE_MAX_BYTES && stateRef.current.phase === 'recording') void stopAndSummarizeRef.current();
        },
        onTrackEnded: () => {
          if (stateRef.current.phase === 'recording') void stopAndSummarizeRef.current();
        },
        onError: () => {
          if (stateRef.current.phase === 'recording') void stopAndSummarizeRef.current();
        },
      });
      if (/** @type {any} */ (captureRef).epoch !== myLegacyEpoch) {
        cap?.cancel?.();
        return { ok: false, cancelled: true };
      }
      captureRef.current = cap;
      /** @type {any} */ (captureRef).starting = false;
      companionDictationRef.current = startCompanionDictationSafely({
        startDictation: startBrowserDictation,
        enabled: serverMode !== 'public-review' && browserDictationSupported,
      });
      dispatch({ type: 'START', id, captureId: resolvedCaptureId, targetKind, replyNoteId, sceneTabId, anchor, draftText, startedAt: Date.now() });
      return { ok: true };
    } catch {
      if (/** @type {any} */ (captureRef).epoch !== myLegacyEpoch) return { ok: false, cancelled: true };
      statusRef.current?.('无法访问麦克风，已切换文本输入');
      return { ok: false, fallbackText: true };
    } finally {
      if (/** @type {any} */ (captureRef).epoch === myLegacyEpoch) /** @type {any} */ (captureRef).starting = false;
    }
  }, [availability, browserDictationSupported, cleanupCapture, currentSceneTabId, hasActiveInlineCapture, isStartingInlineCapture, serverMode, setLevels, startInlinePromptCapture]);

  const updateAnchor = useCallback((/** @type {any} */ id, /** @type {any} */ patch) => {
    dispatch({ type: 'UPDATE_ANCHOR', id, patch });
  }, []);

  const collapse = useCallback(() => {
    dispatch({ type: 'COLLAPSE' });
  }, []);

  const expand = useCallback(() => {
    dispatch({ type: 'EXPAND' });
  }, []);

  const requestCancel = useCallback(() => {
    if (stateRef.current.phase !== 'recording') return;
    const elapsed = Math.max(0, Date.now() - stateRef.current.startedAt);
    if (elapsed < 3000) {
      cleanupCapture();
    }
    dispatch({ type: 'REQUEST_CANCEL', elapsedMs: elapsed });
  }, [cleanupCapture]);

  const confirmCancel = useCallback(() => {
    cleanupCapture();
    dispatch({ type: 'CONFIRM_CANCEL' });
  }, [cleanupCapture]);

  const keepRecording = useCallback(() => {
    dispatch({ type: 'KEEP_RECORDING' });
  }, []);

  const handleEscape = useCallback(() => {
    if (isStartingInlineCapture() || /** @type {any} */ (captureRef).starting) {
      cleanupCapture();
      resetLiveDraft();
      return true;
    }
    const cur = stateRef.current;
    if (cur.phase === 'recording' && (cur.confirmCancel || cur.expanded)) {
      dispatch({ type: 'ESCAPE' });
      return true;
    }
    if (cur.phase === 'error') {
      dispatch({ type: 'ESCAPE' });
      return true;
    }
    return false;
  }, [cleanupCapture, isStartingInlineCapture, resetLiveDraft]);

  const retry = useCallback(() => {
    const cur = stateRef.current;
    if (cur.phase !== 'error' || !cur.audioBlob) return;
    dispatch({ type: 'RETRY_SUMMARIZE' });
    void runSummarize({ ...cur, phase: 'summarizing', error: '' });
  }, [runSummarize]);

  const finalizeForSend = useCallback(
    (/** @type {any} */ currentText) => finalizeInlineForSend(currentText, () => {
      if (captureRef.current || dictationRef.current || companionDictationRef.current) cleanupCapture();
    }),
    [finalizeInlineForSend, cleanupCapture],
  );

  const dismiss = useCallback(() => {
    summarizeAbortRef.current?.abort();
    cleanupCapture();
    resetLiveDraft();
    dispatch({ type: 'DISMISS' });
  }, [cleanupCapture, resetLiveDraft]);

  const jumpBack = useCallback(() => {
    const cur = stateRef.current;
    if (cur.phase === 'idle') return;
    onJumpToVoice?.(cur);
    if (cur.phase === 'recording') dispatch({ type: 'EXPAND' });
  }, [onJumpToVoice]);

  const isOnOtherScene = state.phase !== 'idle'
    && Boolean(state.sceneTabId)
    && Boolean(currentSceneTabId)
    && state.sceneTabId !== currentSceneTabId;
  const shouldShowBeacon = useCallback(
    (/** @type {any} */ activeAnnotationId) => shouldShowVoiceBeacon(state, { currentSceneTabId, activeAnnotationId }),
    [state, currentSceneTabId],
  );

  const pauseForManualEdit = useCallback(
    (/** @type {any} */ nextText = null, /** @type {any} */ caretOffset = null) => pauseInlineForManualEdit(nextText, caretOffset, cleanupLegacyCapture),
    [pauseInlineForManualEdit, cleanupLegacyCapture],
  );

  return {
    state, telemetryStore,
    get levels() { return telemetryStore.getState().levels; },
    get elapsedMs() { return telemetryStore.getState().elapsedMs || state.elapsedMs; },
    availability, commentDefaultInput, inlineVoiceEnabled: serverMode !== 'public-review',
    get live() {
      const lv = telemetryStore.getState().live, cur = stateRef.current;
      return { ...lv, captureId: cur.phase === 'recording' ? (cur.captureId ?? cur.id ?? lv.captureId) : lv.captureId, isListening: cur.phase === 'recording' && lv.backend !== 'idle' };
    },
    isActive: state.phase !== 'idle', isRecording: state.phase === 'recording', isSummarizing: state.phase === 'summarizing',
    isWaitingForModel: Boolean(state.waitingForModel), isError: state.phase === 'error', isOnOtherScene, shouldShowBeacon,
    hasActiveInlineCapture, cancelInlineCapture, startCaptureSession, pauseForManualEdit, syncManualEdit, setInsertOffset,
    setImeComposing, undoPolish, redoPolish, retryLastCapture, registerFieldSink, finalizeForSend, resetLiveDraft,
    setHotwordsContextProvider, updateAnchor, stopAndSummarize, collapse, expand, requestCancel, confirmCancel,
    keepRecording, handleEscape, retry, dismiss, jumpBack,
  };
}
