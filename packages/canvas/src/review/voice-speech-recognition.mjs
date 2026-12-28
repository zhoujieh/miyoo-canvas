// @ts-check
import { VOICE_MIN_DURATION_MS } from './voice-audio.mjs';

/**
 * 浏览器原生 SpeechRecognition 轻量听写封装（零密钥纯转文字兜底）：
 * - 统一抹平 SpeechRecognition / webkitSpeechRecognition；
 * - 无原生 API 时安全返回不可用；
 * - 绝不发起网络请求或上传音频，仅在本地产出识别文本。
 */

export function getSpeechRecognitionCtor(win = typeof window !== 'undefined' ? window : null) {
  if (!win || typeof win !== 'object') return null;
  const ctor = /** @type {any} */ (win).SpeechRecognition || /** @type {any} */ (win).webkitSpeechRecognition;
  return typeof ctor === 'function' ? ctor : null;
}

export function isBrowserDictationSupported(win = typeof window !== 'undefined' ? window : null) {
  return Boolean(getSpeechRecognitionCtor(win));
}

export function dictationErrorMessage(/** @type {any} */ code) {
  const normalized = String(code || '').trim().toLowerCase();
  if (normalized === 'not-allowed' || normalized === 'service-not-allowed' || normalized === 'audio-capture') {
    return '无法访问麦克风，已切换文本输入';
  }
  return '浏览器语音识别不可用，已切换文本输入';
}

function collectTranscript(/** @type {any} */ results) {
  if (!results || typeof results.length !== 'number') {
    return { text: '', finalText: '', interimText: '' };
  }
  let finalText = '';
  let interimText = '';
  for (let i = 0; i < results.length; i += 1) {
    const item = results[i];
    const chunk = item?.[0]?.transcript;
    if (typeof chunk !== 'string') continue;
    if (item.isFinal) finalText += chunk;
    else interimText += chunk;
  }
  const text = `${finalText}${interimText}`.trim();
  return { text, finalText: finalText.trim(), interimText: interimText.trim() };
}

export function shouldAutoFinalizeDictationOnEnd(/** @type {any} */ state) {
  return Boolean(state && state.phase === 'recording' && !state.confirmCancel);
}

export function handleBrowserDictationError(/** @type {any} */ {
  snapshot,
  message,
  cleanupCapture,
  onDismiss,
  onFallbackToText,
  onStatus,
}) {
  cleanupCapture?.();
  onDismiss?.();
  if (snapshot?.targetKind === 'new' && snapshot.anchor) {
    onFallbackToText?.(snapshot);
  }
  onStatus?.(message || '浏览器语音识别不可用，已切换文本输入');
}

