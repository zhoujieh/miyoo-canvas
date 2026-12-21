import { VOICE_MIN_DURATION_MS } from './voice-audio.mjs';

/**
 * 浏览器原生 SpeechRecognition 轻量听写封装（零密钥纯转文字兜底）：
 * - 统一抹平 SpeechRecognition / webkitSpeechRecognition；
 * - 无原生 API 时安全返回不可用；
 * - 绝不发起网络请求或上传音频，仅在本地产出识别文本。
 */

export function getSpeechRecognitionCtor(win = typeof window !== 'undefined' ? window : null) {
  if (!win || typeof win !== 'object') return null;
  const ctor = win.SpeechRecognition || win.webkitSpeechRecognition;
  return typeof ctor === 'function' ? ctor : null;
}

export function isBrowserDictationSupported(win = typeof window !== 'undefined' ? window : null) {
  return Boolean(getSpeechRecognitionCtor(win));
}

export function dictationErrorMessage(code) {
  const normalized = String(code || '').trim().toLowerCase();
  if (normalized === 'not-allowed' || normalized === 'service-not-allowed' || normalized === 'audio-capture') {
    return '无法访问麦克风，已切换文本输入';
  }
  return '浏览器语音识别不可用，已切换文本输入';
}

function collectTranscript(results) {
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

export function startBrowserDictation({
  win = typeof window !== 'undefined' ? window : null,
  lang,
  onTranscript,
  onError,
  onEnd,
  stopTimeoutMs = 600,
} = {}) {
  const Ctor = getSpeechRecognitionCtor(win);
  if (!Ctor) {
    throw new Error('当前浏览器不支持原生语音识别');
  }

  const recognition = new Ctor();
  recognition.continuous = true;
  recognition.interimResults = true;
  recognition.lang = lang || win?.navigator?.language || 'zh-CN';

  let latestText = '';
  let ended = false;
  let cancelled = false;
  let stopping = false;
  let stopTimer = null;
  let resolveStop = null;

  const finishStop = text => {
    if (stopTimer) {
      clearTimeout(stopTimer);
      stopTimer = null;
    }
    const resolver = resolveStop;
    resolveStop = null;
    resolver?.({ text });
  };

  recognition.onresult = event => {
    if (cancelled) return;
    const collected = collectTranscript(event?.results);
    if (collected.text) latestText = collected.text;
    onTranscript?.(collected);
  };

  recognition.onerror = event => {
    if (cancelled) return;
    const code = String(event?.error || 'unknown');
    if (code === 'no-speech' || code === 'aborted') return;
    ended = true;
    if (stopping) {
      finishStop(latestText.trim());
      return;
    }
    onError?.({ code, message: dictationErrorMessage(code) });
  };

  recognition.onend = () => {
    ended = true;
    if (stopping) {
      finishStop(latestText.trim());
      return;
    }
    if (!cancelled) {
      onEnd?.({ text: latestText.trim() });
    }
  };

  recognition.start();

  return {
    getText() {
      return latestText.trim();
    },
    stop() {
      if (cancelled) return Promise.resolve({ text: '' });
      if (ended) return Promise.resolve({ text: latestText.trim() });
      stopping = true;
      return new Promise(resolve => {
        resolveStop = resolve;
        stopTimer = setTimeout(() => {
          finishStop(latestText.trim());
        }, stopTimeoutMs);
        try {
          recognition.stop();
        } catch {
          // 已停止或浏览器抛出状态异常时直接返回已捕获文本
          finishStop(latestText.trim());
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
export async function finalizeBrowserDictation({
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