export function startBrowserDictation(/** @type {any} */ {
  win = typeof window !== 'undefined' ? window : null,
  lang,
  onTranscript,
  onError,
  onEnd,
  stopTimeoutMs = 2500,
  maxAutoRestarts = 20,
} = {}) {
  const Ctor = getSpeechRecognitionCtor(win);
  if (!Ctor) {
    throw new Error('当前浏览器不支持原生语音识别');
  }

  const recognition = new Ctor();
  recognition.continuous = true;
  recognition.interimResults = true;
  recognition.lang = lang || win?.navigator?.language || 'zh-CN';

  let committedText = '';
  let currentSegmentText = '';
  let ended = false;
  let cancelled = false;
  let stopping = false;
  let fatalError = false;
  let restartCount = 0;
  let stopTimer = /** @type {any} */ (null);
  let resolveStop = /** @type {any} */ (null);

  const getCombinedText = () => `${committedText}${currentSegmentText}`.trim();

  const archiveCurrentSegment = () => {
    const seg = currentSegmentText.trim();
    if (!seg) return;
    committedText = committedText ? `${committedText}${seg}` : seg;
    currentSegmentText = '';
  };

  const finishStop = (/** @type {any} */ text) => {
    if (stopTimer) {
      clearTimeout(stopTimer);
      stopTimer = null;
    }
    const resolver = resolveStop;
    resolveStop = null;
    resolver?.({ text });
  };

  recognition.onresult = (/** @type {any} */ event) => {
    if (cancelled) return;
    const collected = collectTranscript(event?.results);
    currentSegmentText = collected.text;
    onTranscript?.({ ...collected, text: getCombinedText() });
  };

  recognition.onerror = (/** @type {any} */ event) => {
    if (cancelled) return;
    const code = String(event?.error || 'unknown');
    if (code === 'no-speech' || code === 'aborted') return;
    fatalError = true;
    ended = true;
    if (stopping) {
      archiveCurrentSegment();
      finishStop(getCombinedText());
      return;
    }
    onError?.({ code, message: dictationErrorMessage(code) });
  };

  recognition.onend = () => {
    if (cancelled) {
      ended = true;
      return;
    }
    if (stopping) {
      ended = true;
      archiveCurrentSegment();
      finishStop(getCombinedText());
      return;
    }
    if (fatalError) {
      ended = true;
      return;
    }
    // 浏览器在停顿/长语音期间被动触发 onend 时，归档当前段并尝试续录保活
    archiveCurrentSegment();
    if (restartCount < maxAutoRestarts) {
      restartCount += 1;
      try {
        recognition.start();
        return;
      } catch {
        // 续录重启失败时降级结束
      }
    }
    ended = true;
    onEnd?.({ text: getCombinedText() });
  };

  recognition.start();

  return {
    getText() {
      return getCombinedText();
    },
    stop() {
      if (cancelled) return Promise.resolve({ text: '' });
      if (ended) return Promise.resolve({ text: getCombinedText() });
      stopping = true;
      return new Promise(resolve => {
        resolveStop = resolve;
        stopTimer = setTimeout(() => {
          archiveCurrentSegment();
          finishStop(getCombinedText());
        }, stopTimeoutMs);
        try {
          recognition.stop();
        } catch {
          // 已停止或浏览器抛出状态异常时直接返回已捕获文本
          archiveCurrentSegment();
          finishStop(getCombinedText());
        }
      });
    },
    cancel() {
      if (cancelled) return;
      cancelled = true;
      stopping = false;
      finishStop('');
      try {
        recognition.abort();
      } catch {
        // 清理阶段忽略浏览器重复 abort 异常
      }
    },
  };
}

/**
 * 原生听写停录收尾：不调 /api/voice/summarize、不上传音频附件，直接落盘纯文本或静默退回。
 */
export async function finalizeBrowserDictation(/** @type {any} */ {
  dictation,
  snapshot,
  durationMs,
  onCommitVoice,
  onStatus,
  onDismiss,
  onCommitSuccess,
}) {
  if (!dictation) {
    onDismiss?.();
    return { committed: false, reason: 'missing' };
  }
  const { text } = await dictation.stop();
  const trimmed = typeof text === 'string' ? text.trim() : '';
  if (durationMs < VOICE_MIN_DURATION_MS) {
    onDismiss?.();
    return { committed: false, reason: 'too-short' };
  }
  if (!trimmed) {
    onDismiss?.();
    onStatus?.('未识别到有效语音内容');
    return { committed: false, reason: 'empty' };
  }
  try {
    const committed = await onCommitVoice?.({
      snapshot: { ...snapshot, createdAt: snapshot?.createdAt || new Date().toISOString() },
      summary: trimmed,
      transcript: '',
      attachment: null,
    });
    if (committed === false) {
      onDismiss?.();
      onStatus?.('保存评论失败，请重试');
      return { committed: false, reason: 'commit-failed' };
    }
    onCommitSuccess?.();
    return { committed: true, text: trimmed };
  } catch {
    onDismiss?.();
    onStatus?.('保存评论失败，请重试');
    return { committed: false, reason: 'commit-error' };
  }
}
